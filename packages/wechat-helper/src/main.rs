//! ton-wechat-helper: read-only WeChat 4.x helper for Windows.
//!
//! - `keyscan`: scan WeChat process memory for SQLCipher keys (`x'<key><salt>'` and bare
//!   64-hex candidates), optionally validating each candidate against `message/*.db`.
//! - `dump`: open an encrypted message DB read-only and print one JSON row per message.
//!
//! The helper never writes to the live DB and never prints the key except in the JSON result the
//! caller explicitly asked for.

use std::fs;
use std::io::{self, BufWriter, Write};
use std::path::{Path, PathBuf};
use std::process::ExitCode;

use rusqlite::types::ValueRef;
use rusqlite::{Connection, OpenFlags};
use serde_json::json;

const SQLCIPHER_PRAGMAS: &str = "PRAGMA cipher_page_size = 4096; \
    PRAGMA kdf_iter = 256000; \
    PRAGMA cipher_hmac_algorithm = HMAC_SHA512; \
    PRAGMA cipher_kdf_algorithm = PBKDF2_HMAC_SHA512; \
    PRAGMA query_only = ON;";

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().collect();
    match args.get(1).map(String::as_str) {
        Some("keyscan") => cmd_keyscan(&args[2..]),
        Some("dump") => cmd_dump(&args[2..]),
        Some("names") => cmd_names(&args[2..]),
        Some("-h" | "--help" | "help") | None => {
            print_help();
            ExitCode::SUCCESS
        }
        Some(other) => {
            eprintln!("unknown command: {other}");
            print_help();
            ExitCode::from(2)
        }
    }
}

fn print_help() {
    eprintln!(
        "ton-wechat-helper {}\n\n\
         Usage:\n  \
         ton-wechat-helper keyscan [--db-dir DIR] [--json]\n  \
         ton-wechat-helper dump --db PATH --key HEX [--limit N]\n  \
         ton-wechat-helper names --db PATH --key HEX\n\n\
         keyscan is Windows-only. dump works on any platform with the bundled SQLCipher.",
        env!("CARGO_PKG_VERSION")
    );
}

fn flag<'a>(args: &'a [String], name: &str) -> Option<&'a str> {
    args.iter()
        .position(|arg| arg == name)
        .and_then(|index| args.get(index + 1))
        .map(String::as_str)
}

fn has_flag(args: &[String], name: &str) -> bool {
    args.iter().any(|arg| arg == name)
}

fn is_hex(value: &str) -> bool {
    !value.is_empty() && value.len() % 2 == 0 && value.bytes().all(|b| b.is_ascii_hexdigit())
}

fn hex(data: &[u8]) -> String {
    const TABLE: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(data.len() * 2);
    for &byte in data {
        out.push(TABLE[(byte >> 4) as usize] as char);
        out.push(TABLE[(byte & 0x0f) as usize] as char);
    }
    out
}

fn open_encrypted(db: &Path, key: &str) -> rusqlite::Result<Connection> {
    let conn = Connection::open_with_flags(db, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    // Key is validated hex, so interpolating it cannot inject SQL. SQLCipher expects the raw-key
    // form in double quotes: PRAGMA key = "x'<64 hex>'".
    conn.execute_batch(&format!(
        "PRAGMA key = \"x'{key}'\";\n{SQLCIPHER_PRAGMAS}"
    ))?;
    Ok(conn)
}

fn can_open(db: &Path, key: &str) -> bool {
    match open_encrypted(db, key) {
        Ok(conn) => conn
            .query_row("SELECT count(*) FROM sqlite_master", [], |row| {
                row.get::<_, i64>(0)
            })
            .map(|count| count >= 0)
            .unwrap_or(false),
        Err(_) => false,
    }
}

fn cmd_dump(args: &[String]) -> ExitCode {
    let Some(db) = flag(args, "--db") else {
        eprintln!("dump: missing --db <path>");
        return ExitCode::from(2);
    };
    let Some(key) = flag(args, "--key") else {
        eprintln!("dump: missing --key <64 hex>");
        return ExitCode::from(2);
    };
    if key.len() != 64 || !is_hex(key) {
        eprintln!("dump: --key must be 64 hex characters");
        return ExitCode::from(2);
    }
    let limit = flag(args, "--limit")
        .and_then(|value| value.parse::<i64>().ok())
        .unwrap_or(20_000)
        .clamp(1, 200_000);
    let conn = match open_encrypted(Path::new(db), &key.to_ascii_lowercase()) {
        Ok(conn) => conn,
        Err(error) => {
            eprintln!("dump: cannot open {db}: {error}");
            return ExitCode::FAILURE;
        }
    };
    let tables: Vec<String> = match conn
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'Msg_%'")
        .and_then(|mut stmt| {
            let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;
            Ok(rows.filter_map(Result::ok).collect())
        }) {
        Ok(tables) => tables,
        Err(error) => {
            eprintln!("dump: cannot list tables: {error}");
            return ExitCode::FAILURE;
        }
    };
    if tables.is_empty() {
        eprintln!("dump: no Msg_% tables (wrong key or not a message DB)");
        return ExitCode::FAILURE;
    }
    let stdout = io::stdout();
    let mut out = BufWriter::new(stdout.lock());
    for table in tables {
        if !table
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_')
        {
            continue;
        }
        let sql = format!(
            "SELECT local_id, local_type, create_time, real_sender_id, \
             message_content, IFNULL(WCDB_CT_message_content,0), \
             source, IFNULL(WCDB_CT_source,0), packed_info_data \
             FROM \"{table}\" ORDER BY create_time ASC LIMIT {limit}"
        );
        let mut stmt = match conn.prepare(&sql) {
            Ok(stmt) => stmt,
            Err(error) => {
                eprintln!("dump: skip {table}: {error}");
                continue;
            }
        };
        let rows = stmt.query_map([], |row| {
            Ok(json!({
                "table": table,
                "local_id": row.get::<_, i64>(0).unwrap_or_default(),
                "local_type": row.get::<_, i64>(1).unwrap_or_default(),
                "create_time": row.get::<_, i64>(2).unwrap_or_default(),
                "real_sender_id": row.get::<_, i64>(3).unwrap_or_default(),
                "content_hex": hex(&cell_bytes(row, 4)),
                "content_type": row.get::<_, i64>(5).unwrap_or_default(),
                "source_hex": hex(&cell_bytes(row, 6)),
                "source_type": row.get::<_, i64>(7).unwrap_or_default(),
                "packed_hex": hex(&cell_bytes(row, 8)),
            }))
        });
        let Ok(rows) = rows else {
            continue;
        };
        for row in rows.flatten() {
            if writeln!(out, "{row}").is_err() {
                return ExitCode::FAILURE;
            }
        }
    }
    ExitCode::SUCCESS
}

fn cmd_names(args: &[String]) -> ExitCode {
    let Some(db) = flag(args, "--db") else {
        eprintln!("names: missing --db <path>");
        return ExitCode::from(2);
    };
    let Some(key) = flag(args, "--key") else {
        eprintln!("names: missing --key <64 hex>");
        return ExitCode::from(2);
    };
    if key.len() != 64 || !is_hex(key) {
        eprintln!("names: --key must be 64 hex characters");
        return ExitCode::from(2);
    }
    let conn = match open_encrypted(Path::new(db), &key.to_ascii_lowercase()) {
        Ok(conn) => conn,
        Err(error) => {
            eprintln!("names: cannot open {db}: {error}");
            return ExitCode::FAILURE;
        }
    };
    let mut stmt = match conn.prepare("SELECT rowid, user_name FROM Name2Id") {
        Ok(stmt) => stmt,
        Err(error) => {
            eprintln!("names: cannot read Name2Id: {error}");
            return ExitCode::FAILURE;
        }
    };
    let rows = stmt.query_map([], |row| {
        Ok(json!([
            row.get::<_, i64>(0).unwrap_or_default(),
            row.get::<_, String>(1).unwrap_or_default()
        ]))
    });
    let Ok(rows) = rows else {
        return ExitCode::FAILURE;
    };
    let names: Vec<serde_json::Value> = rows.flatten().collect();
    println!("{}", json!({ "schema": 1, "names": names }));
    ExitCode::SUCCESS
}

fn cell_bytes(row: &rusqlite::Row<'_>, index: usize) -> Vec<u8> {
    match row.get_ref(index) {
        Ok(ValueRef::Blob(bytes)) => bytes.to_vec(),
        Ok(ValueRef::Text(text)) => text.to_vec(),
        Ok(ValueRef::Integer(value)) => value.to_string().into_bytes(),
        Ok(ValueRef::Real(value)) => value.to_string().into_bytes(),
        _ => Vec::new(),
    }
}

fn message_dbs(db_dir: &Path) -> Vec<PathBuf> {
    let message_dir = db_dir.join("message");
    let base = if message_dir.is_dir() {
        message_dir
    } else {
        db_dir.to_path_buf()
    };
    let mut dbs = Vec::new();
    if let Ok(entries) = fs::read_dir(&base) {
        for entry in entries.flatten() {
            let path = entry.path();
            if path.is_file()
                && path.extension().and_then(|ext| ext.to_str()) == Some("db")
                && path
                    .file_name()
                    .and_then(|name| name.to_str())
                    .map(|name| name.starts_with("message_"))
                    .unwrap_or(false)
            {
                dbs.push(path);
            }
        }
    }
    dbs.sort();
    dbs
}

fn db_salt(db: &Path) -> Option<String> {
    let data = fs::read(db).ok()?;
    if data.len() < 16 {
        return None;
    }
    Some(hex(&data[..16]))
}

fn cmd_keyscan(args: &[String]) -> ExitCode {
    let want_json = has_flag(args, "--json");
    let db_dir = flag(args, "--db-dir");
    let dbs = db_dir.map(|dir| message_dbs(Path::new(dir))).unwrap_or_default();

    let found = platform_scan();
    let processes = found.processes;
    if !found.supported {
        eprintln!("keyscan: only supported on Windows");
        return ExitCode::FAILURE;
    }

    // Validate candidates: a quoted key carries the salt; bare 64-hex keys are tried against the
    // message DBs (bounded, so a noisy memory scan cannot turn into an unbounded key search).
    let mut keys: Vec<serde_json::Value> = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for candidate in found.keys.iter().take(2000) {
        let mut verified_db: Option<String> = None;
        if candidate.salt.is_some() {
            if let Some(salt) = candidate.salt.as_deref() {
                let db = dbs.iter().find(|db| db_salt(db).as_deref() == Some(salt));
                if let Some(db) = db {
                    if can_open(db, &candidate.enc_key) {
                        verified_db = Some(db.display().to_string());
                    }
                } else if dbs.is_empty() {
                    // No DB to check against; report the pair and let the caller decide.
                    verified_db = None;
                }
            }
        } else {
            for db in dbs.iter().take(8) {
                if can_open(db, &candidate.enc_key) {
                    verified_db = Some(db.display().to_string());
                    break;
                }
            }
        }
        let dedupe = format!("{}:{}", candidate.enc_key, candidate.salt.clone().unwrap_or_default());
        if !seen.insert(dedupe) {
            continue;
        }
        let salt = candidate
            .salt
            .clone()
            .or_else(|| verified_db.as_deref().and_then(|db| db_salt(Path::new(db))));
        keys.push(json!({
            "encKey": candidate.enc_key,
            "salt": salt,
            "db": verified_db,
        }));
    }

    let result = json!({
        "schema": 1,
        "platform": std::env::consts::OS,
        "processes": processes,
        "keys": keys,
    });
    if want_json || !found.keys.is_empty() {
        println!("{result}");
    } else {
        eprintln!("keyscan: no SQLCipher keys found (is WeChat running? admin rights?)");
        println!("{result}");
    }
    ExitCode::SUCCESS
}

struct CandidateKey {
    enc_key: String,
    salt: Option<String>,
}

struct ScanResult {
    supported: bool,
    processes: Vec<serde_json::Value>,
    keys: Vec<CandidateKey>,
}

#[cfg(windows)]
fn platform_scan() -> ScanResult {
    win_scan::scan()
}

#[cfg(not(windows))]
fn platform_scan() -> ScanResult {
    ScanResult {
        supported: false,
        processes: Vec::new(),
        keys: Vec::new(),
    }
}

#[cfg(windows)]
mod win_scan {
    use super::{CandidateKey, ScanResult};
    use std::ffi::c_void;
    use std::mem::size_of;
    use std::ptr::{null, null_mut};

    type Handle = isize;
    type Bool = i32;

    const TH32CS_SNAPPROCESS: u32 = 0x0000_0002;
    const PROCESS_QUERY_INFORMATION: u32 = 0x0400;
    const PROCESS_VM_READ: u32 = 0x0010;
    const MEM_COMMIT: u32 = 0x1000;
    const PAGE_GUARD: u32 = 0x100;
    const PAGE_NOACCESS: u32 = 0x01;
    const TOKEN_ADJUST_PRIVILEGES: u32 = 0x0020;
    const TOKEN_QUERY: u32 = 0x0008;
    const SE_PRIVILEGE_ENABLED: u32 = 0x0002;
    const CHUNK: usize = 4 * 1024 * 1024;

    #[repr(C)]
    struct ProcessEntry32W {
        dw_size: u32,
        cnt_usage: u32,
        th32_process_id: u32,
        th32_default_heap_id: usize,
        th32_module_id: u32,
        cnt_threads: u32,
        th32_parent_process_id: u32,
        pc_pri_class_base: i32,
        dw_flags: u32,
        sz_exe_file: [u16; 260],
    }

    #[repr(C)]
    struct MemoryBasicInformation {
        base_address: usize,
        allocation_base: usize,
        allocation_protect: u32,
        partition_id: u16,
        _pad: u16,
        region_size: usize,
        state: u32,
        protect: u32,
        mbi_type: u32,
    }

    #[repr(C)]
    struct Luid {
        low_part: u32,
        high_part: i32,
    }

    #[repr(C)]
    struct LuidAndAttributes {
        luid: Luid,
        attributes: u32,
    }

    #[repr(C)]
    struct TokenPrivileges {
        privilege_count: u32,
        privileges: [LuidAndAttributes; 1],
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn OpenProcess(access: u32, inherit: Bool, pid: u32) -> Handle;
        fn ReadProcessMemory(
            process: Handle,
            base: *const c_void,
            buffer: *mut c_void,
            size: usize,
            read: *mut usize,
        ) -> Bool;
        fn CloseHandle(handle: Handle) -> Bool;
        fn VirtualQueryEx(
            process: Handle,
            address: *const c_void,
            info: *mut MemoryBasicInformation,
            length: usize,
        ) -> usize;
        fn CreateToolhelp32Snapshot(flags: u32, pid: u32) -> Handle;
        fn Process32FirstW(snapshot: Handle, entry: *mut ProcessEntry32W) -> Bool;
        fn Process32NextW(snapshot: Handle, entry: *mut ProcessEntry32W) -> Bool;
        fn GetCurrentProcess() -> Handle;
    }

    #[link(name = "advapi32")]
    extern "system" {
        fn OpenProcessToken(process: Handle, access: u32, token: *mut Handle) -> Bool;
        fn LookupPrivilegeValueW(system: *const u16, name: *const u16, luid: *mut Luid) -> Bool;
        fn AdjustTokenPrivileges(
            token: Handle,
            disable_all: Bool,
            new_state: *const TokenPrivileges,
            buffer_length: u32,
            previous: *mut c_void,
            return_length: *mut u32,
        ) -> Bool;
    }

    fn wide(value: &str) -> Vec<u16> {
        value.encode_utf16().chain(std::iter::once(0)).collect()
    }

    fn enable_debug_privilege() {
        unsafe {
            let mut token: Handle = 0;
            if OpenProcessToken(GetCurrentProcess(), TOKEN_ADJUST_PRIVILEGES | TOKEN_QUERY, &mut token) == 0 {
                return;
            }
            let name = wide("SeDebugPrivilege");
            let mut luid = Luid {
                low_part: 0,
                high_part: 0,
            };
            if LookupPrivilegeValueW(null(), name.as_ptr(), &mut luid) != 0 {
                let privileges = TokenPrivileges {
                    privilege_count: 1,
                    privileges: [LuidAndAttributes {
                        luid,
                        attributes: SE_PRIVILEGE_ENABLED,
                    }],
                };
                let _ = AdjustTokenPrivileges(
                    token,
                    0,
                    &privileges,
                    size_of::<TokenPrivileges>() as u32,
                    null_mut(),
                    null_mut(),
                );
            }
            let _ = CloseHandle(token);
        }
    }

    fn wechat_processes() -> Vec<(u32, String)> {
        let mut out = Vec::new();
        unsafe {
            let snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
            if snapshot == -1 || snapshot == 0 {
                return out;
            }
            let mut entry: ProcessEntry32W = std::mem::zeroed();
            entry.dw_size = size_of::<ProcessEntry32W>() as u32;
            if Process32FirstW(snapshot, &mut entry) != 0 {
                loop {
                    let len = entry
                        .sz_exe_file
                        .iter()
                        .position(|&ch| ch == 0)
                        .unwrap_or(entry.sz_exe_file.len());
                    let name = String::from_utf16_lossy(&entry.sz_exe_file[..len]);
                    let lower = name.to_ascii_lowercase();
                    if lower == "wechat.exe" || lower == "weixin.exe" {
                        out.push((entry.th32_process_id, name));
                    }
                    if Process32NextW(snapshot, &mut entry) == 0 {
                        break;
                    }
                }
            }
            let _ = CloseHandle(snapshot);
        }
        out
    }

    fn hex_at(data: &[u8], start: usize) -> bool {
        start < data.len() && data[start].is_ascii_hexdigit()
    }

    /// Collect `x'<64hex><32hex>'` pairs and bare 64-hex tokens from one memory buffer.
    fn scan_buffer(data: &[u8], out: &mut Vec<CandidateKey>, seen: &mut std::collections::HashSet<String>) {
        let mut index = 0usize;
        while index + 3 < data.len() {
            // Quoted SQLCipher key: x'<64 hex><32 hex salt>'
            if data[index] == b'x' && data[index + 1] == b'\'' {
                let key_start = index + 2;
                let salt_end = key_start + 96;
                if salt_end < data.len()
                    && data[salt_end] == b'\''
                    && data[key_start..salt_end].iter().all(|b| b.is_ascii_hexdigit())
                {
                    let enc_key = String::from_utf8_lossy(&data[key_start..key_start + 64]).to_ascii_lowercase();
                    let salt = String::from_utf8_lossy(&data[key_start + 64..salt_end]).to_ascii_lowercase();
                    let token = format!("{enc_key}:{salt}");
                    if seen.insert(token) {
                        out.push(CandidateKey {
                            enc_key,
                            salt: Some(salt),
                        });
                    }
                }
            }
            // Bare 64-hex token (Windows 4.x often keeps only the key).
            if hex_at(data, index) && (index == 0 || !hex_at(data, index - 1)) {
                let mut end = index;
                while end < data.len() && data[end].is_ascii_hexdigit() {
                    end += 1;
                }
                if end - index >= 64 && (end == data.len() || !hex_at(data, end)) {
                    let enc_key = String::from_utf8_lossy(&data[index..index + 64]).to_ascii_lowercase();
                    if seen.insert(format!("{enc_key}:")) {
                        out.push(CandidateKey {
                            enc_key,
                            salt: None,
                        });
                    }
                }
                index = end;
                continue;
            }
            index += 1;
        }
    }

    fn readable(protect: u32) -> bool {
        let base = protect & 0xff;
        base != PAGE_NOACCESS && (protect & PAGE_GUARD) == 0
    }

    fn scan_process(pid: u32, out: &mut Vec<CandidateKey>, seen: &mut std::collections::HashSet<String>) {
        unsafe {
            let process = OpenProcess(PROCESS_QUERY_INFORMATION | PROCESS_VM_READ, 0, pid);
            if process == 0 {
                return;
            }
            let mut address = 0usize;
            let mut info: MemoryBasicInformation = std::mem::zeroed();
            let mut buffer = vec![0u8; CHUNK];
            while VirtualQueryEx(
                process,
                address as *const c_void,
                &mut info,
                size_of::<MemoryBasicInformation>(),
            ) == size_of::<MemoryBasicInformation>()
            {
                let region_size = info.region_size;
                if region_size == 0 {
                    break;
                }
                if info.state == MEM_COMMIT && readable(info.protect) && region_size <= 512 * 1024 * 1024 {
                    let mut offset = 0usize;
                    while offset < region_size {
                        let size = CHUNK.min(region_size - offset);
                        let target = (info.base_address + offset) as *const c_void;
                        let mut read = 0usize;
                        if ReadProcessMemory(process, target, buffer.as_mut_ptr() as *mut c_void, size, &mut read) != 0
                            && read > 0
                        {
                            scan_buffer(&buffer[..read], out, seen);
                        }
                        offset += size;
                    }
                }
                match address.checked_add(region_size) {
                    Some(next) if next > address => address = next,
                    _ => break,
                }
            }
            let _ = CloseHandle(process);
        }
    }

    pub fn scan() -> ScanResult {
        enable_debug_privilege();
        let processes = wechat_processes();
        let mut keys = Vec::new();
        let mut seen = std::collections::HashSet::new();
        for (pid, _name) in &processes {
            scan_process(*pid, &mut keys, &mut seen);
        }
        ScanResult {
            supported: true,
            processes: processes
                .iter()
                .map(|(pid, name)| serde_json::json!({ "pid": pid, "name": name }))
                .collect(),
            keys,
        }
    }
}
