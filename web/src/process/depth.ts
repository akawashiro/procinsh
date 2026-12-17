import { bytes } from "../shared/display.js";
import {
  historyMs,
  residency,
  residentPercent,
  type MemoryBand,
} from "./address-space.js";
import type { BandActivity } from "./page-history.js";

export const depthModes = {
  pages: ["Active pages", "Pages with a load, store or fault."],
  address: [
    "Page offset",
    "Time runs across the top. Addresses increase toward the back.",
  ],
  threads: [
    "Threads",
    "Threads with a load, store or fault. Mint marks the selected thread.",
  ],
  rate: ["Sample rate", "Sampled loads and stores per second."],
  pss: ["PSS", "RAM usage with shared pages split across mappings."],
  rss: ["RSS / size", "Resident fraction. Half in RAM adds 50% depth."],
} as const;
export type DepthMode = keyof typeof depthModes;

export function depthMode(search: string): DepthMode {
  const value = new URLSearchParams(search).get("depth");
  return value && Object.hasOwn(depthModes, value)
    ? (value as DepthMode)
    : "rss";
}

export interface Coverage {
  data: boolean;
  faults: boolean;
}

/** The measured value before visual scaling. A missing sensor is different
 * from an available sensor reporting no samples. */
export function depthValue(
  mode: DepthMode,
  band: MemoryBand,
  stats: BandActivity | undefined,
  coverage: Coverage,
): number | null {
  switch (mode) {
    case "rss":
      return residency(band);
    case "pss":
      return band.map.pss_bytes ?? null;
    case "address":
      return Number(band.end - band.start);
    case "pages":
      return coverage.data || coverage.faults || stats?.pages.size
        ? (stats?.pages.size ?? 0)
        : null;
    case "threads":
      return coverage.data || coverage.faults || stats?.threads.size
        ? (stats?.threads.size ?? 0)
        : null;
    case "rate": {
      const count = (stats?.loads ?? 0) + (stats?.stores ?? 0);
      return coverage.data || count ? (count * 1000) / historyMs : null;
    }
  }
}

export function depthLabel(
  mode: DepthMode,
  value: number | null,
  band: MemoryBand,
) {
  if (value === null) return "Unavailable";
  switch (mode) {
    case "rss":
      return residentPercent(band)!;
    case "pss":
      return "PSS " + bytes(value);
    case "address":
      return "+" + bytes(value);
    case "pages":
      return value + (value === 1 ? " page" : " pages");
    case "threads":
      return value + (value === 1 ? " thread" : " threads");
    case "rate":
      return value + " samples/s";
  }
}

// Keep a few sporadic events from filling the whole tower. The busiest
// mapping can extend the common scale. PSS uses 4 KiB as a display unit.
const floors: Record<DepthMode, number> = {
  pages: 64,
  threads: 4,
  rate: 16,
  pss: 1024 * 1024,
  rss: 1,
  address: 1,
};

export function depthScale(mode: DepthMode, largest: number) {
  const unit = mode === "pss" ? 4096 : 1;
  const max = Math.max(floors[mode], largest);
  const denominator = Math.log1p(max / unit);
  return (value: number | null) => {
    if (mode === "address") return 1;
    if (value === null || value <= 0) return 0;
    if (mode === "rss") return value;
    return Math.log1p(value / unit) / denominator;
  };
}
