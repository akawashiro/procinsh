// Mappings, thread PCs and page pulses share one vertical address axis.
import * as THREE from "three";
import {
  CSS3DObject,
  CSS3DRenderer,
} from "three/addons/renderers/CSS3DRenderer.js";
import type {
  PageFaultBatch,
  ProcessSceneSample,
  Target,
} from "../shared/api-types.js";
import { regionColor } from "../shared/memory-layout.js";
import {
  addressAtHeight,
  addressHeight,
  expandSampledMemory,
  faultPulse,
  layoutMemory,
  mappingDescription,
  rangeAt,
  towerHeight,
  type MemoryBand,
  type MemoryPart,
  type SampledInstructionGroup,
} from "./address-space.js";
import {
  sameSampledInstructions,
  sampledInstructions,
} from "./instructions.js";

const towerSide = 8;
const towerEdge = towerSide / 2;
interface Box {
  center: THREE.Vector3;
  size: THREE.Vector3;
  color: number;
  title: string;
  mapStart: string;
}
interface ScenePick {
  title: string;
  mapStart?: string;
  tid?: number;
}

interface FaultPulse {
  page: string;
  major: boolean;
  y: number;
  color: number;
  threads: Map<number, { end: number; count: number; observedAt: number }>;
}

export function createProcessScene(host: HTMLElement) {
  let instructionHeight = 0;
  let sampledGroups: readonly SampledInstructionGroup[] = [];
  let laidOutSampledBands: readonly MemoryBand[] | undefined;
  let sampledThreadPcs = new Map<number, bigint>();
  let latestTarget: Target | undefined;
  const renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  const world = new THREE.Scene();
  world.background = new THREE.Color(0x0b131b);
  const camera = new THREE.OrthographicCamera(-60, 60, 40, -40, 0.05, 20000);
  let yaw = 0.38;
  let pitch = 0.12;
  let centerY = towerHeight / 2;
  const labels = new CSS3DRenderer();
  labels.domElement.className = "labels";
  host.prepend(renderer.domElement, labels.domElement);
  world.add(new THREE.HemisphereLight(0xe8fffa, 0x678499, 2.0));
  const sun = new THREE.DirectionalLight(0xffffff, 1.8);
  sun.position.set(-20, 60, 25);
  world.add(sun);
  const geometry = new THREE.BoxGeometry();
  const material = new THREE.MeshStandardMaterial({
    roughness: 0.72,
    metalness: 0.15,
  });
  const tower = new THREE.Group(),
    annotations = new THREE.Scene();
  world.add(tower);
  const instructionLayer = new THREE.Group();
  annotations.add(instructionLayer);
  const visibleRows = new Map<string, CSS3DObject>();
  const threadColumn = document.createElement("aside");
  threadColumn.className = "instruction-threads";
  threadColumn.setAttribute("aria-label", "Threads");
  const connectors = document.createElement("div");
  connectors.className = "instruction-connectors";
  connectors.setAttribute("aria-hidden", "true");
  // The card stack and lines occupy the same world plane as the instructions.
  const cardPlane = new CSS3DObject(document.createElement("div"));
  cardPlane.element.className = "card-plane";
  cardPlane.element.append(connectors, threadColumn);
  annotations.add(cardPlane);
  let cardOrigin: number | undefined;
  let panX = 0;
  const cardResize = new ResizeObserver(() => {
    dirty = true;
  });
  cardResize.observe(threadColumn);
  const cards = new Map<string, HTMLElement>();
  const pulses = new Map<string, FaultPulse>();
  const pulseMaterial = new THREE.MeshBasicMaterial();
  const pulseMesh = new THREE.InstancedMesh(geometry, pulseMaterial, 2048);
  pulseMesh.count = 0;
  pulseMesh.frustumCulled = false;
  world.add(pulseMesh);
  let baseBands: MemoryBand[] = [];
  let bands: MemoryBand[] = [];
  let mapsEpoch: number | null | undefined;
  let pinned: ScenePick | undefined;
  let dirty = true,
    lastObservation = -1,
    lastScene = -1;
  const pick = host.querySelector<HTMLElement>("#pick")!;
  const status = host.querySelector<HTMLElement>("#scene-status")!;
  const vec = (x: number, y: number, z: number) => new THREE.Vector3(x, y, z);
  const batch = (group: THREE.Object3D, boxes: Box[]) => {
    if (!boxes.length) return;
    const mesh = new THREE.InstancedMesh(geometry, material, boxes.length);
    const matrix = new THREE.Matrix4(),
      rotation = new THREE.Quaternion();
    for (const [i, b] of boxes.entries()) {
      mesh.setMatrixAt(i, matrix.compose(b.center, rotation, b.size));
      mesh.setColorAt(i, new THREE.Color(b.color));
    }
    mesh.userData.boxes = boxes;
    group.add(mesh);
  };
  function clear(group: THREE.Group) {
    for (const obj of [...group.children]) {
      group.remove(obj);
      if (obj instanceof THREE.InstancedMesh) obj.dispose();
    }
  }
  function focus(tid: number) {
    const pc = sampledThreadPcs.get(tid);
    if (pc === undefined) return;
    const height = rangeAt(bands, pc)?.sampledPcs?.get(pc);
    if (height !== undefined) {
      panX = 0;
      moveInstructionCamera(height);
    }
  }
  function sizeViewport() {
    const width = host.clientWidth,
      height = host.clientHeight;
    if (!width || !height) return;
    camera.left = (-36 * width) / height;
    camera.right = -camera.left;
    camera.top = 36;
    camera.bottom = -36;
    camera.updateProjectionMatrix();
    renderer.setSize(width, height);
    labels.setSize(width, height);
    applySampledView(sampledGroups, true);
  }
  const resize = new ResizeObserver(sizeViewport);
  resize.observe(host);
  function paintBands() {
    clear(tower);
    const width = instructionWidth() / pixelsPerUnit();
    batch(
      tower,
      bands.map((band) => ({
        center: vec(0, band.y + band.height / 2, 0),
        size: vec(width, band.height, towerSide),
        color: regionColor(band.map),
        title: mappingDescription(band),
        mapStart: band.map.start,
      })),
    );
    for (const [key, pulse] of pulses) {
      const y = addressHeight(bands, pulse.page);
      if (y === null) pulses.delete(key);
      else pulse.y = y;
    }
  }
  function placeCard(key: string, create: () => HTMLElement) {
    let panel = cards.get(key);
    if (!panel) {
      panel = create();
      cards.set(key, panel);
      threadColumn.append(panel);
    }
    return panel;
  }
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
    if (mapsEpoch !== target.maps_captured_at) {
      mapsEpoch = target.maps_captured_at;
      baseBands = layoutMemory(target.maps);
    }
    const liveTids = new Set(threads.map(({ tid }) => tid));
    const sampled = sampledInstructions(
      baseBands,
      liveTids,
      target.live_samples,
    );
    sampledThreadPcs = sampled.threadPcs;
    const liveCards = new Set<string>();
    const samples = new Map(target.live_samples.map((s) => [s.tid, s]));
    for (const t of threads) {
      const s = samples.get(t.tid);
      const frames = s?.call_stack ?? [];
      const key = String(t.tid);
      liveCards.add(key);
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
        const stack = document.createElement("section");
        stack.className = "thread-stack";
        stack.setAttribute("aria-label", "Call stack");
        const frames = document.createElement("pre");
        stack.append(frames, document.createElement("small"));
        panel.append(button, stack);
        return panel;
      });
      const [button, stack] = card.children;
      button.setAttribute(
        "aria-description",
        `Observed ${new Date(target.observation!.timestamp).toISOString()}`,
      );
      const texts = [
        `${t.name} · ${t.tid}`,
        `State ${t.state} · ${t.cpu_percent == null ? "—" : t.cpu_percent.toFixed(1) + "%"} CPU`,
        [
          s?.sample_age_ms != null
            ? `${(s.sample_age_ms / 1000).toFixed(1)}s`
            : "Waiting for sample",
          s?.error,
          sampled.errors.get(t.tid),
        ]
          .filter(Boolean)
          .join(" · "),
        (s?.registers ?? [])
          .map((r) => `${r.name.padEnd(7)}${r.value}`)
          .reduce<string[]>((rows, register, i) => {
            if (i % 2 === 0) rows.push(register);
            else rows[rows.length - 1] += "   " + register;
            return rows;
          }, [])
          .join("\n"),
      ];
      texts.forEach((v, i) => {
        if (button.children[i].textContent !== v)
          button.children[i].textContent = v;
      });
      const [frameText, unwind] = stack.children;
      const rows = frames
        .map(
          ({ address, symbol }, i) =>
            `#${i} ${address}${symbol ? ` ${symbol}` : ""}`,
        )
        .join("\n");
      const stop = s?.unwind_stop;
      const stopText = stop && stop !== "end of stack" ? stop : "";
      (stack as HTMLElement).hidden = !frames.length;
      if (frameText.textContent !== rows) frameText.textContent = rows;
      if (unwind.textContent !== stopText) unwind.textContent = stopText;
    }
    for (const [key, card] of cards)
      if (!liveCards.has(key)) {
        card.remove();
        cards.delete(key);
      }
    applySampledView(sampled.groups);
    dirty = true;
    const faults = target.page_faults;
    const stamp = target.observation?.timestamp;
    if (stamp != null && stamp > lastObservation) {
      lastObservation = stamp;
      paintFaults(faults, Math.max(stamp, lastScene));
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

  function paintFaults(faults: PageFaultBatch | undefined, timestamp: number) {
    const now = performance.now();
    for (const f of faults?.pages ?? []) {
      const sample = faultPulse(f, bands, timestamp);
      if (!sample) continue;
      const key = `${f.page}/${f.major}`;
      let pulse = pulses.get(key);
      if (!pulse) {
        pulse = {
          page: f.page,
          major: f.major,
          y: sample.y,
          color: sample.color,
          threads: new Map(),
        };
        pulses.set(key, pulse);
      }
      const prior = pulse.threads.get(f.tid);
      // Full observations can repeat a fault already delivered in a scene sample.
      if (prior && prior.observedAt > f.observed_at) continue;
      pulse.threads.set(f.tid, {
        observedAt: f.observed_at,
        count:
          prior?.observedAt === f.observed_at
            ? Math.max(prior.count, f.count)
            : f.count,
        end:
          prior?.observedAt === f.observed_at
            ? prior.end
            : now + sample.remaining,
      });
    }
  }

  function updateActivity(sample: ProcessSceneSample) {
    if (sample.captured_at <= lastScene) return;
    lastScene = sample.captured_at;
    paintFaults(sample.page_faults, Math.max(lastObservation, lastScene));
  }
  const ray = new THREE.Raycaster();
  function pointRay(clientX: number, clientY: number) {
    const r = renderer.domElement.getBoundingClientRect();
    ray.setFromCamera(
      new THREE.Vector2(
        (2 * (clientX - r.left)) / r.width - 1,
        1 - (2 * (clientY - r.top)) / r.height,
      ),
      camera,
    );
  }

  const canvas = renderer.domElement;
  function pixelsPerUnit() {
    return host.clientHeight / (camera.top - camera.bottom);
  }
  function instructionWidth() {
    return Math.max(1, host.clientWidth * 0.57 - 20);
  }
  function positionInstructionCamera() {
    // Orbit around the center of the front face. Offset along camera right
    // so the column stays beside the thread cards at every angle.
    const x =
      (host.clientWidth - instructionWidth() - 20) / (2 * pixelsPerUnit());
    camera.rotation.set(-pitch, yaw, 0, "YXZ");
    camera.position
      .set(x / camera.zoom + panX, 0, 150)
      .applyQuaternion(camera.quaternion);
    camera.position.add(vec(0, centerY, towerEdge));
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
    bands = expandSampledMemory(baseBands, groups, instructionHeight);
    // A removed PC no longer provides an instruction row to center on.
    const nextAnchor =
      anchor === undefined ||
      (anchorBand?.sampledPcs?.has(anchor) &&
        !rangeAt(bands, anchor)?.sampledPcs?.has(anchor))
        ? null
        : addressHeight(bands, anchor, true);
    const main =
      latestTarget && sampledThreadPcs.get(latestTarget.summary.identity.pid);
    const firstPc = groups.find(({ pc }) => pc === main)?.pc ?? groups[0]?.pc;
    const y =
      anchorHeight !== null && nextAnchor !== null
        ? oldCenter + nextAnchor - anchorHeight
        : (addressHeight(bands, firstPc, true) ?? towerHeight / 2);
    if (cardOrigin === undefined && groups.length) cardOrigin = y;
    moveInstructionCamera(y);
    paintBands();
  }
  sizeViewport();
  // Mount the card plane before the first snapshot so its panels can be measured.
  labels.render(annotations, camera);
  function paintInstructionView() {
    const ppu = pixelsPerUnit();
    // Include rows whose tilted corners reach the viewport.
    const halfHeight =
      (camera.top / camera.zoom +
        (Math.abs(Math.sin(pitch) * Math.sin(yaw)) * instructionWidth()) /
          (2 * ppu)) /
      Math.cos(pitch);
    const top = centerY + halfHeight;
    const bottom = centerY - halfHeight;
    const width = instructionWidth();
    const keep = new Set<string>();
    function paintRow(index: string, part: MemoryPart, pc?: bigint) {
      if (part.top < bottom || part.top - part.height > top) return;
      keep.add(index);
      let object = visibleRows.get(index);
      if (!object) {
        object = new CSS3DObject(document.createElement("div"));
        instructionLayer.add(object);
        visibleRows.set(index, object);
      }
      const row = object.element;
      row.className = part.instruction ? "instruction-row" : "instruction-gap";
      row.classList.toggle("instruction-current", pc === part.start);
      const text = part.instruction
        ? pc === part.start
          ? `${part.instruction.text}  ·  0x${pc.toString(16)}`
          : part.instruction.text
        : "";
      if (row.textContent !== text) row.textContent = text;
      row.title = part.instruction
        ? `0x${part.start.toString(16)}  ${part.instruction.text}`
        : "";
      if (part.instruction)
        row.dataset.address = `0x${part.start.toString(16)}`;
      else delete row.dataset.address;
      if (pc !== undefined) row.dataset.sampledPc = `0x${pc.toString(16)}`;
      else delete row.dataset.sampledPc;
      row.style.width = `${width}px`;
      // Only the visible slice of a compressed (potentially tall) gap needs stripes.
      const visibleTop = part.instruction ? part.top : Math.min(part.top, top);
      const visibleBottom = part.instruction
        ? part.top - part.height
        : Math.max(part.top - part.height, bottom);
      row.style.height = `${(visibleTop - visibleBottom) * ppu}px`;
      object.scale.setScalar(1 / ppu);
      object.position.set(0, (visibleTop + visibleBottom) / 2, towerEdge);
    }
    for (const band of bands) {
      if (!band.parts || band.y > top || band.y + band.height < bottom)
        continue;
      band.parts.forEach((part, index) =>
        paintRow(`${band.map.start}:${index}`, part),
      );
      band.sampledRows?.forEach((row, index) =>
        paintRow(`${band.map.start}:pc:${index}`, row, row.pc),
      );
    }
    for (const [index, row] of visibleRows) {
      if (keep.has(index)) continue;
      instructionLayer.remove(row);
      visibleRows.delete(index);
    }
    const origin = cardOrigin ?? towerHeight / 2;
    cardPlane.position.set(width / (2 * ppu), origin, towerEdge);
    cardPlane.scale.setScalar(1 / ppu);
    const gap = host.clientWidth * 0.05 + 10;
    threadColumn.style.left = gap + "px";
    threadColumn.style.width =
      Math.max(120, host.clientWidth * 0.38 - 8) + "px";
    threadColumn.style.top = -host.clientHeight / 2 + 36 + "px";
    const lines: HTMLElement[] = [];
    for (const [tid, panel] of cards) {
      const at = sampledThreadPcs.get(Number(tid));
      if (at === undefined) continue;
      const y = rangeAt(bands, at)?.sampledPcs?.get(at);
      if (y === undefined) continue;
      const startY = (origin - y) * ppu;
      const dx = gap;
      const dy = threadColumn.offsetTop + panel.offsetTop + 12 - startY;
      const line = document.createElement("span");
      line.dataset.tid = tid;
      line.dataset.pc = `0x${at.toString(16)}`;
      line.style.left = "0";
      line.style.top = `${startY}px`;
      line.style.width = `${Math.hypot(dx, dy)}px`;
      line.style.transform = `rotate(${Math.atan2(dy, dx)}rad)`;
      lines.push(line);
    }
    connectors.replaceChildren(...lines);
  }

  function zoomAt(x: number, y: number, zoom: number, dx = 0, dy = 0) {
    const rect = host.getBoundingClientRect();
    const old = camera.zoom;
    camera.zoom = THREE.MathUtils.clamp(zoom, 0.1, 6);
    camera.updateProjectionMatrix();
    const delta = 1 / old - 1 / camera.zoom;
    const right =
      (x - rect.left - instructionWidth() / 2 - 10) * delta - dx / old;
    const up = (rect.top + rect.height / 2 - y) * delta + dy / old;
    // A vertical world displacement projects onto camera up by cos(pitch).
    panX += right / pixelsPerUnit();
    moveInstructionCamera(centerY + up / (pixelsPerUnit() * Math.cos(pitch)));
  }
  function wheelInstructions(event: WheelEvent) {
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
    yaw = 0.38;
    pitch = 0.12;
    moveInstructionCamera(cardOrigin ?? towerHeight / 2);
  }
  const resetButton = host.querySelector<HTMLButtonElement>("#reset-camera")!;
  resetButton.onclick = resetView;
  function keyInstructions(event: KeyboardEvent) {
    if (event.target !== host) return;
    if (event.key === "0") return resetView();
    if (["+", "=", "-"].includes(event.key)) {
      event.preventDefault();
      const rect = host.getBoundingClientRect();
      zoomAt(
        rect.left + instructionWidth() / 2 + 10,
        rect.top + rect.height / 2,
        camera.zoom * (event.key === "-" ? 0.8 : 1.25),
      );
      return;
    }
    const step = { ArrowUp: -1, ArrowDown: 1, PageUp: -20, PageDown: 20 }[
      event.key
    ];
    if (step === undefined) return;
    event.preventDefault();
    moveInstructionCamera(centerY - step * instructionHeight);
  }

  host.tabIndex = 0;
  host.addEventListener("wheel", wheelInstructions, {
    capture: true,
    passive: false,
  });
  host.addEventListener("keydown", keyInstructions);

  function hit(event: PointerEvent): ScenePick | undefined {
    pointRay(event.clientX, event.clientY);
    const first = ray
      .intersectObjects([...tower.children, pulseMesh], false)
      .find((h) => h.instanceId !== undefined);
    if (!first) return;
    if (first.object !== pulseMesh)
      return (first.object.userData.boxes as Box[])[first.instanceId!];
    const pulse = (pulseMesh.userData.pulses as FaultPulse[])[
      first.instanceId!
    ];
    const threads = [...pulse.threads].sort(([a], [b]) => a - b);
    return {
      title: `${pulse.major ? "Major" : "Minor"} fault · ${pulse.page}\n${threads.map(([tid, observation]) => `TID ${tid} ×${observation.count}`).join(" · ")}`,
      tid: threads.length === 1 ? threads[0][0] : undefined,
    };
  }
  function showPick(item: ScenePick | undefined) {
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
      event.target.closest("#reset-camera")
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
    pinned = hit(event);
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
      showPick(event.target === canvas ? (hit(event) ?? pinned) : pinned);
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
    yaw = THREE.MathUtils.clamp(drag.yaw - dx * 0.006, -0.95, 0.95);
    if (event.pointerType === "touch") {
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
  renderer.setAnimationLoop(() => {
    if (!dirty && !pulses.size && !pulseMesh.count) return;
    const now = performance.now(),
      visible: FaultPulse[] = [];
    const widthScale = instructionWidth() / (pixelsPerUnit() * towerSide);
    const matrix = new THREE.Matrix4().makeScale(
        2.4 * widthScale,
        instructionHeight / 4,
        0.2,
      ),
      color = new THREE.Color();
    for (const [key, pulse] of pulses) {
      let end = 0;
      for (const [tid, observation] of pulse.threads) {
        if (observation.end <= now) pulse.threads.delete(tid);
        else end = Math.max(end, observation.end);
      }
      if (!end || visible.length >= pulseMesh.instanceMatrix.count) {
        pulses.delete(key);
        continue;
      }
      pulseMesh.setMatrixAt(
        visible.length,
        matrix.setPosition(
          (pulse.major ? 1.3 : -1.3) * widthScale,
          pulse.y,
          towerEdge + 0.12,
        ),
      );
      pulseMesh.setColorAt(
        visible.length,
        color
          .setHex(pulse.color)
          .multiplyScalar(Math.min(1, (end - now) / 700)),
      );
      visible.push(pulse);
    }
    pulseMesh.count = visible.length;
    pulseMesh.userData.pulses = visible;
    pulseMesh.instanceMatrix.needsUpdate = true;
    if (pulseMesh.instanceColor) pulseMesh.instanceColor.needsUpdate = true;
    pulseMesh.boundingSphere = null;
    renderer.render(world, camera);
    if (dirty) paintInstructionView();
    labels.render(annotations, camera);
    dirty = false;
  });
  function reset() {
    clearInstructionRows();
    sampledGroups = [];
    laidOutSampledBands = undefined;
    latestTarget = undefined;
    sampledThreadPcs.clear();
    cardOrigin = undefined;
    touches.clear();
    cancelDrag();
    threadColumn.replaceChildren();
    cards.clear();
    pulses.clear();
    lastObservation = lastScene = -1;
    mapsEpoch = undefined;
    pinned = undefined;
    showPick(undefined);
    bands = baseBands = [];
    clear(tower);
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
      renderer.setAnimationLoop(null);
      resize.disconnect();
      pulseMesh.dispose();
      pulseMaterial.dispose();
      geometry.dispose();
      material.dispose();
      renderer.dispose();
      renderer.domElement.remove();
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
