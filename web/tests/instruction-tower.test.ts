import assert from "node:assert/strict";
import { test } from "vitest";
import {
  addressAtHeight,
  addressHeight,
  layoutMemory,
} from "../src/process/address-space.js";
import { threadSample } from "./support/fixtures.js";
import {
  focusedInstructionRows,
  instructionRows,
  sampledInstructions,
} from "../src/process/instructions.js";
import type {
  ProcessMemoryWindow,
  SmapsEntry,
} from "../src/shared/api-types.js";

const mapping = (start: string, end: string): SmapsEntry => ({
  start,
  end,
  readable: true,
  writable: false,
  executable: true,
  private: true,
  file_offset: "0x0",
  device: { major: 0, minor: 0 },
  inode: "0",
  pathname: null,
  rss_bytes: null,
  pss_bytes: null,
});

function memoryWindow(address: string, sizes: number[]): ProcessMemoryWindow {
  let at = BigInt(address);
  const instructions = sizes.map((size) => {
    const start = at;
    at += BigInt(size);
    return {
      address: `0x${start.toString(16)}`,
      bytes: Array<number>(size).fill(144),
      text: "fixture",
    };
  });
  return {
    process_id: { pid: 1, start_time_ticks: 1 },
    address,
    bytes: instructions.flatMap((row) => row.bytes),
    requested_length: Number(at - BigInt(address)),
    executable: true,
    architecture: "x86_64",
    instructions,
    read_error: null,
    decode_error: null,
  };
}

test("overlapping decodes keep the requested start and stay inside their mapping", () => {
  const maps = layoutMemory([
    mapping("0x1000", "0x1100"),
    mapping("0x1100", "0x1200"),
  ]);
  const first = instructionRows(memoryWindow("0x10fd", [3, 1]), maps[0].end);
  const second = instructionRows(memoryWindow("0x10fe", [2]), maps[0].end);
  assert.deepEqual(
    first.map((r) => r.start),
    [0x10fdn],
  );
  assert.deepEqual(
    second.map((r) => r.start),
    [0x10fen],
  );
  assert.equal(first[0].end, second[0].end);
  for (const at of [0x10fdn, 0x10fen, 0x1100n]) {
    const y = addressHeight(maps, at)!;
    assert.equal(addressAtHeight(maps[at < 0x1100n ? 0 : 1], y), at);
  }
  assert.equal(addressHeight(maps, 0x1200n), null);
});

test("caller context requires a decoded focus and never crosses a mapping boundary", () => {
  const [band] = layoutMemory([mapping("0x1000", "0x1100")]);
  const code = memoryWindow("0x1002", [1, 2]);
  code.previous_instructions = memoryWindow("0xffe", [2, 2]).instructions;
  assert.deepEqual(
    focusedInstructionRows(code, band).map((row) => row.start),
    [0x1000n, 0x1002n, 0x1003n],
  );
  code.instructions = [];
  assert.deepEqual(focusedInstructionRows(code, band), []);
});

test("a live block uses only the selected sample and contiguous preceding instructions", () => {
  const maps = layoutMemory([mapping("0x1000", "0x1100")]);
  const sample = threadSample({
    sampled_at: 42,
    registers: [
      {
        role: "pc",
        name: "pc",
        value: "0x1080",
        decimal: "4224",
        kind: "executable",
        mapping: null,
        offset: null,
      },
    ],
    disassembly: {
      ...memoryWindow("0x1080", [2, 2]),
      error: null,
      previous_instructions: [
        {
          address: "0x107c",
          bytes: [144],
          text: "disconnected",
          current: false,
        },
        { address: "0x107f", bytes: [144], text: "nop", current: false },
      ],
      instructions: memoryWindow("0x1080", [2, 2]).instructions.map(
        (row, i) => ({ ...row, current: i === 0 }),
      ),
    },
  });
  const block = sampledInstructions(maps, sample);
  assert.equal(block.address, 0x1080n);
  assert.deepEqual(
    block.rows.map((r) => r.start),
    [0x107fn, 0x1080n, 0x1082n],
  );
  sample.disassembly!.address = "0x1081";
  assert.equal(sampledInstructions(maps, sample).rows.length, 0);
  assert.equal(sampledInstructions(maps, undefined).rows.length, 0);
});

test("the live PC and a pinned caller share an eight-instruction window on each side", () => {
  const maps = layoutMemory([mapping("0x1000", "0x1100")]);
  const code = memoryWindow("0x1080", Array(12).fill(1));
  code.previous_instructions = memoryWindow(
    "0x1074",
    Array(12).fill(1),
  ).instructions;
  const sample = threadSample({
    sampled_at: 42,
    registers: [
      {
        role: "pc",
        name: "pc",
        value: code.address,
        decimal: "4224",
        kind: "executable",
        mapping: null,
        offset: null,
      },
    ],
    disassembly: {
      ...code,
      error: null,
      previous_instructions: code.previous_instructions.map((row) => ({
        ...row,
        current: false,
      })),
      instructions: code.instructions.map((row, i) => ({
        ...row,
        current: i === 0,
      })),
    },
  });
  const live = sampledInstructions(maps, sample).rows;
  const pinned = focusedInstructionRows(code, maps[0]);
  assert.deepEqual(live, pinned);
  assert.equal(live.length, 17);
  assert.equal(live[8].start, 0x1080n);
});
