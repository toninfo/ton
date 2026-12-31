import type { DatabaseSync } from "node:sqlite";
import { openTonDb } from "../sqlite.ts";

const SCHEMA_V1 = `
CREATE TABLE IF NOT EXISTS items (
  id            TEXT PRIMARY KEY,
  fp            TEXT NOT NULL,
  anchor        TEXT NOT NULL,
  source        TEXT NOT NULL,
  kind          TEXT NOT NULL,
  title         TEXT NOT NULL,
  why           TEXT NOT NULL,
  context       TEXT,
  urgency       TEXT NOT NULL DEFAULT 'P2',
  state         TEXT NOT NULL DEFAULT 'new',
  suggested     TEXT,
  payload       TEXT NOT NULL,
  first_seen_at TEXT NOT NULL,
  last_seen_at  TEXT NOT NULL,
  reported_at   TEXT,
  notified_at   TEXT,
  snooze_until  TEXT,
  muted_until   TEXT,
  closed_at     TEXT,
  close_reason  TEXT,
  batch_id      TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_items_fp_anchor ON items(fp, anchor);
CREATE INDEX IF NOT EXISTS idx_items_state ON items(state, urgency);
CREATE INDEX IF NOT EXISTS idx_items_fp ON items(fp);

CREATE TABLE IF NOT EXISTS runs (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  started_at  TEXT NOT NULL,
  finished_at TEXT,
  trigger     TEXT NOT NULL,
  probes      TEXT,
  candidates  INTEGER NOT NULL DEFAULT 0,
  model_calls INTEGER NOT NULL DEFAULT 0,
  decision    TEXT,
  reason      TEXT,
  batch_id    TEXT,
  error       TEXT,
  truncated   INTEGER NOT NULL DEFAULT 0,
  fallback    INTEGER NOT NULL DEFAULT 0,
  exit_code   INTEGER
);

CREATE TABLE IF NOT EXISTS cursors (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS events (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  ts      TEXT NOT NULL,
  run_id  INTEGER,
  item_id TEXT,
  actor   TEXT NOT NULL,
  action  TEXT NOT NULL,
  detail  TEXT
);
CREATE INDEX IF NOT EXISTS idx_events_item ON events(item_id, id);
CREATE INDEX IF NOT EXISTS idx_events_run ON events(run_id);
`;

/**
 * v2: `hidden` removes an entry from the activity feed without deleting the event. Notes, beats,
 * launch reconciliation and autoHandle dedupe all keep reading hidden rows, so hiding an entry
 * cannot resurrect a dispatch that was already handled.
 */
const SCHEMA_V2 = `
ALTER TABLE events ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0;
`;

/**
 * v3: items are keyed by `(server, stream, item_key)` instead of `(fp, anchor)`.
 * Existing rows keep their history: `stream` takes over the old `source`, `item_key` is the old
 * `fp#anchor`, and still-open rows are closed as `migrated` under the artificial server `legacy`
 * (no source reports that name, so the new closure logic leaves them alone).
 */
const SCHEMA_V3 = `
DROP INDEX IF EXISTS idx_items_fp_anchor;
DROP INDEX IF EXISTS idx_items_fp;
ALTER TABLE items RENAME COLUMN kind TO stream;
ALTER TABLE items ADD COLUMN server TEXT NOT NULL DEFAULT 'legacy';
ALTER TABLE items ADD COLUMN item_key TEXT NOT NULL DEFAULT '';
UPDATE items SET stream = source, item_key = fp || '#' || anchor;
ALTER TABLE items DROP COLUMN fp;
ALTER TABLE items DROP COLUMN anchor;
ALTER TABLE items DROP COLUMN source;
UPDATE items
   SET state = 'expired', closed_at = COALESCE(closed_at, last_seen_at), close_reason = 'migrated'
 WHERE state IN ('new', 'reported', 'working', 'later', 'muted');
CREATE UNIQUE INDEX IF NOT EXISTS idx_items_server_stream_key ON items(server, stream, item_key);
`;

/** Open state.db with WAL and a 5s busy timeout, creating or migrating the schema. */
export function openAssistantDb(path: string): DatabaseSync {
	return openTonDb(path, [
		{ version: 1, up: SCHEMA_V1 },
		{ version: 2, up: SCHEMA_V2 },
		{ version: 3, up: SCHEMA_V3 },
		{ version: 4, up: "ALTER TABLE items ADD COLUMN auto_kind TEXT;" },
		{
			version: 5,
			up: "CREATE INDEX IF NOT EXISTS idx_events_action_id ON events(action, id);",
		},
		{
			version: 6,
			up: "ALTER TABLE items ADD COLUMN needs_approval INTEGER NOT NULL DEFAULT 0;",
		},
		{
			version: 7,
			up: "ALTER TABLE items ADD COLUMN needs_answer INTEGER NOT NULL DEFAULT 0;",
		},
		{
			version: 8,
			up: `
UPDATE items SET needs_answer = 1
 WHERE state NOT IN ('done', 'deleted')
   AND id IN (
     SELECT e.item_id FROM events e
      WHERE e.action = 'agent_note'
        AND json_extract(e.detail, '$.status') = 'waiting_user'
        AND coalesce(json_extract(e.detail, '$.approval'), 0) = 0
        AND e.id = (SELECT MAX(x.id) FROM events x
                     WHERE x.item_id = e.item_id AND x.action = 'agent_note')
   );
UPDATE items SET needs_approval = 1
 WHERE state NOT IN ('done', 'deleted')
   AND id IN (
     SELECT e.item_id FROM events e
      WHERE e.action = 'agent_note'
        AND json_extract(e.detail, '$.status') = 'waiting_user'
        AND json_extract(e.detail, '$.approval') = 1
        AND e.id = (SELECT MAX(x.id) FROM events x
                     WHERE x.item_id = e.item_id AND x.action = 'agent_note')
   );`,
		},
		{
			version: 9,
			up: `
CREATE TABLE IF NOT EXISTS outbound_mail (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  ts           TEXT NOT NULL,
  item_id      TEXT,
  account      TEXT NOT NULL,
  from_addr    TEXT NOT NULL,
  to_addrs     TEXT NOT NULL,
  cc_addrs     TEXT,
  subject      TEXT NOT NULL,
  body_sha256  TEXT NOT NULL,
  dedupe_key   TEXT NOT NULL,
  message_id   TEXT,
  reason       TEXT
);
CREATE INDEX IF NOT EXISTS idx_outbound_mail_ts ON outbound_mail(ts);
CREATE INDEX IF NOT EXISTS idx_outbound_mail_key ON outbound_mail(dedupe_key, ts);
CREATE INDEX IF NOT EXISTS idx_outbound_mail_item ON outbound_mail(item_id, ts);
`,
		},
		{
			version: 10,
			up: "ALTER TABLE outbound_mail ADD COLUMN body_preview TEXT;",
		},
		{
			// v8 derived flags from the newest agent note; add a cleanup for rows that closed or
			// reopened after that note, which used to leave a stale "待回复/待确认" badge and make
			// autoHandle skip the new occurrence.
			version: 11,
			up: `
UPDATE items
   SET needs_answer = 0, needs_approval = 0
 WHERE (needs_answer = 1 OR needs_approval = 1)
   AND (
     state IN ('done', 'dropped', 'expired', 'deleted', 'new', 'working')
     OR EXISTS (
       SELECT 1 FROM events e
        WHERE e.item_id = items.id
          AND e.action = 'reopen'
          AND e.id > COALESCE((
            SELECT MAX(x.id) FROM events x
             WHERE x.item_id = items.id
               AND x.action = 'agent_note'
               AND json_extract(x.detail, '$.status') = 'waiting_user'
          ), 0)
     )
   );`,
		},
		{
			// Duplicate candidates merged into an open item: the alias keeps the duplicate's stable
			// source key from being ingested again, while the canonical item shows the merged count.
			version: 12,
			up: `
CREATE TABLE IF NOT EXISTS item_duplicates (
  server         TEXT NOT NULL,
  stream         TEXT NOT NULL,
  item_key       TEXT NOT NULL,
  canonical_id   TEXT NOT NULL,
  title          TEXT NOT NULL,
  context        TEXT NOT NULL DEFAULT '',
  observed_at    TEXT NOT NULL,
  first_seen_at  TEXT NOT NULL,
  last_seen_at   TEXT NOT NULL,
  PRIMARY KEY (server, stream, item_key)
);
CREATE INDEX IF NOT EXISTS idx_item_duplicates_canonical ON item_duplicates(canonical_id);
`,
		},
	]);
}
