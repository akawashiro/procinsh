// The detail plane expands sampled instructions beside a full address overview.
import * as THREE from "three";
import {
  CSS3DObject,
  CSS3DRenderer,
} from "three/addons/renderers/CSS3DRenderer.js";
import type { ProcessSceneSample, Target } from "../shared/api-types.js";
import { createMemoryInspector, hex, mapName } from "./memory.js";
import { createThreadColumn } from "./thread-cards.js";
import { createTower } from "./tower.js";
import {
  addressAtHeight,
  addressHeight,
  expandSampledMemory,
  layoutMemory,
  rangeAt,
  towerHeight,
  type MemoryBand,
  type SampledInstructionRow,
  type SampledInstructionGroup,
} from "./address-space.js";
import {
  sameSampledInstructions,
  sampledInstructions,
} from "./instructions.js";

export function createProcessScene(host: HTMLElement, remote: string | null) {
  const inspector = createMemoryInspector(host, remote, () => {
    dirty = true;
  });
  const tower = createTower(host, inspector.inspect);
  const empty = host.querySelector<HTMLElement>("#no-code")!;
  let selectedTid: number | undefined;
  let followThread = true;
  const sharing = new Map<bigint, number>();
  function selectedPc() {
    return selectedTid === undefined
      ? undefined
      : sampledThreadPcs.get(selectedTid);
  }
  function selectedHeight() {
    const pc = selectedPc();
    return pc === undefined
      ? undefined
      : rangeAt(bands, pc)?.sampledPcs?.get(pc);
  }
  let instructionHeight = 0;
  let sampledGroups: readonly SampledInstructionGroup[] = [];
  let laidOutSampledBands: readonly MemoryBand[] | undefined;
  let sampledThreadPcs = new Map<number, bigint>();
  let latestTarget: Target | undefined;
  const camera = new THREE.OrthographicCamera(-60, 60, 40, -40, 0.05, 20000);
  let yaw = 0;
  let pitch = 0;
  let centerY = towerHeight / 2;
  const labels = new CSS3DRenderer();
  labels.domElement.className = "labels";
  host.append(labels.domElement);
  const annotations = new THREE.Scene();
  const instructionLayer = new THREE.Group();
  annotations.add(instructionLayer);
  const visibleRows = new Map<string, CSS3DObject>();
  const threadsView = createThreadColumn(focus, inspector.inspect);
  const { threadColumn, cards, stackList } = threadsView;
  stackList.onscroll = () => {
    dirty = true;
  };
  const snapshotLink = host.querySelector<SVGPathElement>("#snapshot-link")!;
  const lens = host.querySelector<HTMLElement>("#lens")!;
  const connectors = document.createElement("div");
  connectors.className = "instruction-connectors";
  connectors.setAttribute("aria-hidden", "true");
  // The card stack and lines occupy the same world plane as the instructions.
  const cardPlane = new CSS3DObject(document.createElement("div"));
  cardPlane.element.className = "card-plane";
  cardPlane.element.append(connectors, threadColumn);
  annotations.add(cardPlane);
  let cardOrigin: number | undefined;
  let codeWidth = 0,
    codeCenter = 0,
    stackWidth = 0,
    gap = 0;
  let panX = 0;
  const cardResize = new ResizeObserver(() => {
    dirty = true;
  });
  cardResize.observe(threadColumn);
  let baseBands: MemoryBand[] = [];
  let bands: MemoryBand[] = [];
  let mapsEpoch: number | null | undefined;
  let pinned: ReturnType<typeof tower.hit>;
  let dirty = true,
    lastObservation = -1,
    lastScene = -1;
  const pick = host.querySelector<HTMLElement>("#pick")!;
  const status = host.querySelector<HTMLElement>("#scene-status")!;
  const vec = (x: number, y: number, z: number) => new THREE.Vector3(x, y, z);
  function selectThread(tid: number | undefined) {
    selectedTid = tid;
    threadsView.select(tid, latestTarget, baseBands);
    inspector.update(latestTarget, baseBands, tid);
    dirty = true;
  }
  function focus(tid: number) {
    if (!cards.has(String(tid))) return;
    inspector.close();
    selectThread(tid);
    followThread = true;
    panX = 0;
    cardOrigin = selectedHeight() ?? centerY;
    moveInstructionCamera(cardOrigin);
  }
  function sizeViewport() {
    const width = host.clientWidth,
      height = host.clientHeight;
    if (!width || !height) return;
    // Lay out both columns from the same edges so the untransformed
    // snapshot occupies the instruction column at the default zoom.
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
    threadColumn.style.top = -height / 2 + 36 + "px";
    camera.left = (-36 * width) / height;
    camera.right = -camera.left;
    camera.top = 36;
    camera.bottom = -36;
    camera.updateProjectionMatrix();
    tower.layout(baseBands);
    labels.setSize(width, height);
    applySampledView(sampledGroups, true);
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
      baseBands = layoutMemory(target.maps);
      tower.layout(baseBands);
    }
    const liveTids = new Set(threads.map(({ tid }) => tid));
    const sampled = sampledInstructions(
      baseBands,
      liveTids,
      target.live_samples,
    );
    sampledThreadPcs = sampled.threadPcs;
    sharing.clear();
    for (const pc of sampledThreadPcs.values())
      sharing.set(pc, (sharing.get(pc) ?? 0) + 1);
    threadsView.update(target, sampled.errors, liveTids);
    const main = target.summary.identity.pid;
    selectThread(
      selectedTid !== undefined && liveTids.has(selectedTid)
        ? selectedTid
        : liveTids.has(main)
          ? main
          : threads[0]?.tid,
    );
    empty.hidden = !!sampled.groups.length;
    empty.textContent = target.exited
      ? "No recorded instructions"
      : target.live_samples.length || target.sampling_error
        ? "No instructions in this sample"
        : "Waiting for sampled instructions";
    applySampledView(sampled.groups);
    // Two threads can swap PCs without changing the set of decoded blocks.
    const selected = selectedHeight();
    if (followThread && selected !== undefined) {
      cardOrigin = selected;
      moveInstructionCamera(selected);
    }
    dirty = true;
    const faults = target.page_faults;
    const stamp = target.observation?.timestamp;
    if (stamp != null && stamp > lastObservation) {
      lastObservation = stamp;
      tower.paintFaults(faults, Math.max(stamp, lastScene));
    }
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
    if (sample.captured_at <= lastScene) return;
    lastScene = sample.captured_at;
    tower.paintFaults(sample.page_faults, Math.max(lastObservation, lastScene));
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
  function clearInstructionRows() {
    instructionLayer.clear();
    visibleRows.clear();
    connectors.replaceChildren();
  }

  function applySampledView(
    groups: readonly SampledInstructionGroup[],
    resize = false,
  ) {
    if (
      !resize &&
      laidOutSampledBands === baseBands &&
      sameSampledInstructions(sampledGroups, groups)
    )
      return;
    const oldCenter = centerY;
    const wasSampled = sampledGroups.length > 0;
    const anchorY = oldCenter;
    const distance = ({ y, height }: MemoryBand) =>
      Math.max(y - anchorY, anchorY - y - height, 0);
    const anchorBand = wasSampled
      ? bands.reduce((nearest, band) =>
          distance(band) < distance(nearest) ? band : nearest,
        )
      : undefined;
    const anchor = anchorBand && addressAtHeight(anchorBand, anchorY);
    const anchorHeight =
      anchor === undefined ? null : addressHeight(bands, anchor, true);
    sampledGroups = groups;
    laidOutSampledBands = baseBands;
    instructionHeight = 22 / pixelsPerUnit();
    bands = expandSampledMemory(
      baseBands,
      groups,
      instructionHeight,
      24 / pixelsPerUnit(),
    );
    // A removed PC no longer provides an instruction row to center on.
    const nextAnchor =
      anchor === undefined ||
      (anchorBand?.sampledPcs?.has(anchor) &&
        !rangeAt(bands, anchor)?.sampledPcs?.has(anchor))
        ? null
        : addressHeight(bands, anchor, true);
    const main = selectedPc();
    const firstPc = groups.find(({ pc }) => pc === main)?.pc ?? groups[0]?.pc;
    const y =
      anchorHeight !== null && nextAnchor !== null
        ? oldCenter + nextAnchor - anchorHeight
        : (addressHeight(bands, firstPc, true) ?? towerHeight / 2);
    if (groups.length && (cardOrigin === undefined || nextAnchor === null))
      cardOrigin = y;
    moveInstructionCamera(y);
  }
  sizeViewport();
  // Mount the card plane before the first snapshot so its panels can be measured.
  labels.render(annotations, camera);
  function paintInstructionView() {
    const ppu = pixelsPerUnit();
    // Include rows whose tilted corners reach the viewport.
    const halfHeight =
      (camera.top / camera.zoom +
        (Math.abs(Math.sin(pitch) * Math.sin(yaw)) * codeWidth) / (2 * ppu)) /
      Math.cos(pitch);
    const top = centerY + halfHeight;
    const bottom = centerY - halfHeight;
    const keep = new Set<string>();
    const pcInFocus = selectedPc();
    function paintRow(
      index: string,
      part: SampledInstructionRow,
      last: boolean,
      moduleName: string,
    ) {
      const { pc, instruction } = part;
      const first = part.headingHeight > 0;
      if (part.top < bottom || part.top - part.height > top) return;
      keep.add(index);
      let object = visibleRows.get(index);
      if (!object) {
        object = new CSS3DObject(document.createElement("div"));
        instructionLayer.add(object);
        visibleRows.set(index, object);
      }
      const row = object.element;

      const current = pc === part.start;
      row.className =
        "instruction-row" + (current ? " instruction-current" : "");
      row.classList.toggle("in-focus", pc === pcInFocus);
      row.title = hex(part.start) + "  " + instruction.text;
      row.dataset.address = hex(part.start);
      row.dataset.sampledPc = hex(pc);
      if (row.textContent !== instruction.text || !row.childElementCount) {
        const op = document.createElement("b");
        op.textContent = instruction.text.split(/\s/)[0];
        const content = document.createElement("span");
        content.append(op, instruction.text.slice(op.textContent.length));
        row.replaceChildren(content);
      }
      row.classList.toggle("block-first", first);
      row.classList.toggle("block-last", last);
      if (first) {
        const n = sharing.get(pc) ?? 0;
        row.dataset.module =
          moduleName + (n > 1 ? "   ·   " + n + " threads" : "");
      }
      row.style.width = `${codeWidth}px`;
      row.style.height = part.height * ppu + "px";
      object.scale.setScalar(1 / ppu);
      object.position.set(0, part.top - part.height / 2, 0);
    }
    for (const band of bands) {
      if (!band.sampledRows || band.y > top || band.y + band.height < bottom)
        continue;
      band.sampledRows.forEach((row, index, rows) => {
        paintRow(
          band.map.start + ":pc:" + index,
          row,
          rows[index + 1]?.pc !== row.pc,
          mapName(band) + "  +" + hex(row.pc - band.start),
        );
      });
    }
    for (const [index, row] of visibleRows) {
      if (keep.has(index)) continue;
      instructionLayer.remove(row);
      visibleRows.delete(index);
    }
    const origin = cardOrigin ?? towerHeight / 2;
    cardPlane.position.set(-codeWidth / (2 * ppu), origin, 0);
    cardPlane.scale.setScalar(1 / ppu);
    const lines: HTMLElement[] = [];
    const cardX = -(codeWidth / 2 + gap) / ppu;
    const columnTop = threadColumn.offsetTop;
    const reading = inspector.address !== undefined;
    const frame = reading
      ? stackList.querySelector<HTMLElement>("[aria-current]")
      : (stackList.firstElementChild as HTMLElement | null);
    // Follow the actual row, including recursive calls at identical addresses.
    // Once the live sample replaces that row the snapshot stands on its own.
    const frameY =
      frame && frame.offsetTop + frame.offsetHeight / 2 - stackList.scrollTop;
    const visibleFrame =
      frameY != null && frameY >= 0 && frameY <= stackList.clientHeight;
    let destination;
    snapshotLink.removeAttribute("d");
    function projectCard(x: number, y: number) {
      const p = vec(x, origin - y / ppu, 0).project(camera);
      return {
        x: ((1 + p.x) * host.clientWidth) / 2,
        y: ((1 - p.y) * host.clientHeight) / 2,
      };
    }
    for (const [tid, panel] of cards) {
      const selected = Number(tid) === selectedTid;
      const at = sampledThreadPcs.get(Number(tid));
      if (!selected && (reading || at === undefined)) continue;
      const endY =
        columnTop +
        panel.offsetTop +
        (selected && visibleFrame
          ? panel.clientTop + stackList.offsetTop + frameY
          : 20);
      if (selected && (!reading || visibleFrame)) {
        destination = projectCard(cardX - stackWidth / ppu, endY);
        if (reading) {
          const start = projectCard(cardX, endY);
          const x = lens.offsetLeft;
          const y = host.clientHeight / 2;
          if (start.x < x && start.y > 0 && start.y < host.clientHeight) {
            const mid = (start.x + x) / 2;
            snapshotLink.setAttribute(
              "d",
              `M ${start.x} ${start.y} C ${mid} ${start.y} ${mid} ${y} ${x} ${y}`,
            );
          }
        }
      }
      if (reading || at === undefined) continue;
      const y = rangeAt(bands, at)?.sampledPcs?.get(at);
      if (y === undefined) continue;
      const startY = (origin - y) * ppu;
      const dx = -gap;
      // Threads sharing a PC can extend far beyond the viewport. Only
      // draw a branch when its endpoint on the card is in view.
      const end = vec(cardX, origin - endY / ppu, 0).project(camera);
      if (!selected && (Math.abs(end.y) > 1 || Math.abs(end.x) > 1)) continue;
      const dy = endY - startY;
      const line = document.createElement("span");
      line.classList.toggle("selected", selected);
      line.dataset.tid = tid;
      line.dataset.pc = `0x${at.toString(16)}`;
      line.style.left = "0";
      line.style.top = `${startY}px`;
      line.style.width = `${Math.hypot(dx, dy)}px`;
      line.style.transform = `rotate(${Math.atan2(dy, dx)}rad)`;
      lines.push(line);
    }
    connectors.replaceChildren(...lines);
    tower.annotate(
      yaw,
      pitch,
      pcInFocus,
      inspector.stackPointer,
      inspector.address,
      destination,
    );
  }

  function zoomAt(x: number, y: number, zoom: number, dx = 0, dy = 0) {
    followThread = false;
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
      event.target.closest("#lens,.stack-list")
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
      followThread = false;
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
    followThread = true;
    cardOrigin =
      selectedHeight() ??
      addressHeight(bands, sampledGroups[0]?.pc, true) ??
      towerHeight / 2;
    moveInstructionCamera(cardOrigin);
  }
  const resetButton =
    document.querySelector<HTMLButtonElement>("#reset-camera")!;
  resetButton.onclick = resetView;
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
    followThread = false;
    moveInstructionCamera(centerY - step * instructionHeight);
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
      !(event.target instanceof Element) ||
      event.target.closest("#lens,.map-label,.stack-list")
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
      void inspector.inspect(pinned.address);
      pinned = undefined;
    } else if (!pinned) inspector.close();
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
      followThread = false;
      panX = drag.pan - dx / scale;
      moveInstructionCamera(drag.center + dy / (scale * Math.cos(pitch)));
      return;
    }
    yaw = THREE.MathUtils.clamp(drag.yaw - dx * 0.0075, -0.95, 0.95);
    if (event.pointerType === "touch") {
      followThread = false;
      moveInstructionCamera(drag.center + dy / scale);
    } else {
      pitch = THREE.MathUtils.clamp(drag.pitch + dy * 0.004, -0.32, 0.32);
      positionInstructionCamera();
      dirty = true;
    }
  };
  function release(event: PointerEvent) {
    touches.delete(event.pointerId);
    if (drag?.id === event.pointerId) cancelDrag();
  }
  function contextMenu(event: MouseEvent) {
    event.preventDefault();
  }
  host.addEventListener("contextmenu", contextMenu);
  host.addEventListener("pointercancel", release);
  host.addEventListener("lostpointercapture", release);
  const leave = () => showPick(pinned);
  host.addEventListener("pointerleave", leave);
  host.addEventListener("pointerdown", down);
  host.addEventListener("pointerup", up);
  host.addEventListener("pointerup", release);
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
    clearInstructionRows();
    sampledGroups = [];
    laidOutSampledBands = undefined;
    latestTarget = undefined;
    sampledThreadPcs.clear();
    cardOrigin = undefined;
    touches.clear();
    cancelDrag();
    threadsView.reset();
    tower.reset();
    lastObservation = lastScene = -1;
    mapsEpoch = undefined;
    pinned = undefined;
    showPick(undefined);
    bands = baseBands = [];
    selectedTid = undefined;
    followThread = true;
    inspector.update(undefined, baseBands, undefined);
    dirty = true;
  }
  return {
    update,
    updateActivity,
    reset,
    dispose() {
      reset();
      threadColumn.remove();
      connectors.remove();
      host.removeEventListener("wheel", wheelInstructions, true);
      host.removeEventListener("keydown", keyInstructions);
      cancelAnimationFrame(frame);
      resize.disconnect();
      inspector.dispose();
      threadsView.dispose();
      stackList.onscroll = null;
      tower.dispose();
      labels.domElement.remove();
      host.removeEventListener("contextmenu", contextMenu);
      host.removeEventListener("pointercancel", release);
      host.removeEventListener("pointerup", release);
      host.removeEventListener("lostpointercapture", release);
      cardResize.disconnect();
      resetButton.onclick = null;
      host.removeEventListener("pointerdown", down);
      host.removeEventListener("pointerup", up);
      host.removeEventListener("pointermove", move);
      host.removeEventListener("pointerleave", leave);
    },
  };
}
