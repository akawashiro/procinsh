// The stack and its single instruction block share a plane beside the address overview.
import * as THREE from "three";
import {
  CSS3DObject,
  CSS3DRenderer,
} from "three/addons/renderers/CSS3DRenderer.js";
import type { ProcessSceneSample, Target } from "../shared/api-types.js";
import { createMemoryInspector } from "./memory.js";
import { createInstructionBlock } from "./instruction-block.js";
import { createThreadColumn } from "./thread-cards.js";
import { createTower } from "./tower.js";
import { createDepthPicker } from "./depth-picker.js";
import { samplingCoverage } from "./activity.js";
import { layoutMemory, type MemoryBand } from "./address-space.js";
import {
  sampledInstructions,
  sampledPC,
  type InstructionFocus,
} from "./instructions.js";

export function createProcessScene(host: HTMLElement, remote: string | null) {
  const inspector = createMemoryInspector(host, remote, refreshFocus);
  const picker = createDepthPicker((mode) => {
    tower.setMode(mode);
    pinned = undefined;
    showPick(undefined);
    dirty = true;
  });
  const tower = createTower(host, inspector.showBytes, picker.initial);
  const code = createInstructionBlock();
  let selectedTid: number | undefined;
  let pressedFrame: number | undefined;
  let live: InstructionFocus = { rows: [], message: "" };
  let latestTarget: Target | undefined;
  const camera = new THREE.OrthographicCamera(-60, 60, 40, -40, 0.05, 20000);
  let yaw = 0;
  let pitch = 0;
  let centerY = 0;
  const labels = new CSS3DRenderer();
  labels.domElement.className = "labels";
  host.append(labels.domElement);
  const annotations = new THREE.Scene();
  const threadsView = createThreadColumn(focus, inspector.inspect);
  const { threadColumn, cards, stackList } = threadsView;
  stackList.onscroll = code.rows.onscroll = () => {
    dirty = true;
  };
  const codeLink = host.querySelector<SVGPathElement>("#code-link")!;
  const plane = new CSS3DObject(document.createElement("div"));
  plane.element.className = "card-plane";
  plane.element.append(threadColumn, code.element);
  annotations.add(plane);
  let codeWidth = 0,
    codeCenter = 0,
    stackWidth = 0,
    gap = 0;
  let panX = 0;
  const cardResize = new ResizeObserver(() => {
    dirty = true;
  });
  cardResize.observe(threadColumn);
  let bands: MemoryBand[] = [];
  let mapsEpoch: number | null | undefined;
  let pinned: ReturnType<typeof tower.hit>;
  let dirty = true,
    lastObservation = -1,
    lastScene = -1;
  const pick = host.querySelector<HTMLElement>("#pick")!;
  const status = host.querySelector<HTMLElement>("#scene-status")!;
  const coverage = document.getElementById("activity-coverage")!;
  const depthCoverage = document.getElementById("depth-coverage")!;
  const loadKey = document.querySelector<HTMLElement>("#tower-legend .load")!;
  const storeKey = document.querySelector<HTMLElement>("#tower-legend .store")!;
  let activityLost = 0;
  function resetCoverage() {
    activityLost = 0;
    picker.setSampling();
    coverage.textContent = "Waiting for activity samples from the host.";
    depthCoverage.textContent = coverage.textContent;
    loadKey.classList.add("unavailable");
    storeKey.classList.add("unavailable");
  }
  resetCoverage();
  const vec = (x: number, y: number, z: number) => new THREE.Vector3(x, y, z);
  function refreshFocus() {
    const target = latestTarget;
    if (target) {
      const frame = inspector.frame;
      threadsView.select(selectedTid, target, bands, frame?.index);
      code.update(frame ?? live, bands, frame?.index);
    }
    dirty = true;
  }
  function selectThread(tid: number | undefined) {
    // A new observation must not change the address under a finger between
    // pointerdown and click. Mapping checks and exit handling still run.
    if (
      pressedFrame !== undefined &&
      tid === selectedTid &&
      !latestTarget?.exited
    ) {
      inspector.update(latestTarget, bands, tid);
      return;
    }
    if (tid !== selectedTid && inspector.frame) inspector.close();
    selectedTid = tid;
    const sample = latestTarget?.live_samples.find((s) => s.tid === tid);
    live = sampledInstructions(bands, sample);
    if (!live.rows.length && latestTarget?.exited)
      live.message = "No recorded instructions";
    inspector.update(latestTarget, bands, tid);
    refreshFocus();
  }
  function focus(tid = selectedTid) {
    if (tid === undefined || !cards.has(String(tid))) return;
    inspector.close();
    selectThread(tid);
    panX = 0;
    moveInstructionCamera(0);
  }
  function sizeViewport() {
    const width = host.clientWidth,
      height = host.clientHeight;
    if (!width || !height) return;
    // Use the same right column for the code block and memory snapshot.
    const narrow = width < 760;
    const left = Math.round(width * (narrow ? 0.125 : 0.27));
    const right = width - Math.round(width * 0.015);
    codeWidth = 2 * Math.round((width * (narrow ? 0.45 : 0.36)) / 2);
    codeCenter = right - codeWidth / 2;
    gap = Math.round(width * 0.045);
    stackWidth = right - codeWidth - gap - left;
    host.style.setProperty("--code-left", right - codeWidth + "px");
    host.style.setProperty("--code-width", codeWidth + "px");
    threadColumn.style.left = -(stackWidth + gap) + "px";
    threadColumn.style.width = stackWidth + "px";
    camera.left = (-36 * width) / height;
    camera.right = -camera.left;
    camera.top = 36;
    camera.bottom = -36;
    camera.updateProjectionMatrix();
    tower.layout(bands);
    labels.setSize(width, height);
    plane.scale.setScalar(1 / pixelsPerUnit());
    plane.position.x = -codeWidth / (2 * pixelsPerUnit());
    moveInstructionCamera(centerY);
  }
  const resize = new ResizeObserver(sizeViewport);
  resize.observe(host);
  function update(target: Target) {
    // The final observation may have no new thread records. Keep the last
    // displayed sample in that case.
    const previous = latestTarget;
    if (target.exited && previous && !target.observation?.threads.length)
      target = {
        ...target,
        observation: previous.observation,
        live_samples: previous.live_samples,
      };
    latestTarget = target;
    const threads = target.observation?.threads ?? [];
    if (!previous || mapsEpoch !== target.maps_captured_at) {
      mapsEpoch = target.maps_captured_at;
      bands = layoutMemory(target.maps, bands);
      tower.layout(bands);
    }
    const liveTids = new Set(threads.map(({ tid }) => tid));
    threadsView.update(target, liveTids);
    const main = target.summary.identity.pid;
    selectThread(
      selectedTid !== undefined && liveTids.has(selectedTid)
        ? selectedTid
        : liveTids.has(main)
          ? main
          : threads[0]?.tid,
    );
    const faults = target.page_faults;
    const stamp = target.observation?.timestamp;
    if (stamp != null && stamp > lastObservation) {
      lastObservation = stamp;
      tower.paintActivity(faults, Math.max(stamp, lastScene));
    }
    if (target.exited) tower.freeze();
    status.textContent = [
      target.error,
      target.maps_error,
      target.sampling_error,
      !faults
        ? "Page fault sampling unavailable"
        : faults.unavailable_threads
          ? `Page fault sampling unavailable for ${faults.unavailable_threads} threads`
          : "",
      faults?.lost ? `Page fault samples lost · ${faults.lost}` : "",
    ]
      .filter(Boolean)
      .join(" / ");
  }

  function updateActivity(sample: ProcessSceneSample) {
    if (latestTarget?.exited || sample.captured_at <= lastScene) return;
    lastScene = sample.captured_at;
    const timestamp = Math.max(lastObservation, lastScene);
    const batch = sample.memory_activity;
    tower.paintActivity(sample.page_faults, timestamp, batch);
    if (batch) activityLost += batch.lost;
    picker.setSampling(!!(batch?.load_threads || batch?.store_threads));
    loadKey.classList.toggle("unavailable", !batch?.load_threads);
    storeKey.classList.toggle("unavailable", !batch?.store_threads);
    const message = batch
      ? samplingCoverage(batch) +
        (activityLost ? ` Lost samples · ${activityLost}` : "")
      : "This host provides page faults only.";
    if (coverage.textContent !== message) {
      coverage.textContent = message;
      depthCoverage.textContent = message;
    }
  }
  const canvas = tower.canvas;
  function pixelsPerUnit() {
    return host.clientHeight / (camera.top - camera.bottom);
  }
  function positionInstructionCamera() {
    const x = (host.clientWidth / 2 - codeCenter) / pixelsPerUnit();
    camera.rotation.set(-pitch, yaw, 0, "YXZ");
    camera.position
      .set(x / camera.zoom + panX, 0, 150)
      .applyQuaternion(camera.quaternion);
    camera.position.add(vec(0, centerY, 0));
    camera.updateMatrixWorld();
  }
  function moveInstructionCamera(y: number) {
    centerY = y;
    positionInstructionCamera();
    dirty = true;
  }
  sizeViewport();
  // Mount the plane before the first snapshot so that the stack can be measured.
  labels.render(annotations, camera);

  function project(x: number, y: number) {
    const p = vec(
      plane.position.x + x * plane.scale.x,
      -y * plane.scale.y,
      0,
    ).project(camera);
    return {
      x: ((1 + p.x) * host.clientWidth) / 2,
      y: ((1 - p.y) * host.clientHeight) / 2,
    };
  }
  function paintInstructionView() {
    const { frame, showingBytes } = inspector;
    const panel = cards.get(String(selectedTid));
    if (panel) {
      // Allow for wrapped headings before measuring the expanded stack.
      const others = threadColumn.offsetHeight - panel.offsetHeight;
      threadColumn.style.setProperty("--other-threads", others + "px");
      threadColumn.style.setProperty(
        "--selected-bottom",
        panel.offsetTop + panel.offsetHeight + "px",
      );
    }
    const top = threadColumn.offsetTop;
    const threads = [];
    for (const sample of latestTarget?.live_samples ?? []) {
      if (sample.tid === selectedTid) continue;
      const card = cards.get(String(sample.tid));
      if (!card) continue;
      const point = project(
        -stackWidth - gap,
        top + card.offsetTop + card.offsetHeight / 2,
      );
      if (
        point.y <= 0 ||
        point.y >= host.clientHeight ||
        point.x >= host.clientWidth
      )
        continue;
      const pc = sampledPC(sample);
      if (pc !== null) threads.push({ ...point, pc });
    }
    const row = stackList.querySelector<HTMLElement>("[aria-current]");
    const rowY =
      row && row.offsetTop + row.offsetHeight / 2 - stackList.scrollTop;
    const visible = rowY != null && rowY >= 0 && rowY <= stackList.clientHeight;
    const anchor =
      panel && (visible || !frame)
        ? top +
          panel.offsetTop +
          (visible ? panel.clientTop + stackList.offsetTop + rowY : 20)
        : undefined;
    const codeY = code.position(frame ? (anchor ?? 0) : 0, host.clientHeight);
    const attached = anchor !== undefined && !showingBytes;
    const destination = attached
      ? project(-stackWidth - gap, anchor)
      : undefined;
    tower.annotate(yaw, pitch, {
      selectedTid,
      threadCount: latestTarget?.observation?.threads.length ?? 0,
      pc: live.address,
      sp: inspector.stackPointer,
      selection: inspector.address,
      destination,
      frameIndex: frame?.index,
      threads,
    });
    codeLink.removeAttribute("d");
    if (attached && codeY !== undefined && (frame ?? live).rows.length) {
      const start = project(-gap, anchor);
      const end = project(0, codeY);
      const mid = (start.x + end.x) / 2;
      codeLink.setAttribute(
        "d",
        `M ${start.x} ${start.y} C ${mid} ${start.y} ${mid} ${end.y} ${end.x} ${end.y}`,
      );
    }
  }

  function zoomAt(x: number, y: number, zoom: number, dx = 0, dy = 0) {
    const rect = host.getBoundingClientRect();
    const old = camera.zoom;
    camera.zoom = THREE.MathUtils.clamp(zoom, 0.1, 6);
    camera.updateProjectionMatrix();
    const delta = 1 / old - 1 / camera.zoom;
    const right = (x - rect.left - codeCenter) * delta - dx / old;
    const up = (rect.top + rect.height / 2 - y) * delta + dy / old;
    // A vertical world displacement projects onto camera up by cos(pitch).
    panX += right / pixelsPerUnit();
    moveInstructionCamera(centerY + up / (pixelsPerUnit() * Math.cos(pitch)));
  }
  function wheelInstructions(event: WheelEvent) {
    if (
      event.target instanceof Element &&
      event.target.closest("#lens,.stack-list,.instruction-rows.scrollable")
    )
      return;
    event.preventDefault();
    const unit =
      event.deltaMode === 1
        ? 16
        : event.deltaMode === 2
          ? host.clientHeight
          : 1;
    const delta = event.deltaY * unit;
    if (event.shiftKey) {
      moveInstructionCamera(
        centerY -
          (delta || event.deltaX * unit) / (pixelsPerUnit() * camera.zoom),
      );
      return;
    }
    zoomAt(
      event.clientX,
      event.clientY,
      camera.zoom * Math.exp(-delta * 0.0015),
    );
  }
  function resetView() {
    camera.zoom = 1;
    camera.updateProjectionMatrix();
    panX = 0;
    yaw = 0;
    pitch = 0;
    inspector.close();
    moveInstructionCamera(0);
  }
  function keyInstructions(event: KeyboardEvent) {
    if (event.target !== host) return;
    if (event.key === "0") return resetView();
    if (["+", "=", "-"].includes(event.key)) {
      event.preventDefault();
      const rect = host.getBoundingClientRect();
      zoomAt(
        rect.left + codeCenter,
        rect.top + rect.height / 2,
        camera.zoom * (event.key === "-" ? 0.8 : 1.25),
      );
      return;
    }
    const step = { ArrowUp: -1, ArrowDown: 1, PageUp: -24, PageDown: 24 }[
      event.key
    ];
    if (step === undefined) return;
    event.preventDefault();
    moveInstructionCamera(centerY - (step * 22) / pixelsPerUnit());
  }

  host.tabIndex = 0;
  host.addEventListener("wheel", wheelInstructions, {
    capture: true,
    passive: false,
  });
  host.addEventListener("keydown", keyInstructions);

  function showPick(item: ReturnType<typeof tower.hit>) {
    pick.hidden = !item;
    pick.textContent = item?.title ?? "";
  }
  let drag:
    | {
        id: number;
        center: number;
        pan: number;
        panning: boolean;
        x: number;
        y: number;
        yaw: number;
        pitch: number;
        rotated: boolean;
      }
    | undefined;
  const touches = new Map<number, THREE.Vector2>();
  function pinch() {
    const [a, b] = touches.values();
    return {
      mid: a.clone().lerp(b, 0.5),
      distance: Math.max(1, a.distanceTo(b)),
    };
  }
  const down = (event: PointerEvent) => {
    if (
      event.isPrimary &&
      event.button === 0 &&
      event.target instanceof Element &&
      event.target.closest(".stack-list button:enabled")
    ) {
      pressedFrame = event.pointerId;
      return;
    }
    if (
      !(event.target instanceof Element) ||
      event.target.closest(
        "#lens,.map-label,.stack-list,.instruction-rows.scrollable",
      )
    )
      return;
    if (event.pointerType === "touch") {
      touches.set(
        event.pointerId,
        new THREE.Vector2(event.clientX, event.clientY),
      );
      if (touches.size >= 2) {
        cancelDrag();
        host.setPointerCapture(event.pointerId);
        return;
      }
    }
    if (
      !event.isPrimary ||
      (event.button === 0 && event.target.closest(".thread-panel"))
    )
      return;
    drag = {
      id: event.pointerId,
      center: centerY,
      pan: panX,
      panning: event.button !== 0 || event.shiftKey,
      x: event.clientX,
      y: event.clientY,
      yaw,
      pitch,
      rotated: false,
    };
    host.setPointerCapture(event.pointerId);
  };
  const cancelDrag = () => {
    drag = undefined;
    host.classList.remove("rotating");
  };
  const up = (event: PointerEvent) => {
    if (drag?.id !== event.pointerId) return;
    const click = !drag.rotated && !drag.panning;
    cancelDrag();
    if (!click) return;
    // Pointer capture retargets pointerup to the host. Only a visible
    // part of the canvas can initiate a mapping read.
    const element = document.elementFromPoint(event.clientX, event.clientY);
    pinned = element === canvas ? tower.hit(event) : undefined;
    if (pinned?.address !== undefined) {
      inspector.showBytes(pinned.address);
      pinned = undefined;
    } else if (!pinned && inspector.showingBytes) inspector.close();
    showPick(pinned);
    if (pinned?.tid !== undefined) focus(pinned.tid);
  };
  const move = (event: PointerEvent) => {
    const point = touches.get(event.pointerId);
    if (point && touches.size === 2) {
      const before = pinch();
      point.set(event.clientX, event.clientY);
      const after = pinch();
      zoomAt(
        after.mid.x,
        after.mid.y,
        (camera.zoom * after.distance) / before.distance,
        after.mid.x - before.mid.x,
        after.mid.y - before.mid.y,
      );
      return;
    }
    point?.set(event.clientX, event.clientY);
    if (drag?.id !== event.pointerId) {
      showPick(event.target === canvas ? (tower.hit(event) ?? pinned) : pinned);
      return;
    }
    const dx = event.clientX - drag.x,
      dy = event.clientY - drag.y;
    if (!drag.rotated && Math.hypot(dx, dy) < 5) return;
    drag.rotated = true;
    host.classList.add("rotating");
    showPick(undefined);
    const scale = pixelsPerUnit() * camera.zoom;
    if (drag.panning) {
      panX = drag.pan - dx / scale;
      moveInstructionCamera(drag.center + dy / (scale * Math.cos(pitch)));
      return;
    }
    yaw = THREE.MathUtils.clamp(drag.yaw - dx * 0.0075, -0.95, 0.95);
    if (event.pointerType === "touch") {
      moveInstructionCamera(drag.center + dy / scale);
    } else {
      pitch = THREE.MathUtils.clamp(drag.pitch + dy * 0.004, -0.32, 0.32);
      positionInstructionCamera();
      dirty = true;
    }
  };
  function release(event: PointerEvent) {
    if (event.pointerId === pressedFrame) pressedFrame = undefined;
    touches.delete(event.pointerId);
    if (drag?.id === event.pointerId) cancelDrag();
  }
  function contextMenu(event: MouseEvent) {
    event.preventDefault();
  }
  host.addEventListener("contextmenu", contextMenu);
  const clearPress = () => {
    pressedFrame = undefined;
  };
  window.addEventListener("blur", clearPress);
  window.addEventListener("pointercancel", release);
  host.addEventListener("lostpointercapture", release);
  const leave = () => showPick(pinned);
  host.addEventListener("pointerleave", leave);
  host.addEventListener("pointerdown", down);
  host.addEventListener("pointerup", up);
  window.addEventListener("pointerup", release);
  host.addEventListener("pointermove", move);
  let frame = 0;
  function draw() {
    frame = requestAnimationFrame(draw);
    if (!dirty && !tower.animating) return;
    if (dirty) {
      paintInstructionView();
      labels.render(annotations, camera);
    }
    tower.render();
    dirty = false;
  }
  frame = requestAnimationFrame(draw);
  function reset() {
    latestTarget = undefined;
    live = { rows: [], message: "" };
    code.update(live, []);
    touches.clear();
    clearPress();
    cancelDrag();
    threadsView.reset();
    tower.reset();
    resetCoverage();
    lastObservation = lastScene = -1;
    mapsEpoch = undefined;
    pinned = undefined;
    showPick(undefined);
    bands = [];
    selectedTid = undefined;
    inspector.update(undefined, bands, undefined);
    dirty = true;
  }
  return {
    update,
    updateActivity,
    reset,
    dispose() {
      reset();
      threadColumn.remove();
      code.element.remove();
      host.removeEventListener("wheel", wheelInstructions, true);
      host.removeEventListener("keydown", keyInstructions);
      cancelAnimationFrame(frame);
      resize.disconnect();
      inspector.dispose();
      stackList.onscroll = null;
      tower.dispose();
      picker.dispose();
      labels.domElement.remove();
      host.removeEventListener("contextmenu", contextMenu);
      window.removeEventListener("blur", clearPress);
      window.removeEventListener("pointercancel", release);
      window.removeEventListener("pointerup", release);
      host.removeEventListener("lostpointercapture", release);
      cardResize.disconnect();
      host.removeEventListener("pointerdown", down);
      host.removeEventListener("pointerup", up);
      host.removeEventListener("pointermove", move);
      host.removeEventListener("pointerleave", leave);
    },
  };
}
