//! Capture bounded instruction bytes from the sampled PC for main-side decoding.
//!
//! # Interface
//!
//! | Definition | Visibility | Kind / signature |
//! | --- | --- | --- |
//! | [`capture_instruction_bytes`] | `pub(super)` | `fn capture_instruction_bytes( id: `[`ProcessId`]`, rip: u64, maps: &[`[`MemoryMap`]`], ) -> `[`InstructionBytes`] |
//!
//! [`InstructionBytes`], defined in the shared acquisition module.

use crate::ipc::schema::ProcessId;
use crate::{ipc::model::memory::MemoryMap, privileged_helper::process::memory};

const MAX_BYTES: usize = 256;

use crate::ipc::acquisition::InstructionBytes;

fn empty_instruction_bytes(address: u64) -> InstructionBytes {
    InstructionBytes {
        preceding_bytes: Vec::new(),
        address,
        bytes: Vec::new(),
        error: None,
    }
}

/// Best-effort read after sampling; mutable code may have changed.
pub(super) fn capture_instruction_bytes(
    id: ProcessId,
    rip: u64,
    maps: &[MemoryMap],
) -> InstructionBytes {
    use crate::ipc::model::memory::memory_map_contains;

    let pid = id.pid;

    let mut result = empty_instruction_bytes(rip);
    let Some(map) = maps.iter().find(|m| memory_map_contains(m, rip)) else {
        result.error = Some("PC is outside the memory mappings.".into());
        return result;
    };
    let length = (map.end - rip).min(MAX_BYTES as u64) as usize;
    match memory::read_process_memory(pid, rip, length) {
        Ok(bytes) => {
            if bytes.len() < length {
                result.error = Some(format!(
                    "Only some instruction bytes were read ({} / {length} bytes).",
                    bytes.len()
                ));
            }
            result.bytes = bytes;
        }
        Err(error) => result.error = Some(format!("Could not read instruction bytes: {error:#}")),
    }
    result.preceding_bytes = memory::read_preceding_instruction_bytes(pid, map.start, rip);
    result
}

#[cfg(test)]
mod tests {

    #[test]
    fn live_pc_captures_the_full_frame_context() {
        let bytes = [0x90u8; 256];
        let base = bytes.as_ptr() as u64;
        let map = crate::ipc::model::memory::parse_map(&format!(
            "{base:x}-{:x} r-xp 0 00:00 0",
            base + bytes.len() as u64
        ))
        .unwrap();
        let id =
            crate::privileged_helper::process::read_process_id(std::process::id() as i32).unwrap();
        let code = super::capture_instruction_bytes(id, base + 128, &[map]);
        assert_eq!(code.preceding_bytes, bytes[8..128]);
        assert_eq!(code.bytes, bytes[128..]);
    }

    #[test]
    fn reads_mapping_boundary_and_retains_captured_bytes_after_memory_changes() {
        let mut bytes = [0x55u8, 0xc3];
        let address = bytes.as_ptr() as u64;
        let map = crate::ipc::model::memory::parse_map(&format!(
            "{address:x}-{:x} r-xp 0 00:00 0",
            address + 2
        ))
        .unwrap();
        let id =
            crate::privileged_helper::process::read_process_id(std::process::id() as i32).unwrap();
        let code = super::capture_instruction_bytes(id, address, std::slice::from_ref(&map));
        assert_eq!(code.bytes.len(), 2);
        assert!(code.preceding_bytes.is_empty());
        let second = super::capture_instruction_bytes(id, address + 1, &[map]);
        assert_eq!(second.preceding_bytes, [0x55]);
        assert_eq!(second.bytes, [0xc3]);
        bytes.fill(0x90);
        assert_eq!(code.bytes, [0x55, 0xc3]);
        assert!(
            super::capture_instruction_bytes(id, address, &[])
                .error
                .is_some()
        );
    }
}
