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
import { regionColor } from "../shared/memory-layout.js";
import {
  addressHeight,
  faultPulse,
  layoutMemory,
  mappingDescription,
  mappingName,
  towerHeight,
  type MemoryBand,
} from "./address-space.js";
import { createMemoryWindow, type ReadMemoryWindow } from "./memory-window.js";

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
  pc: number | null;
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
  const memory = createMemoryWindow(host, readMemory);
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
  let memoryBand: number | undefined;
  const cards = new Map<string, ThreadCard>();
  const pulses = new Map<string, FaultPulse>();
  const pulseMaterial = new THREE.MeshBasicMaterial();
  const pulseMesh = new THREE.InstancedMesh(geometry, pulseMaterial, 2048);
  pulseMesh.count = 0;
  pulseMesh.frustumCulled = false;
  world.add(pulseMesh);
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
    for (const { object, pc } of cards.values()) {
      if (pc === null) continue;
      lines.push(towerEdge, pc, towerEdge + 0.03, ...object.position.toArray());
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
    if (!initialized || followMemoryView) fit(frontView);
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
    followMemoryView = false;
    fit(false, true);
  };
  frontButton.onclick = () => {
    followMemoryView = true;
    frontView = true;
    fit(true);
  };

  const view = new THREE.Vector3();
  function positionMappingLabels() {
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
    bands = layoutMemory(target.maps);
    memoryFocusDirty = true;
    clear(tower);
    batch(
      tower,
      bands.map((band) => ({
        center: vec(0, band.y + band.height / 2, 0),
        size: vec(towerSide, band.height, towerSide),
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
        [low.map.start, 0],
        [high.map.end, high.y + high.height],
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
    pc: number | null,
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
      cardResize.observe(panel);
      requestLayout();
    }
    card.pc = pc;
    return card.panel;
  }
  function dropCard(key: string, card: ThreadCard) {
    cardResize.unobserve(card.panel);
    annotations.remove(card.object);
    cards.delete(key);
    requestLayout();
  }
  function update(target: Target) {
    const threads = target.observation?.threads ?? [];
    paintTower(target);
    memory.updateTarget(target.summary.identity, target.exited);
    const liveCards = new Set<string>();
    const samples = new Map(target.live_samples.map((s) => [s.tid, s]));
    for (const t of threads) {
      const s = samples.get(t.tid);
      const frames = s?.call_stack ?? [];
      const pc = s?.registers.find((r) => r.role === "pc")?.value;
      const height = addressHeight(bands, pc);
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
        height,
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
    if (lastScene < lastObservation) return;
    let moved = false;
    for (const { tid, pc } of sample.pcs) {
      const card = cards.get(String(tid));
      const position = addressHeight(bands, pc);
      if (!card || card.pc === position) continue;
      card.pc = position;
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
    if (!memoryAnchor || camera.zoom < 4) {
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

    const fraction = Math.max(
      0,
      Math.min(1, (hit.point.y - band.y) / band.height),
    );
    const scale = 2 ** 53;
    const offset =
      (BigInt(Math.floor(fraction * scale)) * (band.end - band.start)) /
      BigInt(scale);
    const address = band.start + offset;
    memory.updateFocus(band, address < band.end ? address : band.end - 1n);
    return index;
  }

  function anchorMemory(event: WheelEvent) {
    memoryAnchor = new THREE.Vector2(event.clientX, event.clientY);
    memoryFocusDirty = true;
    dirty = true;
  }
  const touches = new Map<number, THREE.Vector2>();
  function trackTouch(event: PointerEvent) {
    if (event.pointerType !== "touch") return;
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
    if (layoutDirty) layoutCards();
    const now = performance.now(),
      visible: FaultPulse[] = [];
    const matrix = new THREE.Matrix4().makeScale(2.4, 0.3, 0.2),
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
        matrix.setPosition(pulse.major ? 1.3 : -1.3, pulse.y, towerEdge + 0.12),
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
    if (memoryFocusDirty) {
      memoryBand = updateMemoryFocus();
      memoryFocusDirty = false;
    }
    if (dirty) positionMappingLabels();
    labels.render(annotations, camera);
    dirty = false;
  });
  function reset() {
    clearMemoryFocus();
    touches.clear();
    pulses.clear();
    lastObservation = lastScene = -1;
    initialized = false;
    frontView = false;
    followMemoryView = true;
    mapsEpoch = undefined;
    pinned = undefined;
    showPick(undefined);
    bands = [];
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
      host.removeEventListener("pointerleave", leave);
    },
  };
}
