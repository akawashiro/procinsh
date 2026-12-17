// The front of each mapping shows recent samples, newest at the right.
import type { MemoryActivity } from "../shared/api-types.js";
import { PageHistory, type BandActivity } from "./page-history.js";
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
  readonly pages = new PageHistory();

  record(
    batch: MemoryActivity,
    bands: readonly MemoryBand[],
    timestamp: number,
  ) {
    const interval = new Map<MemoryBand, ActivityCell>();
    for (const sample of batch.samples) {
      const mark = this.pages.sample(sample, bands, timestamp);
      if (!mark) continue;
      const { band, end } = mark;
      let cell = interval.get(band);
      if (!cell) {
        cell = { band, end, pc: 0, load: 0, store: 0 };
        interval.set(band, cell);
        this.cells.push(cell);
      }
      cell.end = Math.max(cell.end, end);
      cell[sample.kind] += sample.count;
    }
    if (this.cells.length > maxCells)
      this.cells.splice(0, this.cells.length - maxCells);
  }

  layout(bands: readonly MemoryBand[]) {
    this.pages.layout(bands);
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
}

/** Use the same per-event expiry as the active page, thread and rate labels. */
export function activityDescription(stats?: BandActivity) {
  if (!stats) return "";
  const { pcs: pc, loads: load, stores: store } = stats;
  if (!pc && !load && !store) return "";
  return (
    "\nSamples · 4 s   " +
    [pc && `PC ×${pc}`, load && `Load ×${load}`, store && `Store ×${store}`]
      .filter(Boolean)
      .join(" · ")
  );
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
