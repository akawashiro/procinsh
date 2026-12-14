import type { ProcessMemoryWindow, Target } from "../shared/api-types.js";
import { api, errorMessage } from "../shared/api.js";
import { Display, bytes } from "../shared/display.js";
import { parseAddress } from "../shared/memory-layout.js";
import { query, same } from "../shared/navigation.js";
import {
  mappingDescription,
  rangeAt,
  type MemoryBand,
} from "./address-space.js";
import { instructionRows } from "./instructions.js";

export const hex = (address: bigint) => "0x" + address.toString(16);
export const mapName = ({ map }: MemoryBand) =>
  map.pathname?.split("/").pop() || "[anonymous]";

export function formatWindow(data: ProcessMemoryWindow, end: bigint) {
  const start = BigInt(data.address);
  const lines = data.executable
    ? instructionRows(data, end).map((row) => hex(row.start) + "  " + row.text)
    : [];
  if (lines.length) lines.push("");
  for (let i = 0; i < data.bytes.length; i += 8) {
    const chunk = data.bytes.slice(i, i + 8);
    const digits = chunk.map((b) => b.toString(16).padStart(2, "0")).join(" ");
    const ascii = chunk
      .map((b) => (b >= 32 && b < 127 ? String.fromCharCode(b) : "."))
      .join("");
    lines.push(
      hex(start + BigInt(i)) + "  " + digits.padEnd(23) + "  " + ascii,
    );
  }
  return lines.join("\n");
}

function sameMapping(a: MemoryBand, b: MemoryBand) {
  return (
    a.start === b.start &&
    a.end === b.end &&
    a.map.pathname === b.map.pathname &&
    a.map.inode === b.map.inode &&
    a.map.device.major === b.map.device.major &&
    a.map.device.minor === b.map.device.minor &&
    a.map.file_offset === b.map.file_offset &&
    Display.permissions(a.map) === Display.permissions(b.map)
  );
}

// A snapshot belongs to one explicit selection. Scene ticks and camera
// gestures must never schedule additional memory reads.
export function createMemoryInspector(
  host: HTMLElement,
  remote: string | null,
  changed: () => void,
) {
  const panel = host.querySelector<HTMLElement>("#lens")!;
  const name = panel.querySelector("strong")!;
  const info = panel.querySelector<HTMLElement>("#mapping-info")!;
  const form = panel.querySelector("form")!;
  const address = form.querySelector("input")!;
  const status = panel.querySelector<HTMLElement>("#read-status")!;
  const snapshot = panel.querySelector("pre")!;
  const closeButton = panel.querySelector<HTMLButtonElement>("#close-lens")!;
  const select = document.querySelector<HTMLSelectElement>("#mapping-select")!;
  const stack = document.querySelector<HTMLButtonElement>("#inspect-stack")!;
  let controller: AbortController | undefined;
  let target: Target | undefined;
  let maps: readonly MemoryBand[] = [];
  let selected: MemoryBand | undefined;
  let source: HTMLElement | undefined;
  let at: bigint | undefined;
  let sp: bigint | null = null;

  function markSource(element?: HTMLElement) {
    source?.removeAttribute("aria-current");
    source = element;
    source?.setAttribute("aria-current", "true");
  }
  function close() {
    controller?.abort();
    markSource();
    panel.hidden = true;
    selected = undefined;
    at = undefined;
    snapshot.textContent = status.textContent = address.value = "";
    changed();
  }
  async function inspect(value: bigint, element?: HTMLElement) {
    if (!target || target.exited) return;
    const band = rangeAt(maps, value);
    if (!band) return;
    controller?.abort();
    markSource(element);
    selected = band;
    at = value;
    panel.hidden = false;
    name.textContent = band.map.executable ? "Code & bytes" : "Memory bytes";
    info.textContent = mappingDescription(band);
    address.value = hex(value);
    snapshot.textContent = "";
    snapshot.scrollTop = snapshot.scrollLeft = 0;
    changed();
    if (!band.map.readable) {
      status.textContent = "This mapping is not readable.";
      return;
    }
    const id = target.summary.identity;
    const params = new URLSearchParams({
      mapping_start: hex(band.start),
      mapping_end: hex(band.end),
      address: hex(value),
    });
    controller = new AbortController();
    const { signal } = controller;
    status.textContent = "Reading memory…";
    try {
      const result = await api<ProcessMemoryWindow>(
        `/api/processes/memory?${query(id, remote)}&${params}`,
        { signal },
      );
      if (signal.aborted) return;
      if (
        !same(result.process_id, id) ||
        parseAddress(result.address) !== value ||
        value + BigInt(result.bytes.length) > band.end
      )
        throw Error("Memory response does not match the selection.");
      snapshot.textContent = formatWindow(result, band.end);
      status.textContent = [
        `Snapshot · ${bytes(result.bytes.length)}`,
        result.architecture,
        result.read_error,
        result.decode_error,
      ]
        .filter(Boolean)
        .join(" · ");
    } catch (error) {
      if (!signal.aborted) status.textContent = errorMessage(error);
    }
  }
  form.onsubmit = (e) => {
    e.preventDefault();
    const value = parseAddress(address.value.trim());
    if (value === null || !rangeAt(maps, value)) {
      controller?.abort();
      snapshot.textContent = "";
      status.textContent =
        "Enter a mapped hexadecimal address starting with 0x.";
      return;
    }
    void inspect(value);
  };
  function escape(event: KeyboardEvent) {
    if (
      event.key === "Escape" &&
      !panel.hidden &&
      !document.querySelector("dialog[open], :popover-open")
    )
      close();
  }
  document.addEventListener("keydown", escape);
  closeButton.onclick = close;
  stack.onclick = () => {
    if (sp !== null) void inspect(sp);
  };
  select.onchange = () => {
    const value = parseAddress(select.value);
    select.selectedIndex = 0;
    if (value !== null) void inspect(value);
  };
  function update(
    next: Target | undefined,
    bands: readonly MemoryBand[],
    tid: number | undefined,
  ) {
    if (target && next && !same(target.summary.identity, next.summary.identity))
      close();
    target = next;
    if (maps !== bands) {
      const changedMappings =
        maps.length !== bands.length ||
        maps.some((b, i) => !sameMapping(b, bands[i]));
      maps = bands;
      if (selected) {
        const band = rangeAt(maps, selected.start);
        if (!band || !sameMapping(band, selected)) close();
        else info.textContent = mappingDescription(band);
      }
      if (changedMappings || !select.options.length) {
        const options = document.createDocumentFragment();
        options.append(new Option(`Memory map · ${maps.length}`, ""));
        for (const b of maps)
          options.append(
            new Option(
              `${hex(b.start)}  ${Display.permissions(b.map)}  ${mapName(b)}  ${bytes(Number(b.end - b.start))}`,
              hex(b.start),
            ),
          );
        select.replaceChildren(options);
      }
    }
    if (!target || target.exited) close();
    select.disabled = !maps.length || !target || target.exited;
    sp = parseAddress(
      target?.live_samples
        .find((s) => s.tid === tid)
        ?.registers.find((r) => r.role === "sp")?.value,
    );
    stack.disabled =
      select.disabled || sp === null || !rangeAt(maps, sp)?.map.readable;
  }
  return {
    inspect,
    update,
    close,
    get address() {
      return at;
    },
    get stackPointer() {
      return sp;
    },
    dispose() {
      close();
      document.removeEventListener("keydown", escape);
      stack.onclick = null;
      closeButton.onclick = null;
      select.onchange = null;
      form.onsubmit = null;
    },
  };
}
