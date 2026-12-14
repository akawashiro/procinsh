import type { Target } from "../shared/api-types.js";
import { parseAddress } from "../shared/memory-layout.js";
import { rangeAt, type MemoryBand } from "./address-space.js";

// Keep the sampled register faces on their threads. Only the selected
// thread needs a stack with interactive frame addresses.
export function createThreadColumn(
  focus: (tid: number) => void,
  inspect: (address: bigint) => void,
) {
  const chooser = document.querySelector<HTMLSelectElement>("#thread-select")!;
  const threadColumn = document.createElement("aside");
  threadColumn.className = "instruction-threads";
  threadColumn.setAttribute("aria-label", "Threads");
  const cards = new Map<string, HTMLElement>();
  const stack = document.createElement("section");
  stack.className = "thread-stack";
  stack.setAttribute("aria-label", "Call stack");
  const list = document.createElement("pre");
  stack.append(list, document.createElement("small"));
  function placeCard(key: string, create: () => HTMLElement) {
    let panel = cards.get(key);
    if (!panel) {
      panel = create();
      cards.set(key, panel);
      threadColumn.append(panel);
    }
    return panel;
  }
  function threadTitle(t: { name: string; tid: number }) {
    return t.name + " · " + t.tid;
  }
  chooser.onchange = () => focus(Number(chooser.value));
  function update(
    target: Target,
    errors: ReadonlyMap<number, string>,
    liveTids: ReadonlySet<number>,
  ) {
    const threads = target.observation?.threads ?? [];
    const samples = new Map(target.live_samples.map((s) => [s.tid, s]));
    for (const t of threads) {
      const s = samples.get(t.tid);
      const key = String(t.tid);
      const card = placeCard(key, () => {
        const panel = document.createElement("div");
        panel.className = "thread-panel";
        const button = document.createElement("button");
        button.className = "thread-card";
        button.dataset.tid = key;
        button.onclick = () => focus(t.tid);
        button.append(
          document.createElement("strong"),
          document.createElement("small"),
          document.createElement("small"),
          document.createElement("pre"),
        );
        panel.append(button);
        return panel;
      });
      const button = card.firstElementChild!;
      button.setAttribute(
        "aria-description",
        `Observed ${new Date(target.observation!.timestamp).toISOString()}`,
      );
      const texts = [
        threadTitle(t),
        `State ${t.state} · ${t.cpu_percent == null ? "—" : t.cpu_percent.toFixed(1) + "%"} CPU`,
        [
          s?.sample_age_ms != null
            ? `${(s.sample_age_ms / 1000).toFixed(1)}s`
            : "Waiting for sample",
          s?.error,
          errors.get(t.tid),
        ]
          .filter(Boolean)
          .join(" · "),
      ];
      texts.forEach((v, i) => {
        if (button.children[i].textContent !== v)
          button.children[i].textContent = v;
      });
      const regs = button.querySelector("pre")!;
      const registers = s?.registers ?? [];
      if (registers.length !== regs.children.length)
        regs.replaceChildren(
          ...registers.map(() => document.createElement("span")),
        );
      registers.forEach(({ name, value, role }, index) => {
        const cell = regs.children[index];
        const text = name.padEnd(7) + value;
        if (cell.textContent !== text) {
          const key = document.createElement("b");
          key.textContent = name.padEnd(7);
          cell.replaceChildren(key, value);
        }
        cell.classList.toggle(
          "pointer-register",
          role === "pc" || role === "sp",
        );
      });
    }
    for (const [key, card] of cards)
      if (!liveTids.has(Number(key))) {
        card.remove();
        cards.delete(key);
      }
    if (
      chooser.options.length !== threads.length ||
      threads.some(
        (t, i) =>
          chooser.options[i].value !== String(t.tid) ||
          chooser.options[i].text !== threadTitle(t),
      )
    ) {
      chooser.replaceChildren(
        ...threads.map((t) => new Option(threadTitle(t), String(t.tid))),
      );
    }
    chooser.disabled = !threads.length;
  }
  function select(
    tid: number | undefined,
    target: Target | undefined,
    baseBands: readonly MemoryBand[],
  ) {
    chooser.value = String(tid);
    for (const [key, card] of cards) {
      const selected = key === String(tid);
      card.classList.toggle("selected", selected);
      card.firstElementChild!.setAttribute("aria-expanded", String(selected));
    }
    const panel = cards.get(String(tid));
    if (!panel || !target) {
      stack.remove();
      return;
    }
    if (stack.parentElement !== panel) panel.append(stack);
    const s = target.live_samples.find((s) => s.tid === tid);
    const frames = s?.call_stack ?? [];
    const [frameText, unwind] = stack.children;
    // Only the address is interactive so symbols remain selectable.
    while (frameText.children.length > frames.length)
      frameText.lastElementChild!.remove();
    frames.forEach(({ address, symbol }, index) => {
      let line = frameText.children[index];
      if (!line) {
        line = document.createElement("span");
        line.append(
          "#" + index + " ",
          document.createElement("button"),
          document.createElement("span"),
        );
        frameText.append(line);
      }
      let link = line.querySelector("button")!;
      if (link.textContent !== address) {
        const next = document.createElement("button");
        link.replaceWith(next);
        link = next;
        link.textContent = address;
        link.setAttribute(
          "aria-label",
          "Inspect frame " + index + " at " + address,
        );
      }
      const value = parseAddress(address);
      link.disabled =
        target.exited ||
        value === null ||
        !rangeAt(baseBands, value)?.map.readable;
      link.onclick = () => {
        if (value !== null) void inspect(value);
      };
      const name = symbol ? " " + symbol : "";
      if (line.lastChild!.textContent !== name)
        line.lastChild!.textContent = name;
    });
    const stop = s?.unwind_stop;
    const stopText = stop && stop !== "end of stack" ? stop : "";
    stack.hidden = !frames.length;
    if (unwind.textContent !== stopText) unwind.textContent = stopText;
  }
  function reset() {
    stack.remove();
    list.replaceChildren();
    threadColumn.replaceChildren();
    chooser.replaceChildren();
    cards.clear();
  }
  return {
    threadColumn,
    cards,
    select,
    update,
    reset,
    dispose() {
      chooser.onchange = null;
    },
  };
}
