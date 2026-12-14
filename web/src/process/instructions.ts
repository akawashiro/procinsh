import type { ProcessMemoryWindow, ThreadSample } from "../shared/api-types.js";
import { parseAddress } from "../shared/memory-layout.js";
import { rangeAt, type MemoryBand } from "./address-space.js";

export interface InstructionRow {
  start: bigint;
  end: bigint;
  text: string;
}

export interface InstructionFocus {
  address?: bigint;
  rows: InstructionRow[];
  message: string;
}

// Only the selected thread supplies the live block. Even identical PCs can
// have different bytes if code changed between two samples.
export function sampledInstructions(
  bands: readonly MemoryBand[],
  sample: ThreadSample | undefined,
): InstructionFocus {
  const pc = parseAddress(
    sample?.registers.find((r) => r.role === "pc")?.value,
  );
  const code = sample?.disassembly;
  if (pc === null || sample?.sampled_at == null)
    return {
      rows: [],
      message: sample?.error || "Waiting for sampled instructions",
    };
  const band = rangeAt(bands, pc);
  if (!band?.map.executable)
    return {
      address: pc,
      rows: [],
      message: code?.error || "No executable mapping for the sampled PC",
    };
  const rows =
    code && parseAddress(code.address) === pc
      ? instructionRows(code, band.end, 5)
      : [];
  if (!rows.length)
    return {
      address: pc,
      rows,
      message: code?.error || "No instructions available at the sampled PC",
    };
  for (const instruction of (code?.previous_instructions ?? [])
    .slice(-4)
    .reverse()) {
    const start = parseAddress(instruction.address);
    const end = rows[0].start;
    if (
      start === null ||
      start < band.start ||
      start >= end ||
      start + BigInt(instruction.bytes.length) !== end
    )
      break;
    rows.unshift({ start, end, text: instruction.text });
  }
  return { address: pc, rows, message: "" };
}

export function instructionRows(
  window: Pick<ProcessMemoryWindow, "address" | "bytes" | "instructions">,
  limit: bigint,
  maxRows = Infinity,
): InstructionRow[] {
  const start = parseAddress(window.address);
  if (start === null) return [];
  const end = start + BigInt(window.bytes.length);
  let next = start;
  const rows: InstructionRow[] = [];
  for (const instruction of window.instructions) {
    const address = parseAddress(instruction.address);
    if (address === null || address !== next || !instruction.bytes.length)
      break;
    next = address + BigInt(instruction.bytes.length);
    if (next > limit || next > end) break;
    rows.push({
      start: address,
      end: next,
      text: instruction.text,
    });
    if (rows.length >= maxRows) break;
  }
  return rows;
}
