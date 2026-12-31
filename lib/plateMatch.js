// Chinese names too small to read as text: 龜懶趴火欸 on an 869 px wide
// screenshot (Hakir 12.31) is 9 px tall, and no OCR setting got more than its
// 火 right. The other way around works: draw each all-Chinese name on the
// Growth Rate list at the nameplate's size and see which one fits its pixels.
// Measured there: the right name fits 0.78, look-alikes sharing three of the
// five characters 0.65 at most, unrelated names under 0.55.
//
// attendanceOcr.js keeps the pixels of every unclear nameplate (`plate`,
// shaded by closeness to the name color); this only needs those and the list.
const sharp = require('sharp');
const { matchToRoster } = require('./rosterMatch');

const MIN_CHARS = 4; // shorter names have too little shape to tell apart
const MIN_FIT = 0.7;
const MIN_LEAD = 0.08; // over the next best name on the list
// The game's font isn't one of these, but they're close; both come with
// Windows. Without them (or any Chinese font) nothing fits and nothing is added.
const FONTS = ['Microsoft YaHei', 'Microsoft JhengHei'];
const isHanName = (name) => new RegExp(`^\\p{Script=Han}{${MIN_CHARS},12}$`, 'u').test(name);

// The name in white on black, cut to its ink.
const drawn = new Map();
function drawName(name, font) {
  const key = `${font}|${name}`;
  if (!drawn.has(key)) {
    if (drawn.size > 500) drawn.clear();
    drawn.set(key, (async () => {
      const { data, info: { width: W, height: H, channels } } = await sharp({ text: { text: `<span foreground="white">${name}</span>`, font: `${font} 40`, dpi: 72, rgba: true } })
        .flatten({ background: '#000' }).raw().toBuffer({ resolveWithObject: true });
      let x0 = W, x1 = -1, y0 = H, y1 = -1;
      const grey = Buffer.alloc(W * H);
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
        const v = (grey[y * W + x] = data[(y * W + x) * channels]);
        if (v <= 90) continue;
        x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
      }
      if (x1 < 0) return null;
      return sharp(grey, { raw: { width: W, height: H, channels: 1 } }).extract({ left: x0, top: y0, width: x1 - x0 + 1, height: y1 - y0 + 1 }).png().toBuffer();
    })().catch(() => null));
  }
  return drawn.get(key);
}

// How alike the drawn name and the plate are with its corner at ox, oy:
// 1 = same picture, 0 = unrelated.
function correlation(plate, T, w, h, ox, oy) {
  const n = w * h;
  let sa = 0, sb = 0, saa = 0, sbb = 0, sab = 0;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const a = plate.data[(y + oy) * plate.w + x + ox], b = T[y * w + x];
    sa += a; sb += b; saa += a * a; sbb += b * b; sab += a * b;
  }
  return (sab - (sa * sb) / n) / Math.sqrt((saa - (sa * sa) / n) * (sbb - (sb * sb) / n) + 1e-6);
}

// Best fit of `name` over the sizes and positions the plate allows.
async function fitName(plate, name) {
  let best = 0;
  for (const font of FONTS) {
    const img = await drawName(name, font);
    if (!img) continue;
    for (let w = plate.textW - 2; w <= plate.textW + 2; w++) for (let h = plate.textH - 1; h <= plate.textH + 1; h++) {
      if (w > plate.w || h > plate.h) continue;
      const T = await sharp(img).resize(w, h, { fit: 'fill', kernel: 'cubic' }).blur(0.5).extractChannel(0).raw().toBuffer();
      for (let oy = 0; oy <= plate.h - h; oy++) for (let ox = 0; ox <= plate.w - w; ox++) best = Math.max(best, correlation(plate, T, w, h, ox, oy));
    }
  }
  return best;
}

/**
 * The readings, with the fitting name added to the nameplates that no text
 * reading could place.
 * @param {Array} readings  readNamesFromScreenshot's
 * @param {string[]} roster  known member names
 */
async function fitChineseNames(readings, roster) {
  const names = [...new Set((roster || []).map((n) => String(n).trim().normalize('NFC')))].filter(isHanName);
  if (!names.length) return readings;
  const out = [];
  for (const r of readings) {
    out.push(r);
    if (!r.plate) continue;
    const [text] = matchToRoster([r], roster);
    if (text && (text.status === 'exact' || (text.status === 'corrected' && text.confident))) continue;
    const plate = { ...r.plate, data: Buffer.from(r.plate.data, 'base64') };
    const fits = [];
    for (const name of names) {
      // Chinese characters are about as wide as they're tall.
      const shape = plate.textW / plate.textH / [...name].length;
      if (shape > 0.8 && shape < 1.35) fits.push({ name, fit: await fitName(plate, name) });
    }
    fits.sort((a, b) => b.fit - a.fit);
    if (process.env.ATTENDANCE_OCR_DEBUG && fits.length) console.log(`[fit] ${r.name}:`, fits.slice(0, 3).map((f) => `${f.name} ${f.fit.toFixed(2)}`).join(', '));
    if (!fits.length || fits[0].fit < MIN_FIT || fits[0].fit - (fits[1]?.fit || 0) < MIN_LEAD) continue;
    out[out.length - 1] = { ...r, alternatives: [...(r.alternatives || []), fits[0].name], strong: [...(r.strong || []), fits[0].name] };
  }
  return out;
}

module.exports = { fitChineseNames };
