import * as THREE from "three";
import type { MemoryActivity, PageFaultBatch } from "../shared/api-types.js";
import { bytes, Display } from "../shared/display.js";
import { regionColor } from "../shared/memory-layout.js";
import {
  createActivityMesh,
  updateActivityInstances,
} from "./activity-mesh.js";
import { activityDescription, historyPosition } from "./activity.js";
import {
  addressAtHeight,
  addressHeight,
  addressAtFraction,
  historyMs,
  mappingDescription,
  rangeAt,
  sameMapping,
  usageChange,
  type MemoryBand,
} from "./address-space.js";
import { hex, mapName } from "./memory.js";
import {
  depthLabel,
  depthScale,
  depthValue,
  type Coverage,
  type DepthMode,
} from "./depth.js";
import { createPagePlot } from "./page-plot.js";
import { maxDots } from "./page-history.js";

const mint = new THREE.Color(0x77f7db);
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
interface Layer extends MemoryBand {
  index: number;
  baseY: number;
  level: number;
  target: number;
  from: number;
  changedAt: number;
  value: number | null;
  highlight: boolean;
}

/** CSS pixel coordinates relative to the top-left of the process scene. */
export interface ScreenPoint {
  x: number;
  y: number;
}

/** Addresses and projected endpoints for the memory map overlay. */
export interface TowerAnnotations {
  selectedTid?: number;
  threadCount: number;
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
  initialMode: DepthMode,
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
  const activity = createActivityMesh(world, geometry);
  const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");
  let frozenAt: number | undefined;
  let hostOffset = -Infinity;
  let renderedAt = -Infinity;
  const pulseMaterial = new THREE.MeshBasicMaterial();
  // Camera-facing discs give even small dots a circular hit area at every angle.
  const pulseGeometry = new THREE.CircleGeometry(1, 10);
  const pulseMesh = new THREE.InstancedMesh(
    pulseGeometry,
    pulseMaterial,
    maxDots,
  );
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
  const plot = createPagePlot(host, world);
  const pages = activity.history.pages;
  const lens = host.querySelector<HTMLElement>("#lens")!;
  let mode = initialMode;
  let bands: Layer[] = [];
  let mapped: readonly MemoryBand[] = [];
  const depths = new Map<MemoryBand, number>();
  const changing = new Set<Layer>();
  let changes: Layer[] = [];
  let selectedTid: number | undefined;
  let exposed: Layer | undefined;
  let followed: Layer | undefined;
  let readBand: Layer | undefined;
  let sensors: Coverage = { data: false, faults: false };
  let needsUpdate = false;
  let narrow = false,
    width = 0,
    height = 0,
    side = 0,
    clearance = 0;
  const transform = new THREE.Matrix4();
  const tint = new THREE.Color();
  const dynamic = () =>
    mode === "pages" || mode === "threads" || mode === "rate";
  function depth(band: MemoryBand) {
    return depths.get(band)!;
  }
  function setBand(b: Layer) {
    const d = side * (baseDepth + b.level);
    depths.set(b, d);
    mesh!.setMatrixAt(
      b.index,
      transform
        .makeScale(side, b.height, d)
        .setPosition(0, b.y + b.height / 2, -d / 2),
    );
  }

  function measure(now: number, snap = false) {
    let largest = 0;
    for (const b of bands) {
      const stats = pages.byBand.get(b);
      b.value = depthValue(mode, b, stats, sensors);
      largest = Math.max(largest, b.value ?? 0);
      const highlight =
        mode === "threads" &&
        selectedTid !== undefined &&
        !!stats?.threads.has(selectedTid);
      if (snap || highlight !== b.highlight) {
        b.highlight = highlight;
        tint.setHex(regionColor(b.map));
        if (highlight) tint.lerp(mint, 0.78);
        else if (mode === "threads") tint.multiplyScalar(0.58);
        mesh!.setColorAt(b.index, tint);
        mesh!.instanceColor!.needsUpdate = true;
      }
    }
    const scale = depthScale(mode, largest);
    for (const b of bands) {
      const desired = scale(b.value);
      if (
        snap ||
        reducedMotion.matches ||
        frozenAt !== undefined ||
        b.level < 0
      ) {
        b.level = b.target = desired;
        changing.delete(b);
        setBand(b);
      } else if (desired !== b.target) {
        b.from = b.level;
        b.target = desired;
        b.changedAt = now;
        changing.add(b);
      }
    }
    if (mesh && (snap || reducedMotion.matches || frozenAt !== undefined)) {
      mesh.instanceMatrix.needsUpdate = true;
      mesh.boundingSphere = null;
    }
  }

  // Keep the same layer open while samples arrive. A frame or byte selection
  // takes precedence. Otherwise prefer a mapping with observed data accesses.
  function unfold(focus?: Layer) {
    if (mode !== "address") return;
    if (!followed && pages.byBand.size) {
      let largest = 0;
      for (const b of bands) {
        const count = pages.byBand.get(b)?.pages.size ?? 0;
        if (count > largest) {
          largest = count;
          followed = b;
        }
      }
    }
    const next = readBand ?? followed ?? focus ?? bands[0];
    if (next === exposed) return;
    exposed = next;
    if (!exposed || !mesh) return;
    for (const b of bands) {
      b.y = b.baseY + (b.index < exposed.index ? 0.5 : -0.5) * clearance;
      setBand(b);
    }
    mesh.instanceMatrix.needsUpdate = true;
    mesh.boundingSphere = null;
  }

  function layout(maps: readonly MemoryBand[], switched = false) {
    mapped = maps;
    const hostWidth = host.clientWidth;
    height = host.clientHeight;
    narrow = hostWidth < 760;
    side = Math.min(hostWidth * (narrow ? 0.064 : 0.088), height * 0.21);
    const x = hostWidth * (narrow ? 0.052 : 0.165);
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
    clearance = mode === "address" ? side * 1.28 + 8 : 0;
    const old = bands;
    depths.clear();
    changing.clear();
    bands = overviewBands(
      maps,
      Math.max(1, height - Math.max(50, side * 0.9) - clearance),
    ).map((band, index) => {
      const previous = rangeAt(old, band.start);
      const level =
        !switched && previous && sameMapping(band, previous)
          ? previous.level
          : -1;
      return {
        ...band,
        index,
        baseY: band.y,
        level,
        from: level,
        target: level,
        changedAt: 0,
        value: null,
        highlight: false,
      };
    });
    if (followed) {
      const next = rangeAt(bands, followed.start);
      followed = next && sameMapping(followed, next) ? next : undefined;
    }
    exposed = readBand = undefined;
    const magnitude = (b: MemoryBand) =>
      Math.max(Math.abs(b.rssDelta ?? 0), Math.abs(b.swapDelta ?? 0));
    changes = bands
      .filter((b) => b.rssDelta || b.swapDelta)
      .sort((a, b) => magnitude(b) - magnitude(a));
    activity.history.layout(bands);
    if (mesh) {
      world.remove(mesh);
      mesh.dispose();
    }
    mesh = new THREE.InstancedMesh(geometry, material, bands.length);
    world.add(mesh);
    const now = frozenAt ?? performance.now();
    pages.update(now + hostOffset);
    for (const b of bands) {
      mesh.setColorAt(b.index, tint.setHex(regionColor(b.map)));
      if (b.level >= 0) setBand(b);
    }
    measure(now, switched || mode === "threads");
  }

  function prepare(now: number) {
    const changed = pages.update(now + hostOffset) || needsUpdate;
    if (dynamic() && changed) measure(now);
    needsUpdate = false;
    return changed;
  }
  let threadCount = 0;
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
    {
      pc,
      sp,
      selection,
      destination,
      frameIndex,
      threads,
      selectedTid: tid,
      threadCount: total,
    }: TowerAnnotations,
  ) {
    if (tid !== selectedTid) {
      selectedTid = tid;
      needsUpdate = true;
    }
    threadCount = total;
    prepare(frozenAt ?? performance.now());
    const active = selection ?? pc;
    const focus = active !== undefined ? rangeAt(bands, active) : undefined;
    readBand = selection !== undefined ? focus : undefined;
    if (mode === "address" && readBand && frameIndex === undefined)
      followed = readBand;
    unfold(focus);
    if (mode === "address") {
      camera.rotation.set(
        -THREE.MathUtils.clamp(pitch + 0.51, 0.3, 0.61),
        THREE.MathUtils.clamp(yaw + 0.46, -0.7, 0.78),
        0,
        "YXZ",
      );
    } else camera.rotation.set(-pitch - 0.25, yaw + 0.54, 0, "YXZ");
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
    labelBands.clear();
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
    const stack = sp !== null ? rangeAt(bands, sp) : undefined;
    const used: number[] = [];
    const existing = new Map(
      Array.from(labels.querySelectorAll("button"), (el) => [el.value, el]),
    );
    function label(b: Layer, anchor?: bigint, marker?: string) {
      if (labelBands.has(b)) return;
      const at = anchor !== undefined ? addressHeight(bands, anchor) : null;
      const p = project(-side / 2, at ?? b.y + b.height / 2);
      if (
        p.y < 17 ||
        p.y > height - 17 ||
        used.some((y) => Math.abs(p.y - y) < 41)
      )
        return;
      used.push(p.y);
      const value = hex(b.start);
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
      existing.delete(value);
      labelBands.set(b, el);
      el.onclick = () => inspect(anchor ?? b.start);
      el.onmouseenter = () => {
        el.title = describe(b);
      };
      el.style.top = p.y + "px";
      el.style.width = Math.max(32, p.x - 22) + "px";
      el.style.setProperty(
        "--tint",
        "#" + regionColor(b.map).toString(16).padStart(6, "0"),
      );
      el.classList.toggle("active", b === focus);
      el.classList.toggle("exposed", b === exposed);
      const title = (marker ? marker + " · " : "") + mapName(b);
      if (el.children[0].textContent !== title)
        el.children[0].textContent = title;
      updateLabel(b, el);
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
    if (exposed) label(exposed);
    if (stack) label(stack, sp!, "SP");
    if (mode === "rss") {
      for (const b of changes) label(b);
    } else if (mode !== "address") {
      // Only the selected metric determines the priority of the remaining labels.
      const ranked = bands
        .filter((b) => b.value)
        .sort(
          (a, b) =>
            Number(b.highlight) - Number(a.highlight) || b.value! - a.value!,
        );
      for (const b of ranked) label(b);
    }
    for (const b of bands)
      if (b.map.pathname === "[heap]" || b.map.executable) label(b);
    for (const b of bands) label(b);
    for (const el of existing.values()) el.remove();
  }

  const labelBands = new Map<Layer, HTMLButtonElement>();
  function describe(b: Layer) {
    const metric = depthLabel(mode, b.value, b);
    return (
      mappingDescription(b) +
      (dynamic() ? "\n" + metric + " · 4 s" : "") +
      (b.highlight ? " · TID " + selectedTid : "") +
      activityDescription(pages.byBand.get(b))
    );
  }

  function updateLabel(b: Layer, el: HTMLButtonElement) {
    const size = bytes(Number(b.end - b.start));
    const change = mode === "rss" ? usageChange(b) : "";
    const metric = depthLabel(mode, b.value, b);
    const detail =
      mode === "rss"
        ? (change || Display.permissions(b.map) + "  " + size) +
          (b.value === null || b.swapDelta ? "" : "  " + metric)
        : mode === "address"
          ? b === exposed
            ? "+0 … " + metric
            : Display.permissions(b.map) + "  " + size
          : metric + (mode === "pss" ? "" : "  ·  " + size);
    el.classList.toggle("changed", !!change);
    el.classList.toggle("touched", b.highlight);
    if (el.children[1].textContent !== detail)
      el.children[1].textContent = detail;
    el.title = describe(b);
  }

  function paintActivity(
    faults: PageFaultBatch | undefined,
    capturedAt: number,
    batch?: MemoryActivity,
  ) {
    // Age delayed samples using the source clock even between packets.
    const now = performance.now();
    hostOffset = Math.max(hostOffset, capturedAt - now);
    const timestamp = now + hostOffset;
    if (batch) {
      activity.history.record(batch, bands, timestamp);
      const data = !!(batch.load_threads || batch.store_threads);
      needsUpdate ||= sensors.data !== data;
      sensors.data = data;
    }
    if (faults) {
      pages.recordFaults(faults, bands, timestamp);
      const available =
        !faults.unavailable_threads ||
        faults.unavailable_threads < (batch?.threads ?? threadCount);
      needsUpdate ||= sensors.faults !== available || faults.pages.length > 0;
      sensors.faults = available;
    }
  }
  const position = new THREE.Vector3(),
    scale = new THREE.Vector3(),
    color = new THREE.Color();
  function render() {
    renderedAt = performance.now();
    const now = frozenAt ?? renderedAt;
    if (prepare(now) && dynamic())
      for (const [b, el] of labelBands) updateLabel(b, el);
    if (changing.size && mesh) {
      const duration = dynamic() ? 240 : 700;
      for (const b of changing) {
        const t =
          frozenAt !== undefined || reducedMotion.matches
            ? 1
            : Math.min(1, (now - b.changedAt) / duration);
        b.level = b.target + (b.from - b.target) * (1 - t) ** 3;
        setBand(b);
        if (t === 1) changing.delete(b);
      }
      mesh.instanceMatrix.needsUpdate = true;
      mesh.boundingSphere = null;
    }
    const sourceTime = now + hostOffset;
    const plotBand = exposed ?? (lens.hidden ? undefined : readBand);
    const stats = plotBand && pages.byBand.get(plotBand);
    plot.draw(
      plotBand,
      stats,
      sourceTime,
      side,
      plotBand ? depth(plotBand) : 0,
      !!exposed,
      exposed
        ? depthLabel(
            "pages",
            depthValue("pages", exposed, stats, sensors),
            exposed,
          )
        : plotBand
          ? depthLabel(mode, plotBand.value, plotBand)
          : "",
      frozenAt !== undefined,
    );
    activity.draw(
      sourceTime,
      side,
      (Math.sign(camera.position.x) * side) / 2,
      depth,
    );
    const dots = pages.dots;
    for (let i = 0; i < dots.length; i++) {
      const { latest } = dots[i];
      const { band, fraction, end, kind } = latest;
      const major = kind === "major";
      const remaining = end - sourceTime;
      const radius =
        (major ? 3.5 : 2.4) *
        Math.min(1, side / 38) *
        (0.45 + (0.55 * remaining) / historyMs);
      const x = historyPosition(remaining, side, 2 * radius);
      pulseMesh.setMatrixAt(
        i,
        transform.compose(
          position.set(x, band.y + band.height * (1 - fraction), 1),
          camera.quaternion,
          scale.setScalar(radius),
        ),
      );
      pulseMesh.setColorAt(
        i,
        color
          .setHex(major ? 0xffb352 : 0x5cf4ee)
          .multiplyScalar(Math.min(1, remaining / 1100)),
      );
    }
    updateActivityInstances(pulseMesh, dots.length);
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
      const address =
        band === exposed && first.face?.normal.y === 1
          ? addressAtFraction(band, -first.point.z / depth(band))
          : addressAtHeight(band, first.point.y);
      return {
        title: describe(band) + "\n" + hex(address) + " · Click to inspect",
        address,
      };
    }
    const pulse = pages.dots[first.instanceId];
    if (!pulse) return;
    const { page, kind } = pulse.latest;
    const threads = [...pulse.threads.values()].sort((a, b) => a.tid - b.tid);
    return {
      title: `${kind === "major" ? "Major" : "Minor"} fault · ${hex(page)}\n${threads.map(({ tid, count }) => `TID ${tid} ×${count}`).join(" · ")}`,
      tid: threads.length === 1 ? threads[0].tid : undefined,
    };
  }
  return {
    layout,
    setMode(next: DepthMode) {
      if (mode === next) return;
      mode = next;
      followed = undefined;
      layout(mapped, true);
    },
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
          needsUpdate ||
          pages.dots.length > 0 ||
          pulseMesh.count > 0 ||
          changing.size > 0) &&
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
      labelBands.clear();
      threadCount = 0;
      followed = undefined;
      sensors = { data: false, faults: false };
      layout([]);
    },
    dispose() {
      mesh?.dispose();
      activity.dispose();
      plot.dispose();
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
