import { test, expect } from "vitest";
import { layoutFloor, floorPosition } from "../src/process/address-space.js";
import { memoryMap } from "./support/fixtures.js";

test("PCs, callers and faults share ordered half-open bands above the safe integer range", () => {
  const bands = layoutFloor([
    memoryMap({ start: "0xffffffffff001000", end: "0xffffffffff002000" }),
    memoryMap({ start: "0x1000", end: "0x2000" }),
  ]);
  expect(bands[0].left + bands[0].width).toBeLessThan(bands[1].left);
  const first = floorPosition(bands, "0xffffffffff001000")!;
  expect(first).toBe(bands[1].left);
  expect(floorPosition(bands, "0xffffffffff001001")).toBeGreaterThan(first);
  for (const addr of ["0xffffffffff002000", "0x2000", "masked", undefined])
    expect(floorPosition(bands, addr)).toBeNull();
});
