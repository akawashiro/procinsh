import { expect, test } from "vitest";
import { ActivityHistory } from "../src/process/activity.js";
import {
  addressAtFraction,
  historyMs,
  layoutMemory,
} from "../src/process/address-space.js";
import { layerDepthScale } from "../src/process/tower.js";
import { maxDots, PageHistory } from "../src/process/page-history.js";
import { pagePosition } from "../src/process/page-plot.js";
import type { MemoryActivity, PageFault } from "../src/shared/api-types.js";
import { memoryMap } from "./support/fixtures.js";

const mapping = {
  ...memoryMap({ start: "0xffffffffff001000", end: "0xffffffffff005000" }),
  rss_bytes: 8192,
  pss_bytes: 4096,
};
const load = {
  tid: 7,
  page: mapping.start,
  kind: "load" as const,
  count: 7,
  observed_at: 1000,
};
const fault = {
  tid: 8,
  page: "0xffffffffff002000",
  major: false,
  count: 5,
  observed_at: 1100,
};
const faults = (...pages: PageFault[]) => ({
  pages,
  unavailable_threads: 0,
  lost: 0,
});
const batch: MemoryActivity = {
  threads: 3,
  load_threads: 1,
  store_threads: 2,
  lost: 0,
  samples: [
    load,
    { ...load, kind: "store", count: 3, observed_at: 1050 },
    {
      ...load,
      kind: "pc",
      tid: 9,
      page: "0xffffffffff004000",
      observed_at: 1090,
    },
  ],
};

test("the open layer keeps distinct pages and expires load and store marks separately", () => {
  const history = new ActivityHistory();
  const bands = layoutMemory([mapping]);
  const band = bands[0];
  history.record(batch, bands, 1200);
  const pages = history.pages;
  pages.recordFaults(
    faults(
      fault,
      { ...fault, major: true },
      { ...fault, tid: 7, page: load.page },
    ),
    bands,
    1200,
  );
  pages.update(1200);
  const stats = pages.byBand.get(band)!;
  expect(stats.pages).toEqual(
    new Set([BigInt(mapping.start), BigInt(fault.page)]),
  );
  expect(stats.marks).toHaveLength(6);
  expect(stats.loads).toBe(7);
  expect(stats.stores).toBe(3);
  expect(pages.animating).toBe(true);
  expect(pages.update(4999)).toBe(false);
  // The front face groups load and store marks. Their expiry times still differ.
  expect(pages.update(5000)).toBe(true);
  expect(pages.byBand.get(band)).toMatchObject({ loads: 0, stores: 3 });
  pages.update(5050);
  expect(pages.byBand.get(band)).toMatchObject({ loads: 0, stores: 0 });
  pages.update(5100);
  expect(pages.animating).toBe(false);
  expect(pages.byBand.size).toBe(0);
});

test("a repeated observation does not renew a fault or keep a previous thread on the page", () => {
  const bands = layoutMemory([mapping]);
  const pages = new PageHistory();
  const second = { ...fault, tid: 10, observed_at: 1800 };
  pages.recordFaults(faults(fault, second), bands, 2000);
  pages.recordFaults(
    faults({ ...fault, count: 7 }, { ...second, observed_at: 1200 }),
    bands,
    3000,
  );
  pages.update(3000);
  expect(pages.dots).toHaveLength(1);
  expect(pages.dots[0].latest.tid).toBe(10);
  expect(pages.dots[0].threads.get(8)?.count).toBe(7);
  expect(pages.byBand.get(bands[0])?.marks).toHaveLength(2);
  pages.update(5100);
  expect(pages.byBand.get(bands[0])?.marks.map((mark) => mark.tid)).toEqual([
    10,
  ]);
  expect(pages.dots[0].threads.size).toBe(1);
  pages.update(5800);
  expect(pages.dots).toHaveLength(0);
});

test("page offset and time project the full mapping above the safe integer range", () => {
  const bands = layoutMemory([mapping]);
  const band = bands[0];
  const pages = new PageHistory();
  const front = pages.sample(load, bands, 1200)!;
  const middle = pages.sample(
    { ...load, page: "0xffffffffff003000" },
    bands,
    1200,
  )!;
  expect(pagePosition(front, 1000)).toEqual({ x: 1, y: 1 });
  expect(pagePosition(middle, 1000 + historyMs / 2)).toEqual({
    x: 0.5,
    y: 0.5,
  });
  expect(pagePosition(middle, 1000 + historyMs).x).toBe(0);
  expect(addressAtFraction(band, -0.1)).toBe(band.start);
  expect(addressAtFraction(band, middle.fraction)).toBe(middle.page);
  expect(addressAtFraction(band, 1)).toBe(band.end - 1n);
});

test("page offset depth grows with virtual mapping size on one log scale, independent of residency", () => {
  const bands = layoutMemory([
    { ...mapping, start: "0x1000", end: "0x2000", rss_bytes: 4096 },
    { ...mapping, start: "0x2000", end: "0x22000", rss_bytes: null },
    { ...mapping, start: "0x22000", end: "0x1022000", rss_bytes: 0 },
  ]);
  const depth = layerDepthScale(bands, 1);
  const [small, medium, large] = bands.map(depth);
  expect(small).toBeCloseTo(0.18 + Math.log1p(1) / Math.log1p(4096));
  expect(medium).toBeGreaterThan(small);
  expect(medium).toBeLessThan(large);
  expect(large).toBeCloseTo(1.18);
});

test("re-layout keeps page observations only for matching mappings", () => {
  const pages = new PageHistory();
  const original = layoutMemory([mapping]);
  pages.sample(load, original, 1200);
  pages.recordFaults(faults(fault), original, 1200);
  const resized = layoutMemory([{ ...mapping, pss_bytes: 0 }]);
  pages.layout(resized);
  pages.update(1200);
  expect(pages.byBand.get(resized[0])?.pages.size).toBe(2);
  expect(pages.dots[0].latest.band).toBe(resized[0]);
  pages.layout(layoutMemory([{ ...mapping, inode: "9" }]));
  pages.update(1201);
  expect(pages.byBand.size).toBe(0);
  expect(pages.dots).toHaveLength(0);
});

test("PC samples and page faults do not count as sampled loads or stores", () => {
  const [band] = layoutMemory([mapping]);
  const pages = new PageHistory();
  pages.sample({ ...load, kind: "pc" }, [band], 1100);
  pages.update(1100);
  expect(pages.byBand.get(band)?.pages.size).toBe(0);
  pages.recordFaults(faults(fault), [band], 1200);
  pages.update(1200);
  expect(pages.byBand.get(band)?.pages.size).toBe(1);
  expect(pages.byBand.get(band)).toMatchObject({ pcs: 7, loads: 0, stores: 0 });
});

test("malformed, expired and unmapped samples do not appear on the open layer", () => {
  const bands = layoutMemory([mapping]);
  const pages = new PageHistory();
  for (const invalid of [
    { page: "masked" },
    { page: mapping.end },
    { tid: -1 },
    { count: 0 },
    { count: Infinity },
    { observed_at: NaN },
    { observed_at: -4000 },
  ]) {
    pages.sample({ ...load, ...invalid }, bands, 1200);
    pages.recordFaults(faults({ ...fault, ...invalid }), bands, 1200);
  }
  pages.update(1200);
  expect(pages.byBand.size).toBe(0);
  expect(pages.dots).toHaveLength(0);
});

test("the front face dot budget does not truncate active page totals", () => {
  const bands = layoutMemory([
    { ...mapping, start: "0x1000", end: "0x2000000" },
  ]);
  const pages = new PageHistory();
  const records = Array.from({ length: maxDots + 1 }, (_, i) => ({
    ...fault,
    page: "0x" + ((i + 1) * 4096).toString(16),
  }));
  for (let i = 0; i < records.length; i += 1024)
    pages.recordFaults(faults(...records.slice(i, i + 1024)), bands, 1200);
  pages.update(1200);
  expect(pages.dots).toHaveLength(maxDots);
  expect(pages.byBand.get(bands[0])?.pages.size).toBe(maxDots + 1);
});
