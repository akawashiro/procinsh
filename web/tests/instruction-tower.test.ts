import assert from "node:assert/strict";
import { test } from "vitest";
import {
  addressAtHeight,
  addressHeight,
  expandSampledMemory,
  layoutMemory,
} from "../src/process/address-space.js";
import { instructionRows } from "../src/process/instructions.js";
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

test("a heading belongs to its PC without shifting the byte addresses on either side", () => {
  const maps = layoutMemory([mapping("0x1000", "0x1100")]);
  const groups = [
    {
      pc: 0x1080n,
      rows: instructionRows(memoryWindow("0x1080", [2, 2]), 0x1100n),
    },
  ];
  const bands = expandSampledMemory(maps, groups, 3, 2);
  const first = bands[0].sampledRows![0];
  assert.equal(addressAtHeight(bands[0], first.top + 1), 0x1080n);
  assert.equal(addressHeight(bands, 0x107fn), addressHeight(maps, 0x107fn));
  assert.equal(
    addressHeight(bands, 0x1081n),
    addressHeight(maps, 0x1081n)! - 8,
  );
});
