//! Read bounded target-process memory and manage the acquisition privacy flag.
//!
//! # Interface
//!
//! | Definition | Visibility | Kind / signature |
//! | --- | --- | --- |
//! | [`acquire_memory_window`] | `pub(in crate::privileged_helper)` | `fn acquire_memory_window(id: `[`ProcessId`]`, mapping_start: u64, mapping_end: u64, address: u64, instruction_context: bool) -> `[`Result`]`<`[`MemoryWindow`]`>` |
//! | [`enable_privacy`] | `pub(in crate::privileged_helper)` | `fn enable_privacy()` |
//! | [`privacy_enabled`] | `pub(in crate::privileged_helper)` | `fn privacy_enabled() -> bool` |
//! | [`read_process_memory`] | `pub(super)` | `fn read_process_memory(pid: i32, address: u64, length: usize) -> `[`Result`]`<`[`Vec`]`<u8>>` |
//! | [`read_preceding_instruction_bytes`] | `pub(super)` | `fn read_preceding_instruction_bytes(pid: i32, mapping_start: u64, address: u64, instructions: usize) -> `[`Vec`]`<u8>` |

use super::{
    maps::read_maps, permission_help, procfs::read_executable_header, validate_process_id,
};
use crate::ipc::{
    model::memory::memory_map_contains,
    schema::{CALLER_CONTEXT_INSTRUCTIONS, MemoryWindow, ProcessId},
};
use anyhow::{Result, bail, ensure};
use std::sync::atomic::{AtomicBool, Ordering};

const WINDOW_SIZE: u64 = 256;
const MAX_READ: usize = 65536;

/// Set once at startup by `--privacy`: no process memory or environment is read.
static PRIVACY: AtomicBool = AtomicBool::new(false);

pub(in crate::privileged_helper) fn enable_privacy() {
    PRIVACY.store(true, Ordering::Relaxed);
}

pub(in crate::privileged_helper) fn privacy_enabled() -> bool {
    PRIVACY.load(Ordering::Relaxed)
}

/// Read memory through a kernel task ID, including a non-leader thread TID.
/// Callers validate the containing process identity around acquisition.
pub(super) fn read_process_memory(pid: i32, address: u64, length: usize) -> Result<Vec<u8>> {
    ensure!(
        !privacy_enabled(),
        "Process memory is not read in privacy mode."
    );
    ensure!(
        (1..=MAX_READ).contains(&length),
        "length must be 1..=65536 bytes"
    );
    ensure!(
        address.checked_add(length as u64).is_some(),
        "address range overflow"
    );
    let mut bytes = vec![0u8; length];
    let local = libc::iovec {
        iov_base: bytes.as_mut_ptr().cast(),
        iov_len: length,
    };
    let remote = libc::iovec {
        iov_base: address as *mut libc::c_void,
        iov_len: length,
    };
    // SAFETY: local points at an allocated buffer; the kernel validates remote memory.
    let count = unsafe { libc::process_vm_readv(pid, &local, 1, &remote, 1, 0) };
    if count < 0 {
        bail!(permission_help(
            "process_vm_readv",
            std::io::Error::last_os_error()
        ));
    }
    bytes.truncate(count as usize);
    Ok(bytes)
}

/// A short read lacks the bytes adjacent to the instruction boundary.
pub(super) fn read_preceding_instruction_bytes(
    pid: i32,
    mapping_start: u64,
    address: u64,
    instructions: usize,
) -> Vec<u8> {
    // The longest supported instruction is 15 bytes on x86-64.
    let length = (address - mapping_start).min(15 * instructions as u64);
    if length > 0
        && let Ok(bytes) = read_process_memory(pid, address - length, length as usize)
        && bytes.len() == length as usize
    {
        return bytes;
    }
    Vec::new()
}

/// Read a window within the expected live mapping without stopping the target.
/// Compare the mapping on both sides of acquisition before releasing bytes.
pub(in crate::privileged_helper) fn acquire_memory_window(
    id: ProcessId,
    mapping_start: u64,
    mapping_end: u64,
    address: u64,
    instruction_context: bool,
) -> Result<MemoryWindow> {
    ensure!(
        !privacy_enabled(),
        "Process memory is unavailable in privacy mode."
    );
    ensure!(
        (mapping_start..mapping_end).contains(&address),
        "Address is outside the requested mapping."
    );
    validate_process_id(id)?;
    let map = read_maps(id)?
        .into_iter()
        .find(|map| map.start == mapping_start && map.end == mapping_end)
        .ok_or_else(|| anyhow::anyhow!("Memory mapping changed."))?;
    ensure!(map.readable, "Memory mapping is not readable.");
    let requested_length = (map.end - address).min(WINDOW_SIZE) as u16;
    let executable_header = map.executable.then(|| read_executable_header(id)).flatten();
    let bytes = read_process_memory(id.pid, address, usize::from(requested_length));
    let preceding = if instruction_context && executable_header.is_some() && bytes.is_ok() {
        read_preceding_instruction_bytes(id.pid, map.start, address, CALLER_CONTEXT_INSTRUCTIONS)
    } else {
        Vec::new()
    };
    let current_maps = read_maps(id);
    validate_process_id(id)?;
    ensure!(
        current_maps?
            .iter()
            .any(|current| memory_map_contains(current, address) && *current == map),
        "Memory mapping changed."
    );
    let bytes = bytes?;
    ensure!(!bytes.is_empty(), "No process memory could be read.");
    Ok(MemoryWindow {
        process_id: id,
        address,
        requested_length,
        executable: map.executable,
        executable_header,
        preceding,
        bytes,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_own_memory_and_rejects_invalid_ranges() {
        let value = *b"procinsh";
        let pid = std::process::id() as i32;
        assert_eq!(
            read_process_memory(pid, value.as_ptr() as u64, value.len()).unwrap(),
            value
        );
        assert!(read_process_memory(pid, 0, MAX_READ + 1).is_err());
        assert!(read_process_memory(pid, u64::MAX, 16).is_err());
    }

    #[test]
    fn only_requested_code_context_reads_before_the_selected_address() {
        let id =
            crate::privileged_helper::process::read_process_id(std::process::id() as i32).unwrap();
        let maps = read_maps(id).unwrap();
        let code = maps
            .iter()
            .find(|map| map.readable && map.executable)
            .unwrap();
        let window = |offset, context| {
            acquire_memory_window(id, code.start, code.end, code.start + offset, context).unwrap()
        };
        let first = window(0, true);
        assert!(first.preceding.is_empty());
        let normal = window(12, false);
        assert!(normal.preceding.is_empty());
        let selected = window(12, true);
        assert_eq!(selected.preceding, first.bytes[..12]);
        assert_eq!(selected.address, normal.address);
        assert_eq!(selected.bytes, normal.bytes);
        assert_eq!(selected.requested_length, normal.requested_length);
        assert_eq!(window(512, true).preceding.len(), 120);
        let data = maps
            .iter()
            .find(|map| map.readable && !map.executable)
            .unwrap();
        assert!(
            acquire_memory_window(id, data.start, data.end, data.start + 12, true)
                .unwrap()
                .preceding
                .is_empty()
        );
    }
}
