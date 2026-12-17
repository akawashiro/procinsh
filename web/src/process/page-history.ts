import type {
  MemoryActivity,
  PageFault,
  PageFaultBatch,
} from "../shared/api-types.js";
import { parseAddress } from "../shared/memory-layout.js";
import {
  historyMs,
  rangeAt,
  sameMapping,
  type MemoryBand,
} from "./address-space.js";

type Sample = MemoryActivity["samples"][number];

export interface PageMark {
  band: MemoryBand;
  page: bigint;
  /** Relative position from the low-address edge, independent of the camera. */
  fraction: number;
  tid: number;
  end: number;
  kind: Sample["kind"] | "minor" | "major";
  count: number;
}

export interface BandActivity {
  marks: PageMark[];
  pages: Set<bigint>;
  threads: Set<number>;
  pcs: number;
  loads: number;
  stores: number;
}

/** One clickable dot for a page and fault kind, with per-thread observations. */
export interface FaultPulse {
  latest: PageMark;
  threads: Map<number, PageMark>;
}

// Allow headroom above 40 scene intervals at the helper's per-batch limits.
// The front face has a separate draw budget. Dropping a dot there must not
// change the number of distinct pages in the window.
const maxSamples = 64 * 512;
const maxFaults = 64 * 1024;
export const maxDots = 2048;

function pageMark(
  sample: Sample | PageFault,
  bands: readonly MemoryBand[],
  now: number,
  kind: PageMark["kind"],
): PageMark | undefined {
  const { tid, count, observed_at } = sample;
  const page = parseAddress(sample.page);
  if (
    page === null ||
    !Number.isFinite(observed_at) ||
    !Number.isSafeInteger(tid) ||
    tid <= 0 ||
    !Number.isSafeInteger(count) ||
    count <= 0
  )
    return;
  const band = rangeAt(bands, page);
  const end = Math.min(now, observed_at) + historyMs;
  if (!band || end <= now) return;
  const fraction = Number(page - band.start) / Number(band.end - band.start);
  return { band, page, fraction, tid, count, end, kind };
}

/** Page-level detail retained across mode switches, in source-host time. */
export class PageHistory {
  private samples: PageMark[] = [];
  private faults = new Map<string, FaultPulse>();
  private faultCount = 0;
  private nextExpiry = Infinity;
  private dirty = false;
  readonly byBand = new Map<MemoryBand, BandActivity>();
  readonly dots: FaultPulse[] = [];

  sample(sample: Sample, bands: readonly MemoryBand[], now: number) {
    if (
      sample.kind !== "pc" &&
      sample.kind !== "load" &&
      sample.kind !== "store"
    )
      return;
    const mark = pageMark(sample, bands, now, sample.kind);
    if (!mark) return;
    this.samples.push(mark);
    if (this.samples.length > maxSamples + 512) this.samples.splice(0, 512);
    this.dirty = true;
    return mark;
  }

  recordFaults(
    batch: PageFaultBatch,
    bands: readonly MemoryBand[],
    now: number,
  ) {
    for (const f of batch.pages) {
      const mark = pageMark(f, bands, now, f.major ? "major" : "minor");
      if (!mark) continue;
      const key = mark.page + "/" + mark.kind;
      const pulse = this.faults.get(key) ?? {
        latest: mark,
        threads: new Map<number, PageMark>(),
      };
      const previous = pulse.threads.get(mark.tid);
      // An observation and a scene update can report the same fault.
      if (previous && previous.end >= mark.end) {
        if (previous.end === mark.end && mark.count > previous.count)
          previous.count = mark.count;
        continue;
      }
      if (!previous) this.faultCount++;
      pulse.threads.set(mark.tid, mark);
      if (pulse.latest.end <= mark.end) pulse.latest = mark;
      // Preserve recency order for the bounded set of clickable dots.
      this.faults.delete(key);
      this.faults.set(key, pulse);
      this.dirty = true;
    }
    if (this.faultCount > maxFaults) {
      for (const [key, pulse] of this.faults) {
        this.faultCount -= pulse.threads.size;
        this.faults.delete(key);
        if (this.faultCount <= maxFaults) break;
      }
    }
  }

  layout(bands: readonly MemoryBand[]) {
    const remap = (mark: PageMark) => {
      const next = rangeAt(bands, mark.page);
      if (!next || !sameMapping(mark.band, next)) return false;
      mark.band = next;
      return true;
    };
    this.samples = this.samples.filter(remap);
    for (const [key, pulse] of this.faults) {
      if (!remap(pulse.latest)) {
        this.faultCount -= pulse.threads.size;
        this.faults.delete(key);
      } else {
        for (const mark of pulse.threads.values())
          mark.band = pulse.latest.band;
      }
    }
    this.dirty = true;
  }

  /** Rebuild only on input or expiry. A PC is a position on the plot, never
   * evidence of a data access. Faults identify a page and TID, not a load or store. */
  update(now: number) {
    if (!this.dirty && now < this.nextExpiry) return false;
    this.dirty = false;
    this.nextExpiry = Infinity;
    this.byBand.clear();
    const add = (mark: PageMark) => {
      this.nextExpiry = Math.min(this.nextExpiry, mark.end);
      let stats = this.byBand.get(mark.band);
      if (!stats) {
        stats = {
          marks: [],
          pages: new Set(),
          threads: new Set(),
          pcs: 0,
          loads: 0,
          stores: 0,
        };
        this.byBand.set(mark.band, stats);
      }
      stats.marks.push(mark);
      if (mark.kind === "pc") {
        stats.pcs += mark.count;
        return;
      }
      stats.pages.add(mark.page);
      stats.threads.add(mark.tid);
      if (mark.kind === "load") stats.loads += mark.count;
      if (mark.kind === "store") stats.stores += mark.count;
    };
    let keep = 0;
    for (
      let i = Math.max(0, this.samples.length - maxSamples);
      i < this.samples.length;
      i++
    ) {
      const mark = this.samples[i];
      if (mark.end <= now) continue;
      this.samples[keep++] = mark;
      add(mark);
    }
    this.samples.length = keep;
    this.dots.length = 0;
    for (const [key, pulse] of this.faults) {
      if (pulse.latest.end <= now) {
        this.faults.delete(key);
        this.faultCount -= pulse.threads.size;
        continue;
      }
      for (const [tid, mark] of pulse.threads) {
        if (mark.end <= now) {
          pulse.threads.delete(tid);
          this.faultCount--;
        } else add(mark);
      }
      this.dots.push(pulse);
    }
    if (this.dots.length > maxDots)
      this.dots.splice(0, this.dots.length - maxDots);
    return true;
  }
}
