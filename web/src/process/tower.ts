import * as THREE from "three";
import type { MemoryActivity, PageFaultBatch } from "../shared/api-types.js";
import { bytes, Display } from "../shared/display.js";
import { parseAddress, regionColor } from "../shared/memory-layout.js";
import {
  createActivityMesh,
  updateActivityInstances,
} from "./activity-mesh.js";
import { historyPosition } from "./activity.js";
import {
  addressAtHeight,
  addressHeight,
  faultPulse,
  historyMs,
  mappingDescription,
  rangeAt,
  residency,
  residentPercent,
  sameMapping,
  usageChange,
  type MemoryBand,
} from "./address-space.js";
import { hex, mapName } from "./memory.js";

const baseDepth = 0.18;

// Keep small mappings visible next to large reservations. Gaps separate VMAs,
// they do not measure the unmapped address range.
export function overviewBands(
  maps: readonly MemoryBand[],
  height: number,
): MemoryBand[] {
  const weights = maps.map(
    (b) => 1 + Math.log2(1 + Number(b.end - b.start) / 4096),
  );
  const gap = Math.min(5, (height * 0.34) / (maps.length + 1));
  const scale =
    (height - gap * (maps.length + 1)) /
    (weights.reduce((a, b) => a + b, 0) || 1);
  let y = height / 2;
  return maps.map((b, i) => {
    const height = weights[i] * scale;
    y -= height + gap;
    return { ...b, y, height };
  });
}
interface FaultPulse {
  page: string;
  band: MemoryBand;
  major: boolean;
  y: number;
  color: number;
  threads: Map<number, { end: number; count: number; observedAt: number }>;
}

/** CSS pixel coordinates relative to the top-left of the process scene. */
export interface ScreenPoint {
  x: number;
  y: number;
}

/** Addresses and projected endpoints for the memory map overlay. */
export interface TowerAnnotations {
  pc?: bigint;
  sp: bigint | null;
  /** A pinned frame or memory read overrides the selected thread's live PC. */
  selection?: bigint;
  destination?: ScreenPoint;
  frameIndex?: number;
  /** Left edge of each visible unselected thread header and its sampled PC. */
  threads: readonly (ScreenPoint & { pc: bigint })[];
}

export function createTower(
  host: HTMLElement,
  inspect: (address: bigint) => void,
) {
  const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  host.prepend(renderer.domElement);
  const world = new THREE.Scene();
  const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 1, 10000);
  const ray = new THREE.Raycaster();
  world.add(new THREE.HemisphereLight(0xe8fffa, 0x47658a, 1.6));
  const sun = new THREE.DirectionalLight(0xffffff, 2.1);
  sun.position.set(-20, 60, 26);
  world.add(sun);
  const geometry = new THREE.BoxGeometry();
  const material = new THREE.MeshStandardMaterial({
    roughness: 0.58,
    metalness: 0.14,
  });
  const pulses = new Map<string, FaultPulse>();
  const activity = createActivityMesh(world, geometry);
  const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
  let frozenAt: number | undefined;
  let hostOffset = -Infinity;
  let renderedAt = -Infinity;
  const pulseMaterial = new THREE.MeshBasicMaterial();
  // Camera-facing discs give even small dots a circular hit area at every angle.
  const pulseGeometry = new THREE.CircleGeometry(1, 10);
  const pulseMesh = new THREE.InstancedMesh(pulseGeometry, pulseMaterial, 2048);
  pulseMesh.count = 0;
  pulseMesh.frustumCulled = false;
  world.add(pulseMesh);
  const labels = host.querySelector<HTMLElement>("#map-labels")!;
  const threadLinks = host.querySelector<SVGPathElement>("#thread-links")!;
  const trace = host.querySelector<SVGGElement>("#focus-trace")!;
  const face = trace.querySelector("#map-face")!;
  const axis = host.querySelector<SVGGElement>("#time-axis")!;
  const path = trace.querySelector("#map-link")!;
  const dot = trace.querySelector("circle")!;
  let mesh: THREE.InstancedMesh | undefined;
  let bands: MemoryBand[] = [];
  let source: readonly MemoryBand[] | undefined;
  let changes: MemoryBand[] = [];
  let changing: number[] = [];
  let changedAt = 0,
    progress = 1;
  let narrow = false,
    width = 0,
    height = 0,
    side = 0;
  const transform = new THREE.Matrix4();
  function depth(band: MemoryBand) {
    const fraction = residency(band) ?? 0;
    const delta = (band.rssDelta ?? 0) / Number(band.end - band.start);
    return (
      side *
      (baseDepth +
        THREE.MathUtils.clamp(fraction - delta * (1 - progress), 0, 1))
    );
  }
  function setBand(index: number) {
    const b = bands[index],
      d = depth(b);
    mesh!.setMatrixAt(
      index,
      transform
        .makeScale(side, b.height, d)
        .setPosition(0, b.y + b.height / 2, -d / 2),
    );
  }
  function layout(maps: readonly MemoryBand[]) {
    const hostWidth = host.clientWidth;
    height = host.clientHeight;
    narrow = hostWidth < 760;
    side = Math.min(hostWidth * (narrow ? 0.064 : 0.088), height * 0.21);
    const x = hostWidth * (narrow ? 0.052 : 0.165);
    // Cover the furthest corner at any rotation, plus room for the fault
    // dots. The rest of the scene is rendered by CSS and SVG.
    width = Math.ceil(x + side * Math.hypot(0.5, 1 + baseDepth) + 4);
    if (
      width !== renderer.domElement.clientWidth ||
      height !== renderer.domElement.clientHeight
    )
      renderer.setSize(width, height);
    camera.left = -x;
    camera.right = width - x;
    camera.top = height / 2;
    camera.bottom = -height / 2;
    camera.updateProjectionMatrix();
    bands = overviewBands(maps, height - Math.max(50, side * 0.9));
    const magnitude = (b: MemoryBand) =>
      Math.max(Math.abs(b.rssDelta ?? 0), Math.abs(b.swapDelta ?? 0));
    changes = bands
      .filter((b) => b.rssDelta || b.swapDelta)
      .sort((a, b) => magnitude(b) - magnitude(a));
    if (maps !== source) {
      source = maps;
      changedAt = performance.now();
      changing = reducedMotion.matches
        ? []
        : bands.flatMap((b, i) => (b.rssDelta ? [i] : []));
      progress = changing.length ? 0 : 1;
    }
    activity.history.layout(bands);
    if (mesh) {
      world.remove(mesh);
      mesh.dispose();
    }
    mesh = new THREE.InstancedMesh(geometry, material, bands.length);
    for (const [i, band] of bands.entries()) {
      setBand(i);
      mesh.setColorAt(i, new THREE.Color(regionColor(band.map)));
    }
    world.add(mesh);
    for (const [key, pulse] of pulses) {
      const y = addressHeight(bands, pulse.page);
      const band = rangeAt(bands, pulse.band.start);
      if (y === null || !band || !sameMapping(band, pulse.band))
        pulses.delete(key);
      else {
        pulse.y = y;
        pulse.band = band;
      }
    }
  }
  function project(x: number, y: number) {
    const p = new THREE.Vector3(x, y, 0).project(camera);
    return { x: ((p.x + 1) * width) / 2, y: ((1 - p.y) * height) / 2 };
  }
  function curve(from: ScreenPoint, to?: ScreenPoint) {
    if (!to || to.x <= from.x || to.y <= 0 || to.y >= height) return "";
    const mid = (from.x + to.x) / 2;
    return ` C ${mid} ${from.y} ${mid} ${to.y} ${to.x} ${to.y}`;
  }
  function annotate(
    yaw: number,
    pitch: number,
    { pc, sp, selection, destination, frameIndex, threads }: TowerAnnotations,
  ) {
    camera.rotation.set(-pitch - 0.25, yaw + 0.54, 0, "YXZ");
    camera.position.set(0, 0, 2000).applyQuaternion(camera.quaternion);
    camera.updateMatrixWorld();
    // Paint all background curves in one stroke so shared PCs stay faint.
    let links = "";
    for (const thread of threads) {
      const y = addressHeight(bands, thread.pc);
      if (y === null) continue;
      const start = project(side / 2, y);
      const segment = curve(start, thread);
      if (segment) links += `M ${start.x} ${start.y}${segment}`;
    }
    if (links) threadLinks.setAttribute("d", links);
    else threadLinks.removeAttribute("d");

    const active = selection ?? pc;
    const y = addressHeight(bands, active);
    trace.style.display = y === null ? "none" : "";
    if (y !== null) {
      const a = project(-side / 2, y),
        b = project(side / 2, y);
      face.setAttribute("d", `M ${a.x} ${a.y} L ${b.x} ${b.y}`);
      path.setAttribute("d", `M ${b.x} ${b.y}${curve(b, destination)}`);
      dot.setAttribute("cx", String(b.x));
      dot.setAttribute("cy", String(b.y));
    }
    axis.style.display = "none";
    if (narrow) {
      labels.replaceChildren();
      return;
    }
    if (bands.length) {
      const bottom = bands[bands.length - 1].y - 18;
      const left = project(-side / 2, bottom),
        right = project(side / 2, bottom);
      const dx = right.x - left.x,
        dy = right.y - left.y;
      const span = Math.hypot(dx, dy);
      if (dx >= 70 && Math.max(left.y, right.y) < height - 6) {
        axis.style.display = "";
        axis.setAttribute(
          "transform",
          `translate(${left.x} ${left.y}) rotate(${(Math.atan2(dy, dx) * 180) / Math.PI})`,
        );
        axis.querySelector("path")!.setAttribute("d", `M 27 0 H ${span - 25}`);
        const end = axis.querySelector("text:last-child")!;
        end.setAttribute("x", String(span));
        end.textContent = frozenAt === undefined ? "now" : "end";
      }
    }
    const focus = active !== undefined ? rangeAt(bands, active) : undefined;
    const stack = sp !== null ? rangeAt(bands, sp) : undefined;
    const used: number[] = [];
    const keep = new Set<string>();
    const existing = new Map(
      Array.from(labels.querySelectorAll("button"), (el) => [el.value, el]),
    );
    function label(b: MemoryBand, anchor?: bigint, marker?: string) {
      const value = hex(b.start);
      if (keep.has(value)) return;
      const at = anchor !== undefined ? addressHeight(bands, anchor) : null;
      const p = project(-side / 2, at ?? b.y + b.height / 2);
      if (
        p.y < 17 ||
        p.y > height - 17 ||
        used.some((y) => Math.abs(p.y - y) < 41)
      )
        return;
      used.push(p.y);
      keep.add(value);
      let el = existing.get(value);
      if (!el) {
        el = document.createElement("button");
        el.value = value;
        el.className = "map-label";
        el.append(
          document.createElement("strong"),
          document.createElement("small"),
        );
        labels.append(el);
      }
      el.onclick = () => inspect(anchor ?? b.start);
      const describe = () =>
        mappingDescription(b) + activity.history.description(b);
      el.title = describe();
      el.onmouseenter = () => {
        el.title = describe();
      };
      el.style.top = p.y + "px";
      el.style.width = Math.max(32, p.x - 22) + "px";
      el.style.setProperty(
        "--tint",
        "#" + regionColor(b.map).toString(16).padStart(6, "0"),
      );
      el.classList.toggle("active", b === focus);
      const percent = residentPercent(b);
      const title = (marker ? marker + " · " : "") + mapName(b);
      const change = usageChange(b);
      el.classList.toggle("changed", !!change);
      const detail =
        (change ||
          Display.permissions(b.map) + "  " + bytes(Number(b.end - b.start))) +
        (percent === null || b.swapDelta ? "" : "  " + percent);
      if (el.children[0].textContent !== title)
        el.children[0].textContent = title;
      if (el.children[1].textContent !== detail)
        el.children[1].textContent = detail;
    }
    if (focus)
      label(
        focus,
        active,
        frameIndex !== undefined
          ? "#" + frameIndex
          : selection === undefined
            ? "PC"
            : "Read",
      );
    if (stack) label(stack, sp!, "SP");
    // Reserve scarce label space for changes, largest first.
    for (const b of changes) label(b);
    for (const b of bands)
      if (b.map.pathname === "[heap]" || b.map.executable) label(b);
    for (const b of bands) label(b);
    for (const [value, el] of existing) if (!keep.has(value)) el.remove();
  }
  function paintActivity(
    faults: PageFaultBatch | undefined,
    capturedAt: number,
    batch?: MemoryActivity,
  ) {
    // Advance in source-host time even between packets. A delayed burst must
    // not restart four seconds of history for samples that already expired.
    const now = performance.now();
    hostOffset = Math.max(hostOffset, capturedAt - now);
    const timestamp = now + hostOffset;
    if (batch) activity.history.record(batch, bands, timestamp);
    for (const f of faults?.pages ?? []) {
      const sample = faultPulse(f, bands, timestamp);
      if (!sample) continue;
      const key = `${f.page}/${f.major}`;
      let pulse = pulses.get(key);
      if (!pulse) {
        const address = parseAddress(f.page);
        const band = address !== null && rangeAt(bands, address);
        if (!band) continue;
        pulse = {
          page: f.page,
          band,
          major: f.major,
          y: sample.y,
          color: sample.color,
          threads: new Map(),
        };
        if (pulses.size >= pulseMesh.instanceMatrix.count)
          pulses.delete(pulses.keys().next().value!);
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
            : timestamp + sample.remaining,
      });
    }
  }

  const visible: FaultPulse[] = [];
  const position = new THREE.Vector3(),
    scale = new THREE.Vector3(),
    color = new THREE.Color();
  function render() {
    renderedAt = performance.now();
    const now = frozenAt ?? renderedAt;
    if (changing.length && mesh) {
      const t =
        frozenAt !== undefined || reducedMotion.matches
          ? 1
          : Math.min(1, (now - changedAt) / 700);
      progress = 1 - (1 - t) ** 3;
      for (const i of changing) setBand(i);
      mesh.instanceMatrix.needsUpdate = true;
      mesh.boundingSphere = null;
      if (t === 1) changing = [];
    }
    const sourceTime = now + hostOffset;
    activity.draw(
      sourceTime,
      side,
      (Math.sign(camera.position.x) * side) / 2,
      depth,
    );
    visible.length = 0;
    for (const [key, pulse] of pulses) {
      let end = 0;
      for (const [tid, observation] of pulse.threads) {
        if (observation.end <= sourceTime) pulse.threads.delete(tid);
        else end = Math.max(end, observation.end);
      }
      if (!end) {
        pulses.delete(key);
        continue;
      }
      const remaining = end - sourceTime;
      const radius =
        (pulse.major ? 3.5 : 2.4) *
        Math.min(1, side / 38) *
        (0.45 + (0.55 * remaining) / historyMs);
      const x = historyPosition(remaining, side, 2 * radius);
      pulseMesh.setMatrixAt(
        visible.length,
        transform.compose(
          position.set(x, pulse.y, 1),
          camera.quaternion,
          scale.setScalar(radius),
        ),
      );
      pulseMesh.setColorAt(
        visible.length,
        color.setHex(pulse.color).multiplyScalar(Math.min(1, remaining / 1100)),
      );
      visible.push(pulse);
    }
    updateActivityInstances(pulseMesh, visible.length);
    pulseMesh.boundingSphere = null;
    renderer.render(world, camera);
  }
  function hit(event: PointerEvent) {
    if (!mesh) return;
    const r = host.getBoundingClientRect();
    ray.setFromCamera(
      new THREE.Vector2(
        (2 * (event.clientX - r.left)) / width - 1,
        1 - (2 * (event.clientY - r.top)) / height,
      ),
      camera,
    );
    const [first] = ray.intersectObjects([mesh, pulseMesh], false);
    if (first?.instanceId === undefined) return;
    if (first.object === mesh) {
      const band = bands[first.instanceId];
      const address = addressAtHeight(band, first.point.y);
      return {
        title:
          mappingDescription(band) +
          activity.history.description(band) +
          "\n" +
          hex(address) +
          " · Click to inspect",
        address,
      };
    }
    const pulse = visible[first.instanceId];
    const threads = [...pulse.threads].sort(([a], [b]) => a - b);
    return {
      title: `${pulse.major ? "Major" : "Minor"} fault · ${pulse.page}\n${threads.map(([tid, observation]) => `TID ${tid} ×${observation.count}`).join(" · ")}`,
      tid: threads.length === 1 ? threads[0][0] : undefined,
    };
  }
  return {
    layout,
    annotate,
    hit,
    render,
    paintActivity,
    freeze() {
      frozenAt ??= performance.now();
    },
    canvas: renderer.domElement,
    get animating() {
      return (
        frozenAt === undefined &&
        (activity.animating ||
          pulses.size > 0 ||
          pulseMesh.count > 0 ||
          changing.length > 0) &&
        performance.now() - renderedAt >=
          (reducedMotion.matches ? 1000 : 1000 / 30)
      );
    },
    reset() {
      labels.replaceChildren();
      threadLinks.removeAttribute("d");
      trace.style.display = "none";
      axis.style.display = "none";
      frozenAt = undefined;
      hostOffset = -Infinity;
      pulses.clear();
      layout([]);
    },
    dispose() {
      mesh?.dispose();
      activity.dispose();
      pulseMesh.dispose();
      pulseGeometry.dispose();
      pulseMaterial.dispose();
      geometry.dispose();
      material.dispose();
      renderer.dispose();
      renderer.domElement.remove();
    },
  };
}
