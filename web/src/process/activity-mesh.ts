import * as THREE from "three";
import { ActivityHistory, historyPosition, maxCells } from "./activity.js";
import { historyMs, type MemoryBand } from "./address-space.js";

const pcColor = 0xffd781;
const loadColor = 0x267cff;
const storeColor = 0xff235d;

/** Upload only the visible instances, including when a busy burst subsides. */
export function updateActivityInstances(
  mesh: THREE.InstancedMesh,
  count: number,
) {
  mesh.count = count;
  if (!count) return;
  mesh.instanceMatrix.addUpdateRange(0, count * 16);
  mesh.instanceMatrix.needsUpdate = true;
  if (mesh.instanceColor) {
    mesh.instanceColor.addUpdateRange(0, count * 3);
    mesh.instanceColor.needsUpdate = true;
  }
}

// A bright center with a soft falloff keeps thin mappings visible even
// when the projected face is shorter than a pixel.
function stripTexture() {
  const alpha = [
    0, 9, 22, 44, 76, 145, 238, 255, 255, 238, 145, 76, 44, 22, 9, 0,
  ];
  const data = new Uint8Array(alpha.flatMap((a) => [255, 255, 255, a]));
  const texture = new THREE.DataTexture(data, 1, alpha.length);
  texture.magFilter = texture.minFilter = THREE.LinearFilter;
  texture.needsUpdate = true;
  return texture;
}

/** One draw call for the history on the front and the newest activity
 * along the visible side. Overlays never take over mapping clicks. */
export function createActivityMesh(
  world: THREE.Scene,
  geometry: THREE.BoxGeometry,
) {
  const history = new ActivityHistory();
  const texture = stripTexture();
  const material = new THREE.MeshBasicMaterial({
    map: texture,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });
  // At most three samples and a side highlight for each interval and mapping.
  const mesh = new THREE.InstancedMesh(geometry, material, maxCells * 4);
  mesh.frustumCulled = false;
  mesh.count = 0;
  world.add(mesh);
  const matrix = new THREE.Matrix4(),
    color = new THREE.Color();
  const lit = new Set<MemoryBand>();

  function draw(
    now: number,
    side: number,
    edge: number,
    depth: (band: MemoryBand) => number,
  ) {
    if (!history.cells.length && !mesh.count) return;
    history.expire(now);
    lit.clear();
    let index = 0;
    for (let i = history.cells.length - 1; i >= 0; i--) {
      const { band, end, pc, load, store } = history.cells[i];
      const remaining = end - now;
      const age = historyMs - remaining;
      const y = band.y + band.height / 2;
      const h = THREE.MathUtils.clamp(band.height * 1.55, 7, 14);
      const w = Math.max(1.9, side * 0.024);
      const x = historyPosition(remaining, side, w);
      const fade = Math.min(1, remaining / (historyMs * 0.86));
      const both = load && store;
      // Split a mixed interval into two marks so stores remain distinguishable.
      function mark(count: number, tint: number, offset: number) {
        const strength = Math.min(
          1,
          0.78 + 0.11 * Math.log2(count) + Math.max(0, 1 - age / 400),
        );
        const width = offset ? w * 0.55 : w;
        const height = h * Math.min(1.5, 1 + Math.log2(count) * 0.13);
        mesh.setMatrixAt(
          index,
          matrix.makeScale(width, height, 0.15).setPosition(x + offset, y, 0.2),
        );
        mesh.setColorAt(
          index++,
          color.setHex(tint).multiplyScalar((fade * strength) ** 2),
        );
      }
      if (pc) mark(pc, pcColor, 0);
      if (load) mark(load, loadColor, both ? -w * 0.25 : 0);
      if (store) mark(store, storeColor, both ? w * 0.25 : 0);

      if (age < 480 && !lit.has(band)) {
        lit.add(band);
        const d = depth(band);
        const tint = store > load ? storeColor : load ? loadColor : pcColor;
        mesh.setMatrixAt(
          index,
          matrix.makeScale(0.4, h * 1.2, d).setPosition(edge, y, -d / 2),
        );
        mesh.setColorAt(
          index++,
          color.setHex(tint).multiplyScalar((1 - age / 480) ** 2),
        );
      }
    }
    updateActivityInstances(mesh, index);
  }

  return {
    history,
    draw,
    get animating() {
      return history.cells.length > 0 || mesh.count > 0;
    },
    dispose() {
      mesh.dispose();
      material.dispose();
      texture.dispose();
    },
  };
}
