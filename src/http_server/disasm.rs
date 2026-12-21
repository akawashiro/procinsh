//! Decode captured instruction bytes in the unprivileged HTTP process.
//!
//! # Interface
//!
//! | Definition | Visibility | Kind / signature |
//! | --- | --- | --- |
//! | [`decode_response`] | `pub(super)` | `fn decode_response(response: &mut `[`MonitorResponse`]`) -> `[`Result`]`<()>` |
//! | [`decode_instruction_window`] | `pub(super)` | `fn decode_instruction_window(window: `[`InstructionWindow`]`) -> `[`Result`]`<`[`Value`]`> |
//!
//! The response envelope is [`MonitorResponse`].

use crate::http_server::analysis::snapshot::architecture::{
    Architecture, architecture_from_elf_header,
};
use crate::http_server::protocol::{MonitorEvent, MonitorResponse};
use crate::ipc::schema::{DISASSEMBLY_RADIUS, FRAME_CONTEXT_INSTRUCTIONS, InstructionWindow};
use anyhow::Result;
use capstone::prelude::*;
use serde::{Deserialize, Serialize};
use serde_json::Value;

const MAX_BYTES: usize = 256;
const MAX_INSTRUCTIONS: usize = 32;

#[derive(Serialize)]
struct Instruction {
    address: String,
    bytes: Vec<u8>,
    text: String,
    current: bool,
}

#[derive(Deserialize, Serialize)]
struct Disassembly {
    #[serde(default, skip_serializing)]
    preceding_bytes: Vec<u8>,
    #[serde(skip_deserializing)]
    previous_instructions: Vec<Instruction>,
    address: String,
    bytes: Vec<u8>,
    #[serde(skip_deserializing)]
    instructions: Vec<Instruction>,
    error: Option<String>,
}

fn append_error_disassembly(state: &mut Disassembly, detail: String) {
    state.error = Some(match state.error.take() {
        Some(error) => format!("{error} {detail}"),
        None => detail,
    });
}

fn format_instruction(instruction: &capstone::Insn<'_>, current: bool) -> Instruction {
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
        current,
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
            .map(|instruction| format_instruction(instruction, false))
            .collect();
    }
    Vec::new()
}

/// Decode from the sampled PC, a known instruction boundary. Invalid bytes
/// stop the decode; skip-data mode is deliberately disabled.
fn decode_disassembly(state: &mut Disassembly, architecture: Option<Architecture>) -> Result<()> {
    decode_instructions(state, architecture, MAX_INSTRUCTIONS, true)
}

fn decode_instructions(
    state: &mut Disassembly,
    architecture: Option<Architecture>,
    max_instructions: usize,
    mark_current: bool,
) -> Result<()> {
    let address = u64::from_str_radix(state.address.trim_start_matches("0x"), 16)?;
    state.instructions.clear();
    state.previous_instructions.clear();
    let Some(architecture) = architecture else {
        append_error_disassembly(
            state,
            "Unsupported or unknown process instruction set.".into(),
        );
        return Ok(());
    };
    if architecture == Architecture::Aarch64 && !address.is_multiple_of(4) {
        append_error_disassembly(state, "Unaligned AArch64 instruction address.".into());
        return Ok(());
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
    let bytes = &state.bytes[..state.bytes.len().min(MAX_BYTES)];
    let decoded = decoder.disasm_count(bytes, address, max_instructions)?;
    let mut used = 0;
    for instruction in decoded.iter() {
        used += instruction.bytes().len();
        state.instructions.push(format_instruction(
            instruction,
            mark_current && state.instructions.is_empty(),
        ));
    }
    if !state.instructions.is_empty() && !state.preceding_bytes.is_empty() {
        state.previous_instructions =
            decode_previous(&decoder, architecture, address, &state.preceding_bytes);
    }
    if state.instructions.len() < max_instructions && used < bytes.len() {
        // Capstone does not distinguish invalid x86 encodings from an
        // incomplete instruction. For fixed-width A64 the tail is exact.
        let reason = if architecture == Architecture::Aarch64 && bytes.len() - used < 4 {
            "The captured range ends mid-instruction."
        } else {
            "Invalid, unsupported, or truncated instruction encoding (range may end mid-instruction)."
        };
        append_error_disassembly(
            state,
            format!("0x{:016x}: {reason}", address.wrapping_add(used as u64)),
        );
    }
    Ok(())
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
    let mut code = Disassembly {
        preceding_bytes: window.preceding_bytes,
        previous_instructions: Vec::new(),
        address: format!("0x{:016x}", window.address),
        bytes: window.bytes,
        instructions: Vec::new(),
        error: None,
    };
    decode_instructions(&mut code, architecture, DISASSEMBLY_RADIUS + 1, false)?;
    // A caller address is not a sampled PC. Only live samples mark a current instruction.
    let row = |instruction: &Instruction| {
        serde_json::json!({
            "address": instruction.address,
            "bytes": instruction.bytes,
            "text": instruction.text,
        })
    };
    let previous = &code.previous_instructions;
    let start = previous.len().saturating_sub(DISASSEMBLY_RADIUS);
    Ok(serde_json::json!({
        "process_id": window.process_id,
        "address": code.address,
        "architecture": architecture,
        "previous_instructions": previous[start..].iter().map(row).collect::<Vec<_>>(),
        "instructions": code.instructions.iter().map(row).collect::<Vec<_>>(),
        "read_error": read_error,
        "decode_error": code.error,
    }))
}

/// IPC observations carry captured bytes and acquisition errors. Decode only
/// after receipt, before any HTTP serialization, preserving acquisition errors.
pub(super) fn decode_response(response: &mut MonitorResponse) -> Result<()> {
    let value = match response {
        MonitorResponse::Data(value) => value,
        MonitorResponse::Started {
            initial: MonitorEvent::Observation(value),
            ..
        }
        | MonitorResponse::Event {
            event: Some(MonitorEvent::Observation(value)),
            ..
        } => value,
        _ => return Ok(()),
    };
    if let Some(samples) = value.get_mut("live_samples").and_then(Value::as_array_mut) {
        for sample in samples {
            let architecture = sample
                .get("architecture")
                .cloned()
                .map(serde_json::from_value::<Option<Architecture>>)
                .transpose()?
                .flatten();
            if let Some(code) = sample.get_mut("disassembly").filter(|code| !code.is_null()) {
                let mut decoded: Disassembly = serde_json::from_value(code.take())?;
                decode_disassembly(&mut decoded, architecture)?;
                *code = serde_json::to_value(decoded)?;
            }
        }
    }
    Ok(())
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
        decode_instructions(&mut code, Some(Architecture::X86_64), MAX_BYTES, false).unwrap();
        assert_eq!(code.previous_instructions.len(), 8);
        assert!(
            code.previous_instructions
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
            decode_instructions(&mut code, Some(Architecture::X86_64), MAX_BYTES, false).unwrap();
            assert_eq!(code.previous_instructions.len(), count);
            if let Some(last) = code.previous_instructions.last() {
                assert_eq!(last.address, "0x0000000000000ffb");
                assert_eq!(last.text, "call 0x1010");
            }
            assert_eq!(code.instructions[0].address, code.address);
            assert_eq!(code.instructions[0].text, "leave");
            assert_eq!(code.instructions[1].text, "ret");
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
            decode_disassembly(&mut code, Some(arch)).unwrap();
            assert_eq!(code.previous_instructions.len(), 8);
            assert_eq!(
                code.previous_instructions[0].address,
                format!("0x{:016x}", 0x1000 - 8 * size)
            );
            assert!(code.instructions[0].current);
            assert!(code.previous_instructions.iter().all(|row| !row.current));
        }
        let mut code = empty_disassembly(0x1000);
        code.preceding_bytes = vec![0x48, 0x89, 0xc0];
        code.bytes = vec![0x90];
        decode_disassembly(&mut code, Some(Architecture::X86_64)).unwrap();
        assert_eq!(code.previous_instructions[0].bytes, code.preceding_bytes);
        code.preceding_bytes = vec![0x0f];
        decode_disassembly(&mut code, Some(Architecture::X86_64)).unwrap();
        assert!(code.previous_instructions.is_empty());
    }

    fn empty_disassembly(address: u64) -> Disassembly {
        Disassembly {
            preceding_bytes: Vec::new(),
            previous_instructions: Vec::new(),
            address: format!("0x{address:016x}"),
            bytes: Vec::new(),
            instructions: Vec::new(),
            error: None,
        }
    }
    #[test]
    fn decodes_initial_and_polled_observations_from_native_instruction_bytes() {
        let code = crate::ipc::acquisition::InstructionBytes {
            address: 0x1000,
            preceding_bytes: vec![0x90],
            bytes: vec![144, 72, 139],
            error: Some("Partial read.".into()),
        };
        let code: crate::ipc::acquisition::InstructionBytes =
            crate::ipc::codec::decode(&crate::ipc::codec::encode(&code, 4096).unwrap()).unwrap();
        let raw = serde_json::json!({"live_samples": [
            {"tid": 123, "architecture":"x86_64", "disassembly": code},
            {"tid": 124, "disassembly": null},
            {"tid": 125, "architecture":"x86_64", "disassembly": {"address": "0x0000000000002000", "bytes": [], "error": "Read failed."}}
        ]});
        let responses = [
            MonitorResponse::Data(raw.clone()),
            MonitorResponse::Started {
                session: 1,
                initial: MonitorEvent::Observation(raw.clone()),
            },
            MonitorResponse::Event {
                event: Some(MonitorEvent::Observation(raw)),
                closed: false,
            },
        ];
        for mut response in responses {
            decode_response(&mut response).unwrap();
            let value = match response {
                MonitorResponse::Data(value)
                | MonitorResponse::Started {
                    initial: MonitorEvent::Observation(value),
                    ..
                }
                | MonitorResponse::Event {
                    event: Some(MonitorEvent::Observation(value)),
                    ..
                } => value,
                _ => unreachable!(),
            };
            let samples = &value["live_samples"];
            assert_eq!(samples[0]["tid"], 123);
            let code = &samples[0]["disassembly"];
            assert_eq!(code["previous_instructions"][0]["text"], "nop");
            assert!(code.get("preceding_bytes").is_none());
            assert_eq!(code["address"], "0x0000000000001000");
            assert_eq!(code["bytes"], serde_json::json!([144, 72, 139]));
            assert_eq!(
                code["instructions"][0],
                serde_json::json!({"address": "0x0000000000001000", "bytes": [144], "text": "nop", "current": true})
            );
            assert!(code["error"].as_str().unwrap().starts_with("Partial read."));
            assert!(code["error"].as_str().unwrap().contains("mid-instruction"));
            assert!(samples[1]["disassembly"].is_null());
            assert_eq!(samples[2]["disassembly"]["error"], "Read failed.");
            assert_eq!(
                samples[2]["disassembly"]["instructions"],
                serde_json::json!([])
            );
        }
        decode_response(&mut MonitorResponse::Closed).unwrap();
        decode_response(&mut MonitorResponse::Data(
            serde_json::json!({"live_samples": []}),
        ))
        .unwrap();
    }

    #[test]
    fn decodes_variable_length_instructions_and_runtime_branch_target() {
        let mut code = empty_disassembly(0x7fff_1234_5000);
        code.bytes = vec![0x55, 0x48, 0x89, 0xe5, 0xe8, 0x10, 0, 0, 0, 0xc3];
        super::decode_disassembly(&mut code, Some(Architecture::X86_64)).unwrap();
        assert!(code.error.is_none());
        assert_eq!(code.instructions.len(), 4);
        assert_eq!(code.instructions[0].text, "push rbp");
        assert_eq!(code.instructions[1].text, "mov rbp, rsp");
        assert_eq!(code.instructions[1].address, "0x00007fff12345001");
        assert_eq!(code.instructions[2].bytes.len(), 5);
        assert!(code.instructions[2].text.contains("7fff12345019"));
        assert!(code.instructions[0].current);
        assert!(code.instructions[1..].iter().all(|i| !i.current));
        let json = serde_json::to_value(&code).unwrap();
        assert_eq!(json["address"], "0x00007fff12345000");
    }

    #[test]
    fn stops_on_truncated_or_invalid_instructions_and_bounds_output() {
        let mut code = empty_disassembly(0x1000);
        code.bytes = vec![0x90, 0x48, 0x8b];
        super::decode_disassembly(&mut code, Some(Architecture::X86_64)).unwrap();
        assert_eq!(code.instructions.len(), 1);
        assert!(code.error.as_ref().unwrap().contains("mid-instruction"));
        let mut invalid = empty_disassembly(0x1000);
        invalid.bytes = vec![0xf0, 0x90]; // LOCK NOP is invalid.
        super::decode_disassembly(&mut invalid, Some(Architecture::X86_64)).unwrap();
        assert!(invalid.instructions.is_empty());
        assert!(invalid.error.is_some());
        let mut many = empty_disassembly(0x1000);
        many.bytes = vec![0x90; 512];
        super::decode_disassembly(&mut many, Some(Architecture::X86_64)).unwrap();
        assert_eq!(many.instructions.len(), MAX_INSTRUCTIONS);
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
        super::decode_disassembly(&mut code, Some(Architecture::Aarch64)).unwrap();
        assert!(code.error.is_none(), "{:?}", code.error);
        assert_eq!(code.instructions.len(), 5);
        assert_eq!(code.instructions[0].text, "nop");
        assert_eq!(code.instructions[1].text, "bl #0x1248");
        assert_eq!(code.instructions[2].text, "adr x0, #0x124c");
        assert_eq!(code.instructions[3].text, "adrp x0, #0x2000");
        assert_eq!(code.instructions[4].text, "ret");
        assert!(code.instructions[0].current);
        assert!(code.instructions[1..].iter().all(|i| !i.current));
        code.bytes.push(0);
        super::decode_disassembly(&mut code, Some(Architecture::Aarch64)).unwrap();
        assert!(code.error.as_ref().unwrap().contains("mid-instruction"));
        let mut code = empty_disassembly(0x1001);
        code.bytes = 0xd503201fu32.to_le_bytes().to_vec();
        super::decode_disassembly(&mut code, Some(Architecture::Aarch64)).unwrap();
        assert!(code.instructions.is_empty());
        assert!(code.error.as_ref().unwrap().contains("Unaligned"));
        let mut code = empty_disassembly(0x1000);
        code.bytes = vec![0xff; 4];
        super::decode_disassembly(&mut code, Some(Architecture::Aarch64)).unwrap();
        assert!(code.instructions.is_empty());
        assert!(code.error.is_some());
        let mut code = empty_disassembly(0x1000);
        code.bytes = [0x1f, 0x20, 0x03, 0xd5].repeat(100);
        super::decode_disassembly(&mut code, Some(Architecture::Aarch64)).unwrap();
        assert_eq!(code.instructions.len(), MAX_INSTRUCTIONS);
    }
}
