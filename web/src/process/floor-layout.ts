import { layoutMemory, type MemoryBand } from "./address-space.js";
import { memoryWindowSize } from "./instructions.js";
import type { SmapsEntry } from "../shared/api-types.js";

const pageColumns = 4;
const pageSize = memoryWindowSize * BigInt(pageColumns ** 2);
const subdivision = 256;
const fractionalScale = 2 ** 32;

export interface FloorPage {
  band: MemoryBand;
  start: bigint;
}

export interface FloorTile {
  band: MemoryBand;
  start: bigint;
  end: bigint;
}

export interface FloorLayout {
  tiles: FloorTile[];
  columns: number;
  rows: number;
}

export function overviewFloor(maps: readonly SmapsEntry[]): FloorLayout {
  const tiles = layoutMemory(maps).map((band) => ({
    band,
    start: band.start,
    end: band.end,
  }));
  const columns = Math.max(1, Math.ceil(Math.sqrt(tiles.length * 1.5)));
  return {
    tiles,
    columns,
    rows: Math.max(1, Math.ceil(tiles.length / columns)),
  };
}

export function floorTileAt(layout: FloorLayout, address: bigint) {
  let low = 0;
  let high = layout.tiles.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (layout.tiles[mid].end <= address) low = mid + 1;
    else high = mid;
  }
  const tile = layout.tiles[low];
  return tile && tile.start <= address ? { tile, index: low } : null;
}

export function floorPageAt(band: MemoryBand, address: bigint): FloorPage {
  return {
    band,
    start: band.start + ((address - band.start) / pageSize) * pageSize,
  };
}

export function pageFloor(page: FloorPage): FloorLayout {
  const tiles: FloorTile[] = [];
  const limit = page.start + pageSize;
  for (
    let start = page.start;
    start < limit && start < page.band.end;
    start += memoryWindowSize
  ) {
    const end = start + memoryWindowSize;
    tiles.push({
      band: page.band,
      start,
      end: end < page.band.end ? end : page.band.end,
    });
  }
  return {
    tiles,
    columns: pageColumns,
    rows: Math.ceil(tiles.length / pageColumns),
  };
}

export function adjacentFloorAddress(
  overview: FloorLayout,
  page: FloorPage,
  step: -1 | 1,
) {
  const index = floorTileAt(overview, page.start)?.index;
  if (index === undefined) return undefined;
  const start = page.start + BigInt(step) * pageSize;
  if (start >= page.band.start && start < page.band.end) return start;
  const neighbor = overview.tiles[index + step];
  return neighbor && (step === 1 ? neighbor.start : neighbor.end - 1n);
}

export function tileAddress(tile: FloorTile, x: number, z: number) {
  const fraction =
    (Math.min(subdivision - 1, Math.floor(z * subdivision)) + x) / subdivision;
  return (
    tile.start +
    (BigInt(Math.floor(fraction * fractionalScale)) * (tile.end - tile.start)) /
      BigInt(fractionalScale)
  );
}

/** Keep addresses ordered in small rows inside a tile. */
export function tilePosition(tile: FloorTile, address: bigint) {
  const scaled =
    Number(
      ((address - tile.start) * BigInt(subdivision) * BigInt(fractionalScale)) /
        (tile.end - tile.start),
    ) / fractionalScale;
  return { x: scaled % 1, z: Math.floor(scaled) / subdivision };
}
