import { expect, test } from "vitest";
import {
  adjacentFloorAddress,
  floorPageAt,
  floorTileAt,
  overviewFloor,
  pageFloor,
  tileAddress,
  tilePosition,
} from "../src/process/floor-layout.js";
import { memoryMap } from "./support/fixtures.js";

function mapping(start: string, end: string) {
  return { ...memoryMap({ start, end }), rss_bytes: null, pss_bytes: null };
}

test("the floor orders mappings and leaves holes unmapped at full-width addresses", () => {
  const layout = overviewFloor([
    mapping("0xffffffffff002000", "0xffffffffff002010"),
    mapping("0xffffffffff000000", "0xffffffffff002000"),
    mapping("0x4000", "0x5000"),
  ]);
  expect(floorTileAt(layout, 0x4fffn)?.index).toBe(0);
  expect(floorTileAt(layout, 0x5000n)).toBeNull();
  const { tile } = floorTileAt(layout, 0xffffffffff001fffn)!;
  expect(tile.end).toBe(0xffffffffff002000n);
  expect(floorTileAt(layout, tile.end)?.index).toBe(2);
  const point = tilePosition(tile, 0xffffffffff001f20n);
  expect(tileAddress(tile, point.x, point.z)).toBe(0xffffffffff001f20n);
});

test("hex pages contain at most sixteen tiles and end at the mapping boundary", () => {
  const overview = overviewFloor([
    mapping("0x1234", "0x2270"),
    mapping("0x8000", "0x8133"),
  ]);
  const first = floorPageAt(overview.tiles[0].band, 0x2000n);
  expect(pageFloor(first).tiles).toHaveLength(16);
  expect(adjacentFloorAddress(overview, first, 1)).toBe(0x2234n);
  const last = floorPageAt(overview.tiles[0].band, 0x2234n);
  expect(pageFloor(last).tiles.map(({ start, end }) => [start, end])).toEqual([
    [0x2234n, 0x2270n],
  ]);
  expect(adjacentFloorAddress(overview, last, 1)).toBe(0x8000n);
  const next = floorPageAt(overview.tiles[1].band, 0x8000n);
  expect(adjacentFloorAddress(overview, next, -1)).toBe(0x226fn);
});
