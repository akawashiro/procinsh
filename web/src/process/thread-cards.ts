import type { Target } from "../shared/api-types.js";
import type { MemoryBand } from "./address-space.js";
import { createCallStack } from "./call-stack.js";

export function createThreadColumn(
  focus: (tid: number) => void,
  inspect: (address: bigint, index: number) => void,
) {
  const chooser = document.querySelector<HTMLSelectElement>("#thread-select")!;
  const threadColumn = document.createElement("aside");
  threadColumn.className = "instruction-threads";
  threadColumn.setAttribute("aria-label", "Threads");
  const cards = new Map<string, HTMLElement>();
  const stack = createCallStack(inspect, () => focus(Number(chooser.value)));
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
  function update(target: Target, liveTids: ReadonlySet<number>) {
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
          s?.disassembly?.error,
        ]
          .filter(Boolean)
          .join(" · "),
      ];
      texts.forEach((v, i) => {
        if (button.children[i].textContent !== v)
          button.children[i].textContent = v;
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
    frameIndex?: number,
  ) {
    chooser.value = String(tid);
    for (const [key, card] of cards) {
      const selected = key === String(tid);
      card.classList.toggle("selected", selected);
      card.firstElementChild!.setAttribute("aria-expanded", String(selected));
    }
    const panel = cards.get(String(tid));
    if (!panel || !target) {
      stack.element.remove();
      return;
    }
    if (stack.element.parentElement !== panel) {
      // A different thread can have identical frames. Its rows must not
      // inherit the previous thread's highlighted snapshot source.
      stack.list.replaceChildren();
      panel.append(stack.element);
      stack.list.scrollTop = 0;
    }
    // A caller refers to the stack that was on screen when it was picked.
    // Keep that list and the full-stack dialog on the same sample.
    if (frameIndex === undefined)
      stack.update(
        target.live_samples.find((s) => s.tid === tid),
        baseBands,
        target.exited,
      );
    stack.select(frameIndex);
  }
  function reset() {
    stack.reset();
    threadColumn.replaceChildren();
    chooser.replaceChildren();
    cards.clear();
  }
  return {
    threadColumn,
    stackList: stack.list,
    cards,
    select,
    update,
    reset,
    dispose() {
      chooser.onchange = null;
    },
  };
}
