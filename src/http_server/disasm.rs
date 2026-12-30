//! Decode captured instruction bytes in the unprivileged HTTP process.
//!
//! # Interface
//!
//! | Definition | Visibility | Kind / signature |
//! | --- | --- | --- |
//! | [`SampledDisassembly`] | `pub(super)` | `struct SampledDisassembly<'a>` |
//! | [`decode_sample`] | `pub(super)` | `fn decode_sample(code: &`[`InstructionBytes`]`, architecture: `[`Option`]`<`[`Architecture`]`>) -> `[`Result`]`<`[`SampledDisassembly`]`<'_>>` |
//! | [`decode_instruction_window`] | `pub(super)` | `fn decode_instruction_window(window: `[`InstructionWindow`]`) -> `[`Result`]`<`[`Value`]`> |
//!

use crate::http_server::analysis::snapshot::architecture::{
    Architecture, architecture_from_elf_header,
};
use crate::http_server::model::memory::hex;
use crate::ipc::acquisition::InstructionBytes;
use crate::ipc::schema::ProcessId;
use crate::ipc::schema::{DISASSEMBLY_RADIUS, FRAME_CONTEXT_INSTRUCTIONS, InstructionWindow};
use anyhow::Result;
use capstone::prelude::*;
use serde::Serialize;
use serde_json::Value;

const MAX_BYTES: usize = 256;
const MAX_INSTRUCTIONS: usize = 32;

#[derive(Serialize)]
struct Instruction {
    address: String,
    bytes: Vec<u8>,
    text: String,
}

#[derive(Default)]
struct DecodedInstructions {
    previous_instructions: Vec<Instruction>,
    instructions: Vec<Instruction>,
    error: Option<String>,
}

#[derive(Serialize)]
struct SampledInstruction {
    #[serde(flatten)]
    instruction: Instruction,
    current: bool,
}

#[derive(Serialize)]
pub(super) struct SampledDisassembly<'a> {
    #[serde(serialize_with = "hex")]
    address: u64,
    bytes: &'a [u8],
    previous_instructions: Vec<SampledInstruction>,
    instructions: Vec<SampledInstruction>,
    error: Option<String>,
}

#[derive(Serialize)]
struct FrameDisassembly<'a> {
    process_id: ProcessId,
    #[serde(serialize_with = "hex")]
    address: u64,
    architecture: Option<Architecture>,
    previous_instructions: &'a [Instruction],
    instructions: &'a [Instruction],
    read_error: Option<String>,
    decode_error: Option<String>,
}

fn format_instruction(instruction: &capstone::Insn<'_>) -> Instruction {
    let mnemonic = instruction.mnemonic().unwrap_or("");
    let operands = instruction.op_str().unwrap_or("");
    let text = if operands.is_empty() {
        mnemonic.into()
    } else {
        format!("{mnemonic} {operands}")
    };
    Instruction {
        address: format!("0x{:016x}", instruction.address()),
        bytes: instruction.bytes().to_vec(),
        text,
    }
}

/// Decode the longest available run through the byte before the focus, then
/// keep the last few instructions. Starting earlier helps the x86 decoder
/// recover instruction boundaries before the visible rows.
fn decode_previous(
    decoder: &Capstone,
    architecture: Architecture,
    pc: u64,
    prefix: &[u8],
) -> Vec<Instruction> {
    let (step, max_bytes) = match architecture {
        Architecture::X86_64 => (1, 15 * FRAME_CONTEXT_INSTRUCTIONS),
        Architecture::Aarch64 => (4, 4 * FRAME_CONTEXT_INSTRUCTIONS),
    };
    for count in (1..=prefix.len().min(max_bytes) / step).rev() {
        let size = count * step;
        if size as u64 > pc {
            continue;
        }
        let Ok(decoded) = decoder.disasm_all(&prefix[prefix.len() - size..], pc - size as u64)
        else {
            continue;
        };
        let Some(last) = decoded.last() else {
            continue;
        };
        if last.address() + last.len() as u64 != pc {
            continue;
        }
        return decoded[decoded.len().saturating_sub(FRAME_CONTEXT_INSTRUCTIONS)..]
            .iter()
            .map(format_instruction)
            .collect();
    }
    Vec::new()
}

/// Start at a known instruction boundary and stop on invalid bytes.
fn decode_instructions(
    address: u64,
    bytes: &[u8],
    prefix: &[u8],
    architecture: Option<Architecture>,
    max_instructions: usize,
) -> Result<DecodedInstructions> {
    let mut result = DecodedInstructions::default();
    let Some(architecture) = architecture else {
        result.error = Some("Unsupported or unknown process instruction set.".into());
        return Ok(result);
    };
    if architecture == Architecture::Aarch64 && !address.is_multiple_of(4) {
        result.error = Some("Unaligned AArch64 instruction address.".into());
        return Ok(result);
    }
    let decoder = match architecture {
        Architecture::X86_64 => Capstone::new()
            .x86()
            .mode(arch::x86::ArchMode::Mode64)
            .syntax(arch::x86::ArchSyntax::Intel)
            .build()?,
        Architecture::Aarch64 => Capstone::new()
            .arm64()
            .mode(arch::arm64::ArchMode::Arm)
            .build()?,
    };
    let bytes = &bytes[..bytes.len().min(MAX_BYTES)];
    let decoded = decoder.disasm_count(bytes, address, max_instructions)?;
    let mut used = 0;
    for instruction in decoded.iter() {
        used += instruction.bytes().len();
        result.instructions.push(format_instruction(instruction));
    }
    if !result.instructions.is_empty() && !prefix.is_empty() {
        result.previous_instructions = decode_previous(&decoder, architecture, address, prefix);
    }
    if result.instructions.len() < max_instructions && used < bytes.len() {
        // Capstone does not distinguish invalid x86 encodings from an
        // incomplete instruction. For fixed-width A64 the tail is exact.
        let reason = if architecture == Architecture::Aarch64 && bytes.len() - used < 4 {
            "The captured range ends mid-instruction."
        } else {
            "Invalid, unsupported, or truncated instruction encoding (range may end mid-instruction)."
        };
        result.error = Some(format!(
            "0x{:016x}: {reason}",
            address.wrapping_add(used as u64)
        ));
    }
    Ok(result)
}

/// Only the first forward instruction represents the sampled PC.
pub(super) fn decode_sample(
    code: &InstructionBytes,
    architecture: Option<Architecture>,
) -> Result<SampledDisassembly<'_>> {
    let decoded = decode_instructions(
        code.address,
        &code.bytes,
        &code.preceding_bytes,
        architecture,
        MAX_INSTRUCTIONS,
    )?;
    let error = match (&code.error, decoded.error) {
        (Some(read), Some(decode)) => Some(format!("{read} {decode}")),
        (Some(read), None) => Some(read.clone()),
        (None, error) => error,
    };
    Ok(SampledDisassembly {
        address: code.address,
        bytes: &code.bytes,
        previous_instructions: decoded
            .previous_instructions
            .into_iter()
            .map(|instruction| SampledInstruction {
                instruction,
                current: false,
            })
            .collect(),
        instructions: decoded
            .instructions
            .into_iter()
            .enumerate()
            .map(|(index, instruction)| SampledInstruction {
                instruction,
                current: index == 0,
            })
            .collect(),
        error,
    })
}

/// Decode linearly from the requested address inside an executable mapping.
pub(super) fn decode_instruction_window(window: InstructionWindow) -> Result<Value> {
    let architecture = window
        .executable_header
        .as_ref()
        .and_then(architecture_from_elf_header);
    let read_error = (window.bytes.len() < usize::from(window.requested_length)).then(|| {
        format!(
            "Only {} of {} bytes could be read.",
            window.bytes.len(),
            window.requested_length
        )
    });
    let decoded = decode_instructions(
        window.address,
        &window.bytes,
        &window.preceding_bytes,
        architecture,
        DISASSEMBLY_RADIUS + 1,
    )?;
    let previous = &decoded.previous_instructions;
    Ok(serde_json::to_value(FrameDisassembly {
        process_id: window.process_id,
        address: window.address,
        architecture,
        previous_instructions: &previous[previous.len().saturating_sub(DISASSEMBLY_RADIUS)..],
        instructions: &decoded.instructions,
        read_error,
        decode_error: decoded.error,
    })?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn instruction_windows_decode_both_architectures_and_preserve_partial_reads() {
        let id = crate::ipc::schema::ProcessId {
            pid: 1,
            start_time_ticks: 1,
        };
        for (machine, bytes, text) in [
            (62u16, vec![0x90], "nop"),
            (183u16, vec![0x1f, 0x20, 0x03, 0xd5], "nop"),
        ] {
            let mut header = [0; 20];
            header[..6].copy_from_slice(b"\x7fELF\x02\x01");
            header[18..].copy_from_slice(&machine.to_le_bytes());
            let result = super::decode_instruction_window(crate::ipc::schema::InstructionWindow {
                process_id: id,
                address: 0x1000,
                requested_length: 256,
                executable_header: Some(header),
                preceding_bytes: bytes.repeat(12),
                bytes: bytes.repeat(12),
            })
            .unwrap();
            assert!(result.get("bytes").is_none());
            assert_eq!(result["instructions"].as_array().unwrap().len(), 5);
            assert_eq!(result["instructions"][0]["bytes"], serde_json::json!(bytes));
            assert_eq!(result["address"], "0x0000000000001000");
            assert!(result.get("preceding_bytes").is_none());
            let previous = result["previous_instructions"].as_array().unwrap();
            assert_eq!(previous.len(), 4);
            assert_eq!(
                previous[3]["address"],
                format!("0x{:016x}", 0x1000 - bytes.len())
            );
            assert!(
                previous
                    .iter()
                    .all(|row| row.get("current").is_none() && row["text"] == text)
            );
            assert_eq!(result["instructions"][0]["text"], text);
            assert!(result["instructions"][0].get("current").is_none());
            assert!(result["read_error"].is_string());
            assert!(result["decode_error"].is_null());
        }
    }

    #[test]
    fn preceding_x86_rows_do_not_start_in_an_already_decoded_immediate() {
        let mut code = empty_disassembly(0x1000);
        // The last byte of movabs's immediate could also start a push imm8.
        code.preceding_bytes = vec![0x48, 0xb8, 0, 0, 0, 0, 0, 0, 0, 0x6a];
        code.preceding_bytes.extend([0x90; 8]);
        code.bytes = vec![0xc3];
        let decoded = decode_instructions(
            code.address,
            &code.bytes,
            &code.preceding_bytes,
            Some(Architecture::X86_64),
            DISASSEMBLY_RADIUS + 1,
        )
        .unwrap();
        assert_eq!(decoded.previous_instructions.len(), 8);
        assert!(
            decoded
                .previous_instructions
                .iter()
                .all(|row| row.text == "nop")
        );
    }

    #[test]
    fn caller_context_ends_with_the_call_and_keeps_the_return_address() {
        let mut code = empty_disassembly(0x1000);
        code.bytes = vec![0xc9, 0xc3];
        for (prefix, count) in [
            (vec![0x55, 0x48, 0x89, 0xe5, 0xe8, 0x10, 0, 0, 0], 3),
            (vec![0xe8, 0x10, 0, 0, 0], 1),
            (vec![0x0f], 0),
            (vec![], 0),
        ] {
            code.preceding_bytes = prefix;
            let decoded = decode_instructions(
                code.address,
                &code.bytes,
                &code.preceding_bytes,
                Some(Architecture::X86_64),
                DISASSEMBLY_RADIUS + 1,
            )
            .unwrap();
            assert_eq!(decoded.previous_instructions.len(), count);
            if let Some(last) = decoded.previous_instructions.last() {
                assert_eq!(last.address, "0x0000000000000ffb");
                assert_eq!(last.text, "call 0x1010");
            }
            assert_eq!(decoded.instructions[0].address, "0x0000000000001000");
            assert_eq!(decoded.instructions[0].text, "leave");
            assert_eq!(decoded.instructions[1].text, "ret");
        }
    }

    #[test]
    fn context_ends_at_pc_and_preserves_current_instruction() {
        for (arch, bytes, size) in [
            (Architecture::X86_64, vec![0x90; 12], 1),
            (
                Architecture::Aarch64,
                [0x1f, 0x20, 0x03, 0xd5].repeat(12),
                4,
            ),
        ] {
            let mut code = empty_disassembly(0x1000);
            code.preceding_bytes = bytes.clone();
            code.bytes = bytes;
            let decoded = decode_sample(&code, Some(arch)).unwrap();
            assert_eq!(decoded.previous_instructions.len(), 8);
            assert_eq!(
                decoded.previous_instructions[0].instruction.address,
                format!("0x{:016x}", 0x1000 - 8 * size)
            );
            assert!(decoded.instructions[0].current);
            assert!(decoded.previous_instructions.iter().all(|row| !row.current));
        }
        let mut code = empty_disassembly(0x1000);
        code.preceding_bytes = vec![0x48, 0x89, 0xc0];
        code.bytes = vec![0x90];
        let decoded = decode_sample(&code, Some(Architecture::X86_64)).unwrap();
        assert_eq!(
            decoded.previous_instructions[0].instruction.bytes,
            code.preceding_bytes
        );
        code.preceding_bytes = vec![0x0f];
        let decoded = decode_sample(&code, Some(Architecture::X86_64)).unwrap();
        assert!(decoded.previous_instructions.is_empty());
    }

    fn empty_disassembly(address: u64) -> InstructionBytes {
        InstructionBytes {
            address,
            bytes: vec![],
            preceding_bytes: vec![],
            error: None,
        }
    }

    #[test]
    fn sampled_instructions_preserve_read_and_decode_errors() {
        let code = InstructionBytes {
            address: 0x1000,
            preceding_bytes: vec![0x90],
            bytes: vec![144, 72, 139],
            error: Some("Partial read.".into()),
        };
        let code: InstructionBytes =
            crate::ipc::codec::decode(&crate::ipc::codec::encode(&code, 4096).unwrap()).unwrap();
        let code = serde_json::to_value(decode_sample(&code, Some(Architecture::X86_64)).unwrap())
            .unwrap();
        assert_eq!(code["previous_instructions"][0]["text"], "nop");
        assert_eq!(code["previous_instructions"][0]["current"], false);
        assert!(code.get("preceding_bytes").is_none());
        assert_eq!(code["address"], "0x0000000000001000");
        assert_eq!(code["bytes"], serde_json::json!([144, 72, 139]));
        assert_eq!(
            code["instructions"][0],
            serde_json::json!({"address": "0x0000000000001000", "bytes": [144], "text": "nop", "current": true})
        );
        assert!(code["error"].as_str().unwrap().starts_with("Partial read."));
        assert!(code["error"].as_str().unwrap().contains("mid-instruction"));
    }

    #[test]
    fn decodes_variable_length_instructions_and_runtime_branch_target() {
        let mut code = empty_disassembly(0x7fff_1234_5000);
        code.bytes = vec![0x55, 0x48, 0x89, 0xe5, 0xe8, 0x10, 0, 0, 0, 0xc3];
        let decoded = decode_sample(&code, Some(Architecture::X86_64)).unwrap();
        assert!(decoded.error.is_none());
        assert_eq!(decoded.instructions.len(), 4);
        assert_eq!(decoded.instructions[0].instruction.text, "push rbp");
        assert_eq!(decoded.instructions[1].instruction.text, "mov rbp, rsp");
        assert_eq!(
            decoded.instructions[1].instruction.address,
            "0x00007fff12345001"
        );
        assert_eq!(decoded.instructions[2].instruction.bytes.len(), 5);
        assert!(
            decoded.instructions[2]
                .instruction
                .text
                .contains("7fff12345019")
        );
        assert!(decoded.instructions[0].current);
        assert!(decoded.instructions[1..].iter().all(|i| !i.current));
        let json = serde_json::to_value(&decoded).unwrap();
        assert_eq!(json["address"], "0x00007fff12345000");
    }

    #[test]
    fn stops_on_truncated_or_invalid_instructions_and_bounds_output() {
        let mut code = empty_disassembly(0x1000);
        code.bytes = vec![0x90, 0x48, 0x8b];
        let decoded = decode_sample(&code, Some(Architecture::X86_64)).unwrap();
        assert_eq!(decoded.instructions.len(), 1);
        assert!(decoded.error.as_ref().unwrap().contains("mid-instruction"));
        let mut invalid = empty_disassembly(0x1000);
        invalid.bytes = vec![0xf0, 0x90]; // LOCK NOP is invalid.
        let decoded = decode_sample(&invalid, Some(Architecture::X86_64)).unwrap();
        assert!(decoded.instructions.is_empty());
        assert!(decoded.error.is_some());
        let mut many = empty_disassembly(0x1000);
        many.bytes = vec![0x90; 512];
        let decoded = decode_sample(&many, Some(Architecture::X86_64)).unwrap();
        assert_eq!(decoded.instructions.len(), MAX_INSTRUCTIONS);
    }
    #[test]
    fn arm64_decodes_runtime_references_and_rejects_unaligned_and_invalid_bytes() {
        let mut code = empty_disassembly(0x1234);
        // NOP; BL +16; ADR x0, +16; ADRP x0, +4096; RET.
        code.bytes = [
            0xd503201fu32,
            0x94000004,
            0x10000080,
            0xb0000000,
            0xd65f03c0,
        ]
        .into_iter()
        .flat_map(u32::to_le_bytes)
        .collect();
        let decoded = decode_sample(&code, Some(Architecture::Aarch64)).unwrap();
        assert!(decoded.error.is_none(), "{:?}", decoded.error);
        assert_eq!(decoded.instructions.len(), 5);
        assert_eq!(decoded.instructions[0].instruction.text, "nop");
        assert_eq!(decoded.instructions[1].instruction.text, "bl #0x1248");
        assert_eq!(decoded.instructions[2].instruction.text, "adr x0, #0x124c");
        assert_eq!(decoded.instructions[3].instruction.text, "adrp x0, #0x2000");
        assert_eq!(decoded.instructions[4].instruction.text, "ret");
        assert!(decoded.instructions[0].current);
        assert!(decoded.instructions[1..].iter().all(|i| !i.current));
        code.bytes.push(0);
        let decoded = decode_sample(&code, Some(Architecture::Aarch64)).unwrap();
        assert!(decoded.error.as_ref().unwrap().contains("mid-instruction"));
        let mut code = empty_disassembly(0x1001);
        code.bytes = 0xd503201fu32.to_le_bytes().to_vec();
        let decoded = decode_sample(&code, Some(Architecture::Aarch64)).unwrap();
        assert!(decoded.instructions.is_empty());
        assert!(decoded.error.as_ref().unwrap().contains("Unaligned"));
        let mut code = empty_disassembly(0x1000);
        code.bytes = vec![0xff; 4];
        let decoded = decode_sample(&code, Some(Architecture::Aarch64)).unwrap();
        assert!(decoded.instructions.is_empty());
        assert!(decoded.error.is_some());
        let mut code = empty_disassembly(0x1000);
        code.bytes = [0x1f, 0x20, 0x03, 0xd5].repeat(100);
        let decoded = decode_sample(&code, Some(Architecture::Aarch64)).unwrap();
        assert_eq!(decoded.instructions.len(), MAX_INSTRUCTIONS);
    }
}
