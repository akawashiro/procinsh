// Mappings, thread PCs and page pulses share one vertical address axis.
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import {
  CSS3DObject,
  CSS3DRenderer,
} from "three/addons/renderers/CSS3DRenderer.js";
import type {
  PageFaultBatch,
  ProcessSceneSample,
  Target,
} from "../shared/api-types.js";
import { parseAddress, regionColor } from "../shared/memory-layout.js";
import {
  addressAtHeight,
  addressHeight,
  expandMemory,
  expandSampledMemory,
  faultPulse,
  layoutMemory,
  mappingDescription,
  mappingName,
  rangeAt,
  sameMapping,
  towerHeight,
  type MemoryBand,
  type MemoryPart,
  type SampledInstructionGroup,
} from "./address-space.js";
import {
  sameSampledInstructions,
  sampledInstructions,
} from "./instructions.js";
import {
  createMemoryWindow,
  type InstructionView,
  type ReadMemoryWindow,
} from "./memory-window.js";

const towerSide = 5;
const towerEdge = towerSide / 2;
const cardGap = 1.4;
const overviewDirection = new THREE.Vector3(0.26, 0.12, 1);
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
interface ThreadCard {
  object: CSS3DObject;
  panel: HTMLElement;
  pc: string | undefined;
}

interface FaultPulse {
  page: string;
  major: boolean;
  y: number;
  color: number;
  threads: Map<number, { end: number; count: number; observedAt: number }>;
}

export function createProcessScene(
  host: HTMLElement,
  readMemory: ReadMemoryWindow,
) {
  let pendingInstructionView: InstructionView | null | undefined;
  let expanded: InstructionView | null = null;
  let docked = false;
  let prefetchArmed = false;
  let instructionHeight = 0;
  let scrollEdge: "before" | "after" = "after";
  let showSampledInstructions = true;
  let sampledGroups: readonly SampledInstructionGroup[] = [];
  let laidOutSampledBands: readonly MemoryBand[] | undefined;
  let sampledThreadPcs = new Map<number, bigint>();
  let latestTarget: Target | undefined;
  const memory = createMemoryWindow(
    host,
    readMemory,
    (view) => {
      pendingInstructionView = view;
      dirty = true;
    },
    () => {
      if (!expanded) return undefined;
      const band = bands.find((item) => item.parts);
      if (!band) return undefined;
      const at = addressAtHeight(band, camera.position.y);
      const first = expanded.rows[0];
      const last = expanded.rows.at(-1)!;
      if (at < first.start) return first.start;
      if (at >= last.end) return last.start;
      return (
        expanded.rows.find((row) => row.start <= at && at < row.end)?.start ??
        at
      );
    },
  );
  let memoryAnchor: THREE.Vector2 | undefined;
  let memoryFocusDirty = false;
  const renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  const world = new THREE.Scene();
  world.background = new THREE.Color(0x0b131b);
  const camera = new THREE.OrthographicCamera(-60, 60, 40, -40, 0.05, 20000);
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.minZoom = 0.05;
  controls.maxZoom = 720;
  controls.zoomToCursor = true;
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
    actors = new THREE.Group(),
    annotations = new THREE.Scene();
  world.add(tower, actors);
  const addressLabels = new THREE.Group();
  const mappingLabels = new THREE.Group();
  const memorySurface = new CSS3DObject(memory.element);
  memorySurface.visible = false;
  annotations.add(addressLabels, mappingLabels, memorySurface);
  const instructionLayer = new THREE.Group();
  annotations.add(instructionLayer);
  const visibleRows = new Map<string, CSS3DObject>();
  const threadColumn = document.createElement("aside");
  threadColumn.className = "instruction-threads";
  threadColumn.setAttribute("aria-label", "Threads");
  const connectors = document.createElement("div");
  connectors.className = "instruction-connectors";
  connectors.setAttribute("aria-hidden", "true");
  host.append(connectors, threadColumn);
  threadColumn.addEventListener("scroll", () => {
    dirty = true;
  });
  let memoryBand: number | undefined;
  const cards = new Map<string, ThreadCard>();
  const pulses = new Map<string, FaultPulse>();
  const pulseMaterial = new THREE.MeshBasicMaterial();
  const pulseMesh = new THREE.InstancedMesh(geometry, pulseMaterial, 2048);
  pulseMesh.count = 0;
  pulseMesh.frustumCulled = false;
  world.add(pulseMesh);
  let baseBands: MemoryBand[] = [];
  let bands: MemoryBand[] = [];
  let mappingCaptions: { object: CSS3DObject; height: number }[] = [];
  let mapsEpoch: number | null | undefined;
  let pinned: ScenePick | undefined;

  let initialized = false,
    dirty = true,
    layoutDirty = true,
    lastObservation = -1,
    lastScene = -1;
  let frontView = false,
    followMemoryView = true;

  const pick = host.querySelector<HTMLElement>("#pick")!;
  const status = host.querySelector<HTMLElement>("#scene-status")!;
  const fitButton = host.querySelector<HTMLButtonElement>("#fit")!;
  const frontButton = host.querySelector<HTMLButtonElement>("#front")!;
  const sampledButton =
    host.querySelector<HTMLButtonElement>("#pc-instructions")!;
  sampledButton.setAttribute("aria-pressed", String(showSampledInstructions));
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
      else if (obj instanceof THREE.LineSegments) {
        obj.geometry.dispose();
        obj.material.dispose();
      }
    }
  }
  function cardSize(card: ThreadCard) {
    return {
      halfWidth: (card.panel.offsetWidth * card.object.scale.x) / 2,
      height: card.panel.offsetHeight * card.object.scale.y,
    };
  }
  function requestLayout() {
    layoutDirty = true;
    dirty = true;
  }
  const cardResize = new ResizeObserver(requestLayout);
  function layoutCards() {
    if (docked) {
      layoutDirty = false;
      return;
    }
    const measured = Array.from(cards.values(), (card) => ({
      card,
      ...cardSize(card),
    }));
    const height =
      measured.reduce((sum, card) => sum + card.height, 0) +
      Math.max(0, measured.length - 1) * cardGap;
    let top = (towerHeight + Math.min(height, towerHeight)) / 2;
    for (const { card, height, halfWidth } of measured) {
      top -= height;
      card.object.position.set(towerEdge + 8 + halfWidth, top, towerEdge + 0.3);
      top -= cardGap;
    }
    layoutDirty = false;
    paintConnectors();
  }

  function paintConnectors() {
    clear(actors);
    const lines: number[] = [];
    if (docked) {
      dirty = true;
      return;
    }
    for (const { object, pc } of cards.values()) {
      const height = addressHeight(bands, pc);
      if (height === null) continue;
      lines.push(
        towerEdge,
        height,
        towerEdge + 0.03,
        ...object.position.toArray(),
      );
    }
    const lineGeometry = new THREE.BufferGeometry();
    lineGeometry.setAttribute(
      "position",
      new THREE.Float32BufferAttribute(lines, 3),
    );
    actors.add(
      new THREE.LineSegments(
        lineGeometry,
        new THREE.LineBasicMaterial({
          color: 0x65b9ae,
          transparent: true,
          opacity: 0.56,
        }),
      ),
    );
    dirty = true;
  }
  function expandCardBounds(bounds: THREE.Box3, card: ThreadCard) {
    const { halfWidth, height } = cardSize(card);
    const { position } = card.object;
    for (const dy of [0, height])
      for (const dx of [-halfWidth, halfWidth])
        bounds.expandByPoint(
          camera.worldToLocal(position.clone().add(vec(dx, dy, 0))),
        );
  }
  function frameBounds(bounds: THREE.Box3, maxZoom = Infinity) {
    const extent = bounds.getSize(new THREE.Vector3());
    const midpoint = bounds.getCenter(new THREE.Vector3());
    const topPadding = 56,
      bottomPadding = 24;
    const pixels = Math.max(host.clientHeight, topPadding + bottomPadding + 1);
    const viewportHeight = camera.top - camera.bottom;
    camera.zoom = Math.min(
      maxZoom,
      (0.9 * (camera.right - camera.left)) / extent.x,
      (viewportHeight * (1 - (topPadding + bottomPadding) / pixels)) / extent.y,
    );
    const offset =
      (((topPadding - bottomPadding) / 2) * viewportHeight) /
      (pixels * camera.zoom);
    const shift = vec(midpoint.x, midpoint.y + offset, 0).applyQuaternion(
      camera.quaternion,
    );
    controls.target.add(shift);
    camera.position.add(shift);
    camera.updateProjectionMatrix();
    controls.update();
    dirty = true;
  }
  function clearMemoryFocus() {
    memoryAnchor = undefined;
    memory.reset();
    if (docked && !sampledGroups.length) applyInstructionView();
  }
  function fit(front = false, includeAllCards = false) {
    clearMemoryFocus();
    if (layoutDirty) layoutCards();
    controls.target.set(0, towerHeight / 2, 0);
    camera.position
      .copy(controls.target)
      .add(
        front ? vec(0, 0, 150) : overviewDirection.clone().multiplyScalar(150),
      );
    camera.lookAt(controls.target);
    camera.updateMatrixWorld();
    const bounds = new THREE.Box3();
    for (const x of [-towerEdge - 11, towerEdge])
      for (const y of [-1, towerHeight + 1])
        for (const z of [-towerEdge, towerEdge])
          bounds.expandByPoint(camera.worldToLocal(vec(x, y, z)));
    if (includeAllCards) {
      for (const card of cards.values()) expandCardBounds(bounds, card);
    } else if (cards.size) {
      // Keep the tower large even when the thread column extends below it.
      let right = towerEdge;
      for (const card of cards.values()) {
        right = Math.max(
          right,
          card.object.position.x + cardSize(card).halfWidth,
        );
      }
      bounds.expandByPoint(
        camera.worldToLocal(
          vec(Math.min(right, towerEdge + 25), towerHeight / 2, towerEdge),
        ),
      );
    }
    frameBounds(bounds);
  }
  function focus(tid: number) {
    const card = cards.get(String(tid));
    if (!card) return;
    if (sampledGroups.length) {
      const pc = sampledThreadPcs.get(tid);
      if (pc !== undefined && rangeAt(bands, pc)?.sampledPcs?.has(pc)) {
        const height = addressHeight(bands, pc, true);
        if (height !== null) moveInstructionCamera(height - sampledRowOffset());
      }
      return;
    }
    if (docked) {
      const pc = parseAddress(card.pc);
      if (pc === null) return;
      if (expanded?.rows.some(({ start }) => start === pc)) {
        const height = addressHeight(bands, pc, true);
        if (height !== null) moveInstructionCamera(height);
      } else if (expanded) memory.seekInstruction(pc);
      return;
    }
    clearMemoryFocus();
    if (layoutDirty) layoutCards();
    followMemoryView = false;
    const direction = vec(0, 0, 150);
    controls.target.copy(card.object.position);
    camera.position.copy(controls.target).add(direction);
    camera.lookAt(controls.target);
    camera.updateMatrixWorld();
    const bounds = new THREE.Box3();
    expandCardBounds(bounds, card);
    frameBounds(bounds, 4);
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
    if (docked) {
      if (sampledGroups.length) applySampledView(sampledGroups, true);
      else {
        positionInstructionCamera();
        paintBands();
      }
    } else if (!initialized || followMemoryView) fit(frontView);
    memoryFocusDirty = true;
    dirty = true;
  }
  sizeViewport();
  const resize = new ResizeObserver(sizeViewport);
  resize.observe(host);
  controls.addEventListener("start", () => {
    followMemoryView = false;
  });
  controls.addEventListener("change", () => {
    memoryFocusDirty = true;
    dirty = true;
  });
  fitButton.onclick = () => {
    setSampledMode(false);
    followMemoryView = false;
    fit(false, true);
  };
  frontButton.onclick = () => {
    setSampledMode(false);
    followMemoryView = true;
    frontView = true;
    fit(true);
  };
  sampledButton.onclick = () => {
    setSampledMode(!showSampledInstructions);
    if (showSampledInstructions && latestTarget) update(latestTarget);
    else fit(frontView);
  };

  const view = new THREE.Vector3();
  function positionMappingLabels() {
    if (expanded || sampledGroups.length) {
      mappingLabels.visible = false;
      return;
    }
    camera.getWorldDirection(view);
    const quarterTurn = Math.PI / 2;
    mappingLabels.rotation.y =
      Math.round(Math.atan2(-view.x, -view.z) / quarterTurn) * quarterTurn;
    const pixelsPerUnit =
      (host.clientHeight * camera.zoom) / (camera.top - camera.bottom);
    // The face normal's projection bounds how much its text can be foreshortened.
    const facePixels =
      pixelsPerUnit * Math.max(Math.abs(view.x), Math.abs(view.z));
    mappingLabels.visible = towerSide * facePixels >= 36;
    if (!mappingLabels.visible) return;
    const maxWidth = `${Math.floor(towerSide * pixelsPerUnit - 8)}px`;
    for (const [index, { object, height }] of mappingCaptions.entries()) {
      object.visible = index !== memoryBand && height * facePixels >= 18;
      if (!object.visible) continue;
      object.scale.setScalar(1 / pixelsPerUnit);
      object.element.style.maxWidth = maxWidth;
    }
  }

  function paintTower(target: Target) {
    if (mapsEpoch === target.maps_captured_at) return;
    mapsEpoch = target.maps_captured_at;
    baseBands = layoutMemory(target.maps);
    if (sampledGroups.length) return;
    if (docked && !memory.hasMapping(baseBands)) clearMemoryFocus();
    memoryFocusDirty = true;
    if (expanded) {
      const index = baseBands.findIndex((band) =>
        sameMapping(band, expanded!.band),
      );
      if (index !== -1) {
        if (pendingInstructionView === undefined)
          pendingInstructionView = expanded;
        applyInstructionView();
        return;
      }
      clearMemoryFocus();
    }
    bands = baseBands;
    paintBands();
  }
  function paintBands() {
    clear(tower);
    const width =
      expanded || sampledGroups.length
        ? instructionWidth() / pixelsPerUnit()
        : towerSide;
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
    for (const object of [...addressLabels.children])
      addressLabels.remove(object);
    mappingLabels.clear();
    mappingCaptions = bands.map(({ map, y, height }) => {
      const caption = document.createElement("span");
      caption.className = "mapping-label";
      caption.textContent = mappingName(map.pathname);
      const object = new CSS3DObject(caption);
      object.visible = false;
      object.position.set(0, y + height / 2, towerEdge + 0.01);
      mappingLabels.add(object);
      return { object, height };
    });
    const low = bands[0],
      high = bands.at(-1);
    if (low && high) {
      for (const [address, height] of [
        [low.map.start, low.y + low.height],
        [high.map.end, high.y],
      ] as const) {
        const caption = document.createElement("span");
        caption.className = "address-bound";
        caption.textContent = address;
        const label = new CSS3DObject(caption);
        label.scale.setScalar(0.047);
        label.position.set(-towerEdge - 5.5, height, towerEdge);
        addressLabels.add(label);
      }
    }
    for (const [key, pulse] of pulses) {
      const y = addressHeight(bands, pulse.page);
      if (y === null) pulses.delete(key);
      else pulse.y = y;
    }
    if (pinned?.mapStart) {
      pinned = (tower.children[0]?.userData.boxes as Box[] | undefined)?.find(
        (box) => box.mapStart === pinned?.mapStart,
      );
      showPick(pinned);
    }
  }
  function placeCard(
    key: string,
    element: () => HTMLElement,
    pc: string | undefined,
  ) {
    let card = cards.get(key);
    if (!card) {
      const panel = element();
      const anchor = document.createElement("div");
      anchor.className = "thread-card-anchor";
      anchor.append(panel);
      const object = new CSS3DObject(anchor);
      object.scale.setScalar(0.038);
      annotations.add(object);
      card = { object, panel, pc };
      cards.set(key, card);
      if (docked) threadColumn.append(panel);
      cardResize.observe(panel);
      requestLayout();
    }
    card.pc = pc;
    return card.panel;
  }
  function dropCard(key: string, card: ThreadCard) {
    cardResize.unobserve(card.panel);
    annotations.remove(card.object);
    card.panel.remove();
    cards.delete(key);
    requestLayout();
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
    paintTower(target);
    memory.updateTarget(target.summary.identity, target.exited);
    const liveTids = new Set(threads.map(({ tid }) => tid));
    const sampled = showSampledInstructions
      ? sampledInstructions(baseBands, liveTids, target.live_samples)
      : undefined;
    sampledThreadPcs = sampled?.threadPcs ?? new Map();
    const liveCards = new Set<string>();
    const samples = new Map(target.live_samples.map((s) => [s.tid, s]));
    for (const t of threads) {
      const s = samples.get(t.tid);
      const frames = s?.call_stack ?? [];
      const pc = s?.registers.find((r) => r.role === "pc")?.value;
      const key = String(t.tid);
      liveCards.add(key);
      const card = placeCard(
        key,
        () => {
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
        },
        pc,
      );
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
          sampled?.errors.get(t.tid),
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
      if (!liveCards.has(key)) dropCard(key, card);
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
    if (!layoutDirty) paintConnectors();
    if (!initialized && (bands.length || threads.length)) {
      labels.render(annotations, camera);
      fit();
      initialized = true;
    }
    if (sampled) applySampledView(sampled.groups);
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
    if (sampledGroups.length || lastScene < lastObservation) return;
    let moved = false;
    for (const { tid, pc } of sample.pcs) {
      const card = cards.get(String(tid));
      if (!card || card.pc === pc) continue;
      card.pc = pc;
      moved = true;
    }
    if (moved && !layoutDirty) paintConnectors();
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

  function updateMemoryFocus() {
    memorySurface.visible = false;
    if (showSampledInstructions || !memoryAnchor || camera.zoom < 4) {
      memory.updateFocus(undefined);
      return;
    }
    pointRay(memoryAnchor.x, memoryAnchor.y);
    const hit = ray.intersectObjects(tower.children, false)[0];
    const index = hit?.instanceId;
    const band = index === undefined ? undefined : bands[index];
    const normal = hit?.face?.normal;
    if (!band || !normal || normal.y !== 0) {
      memory.updateFocus(undefined);
      return;
    }
    const rect = renderer.domElement.getBoundingClientRect();
    const pixelsPerUnit =
      (rect.height * camera.zoom) / (camera.top - camera.bottom);
    const facePixels =
      pixelsPerUnit * Math.abs(normal.dot(camera.getWorldDirection(view)));
    if (towerSide * facePixels < 160 || band.height * facePixels < 120) {
      memory.updateFocus(undefined);
      return;
    }
    const width = Math.floor(
      Math.min(towerSide * pixelsPerUnit - 12, rect.width - 24, 620),
    );
    const height = Math.floor(
      Math.min(band.height * pixelsPerUnit - 12, rect.height - 24, 340),
    );
    const size = memorySurface.element.style;
    size.width = `${width}px`;
    size.height = `${height}px`;

    // Keep the center near the zoom point while keeping the rectangle on its mapping.
    const screenX = THREE.MathUtils.clamp(
      memoryAnchor.x,
      rect.left + width / 2 + 8,
      rect.right - width / 2 - 8,
    );
    const screenY = THREE.MathUtils.clamp(
      memoryAnchor.y,
      rect.top + height / 2 + 8,
      rect.bottom - height / 2 - 8,
    );
    const plane = new THREE.Plane().setFromNormalAndCoplanarPoint(
      normal,
      hit.point,
    );
    pointRay(screenX, screenY);
    const center =
      ray.ray.intersectPlane(plane, new THREE.Vector3()) ?? hit.point.clone();
    const across = normal.x ? "z" : "x";
    const halfWidth = width / (2 * pixelsPerUnit);
    const halfHeight = height / (2 * pixelsPerUnit);
    center[across] = THREE.MathUtils.clamp(
      center[across],
      -towerEdge + halfWidth,
      towerEdge - halfWidth,
    );
    center.y = THREE.MathUtils.clamp(
      center.y,
      band.y + halfHeight,
      band.y + band.height - halfHeight,
    );
    memorySurface.position.copy(center);
    memorySurface.lookAt(memorySurface.position.clone().add(normal));
    memorySurface.scale.setScalar(1 / pixelsPerUnit);
    memorySurface.visible = true;

    const address = addressAtHeight(band, hit.point.y);
    let pc: bigint | undefined;
    if (band.map.executable) {
      for (const card of cards.values()) {
        const current = parseAddress(card.pc);
        if (
          current !== null &&
          current >= band.start &&
          current <= address &&
          address - current < 256n &&
          (pc === undefined || current > pc)
        )
          pc = current;
      }
    }
    memory.updateFocus(band, address, pc);
    return index;
  }

  function anchorMemory(event: WheelEvent) {
    if (expanded) return;
    memoryAnchor = new THREE.Vector2(event.clientX, event.clientY);
    memoryFocusDirty = true;
    dirty = true;
  }
  const touches = new Map<number, THREE.Vector2>();
  function trackTouch(event: PointerEvent) {
    if (expanded || event.pointerType !== "touch") return;
    touches.set(
      event.pointerId,
      new THREE.Vector2(event.clientX, event.clientY),
    );
    if (touches.size !== 2) return;
    const [first, second] = touches.values();
    memoryAnchor = first.clone().lerp(second, 0.5);
    memoryFocusDirty = true;
    dirty = true;
  }
  function forgetTouch(event: PointerEvent) {
    touches.delete(event.pointerId);
  }
  const canvas = renderer.domElement;
  canvas.addEventListener("wheel", anchorMemory, {
    capture: true,
    passive: true,
  });
  canvas.addEventListener("pointerdown", trackTouch, true);
  canvas.addEventListener("pointermove", trackTouch, true);
  canvas.addEventListener("pointerup", forgetTouch, true);
  canvas.addEventListener("pointercancel", forgetTouch, true);
  canvas.addEventListener("lostpointercapture", forgetTouch, true);

  function pixelsPerUnit() {
    return (host.clientHeight * camera.zoom) / (camera.top - camera.bottom);
  }
  function instructionWidth() {
    return Math.max(1, host.clientWidth * 0.57 - 20);
  }
  function positionInstructionCamera() {
    const y = camera.position.y;
    const x =
      (host.clientWidth - instructionWidth() - 20) / (2 * pixelsPerUnit());
    camera.position.set(x, y, 150);
    controls.target.set(x, y, 0);
    camera.lookAt(controls.target);
    camera.updateMatrixWorld();
  }
  function moveInstructionCamera(y: number) {
    if (sampledGroups.length) {
      const first = addressHeight(bands, sampledGroups[0].pc, true)!;
      const lastGroup = sampledGroups.at(-1)!;
      const last =
        addressHeight(bands, lastGroup.pc, true)! -
        (lastGroup.rows.length - 0.5) * instructionHeight;
      const max = first - sampledRowOffset();
      const min = Math.min(
        max,
        last + camera.top / camera.zoom - 40 / pixelsPerUnit(),
      );
      camera.position.y = THREE.MathUtils.clamp(y, min, max);
      positionInstructionCamera();
      dirty = true;
      return;
    }
    const band = bands.find((item) => item.parts);
    if (!band || !expanded) return;
    const first = addressHeight(bands, expanded.rows[0].start, true)!;
    const last = addressHeight(bands, expanded.rows.at(-1)!.start, true)!;
    scrollEdge = y < camera.position.y ? "after" : "before";
    prefetchArmed = true;
    camera.position.y = THREE.MathUtils.clamp(
      y,
      last - instructionHeight * 4,
      first + instructionHeight * 4,
    );
    positionInstructionCamera();
    dirty = true;
  }

  function setDocked(next: boolean) {
    if (docked === next) return;
    docked = next;
    controls.enabled = !next;
    host.classList.toggle("instructions-expanded", next);
    if (next) {
      followMemoryView = false;
      annotations.remove(memorySurface);
      host.append(memory.element);
      for (const { panel } of cards.values()) threadColumn.append(panel);
    } else {
      annotations.add(memorySurface);
      for (const { object, panel } of cards.values())
        object.element.append(panel);
      requestLayout();
    }
  }

  function clearInstructionRows() {
    instructionLayer.clear();
    visibleRows.clear();
    connectors.replaceChildren();
  }

  function setSampledMode(next: boolean) {
    if (showSampledInstructions === next) return;
    showSampledInstructions = next;
    sampledButton.setAttribute("aria-pressed", String(next));
    clearMemoryFocus();
    if (sampledGroups.length) applySampledView([]);
  }

  function sampledRowOffset() {
    return (host.clientHeight / 2 - 78) / pixelsPerUnit();
  }

  function applySampledView(
    groups: readonly SampledInstructionGroup[],
    resize = false,
  ) {
    if (!groups.length) {
      if (!sampledGroups.length) return;
      sampledGroups = [];
      laidOutSampledBands = undefined;
      setDocked(false);
      clearInstructionRows();
      bands = baseBands;
      paintBands();
      if (showSampledInstructions) fit(frontView);
      return;
    }
    if (
      !resize &&
      laidOutSampledBands === baseBands &&
      sameSampledInstructions(sampledGroups, groups)
    )
      return;
    const oldCenter = camera.position.y;
    const wasSampled = sampledGroups.length > 0;
    // Preserve the address near the top of the reading area as blocks elsewhere
    // appear, disappear, or change height.
    const anchorY = oldCenter + sampledRowOffset();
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
    if (!wasSampled) {
      clearMemoryFocus();
      pendingInstructionView = undefined;
      camera.zoom = 1;
      camera.updateProjectionMatrix();
      setDocked(true);
    }
    sampledGroups = groups;
    laidOutSampledBands = baseBands;
    instructionHeight = 22 / pixelsPerUnit();
    bands = expandSampledMemory(baseBands, groups, instructionHeight);
    const nextAnchor =
      anchor === undefined ? null : addressHeight(bands, anchor, true);
    const main =
      latestTarget && sampledThreadPcs.get(latestTarget.summary.identity.pid);
    const firstPc = groups.find(({ pc }) => pc === main)?.pc ?? groups[0].pc;
    const y =
      anchorHeight !== null && nextAnchor !== null
        ? oldCenter + nextAnchor - anchorHeight
        : wasSampled
          ? oldCenter
          : addressHeight(bands, firstPc, true)! - sampledRowOffset();
    moveInstructionCamera(y);
    paintBands();
    paintConnectors();
  }

  function applyInstructionView() {
    const next = pendingInstructionView;
    pendingInstructionView = undefined;
    if (!next && !docked) return;
    const oldBand = bands.find((band) => band.parts);
    const oldCenter = camera.position.y;
    const anchor = oldBand && addressAtHeight(oldBand, oldCenter);
    const oldHeight =
      anchor === undefined ? null : addressHeight(bands, anchor);
    const index = next
      ? baseBands.findIndex((band) => sameMapping(band, next.band))
      : -1;
    if (!next || index === -1) {
      expanded = null;
      if (!memory.isOpen() || next) setDocked(false);
      clearInstructionRows();
      bands = baseBands;
      const height = anchor === undefined ? null : addressHeight(bands, anchor);
      if (height !== null) {
        camera.position.y = height;
        controls.target.y = height;
        camera.updateMatrixWorld();
      }
      memoryFocusDirty = false;
      paintBands();
      return;
    }
    if (!expanded) {
      instructionHeight = 22 / pixelsPerUnit();
      scrollEdge = "after";
      prefetchArmed = true;
    }
    setDocked(true);
    expanded = next;
    bands = expandMemory(baseBands, index, next.rows, instructionHeight);
    const height = anchor === undefined ? null : addressHeight(bands, anchor);
    camera.position.y =
      height !== null && oldHeight !== null
        ? oldCenter + height - oldHeight
        : addressHeight(bands, next.rows[0].start, true)! -
          instructionHeight * 4;
    positionInstructionCamera();
    memoryFocusDirty = false;
    paintBands();
    paintConnectors();
  }

  function paintInstructionView() {
    const ppu = pixelsPerUnit();
    const top = camera.position.y + camera.top / camera.zoom;
    const bottom = camera.position.y + camera.bottom / camera.zoom;
    const pcs = new Set(
      Array.from(cards.values(), ({ pc }) => parseAddress(pc)),
    );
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
      row.classList.toggle(
        "instruction-current",
        pc === undefined
          ? Boolean(part.instruction && pcs.has(part.start))
          : pc === part.start,
      );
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
    if (expanded) {
      const first = addressHeight(bands, expanded.rows[0].start, true)!;
      const last = addressHeight(bands, expanded.rows.at(-1)!.start, true)!;
      const nearEdge =
        scrollEdge === "after"
          ? bottom <= last + 8 * instructionHeight
          : top >= first - 8 * instructionHeight;
      if (prefetchArmed && nearEdge && !memory.busy()) {
        prefetchArmed = false;
        void memory.extend(scrollEdge);
      }
    }

    const viewport = host.getBoundingClientRect();
    const sidebar = threadColumn.getBoundingClientRect();
    const lines: HTMLElement[] = [];
    for (const [tid, { panel, pc }] of cards) {
      const at = sampledGroups.length ? sampledThreadPcs.get(Number(tid)) : pc;
      if (typeof at === "bigint" && !rangeAt(bands, at)?.sampledPcs?.has(at))
        continue;
      const y = addressHeight(bands, at, true);
      if (y === null || y > top || y < bottom) continue;
      const target = panel.getBoundingClientRect();
      const endY = target.top + 12;
      if (endY < sidebar.top || endY > sidebar.bottom) continue;
      const startX = width + 10;
      const startY = (top - y) * ppu;
      const dx = target.left - viewport.left - startX;
      const dy = endY - viewport.top - startY;
      const line = document.createElement("span");
      line.dataset.tid = tid;
      line.dataset.pc = typeof at === "bigint" ? `0x${at.toString(16)}` : at;
      line.style.left = `${startX}px`;
      line.style.top = `${startY}px`;
      line.style.width = `${Math.hypot(dx, dy)}px`;
      line.style.transform = `rotate(${Math.atan2(dy, dx)}rad)`;
      lines.push(line);
    }
    connectors.replaceChildren(...lines);
  }

  function wheelInstructions(event: WheelEvent) {
    if (
      (!expanded && !sampledGroups.length) ||
      !(event.target instanceof Element) ||
      event.target.closest(".instruction-threads, #memory-window, .scene-tools")
    )
      return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (event.ctrlKey && event.deltaY > 0) {
      setSampledMode(false);
      fit(true);
      return;
    }
    const unit =
      event.deltaMode === 1
        ? 16
        : event.deltaMode === 2
          ? host.clientHeight
          : 1;
    moveInstructionCamera(
      camera.position.y - (event.deltaY * unit) / pixelsPerUnit(),
    );
  }

  function keyInstructions(event: KeyboardEvent) {
    if (docked && event.key === "Escape") {
      setSampledMode(false);
      fit(true);
    }
    if ((!expanded && !sampledGroups.length) || event.target !== host) return;
    const step = { ArrowUp: -1, ArrowDown: 1, PageUp: -20, PageDown: 20 }[
      event.key
    ];
    if (step === undefined) return;
    event.preventDefault();
    moveInstructionCamera(camera.position.y - step * instructionHeight);
  }

  let instructionTouchY: number | undefined;
  function startInstructionTouch(event: TouchEvent) {
    instructionTouchY =
      (expanded || sampledGroups.length) &&
      event.touches.length === 1 &&
      (event.target === canvas ||
        (event.target instanceof Element &&
          event.target.matches(".instruction-row")))
        ? event.touches[0].clientY
        : undefined;
  }
  function moveInstructionTouch(event: TouchEvent) {
    if (
      (!expanded && !sampledGroups.length) ||
      instructionTouchY === undefined ||
      event.touches.length !== 1
    )
      return;
    event.preventDefault();
    const y = event.touches[0].clientY;
    moveInstructionCamera(
      camera.position.y + (y - instructionTouchY) / pixelsPerUnit(),
    );
    instructionTouchY = y;
  }
  host.tabIndex = 0;
  host.addEventListener("wheel", wheelInstructions, {
    capture: true,
    passive: false,
  });
  host.addEventListener("keydown", keyInstructions);
  host.addEventListener("touchstart", startInstructionTouch);
  host.addEventListener("touchmove", moveInstructionTouch, { passive: false });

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
  let downX = 0,
    downY = 0;
  const down = (e: PointerEvent) => {
    downX = e.clientX;
    downY = e.clientY;
  };
  const up = (e: PointerEvent) => {
    if (
      Math.hypot(e.clientX - downX, e.clientY - downY) < 5 &&
      e.target === renderer.domElement
    ) {
      const item = hit(e);
      pinned = item;
      showPick(pinned);
      if (item?.tid !== undefined) focus(item.tid);
    }
  };
  const move = (e: PointerEvent) => {
    const b =
      e.target === renderer.domElement && !e.buttons ? hit(e) : undefined;
    showPick(b ?? pinned);
  };
  const leave = () => showPick(pinned);
  host.addEventListener("pointerleave", leave);
  host.addEventListener("pointerdown", down);
  host.addEventListener("pointerup", up);
  host.addEventListener("pointermove", move);
  renderer.setAnimationLoop(() => {
    if (!dirty && !pulses.size && !pulseMesh.count) return;
    if (!sampledGroups.length && pendingInstructionView !== undefined)
      applyInstructionView();
    if (layoutDirty) layoutCards();
    const now = performance.now(),
      visible: FaultPulse[] = [];
    const widthScale =
      expanded || sampledGroups.length
        ? instructionWidth() / (pixelsPerUnit() * towerSide)
        : 1;
    const matrix = new THREE.Matrix4().makeScale(
        2.4 * widthScale,
        expanded || sampledGroups.length ? instructionHeight / 4 : 0.3,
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
    if ((expanded || sampledGroups.length) && dirty) paintInstructionView();
    if (!docked && memoryFocusDirty) {
      memoryBand = updateMemoryFocus();
      memoryFocusDirty = false;
    }
    if (dirty) positionMappingLabels();
    labels.render(annotations, camera);
    dirty = false;
  });
  function reset() {
    if (sampledGroups.length) applySampledView([]);
    clearMemoryFocus();
    latestTarget = undefined;
    sampledThreadPcs.clear();
    touches.clear();
    pulses.clear();
    lastObservation = lastScene = -1;
    initialized = false;
    frontView = false;
    followMemoryView = true;
    mapsEpoch = undefined;
    pinned = undefined;
    showPick(undefined);
    bands = baseBands = [];
    for (const object of [...addressLabels.children])
      addressLabels.remove(object);
    mappingLabels.clear();
    mappingCaptions = [];
    clear(tower);
    clear(actors);
    for (const [key, s] of cards) dropCard(key, s);
    dirty = true;
  }
  return {
    update,
    updateActivity,
    reset,
    dispose() {
      reset();
      memory.dispose();
      annotations.remove(memorySurface);
      host.append(memory.element);
      threadColumn.remove();
      connectors.remove();
      host.removeEventListener("wheel", wheelInstructions, true);
      host.removeEventListener("keydown", keyInstructions);
      host.removeEventListener("touchstart", startInstructionTouch);
      host.removeEventListener("touchmove", moveInstructionTouch);
      canvas.removeEventListener("wheel", anchorMemory, true);
      canvas.removeEventListener("pointerdown", trackTouch, true);
      canvas.removeEventListener("pointermove", trackTouch, true);
      canvas.removeEventListener("pointerup", forgetTouch, true);
      canvas.removeEventListener("pointercancel", forgetTouch, true);
      canvas.removeEventListener("lostpointercapture", forgetTouch, true);
      renderer.setAnimationLoop(null);
      resize.disconnect();
      controls.dispose();
      cardResize.disconnect();
      pulseMesh.dispose();
      pulseMaterial.dispose();
      geometry.dispose();
      material.dispose();
      renderer.dispose();
      renderer.domElement.remove();
      labels.domElement.remove();
      host.removeEventListener("pointerdown", down);
      host.removeEventListener("pointerup", up);
      host.removeEventListener("pointermove", move);
      fitButton.onclick = null;
      frontButton.onclick = null;
      sampledButton.onclick = null;
      host.removeEventListener("pointerleave", leave);
    },
  };
}
