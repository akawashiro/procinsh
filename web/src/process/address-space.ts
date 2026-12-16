import type { PageFault, SmapsEntry } from "../shared/api-types.js";
import { bytes, Display } from "../shared/display.js";
import { layoutMaps, parseAddress } from "../shared/memory-layout.js";

export interface MemoryBand {
  map: SmapsEntry;
  start: bigint;
  end: bigint;
  y: number;
  height: number;
  rssDelta?: number;
  swapDelta?: number;
}

export const towerHeight = 72;
export const historyMs = 4000;

export function sameMapping(a: MemoryBand, b: MemoryBand) {
  return (
    a.start === b.start &&
    a.end === b.end &&
    a.map.pathname === b.map.pathname &&
    a.map.inode === b.map.inode &&
    a.map.device.major === b.map.device.major &&
    a.map.device.minor === b.map.device.minor &&
    a.map.file_offset === b.map.file_offset &&
    Display.permissions(a.map) === Display.permissions(b.map)
  );
}

function change(before?: number | null, after?: number | null) {
  return before == null || after == null ? undefined : after - before;
}

export function layoutMemory(
  maps: readonly SmapsEntry[],
  previous: readonly MemoryBand[] = [],
): MemoryBand[] {
  const bands: MemoryBand[] = layoutMaps(maps).map(({ z, h, ...map }) => ({
    map,
    start: BigInt(map.start),
    end: BigInt(map.end),
    y: towerHeight - ((z + h) / 8) * towerHeight,
    height: (h / 8) * towerHeight,
  }));
  for (const band of bands) {
    const before = rangeAt(previous, band.start);
    if (!before || !sameMapping(before, band)) continue;
    band.rssDelta = change(before.map.rss_bytes, band.map.rss_bytes);
    band.swapDelta = change(before.map.swap_bytes, band.map.swap_bytes);
  }
  return bands;
}

export function rangeAt<T extends { start: bigint; end: bigint }>(
  ranges: readonly T[],
  address: bigint,
) {
  let lo = 0;
  let hi = ranges.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (ranges[mid].end <= address) lo = mid + 1;
    else hi = mid;
  }
  const range = ranges[lo];
  return range && range.start <= address ? range : undefined;
}

export function addressHeight(
  bands: readonly MemoryBand[],
  value: string | bigint | undefined,
) {
  const at = typeof value === "bigint" ? value : parseAddress(value);
  if (at === null) return null;
  const band = rangeAt(bands, at);
  if (!band) return null;
  const { start, end, y, height } = band;
  return y + height - height * (Number(at - start) / Number(end - start));
}

export function addressAtHeight(band: MemoryBand, y: number) {
  const { start, end, height } = band;
  const top = band.y + height;
  if (start === end) return start;
  if (y >= top) return start;
  if (y <= top - height) return end - 1n;
  // Round to the nearest byte. Projecting a known address and flooring
  // the result can select the preceding byte due to floating point error.
  const fraction = (top - y) / height;
  const scale = 2 ** 53;
  const offset = BigInt(Math.round(fraction * scale)) * (end - start);
  const address = start + (offset + BigInt(scale / 2)) / BigInt(scale);
  return address < end ? address : end - 1n;
}

export function residency({ map, start, end }: MemoryBand) {
  return map.rss_bytes == null
    ? null
    : Math.min(1, Math.max(0, map.rss_bytes / Number(end - start)));
}

export function residentPercent(band: MemoryBand) {
  const ratio = residency(band);
  if (ratio === null) return null;
  if (ratio > 0 && ratio < 0.01) return "<1%";
  if (ratio > 0.99 && ratio < 1) return ">99%";
  return Math.round(ratio * 100) + "%";
}

export function usageChange({ rssDelta, swapDelta }: MemoryBand) {
  const signed = (delta: number) =>
    (delta > 0 ? "+" : "−") + bytes(Math.abs(delta));
  return [
    rssDelta && "RSS " + signed(rssDelta),
    swapDelta && "Swap " + signed(swapDelta),
  ]
    .filter(Boolean)
    .join(" · ");
}

export function mappingDescription(band: MemoryBand) {
  const { map, start, end } = band;
  return [
    map.pathname || "[anonymous]",
    `${map.start}–${map.end} · ${Display.permissions(map)} · ${bytes(Number(end - start))}`,
    [
      map.rss_bytes == null
        ? "RSS unavailable"
        : `RSS ${bytes(map.rss_bytes)} (${residentPercent(band)} resident)`,
      map.pss_bytes != null && `PSS ${bytes(map.pss_bytes)}`,
      map.swap_bytes != null && `Swap ${bytes(map.swap_bytes)}`,
    ]
      .filter(Boolean)
      .join(" · "),
    usageChange(band),
  ]
    .filter(Boolean)
    .join("\n");
}

/** Use source-host time to age remote observations without comparing host clocks. */
export function faultPulse(
  fault: PageFault,
  bands: readonly MemoryBand[],
  timestamp: number,
) {
  const y = addressHeight(bands, fault.page);
  const remaining = historyMs - Math.max(0, timestamp - fault.observed_at);
  if (y === null || remaining <= 0) return null;
  return { y, remaining, color: fault.major ? 0xffb352 : 0x5cf4ee };
}
