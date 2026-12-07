import type { PageFault, SmapsEntry } from "../shared/api-types.js";
import { bytes, Display } from "../shared/display.js";
import { layoutMaps, parseAddress } from "../shared/memory-layout.js";

export interface MemoryBand {
  map: SmapsEntry;
  start: bigint;
  end: bigint;
  y: number;
  height: number;
}

export const towerHeight = 72;

export function layoutMemory(maps: readonly SmapsEntry[]): MemoryBand[] {
  return layoutMaps(maps).map(({ z, h, ...map }) => ({
    map,
    start: BigInt(map.start),
    end: BigInt(map.end),
    y: (z / 8) * towerHeight,
    height: (h / 8) * towerHeight,
  }));
}

export function addressHeight(
  bands: readonly MemoryBand[],
  value: string | undefined,
) {
  const at = parseAddress(value);
  if (at === null) return null;
  let lo = 0,
    hi = bands.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    const band = bands[mid];
    if (at < band.start) hi = mid;
    else if (at >= band.end) lo = mid + 1;
    else
      return (
        band.y +
        (band.height * Number(at - band.start)) / Number(band.end - band.start)
      );
  }
  return null;
}

export function mappingName(pathname: string | null) {
  if (!pathname) return "[anonymous]";
  if (pathname.startsWith("[")) return pathname;
  return pathname.slice(pathname.lastIndexOf("/") + 1);
}

export function mappingDescription({ map, start, end }: MemoryBand) {
  return [
    map.pathname || "[anonymous]",
    `${map.start}–${map.end} · ${Display.permissions(map)} · ${bytes(Number(end - start))}`,
    [
      map.rss_bytes != null && `RSS ${bytes(map.rss_bytes)}`,
      map.pss_bytes != null && `PSS ${bytes(map.pss_bytes)}`,
    ]
      .filter(Boolean)
      .join(" · "),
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
  const remaining = 1700 - Math.max(0, timestamp - fault.observed_at);
  if (y === null || remaining <= 0) return null;
  return { y, remaining, color: fault.major ? 0xffb352 : 0x5cf4ee };
}
