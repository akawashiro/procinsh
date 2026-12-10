import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { errorMessage } from "../shared/api.js";
import type { ProcessSceneSample, Target } from "../shared/api-types.js";
import { parseAddress } from "../shared/memory-layout.js";
import { same } from "../shared/navigation.js";
import {
  mappingDescription,
  mappingName,
  sameMapping,
} from "./address-space.js";
import {
  adjacentFloorAddress,
  floorPageAt,
  floorTileAt,
  overviewFloor,
  pageFloor,
  tileAddress,
  tilePosition,
  type FloorPage,
} from "./floor-layout.js";
import {
  createFloorTexture,
  floorRange,
  floorTileDepth,
  floorTileWidth,
  hexAddress,
  paintFloorTile,
} from "./floor-texture.js";
import { formatHexWindow, type ReadMemoryWindow } from "./memory-window.js";

const colors = [0x76f3d2, 0xffd68a, 0xbdb0ff, 0xff9daf, 0x93ceff];
const hopDuration = 260;

interface FloorThread {
  pc: bigint | null;
  sampledAt: number;
  object: THREE.Group;
  shadow: THREE.Mesh;
  label: HTMLButtonElement;
  origin: THREE.Vector3;
  destination: THREE.Vector3;
  landedAt: number;
}

export function createMemoryFloor(
  host: HTMLElement,
  readMemory: ReadMemoryWindow,
) {
  const find = <T extends HTMLElement>(selector: string) =>
    host.querySelector<T>(selector)!;
  const stage = find("#floor-stage");
  const overlay = find("#floor-labels");
  const status = find("#floor-status");
  const caption = find("#floor-range");
  const overviewButton = find<HTMLButtonElement>("#floor-overview");
  const previous = find<HTMLButtonElement>("#floor-previous");
  const next = find<HTMLButtonElement>("#floor-next");
  const refresh = find<HTMLButtonElement>("#floor-refresh");
  const search = find<HTMLFormElement>("#floor-address-form");
  const input = find<HTMLInputElement>("#floor-address");
  const picker = find<HTMLSelectElement>("#floor-thread");
  const readable = find<HTMLDetailsElement>("#floor-readable");
  const dump = find<HTMLPreElement>("#floor-dump");
  const hover = find<HTMLOutputElement>("#floor-pick");

  const renderer = new THREE.WebGLRenderer({ antialias: true });
  const canvas = renderer.domElement;
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
  stage.prepend(canvas);
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x09151d);
  const camera = new THREE.OrthographicCamera(-40, 40, 40, -40, 0.05, 100000);
  const controls = new OrbitControls(camera, canvas);
  controls.minPolarAngle = 0.08;
  controls.maxPolarAngle = Math.PI / 2.28;
  controls.enableDamping = true;
  controls.zoomToCursor = true;
  const ambient = new THREE.HemisphereLight(0xe4f9fa, 0x456476, 2.5);
  const key = new THREE.DirectionalLight(0xc9ffe9, 1.8);
  key.position.set(-100, 160, 70);
  scene.add(ambient, key);

  const plane = new THREE.PlaneGeometry();
  plane.rotateX(-Math.PI / 2);
  const deckGeometry = new THREE.BoxGeometry();
  const deckMaterial = new THREE.MeshBasicMaterial({ color: 0x18303a });
  const deck = new THREE.Mesh(deckGeometry, deckMaterial);
  const material = new THREE.MeshBasicMaterial({ toneMapped: false });
  const surface = new THREE.Mesh(plane, material);
  scene.add(deck, surface);

  const head = new THREE.SphereGeometry(0.42, 14, 10);
  const body = new THREE.CylinderGeometry(0.31, 0.44, 0.68, 12);
  const shadowGeometry = new THREE.CircleGeometry(0.69, 18);
  shadowGeometry.rotateX(-Math.PI / 2);
  const shadowMaterial = new THREE.MeshBasicMaterial({
    color: 0x060c11,
    opacity: 0.45,
    transparent: true,
    depthWrite: false,
  });
  const paints = colors.map(
    (color) =>
      new THREE.MeshStandardMaterial({
        color,
        emissive: color,
        emissiveIntensity: 0.16,
        roughness: 0.34,
      }),
  );

  const threads = new Map<number, FloorThread>();
  let target: Target | undefined;
  let overview = overviewFloor([]);
  let layout = overview;
  let page: FloorPage | null = null;
  let pageFocus: bigint | undefined;
  let texture = createFloorTexture(layout, false);
  let reads: AbortController | undefined;
  let firstZoom = 1;
  let dirty = true;
  let needsFit = true;
  let wheelFrame = 0;
  let lastScene = -Infinity;
  const raycaster = new THREE.Raycaster();
  const projected = new THREE.Vector3();

  function stopReads() {
    reads?.abort();
    reads = undefined;
  }

  function fit() {
    const width = layout.columns * floorTileWidth;
    const depth = layout.rows * floorTileDepth;
    const rect = stage.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const size = Math.max((width * rect.height) / rect.width, depth);
    const diagonal = Math.max(width, depth) * 1.8;
    const focus =
      pageFocus === undefined ? null : floorTileAt(layout, pageFocus);
    controls.target.set(
      focus
        ? ((focus.index % layout.columns) + 0.5) * floorTileWidth
        : width / 2,
      0,
      focus
        ? (Math.floor(focus.index / layout.columns) + 0.5) * floorTileDepth
        : depth / 2,
    );
    const angle = page
      ? new THREE.Vector3(-0.05, 1.65, 0.46)
      : new THREE.Vector3(-0.47, 1.08, 0.8);
    camera.position.copy(controls.target).add(angle.multiplyScalar(diagonal));
    camera.zoom = firstZoom = page
      ? (80 *
          Math.min(
            rect.width / (floorTileWidth * 1.55),
            rect.height / (floorTileDepth * 1.85),
          )) /
        rect.height
      : 70 / (size * 1.28);
    controls.minZoom = firstZoom / 3;
    controls.maxZoom = firstZoom * (page ? 12 : 6);
    camera.updateProjectionMatrix();
    controls.update();
    dirty = true;
  }

  function resize() {
    const { clientWidth: w, clientHeight: h } = stage;
    if (!w || !h) return;
    camera.left = (-40 * w) / h;
    camera.right = (40 * w) / h;
    camera.updateProjectionMatrix();
    renderer.setSize(w, h);
    if (needsFit) {
      fit();
      needsFit = false;
    }
    dirty = true;
  }
  const observer = new ResizeObserver(resize);
  observer.observe(stage);
  controls.addEventListener("change", () => {
    dirty = true;
  });

  function paint(reframe: boolean) {
    texture.texture.dispose();
    layout = page ? pageFloor(page) : overview;
    texture = createFloorTexture(layout, page !== null);
    material.map = texture.texture;
    material.needsUpdate = true;
    const width = layout.columns * floorTileWidth;
    const depth = layout.rows * floorTileDepth;
    surface.position.set(width / 2, 0, depth / 2);
    surface.scale.set(width, 1, depth);
    deck.scale.set(width, 0.9, depth);
    deck.position.set(width / 2, -0.5, depth / 2);
    hover.hidden = true;
    const first = layout.tiles[0];
    const last = layout.tiles.at(-1);
    caption.textContent =
      page && first && last
        ? `${mappingName(page.band.map.pathname)} · ${floorRange(first, last)}`
        : `${layout.tiles.length} mapped regions · select a tile to read bytes`;
    overviewButton.disabled = page === null;
    previous.disabled =
      !page || adjacentFloorAddress(overview, page, -1) === undefined;
    next.disabled =
      !page || adjacentFloorAddress(overview, page, 1) === undefined;
    refresh.disabled = !page?.band.map.readable || !target || target.exited;
    readable.hidden = !page;
    if (reframe) {
      fit();
      repositionThreads();
    }
    dirty = true;
  }

  async function readFloor() {
    stopReads();
    dump.textContent = "";
    status.textContent = "";
    if (!page || !target) return;
    const snapshot = target;
    const { band } = page;
    if (!band.map.readable || snapshot.exited) {
      status.textContent = snapshot.exited
        ? "Process exited"
        : "Unreadable mapping";
      layout.tiles.forEach((_, i) =>
        paintFloorTile(texture, i, status.textContent!),
      );
      return;
    }
    const id = snapshot.summary.identity;
    const currentTexture = texture;
    const request = new AbortController();
    reads = request;
    const tiles = layout.tiles;
    const text = new Array<string>(tiles.length);
    const problems = new Set<string>();
    let cursor = 0;
    let completed = 0;
    status.textContent = `Reading 0 / ${tiles.length} tiles`;
    function report() {
      if (readable.open || completed === tiles.length)
        dump.textContent = text.filter(Boolean).join("\n\n");
      status.textContent =
        completed < tiles.length
          ? `Reading ${completed} / ${tiles.length} tiles`
          : problems.size
            ? [...problems].join(" · ")
            : "";
      dirty = true;
    }
    async function worker() {
      while (reads === request && cursor < tiles.length) {
        const index = cursor++;
        const tile = tiles[index];
        try {
          const data = await readMemory(
            id,
            band.start,
            band.end,
            tile.start,
            request.signal,
          );
          if (reads !== request) return;
          if (
            !same(data.process_id, id) ||
            parseAddress(data.address) !== tile.start
          )
            throw new Error(
              "Memory response did not match the requested address.",
            );
          const result = data.bytes.slice(0, Number(tile.end - tile.start));
          if (data.read_error) problems.add(data.read_error);
          paintFloorTile(
            currentTexture,
            index,
            result.length ? result : (data.read_error ?? "No bytes read"),
          );
          text[index] =
            formatHexWindow(tile.start, result) ||
            `${hexAddress(tile.start)}  ${data.read_error ?? "No bytes read"}`;
        } catch (error) {
          if (reads !== request) return;
          const message = errorMessage(error);
          problems.add(message);
          paintFloorTile(currentTexture, index, message);
          text[index] = `${hexAddress(tile.start)}  ${message}`;
        }
        completed++;
        report();
      }
    }
    await Promise.all(
      Array.from({ length: Math.min(4, tiles.length) }, worker),
    );
    if (reads === request) reads = undefined;
  }

  function showOverview() {
    stopReads();
    page = null;
    pageFocus = undefined;
    status.textContent = target?.maps_error ?? "";
    dump.textContent = "";
    paint(true);
  }

  function openAddress(address: bigint) {
    const selected = floorTileAt(overview, address);
    input.value = hexAddress(address);
    if (!selected) {
      status.textContent = "Address is outside the mapped regions.";
      return;
    }
    const selectedPage = floorPageAt(selected.tile.band, address);
    pageFocus = address;
    if (
      page &&
      page.start === selectedPage.start &&
      sameMapping(page.band, selectedPage.band)
    ) {
      fit();
      return;
    }
    page = selectedPage;
    paint(true);
    void readFloor();
  }

  function stepPage(step: -1 | 1) {
    if (!page) return;
    const address = adjacentFloorAddress(overview, page, step);
    if (address !== undefined) openAddress(address);
  }

  overviewButton.onclick = showOverview;
  previous.onclick = () => stepPage(-1);
  next.onclick = () => stepPage(1);
  refresh.onclick = () => {
    paint(false);
    void readFloor();
  };
  search.onsubmit = (event) => {
    event.preventDefault();
    const address = parseAddress(input.value.trim());
    if (address === null) {
      status.textContent = "Enter a hexadecimal address starting with 0x.";
      return;
    }
    openAddress(address);
  };
  picker.onchange = () => {
    const pc = threads.get(Number(picker.value))?.pc;
    if (pc !== undefined && pc !== null) openAddress(pc);
    picker.value = "";
  };

  function tileHit(clientX: number, clientY: number) {
    const rect = stage.getBoundingClientRect();
    if (!rect.width || !rect.height) return null;
    raycaster.setFromCamera(
      new THREE.Vector2(
        ((clientX - rect.left) / rect.width) * 2 - 1,
        1 - ((clientY - rect.top) / rect.height) * 2,
      ),
      camera,
    );
    const hit = raycaster.intersectObject(surface, false)[0];
    if (!hit) return null;
    const column = hit.point.x / floorTileWidth;
    const row = hit.point.z / floorTileDepth;
    if (column < 0 || column >= layout.columns || row < 0 || row >= layout.rows)
      return null;
    const tile =
      layout.tiles[Math.floor(row) * layout.columns + Math.floor(column)];
    return tile
      ? { tile, address: tileAddress(tile, column % 1, row % 1) }
      : null;
  }
  let pressed: { id: number; x: number; y: number } | undefined;
  canvas.addEventListener("pointerdown", (event) => {
    pressed =
      event.isPrimary && event.button === 0
        ? { id: event.pointerId, x: event.clientX, y: event.clientY }
        : undefined;
  });
  canvas.addEventListener("pointerup", (event) => {
    const pick = pressed;
    pressed = undefined;
    if (
      page ||
      !pick ||
      pick.id !== event.pointerId ||
      Math.hypot(pick.x - event.clientX, pick.y - event.clientY) > 5
    )
      return;
    const hit = tileHit(event.clientX, event.clientY);
    if (hit) openAddress(hit.address);
  });
  canvas.addEventListener("pointercancel", () => {
    pressed = undefined;
  });
  canvas.addEventListener("pointermove", (event) => {
    const hit = event.buttons ? null : tileHit(event.clientX, event.clientY);
    hover.hidden = !hit;
    hover.textContent = hit ? mappingDescription(hit.tile.band) : "";
    canvas.style.cursor = !page && hit ? "pointer" : "grab";
  });
  canvas.addEventListener("pointerleave", () => {
    hover.hidden = true;
  });
  canvas.addEventListener(
    "wheel",
    (event) => {
      if (page || event.deltaY >= 0) return;
      cancelAnimationFrame(wheelFrame);
      wheelFrame = requestAnimationFrame(() => {
        if (page || camera.zoom < firstZoom * 2.3) return;
        const hit = tileHit(event.clientX, event.clientY);
        if (hit) openAddress(hit.address);
      });
    },
    { passive: true },
  );

  function threadPosition(pc: bigint | null) {
    if (pc === null) return null;
    const hit = floorTileAt(layout, pc);
    if (!hit) return null;
    const { index, tile } = hit;
    const byte = page ? Number(pc - tile.start) : 0;
    const position = page
      ? {
          x: (151 + (byte % 16) * 19.8) / 610,
          z: (47 + Math.floor(byte / 16) * 17) / 350,
        }
      : tilePosition(tile, pc);
    return new THREE.Vector3(
      ((index % layout.columns) + position.x) * floorTileWidth,
      0,
      (Math.floor(index / layout.columns) + position.z) * floorTileDepth,
    );
  }

  function repositionThreads() {
    for (const thread of threads.values()) setThreadPosition(thread, false);
    syncThreadPicker();
  }

  function setThreadPosition(thread: FloorThread, hop: boolean) {
    const position = threadPosition(thread.pc);
    const wasVisible = thread.object.visible;
    thread.object.visible = thread.shadow.visible = position !== null;
    dirty = true;
    if (!position) {
      thread.label.hidden = true;
      return;
    }
    if (hop && wasVisible && !thread.destination.equals(position)) {
      thread.origin.copy(thread.object.position).setY(0);
      thread.landedAt = performance.now() + hopDuration;
    } else if (!hop || !wasVisible) {
      thread.origin.copy(position);
      thread.object.position.copy(position);
      thread.landedAt = 0;
    }
    thread.destination.copy(position);
  }

  function addThread(tid: number) {
    const object = new THREE.Group();
    const paint = paints[tid % paints.length];
    const torso = new THREE.Mesh(body, paint);
    torso.position.y = 0.34;
    const top = new THREE.Mesh(head, paint);
    top.position.y = 0.94;
    object.add(torso, top);
    object.visible = false;
    const shadow = new THREE.Mesh(shadowGeometry, shadowMaterial);
    shadow.visible = false;
    scene.add(object, shadow);
    const label = document.createElement("button");
    label.type = "button";
    label.className = "floor-thread-label";
    label.textContent = `T${tid}`;
    label.dataset.tid = String(tid);
    label.style.setProperty("--pawn-color", `#${paint.color.getHexString()}`);
    label.hidden = true;
    overlay.append(label);
    const thread = {
      pc: null,
      sampledAt: -Infinity,
      object,
      shadow,
      label,
      origin: new THREE.Vector3(),
      destination: new THREE.Vector3(),
      landedAt: 0,
    };
    label.onclick = () => {
      if (thread.pc !== null) openAddress(thread.pc);
    };
    threads.set(tid, thread);
    return thread;
  }

  function removeThread(thread: FloorThread) {
    scene.remove(thread.object, thread.shadow);
    thread.label.remove();
  }

  function setPc(
    thread: FloorThread,
    address: string | undefined,
    timestamp: number,
  ) {
    if (timestamp < thread.sampledAt) return false;
    thread.sampledAt = timestamp;
    const pc = parseAddress(address);
    if (pc === thread.pc) return false;
    thread.pc = pc;
    thread.label.dataset.pc = pc === null ? "" : hexAddress(pc);
    thread.label.title =
      pc === null ? "PC unavailable" : `PC ${hexAddress(pc)}`;
    setThreadPosition(thread, true);
    return true;
  }

  function syncThreadPicker() {
    const options = Array.from(threads)
      .filter(
        ([, thread]) => thread.pc !== null && floorTileAt(overview, thread.pc),
      )
      .map(([tid]) => String(tid));
    if (
      options.length + 1 === picker.options.length &&
      options.every((tid, i) => picker.options[i + 1].value === tid)
    )
      return;
    picker.replaceChildren(
      new Option("Find thread…", ""),
      ...options.map((tid) => new Option(`Thread ${tid}`, tid)),
    );
  }

  function update(snapshot: Target) {
    let previous = target;
    if (
      previous &&
      !same(previous.summary.identity, snapshot.summary.identity)
    ) {
      reset();
      previous = undefined;
    }
    target = snapshot;
    if (!previous || previous.maps_captured_at !== snapshot.maps_captured_at) {
      const updated = overviewFloor(snapshot.maps);
      const unchanged =
        updated.tiles.length === overview.tiles.length &&
        updated.tiles.every(({ band }, index) =>
          sameMapping(band, overview.tiles[index].band),
        );
      if (!unchanged) {
        overview = updated;
        if (
          page &&
          !overview.tiles.some(({ band }) => sameMapping(band, page!.band))
        )
          showOverview();
        else if (!page) paint(true);
      }
    }
    if (snapshot.exited && !previous?.exited) {
      stopReads();
      refresh.disabled = true;
      status.textContent = "Process exited";
    }
    if (!page && !overview.tiles.length && !snapshot.exited)
      status.textContent = snapshot.maps_error ?? "No mapped regions.";
    const observed = snapshot.observation?.threads;
    const samples = new Map(
      snapshot.live_samples.map((sample) => [sample.tid, sample]),
    );
    const tids = new Set(observed?.map(({ tid }) => tid) ?? samples.keys());
    for (const tid of tids) {
      const thread = threads.get(tid) ?? addThread(tid);
      const sample = samples.get(tid);
      if (sample?.sampled_at != null)
        setPc(
          thread,
          sample.registers.find(({ role }) => role === "pc")?.value,
          sample.sampled_at,
        );
    }
    for (const [tid, thread] of threads) {
      if (tids.has(tid)) continue;
      removeThread(thread);
      threads.delete(tid);
    }
    syncThreadPicker();
    dirty = true;
  }

  function updateActivity(sample: ProcessSceneSample) {
    if (
      !same(target?.summary.identity, sample.process_id) ||
      target?.exited ||
      sample.captured_at < lastScene
    )
      return;
    lastScene = sample.captured_at;
    let changed = false;
    for (const { tid, pc } of sample.pcs) {
      const thread = threads.get(tid) ?? addThread(tid);
      if (setPc(thread, pc, sample.captured_at)) changed = true;
    }
    if (changed) syncThreadPicker();
  }

  function reset() {
    stopReads();
    for (const thread of threads.values()) removeThread(thread);
    threads.clear();
    target = undefined;
    lastScene = -Infinity;
    overview = overviewFloor([]);
    input.value = "";
    showOverview();
    syncThreadPicker();
  }

  paint(false);
  resize();
  renderer.setAnimationLoop(() => {
    controls.update();
    const now = performance.now();
    let jumping = false;
    for (const thread of threads.values()) {
      if (!thread.object.visible) continue;
      const progress = thread.landedAt
        ? THREE.MathUtils.clamp(1 - (thread.landedAt - now) / hopDuration, 0, 1)
        : 1;
      if (thread.landedAt) {
        dirty = true;
        if (progress === 1) thread.landedAt = 0;
        else jumping = true;
        thread.object.position.lerpVectors(
          thread.origin,
          thread.destination,
          progress,
        );
        thread.object.position.y =
          Math.sin(progress * Math.PI) * (page ? 0.85 : 2.8);
      }
      thread.shadow.position.copy(thread.object.position).setY(0.012);
    }
    if (!dirty && !jumping) return;
    renderer.render(scene, camera);
    const overlapping = new Map<string, number>();
    for (const thread of threads.values()) {
      if (!thread.object.visible) continue;
      projected.copy(thread.object.position);
      projected.y += 1.54;
      projected.project(camera);
      const visible =
        Math.abs(projected.x) <= 1 &&
        Math.abs(projected.y) <= 1 &&
        Math.abs(projected.z) <= 1;
      thread.label.hidden = !visible;
      if (visible) {
        const x = ((projected.x + 1) * stage.clientWidth) / 2;
        const y = ((1 - projected.y) * stage.clientHeight) / 2;
        const cell = `${Math.round(x / 38)}:${Math.round(y / 16)}`;
        const level = overlapping.get(cell) ?? 0;
        overlapping.set(cell, level + 1);
        thread.label.style.transform = `translate(${x}px, ${y - level * 16}px) translate(-50%, -100%)`;
      }
    }
    dirty = false;
  });

  return {
    update,
    updateActivity,
    reset,
    dispose() {
      stopReads();
      cancelAnimationFrame(wheelFrame);
      observer.disconnect();
      renderer.setAnimationLoop(null);
      controls.dispose();
      for (const thread of threads.values()) removeThread(thread);
      texture.texture.dispose();
      for (const geometry of [plane, deckGeometry, head, body, shadowGeometry])
        geometry.dispose();
      for (const paint of [material, deckMaterial, shadowMaterial, ...paints])
        paint.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
      canvas.remove();
      overviewButton.onclick =
        previous.onclick =
        next.onclick =
        refresh.onclick =
          null;
      search.onsubmit = picker.onchange = null;
    },
  };
}
