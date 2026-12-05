import type { MemoryMap, PageFault } from "../shared/api-types.js";

export interface FloorBand {
  map: MemoryMap;
  start: bigint;
  end: bigint;
  left: number;
  width: number;
}

function address(value: string | undefined) {
  return value && /^0x[0-9a-f]+$/i.test(value) ? BigInt(value) : null;
}

/** Give small mappings visible width while keeping order and within-map offsets. */
export function layoutFloor(maps: readonly MemoryMap[]): FloorBand[] {
  const bands: FloorBand[] = [];
  for (const map of maps) {
    const start = address(map.start),
      end = address(map.end);
    if (start !== null && end !== null && end > start)
      bands.push({ map, start, end, left: 0, width: 0 });
  }
  bands.sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0));
  let left = 0;
  let previous = 0n;
  for (const band of bands) {
    if (left && previous !== band.start) left += 1;
    band.left = left;
    band.width = 1 + Math.log2(1 + Number(band.end - band.start) / 4096);
    left += band.width;
    previous = band.end;
  }
  const scale = 96 / (left || 1);
  for (const band of bands) {
    band.left = band.left * scale - 48;
    band.width *= scale;
  }
  return bands;
}

function findBand(bands: readonly FloorBand[], at: bigint | null) {
  if (at === null) return null;
  let lo = 0,
    hi = bands.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1,
      band = bands[mid];
    if (at < band.start) hi = mid;
    else if (at >= band.end) lo = mid + 1;
    else return band;
  }
  return null;
}

function projectAddress(band: FloorBand, at: bigint) {
  return (
    band.left +
    (band.width * Number(at - band.start)) / Number(band.end - band.start)
  );
}
export function floorPosition(
  bands: readonly FloorBand[],
  value: string | undefined,
) {
  const at = address(value),
    band = findBand(bands, at);
  return band && at !== null ? projectAddress(band, at) : null;
}
/** Position a source-host observation in its thread lane using source-host time. */
export function faultPulse(
  fault: PageFault,
  bands: readonly FloorBand[],
  lanes: ReadonlyMap<number, number>,
  timestamp: number,
) {
  const at = address(fault.page),
    band = findBand(bands, at),
    lane = lanes.get(fault.tid);
  const remaining = 1700 - Math.max(0, timestamp - fault.observed_at);
  if (!band || at === null || lane === undefined || remaining <= 0) return null;
  return {
    x: projectAddress(band, at),
    lane,
    remaining,
    color: fault.major ? 0xffb352 : 0x5cf4ee,
    title: `${fault.major ? "Major" : "Minor"} fault ×${fault.count} · ${fault.page} · ${band.map.pathname || "[anonymous]"} · TID ${fault.tid}`,
  };
}
