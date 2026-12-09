import type { ProcessMemoryWindow } from "../shared/api-types.js";
import { parseAddress } from "../shared/memory-layout.js";

export const memoryWindowSize = 256n;
const maxWindows = 16;

export interface InstructionRow {
  start: bigint;
  end: bigint;
  text: string;
  separate: boolean;
}

export function instructionRows(
  window: ProcessMemoryWindow,
  limit: bigint,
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
      separate: false,
    });
  }
  return rows;
}

export function extendInstructionWindows(
  windows: readonly InstructionRow[][],
  rows: InstructionRow[],
  edge: "before" | "after",
  architecture: ProcessMemoryWindow["architecture"],
): InstructionRow[][] {
  if (!rows.length) return [...windows];
  const next = windows[0]?.[0].start;
  const previous = windows.at(-1)?.at(-1)?.end;
  if (
    edge === "before" &&
    next !== undefined &&
    (architecture === "x86_64" || rows.at(-1)?.end !== next)
  ) {
    windows = [
      [{ ...windows[0][0], separate: true }, ...windows[0].slice(1)],
      ...windows.slice(1),
    ];
  }
  if (edge === "after" && previous !== undefined && rows[0].start !== previous)
    rows = [{ ...rows[0], separate: true }, ...rows.slice(1)];
  return edge === "before"
    ? [rows, ...windows].slice(0, maxWindows)
    : [...windows, rows].slice(-maxWindows);
}
