import { test, expect } from "vitest";
import {
  faultPulse,
  layoutFloor,
  floorPosition,
} from "../src/process/address-space.js";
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

test("faults use the source lane, page position and kernel classification", () => {
  const bands = layoutFloor([memoryMap({ start: "0x1000", end: "0x3000" })]);
  const lanes = new Map([
    [7, 0],
    [9, 1],
  ]);
  const sample = {
    tid: 9,
    page: "0x2000",
    major: true,
    count: 3,
    observed_at: 1000,
  };
  const pulse = faultPulse(sample, bands, lanes, 1050);
  expect(pulse).toMatchObject({
    x: floorPosition(bands, sample.page),
    lane: 1,
    color: 0xffb352,
    remaining: 1650,
  });
  expect(
    faultPulse({ ...sample, major: false, tid: 7 }, bands, lanes, 1050),
  ).toMatchObject({ lane: 0, color: 0x5cf4ee });
  expect(faultPulse(sample, bands, lanes, 3000)).toBeNull();
  expect(faultPulse({ ...sample, tid: 8 }, bands, lanes, 1000)).toBeNull();
});
