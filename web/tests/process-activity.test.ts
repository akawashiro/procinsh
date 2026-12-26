import { expect, test } from "vitest";
import * as THREE from "three";
import { createActivityMesh } from "../src/process/activity-mesh.js";
import {
  ActivityHistory,
  activityDescription,
  historyPosition,
  maxCells,
  samplingCoverage,
} from "../src/process/activity.js";
import {
  historyMs,
  layoutMemory,
  mappingDescription,
  usageChange,
} from "../src/process/address-space.js";
import type { MemoryActivity } from "../src/shared/api-types.js";
import { memoryMap } from "./support/fixtures.js";

const heap = {
  ...memoryMap({ end: "0x6000", pathname: "[heap]", writable: true }),
  rss_bytes: 8192,
  pss_bytes: null,
  swap_bytes: 4096,
};
const text = {
  ...memoryMap({ start: "0x8000", end: "0x9000", executable: true }),
  rss_bytes: 4096,
  pss_bytes: null,
  swap_bytes: null,
};
const batch: MemoryActivity = {
  threads: 3,
  load_threads: 2,
  store_threads: 2,
  lost: 0,
  samples: [
    { tid: 3, page: "0x1000", kind: "load", count: 1, observed_at: 8001 },
    { tid: 4, page: "0x2000", kind: "load", count: 2, observed_at: 8025 },
    { tid: 3, page: "0x1000", kind: "store", count: 4, observed_at: 8040 },
    { tid: 4, page: "0x8000", kind: "pc", count: 2, observed_at: 8045 },
    { tid: 5, page: "0x6000", kind: "store", count: 8, observed_at: 8045 },
    { tid: 5, page: "masked", kind: "load", count: 8, observed_at: 8045 },
    { tid: 6, page: "0x1000", kind: "load", count: 8, observed_at: 4000 },
  ],
};

test("read, write and fresh PC samples share a four-second clock without counting gaps", () => {
  const history = new ActivityHistory();
  const bands = layoutMemory([heap, text]);
  history.record(batch, bands, 8100);
  expect(history.cells).toEqual([
    { band: bands[0], load: 3, store: 4, pc: 0, end: 8040 + historyMs },
    { band: bands[1], load: 0, store: 0, pc: 2, end: 8045 + historyMs },
  ]);
  history.pages.update(8100);
  expect(activityDescription(history.pages.byBand.get(bands[0]))).toContain(
    "Load ×3 · Store ×4",
  );
  history.record({ ...batch, samples: [] }, bands, 9000);
  history.expire(8040 + historyMs);
  history.pages.update(8040 + historyMs);
  expect(activityDescription(history.pages.byBand.get(bands[0]))).toBe("");
  expect(history.cells).toHaveLength(1);
  history.expire(8045 + historyMs);
  history.record(batch, bands, 13000);
  expect(history.cells).toHaveLength(0);
  expect(historyPosition(historyMs, 100, 4)).toBe(48);
  expect(historyPosition(historyMs / 2, 100, 4)).toBe(0);
  expect(historyPosition(0, 100, 4)).toBe(-48);
});

test("mapping measurements can change without losing history, but replacing a mapping drops it", () => {
  const history = new ActivityHistory();
  const old = layoutMemory([heap, text]);
  history.record(batch, old, 8100);
  const next = layoutMemory(
    [
      { ...heap, rss_bytes: 4096, swap_bytes: 8192 },
      { ...text, inode: "313", rss_bytes: 0 },
    ],
    old,
  );
  history.layout(next);
  expect(history.cells).toHaveLength(1);
  expect(history.cells[0].band).toBe(next[0]);
  expect(usageChange(next[0])).toBe("RSS −4 KiB · Swap +4 KiB");
  expect(mappingDescription(next[0])).toContain("Swap 8 KiB");
  expect(usageChange(next[1])).toBe("");
  expect(mappingDescription(next[1])).not.toContain("Swap");
  const noUsage = layoutMemory(
    [{ ...heap, rss_bytes: null, swap_bytes: null }],
    next,
  );
  expect(usageChange(noUsage[0])).toBe("");
  expect(usageChange(layoutMemory([heap], noUsage)[0])).toBe("");
  history.layout([]);
  expect(history.cells).toHaveLength(0);
});

test("unknown or invalid activity from a remote host cannot change a mapping's clock", () => {
  const history = new ActivityHistory();
  const bands = layoutMemory([heap]);
  const sample = batch.samples[0];
  history.record(
    {
      ...batch,
      samples: [
        sample,
        { ...sample, kind: "end" as typeof sample.kind },
        { ...sample, observed_at: NaN },
        { ...sample, count: -1 },
      ],
    },
    bands,
    8100,
  );
  expect(history.cells).toEqual([
    {
      band: bands[0],
      load: 1,
      store: 0,
      pc: 0,
      end: sample.observed_at + historyMs,
    },
  ]);
});

test("samples move across the front, flash at the side and expire without another event", () => {
  const scene = new THREE.Scene();
  const geometry = new THREE.BoxGeometry();
  const layer = createActivityMesh(scene, geometry);
  const bands = layoutMemory([heap, text]);
  const mesh = scene.children[0] as THREE.InstancedMesh;
  const transform = new THREE.Matrix4();
  const x = (i: number) => {
    mesh.getMatrixAt(i, transform);
    return transform.elements[12];
  };
  layer.history.record(batch, bands, 8100);
  layer.draw(8100, 100, 50, () => 30);
  expect(mesh.count).toBe(5);
  expect(x(0)).toBeGreaterThan(40);
  expect(x(1)).toBe(50);
  expect(x(2)).toBeLessThan(x(3));
  layer.draw(11100, 100, 50, () => 30);
  expect(mesh.count).toBe(3);
  expect(x(0)).toBeLessThan(0);
  layer.draw(12100, 100, 50, () => 30);
  expect(mesh.count).toBe(0);
  expect(layer.animating).toBe(false);
  layer.dispose();
  geometry.dispose();
});

test("history is bounded, evicts the oldest marks and tolerates missing hardware", () => {
  const history = new ActivityHistory();
  const bands = layoutMemory([heap, text]);
  for (let i = 0; i < maxCells; i++) history.record(batch, bands, 8100);
  history.record(
    { ...batch, samples: [{ ...batch.samples[0], count: 17 }] },
    bands,
    8200,
  );
  expect(history.cells).toHaveLength(maxCells);
  expect(history.cells.at(-1)?.load).toBe(17);
  expect(samplingCoverage(batch)).toContain("2 of 3");
  expect(samplingCoverage({ ...batch, store_threads: 0 })).toContain(
    "Store events open on 0",
  );
  expect(
    samplingCoverage({ ...batch, load_threads: 0, store_threads: 0 }),
  ).toContain("unavailable");
});
