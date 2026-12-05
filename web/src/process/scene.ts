// The floor, sampled frames and page pulses share a compressed virtual-address axis.
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import {
  CSS3DRenderer,
  CSS3DSprite,
} from "three/addons/renderers/CSS3DRenderer.js";
import type { Target } from "../shared/api-types.js";
import {
  faultPulse,
  floorPosition,
  layoutFloor,
  type FloorBand,
} from "./address-space.js";

const laneSpacing = 10,
  frameHeight = 1.7;
const palette = {
  code: 0x347278,
  data: 0x354968,
  heap: 0x52604b,
  stack: 0x655270,
  read: 0x304451,
  thread: 0x8dffcf,
  caller: 0x568db1,
  guide: 0x69ceb1,
  waiting: 0x64717a,
};
interface Box {
  center: THREE.Vector3;
  size: THREE.Vector3;
  color: number;
  title: string;
  tid?: number;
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
  const lanes = new Map<number, number>(),
    expanded = new Set<number>();
  const centers = new Map<number, THREE.Vector3>();
  const floorLabels = new THREE.Group();
  annotations.add(floorLabels);
  const cards = new Map<string, CSS3DSprite>();
  const pulses = new Map<string, { box: Box; end: number }>();
  const pulseMaterial = new THREE.MeshBasicMaterial();
  const pulseMesh = new THREE.InstancedMesh(geometry, pulseMaterial, 2048);
  pulseMesh.count = 0;
  pulseMesh.frustumCulled = false;
  world.add(pulseMesh);
  let bands: FloorBand[] = [],
    floorEpoch: number | null | undefined,
    floorDepth = 0;
  let latest: Target | undefined,
    initialized = false,
    dirty = true,
    lastBatch = -1;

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
    return mesh;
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
  function fit(top = false) {
    const depth = Math.max(12, floorDepth);
    controls.target.set(0, 0, (depth - laneSpacing) / 2);
    const distance = Math.max(150, depth);
    camera.position
      .copy(controls.target)
      .add(
        top
          ? vec(0, distance, 0.01)
          : vec(-0.15, 0.95, 1).multiplyScalar(distance),
      );
    camera.lookAt(controls.target);
    camera.updateMatrixWorld();
    const bounds = new THREE.Box3();
    for (const x of [-53, 53])
      for (const z of [-laneSpacing / 2, depth - laneSpacing / 2 + 7])
        bounds.expandByPoint(camera.worldToLocal(vec(x, 0, z)));
    for (const center of centers.values()) {
      bounds.expandByPoint(
        camera.worldToLocal(center.clone().add(vec(0, 5, 0))),
      );
      bounds.expandByPoint(
        camera.worldToLocal(center.clone().add(vec(10, 5, 0))),
      );
    }
    const extent = bounds.getSize(new THREE.Vector3());
    const midpoint = bounds.getCenter(new THREE.Vector3());
    const shift = vec(midpoint.x, midpoint.y, 0).applyQuaternion(
      camera.quaternion,
    );
    controls.target.add(shift);
    camera.position.add(shift);
    camera.zoom =
      0.9 *
      Math.min(
        (camera.right - camera.left) / extent.x,
        (camera.top - camera.bottom) / extent.y,
      );
    camera.updateProjectionMatrix();
    controls.update();
    dirty = true;
  }
  function focus(tid: number) {
    const center = centers.get(tid);
    if (!center) return;
    const card = cards.get(String(tid));
    if (!card) return;
    controls.target.copy(center).lerp(card.position, 0.68);
    camera.position.copy(controls.target).add(vec(-12, 145, 65));
    const faceWidth = card.element.offsetWidth * card.scale.x;
    const faceHeight = card.element.offsetHeight * card.scale.y;
    camera.zoom = Math.min(
      4,
      (camera.right - camera.left) / (faceWidth + 9),
      (camera.top - camera.bottom) / (faceHeight + 7),
    );
    camera.updateProjectionMatrix();
    controls.update();
    dirty = true;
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

  function paintFloor(target: Target, depth: number) {
    if (floorEpoch === target.maps_captured_at && floorDepth === depth) return;
    floorEpoch = target.maps_captured_at;
    floorDepth = depth;
    bands = layoutFloor(target.maps);
    pulses.clear();
    for (const obj of [...floorLabels.children]) floorLabels.remove(obj);
    const near = depth - laneSpacing / 2;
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
      bands.map((b) => ({
        center: vec(b.left + b.width / 2, -0.25, (depth - laneSpacing) / 2),
        size: vec(b.width * 0.985, 0.5, depth),
        color: b.map.executable
          ? palette.code
          : b.map.pathname === "[heap]"
            ? palette.heap
            : b.map.pathname?.startsWith("[stack")
              ? palette.stack
              : b.map.writable
                ? palette.data
                : palette.read,
        title: `${b.map.pathname || "[anonymous]"} · ${b.map.start}–${b.map.end}`,
      })),
    );
  }
  function label(
    key: string,
    element: () => HTMLElement,
    position: THREE.Vector3,
  ) {
    let sprite = cards.get(key);
    if (!sprite) {
      sprite = new CSS3DSprite(element());
      sprite.scale.setScalar(0.038);
      annotations.add(sprite);
      cards.set(key, sprite);
    }
    sprite.position.copy(position);
    return sprite.element;
  }
  function dropCard(key: string, sprite: CSS3DSprite) {
    annotations.remove(sprite);
    sprite.element.remove();
    cards.delete(key);
  }
  function update(target: Target) {
    latest = target;
    const threads = target.observation?.threads ?? [];
    const active = new Set(threads.map((t) => t.tid));
    for (const tid of lanes.keys())
      if (!active.has(tid)) {
        lanes.delete(tid);
        expanded.delete(tid);
      }
    const used = new Set(lanes.values());
    let next = 0;
    for (const t of threads)
      if (!lanes.has(t.tid)) {
        while (used.has(next)) next++;
        lanes.set(t.tid, next);
        used.add(next++);
      }
    let depth = laneSpacing;
    for (const idx of used) depth = Math.max(depth, (idx + 1) * laneSpacing);
    paintFloor(target, depth);
    clear(actors);
    centers.clear();
    const boxes: Box[] = [],
      lines: number[] = [],
      liveCards = new Set<string>();
    const link = (a: THREE.Vector3, b: THREE.Vector3) =>
      lines.push(...a.toArray(), ...b.toArray());
    const samples = new Map(target.live_samples.map((s) => [s.tid, s]));
    for (const t of threads) {
      const z = lanes.get(t.tid)! * laneSpacing,
        s = samples.get(t.tid);
      link(vec(-49, 0.06, z), vec(48, 0.06, z));
      const frames = s?.call_stack ?? [],
        n = expanded.has(t.tid) ? frames.length : Math.min(8, frames.length);
      const pc = s?.registers.find((r) => r.role === "pc")?.value;
      const x = floorPosition(bands, pc),
        pos = vec(x ?? -51, Math.max(1, n) * frameHeight, z);
      centers.set(t.tid, pos);
      let prior: THREE.Vector3 | undefined;
      for (let i = n - 1; i >= 1; i--) {
        const frame = frames[i],
          fx = floorPosition(bands, frame.address);
        if (fx === null) {
          prior = undefined;
          continue;
        }
        const center = vec(fx, (n - i) * frameHeight, z);
        boxes.push({
          center,
          size: vec(1.25, 0.4, 1.1),
          color: palette.caller,
          title: `${frame.symbol ?? "Frame"} · ${frame.address}`,
          tid: t.tid,
        });
        if (prior) link(prior, center);
        prior = center;
      }
      if (prior) link(prior, pos);
      boxes.push({
        center: pos,
        size: vec(1.8, 0.9, 1.4),
        color: x === null ? palette.waiting : palette.thread,
        title: `TID ${t.tid} · ${pc ?? "Waiting for PC"}`,
        tid: t.tid,
      });
      if (x !== null) {
        link(pos, vec(x, 0.15, z));
        for (const side of [-1, 1])
          link(vec(x, 0.34, z + 0.65), vec(x + side * 0.34, 0.34, z + 0.16));
        boxes.push({
          center: vec(x, 0.18, z),
          size: vec(0.22, 0.32, 1.3),
          color: palette.guide,
          title: pc!,
          tid: t.tid,
        });
      }
      const key = String(t.tid);
      liveCards.add(key);
      const card = label(
        key,
        () => {
          const button = document.createElement("button");
          button.className = "thread-card";
          button.dataset.tid = key;
          button.onclick = () => focus(t.tid);
          button.append(
            document.createElement("strong"),
            document.createElement("small"),
            document.createElement("pre"),
          );
          return button;
        },
        pos.clone().add(vec(8, 2.0, 0)),
      );
      card.setAttribute(
        "aria-description",
        `Observed ${new Date(target.observation!.timestamp).toISOString()}`,
      );
      const texts = [
        `${t.name} · ${t.tid}`,
        [
          frames[0]?.symbol,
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
        if (card.children[i].textContent !== v)
          card.children[i].textContent = v;
      });
      const stop = s?.unwind_stop;
      if (
        frames.length > 8 ||
        (frames.length && stop && stop !== "end of stack")
      ) {
        const endKey = key + "-end";
        liveCards.add(endKey);
        const end = label(
          endKey,
          () => {
            const button = document.createElement("button");
            button.className = "stack-end";
            button.onclick = () => {
              if (expanded.has(t.tid)) expanded.delete(t.tid);
              else expanded.add(t.tid);
              if (latest) update(latest);
            };
            return button;
          },
          vec(
            floorPosition(bands, frames[n - 1]?.address) ?? -51,
            0.8,
            z + 1.3,
          ),
        );
        end.textContent = [
          frames.length > 8
            ? expanded.has(t.tid)
              ? "Collapse"
              : `+${frames.length - 8} frames`
            : "",
          stop !== "end of stack" ? stop : "",
        ]
          .filter(Boolean)
          .join(" · ");
      }
    }
    for (const [key, sprite] of cards)
      if (!liveCards.has(key)) dropCard(key, sprite);
    batch(actors, boxes);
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
    const faults = target.page_faults,
      stamp = target.observation?.timestamp;
    if (stamp != null && stamp > lastBatch) {
      lastBatch = stamp;
      for (const f of faults?.pages ?? []) {
        const pulse = faultPulse(f, bands, lanes, stamp);
        if (!pulse) continue;
        pulses.set(`${f.tid}/${f.page}/${f.major}`, {
          end: performance.now() + pulse.remaining,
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
    if (!initialized && threads.length) {
      fit();
      initialized = true;
    }
    dirty = true;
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
      .intersectObjects(
        [...floor.children, ...actors.children, pulseMesh],
        false,
      )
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
    latest = undefined;
    lanes.clear();
    expanded.clear();
    pulses.clear();
    centers.clear();
    lastBatch = -1;
    initialized = false;
    floorEpoch = undefined;
    floorLabels.clear();
    clear(floor);
    clear(actors);
    for (const [key, s] of cards) dropCard(key, s);
    dirty = true;
  }
  return {
    update,
    reset,
    dispose() {
      reset();
      renderer.setAnimationLoop(null);
      resize.disconnect();
      controls.dispose();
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
