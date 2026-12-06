// Compose the process stream and its address-space scene.
import { processUrl } from "../shared/navigation.js";
import { watchMasked } from "../shared/privacy.js";
import { hostUrl, mountHostControls, withHost } from "../shared/hosts.js";
import { errorMessage } from "../shared/api.js";
import { ProcessDataStore } from "./data.js";
import { createProcessActivity } from "./activity.js";
import { createProcessScene } from "./scene.js";
const el = (id: string) => document.getElementById(id)!;
const activity = createProcessActivity(el("activity"));
let scene: ReturnType<typeof createProcessScene> | undefined;
const data = new ProcessDataStore({
  identity(id) {
    history.replaceState(null, "", processUrl(id, data.host));
    syncSpaceLink();
  },
  reset() {
    activity.reset();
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
    activity.update(target);
    try {
      scene ??= createProcessScene(el("scene"));
      scene.update(target);
    } catch (error) {
      el("scene-status").textContent = errorMessage(error);
    }
  },
  scene(sample) {
    scene?.updateActivity(sample);
  },
  loading(show) {
    el("loading").hidden = !show;
  },
  error(error) {
    if (error) activity.disconnect();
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
      scene = createProcessScene(el("scene"));
      scene.update(data.target);
    } else data.resume(location.pathname, location.search);
  }
});
void data.start(location.pathname, location.search);
syncSpaceLink();
watchMasked();
