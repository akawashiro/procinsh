// Compose the process stream and its address-space scene.
import { bytes } from "../shared/display.js";
import { processUrl } from "../shared/navigation.js";
import { watchMasked } from "../shared/privacy.js";
import { hostUrl, mountHostControls, withHost } from "../shared/hosts.js";
import { errorMessage } from "../shared/api.js";
import { ProcessDataStore } from "./data.js";
import { createProcessScene } from "./scene.js";

import type { ProcessSceneSample } from "../shared/api-types.js";
const el = (id: string) => document.getElementById(id)!;
let scene: ReturnType<typeof createProcessScene> | undefined;
let recentActivity: ProcessSceneSample | undefined;
function renderView() {
  const target = data.target;
  if (!target) return;
  try {
    const first = !scene;
    scene ??= createProcessScene(el("scene"), data.host);
    scene.update(target);
    if (first && recentActivity) scene.updateActivity(recentActivity);
  } catch (error) {
    el("scene-status").textContent = errorMessage(error);
  }
}

const data = new ProcessDataStore({
  identity(id) {
    history.replaceState(null, "", processUrl(id, data.host));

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
    const cpu = target.observation?.cpu_percent ?? summary.cpu_percent;
    el("cpu").textContent = cpu == null ? "—" : cpu.toFixed(1) + "%";
    el("resident").textContent = bytes(
      target.observation?.rss_bytes ?? summary.rss_bytes,
    );
    el("virtual").textContent = bytes(target.observation?.vms_bytes);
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
void data.start(location.pathname, location.search);
syncSpaceLink();
watchMasked();
