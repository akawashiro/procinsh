import type { ProcessMemoryWindow, ThreadSample } from "../shared/api-types.js";
import { parseAddress } from "../shared/memory-layout.js";
import {
  rangeAt,
  type MemoryBand,
  type SampledInstructionGroup,
} from "./address-space.js";

export interface InstructionRow {
  start: bigint;
  end: bigint;
  text: string;
}

export function sampledInstructions(
  bands: readonly MemoryBand[],
  liveTids: ReadonlySet<number>,
  samples: readonly ThreadSample[],
) {
  const groups = new Map<
    bigint,
    SampledInstructionGroup & { tid: number; timestamp: number }
  >();
  const threadPcs = new Map<number, bigint>();
  const errors = new Map<number, string>();
  for (const sample of samples) {
    if (!liveTids.has(sample.tid)) continue;
    const pc = parseAddress(
      sample.registers.find(({ role }) => role === "pc")?.value,
    );
    const code = sample.disassembly;
    if (code?.error) errors.set(sample.tid, code.error);
    if (sample.sampled_at === null || pc === null) continue;
    const band = rangeAt(bands, pc);
    if (!band?.map.executable) {
      if (!code?.error)
        errors.set(sample.tid, "No executable mapping for the sampled PC");
      continue;
    }
    threadPcs.set(sample.tid, pc);
    const rows =
      code && parseAddress(code.address) === pc
        ? instructionRows(code, band.end, 5)
        : [];
    if (!rows.length) {
      if (!code?.error)
        errors.set(sample.tid, "No instructions available at the sampled PC");
      continue;
    }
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
      const text =
        sample.architecture === "x86_64"
          ? "Estimated · " + instruction.text
          : instruction.text;
      rows.unshift({ start, end, text });
    }
    const previous = groups.get(pc);
    if (
      !previous ||
      sample.sampled_at > previous.timestamp ||
      (sample.sampled_at === previous.timestamp && sample.tid < previous.tid)
    )
      groups.set(pc, {
        pc,
        rows,
        tid: sample.tid,
        timestamp: sample.sampled_at,
      });
  }
  return {
    groups: Array.from(groups.values()).sort((a, b) =>
      a.pc < b.pc ? -1 : a.pc > b.pc ? 1 : 0,
    ),
    threadPcs,
    errors,
  };
}

export function sameSampledInstructions(
  a: readonly SampledInstructionGroup[],
  b: readonly SampledInstructionGroup[],
) {
  return (
    a.length === b.length &&
    a.every(({ pc, rows }, index) => {
      const next = b[index];
      return (
        pc === next.pc &&
        rows.length === next.rows.length &&
        rows.every(
          ({ start, end, text }, row) =>
            start === next.rows[row].start &&
            end === next.rows[row].end &&
            text === next.rows[row].text,
        )
      );
    })
  );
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
