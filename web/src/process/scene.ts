// The stack and its single instruction block share a plane beside the address overview.
import * as THREE from "three";
import type { ProcessSceneSample, Target } from "../shared/api-types.js";
import { createFrameInspector } from "./frame-inspector.js";
import { createInstructionBlock } from "./instruction-block.js";
import { createThreadColumn } from "./thread-cards.js";
import { createTower } from "./tower.js";
import { samplingCoverage } from "./activity.js";
import { layoutMemory, type MemoryBand } from "./address-space.js";
import {
  sampledInstructions,
  sampledPC,
  sampledSP,
  type InstructionFocus,
} from "./instructions.js";

export function createProcessScene(host: HTMLElement, remote: string | null) {
  const inspector = createFrameInspector(remote, refreshFocus);
  const tower = createTower(host, openLayer);
  const code = createInstructionBlock();
  let selectedTid: number | undefined;
  let pressedFrame: number | undefined;
  let live: InstructionFocus = { rows: [], message: "" };
  let sp: bigint | null = null;
  let latestTarget: Target | undefined;
  let yaw = 0;
  let pitch = 0;
  const labels = document.createElement("div");
  labels.className = "labels";
  host.append(labels);
  const threadsView = createThreadColumn(focus, (address, index) => {
    openLayer(address);
    void inspector.inspect(address, index);
  });
  const { threadColumn, cards, stackList } = threadsView;
  threadColumn.onscroll =
    stackList.onscroll =
    code.rows.onscroll =
      () => {
        dirty = true;
      };
  const codeLink = host.querySelector<SVGPathElement>("#code-link")!;
  const plane = document.createElement("div");
  plane.className = "card-plane";
  plane.append(threadColumn, code.element);
  labels.append(plane);
  let codeLeft = 0,
    stackWidth = 0,
    gap = 0;
  let panelOffset = 0,
    maxOffset = 0;
  let slide:
    | { id: number; x: number; y: number; start: number; moving: boolean }
    | undefined;
  function positionPanels(offset: number) {
    panelOffset = THREE.MathUtils.clamp(offset, 0, maxOffset);
    plane.style.left = codeLeft + panelOffset + "px";
    dirty = true;
  }
  let revealThread = true;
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
  const loadKey = document.querySelector<HTMLElement>("#tower-legend .load")!;
  const storeKey = document.querySelector<HTMLElement>("#tower-legend .store")!;
  let activityLost = 0;
  function resetCoverage() {
    activityLost = 0;
    coverage.textContent = "Waiting for activity samples from the host.";
    loadKey.classList.add("unavailable");
    storeKey.classList.add("unavailable");
  }
  resetCoverage();

  function openLayer(address: bigint) {
    tower.selectLayer(address);
    pinned = undefined;
    showPick(undefined);
    dirty = true;
  }
  function refreshFocus() {
    const target = latestTarget;
    if (target) {
      const frame = inspector.frame;
      threadsView.select(selectedTid, target, bands, frame?.index);
      code.update(frame ?? live, bands, frame?.index);
    }
    dirty = true;
  }
  function escape(event: KeyboardEvent) {
    if (event.key === "Escape" && !document.querySelector(":popover-open"))
      inspector.close();
  }
  document.addEventListener("keydown", escape);

  function selectThread(tid: number | undefined) {
    const sample = latestTarget?.live_samples.find((s) => s.tid === tid);
    sp = sampledSP(sample);
    // A new observation must not change the address under a finger between
    // pointerdown and click. Mapping checks and exit handling still run.
    if (
      pressedFrame !== undefined &&
      tid === selectedTid &&
      !latestTarget?.exited
    ) {
      inspector.update(latestTarget, bands);
      return;
    }
    if (tid !== selectedTid && inspector.frame) inspector.close();
    if (selectedTid !== tid) revealThread = true;
    selectedTid = tid;
    live = sampledInstructions(bands, sample);
    if (!live.rows.length && latestTarget?.exited)
      live.message = "No recorded instructions";
    inspector.update(latestTarget, bands);
    refreshFocus();
  }
  function focus(tid = selectedTid) {
    if (tid === undefined || !cards.has(String(tid))) return;
    inspector.close();
    selectThread(tid);
    revealThread = true;
  }
  function zoomMap(y: number, zoom: number, dy = 0) {
    tower.zoomAt(y - host.getBoundingClientRect().top, zoom, dy);
    labels.style.clipPath =
      host.clientWidth < 760 ? "none" : `inset(0 0 0 ${26 * tower.zoom}%)`;
    dirty = true;
  }
  function sizeViewport() {
    const width = host.clientWidth,
      height = host.clientHeight;
    if (!width || !height) return;
    const narrow = width < 760;
    const left = Math.round(width * (narrow ? 0.125 : 0.27));
    const right = width - Math.round(width * 0.015);
    const codeWidth = 2 * Math.round((width * (narrow ? 0.45 : 0.36)) / 2);
    codeLeft = right - codeWidth;
    gap = Math.round(width * 0.045);
    stackWidth = right - codeWidth - gap - left;
    host.style.setProperty("--code-width", codeWidth + "px");
    threadColumn.style.left = -(stackWidth + gap) + "px";
    threadColumn.style.width = stackWidth + "px";
    // Keep part of the thread panel reachable for the return swipe.
    maxOffset = narrow ? Math.max(0, width - left - 44) : 0;
    positionPanels(panelOffset);
    tower.layout(bands);
    zoomMap(0, tower.zoom);
    revealThread = true;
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
    loadKey.classList.toggle("unavailable", !batch?.load_threads);
    storeKey.classList.toggle("unavailable", !batch?.store_threads);
    const message = batch
      ? samplingCoverage(batch) +
        (activityLost ? ` Lost samples · ${activityLost}` : "")
      : "This host provides page faults only.";
    if (coverage.textContent !== message) coverage.textContent = message;
  }
  const canvas = tower.canvas;
  sizeViewport();
  function project(x: number, y: number) {
    return { x: codeLeft + panelOffset + x, y: host.clientHeight / 2 + y };
  }

  function visibleFrameCenter() {
    const row = stackList.querySelector<HTMLElement>("[aria-current]");
    if (!row) return;
    // A wrapped frame can extend beyond the stack after resizing or scrolling.
    const y = row.offsetTop - stackList.scrollTop;
    const top = Math.max(0, y);
    const bottom = Math.min(stackList.clientHeight, y + row.offsetHeight);
    if (top < bottom) return stackList.offsetTop + (top + bottom) / 2;
  }

  function paintInstructionView() {
    const { frame } = inspector;
    const panel = cards.get(String(selectedTid));
    if (panel) {
      // Allow for wrapped headings before measuring the expanded stack.
      const others = threadColumn.scrollHeight - panel.offsetHeight;
      threadColumn.style.setProperty("--other-threads", others + "px");
      if (revealThread) {
        const bottom = panel.offsetTop + panel.offsetHeight;
        threadColumn.scrollTop = Math.min(
          panel.offsetTop,
          Math.max(threadColumn.scrollTop, bottom - threadColumn.clientHeight),
        );
        revealThread = false;
      }
    }
    const top = threadColumn.offsetTop - threadColumn.scrollTop;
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
    const rowY = visibleFrameCenter();
    const relativeAnchor =
      panel && (rowY !== undefined || !frame)
        ? panel.offsetTop -
          threadColumn.scrollTop +
          (rowY !== undefined ? panel.clientTop + rowY : 20)
        : undefined;
    const anchor =
      relativeAnchor !== undefined &&
      relativeAnchor >= 0 &&
      relativeAnchor <= threadColumn.clientHeight
        ? threadColumn.offsetTop + relativeAnchor
        : undefined;
    const codeY = code.position(frame ? (anchor ?? 0) : 0, host.clientHeight);
    const attached = anchor !== undefined;
    const destination = attached
      ? project(-stackWidth - gap, anchor)
      : undefined;
    tower.annotate(yaw, pitch, {
      pc: live.address,
      sp,
      selection: frame?.address,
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

  function wheelMap(event: WheelEvent) {
    if (event.target !== canvas) return;
    event.preventDefault();
    const unit =
      event.deltaMode === 1
        ? 16
        : event.deltaMode === 2
          ? host.clientHeight
          : 1;
    if (event.shiftKey)
      return zoomMap(
        event.clientY,
        tower.zoom,
        -(event.deltaY || event.deltaX) * unit,
      );
    zoomMap(
      event.clientY,
      tower.zoom * Math.exp(-event.deltaY * unit * 0.0015),
    );
  }
  function resetView() {
    positionPanels(0);
    zoomMap(0, 1);
    yaw = pitch = 0;
    inspector.close();
  }
  function keyMap(event: KeyboardEvent) {
    if (event.target !== host) return;
    if (event.key === "0") return resetView();
    if (["+", "=", "-"].includes(event.key)) {
      event.preventDefault();
      const rect = host.getBoundingClientRect();
      zoomMap(
        rect.top + rect.height / 2,
        tower.zoom * (event.key === "-" ? 0.8 : 1.25),
      );
      return;
    }
    const step = { ArrowUp: -1, ArrowDown: 1, PageUp: -24, PageDown: 24 }[
      event.key
    ];
    if (step === undefined) return;
    event.preventDefault();
    zoomMap(0, tower.zoom, -step * 22);
  }

  host.tabIndex = 0;
  host.addEventListener("wheel", wheelMap, {
    capture: true,
    passive: false,
  });
  host.addEventListener("keydown", keyMap);

  function showPick(item: ReturnType<typeof tower.hit>) {
    pick.hidden = !item;
    pick.textContent = item?.title ?? "";
  }
  let drag:
    | {
        id: number;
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
      maxOffset &&
      event.isPrimary &&
      event.button === 0 &&
      event.target instanceof Element &&
      plane.contains(event.target)
    ) {
      slide = {
        id: event.pointerId,
        x: event.clientX,
        y: event.clientY,
        start: panelOffset,
        moving: false,
      };
    }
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
      event.target !== canvas &&
      !(event.pointerType === "touch" && touches.size)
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
    if (!event.isPrimary) return;
    drag = {
      id: event.pointerId,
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
    // part of the canvas can select a mapping.
    const element = document.elementFromPoint(event.clientX, event.clientY);
    pinned = element === canvas ? tower.hit(event) : undefined;
    if (pinned?.address !== undefined) return openLayer(pinned.address);
    showPick(pinned);
    if (pinned?.tid !== undefined) focus(pinned.tid);
  };
  const move = (event: PointerEvent) => {
    if (slide?.id === event.pointerId) {
      const dx = event.clientX - slide.x;
      if (!slide.moving) {
        const dy = event.clientY - slide.y;
        if (Math.hypot(dx, dy) < 8) return;
        if (Math.abs(dy) >= Math.abs(dx)) {
          slide = undefined;
          return;
        }
        // Capture only after horizontal intent so taps and native scrolling survive.
        host.setPointerCapture(event.pointerId);
        slide.moving = true;
      }
      positionPanels(slide.start + dx);
      return;
    }
    const point = touches.get(event.pointerId);
    if (point && touches.size === 2) {
      const before = pinch();
      point.set(event.clientX, event.clientY);
      const after = pinch();
      return zoomMap(
        after.mid.y,
        (tower.zoom * after.distance) / before.distance,
        after.mid.y - before.mid.y,
      );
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
    if (drag.panning || (event.pointerType === "touch" && tower.zoom > 1)) {
      zoomMap(event.clientY, tower.zoom, dy);
      drag.y = event.clientY;
      return;
    }
    yaw = THREE.MathUtils.clamp(drag.yaw - dx * 0.0075, -0.95, 0.95);
    if (event.pointerType !== "touch")
      pitch = THREE.MathUtils.clamp(drag.pitch + dy * 0.004, -0.32, 0.32);
    dirty = true;
  };
  function release(event: PointerEvent) {
    // A child loses implicit touch capture when a swipe transfers to the host.
    if (event.type === "lostpointercapture" && event.target !== host) return;
    if (slide?.id === event.pointerId) slide = undefined;
    if (event.pointerId === pressedFrame) pressedFrame = undefined;
    touches.delete(event.pointerId);
    if (drag?.id === event.pointerId) cancelDrag();
  }
  function contextMenu(event: MouseEvent) {
    if (event.target === canvas) event.preventDefault();
  }
  host.addEventListener("contextmenu", contextMenu);
  const clearPress = () => {
    slide = undefined;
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
    if (dirty) paintInstructionView();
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
    positionPanels(0);
    threadsView.reset();
    zoomMap(0, 1);
    tower.reset();
    resetCoverage();
    lastObservation = lastScene = -1;
    mapsEpoch = undefined;
    pinned = undefined;
    showPick(undefined);
    bands = [];
    selectedTid = undefined;
    sp = null;
    inspector.update(undefined, bands);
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
      host.removeEventListener("wheel", wheelMap, true);
      host.removeEventListener("keydown", keyMap);
      cancelAnimationFrame(frame);
      resize.disconnect();
      document.removeEventListener("keydown", escape);
      stackList.onscroll = null;
      tower.dispose();
      labels.remove();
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
