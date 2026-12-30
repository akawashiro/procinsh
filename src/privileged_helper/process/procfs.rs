//! Read bounded procfs data and decode process counters.
//!
//! # Interface
//!
//! | Definition | Visibility | Kind / signature |
//! | --- | --- | --- |
//! | [`Stat`] | `pub(super)` | `struct Stat` |
//! | [`page_size`] | `pub(super)` | `fn page_size() -> u64` |
//! | [`ticks_per_second`] | `pub(in crate::privileged_helper)` | `fn ticks_per_second() -> f64` |
//! | [`read_bounded_bytes`] | `pub(super)` | `fn read_bounded_bytes(reader: impl `[`Read`]`, limit: usize) -> `[`Result`]`<`[`Vec`]`<u8>>` |
//! | [`read_executable_header`] | `pub(super)` | `fn read_executable_header(id: `[`ProcessId`]`) -> Option<[u8; 20]>` |
//! | [`read_procfs_text`] | `pub(super)` | `fn read_procfs_text(path: &str) -> `[`Result`]`<`[`String`]`>` |
//! | [`read_process_stat`] | `pub(super)` | `fn read_process_stat(path: &str) -> `[`Result`]`<`[`Stat`]`>` |
//! | [`read_procfs_fields`] | `pub(in crate::privileged_helper)` | `fn read_procfs_fields(path: &str) -> `[`Result`]`<`[`HashMap`]`<`[`String`]`, `[`String`]`>>` |
//! | [`parse_procfs_u64_field`] | `pub(super)` | `fn parse_procfs_u64_field(fields: &`[`HashMap`]`<`[`String`]`, `[`String`]`>, key: &str) -> `[`Option`]`<u64>` |
//! | [`read_process_io_stats`] | `pub(super)` | `fn read_process_io_stats(id: `[`ProcessId`]`) -> `[`Result`]`<`[`IoStats`]`>` |

use crate::ipc::schema::ProcessId;
use anyhow::{Context, Result, anyhow, ensure};
use std::{collections::HashMap, fs, io::Read};

#[derive(Debug, Clone)]
pub(super) struct Stat {
    pub(super) pid: i32,
    pub(super) parent_pid: i32,
    pub(super) name: String,
    pub(super) state: String,
    pub(super) ticks: u64,
    pub(super) start_time: u64,
    pub(super) minor_faults: u64,
    pub(super) major_faults: u64,
    pub(super) priority: i64,
    pub(super) nice: i64,
    pub(super) thread_count: u32,
    pub(super) vms: u64,
    pub(super) rss: u64,
    pub(super) cpu: i32,
    pub(super) policy: u32,
}

pub(super) fn page_size() -> u64 {
    unsafe { libc::sysconf(libc::_SC_PAGESIZE) }.max(1) as u64
}

pub(in crate::privileged_helper) fn ticks_per_second() -> f64 {
    unsafe { libc::sysconf(libc::_SC_CLK_TCK) }.max(1) as f64
}

fn parse_process_stat(text: &str) -> Result<Stat> {
    let open = text.find('(').context("stat: missing comm")?;
    let close = text.rfind(')').context("stat: missing comm end")?;
    ensure!(close > open, "stat: invalid comm");
    let f: Vec<_> = text[close + 1..].split_whitespace().collect();
    let number = |i: usize| -> Result<u64> {
        f.get(i)
            .context("stat: missing field")?
            .parse()
            .context("stat: invalid number")
    };
    let signed = |i: usize| -> Result<i64> {
        f.get(i)
            .context("stat: missing field")?
            .parse()
            .context("stat: invalid signed number")
    };
    Ok(Stat {
        pid: text[..open].trim().parse()?,
        parent_pid: signed(1)? as i32,
        name: text[open + 1..close].to_owned(),
        state: f.first().context("stat: missing state")?.to_string(),
        ticks: number(11)?.saturating_add(number(12)?),
        start_time: number(19)?,
        minor_faults: number(7)?,
        major_faults: number(9)?,
        priority: signed(15)?,
        nice: signed(16)?,
        thread_count: number(17)? as u32,
        vms: number(20)?,
        rss: (signed(21)?.max(0) as u64).saturating_mul(page_size()),
        cpu: signed(36)? as i32,
        policy: number(38)? as u32,
    })
}

/// Read at most `limit` bytes, rejecting input that contains any additional byte.
pub(super) fn read_bounded_bytes(reader: impl Read, limit: usize) -> Result<Vec<u8>> {
    let mut bytes = Vec::new();
    reader.take(limit as u64 + 1).read_to_end(&mut bytes)?;
    ensure!(
        bytes.len() <= limit,
        "The read limit of {limit} bytes was exceeded."
    );
    Ok(bytes)
}

/// Bounds procfs text allocation even when a target creates very large maps.
pub(super) fn read_procfs_text(path: &str) -> Result<String> {
    const MAX_TEXT: u64 = 16 * 1024 * 1024;
    let mut text = String::new();
    fs::File::open(path)?
        .take(MAX_TEXT + 1)
        .read_to_string(&mut text)?;
    ensure!(
        text.len() as u64 <= MAX_TEXT,
        "procfs text exceeds 16 MiB limit"
    );
    Ok(text)
}

pub(super) fn read_process_stat(path: &str) -> Result<Stat> {
    parse_process_stat(&read_procfs_text(path).with_context(|| format!("read {path}"))?)
}

pub(in crate::privileged_helper) fn read_procfs_fields(
    path: &str,
) -> Result<HashMap<String, String>> {
    Ok(read_procfs_text(path)?
        .lines()
        .filter_map(|line| line.split_once(':'))
        .map(|(k, v)| (k.to_owned(), v.trim().to_owned()))
        .collect())
}

pub(super) fn parse_procfs_u64_field(fields: &HashMap<String, String>, key: &str) -> Option<u64> {
    fields.get(key)?.split_whitespace().next()?.parse().ok()
}

use crate::ipc::model::process::IoStats;

pub(super) fn read_process_io_stats(id: ProcessId) -> Result<IoStats> {
    let pid = id.pid;
    let f = read_procfs_fields(&format!("/proc/{pid}/io"))?;
    Ok(IoStats {
        read_bytes: parse_procfs_u64_field(&f, "read_bytes")
            .ok_or_else(|| anyhow!("missing read_bytes"))?,
        write_bytes: parse_procfs_u64_field(&f, "write_bytes")
            .ok_or_else(|| anyhow!("missing write_bytes"))?,
    })
}

pub(super) fn read_executable_header(id: ProcessId) -> Option<[u8; 20]> {
    let pid = id.pid;
    let mut header = [0; 20];
    fs::File::open(format!("/proc/{pid}/exe"))
        .and_then(|mut file| file.read_exact(&mut header))
        .ok()?;
    Some(header)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stat_handles_spaces_and_parentheses_and_signed_priority() {
        let mut f = vec!["0"; 50];
        f[0] = "S";
        f[1] = "7";
        f[11] = "20";
        f[12] = "3";
        f[15] = "-40";
        f[19] = "918";
        f[21] = "-1";
        let stat = parse_process_stat(&format!("42 (a ) tricky (name)) {}", f.join(" "))).unwrap();
        assert_eq!(stat.name, "a ) tricky (name)");
        assert_eq!(stat.parent_pid, 7);
        assert_eq!(stat.ticks, 23);
        assert_eq!(stat.priority, -40);
        assert_eq!(stat.start_time, 918);
        assert_eq!(stat.rss, 0);
        assert!(parse_process_stat("42 (bad) S").is_err());
    }
}

#[cfg(test)]
mod limit_tests {
    use super::*;

    #[test]
    fn read_limited_rejects_oversized_input() {
        assert!(read_bounded_bytes(&b"1234"[..], 3).is_err());
    }

    #[test]
    fn rejects_oversized_procfs_text_before_parsing() {
        let path =
            std::env::temp_dir().join(format!("procinsh-procfs-limit-{}", std::process::id()));
        let file = fs::File::create(&path).unwrap();
        file.set_len(16 * 1024 * 1024 + 1).unwrap();
        let result = read_procfs_text(path.to_str().unwrap());
        fs::remove_file(path).unwrap();
        assert!(result.unwrap_err().to_string().contains("16 MiB limit"));
    }
}
