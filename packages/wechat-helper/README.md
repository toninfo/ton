# ton-wechat-helper

Read-only helper for WeChat 4.x on Windows. The ton collector calls it when a native
`sqlcipher` binary is not available. It never writes to the live database and never sends data
anywhere.

## Commands

```text
ton-wechat-helper keyscan [--db-dir DIR] [--json]
ton-wechat-helper dump --db PATH --key HEX [--limit N]
ton-wechat-helper names --db PATH --key HEX
```

- `keyscan` scans `WeChat.exe` / `Weixin.exe` process memory for SQLCipher keys
  (`x'<64 hex><32 hex salt>'` and bare 64-hex tokens). With `--db-dir` it validates candidates
  against `message/message_*.db` and fills in the salt of the database that opened.
  Needs Administrator (SeDebugPrivilege); output is a JSON object:
  `{"schema":1,"platform":"windows","processes":[...],"keys":[{"encKey":"...","salt":"...","db":"..."}]}`
- `dump` opens an encrypted message DB read-only and prints one JSON object per message row.
  Binary columns are hex-encoded (`content_hex`, `source_hex`, `packed_hex`).
- `names` prints `Name2Id` as `{"schema":1,"names":[[rowid,"user_name"],...]}`.

The SQLCipher codec is bundled (SQLCipher + libtomcrypt inside `sqlcipher-src`), so the resulting
binary has no OpenSSL DLL dependency.

## Build on Windows

Requirements:

- Rust stable (MSVC toolchain)
- Visual Studio Build Tools (VC toolset + Windows SDK)
- [Strawberry Perl](https://strawberryperl.com/) on `PATH` (OpenSSL's build scripts need it when
  `bundled-sqlcipher-vendored-openssl` is enabled)

```bat
call "C:\Program Files\Microsoft Visual Studio\18\Community\Common7\Tools\VsDevCmd.bat" -arch=x64 -no_logo
set PATH=C:\Strawberry\perl\bin;C:\Strawberry\c\bin;%PATH%
cargo build --release
```

The binary is `target\release\ton-wechat-helper.exe`.

## Configure ton

`~/.ton/agent/kb/wechat.json`:

```json
{
  "selfIds": ["wxid_your_account"],
  "helper": "C:\\Tools\\ton-wechat-helper.exe"
}
```

- `helper` (or `keyScan.command`) makes the collector use the helper for `keyscan`, `dump` and
  `names`; `sqlcipher` is not required.
- `keyScan.cacheFile` optionally overrides the key cache path (default
  `~/.ton/agent/kb/wechat-keys.json`, TTL 10 minutes).
- Without `helper` the collector keeps the Linux behaviour: `/proc/<pid>/mem` key scan plus the
  `sqlcipher` CLI.

## Limits

- Only ASCII-hex key material is recovered. A live WeChat build that keeps the key exclusively as
  raw 32-byte binary without an ASCII copy will not be found; then run the collector on the Linux
  host or add a raw-key scanner later.
- `dump` reads every `Msg_%` table up to `--limit` rows per table (default 20000).
- Message content zstd decompression is done by ton, not this helper.
