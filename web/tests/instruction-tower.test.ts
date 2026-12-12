import assert from "node:assert/strict";
import { test } from "vitest";
import {
  addressAtHeight,
  addressHeight,
  expandMemory,
  expandSampledMemory,
  layoutMemory,
} from "../src/process/address-space.js";
import {
  extendInstructionWindows,
  instructionRows,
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

test("one line per instruction uses a shared top-down address axis", () => {
  const maps = layoutMemory([
    mapping("0x1000", "0x2000"),
    mapping("0x3000", "0x4000"),
  ]);
  assert.ok(addressHeight(maps, 0x1000n)! > addressHeight(maps, 0x3000n)!);
  const rows = instructionRows(memoryWindow("0x1000", [2, 5, 1]), 0x2000n);
  const bands = expandMemory(maps, 0, rows, 3);
  const first = addressHeight(bands, 0x1000n, true)!;
  const second = addressHeight(bands, 0x1002n, true)!;
  const third = addressHeight(bands, 0x1007n, true)!;
  assert.equal(first - second, 3);
  assert.equal(second - third, 3);
  assert.ok(bands[1].y < maps[1].y);
  assert.equal(addressAtHeight(bands[0], second), 0x1004n);
});

test("sampled PC blocks keep overlapping x86 decodes independent", () => {
  const maps = layoutMemory([
    mapping("0x1000", "0x1100"),
    mapping("0x1100", "0x1200"),
    mapping("0x1300", "0x1400"),
  ]);
  const groups = [
    {
      pc: 0x10fdn,
      rows: instructionRows(memoryWindow("0x10fd", [3]), 0x1100n),
    },
    {
      pc: 0x10fen,
      rows: instructionRows(memoryWindow("0x10fe", [2]), 0x1100n),
    },
    {
      pc: 0x1100n,
      rows: instructionRows(memoryWindow("0x1100", [4, 4]), 0x1200n),
    },
  ];
  const bands = expandSampledMemory(maps, groups, 3);
  const anchors = groups.map(({ pc }) => addressHeight(bands, pc, true)!);
  assert.ok(anchors[0] > anchors[1] && anchors[1] > anchors[2]);
  assert.equal(addressAtHeight(bands[0], anchors[0]), 0x10fdn);
  assert.equal(addressAtHeight(bands[0], anchors[1]), 0x10fen);
  assert.equal(addressAtHeight(bands[1], anchors[2] - 3), 0x1100n);
  assert.equal(bands[2].y, maps[2].y - 12);
  assert.equal(bands[2].height, maps[2].height);
  assert.equal(addressHeight(bands, 0x1200n), null);
});

test("decode continuation starts at the last complete instruction boundary", () => {
  const initial = memoryWindow("0x1000", [2, 5, 1]);
  initial.bytes = initial.bytes.slice(0, 7);
  const first = instructionRows(initial, 0x2000n);
  assert.deepEqual(
    first.map((row) => row.start),
    [0x1000n, 0x1002n],
  );
  const second = instructionRows(memoryWindow("0x1007", [8, 1]), 0x2000n);
  const joined = extendInstructionWindows([first], second, "after", "x86_64");
  assert.deepEqual(
    joined.flat().map((row) => row.start),
    [0x1000n, 0x1002n, 0x1007n, 0x100fn],
  );
  assert.ok(joined.flat().every((row) => !row.separate));
  assert.deepEqual(
    instructionRows(memoryWindow("0x1000", [2, 5]), 0x1003n),
    first.slice(0, 1),
  );
});

test("backward x86 reads mark uncertain boundaries and retain at most sixteen windows", () => {
  const earlier = instructionRows(memoryWindow("0x1000", [1, 1]), 0x1002n);
  const later = instructionRows(memoryWindow("0x1002", [3]), 0x2000n);
  let windows = extendInstructionWindows([later], earlier, "before", "x86_64");
  assert.equal(windows[1][0].separate, true);
  for (let address = 0x1005n; address < 0x1017n; address++) {
    const rows = instructionRows(
      memoryWindow(`0x${address.toString(16)}`, [1]),
      0x2000n,
    );
    windows = extendInstructionWindows(windows, rows, "after", "x86_64");
  }
  assert.equal(windows.length, 16);
  assert.equal(windows.at(-1)![0].end, 0x1017n);
});
