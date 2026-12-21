import type { ProcessDisassembly, Target } from "../shared/api-types.js";
import { api, errorMessage } from "../shared/api.js";
import { parseAddress } from "../shared/memory-layout.js";
import { query, same } from "../shared/navigation.js";
import { rangeAt, sameMapping, type MemoryBand } from "./address-space.js";
import {
  focusedInstructionRows,
  type InstructionFocus,
} from "./instructions.js";

export const hex = (address: bigint) => "0x" + address.toString(16);
export const mapName = ({ map }: MemoryBand) =>
  map.pathname?.split("/").pop() || "[anonymous]";

// A pinned caller owns one instruction request. Mapping selection and live
// observations never trigger a memory read.
export function createFrameInspector(
  remote: string | null,
  changed: () => void,
) {
  let controller: AbortController | undefined;
  let target: Target | undefined;
  let maps: readonly MemoryBand[] = [];
  let selected: MemoryBand | undefined;
  let frame: (InstructionFocus & { index: number }) | undefined;
  let sp: bigint | null = null;

  function close() {
    if (!frame) return;
    controller?.abort();
    controller = undefined;
    frame = undefined;
    selected = undefined;
    changed();
  }

  async function inspect(value: bigint, index: number) {
    if (!target || target.exited) return;
    const band = rangeAt(maps, value);
    if (!band) return;
    controller?.abort();
    selected = band;
    const unavailable = !band.map.readable
      ? "This mapping is not readable."
      : !band.map.executable
        ? "This mapping is not executable."
        : "";
    frame = {
      index,
      address: value,
      rows: [],
      message: unavailable || "Reading instructions…",
    };
    changed();
    if (unavailable) return;

    const id = target.summary.identity;
    const params = new URLSearchParams({
      mapping_start: hex(band.start),
      mapping_end: hex(band.end),
      address: hex(value),
    });
    controller = new AbortController();
    const { signal } = controller;
    try {
      const result = await api<ProcessDisassembly>(
        `/api/processes/disassembly?${query(id, remote)}&${params}`,
        { signal },
      );
      if (signal.aborted) return;
      if (
        !same(result.process_id, id) ||
        parseAddress(result.address) !== value
      )
        throw Error("Disassembly does not match the selection.");
      frame.rows = focusedInstructionRows(result, band);
      frame.message = frame.rows.length
        ? ""
        : result.read_error ||
          result.decode_error ||
          "No instructions at this address";
    } catch (error) {
      if (signal.aborted) return;
      frame.message = errorMessage(error);
    }
    changed();
  }

  function escape(event: KeyboardEvent) {
    if (event.key === "Escape" && !document.querySelector(":popover-open"))
      close();
  }
  document.addEventListener("keydown", escape);

  function update(
    next: Target | undefined,
    bands: readonly MemoryBand[],
    tid: number | undefined,
  ) {
    if (target && next && !same(target.summary.identity, next.summary.identity))
      close();
    target = next;
    if (maps !== bands) {
      maps = bands;
      if (selected) {
        const band = rangeAt(maps, selected.start);
        if (!band || !sameMapping(band, selected)) close();
      }
    }
    if (!target || target.exited) close();
    sp = parseAddress(
      target?.live_samples
        .find((s) => s.tid === tid)
        ?.registers.find((r) => r.role === "sp")?.value,
    );
  }
  return {
    inspect,
    update,
    close,
    get frame() {
      return frame;
    },
    get stackPointer() {
      return sp;
    },
    dispose() {
      close();
      document.removeEventListener("keydown", escape);
    },
  };
}
