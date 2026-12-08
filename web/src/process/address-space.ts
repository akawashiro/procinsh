import type { PageFault, SmapsEntry } from "../shared/api-types.js";
import { bytes, Display } from "../shared/display.js";
import { layoutMaps, parseAddress } from "../shared/memory-layout.js";

import type { InstructionRow } from "./instructions.js";

export interface MemoryPart {
  start: bigint;
  end: bigint;
  top: number;
  height: number;
  instruction?: InstructionRow;
}

export interface MemoryBand {
  map: SmapsEntry;
  start: bigint;
  end: bigint;
  y: number;
  height: number;
  parts?: MemoryPart[];
}

export const towerHeight = 72;

export function layoutMemory(maps: readonly SmapsEntry[]): MemoryBand[] {
  return layoutMaps(maps).map(({ z, h, ...map }) => ({
    map,
    start: BigInt(map.start),
    end: BigInt(map.end),
    y: towerHeight - ((z + h) / 8) * towerHeight,
    height: (h / 8) * towerHeight,
  }));
}

export function sameMapping(a: MemoryBand, b: MemoryBand) {
  return (
    a.start === b.start &&
    a.end === b.end &&
    a.map.readable === b.map.readable &&
    a.map.executable === b.map.executable &&
    a.map.writable === b.map.writable &&
    a.map.private === b.map.private &&
    a.map.file_offset === b.map.file_offset &&
    a.map.inode === b.map.inode &&
    a.map.pathname === b.map.pathname &&
    a.map.device.major === b.map.device.major &&
    a.map.device.minor === b.map.device.minor
  );
}

export function expandMemory(
  bands: readonly MemoryBand[],
  index: number,
  rows: readonly InstructionRow[],
  rowHeight: number,
): MemoryBand[] {
  const band = bands[index];
  const parts: MemoryPart[] = [];
  let top = band.y + band.height;
  let start = band.start;
  function add(end: bigint, height: number, instruction?: InstructionRow) {
    parts.push({ start, end, top, height, instruction });
    top -= height;
    start = end;
  }
  function gap(end: bigint) {
    if (end > start)
      add(
        end,
        Math.max(
          rowHeight,
          band.height * (Number(end - start) / Number(band.end - band.start)),
        ),
      );
  }
  for (const row of rows) {
    gap(row.start);
    if (row.separate && parts.at(-1)?.instruction)
      add(row.start, rowHeight / 2);
    add(row.end, rowHeight, row);
  }
  gap(band.end);
  const delta = band.y - top;
  return bands.map((item, i) =>
    i < index
      ? item
      : i === index
        ? { ...item, y: top, height: item.height + delta, parts }
        : { ...item, y: item.y - delta },
  );
}

function rangeAt<T extends { start: bigint; end: bigint }>(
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
  instructionCenter = false,
) {
  const at = typeof value === "bigint" ? value : parseAddress(value);
  if (at === null) return null;
  const band = rangeAt(bands, at);
  if (!band) return null;
  const part = band.parts && rangeAt(band.parts, at);
  const { start, end, height, top } = part ?? {
    ...band,
    top: band.y + band.height,
  };
  if (instructionCenter && part?.instruction && at === start)
    return top - height / 2;
  return top - height * (Number(at - start) / Number(end - start));
}

export function addressAtHeight(band: MemoryBand, y: number) {
  const part = band.parts?.find(
    ({ top, height }) => y <= top && y > top - height,
  );
  const { start, end, top, height } = part ?? {
    ...band,
    top: band.y + band.height,
  };
  if (start === end) return start;
  const fraction = Math.max(0, Math.min(1, (top - y) / height));
  const scale = 2 ** 53;
  const address =
    start +
    (BigInt(Math.floor(fraction * scale)) * (end - start)) / BigInt(scale);
  return address < end ? address : end - 1n;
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
