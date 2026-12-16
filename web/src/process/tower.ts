import * as THREE from "three";
import type { PageFaultBatch } from "../shared/api-types.js";
import { bytes, Display } from "../shared/display.js";
import { regionColor } from "../shared/memory-layout.js";
import {
  addressAtHeight,
  addressHeight,
  faultPulse,
  mappingDescription,
  rangeAt,
  residency,
  residentPercent,
  type MemoryBand,
} from "./address-space.js";
import { hex, mapName } from "./memory.js";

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
  const pulseMaterial = new THREE.MeshBasicMaterial();
  const pulseMesh = new THREE.InstancedMesh(geometry, pulseMaterial, 2048);
  pulseMesh.count = 0;
  pulseMesh.frustumCulled = false;
  world.add(pulseMesh);
  const labels = host.querySelector<HTMLElement>("#map-labels")!;
  const threadLinks = host.querySelector<SVGPathElement>("#thread-links")!;
  const trace = host.querySelector<SVGGElement>("#focus-trace")!;
  const path = trace.querySelector("#map-link")!;
  const dot = trace.querySelector("circle")!;
  let mesh: THREE.InstancedMesh | undefined;
  let bands: MemoryBand[] = [];
  let width = 0,
    height = 0,
    side = 0;
  function layout(maps: readonly MemoryBand[]) {
    width = host.clientWidth;
    height = host.clientHeight;
    if (
      width !== renderer.domElement.clientWidth ||
      height !== renderer.domElement.clientHeight
    )
      renderer.setSize(width, height);
    const narrow = width < 760;
    side = Math.min(width * (narrow ? 0.06 : 0.078), height * 0.19);
    const x = width * (narrow ? 0.052 : 0.165);
    camera.left = -x;
    camera.right = width - x;
    camera.top = height / 2;
    camera.bottom = -height / 2;
    camera.updateProjectionMatrix();
    bands = overviewBands(maps, height - Math.max(50, side * 0.9));
    if (mesh) {
      world.remove(mesh);
      mesh.dispose();
    }
    mesh = new THREE.InstancedMesh(geometry, material, bands.length);
    const matrix = new THREE.Matrix4();
    for (const [i, band] of bands.entries()) {
      const depth = side * (0.18 + (residency(band) ?? 0));
      matrix
        .makeScale(side, band.height, depth)
        .setPosition(0, band.y + band.height / 2, -depth / 2);
      mesh.setMatrixAt(i, matrix);
      mesh.setColorAt(i, new THREE.Color(regionColor(band.map)));
    }
    world.add(mesh);
    for (const [key, pulse] of pulses) {
      const y = addressHeight(bands, pulse.page);
      if (y === null) pulses.delete(key);
      else pulse.y = y;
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
      path.setAttribute(
        "d",
        `M ${a.x} ${a.y} L ${b.x} ${b.y}${curve(b, destination)}`,
      );
      dot.setAttribute("cx", String(b.x));
      dot.setAttribute("cy", String(b.y));
    }
    if (width < 760) {
      labels.replaceChildren();
      return;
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
      el.title = mappingDescription(b);
      el.style.top = p.y + "px";
      el.style.width = Math.max(32, p.x - 22) + "px";
      el.style.setProperty(
        "--tint",
        "#" + regionColor(b.map).toString(16).padStart(6, "0"),
      );
      el.classList.toggle("active", b === focus);
      const percent = residentPercent(b);
      const title = (marker ? marker + " · " : "") + mapName(b);
      const detail =
        Display.permissions(b.map) +
        "  " +
        bytes(Number(b.end - b.start)) +
        (percent === null ? "" : "  " + percent);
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
    for (const b of bands)
      if (b.map.pathname === "[heap]" || b.map.executable) label(b);
    for (const b of bands) label(b);
    for (const [value, el] of existing) if (!keep.has(value)) el.remove();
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

  let visible: FaultPulse[] = [];
  function render() {
    const now = performance.now();
    visible = [];
    const widthScale = side / 8;
    const matrix = new THREE.Matrix4().makeScale(2.4 * widthScale, 4, 0.2),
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
        matrix.setPosition((pulse.major ? 1.3 : -1.3) * widthScale, pulse.y, 1),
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

    pulseMesh.instanceMatrix.needsUpdate = true;
    if (pulseMesh.instanceColor) pulseMesh.instanceColor.needsUpdate = true;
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
    paintFaults,
    canvas: renderer.domElement,
    get animating() {
      return pulses.size > 0 || pulseMesh.count > 0;
    },
    reset() {
      labels.replaceChildren();
      threadLinks.removeAttribute("d");
      trace.style.display = "none";
      pulses.clear();
      layout([]);
    },
    dispose() {
      mesh?.dispose();
      pulseMesh.dispose();
      pulseMaterial.dispose();
      geometry.dispose();
      material.dispose();
      renderer.dispose();
      renderer.domElement.remove();
    },
  };
}
