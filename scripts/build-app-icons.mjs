// Rebuilds every app-icon file in the repo from the SVG sources in
// `assets/icon-src/`. Run it after changing a source:
//
//   NODE_PATH="$(npm root -g)" node scripts/build-app-icons.mjs
//
// It needs Playwright with a Chromium (not a dependency of this repo; any
// install `require("playwright")` can find will do). See
// `assets/icon-src/README.md` for which source feeds which size and why.

import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync, inflateSync } from "node:zlib";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const src = (name) => readFileSync(join(root, "assets/icon-src", `${name}.svg`), "utf8");
const written = {};
const sha = (buf) => createHash("sha256").update(buf).digest("hex");
const out = (rel, buf) => {
  written[rel] = sha(Buffer.from(buf));
  const file = join(root, rel);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, buf);
};

let chromium;
try {
  ({ chromium } = createRequire(import.meta.url)("playwright"));
} catch {
  console.error('Playwright not found. Run with NODE_PATH="$(npm root -g)" or install playwright.');
  process.exit(1);
}

// The drawing has three weights: the full one, a bolder one for sizes where
// the fine strokes start to break up, and a redrawn one (no halo round the
// light, strokes almost doubled) for 40 px and below.
const drawing = (px, theme = "light") => `icon-${px <= 40 ? "small-" : px <= 110 ? "medium-" : ""}${theme}`;

const PAPER = "#F5F1E8";
const HAIRLINE = "rgba(31,27,22,.10)"; // keeps the paper tile visible on a white ground

// shape: "square" full-bleed (the OS masks it) · "mac" 824/1024 rounded tile
// with the margin macOS expects in an .icns · "tile" rounded tile, no margin ·
// "round" circle · "bare" the SVG as-is on a transparent ground.
function page(svg, px, shape) {
  const uri = `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`;
  const box = shape === "mac" ? (px * 824) / 1024 : px;
  const radius = { mac: "22.5%", tile: "22.5%", round: "50%" }[shape] ?? "0";
  const ring = shape === "mac" || shape === "tile" ? `box-shadow:inset 0 0 0 ${Math.max(0.5, px / 512)}px ${HAIRLINE};` : "";
  return `<body style="margin:0;width:${px}px;height:${px}px;display:grid;place-items:center;background:transparent">
    <div style="width:${box}px;height:${box}px;border-radius:${radius};overflow:hidden;position:relative">
      <img src="${uri}" style="display:block;width:100%;height:100%">
      <div style="position:absolute;inset:0;border-radius:${radius};${ring}"></div>
    </div></body>`;
}

const browser = await chromium.launch();
const tab = await browser.newPage({ deviceScaleFactor: 1 });
async function png(name, px, shape = "square") {
  await tab.setViewportSize({ width: px, height: px });
  await tab.setContent(page(src(name), px, shape));
  await tab.waitForFunction(() => [...document.images].every((i) => i.complete && i.naturalWidth > 0));
  return tab.screenshot({ omitBackground: shape !== "square" });
}

// --- PNG without an alpha channel (App Store rejects an icon that has one) ---
const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc = (buf) => {
  let c = 0xffffffff;
  for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const chunk = (type, data) => {
  const head = Buffer.alloc(4);
  head.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type), data]);
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(crc(body));
  return Buffer.concat([head, body, tail]);
};
function opaque(buf) {
  const w = buf.readUInt32BE(16), h = buf.readUInt32BE(20), depth = buf[24], type = buf[25];
  if (depth !== 8 || (type !== 6 && type !== 2) || buf[28] !== 0) throw new Error("unexpected PNG layout");
  const bpp = type === 6 ? 4 : 3, idat = [];
  for (let o = 8; o < buf.length; ) {
    const len = buf.readUInt32BE(o);
    if (buf.toString("latin1", o + 4, o + 8) === "IDAT") idat.push(buf.subarray(o + 8, o + 8 + len));
    o += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat)), stride = w * bpp;
  const px = Buffer.alloc(h * stride), rgb = Buffer.alloc(h * (w * 3 + 1));
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)];
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? px[y * stride + x - bpp] : 0;
      const b = y ? px[(y - 1) * stride + x] : 0;
      const c = x >= bpp && y ? px[(y - 1) * stride + x - bpp] : 0;
      const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
      const pred = [0, a, b, (a + b) >> 1, pa <= pb && pa <= pc ? a : pb <= pc ? b : c][f];
      px[y * stride + x] = (raw[y * (stride + 1) + 1 + x] + pred) & 0xff;
    }
    for (let x = 0; x < w; x++) px.copy(rgb, y * (w * 3 + 1) + 1 + x * 3, y * stride + x * bpp, y * stride + x * bpp + 3);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([buf.subarray(0, 8), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(rgb, { level: 9 })), chunk("IEND", Buffer.alloc(0))]);
}

// --- containers ---
function ico(entries) { // [{ px, data }]
  const head = Buffer.alloc(6 + 16 * entries.length);
  head.writeUInt16LE(1, 2);
  head.writeUInt16LE(entries.length, 4);
  let offset = head.length;
  entries.forEach(({ px, data }, i) => {
    const o = 6 + 16 * i;
    head[o] = px % 256;
    head[o + 1] = px % 256;
    head.writeUInt16LE(1, o + 4);
    head.writeUInt16LE(32, o + 6);
    head.writeUInt32LE(data.length, o + 8);
    head.writeUInt32LE(offset, o + 12);
    offset += data.length;
  });
  return Buffer.concat([head, ...entries.map((e) => e.data)]);
}
function icns(entries) { // [{ type, data }]
  const parts = entries.map(({ type, data }) => {
    const head = Buffer.alloc(8);
    head.write(type, 0, "latin1");
    head.writeUInt32BE(data.length + 8, 4);
    return Buffer.concat([head, data]);
  });
  const head = Buffer.alloc(8);
  head.write("icns", 0, "latin1");
  head.writeUInt32BE(8 + parts.reduce((n, p) => n + p.length, 0), 4);
  return Buffer.concat([head, ...parts]);
}

// --- desktop (src-tauri/icons, read by tauri.conf.json) ---
const I = "src-tauri/icons";
out(`${I}/32x32.png`, await png(drawing(32), 32, "tile"));
out(`${I}/64x64.png`, await png(drawing(64), 64, "tile"));
out(`${I}/128x128.png`, await png(drawing(128), 128, "mac"));
out(`${I}/128x128@2x.png`, await png(drawing(256), 256, "mac"));
out(`${I}/icon.png`, await png(drawing(512), 512, "mac"));

// 16 and 32 pt at 1x fall back to the @2x entries (ic11, ic12): PNG data in
// the old icp4/icp5 slots is unreliable across macOS versions.
const icnsSizes = [["ic07", 128], ["ic08", 256], ["ic09", 512], ["ic10", 1024], ["ic11", 32], ["ic12", 64], ["ic13", 256], ["ic14", 512]];
const icnsEntries = [];
for (const [type, px] of icnsSizes) icnsEntries.push({ type, data: await png(drawing(px), px, "mac") });
out(`${I}/icon.icns`, icns(icnsEntries));

const icoEntries = [];
for (const px of [32, 16, 24, 48, 64, 256]) icoEntries.push({ px, data: await png(drawing(px), px, "tile") });
out(`${I}/icon.ico`, ico(icoEntries));

for (const px of [30, 44, 71, 89, 107, 142, 150, 284, 310]) out(`${I}/Square${px}x${px}Logo.png`, await png(drawing(px), px));
out(`${I}/StoreLogo.png`, await png(drawing(50), 50));

// --- iOS ---
const iosSizes = { "20x20@1x": 20, "20x20@2x": 40, "20x20@2x-1": 40, "20x20@3x": 60, "29x29@1x": 29, "29x29@2x": 58, "29x29@2x-1": 58, "29x29@3x": 87, "40x40@1x": 40, "40x40@2x": 80, "40x40@2x-1": 80, "40x40@3x": 120, "60x60@2x": 120, "60x60@3x": 180, "76x76@1x": 76, "76x76@2x": 152, "83.5x83.5@2x": 167, "512@2x": 1024 };
for (const [name, px] of Object.entries(iosSizes)) out(`${I}/ios/AppIcon-${name}.png`, opaque(await png(drawing(px), px)));
const set = "src-tauri/gen/apple/Assets.xcassets/AppIcon.appiconset";
out(`${set}/AppIcon-1024.png`, opaque(await png("icon-light", 1024)));
out(`${set}/AppIcon-1024-dark.png`, opaque(await png("icon-dark", 1024)));
out(`${set}/AppIcon-1024-tinted.png`, opaque(await png("icon-tinted", 1024)));

// --- Android (adaptive layers are 108 dp; the glyph sits in the middle 66 dp) ---
for (const [dpi, scale] of Object.entries({ mdpi: 1, hdpi: 1.5, xhdpi: 2, xxhdpi: 3, xxxhdpi: 4 })) {
  const dir = `${I}/android/mipmap-${dpi}`, legacy = Math.round(48 * scale) + (dpi === "hdpi" ? -23 : 0);
  out(`${dir}/ic_launcher_foreground.png`, await png("android-foreground", 108 * scale, "bare"));
  out(`${dir}/ic_launcher_monochrome.png`, await png("android-monochrome", 108 * scale, "bare"));
  out(`${dir}/ic_launcher.png`, await png(drawing(legacy), legacy, "tile"));
  out(`${dir}/ic_launcher_round.png`, await png(drawing(legacy), legacy, "round"));
}
out(`${I}/android/values/ic_launcher_background.xml`, `<?xml version="1.0" encoding="utf-8"?>\n<resources>\n  <color name="ic_launcher_background">${PAPER}</color>\n</resources>\n`);
out(`${I}/android/mipmap-anydpi-v26/ic_launcher.xml`, `<?xml version="1.0" encoding="utf-8"?>\n<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">\n  <foreground android:drawable="@mipmap/ic_launcher_foreground"/>\n  <background android:drawable="@color/ic_launcher_background"/>\n  <monochrome android:drawable="@mipmap/ic_launcher_monochrome"/>\n</adaptive-icon>\n`);

// --- in-app logo / favicon, README ---
// The app shows its logo at about 28 px, so it takes the small drawing.
out("public/app-icon.png", await png("icon-small-light", 256));
out("public/app-icon-dark.png", await png("icon-small-dark", 256));
out("assets/icon.png", await png("icon-light", 512, "tile"));

await browser.close();

// The manifest ties every generated file to the sources it was drawn from, so
// scripts/check-app-icons.mjs can tell a stale or hand-edited icon apart.
const sources = {};
for (const f of readdirSync(join(root, "assets/icon-src")).filter((f) => f.endsWith(".svg")).sort()) sources[f] = sha(readFileSync(join(root, "assets/icon-src", f)));
const sorted = Object.fromEntries(Object.entries(written).sort(([a], [b]) => a.localeCompare(b)));
writeFileSync(join(root, "assets/icon-src/manifest.json"), JSON.stringify({ sources, outputs: sorted }, null, 2) + "\n");
console.log("app icons rebuilt");
