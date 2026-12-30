#!/usr/bin/env node
import { setupCli } from "./cli/setup.ts";
import { setDangerGuardEnabled } from "./core/danger-safety.ts";
import { sanitizeTonProcessEnv } from "./core/guard-env.ts";
import { main } from "./main.ts";

const argv = process.argv.slice(2);
// Guard env belongs to the external agent's shell only. `guard-shell` itself keeps it so the
// wrapped shell and PATH shims keep working; every other ton invocation (daemons, collector,
// schedule jobs, deploys) starts from a clean environment instead of inheriting stale shims.
// A delegated ton work agent marks itself with TON_DANGER_GUARD_ONCE so the guard stays active
// in-process without leaking the marker to its children.
if (argv[0] !== "guard-shell" && sanitizeTonProcessEnv(process.env)) setDangerGuardEnabled(true);
setupCli();
main(argv);
