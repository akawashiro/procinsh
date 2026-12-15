import type { ThreadSample } from "../shared/api-types.js";
import { parseAddress } from "../shared/memory-layout.js";
import { rangeAt, type MemoryBand } from "./address-space.js";
import { hex, mapName } from "./memory.js";

type Frame = ThreadSample["call_stack"][number];

function location(file: string | null, line: number | null) {
  if (!file) return "";
  return file.split("/").pop() + (line == null ? "" : ":" + line);
}

// DWARF reports the innermost function and location first. The server
// already promotes this entry to the physical frame's primary label.
function describeFrame(frame: Frame, bands: readonly MemoryBand[]) {
  const address = parseAddress(frame.address);
  const band = address === null ? undefined : rangeAt(bands, address);
  const module = band ? mapName(band) : "";
  const fallback =
    band && address !== null
      ? module + " +" + hex(address - band.start)
      : "Unknown frame";
  const source = location(frame.source_file, frame.line);
  const callers = (frame.inline_frames ?? [])
    .slice(1)
    .map((caller) =>
      [caller.function, location(caller.file, caller.line)]
        .filter(Boolean)
        .join(" · "),
    )
    .filter(Boolean);
  return {
    label: frame.symbol || fallback,
    offset:
      frame.symbol && frame.symbol_offset && !callers.length
        ? "+" + frame.symbol_offset
        : "",
    detail: [frame.symbol && module, source].filter(Boolean).join(" · "),
    callers,
    readable: !!band?.map.readable,
  };
}

export function createCallStack(
  inspect: (address: bigint, index: number) => void,
  resume: () => void,
) {
  const element = document.createElement("section");
  element.className = "thread-stack";
  element.setAttribute("aria-label", "Call stack");
  const live = document.createElement("button");
  live.className = "resume-stack";
  live.textContent = "Live";
  live.setAttribute("aria-label", "Resume live stack");
  live.hidden = true;
  live.onclick = resume;
  const list = document.createElement("ol");
  list.className = "stack-list";
  list.start = 0;
  list.tabIndex = 0;
  list.setAttribute("aria-label", "Stack frames, innermost first");
  const empty = document.createElement("small");
  empty.textContent = "No stack captured";
  element.append(list, empty);

  // Keep the tap target and keyboard focus stable across samples at the
  // same stack depth. The current address belongs to the displayed row.
  function appendRow(i: number) {
    const row = document.createElement("li");
    const index = document.createElement("span");
    index.textContent = "#" + i;
    const body = document.createElement("span");
    body.append(
      document.createElement("strong"),
      document.createElement("em"),
      document.createElement("small"),
    );
    const link = document.createElement("button");
    const address = document.createElement("span");
    address.className = "frame-address";
    link.onclick = () => {
      if (i === 0) return resume();
      const at = parseAddress(link.dataset.address);
      if (at !== null) void inspect(at, i);
    };
    link.append(index, body, address);
    row.append(link);
    list.append(row);
    return row;
  }

  function update(
    sample: ThreadSample | undefined,
    bands: readonly MemoryBand[],
    exited: boolean,
  ) {
    const frames = sample?.call_stack ?? [];
    list.hidden = !frames.length;
    empty.hidden = !!frames.length || (!sample && !exited);

    // Preserve scroll, selection and keyboard focus across equal samples.
    while (list.children.length > frames.length)
      list.lastElementChild!.remove();
    frames.forEach((frame, i) => {
      const { label, offset, detail, callers, readable } = describeFrame(
        frame,
        bands,
      );
      const row = list.children[i] ?? appendRow(i);
      const link = row.querySelector("button")!;
      const name = link.querySelector("strong")!;
      const delta = link.querySelector("em")!;
      const info = link.querySelector("small")!;
      const details = [detail, ...callers.map((c) => "↳ " + c)]
        .filter(Boolean)
        .join("\n");
      const disabled = exited || (i > 0 && !readable);
      if (link.disabled !== disabled) link.disabled = disabled;
      if (info.textContent !== details) info.textContent = details;
      if (delta.textContent !== offset) delta.textContent = offset;
      if (name.textContent === label && link.dataset.address === frame.address)
        return;
      name.textContent = label;
      link.dataset.address = frame.address;
      link.querySelector(".frame-address")!.textContent = frame.address;
      link.setAttribute(
        "aria-label",
        (i === 0 ? "Follow current instruction" : "Disassemble frame " + i) +
          ", " +
          label +
          " at " +
          frame.address,
      );
    });
  }
  function select(index: number | undefined) {
    if (!live.hidden && index === undefined) list.scrollTop = 0;
    live.hidden = index === undefined;
    const row = list.children[index ?? 0];
    const previous = list.querySelector("[aria-current]");
    if (previous !== row) {
      previous?.removeAttribute("aria-current");
      row?.setAttribute("aria-current", "true");
      if (index !== undefined && row instanceof HTMLElement) {
        const bottom = row.offsetTop + row.offsetHeight;
        if (bottom > list.scrollTop + list.clientHeight)
          list.scrollTop = bottom - list.clientHeight;
        if (row.offsetTop < list.scrollTop) list.scrollTop = row.offsetTop;
      }
    }
  }
  function reset() {
    live.remove();
    list.replaceChildren();
    element.remove();
  }
  return { element, live, list, update, select, reset };
}
