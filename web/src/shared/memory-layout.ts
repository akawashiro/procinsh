import type { MemoryMap } from "./api-types.js";

export function parseAddress(value: string | undefined) {
  return value && /^0x[0-9a-f]+$/i.test(value) ? BigInt(value) : null;
}

export function layoutMaps<M extends Pick<MemoryMap, "start" | "end">>(
  maps: readonly M[],
) {
  // Parse each address once; comparing BigInts parsed inside the sort
  // comparator dominated snapshot updates.
  const sorted = maps
    .flatMap((m) => {
      const start = parseAddress(m.start),
        end = parseAddress(m.end);
      return start !== null && end !== null && end > start
        ? [{ m, start, end }]
        : [];
    })
    .sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0));
  const sizes = sorted.map(({ start, end }) => Number(end - start));
  const total = sizes.reduce((a, b) => a + b, 0) || 1,
    gap = 0.018;
  const heights = sizes.map((size) => Math.max(0.008, (size / total) * 7));
  let end = 0;
  for (const h of heights) end += h + gap;
  let z = 0;
  return sorted.map(({ m }, i) => {
    const h = heights[i];
    const result = { ...m, z: (z / end) * 8, h: (h / end) * 8 };
    z += h + gap;
    return result;
  });
}

export function regionColor(
  r: Pick<MemoryMap, "pathname" | "executable" | "writable">,
) {
  const p = r.pathname || "";
  return p.includes("[stack")
    ? 0xab8add
    : p === "[heap]"
      ? 0x6cda92
      : r.executable
        ? 0x5ddad4
        : r.writable
          ? 0x347d91
          : 0x244b5e;
}
