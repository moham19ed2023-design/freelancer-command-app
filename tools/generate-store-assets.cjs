const { Jimp } = require("jimp");
const fs = require("fs");
const path = require("path");
const ROOT = path.join(__dirname, ".."); // requires: npm i --no-save jimp  (see docs/TOOLCHAIN.md)
const GREEN = 0x14663fff, GREEN_DARK = 0x0d4d2eff, GREEN_LIGHT = 0x1d8a56ff;
const CREAM = 0xf7f3e8ff, GOLD = 0xd9a441ff, GOLD_DARK = 0xb9822eff;

function px(img, x, y, color) {
  x = Math.round(x); y = Math.round(y);
  if (x < 0 || y < 0 || x >= img.bitmap.width || y >= img.bitmap.height) return;
  img.setPixelColor(color, x, y);
}
function inPoly(x, y, pts) {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [xi, yi] = pts[i], [xj, yj] = pts[j];
    if (((yi > y) !== (yj > y)) && (x < ((xj - xi) * (y - yi)) / (yj - yi) + xi)) inside = !inside;
  }
  return inside;
}
function fillPoly(img, pts, color) {
  const xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
  const x0 = Math.max(0, Math.floor(Math.min(...xs))), x1 = Math.min(img.bitmap.width - 1, Math.ceil(Math.max(...xs)));
  const y0 = Math.max(0, Math.floor(Math.min(...ys))), y1 = Math.min(img.bitmap.height - 1, Math.ceil(Math.max(...ys)));
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) if (inPoly(x + 0.5, y + 0.5, pts)) px(img, x, y, color);
}
function seg(img, a, b, w, color) {
  const pad = w;
  const x0 = Math.max(0, Math.floor(Math.min(a[0], b[0]) - pad)), x1 = Math.min(img.bitmap.width - 1, Math.ceil(Math.max(a[0], b[0]) + pad));
  const y0 = Math.max(0, Math.floor(Math.min(a[1], b[1]) - pad)), y1 = Math.min(img.bitmap.height - 1, Math.ceil(Math.max(a[1], b[1]) + pad));
  const dx = b[0] - a[0], dy = b[1] - a[1], len2 = dx * dx + dy * dy || 1;
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
    const t = Math.max(0, Math.min(1, ((x - a[0]) * dx + (y - a[1]) * dy) / len2));
    const cx = a[0] + t * dx, cy = a[1] + t * dy;
    if ((x - cx) ** 2 + (y - cy) ** 2 <= (w / 2) ** 2) px(img, x, y, color);
  }
}
function disc(img, cx, cy, r, color) {
  const x0 = Math.max(0, Math.floor(cx - r)), x1 = Math.min(img.bitmap.width - 1, Math.ceil(cx + r));
  const y0 = Math.max(0, Math.floor(cy - r)), y1 = Math.min(img.bitmap.height - 1, Math.ceil(cy + r));
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) if ((x - cx) ** 2 + (y - cy) ** 2 <= r * r) px(img, x, y, color);
}
function rrect(img, x0, y0, w, h, r, color) {
  for (let y = Math.floor(y0); y < y0 + h; y++) for (let x = Math.floor(x0); x < x0 + w; x++) {
    const cx = Math.max(x0 + r, Math.min(x0 + w - r, x)), cy = Math.max(y0 + r, Math.min(y0 + h - r, y));
    if ((x - cx) ** 2 + (y - cy) ** 2 <= r * r || (x >= x0 + r && x < x0 + w - r) || (y >= y0 + r && y < y0 + h - r)) px(img, x, y, color);
  }
}
// Glyph in unit box [0,1]x[0,1], mapped to size S at origin (ox,oy).
function drawGlyph(img, S, ox, oy) {
  const P = (x, y) => [ox + x * S, oy + y * S];
  const cover = [P(0.185, 0.315), P(0.5, 0.25), P(0.815, 0.315), P(0.815, 0.715), P(0.5, 0.775), P(0.185, 0.715)];
  fillPoly(img, cover, GOLD);
  fillPoly(img, [P(0.215, 0.33), P(0.5, 0.275), P(0.5, 0.74), P(0.215, 0.695)], CREAM);
  fillPoly(img, [P(0.5, 0.275), P(0.785, 0.33), P(0.785, 0.695), P(0.5, 0.74)], CREAM);
  seg(img, P(0.5, 0.275), P(0.5, 0.74), S * 0.026, GOLD_DARK);
  const lw = S * 0.034;
  [0.40, 0.50, 0.60].forEach(y => seg(img, P(0.27, y), P(0.45, y - 0.018), lw, GREEN));
  [0.38, 0.47].forEach(y => seg(img, P(0.545, y), P(0.68, y + 0.018), lw, GREEN));
  const cw = S * 0.072;
  seg(img, P(0.595, 0.535), P(0.695, 0.645), cw, GOLD);
  seg(img, P(0.695, 0.645), P(0.845, 0.415), cw, GOLD);
  disc(img, ...P(0.695, 0.645), cw / 2, GOLD);
}
function makeIcon(size, transparent) {
  const img = new Jimp({ width: size, height: size, color: transparent ? 0x00000000 : GREEN });
  if (transparent) drawGlyph(img, size * 0.66, size * 0.17, size * 0.17);
  else drawGlyph(img, size * 0.80, size * 0.10, size * 0.10);
  return img;
}
async function save(img, p) { fs.mkdirSync(path.dirname(p), { recursive: true }); await img.write(p); console.log("wrote", p, img.bitmap.width + "x" + img.bitmap.height); }

function rotRect(cx, cy, w, h, deg) {
  const a = (deg * Math.PI) / 180, c = Math.cos(a), s = Math.sin(a);
  return [[-w / 2, -h / 2], [w / 2, -h / 2], [w / 2, h / 2], [-w / 2, h / 2]].map(([x, y]) => [cx + x * c - y * s, cy + x * s + y * c]);
}

async function main() {
  const res = path.join(ROOT, "android/app/src/main/res");
  const store = path.join(ROOT, "docs/store-assets");
  await save(makeIcon(1024, false), path.join(store, "icon-source.png"));
  await save(makeIcon(512, false), path.join(store, "icon-512.png"));
  const legacy = { mdpi: 48, hdpi: 72, xhdpi: 96, xxhdpi: 144, xxxhdpi: 192 };
  const fg = { mdpi: 108, hdpi: 162, xhdpi: 216, xxhdpi: 324, xxxhdpi: 432 };
  for (const [d, s] of Object.entries(legacy)) {
    await save(makeIcon(s, false), path.join(res, `mipmap-${d}/ic_launcher.png`));
    await save(makeIcon(s, false), path.join(res, `mipmap-${d}/ic_launcher_round.png`));
    await save(makeIcon(fg[d], true), path.join(res, `mipmap-${d}/ic_launcher_foreground.png`));
  }
  // Splash screens: brand green canvas, glyph centered at each existing size.
  const splashFiles = [];
  for (const e of fs.readdirSync(res)) {
    if (e.startsWith("drawable")) {
      const p = path.join(res, e, "splash.png");
      if (fs.existsSync(p)) splashFiles.push(p);
    }
  }
  for (const p of splashFiles) {
    const old = await Jimp.read(p);
    const w = old.bitmap.width, h = old.bitmap.height;
    const img = new Jimp({ width: w, height: h, color: GREEN });
    const S = Math.min(w, h) * 0.42;
    drawGlyph(img, S, (w - S) / 2, (h - S) / 2);
    await save(img, p);
  }
  // Feature graphic 1024x500 (no text): paper + phone + coins + glyph.
  const W = 1024, H = 500;
  const img = new Jimp({ width: W, height: H, color: GREEN });
  disc(img, 60, 500, 220, GREEN_DARK); disc(img, 1020, 0, 200, GREEN_DARK);
  disc(img, 180, 60, 90, GREEN_LIGHT); disc(img, 940, 430, 110, GREEN_LIGHT);
  // Rotated invoice paper, right-center.
  const paper = rotRect(600, 255, 300, 370, -10);
  fillPoly(img, paper, CREAM);
  const a = (-10 * Math.PI) / 180, dir = [Math.cos(a), Math.sin(a)], side = [-dir[1], dir[0]];
  const onPaper = (u, v) => [600 + dir[0] * u + side[0] * v, 255 + dir[1] * u + side[1] * v];
  [-120, -70, -20, 30].forEach(v => seg(img, onPaper(-105, v), onPaper(105, v), 13, GREEN_LIGHT));
  seg(img, onPaper(-105, -155), onPaper(25, -155), 20, GOLD);
  disc(img, ...onPaper(105, 105), 26, GOLD); disc(img, ...onPaper(105, 105), 15, GOLD_DARK);
  // Phone with abstract dashboard bars.
  rrect(img, 792, 62, 186, 376, 26, CREAM);
  rrect(img, 806, 96, 158, 300, 14, GREEN_DARK);
  [70, 110, 88, 130].forEach((bh, i) => {
    const bx = 822 + i * 34, by = 396 - bh;
    rrect(img, bx, by, 22, bh, 6, i === 3 ? GOLD : CREAM);
  });
  disc(img, 885, 415, 10, GREEN_DARK);
  // Coins bottom-left of the paper.
  [[520, 438, 34], [585, 462, 26]].forEach(([x, y, r]) => { disc(img, x, y, r, GOLD); disc(img, x, y, r * 0.62, GOLD_DARK); disc(img, x, y, r * 0.3, GOLD); });
  drawGlyph(img, 150, 48, 315);
  await save(img, path.join(store, "feature-graphic-1024x500.png"));
}
main().then(() => console.log("DONE")).catch(e => { console.error(e); process.exit(1); });
