import * as THREE from "three";
import { bytes, Display } from "../shared/display.js";
import { regionColor } from "../shared/memory-layout.js";
import { mappingName } from "./address-space.js";
import type { FloorLayout, FloorTile } from "./floor-layout.js";
import { formatHexWindow } from "./memory-window.js";

export const floorTileWidth = 20;
export const floorTileDepth = 13;

export interface FloorTexture {
  layout: FloorLayout;
  texture: THREE.CanvasTexture;
  context: CanvasRenderingContext2D;
  width: number;
  height: number;
  detailed: boolean;
}

export function createFloorTexture(
  layout: FloorLayout,
  detailed: boolean,
): FloorTexture {
  const canvas = document.createElement("canvas");
  const width = detailed
    ? 610
    : Math.max(1, Math.min(272, Math.floor(4096 / layout.columns)));
  const height = detailed
    ? 350
    : Math.max(1, Math.min(158, Math.floor(4096 / layout.rows)));
  canvas.width = width * layout.columns;
  canvas.height = height * layout.rows;
  const context = canvas.getContext("2d")!;
  context.fillStyle = "#071219";
  context.fillRect(0, 0, canvas.width, canvas.height);
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  const surface = { layout, texture, context, width, height, detailed };
  layout.tiles.forEach((_, index) => paintFloorTile(surface, index));
  return surface;
}

export function paintFloorTile(
  surface: FloorTexture,
  index: number,
  result?: number[] | string,
) {
  const { context: ctx, detailed, height, width, layout } = surface;
  const tile = layout.tiles[index];
  const map = tile.band.map;
  const x = (index % layout.columns) * width;
  const y = Math.floor(index / layout.columns) * height;
  const accent = new THREE.Color(regionColor(map)).getStyle(
    THREE.SRGBColorSpace,
  );
  ctx.save();
  ctx.translate(x, y);
  ctx.beginPath();
  ctx.rect(2, 2, width - 4, height - 4);
  ctx.clip();
  ctx.fillStyle = "#10242c";
  ctx.fillRect(0, 0, width, height);
  ctx.globalAlpha = 0.18;
  ctx.fillStyle = accent;
  ctx.fillRect(0, 0, width, height);
  ctx.globalAlpha = 1;
  ctx.fillStyle = accent;
  ctx.fillRect(2, 2, width - 4, 3);
  if (detailed) {
    ctx.font = "bold 15px monospace";
    ctx.fillText(hexAddress(tile.start), 14, 24);
    ctx.fillStyle = "#d8eadf";
    ctx.font = "11px monospace";
    const lines = Array.isArray(result)
      ? formatHexWindow(tile.start, result).split("\n")
      : [result ?? (map.readable ? "Reading memory…" : "Unreadable mapping")];
    lines.forEach((line, row) => ctx.fillText(line, 14, 48 + row * 17));
  } else {
    const scale = width / 272;
    ctx.scale(scale, height / 158);
    ctx.strokeStyle = "#b1d7d31b";
    for (let dx = 24; dx < 272; dx += 24) {
      ctx.beginPath();
      ctx.moveTo(dx, 8);
      ctx.lineTo(dx, 156);
      ctx.stroke();
    }
    ctx.font = "bold 17px monospace";
    ctx.fillText(fitName(ctx, mappingName(map.pathname)), 12, 42);
    ctx.fillStyle = "#deece7";
    ctx.font = "13px monospace";
    ctx.fillText(hexAddress(tile.start), 12, 79);
    ctx.fillText(hexAddress(tile.end), 12, 99);
    ctx.fillStyle = "#b0c7c7";
    ctx.fillText(
      `${Display.permissions(map)}   ${bytes(Number(tile.end - tile.start))}`,
      12,
      133,
    );
  }
  ctx.restore();
  surface.texture.needsUpdate = true;
}

function fitName(context: CanvasRenderingContext2D, name: string) {
  if (context.measureText(name).width < 248) return name;
  return `${name.slice(0, 22)}…`;
}

export function hexAddress(address: bigint) {
  return `0x${address.toString(16).padStart(16, "0")}`;
}

export function floorRange(first: FloorTile, last: FloorTile) {
  return `${hexAddress(first.start)} – ${hexAddress(last.end - 1n)}`;
}
