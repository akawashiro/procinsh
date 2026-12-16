// The front of each mapping shows recent samples, newest at the right.
import type { MemoryActivity } from "../shared/api-types.js";
import { parseAddress } from "../shared/memory-layout.js";
import {
  historyMs,
  rangeAt,
  sameMapping,
  type MemoryBand,
} from "./address-space.js";

export const maxCells = 2048;

/** Counts on one mapping during a single scene interval. `end` is the
 * expiration time in source-host Unix milliseconds. */
export interface ActivityCell {
  band: MemoryBand;
  end: number;
  pc: number;
  load: number;
  store: number;
}

/** Combine samples in one mapping in one scene interval. A retained PC
 * or a page fault alone never produces a load, a store or an execution mark. */
export class ActivityHistory {
  cells: ActivityCell[] = [];

  record(
    batch: MemoryActivity,
    bands: readonly MemoryBand[],
    timestamp: number,
  ) {
    const interval = new Map<MemoryBand, ActivityCell>();
    for (const sample of batch.samples) {
      if (
        (sample.kind !== "pc" &&
          sample.kind !== "load" &&
          sample.kind !== "store") ||
        !Number.isFinite(sample.observed_at) ||
        !Number.isSafeInteger(sample.count) ||
        sample.count <= 0
      )
        continue;
      const address = parseAddress(sample.page);
      if (address === null) continue;
      const band = rangeAt(bands, address);
      const remaining = historyMs - Math.max(0, timestamp - sample.observed_at);
      if (!band || remaining <= 0) continue;
      let cell = interval.get(band);
      if (!cell) {
        cell = { band, end: timestamp + remaining, pc: 0, load: 0, store: 0 };
        interval.set(band, cell);
        this.cells.push(cell);
      }
      cell.end = Math.max(cell.end, timestamp + remaining);
      cell[sample.kind] += sample.count;
    }
    if (this.cells.length > maxCells)
      this.cells.splice(0, this.cells.length - maxCells);
  }

  layout(bands: readonly MemoryBand[]) {
    this.cells = this.cells.filter((cell) => {
      const next = rangeAt(bands, cell.band.start);
      if (!next || !sameMapping(next, cell.band)) return false;
      cell.band = next;
      return true;
    });
  }

  expire(now: number) {
    let keep = 0;
    for (const cell of this.cells)
      if (cell.end > now) this.cells[keep++] = cell;
    this.cells.length = keep;
  }

  description(band: MemoryBand) {
    let pc = 0,
      load = 0,
      store = 0;
    for (const cell of this.cells) {
      if (cell.band !== band) continue;
      pc += cell.pc;
      load += cell.load;
      store += cell.store;
    }
    if (!pc && !load && !store) return "";
    return (
      "\nSamples · 4 s   " +
      [pc && `PC ×${pc}`, load && `Load ×${load}`, store && `Store ×${store}`]
        .filter(Boolean)
        .join(" · ")
    );
  }
}

/** Slide along the local x axis, keeping the entire mark on the face. */
export function historyPosition(
  remaining: number,
  side: number,
  width: number,
) {
  return (
    (Math.max(0, Math.min(1, remaining / historyMs)) - 0.5) * (side - width)
  );
}

export function samplingCoverage(batch: MemoryActivity) {
  const { threads, load_threads, store_threads } = batch;
  if (!load_threads && !store_threads)
    return "Hardware load and store sampling is unavailable for this process.";
  if (load_threads === store_threads)
    return `Load and store events open on ${load_threads} of ${threads} threads.`;
  return `Load events open on ${load_threads} of ${threads} threads. Store events open on ${store_threads} of ${threads} threads.`;
}
