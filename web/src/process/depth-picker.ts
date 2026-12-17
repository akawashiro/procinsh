import { depthMode, depthModes, type DepthMode } from "./depth.js";

/** Keep the mode on the process URL. Switching the display never restarts SSE. */
export function createDepthPicker(change: (mode: DepthMode) => void) {
  const key = document.querySelector<HTMLButtonElement>("#depth-key")!;
  const popover = document.getElementById("depth-guide")!;
  const choices = document.getElementById("depth-options")!;
  const initial = depthMode(location.search);
  const buttons = new Map<DepthMode, HTMLButtonElement>();
  let selected = initial;
  let hasSamples: boolean | undefined;
  function updateTitle() {
    const suffix = selected === "rate" && hasSamples === false ? " (N/A)" : "";
    key.textContent = "Depth · " + depthModes[selected][0] + suffix;
  }
  function select(mode: DepthMode) {
    selected = mode;
    updateTitle();
    for (const [name, button] of buttons)
      button.setAttribute("aria-pressed", String(name === mode));
  }
  for (const mode of Object.keys(depthModes) as DepthMode[]) {
    const [label, help] = depthModes[mode];
    const button = document.createElement("button");
    button.type = "button";
    button.value = mode;
    const title = document.createElement("strong");
    title.textContent = label;
    const hint = document.createElement("span");
    hint.textContent = help;
    button.append(title, hint);
    button.onclick = () => {
      select(mode);
      change(mode);
      const url = new URL(location.href);
      if (mode === "rss") url.searchParams.delete("depth");
      else url.searchParams.set("depth", mode);
      history.replaceState(history.state, "", url);
      popover.hidePopover();
      key.focus({ preventScroll: true });
    };
    buttons.set(mode, button);
  }
  choices.replaceChildren(...buttons.values());
  select(initial);
  return {
    initial,
    setSampling(available?: boolean) {
      if (hasSamples === available) return;
      hasSamples = available;
      updateTitle();
    },
    dispose() {
      choices.replaceChildren();
    },
  };
}
