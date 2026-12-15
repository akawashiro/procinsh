import type { ThreadSample } from "../shared/api-types.js";
import { parseAddress } from "../shared/memory-layout.js";
import { rangeAt, type MemoryBand } from "./address-space.js";
import { hex, mapName } from "./memory.js";

type Frame = ThreadSample["call_stack"][number];

function location(file: string | null, line: number | null, full: boolean) {
  if (!file) return "";
  return (
    (full ? file : file.split("/").pop()) + (line == null ? "" : ":" + line)
  );
}

// DWARF reports the innermost function and location first. The server
// already promotes this entry to the physical frame's primary label.
export function describeFrame(
  frame: Frame,
  bands: readonly MemoryBand[],
  full = false,
) {
  const address = parseAddress(frame.address);
  const band = address === null ? undefined : rangeAt(bands, address);
  const module = band
    ? (full ? band.map.pathname : mapName(band)) || "[anonymous]"
    : "";
  const fallback =
    band && address !== null
      ? module + " +" + hex(address - band.start)
      : "Unknown frame";
  const source = location(frame.source_file, frame.line, full);
  const callers = (frame.inline_frames ?? [])
    .slice(1)
    .map((caller) =>
      [caller.function, location(caller.file, caller.line, full)]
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
    address,
  };
}

function stackText(sample: ThreadSample, bands: readonly MemoryBand[]) {
  const lines = sample.call_stack.map((frame, index) => {
    const { label, offset, detail, callers } = describeFrame(
      frame,
      bands,
      true,
    );
    return [
      `#${index}  ${frame.address}  ${label}${offset}`,
      detail && "    " + detail,
      ...callers.map((c) => "    ↳ " + c),
    ]
      .filter(Boolean)
      .join("\n");
  });
  if (sample.unwind_stop) lines.push(sample.unwind_stop);
  return lines.join("\n\n");
}

export function createCallStack(
  inspect: (address: bigint, index: number) => void,
  resume: () => void,
) {
  const element = document.createElement("section");
  element.className = "thread-stack";
  element.setAttribute("aria-label", "Call stack");
  const heading = document.createElement("div");
  heading.className = "stack-heading";
  const count = document.createElement("strong");
  const expand = document.createElement("button");
  expand.textContent = "Full stack";
  expand.setAttribute("aria-haspopup", "dialog");
  const live = document.createElement("button");
  live.className = "resume-stack";
  live.textContent = "Live";
  live.setAttribute("aria-label", "Resume live stack");
  live.hidden = true;
  live.onclick = resume;
  heading.append(count, expand, live);
  const list = document.createElement("ol");
  list.className = "stack-list";
  list.start = 0;
  list.tabIndex = 0;
  list.setAttribute("aria-label", "Stack frames, innermost first");
  const stop = document.createElement("small");
  element.append(heading, list, stop);
  const dialog = document.querySelector<HTMLDialogElement>("#full-stack")!;
  const text = dialog.querySelector("pre")!;
  const title = dialog.querySelector("strong")!;
  dialog.onclose = () => {
    if (!dialog.open) text.textContent = "";
  };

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
    expand.hidden = list.hidden = !frames.length;
    expand.onclick = () => {
      if (!sample) return;
      // A stable snapshot lets readers select/copy deep stacks while the
      // underlying cards continue to follow new observations.
      title.textContent = `Stack snapshot · TID ${sample.tid} · ${frames.length} frames`;
      text.textContent = stackText(sample, bands);
      dialog.showModal();
      text.scrollTop = 0;
    };
    const message =
      sample?.unwind_stop ||
      (frames.length
        ? ""
        : sample || exited
          ? "No stack captured"
          : "Waiting for sample");
    stop.hidden = !message;
    if (stop.textContent !== message) stop.textContent = message;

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
    count.textContent =
      (live.hidden ? "Call stack · " : "Pinned · #") +
      (index ?? list.children.length);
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
    if (dialog.open) dialog.close();
    list.replaceChildren();
    element.remove();
    expand.onclick = null;
  }
  return { element, list, update, select, reset };
}
