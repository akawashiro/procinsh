// Compose the process stream and its address-space scene.
import { processUrl } from "../shared/navigation.js";
import { watchMasked } from "../shared/privacy.js";
import { hostUrl, mountHostControls, withHost } from "../shared/hosts.js";
import { errorMessage } from "../shared/api.js";
import { ProcessDataStore } from "./data.js";
import { createProcessScene } from "./scene.js";
import { createMemoryFloor } from "./floor.js";
import type { ProcessSceneSample } from "../shared/api-types.js";
const el = (id: string) => document.getElementById(id)!;
let scene: ReturnType<typeof createProcessScene> | undefined;
let recentActivity: ProcessSceneSample | undefined;
let floorSelected =
  new URLSearchParams(location.search).get("view") === "floor";

function setView(nextFloor: boolean) {
  if (floorSelected !== nextFloor) {
    scene?.dispose();
    scene = undefined;
    floorSelected = nextFloor;
  }
  el("view-floor").setAttribute("aria-pressed", String(floorSelected));
  el("view-tower").setAttribute("aria-pressed", String(!floorSelected));
  el("scene").hidden = el("tower-legend").hidden = floorSelected;
  el("floor").hidden = !floorSelected;
  const url = new URL(location.href);
  if (floorSelected) url.searchParams.set("view", "floor");
  else if (url.searchParams.get("view") === "floor")
    url.searchParams.delete("view");
  if (url.href !== location.href) history.replaceState(null, "", url);
}

function renderView() {
  const target = data.target;
  if (!target) return;
  try {
    const read = data.readMemory.bind(data);
    const first = !scene;
    scene ??= floorSelected
      ? createMemoryFloor(el("floor"), read)
      : createProcessScene(el("scene"), read);
    scene.update(target);
    if (first && recentActivity) scene.updateActivity(recentActivity);
  } catch (error) {
    el(floorSelected ? "floor-status" : "scene-status").textContent =
      errorMessage(error);
  }
}

const data = new ProcessDataStore({
  identity(id) {
    history.replaceState(null, "", processUrl(id, data.host));
    setView(floorSelected);
    syncSpaceLink();
  },
  reset() {
    recentActivity = undefined;
    scene?.reset();
  },
  snapshot() {
    const target = data.target!;
    const summary = target.summary;
    el("inspector").hidden = false;
    const threadCount =
      target.observation?.threads.length ?? summary.thread_count;
    el("identity").textContent =
      `PID ${summary.identity.pid} / ${threadCount} ${threadCount === 1 ? "thread" : "threads"}`;
    el("target-name").textContent = summary.name;
    el("command").textContent =
      summary.command_line?.join(" ") || summary.executable || "";
    el("target-status").hidden = !target.exited;
    el("target-status").textContent = target.exited ? "Process exited" : "";
    renderView();
  },
  scene(sample) {
    if (!recentActivity || sample.captured_at >= recentActivity.captured_at)
      recentActivity = sample;
    scene?.updateActivity(sample);
  },
  loading(show) {
    el("loading").hidden = !show;
  },
  error(error) {
    el("error").hidden = !error;
    el("error").textContent = error ? errorMessage(error) : "";
  },
});
function syncSpaceLink() {
  (el("space-link") as HTMLAnchorElement).href = withHost("/space", data.host);
}
mountHostControls(
  el("host-picker"),
  () => data.host,
  (host) =>
    location.assign(hostUrl(host, new URL("/space", location.href).href)),
);
addEventListener("pagehide", () => {
  data.stop();
  scene?.dispose();
  scene = undefined;
});
addEventListener("pageshow", (event) => {
  if (event.persisted) {
    if (data.target?.exited) {
      renderView();
    } else data.resume(location.pathname, location.search);
  }
});
el("view-tower").onclick = () => {
  setView(false);
  renderView();
};
el("view-floor").onclick = () => {
  setView(true);
  renderView();
};
setView(floorSelected);
void data.start(location.pathname, location.search);
syncSpaceLink();
watchMasked();
