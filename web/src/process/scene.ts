// The floor, thread PCs and page pulses share a compressed virtual-address axis.
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import {
  CSS3DObject,
  CSS3DRenderer,
  CSS3DSprite,
} from "three/addons/renderers/CSS3DRenderer.js";
import type {
  PageFaultBatch,
  ProcessSceneSample,
  Target,
} from "../shared/api-types.js";
import {
  faultPulse,
  floorPosition,
  layoutFloor,
  type FloorBand,
} from "./address-space.js";

const laneWidth = 6;
const laneGap = 4;
const laneSpacing = laneWidth + laneGap;
const threadCardHeight = 4.5;
const cardGap = 0.8;
const overviewDirection = new THREE.Vector3(-0.35, 0.8, 1);
const layoutView = new THREE.Quaternion()
  .setFromRotationMatrix(
    new THREE.Matrix4().lookAt(
      overviewDirection,
      new THREE.Vector3(),
      THREE.Object3D.DEFAULT_UP,
    ),
  )
  .invert();
const palette = {
  code: 0x347278,
  data: 0x354968,
  heap: 0x52604b,
  stack: 0x655270,
  read: 0x304451,
};
interface Box {
  center: THREE.Vector3;
  size: THREE.Vector3;
  color: number;
  title: string;
  tid?: number;
}
interface ThreadCard {
  object: CSS3DObject;
  panel: HTMLElement;
  pc: number | null;
}

export function createProcessScene(host: HTMLElement) {
  const renderer = new THREE.WebGLRenderer({ antialias: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  const world = new THREE.Scene();
  world.background = new THREE.Color(0x0b131b);
  const camera = new THREE.OrthographicCamera(-60, 60, 40, -40, 0.05, 20000);
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.maxPolarAngle = Math.PI * 0.485;
  controls.minZoom = 0.05;
  controls.maxZoom = 180;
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
  const floor = new THREE.Group(),
    actors = new THREE.Group(),
    annotations = new THREE.Scene();
  world.add(floor, actors);
  const lanes = new Map<number, number>();
  const floorLabels = new THREE.Group();
  annotations.add(floorLabels);
  const cards = new Map<string, ThreadCard>();
  const pulses = new Map<
    string,
    { box: Box; end: number; observedAt: number }
  >();
  const pulseMaterial = new THREE.MeshBasicMaterial();
  const pulseMesh = new THREE.InstancedMesh(geometry, pulseMaterial, 2048);
  pulseMesh.count = 0;
  pulseMesh.frustumCulled = false;
  world.add(pulseMesh);
  let bands: FloorBand[] = [],
    floorEpoch: number | null | undefined,
    floorLanes: number[] = [];

  const floorEdge = () =>
    (floorLanes.at(-1) ?? 0) * laneSpacing + laneWidth / 2;
  let initialized = false,
    dirty = true,
    layoutDirty = true,
    lastObservation = -1,
    lastScene = -1;

  const pick = host.querySelector<HTMLElement>("#pick")!;
  const status = host.querySelector<HTMLElement>("#scene-status")!;
  const fitButton = host.querySelector<HTMLButtonElement>("#fit")!;
  const topButton = host.querySelector<HTMLButtonElement>("#top")!;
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
  function connectorPoints({ object, pc }: ThreadCard) {
    if (pc === null) return [];
    const { x, y, z } = object.position;
    const floor = vec(pc, 0.02, z);
    const card = vec(x, y, z);
    return x === pc
      ? [floor, card]
      : [floor, vec(pc, y / 3, z), vec(x, (2 * y) / 3, z), card];
  }
  function requestLayout() {
    layoutDirty = true;
    dirty = true;
  }
  const cardResize = new ResizeObserver(requestLayout);
  function layoutCards() {
    const horizontal = vec(1, 0, 0).applyQuaternion(layoutView);
    const rise = vec(0, 1, 0).applyQuaternion(layoutView).y;
    // Undo the slope of world X in the fixed overview so a sideways move preserves the vertical span.
    const slope = horizontal.y / horizontal.x;
    const placed: {
      left: number;
      right: number;
      bottom: number;
      top: number;
    }[] = [];
    for (const card of cards.values()) {
      const { position } = card.object;
      position.x = card.pc ?? -51;
      const base = position.clone().applyQuaternion(layoutView);
      const { halfWidth, height } = cardSize(card);
      const halfSpan = halfWidth * horizontal.x;
      const bottom = base.y - slope * base.x;
      const top = bottom + height * rise;
      const blocked = placed
        .filter(
          (other) =>
            bottom < other.top + cardGap && top > other.bottom - cardGap,
        )
        .map(({ left, right }) => ({
          left: left - halfSpan - cardGap,
          right: right + halfSpan + cardGap,
        }))
        .sort((a, b) => a.left - b.left);
      let center = base.x;
      let left = -Infinity;
      let right = -Infinity;
      // Merge overlapping intervals and move to the nearest edge of the one blocking the PC.
      for (const interval of blocked) {
        if (interval.left >= right) {
          if (left < center && center < right) break;
          left = interval.left;
        }
        right = Math.max(right, interval.right);
      }
      if (left < center && center < right)
        center = center - left < right - center ? left : right;
      position.x += (center - base.x) / horizontal.x;
      placed.push({
        left: center - halfSpan,
        right: center + halfSpan,
        bottom,
        top,
      });
    }
    layoutDirty = false;
    paintConnectors();
  }

  function paintConnectors() {
    clear(actors);
    const lines: number[] = [];
    for (const card of cards.values()) {
      const { z } = card.object.position;
      lines.push(-49, 0.06, z, 48, 0.06, z);
      const points = connectorPoints(card);
      for (let i = 1; i < points.length; i++)
        lines.push(...points[i - 1].toArray(), ...points[i].toArray());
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
    for (const point of connectorPoints(card))
      bounds.expandByPoint(camera.worldToLocal(point));
  }
  function frameBounds(bounds: THREE.Box3, maxZoom = Infinity) {
    const extent = bounds.getSize(new THREE.Vector3());
    const midpoint = bounds.getCenter(new THREE.Vector3());
    const shift = vec(midpoint.x, midpoint.y, 0).applyQuaternion(
      camera.quaternion,
    );
    controls.target.add(shift);
    camera.position.add(shift);
    camera.zoom = Math.min(
      maxZoom,
      (0.9 * (camera.right - camera.left)) / extent.x,
      (0.9 * (camera.top - camera.bottom)) / extent.y,
    );
    camera.updateProjectionMatrix();
    controls.update();
    dirty = true;
  }
  function fit(top = false) {
    if (layoutDirty) layoutCards();
    const near = floorEdge();
    controls.target.set(0, 0, (near - laneWidth / 2) / 2);
    const distance = Math.max(150, near + laneWidth / 2);
    camera.position
      .copy(controls.target)
      .add(
        top
          ? vec(0, distance, 0.01)
          : overviewDirection.clone().multiplyScalar(distance),
      );
    camera.lookAt(controls.target);
    camera.updateMatrixWorld();
    const bounds = new THREE.Box3();
    for (const x of [-53, 53])
      for (const z of [-laneWidth / 2, near + 7])
        bounds.expandByPoint(camera.worldToLocal(vec(x, 0, z)));
    for (const card of cards.values()) expandCardBounds(bounds, card);
    frameBounds(bounds);
  }
  function focus(tid: number) {
    const card = cards.get(String(tid));
    if (!card) return;
    if (layoutDirty) layoutCards();
    const direction = vec(-12, 40, 145);
    controls.target.copy(card.object.position);
    camera.position.copy(controls.target).add(direction);
    camera.lookAt(controls.target);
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
    if (!initialized) fit();
    dirty = true;
  }
  sizeViewport();
  const resize = new ResizeObserver(sizeViewport);
  resize.observe(host);
  controls.addEventListener("change", () => {
    dirty = true;
  });
  fitButton.onclick = () => fit();
  topButton.onclick = () => fit(true);

  function paintFloor(target: Target, used: ReadonlySet<number>) {
    const occupied = used.size ? [...used].sort((a, b) => a - b) : [0];
    const mapsChanged = floorEpoch !== target.maps_captured_at;
    if (
      !mapsChanged &&
      floorLanes.length === occupied.length &&
      floorLanes.every((lane, i) => lane === occupied[i])
    )
      return;
    if (mapsChanged || !floorLanes.length) {
      floorEpoch = target.maps_captured_at;
      bands = layoutFloor(target.maps);
      pulses.clear();
    }
    floorLanes = occupied;
    for (const obj of [...floorLabels.children]) floorLabels.remove(obj);
    const near = floorEdge();
    let previous = -Infinity;
    let lastObject = "";
    const ticks: number[] = [];
    for (const b of bands) {
      const path = b.map.pathname || "[anonymous]";
      if (b.left - previous < 18 || path === lastObject) continue;
      previous = b.left;
      lastObject = path;
      ticks.push(b.left, 0.02, near, b.left, 0.02, near + 1.4);
      const caption = document.createElement("div");
      caption.className = "floor-caption";
      const name = document.createElement("strong");
      name.textContent = path.split("/").pop() || path;
      const addr = document.createElement("span");
      addr.textContent = "0x" + b.start.toString(16);
      caption.append(name, addr);
      const label = new CSS3DSprite(caption);
      label.scale.setScalar(0.065);
      label.position.set(b.left + 3, 0, near + 3.2);
      floorLabels.add(label);
    }
    clear(floor);
    const ticksGeometry = new THREE.BufferGeometry();
    ticksGeometry.setAttribute(
      "position",
      new THREE.Float32BufferAttribute(ticks, 3),
    );
    floor.add(
      new THREE.LineSegments(
        ticksGeometry,
        new THREE.LineBasicMaterial({ color: 0x6b8b9e }),
      ),
    );
    batch(
      floor,
      bands.flatMap((b) => {
        const color = b.map.executable
          ? palette.code
          : b.map.pathname === "[heap]"
            ? palette.heap
            : b.map.pathname?.startsWith("[stack")
              ? palette.stack
              : b.map.writable
                ? palette.data
                : palette.read;
        const title = `${b.map.pathname || "[anonymous]"} · ${b.map.start}–${b.map.end}`;
        const size = vec(b.width * 0.985, 0.5, laneWidth);
        return floorLanes.map((lane) => ({
          center: vec(b.left + b.width / 2, -0.25, lane * laneSpacing),
          size,
          color,
          title,
        }));
      }),
    );
  }
  function placeCard(
    key: string,
    element: () => HTMLElement,
    pc: number | null,
    lane: number,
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
    }
    card.pc = pc;
    card.object.position.set(pc ?? -51, threadCardHeight, lane);
    return card.panel;
  }
  function dropCard(key: string, card: ThreadCard) {
    cardResize.unobserve(card.panel);
    annotations.remove(card.object);
    cards.delete(key);
  }
  function update(target: Target) {
    const threads = target.observation?.threads ?? [];
    const active = new Set(threads.map((t) => t.tid));
    for (const tid of lanes.keys()) if (!active.has(tid)) lanes.delete(tid);
    const used = new Set(lanes.values());
    let next = 0;
    for (const t of threads)
      if (!lanes.has(t.tid)) {
        while (used.has(next)) next++;
        lanes.set(t.tid, next);
        used.add(next++);
      }
    paintFloor(target, used);
    const liveCards = new Set<string>();
    const samples = new Map(target.live_samples.map((s) => [s.tid, s]));
    for (const t of threads) {
      const z = lanes.get(t.tid)! * laneSpacing,
        s = samples.get(t.tid);
      const frames = s?.call_stack ?? [];
      const pc = s?.registers.find((r) => r.role === "pc")?.value;
      const x = floorPosition(bands, pc);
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
        x,
        z,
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
    requestLayout();
    if (!initialized && threads.length) {
      labels.render(annotations, camera);
      fit();
      initialized = true;
    }
  }

  function paintFaults(faults: PageFaultBatch | undefined, timestamp: number) {
    const now = performance.now();
    for (const f of faults?.pages ?? []) {
      const key = `${f.tid}/${f.page}/${f.major}`;
      const prior = pulses.get(key);
      if (prior && prior.observedAt >= f.observed_at) continue;
      const pulse = faultPulse(f, bands, lanes, timestamp);
      if (!pulse) continue;
      pulses.set(key, {
        observedAt: f.observed_at,
        end: now + pulse.remaining,
        box: {
          tid: f.tid,
          center: vec(pulse.x, 0.12, pulse.lane * laneSpacing),
          size: vec(0.28, 0.22, 3),
          color: pulse.color,
          title: pulse.title,
        },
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
      const position = floorPosition(bands, pc);
      if (!card || card.pc === position) continue;
      card.pc = position;
      moved = true;
    }
    if (moved && !layoutDirty) paintConnectors();
  }

  const ray = new THREE.Raycaster();
  function hit(event: PointerEvent) {
    const r = host.getBoundingClientRect();
    ray.setFromCamera(
      new THREE.Vector2(
        (2 * (event.clientX - r.left)) / r.width - 1,
        1 - (2 * (event.clientY - r.top)) / r.height,
      ),
      camera,
    );
    const first = ray
      .intersectObjects([...floor.children, pulseMesh], false)
      .find((h) => h.instanceId !== undefined);
    return first?.object.userData.boxes[first.instanceId!] as Box | undefined;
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
      const b = hit(e);
      if (b?.tid !== undefined) focus(b.tid);
    }
  };
  const move = (e: PointerEvent) => {
    const b =
      e.target === renderer.domElement && !e.buttons ? hit(e) : undefined;
    pick.hidden = !b;
    if (b) pick.textContent = b.title;
  };
  host.addEventListener("pointerdown", down);
  host.addEventListener("pointerup", up);
  host.addEventListener("pointermove", move);
  renderer.setAnimationLoop(() => {
    if (!dirty && !pulses.size && !pulseMesh.count) return;
    if (layoutDirty) layoutCards();
    const now = performance.now(),
      boxes: Box[] = [];
    const matrix = new THREE.Matrix4(),
      color = new THREE.Color(),
      rotation = new THREE.Quaternion();
    for (const [key, p] of pulses) {
      if (p.end <= now || !lanes.has(p.box.tid!)) {
        pulses.delete(key);
        continue;
      }
      if (boxes.length >= pulseMesh.instanceMatrix.count) {
        pulses.delete(key);
        continue;
      }
      pulseMesh.setMatrixAt(
        boxes.length,
        matrix.compose(p.box.center, rotation, p.box.size),
      );
      pulseMesh.setColorAt(
        boxes.length,
        color
          .setHex(p.box.color)
          .multiplyScalar(Math.min(1, (p.end - now) / 700)),
      );
      boxes.push(p.box);
    }
    pulseMesh.count = boxes.length;
    pulseMesh.userData.boxes = boxes;
    pulseMesh.instanceMatrix.needsUpdate = true;
    if (pulseMesh.instanceColor) pulseMesh.instanceColor.needsUpdate = true;
    pulseMesh.boundingSphere = null;
    renderer.render(world, camera);
    labels.render(annotations, camera);
    dirty = false;
  });
  function reset() {
    lanes.clear();
    pulses.clear();
    lastObservation = lastScene = -1;
    initialized = false;
    floorEpoch = undefined;
    floorLanes = [];
    bands = [];
    floorLabels.clear();
    clear(floor);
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
      topButton.onclick = null;
    },
  };
}
