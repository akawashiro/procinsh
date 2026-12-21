// @vitest-environment jsdom
import { afterEach, expect, test, vi } from "vitest";
import {
  layoutMemory,
  addressHeight,
  addressAtHeight,
  mappingDescription,
  residency,
  residentPercent,
} from "../src/process/address-space.js";
import { createFrameInspector } from "../src/process/memory.js";
import { createThreadColumn } from "../src/process/thread-cards.js";
import { overviewBands } from "../src/process/tower.js";
import type { ProcessDisassembly } from "../src/shared/api-types.js";
import {
  memoryMap,
  processObservation,
  targetInfo,
  threadObservation,
  threadSample,
} from "./support/fixtures.js";

const target = targetInfo();
const mapping = {
  ...memoryMap({ executable: true }),
  rss_bytes: 2048,
  pss_bytes: null,
};
const bands = layoutMemory([mapping]);
const sample: ProcessDisassembly = {
  process_id: target.summary.identity,
  address: "0x1000",
  previous_instructions: [],
  architecture: null,
  instructions: [],
  read_error: "Partial read",
  decode_error: null,
};

test("overview preserves address order and makes small mappings visible beside reservations", () => {
  const [small, large] = overviewBands(
    layoutMemory([
      {
        ...mapping,
        start: "0x2000",
        end: "0xfffffffffffff000",
        rss_bytes: null,
      },
      mapping,
    ]),
    600,
  );
  expect(small.y).toBeGreaterThan(large.y + large.height);
  expect(small.height).toBeGreaterThan(1);
  expect(small.height).toBeLessThan(large.height);
  expect(residency(small)).toBe(0.5);
  expect(mappingDescription(small)).toContain("50% resident");
  expect(residency(large)).toBeNull();
  expect(mappingDescription(large)).toContain("RSS unavailable");
  expect(addressAtHeight(small, addressHeight([small], 0x1800n)!)).toBe(
    0x1800n,
  );
  expect(addressAtHeight(large, large.y)).toBe(large.end - 1n);
});

test("residency labels distinguish empty and fully resident mappings from rounded fractions", () => {
  const percent = (rss_bytes: number) =>
    residentPercent({
      ...bands[0],
      map: { ...mapping, rss_bytes },
    });
  expect(percent(0)).toBe("0%");
  expect(percent(1)).toBe("<1%");
  expect(percent(4095)).toBe(">99%");
  expect(percent(4096)).toBe("100%");
});

function setup() {
  const fetch = vi.fn<typeof globalThis.fetch>();
  vi.stubGlobal("fetch", fetch);
  const inspector = createFrameInspector("remote & host", () => {});
  inspector.update(target, bands, 1);
  return { inspector, fetch };
}
afterEach(() => {
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

test("the pinned selection follows the recursive frame only on its original thread", () => {
  const { inspector, fetch } = setup();
  fetch.mockResolvedValueOnce(Response.json(sample));
  const focus = vi.fn();
  const column = createThreadColumn(focus, inspector.inspect);
  const frame = {
    address: "0x1000",
    symbol: "recursive",
    symbol_offset: null,
    source_file: null,
    line: null,
    inline_frames: [],
  };
  const tids = [1, 2];
  const data = targetInfo({
    observation: processObservation({
      threads: tids.map((tid) => threadObservation({ tid })),
    }),
    live_samples: tids.map((tid) =>
      threadSample({
        tid,
        sampled_at: 100,
        sample_age_ms: 625,
        call_stack: [frame, frame],
        unwind_stop: "end of stack",
      }),
    ),
  });
  column.update(data, new Set(tids));
  column.select(1, data, bands);
  const live =
    column.threadColumn.querySelector<HTMLButtonElement>(".resume-stack")!;
  expect(live.hidden).toBe(true);
  expect(
    column.threadColumn.querySelector(".selected .thread-card")?.textContent,
  ).toBe("thread · 1");
  expect(column.threadColumn.textContent).not.toContain("end of stack");
  expect(column.stackList.textContent).not.toContain(frame.address);
  const second = column.stackList.children[1];
  expect(second.querySelector("button")!.dataset.address).toBe(frame.address);
  second.querySelector("strong")!.click();
  expect(inspector.frame?.index).toBe(1);
  expect(inspector.frame?.address).toBe(0x1000n);
  data.live_samples[0].call_stack = [{ ...frame, symbol: "next sample" }];
  column.select(1, data, bands, inspector.frame?.index);
  expect(column.stackList.querySelector("[aria-current]")).toBe(second);
  expect(column.stackList.textContent).not.toContain("next sample");
  expect(live.hidden).toBe(false);
  live.click();
  expect(focus).toHaveBeenCalledOnce();
  inspector.close();
  column.select(1, data, bands);
  expect(column.stackList.textContent).toContain("next sample");
  expect(live.hidden).toBe(true);
  column.select(2, data, bands);
  expect(column.stackList.querySelector("[aria-current]")).toBe(
    column.stackList.firstElementChild,
  );
  expect(fetch).toHaveBeenCalledTimes(1);
  inspector.dispose();
  column.reset();
});

test("a pinned caller has four instructions on either side of the return address", async () => {
  const { inspector, fetch } = setup();
  const nop = (start: number) => ({
    address: "0x" + start.toString(16),
    bytes: [0x90],
    text: "nop",
  });
  fetch.mockResolvedValueOnce(
    Response.json({
      ...sample,
      address: "0x1010",
      previous_instructions: [
        ...Array.from({ length: 10 }, (_, i) => nop(0x1001 + i)),
        { address: "0x100b", bytes: [0xe8, 0, 0, 0, 0], text: "call 0x1010" },
      ],
      instructions: [
        { address: "0x1010", bytes: [0xc9], text: "leave" },
        ...Array.from({ length: 10 }, (_, i) => nop(0x1011 + i)),
      ],
    }),
  );
  await inspector.inspect(0x1010n, 1);
  const query = new URL(String(fetch.mock.calls[0][0]), "http://localhost")
    .searchParams;
  expect(query.has("instruction_context")).toBe(false);
  expect(query.get("address")).toBe("0x1010");
  expect(inspector.frame?.rows).toHaveLength(9);
  expect(inspector.frame?.rows[3]).toEqual({
    start: 0x100bn,
    text: "call 0x1010",
  });
  expect(inspector.frame?.rows[4]).toEqual({
    start: 0x1010n,
    text: "leave",
  });
  expect(inspector.frame?.rows.at(-1)?.start).toBe(0x1014n);
  expect(fetch).toHaveBeenCalledTimes(1);
  inspector.dispose();
});

test("late caller reads cannot replace a newer selection or the live block", async () => {
  const { inspector, fetch } = setup();
  const result = (address: string) =>
    Response.json({
      ...sample,
      address,
      read_error: null,
      instructions: [{ address, bytes: [0x41], text: "first instruction" }],
    });
  let finish!: (r: Response) => void;
  fetch
    .mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    )
    .mockResolvedValueOnce(result("0x1001"));
  const first = inspector.inspect(0x1000n, 1);
  await inspector.inspect(0x1001n, 2);
  finish(result("0x1000"));
  await first;
  expect(inspector.frame?.index).toBe(2);
  expect(inspector.frame?.rows[0].start).toBe(0x1001n);
  expect(fetch).toHaveBeenCalledTimes(2);
  fetch.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  const pending = inspector.inspect(0x1000n, 1);
  inspector.close();
  finish(result("0x1000"));
  await pending;
  expect(inspector.frame).toBeUndefined();
  inspector.dispose();
});

test("only an explicit readable executable selection fetches disassembly and late results cannot replace it", async () => {
  const { inspector, fetch } = setup();
  await inspector.inspect(0x2000n, 1);
  inspector.update(target, layoutMemory([{ ...mapping, readable: false }]), 1);
  await inspector.inspect(0x1000n, 1);
  expect(inspector.frame?.message).toMatch(/not readable/);
  inspector.update(
    target,
    layoutMemory([{ ...mapping, executable: false }]),
    1,
  );
  await inspector.inspect(0x1000n, 1);
  expect(inspector.frame?.message).toMatch(/not executable/);
  inspector.update(target, bands, 1);
  expect(fetch).not.toHaveBeenCalled();
  let finish!: (r: Response) => void;
  fetch
    .mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    )
    .mockResolvedValueOnce(Response.json({ ...sample, address: "0x00001001" }));
  const old = inspector.inspect(0x1000n, 1);
  await inspector.inspect(0x1001n, 1);
  const [url, options] = fetch.mock.calls[1];
  expect(
    Object.fromEntries(new URL(String(url), "http://localhost").searchParams),
  ).toEqual({
    pid: "1",
    start_time_ticks: "1",
    host: "remote & host",
    mapping_start: "0x1000",
    mapping_end: "0x2000",
    address: "0x1001",
  });
  expect(options?.cache).toBe("no-store");
  expect(fetch.mock.calls[0][1]?.signal?.aborted).toBe(true);
  finish(Response.json(sample));
  await old;
  expect(inspector.frame?.message).toContain("Partial read");
  inspector.update(target, layoutMemory([{ ...mapping, rss_bytes: 0 }]), 1);
  expect(inspector.frame?.address).toBe(0x1001n);
  inspector.update(target, layoutMemory([{ ...mapping, inode: "2" }]), 1);
  expect(inspector.frame).toBeUndefined();
  expect(fetch).toHaveBeenCalledTimes(2);
  inspector.dispose();
});

test("reject mismatched disassembly, clear the selected caller on exit and never read an exited process", async () => {
  const { inspector, fetch } = setup();
  fetch
    .mockResolvedValueOnce(
      Response.json({ ...sample, process_id: { pid: 1, start_time_ticks: 2 } }),
    )
    .mockResolvedValueOnce(Response.json(sample));
  await inspector.inspect(0x1000n, 1);
  expect(inspector.frame?.message).toMatch(/does not match/);
  expect(inspector.frame?.rows).toEqual([]);
  await inspector.inspect(0x1000n, 1);
  expect(inspector.frame?.address).toBe(0x1000n);
  inspector.update({ ...target, exited: true }, bands, 1);
  await inspector.inspect(0x1000n, 1);
  expect(inspector.frame).toBeUndefined();
  expect(fetch).toHaveBeenCalledTimes(2);
  inspector.dispose();
});
