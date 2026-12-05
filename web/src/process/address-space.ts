import type { MemoryMap } from "../shared/api-types.js";

export interface FloorBand {
  map: MemoryMap;
  start: bigint;
  end: bigint;
  left: number;
  width: number;
}

export function address(value: string | undefined) {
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

export function floorPosition(
  bands: readonly FloorBand[],
  value: string | undefined,
) {
  const at = address(value);
  if (at === null) return null;
  let lo = 0,
    hi = bands.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1,
      band = bands[mid];
    if (at < band.start) hi = mid;
    else if (at >= band.end) lo = mid + 1;
    else
      return (
        band.left +
        (band.width * Number(at - band.start)) / Number(band.end - band.start)
      );
  }
  return null;
}
