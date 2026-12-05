/**
 * The pixel half of the centring check (`harness/centering.ts` is the page
 * half; `scripts/smoke-ci.mjs` joins them).
 *
 * A button looks centred when what is drawn in it — the strokes of its icon
 * and its letters — sits in the middle, not when its box model says so: an
 * icon whose artwork is off its own viewBox centre, a glyph with a heavy side
 * bearing, or a padding that pushes a lone child over all pass a DOM check and
 * all look wrong. So this works on the screenshot: inside each button's
 * shape, estimate the fill from a ring just inside its edge, call every pixel
 * that stands out from that fill a stroke, and compare the strokes' bounding
 * box with the button's own centre.
 *
 * Node only (zlib for the PNG), no dependencies.
 */
import { Buffer } from "node:buffer";
import { inflateSync } from "node:zlib";

/** How far (CSS px) the strokes' centre may sit from the button's. */
export const CENTRING_TOLERANCE_PX = 1.5;
/** Kept off the edge so anti-aliased corners and rims are never strokes. */
const EDGE_INSET_PX = 2;
/** Fewer stroke pixels than this is a button with nothing drawn in it. */
const MIN_STROKE_PIXELS = 6;

/** Decode an 8-bit, non-interlaced RGB or RGBA PNG (what Chrome captures). */
export function decodePng(buffer) {
  if (buffer.readUInt32BE(0) !== 0x89504e47) throw new Error("not a PNG");
  let offset = 8;
  let width = 0;
  let height = 0;
  let colorType = 0;
  const data = [];
  while (offset < buffer.length) {
    const length = buffer.readUInt32BE(offset);
    const type = buffer.toString("ascii", offset + 4, offset + 8);
    const body = buffer.subarray(offset + 8, offset + 8 + length);
    if (type === "IHDR") {
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      const depth = body[8];
      colorType = body[9];
      if (depth !== 8 || (colorType !== 2 && colorType !== 6) || body[12] !== 0) {
        throw new Error(`unsupported PNG (depth ${depth}, colour type ${colorType}, interlace ${body[12]})`);
      }
    } else if (type === "IDAT") {
      data.push(body);
    } else if (type === "IEND") {
      break;
    }
    offset += 12 + length;
  }
  const channels = colorType === 6 ? 4 : 3;
  const stride = width * channels;
  const raw = inflateSync(Buffer.concat(data));
  const pixels = Buffer.alloc(width * height * 3);
  let previous = Buffer.alloc(stride);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)];
    const line = Buffer.from(raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
    for (let i = 0; i < stride; i += 1) {
      const a = i >= channels ? line[i - channels] : 0;
      const b = previous[i];
      const c = i >= channels ? previous[i - channels] : 0;
      let add = 0;
      if (filter === 1) add = a;
      else if (filter === 2) add = b;
      else if (filter === 3) add = (a + b) >> 1;
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        add = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      line[i] = (line[i] + add) & 0xff;
    }
    for (let x = 0; x < width; x += 1) {
      const from = x * channels;
      const to = (y * width + x) * 3;
      pixels[to] = line[from];
      pixels[to + 1] = line[from + 1];
      pixels[to + 2] = line[from + 2];
    }
    previous = line;
  }
  return { width, height, pixels };
}

const distance = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

/** Inside a rounded rectangle (all four radii equal, clamped to the box). */
function insideRounded(x, y, box, radius) {
  const r = Math.min(radius, box.w / 2, box.h / 2);
  const cx = x < box.x + r ? box.x + r : x > box.x + box.w - r ? box.x + box.w - r : x;
  const cy = y < box.y + r ? box.y + r : y > box.y + box.h - r ? box.y + box.h - r : y;
  return Math.hypot(x - cx, y - cy) <= r;
}

/**
 * Measure one button. `button` is in CSS px: { x, y, w, h, radius, ink: [r,g,b],
 * masks: [{ x, y, w, h }], axes: { x: bool, y: bool } }. `scale` is device
 * pixels per CSS px. Returns { dx, dy, strokes } in CSS px, or null when
 * nothing is drawn in it.
 */
export function measureButton(image, button, scale) {
  const box = {
    x: (button.x + EDGE_INSET_PX) * scale,
    y: (button.y + EDGE_INSET_PX) * scale,
    w: (button.w - 2 * EDGE_INSET_PX) * scale,
    h: (button.h - 2 * EDGE_INSET_PX) * scale,
  };
  const radius = Math.max(0, button.radius - EDGE_INSET_PX) * scale;
  const masks = (button.masks ?? []).map((m) => ({ x: m.x * scale, y: m.y * scale, w: m.w * scale, h: m.h * scale }));
  const masked = (x, y) => masks.some((m) => x >= m.x && x < m.x + m.w && y >= m.y && y < m.y + m.h);
  const at = (x, y) => {
    const i = (y * image.width + x) * 3;
    return [image.pixels[i], image.pixels[i + 1], image.pixels[i + 2]];
  };
  const x0 = Math.max(0, Math.ceil(box.x));
  const y0 = Math.max(0, Math.ceil(box.y));
  const x1 = Math.min(image.width, Math.floor(box.x + box.w));
  const y1 = Math.min(image.height, Math.floor(box.y + box.h));
  if (x1 - x0 < 4 || y1 - y0 < 4) return null;

  // The fill: the median of a one-pixel ring just inside the shape.
  const ring = [];
  const ringWidth = Math.max(1, Math.round(scale));
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      if (!insideRounded(x + 0.5, y + 0.5, box, radius) || masked(x, y)) continue;
      const inner = { x: box.x + ringWidth, y: box.y + ringWidth, w: box.w - 2 * ringWidth, h: box.h - 2 * ringWidth };
      if (insideRounded(x + 0.5, y + 0.5, inner, Math.max(0, radius - ringWidth))) continue;
      ring.push(at(x, y));
    }
  }
  if (!ring.length) return null;
  const median = (channel) => ring.map((p) => p[channel]).sort((a, b) => a - b)[ring.length >> 1];
  const fill = [median(0), median(1), median(2)];
  // A stroke stands out from the fill by a good part of the way to the ink.
  const threshold = Math.max(40, 0.35 * distance(fill, button.ink ?? [0, 0, 0]));

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let strokes = 0;
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      if (!insideRounded(x + 0.5, y + 0.5, box, radius) || masked(x, y)) continue;
      if (distance(at(x, y), fill) <= threshold) continue;
      strokes += 1;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  if (strokes < MIN_STROKE_PIXELS) return null;
  const strokeCx = (minX + maxX + 1) / 2 / scale;
  const strokeCy = (minY + maxY + 1) / 2 / scale;
  return {
    dx: strokeCx - (button.x + button.w / 2),
    dy: strokeCy - (button.y + button.h / 2),
    strokes,
  };
}

/** The axes on which `button` is off by more than the tolerance, as text; "" when it is fine. */
export function offCentre(result, axes, tolerance = CENTRING_TOLERANCE_PX) {
  if (!result) return "";
  const parts = [];
  if (axes.x && Math.abs(result.dx) > tolerance) parts.push(`${result.dx > 0 ? "right" : "left"} ${Math.abs(result.dx).toFixed(1)}px`);
  if (axes.y && Math.abs(result.dy) > tolerance) parts.push(`${result.dy > 0 ? "down" : "up"} ${Math.abs(result.dy).toFixed(1)}px`);
  return parts.join(", ");
}
