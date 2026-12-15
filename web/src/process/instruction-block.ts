import { rangeAt, type MemoryBand } from "./address-space.js";
import { hex, mapName } from "./memory.js";
import type { InstructionFocus } from "./instructions.js";

// Both a sampled PC and a caller's return address use the same code column.
export function createInstructionBlock() {
  const element = document.createElement("section");
  element.className = "instruction-block";
  element.setAttribute("aria-label", "Disassembly");
  const heading = document.createElement("strong");
  heading.className = "code-heading";
  const rows = document.createElement("div");
  rows.className = "instruction-rows";
  const message = document.createElement("div");
  message.id = "no-code";
  message.setAttribute("role", "status");
  element.append(heading, rows, message);
  let current = 0;
  let centeredAt: number | undefined;
  let previousAddress: bigint | undefined;
  function update(
    focus: InstructionFocus,
    bands: readonly MemoryBand[],
    frameIndex?: number,
  ) {
    const { address, message: error } = focus;
    if (address !== previousAddress) centeredAt = undefined;
    previousAddress = address;
    const band = address === undefined ? undefined : rangeAt(bands, address);
    const label =
      band && address !== undefined
        ? mapName(band) + "  +" + hex(address - band.start)
        : "Disassembly";
    heading.textContent = "#" + (frameIndex ?? 0) + " · " + label;
    heading.title = heading.textContent;
    message.hidden = !error;
    if (message.textContent !== error) message.textContent = error;
    current = 0;
    while (rows.childElementCount > focus.rows.length)
      rows.lastElementChild!.remove();
    focus.rows.forEach(({ start, text }, i) => {
      let row = rows.children[i] as HTMLElement | undefined;
      if (!row) {
        row = document.createElement("div");
        rows.append(row);
      }
      const selected = start === address;
      if (selected) current = i;
      row.className = selected
        ? "instruction-row instruction-current"
        : "instruction-row";
      row.dataset.address = hex(start);
      row.title = hex(start) + "  " + text;
      if (row.textContent !== text || !row.childElementCount) {
        const op = document.createElement("b");
        op.textContent = text.split(/\s/)[0];
        const content = document.createElement("span");
        content.append(op, text.slice(op.textContent.length));
        row.replaceChildren(content);
      }
    });
  }
  function position(y: number, height: number) {
    // Wrapped operands change the row height on narrow displays. Position
    // the connector at the measured center and keep the heading in view.
    const row = (rows.children[current] as HTMLElement | undefined) ?? message;
    const middle = row.offsetTop + row.offsetHeight / 2;
    const overflow = rows.scrollHeight > rows.clientHeight;
    rows.classList.toggle("scrollable", overflow);
    // Center on selection or reflow, preserving user scrolling between samples.
    const center = overflow ? middle - rows.clientHeight / 2 : undefined;
    if (center !== centeredAt) {
      rows.scrollTop = center ?? 0;
      centeredAt = center;
    }
    const top = Math.max(
      heading.offsetHeight + 6 - height / 2,
      Math.min(y - middle, height / 2 - element.offsetHeight - 24),
    );
    element.style.top = top + "px";
    const visibleMiddle = middle - rows.scrollTop;
    if (overflow && (visibleMiddle < 0 || visibleMiddle > rows.clientHeight))
      return undefined;
    return top + visibleMiddle;
  }
  return { element, rows, update, position };
}
