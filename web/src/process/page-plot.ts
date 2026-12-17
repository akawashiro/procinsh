import * as THREE from "three";
import { bytes } from "../shared/display.js";
import { historyMs, type MemoryBand } from "./address-space.js";
import type { BandActivity, PageMark } from "./page-history.js";
import { mapName } from "./memory.js";

const colors = {
  pc: "#ffedbb",
  load: "#459dff",
  store: "#ff4778",
  minor: "#5cf4ee",
  major: "#ffb352",
};

// The back of the horizontal plane is the top of the flat view in the lens.
export function pagePosition(mark: PageMark, now: number) {
  return {
    x: Math.min(1, Math.max(0, (mark.end - now) / historyMs)),
    y: 1 - mark.fraction,
  };
}

/** A single time × address plot used as the exposed surface and the enlarged
 * view beside the memory snapshot. It contains only recorded observations. */
export function createPagePlot(host: HTMLElement, world: THREE.Scene) {
  const figure = host.querySelector<HTMLElement>("#page-plot")!;
  const caption = figure.querySelector("#offset-name")!;
  const metric = figure.querySelector("#offset-metric")!;
  const time = figure.querySelector("#offset-time-end")!;
  const anchor = host.querySelector("#mapping-info")!;
  const canvas = figure.querySelector("canvas")!;
  const ctx = canvas.getContext("2d", { alpha: false })!;
  const end = host.querySelector("#offset-end")!;
  const { width, height } = canvas;
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.minFilter = THREE.LinearFilter;
  texture.generateMipmaps = false;
  const material = new THREE.MeshBasicMaterial({ map: texture });
  const geometry = new THREE.PlaneGeometry();
  const surface = new THREE.Mesh(geometry, material);
  surface.rotation.x = -Math.PI / 2;
  surface.visible = false;
  world.add(surface);
  let previous: MemoryBand | undefined;
  let previousStats: BandActivity | undefined;

  function draw(
    band: MemoryBand | undefined,
    stats: BandActivity | undefined,
    now: number,
    side: number,
    depth: number,
    exposed: boolean,
    detail: string,
    frozen: boolean,
  ) {
    surface.visible = !!band && exposed;
    // On a phone the slab itself can be less than 30 pixels wide.
    // Show the same texture above the scene without covering the stack.
    const above =
      surface.visible && host.clientWidth < 760 && innerHeight >= 600;
    if (above !== (figure.parentElement === host.parentElement)) {
      if (above) host.before(figure);
      else anchor.after(figure);
    }
    if (!band) {
      previous = undefined;
      previousStats = undefined;
      return;
    }
    if (exposed) {
      surface.scale.set(side, depth, 1);
      surface.position.set(0, band.y + band.height + 0.08, -depth / 2);
    }
    if (metric.textContent !== detail) metric.textContent = detail;
    const right = frozen ? "end" : "now";
    if (time.textContent !== right) time.textContent = right;
    if (previous === band && !stats && !previousStats) return;
    if (previous !== band) {
      end.textContent = "+" + bytes(Number(band.end - band.start));
      caption.textContent = "Page offset · " + mapName(band);
    }
    previous = band;
    previousStats = stats;
    ctx.fillStyle = "#0b2235";
    ctx.fillRect(0, 0, width, height);
    ctx.strokeStyle = "#2e566a";
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    for (let i = 1; i < 4; i++) {
      const x = (width * i) / 4,
        y = (height * i) / 4;
      ctx.moveTo(x, 0);
      ctx.lineTo(x, height);
      ctx.moveTo(0, y);
      ctx.lineTo(width, y);
    }
    ctx.stroke();
    ctx.strokeStyle = "#5ed6c7";
    ctx.lineWidth = 3;
    ctx.strokeRect(0, 0, width, height);
    if (stats) {
      for (const mark of stats.marks) {
        const { x, y } = pagePosition(mark, now);
        const size = 8 + Math.min(6, Math.log2(mark.count));
        ctx.fillStyle = colors[mark.kind];
        ctx.globalAlpha = 0.4 + 0.6 * x;
        // Keep the center at the same fraction used for picking on the slab.
        ctx.fillRect(width * x - size / 2, height * y - size / 2, size, size);
      }
      ctx.globalAlpha = 1;
    }
    if (exposed) texture.needsUpdate = true;
  }
  return {
    draw,
    dispose() {
      anchor.after(figure);
      world.remove(surface);
      geometry.dispose();
      texture.dispose();
      material.dispose();
    },
  };
}
