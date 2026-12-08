import { errorMessage } from "../shared/api.js";
import type { ProcessId, ProcessMemoryWindow } from "../shared/api-types.js";
import { parseAddress } from "../shared/memory-layout.js";
import { same } from "../shared/navigation.js";
import { sameMapping, type MemoryBand } from "./address-space.js";

import {
  extendInstructionWindows,
  instructionRows,
  memoryWindowSize,
  type InstructionRow,
} from "./instructions.js";

export interface InstructionView {
  band: MemoryBand;
  rows: readonly InstructionRow[];
}

export type ReadMemoryWindow = (
  id: ProcessId,
  start: bigint,
  end: bigint,
  address: bigint,
  signal: AbortSignal,
) => Promise<ProcessMemoryWindow>;

interface MemoryFocus {
  band: MemoryBand;
  address: bigint;
}

function addressText(address: bigint) {
  return `0x${address.toString(16).padStart(16, "0")}`;
}

function hexBytes(bytes: number[]) {
  return bytes.map((byte) => byte.toString(16).padStart(2, "0")).join(" ");
}

export function formatHexWindow(address: bigint, bytes: number[]) {
  const rows: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += 16) {
    const row = bytes.slice(offset, offset + 16);
    const ascii = row
      .map((byte) =>
        byte >= 32 && byte <= 126 ? String.fromCharCode(byte) : ".",
      )
      .join("");
    rows.push(
      `${addressText(address + BigInt(offset))}  ${hexBytes(row).padEnd(47)}  |${ascii}|`,
    );
  }
  return rows.join("\n");
}

export function createMemoryWindow(
  host: HTMLElement,
  read: ReadMemoryWindow,
  showInstructions: (view: InstructionView | null) => void,
  visibleInstruction: () => bigint | undefined,
) {
  const panel = host.querySelector<HTMLElement>("#memory-window")!;
  const title = panel.querySelector<HTMLElement>("#memory-mapping")!;
  const form = panel.querySelector<HTMLFormElement>("#memory-address-form")!;
  const input = panel.querySelector<HTMLInputElement>("#memory-address")!;
  const [previous, next, refresh] = ["previous", "next", "refresh"].map((id) =>
    panel.querySelector<HTMLButtonElement>(`#memory-${id}`)!,
  );
  const modes = panel.querySelector<HTMLElement>("#memory-modes")!;
  const assembly = modes.querySelector<HTMLButtonElement>("#memory-assembly")!;
  const hex = modes.querySelector<HTMLButtonElement>("#memory-hex")!;
  const status = panel.querySelector<HTMLElement>("#memory-status")!;
  const contents = panel.querySelector<HTMLElement>("#memory-contents")!;

  let target: ProcessId | undefined;
  let exited = false;
  let focus: MemoryFocus | undefined;
  let address = 0n;
  let hexadecimal = false;
  let result: ProcessMemoryWindow | undefined;
  let timer: number | undefined;
  let pending: AbortController | undefined;
  let windows: InstructionRow[][] = [];
  const blocked = new Set<"before" | "after">();

  function cancel() {
    clearTimeout(timer);
    timer = undefined;
    pending?.abort();
    pending = undefined;
    result = undefined;
    windows = [];
    blocked.clear();
    showInstructions(null);
    contents.hidden = true;
    contents.textContent = "";
    modes.hidden = true;
    status.textContent = "";
  }

  function reset() {
    cancel();
    focus = undefined;
    panel.hidden = true;
  }

  function render() {
    if (!result) return;
    const rows = windows.flat();
    const showHex =
      hexadecimal || !result.executable || !result.architecture || !rows.length;
    assembly.disabled = !rows.length;
    modes.hidden = !result.executable || !result.architecture;
    hex.setAttribute("aria-pressed", String(showHex));
    assembly.setAttribute("aria-pressed", String(!showHex));
    if (focus && !showHex && rows.length)
      showInstructions({ band: focus.band, rows });
    else showInstructions(null);
    contents.textContent = showHex
      ? formatHexWindow(address, result.bytes)
      : "";
    contents.hidden = !contents.textContent;
    contents.scrollTop = 0;
    status.textContent = [
      result.read_error,
      !showHex || !rows.length ? result.decode_error : null,
      !showHex && result.architecture === "x86_64"
        ? "Decoding starts at the selected address. Use an instruction boundary for accurate results."
        : null,
    ]
      .filter(Boolean)
      .join(" ");
  }

  function select(selected: bigint, delay = 0) {
    if (!focus || !target) return;
    const { band } = focus;
    cancel();
    address = selected;
    input.value = addressText(address);
    input.setCustomValidity("");
    for (const field of form.querySelectorAll<
      HTMLInputElement | HTMLButtonElement
    >("input, button"))
      field.disabled = exited || !band.map.readable;
    previous.disabled ||= address <= band.start;
    next.disabled ||= address + memoryWindowSize >= band.end;
    if (exited || !band.map.readable) {
      status.textContent = exited
        ? "Process exited."
        : "Memory mapping is not readable.";
      return;
    }
    status.textContent = "Reading process memory…";
    const id = target;
    timer = window.setTimeout(async () => {
      const request = new AbortController();
      pending = request;
      try {
        const response = await read(
          id,
          band.start,
          band.end,
          selected,
          request.signal,
        );
        if (request !== pending) return;
        if (
          !same(id, response.process_id) ||
          parseAddress(response.address) !== selected
        )
          throw new Error(
            "Memory response did not match the selected address.",
          );
        result = response;
        const rows = instructionRows(response, band.end);
        if (rows.length) windows = [rows];
        if (response.read_error) blocked.add("after");
        render();
      } catch (error) {
        if (request === pending) status.textContent = errorMessage(error);
      } finally {
        if (request === pending) pending = undefined;
      }
    }, delay);
  }

  async function extend(edge: "before" | "after") {
    if (
      !focus ||
      !target ||
      !result ||
      !windows.length ||
      hexadecimal ||
      pending ||
      exited ||
      blocked.has(edge)
    )
      return;
    const { band } = focus;
    const first = windows[0][0].start;
    const last = windows.at(-1)!.at(-1)!.end;
    const start =
      edge === "after"
        ? last
        : first - memoryWindowSize > band.start
          ? first - memoryWindowSize
          : band.start;
    if (start >= band.end || (edge === "before" && start >= first)) return;
    const request = new AbortController();
    pending = request;
    try {
      const response = await read(
        target,
        band.start,
        band.end,
        start,
        request.signal,
      );
      if (request !== pending) return;
      if (
        !same(target, response.process_id) ||
        parseAddress(response.address) !== start ||
        response.architecture !== result.architecture
      )
        throw new Error(
          "Memory response did not match the requested instruction range.",
        );
      const rows = instructionRows(
        response,
        edge === "before" ? first : band.end,
      );
      if (!rows.length)
        throw new Error(
          response.read_error ||
            response.decode_error ||
            "No more instructions could be decoded.",
        );
      windows = extendInstructionWindows(
        windows,
        rows,
        edge,
        response.architecture,
      );
      render();
      if (response.read_error) {
        status.textContent = response.read_error;
        blocked.add(edge);
      }
    } catch (error) {
      if (request === pending) {
        blocked.add(edge);
        status.textContent = errorMessage(error);
      }
    } finally {
      if (request === pending) pending = undefined;
    }
  }

  form.onsubmit = (event) => {
    event.preventDefault();
    if (!focus) return;
    const selected = parseAddress(input.value.trim());
    if (
      selected === null ||
      selected < focus.band.start ||
      selected >= focus.band.end
    ) {
      input.setCustomValidity(
        "Enter a hexadecimal address within this mapping.",
      );
      input.reportValidity();
      return;
    }
    select(selected);
  };
  input.oninput = () => input.setCustomValidity("");
  previous.onclick = () => {
    if (!focus) return;
    const start = focus.band.start;
    select(
      address - start < memoryWindowSize ? start : address - memoryWindowSize,
    );
  };
  next.onclick = () => select(address + memoryWindowSize);
  refresh.onclick = () => select(address);
  assembly.onclick = () => {
    hexadecimal = false;
    render();
  };
  hex.onclick = () => {
    hexadecimal = true;
    const at = visibleInstruction();
    if (at !== undefined && at !== address) select(at);
    else render();
  };

  return {
    element: panel,
    extend,
    seekInstruction(at: bigint) {
      if (focus && !exited && focus.band.start <= at && at < focus.band.end)
        select(at);
    },
    busy: () => pending !== undefined,
    isOpen: () => !panel.hidden,
    hasMapping: (bands: readonly MemoryBand[]) => {
      const selected = focus?.band;
      return !selected || bands.some((band) => sameMapping(band, selected));
    },
    updateTarget(id: ProcessId, isExited: boolean) {
      if (!same(target, id)) reset();
      target = id;
      if (exited !== isExited) {
        exited = isExited;
        if (focus) select(address);
      }
    },
    updateFocus(band: MemoryBand | undefined, selected?: bigint, pc?: bigint) {
      if (!band || selected === undefined) {
        if (focus) reset();
        return;
      }
      const { start } = band;
      const aligned =
        pc ??
        start + ((selected - start) / memoryWindowSize) * memoryWindowSize;
      const unchanged = focus && sameMapping(focus.band, band);
      if (unchanged && focus?.address === aligned) return;
      if (!unchanged) hexadecimal = false;
      focus = { band, address: aligned };
      panel.hidden = false;
      title.textContent = band.map.pathname || "[anonymous]";
      select(aligned, 150);
    },
    reset,
    dispose() {
      reset();
      form.onsubmit = input.oninput = null;
      previous.onclick =
        next.onclick =
        refresh.onclick =
        assembly.onclick =
        hex.onclick =
          null;
    },
  };
}
