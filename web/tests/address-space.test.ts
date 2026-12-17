import { test, expect } from "vitest";
import {
  layoutMemory,
  addressHeight,
  mappingDescription,
  towerHeight,
} from "../src/process/address-space.js";
import { layoutMaps } from "../src/shared/memory-layout.js";
import { PageHistory } from "../src/process/page-history.js";
import { memoryMap } from "./support/fixtures.js";

test("PCs, callers and faults share ordered half-open bands above the safe integer range", () => {
  const bands = layoutMemory([
    {
      ...memoryMap({ start: "0xffffffffff001000", end: "0xffffffffff002000" }),
      rss_bytes: null,
      pss_bytes: null,
    },
    {
      ...memoryMap({ start: "0x1000", end: "0x2000" }),
      rss_bytes: null,
      pss_bytes: null,
    },
  ]);
  expect(bands[1].y + bands[1].height).toBeLessThan(bands[0].y);
  const first = addressHeight(bands, "0xffffffffff001000")!;
  expect(first).toBe(bands[1].y + bands[1].height);
  expect(addressHeight(bands, "0xffffffffff001001")).toBeLessThan(first);
  for (const addr of ["0xffffffffff002000", "0x2000", "masked", undefined])
    expect(addressHeight(bands, addr)).toBeNull();
});

test("SPACE and detail share a scale, with mapping details and co-located thread faults", () => {
  const maps = [
    {
      ...memoryMap({ start: "0x1000", end: "0x3000", pathname: "/app" }),
      rss_bytes: 4096,
      pss_bytes: null,
    },
    {
      ...memoryMap({ start: "0x8000", end: "0x9000" }),
      rss_bytes: null,
      pss_bytes: null,
    },
  ];
  const bands = layoutMemory(maps);
  const space = layoutMaps(maps);
  expect(bands[1].y + bands[1].height).toBeCloseTo(
    towerHeight - (space[1].z / 8) * towerHeight,
  );
  expect(bands[0].height).toBeCloseTo((space[0].h / 8) * towerHeight);
  expect(mappingDescription(bands[0])).toContain("0x1000–0x3000");
  expect(mappingDescription(bands[0])).toMatch(/RSS 4 KiB/i);
  expect(mappingDescription(bands[0])).not.toContain("PSS");
  const sample = {
    tid: 9,
    page: "0x2000",
    major: true,
    count: 3,
    observed_at: 1000,
  };
  const history = new PageHistory();
  history.recordFaults(
    {
      pages: [
        sample,
        { ...sample, major: false, tid: 7 },
        { ...sample, page: "0x3000" },
      ],
      lost: 0,
      unavailable_threads: 0,
    },
    bands,
    1050,
  );
  history.update(1050);
  expect(
    history.dots.map(({ latest }) => [
      latest.kind,
      latest.end - 1050,
      latest.band.y + latest.band.height * (1 - latest.fraction),
    ]),
  ).toEqual([
    ["major", 3950, addressHeight(bands, sample.page)],
    ["minor", 3950, addressHeight(bands, sample.page)],
  ]);
  history.update(5000);
  expect(history.dots).toHaveLength(0);
});
