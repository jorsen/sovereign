// Small thumbnails of the Growth Rate screenshots. The page draws them at
// 64 x 40 px, but each thumbnail used to download the full screenshot
// (about 1-3 MB from the database, 140 of them on the page). A thumbnail
// is 192 px wide WebP, about 5 KB, made once and kept on this PC's disk,
// so later visits don't load any screenshot from the database.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const sharp = require('sharp');

const DIR = path.join(os.tmpdir(), 'sovereign-thumbs');
const WIDTH = 192; // 3x the drawn width, sharp on high-DPI screens

const fileFor = (key) => path.join(DIR, `${crypto.createHash('sha1').update(key).digest('hex')}.webp`);

/**
 * The thumbnail for `key` (which must change whenever the picture does),
 * made from loadImage() the first time. Null when there's no picture.
 */
async function getThumb(key, loadImage) {
  const file = fileFor(key);
  const kept = await fs.promises.readFile(file).catch(() => null);
  if (kept) return kept;
  const image = await loadImage();
  if (!image || !image.length) return null;
  const thumb = await sharp(image).rotate().resize({ width: WIDTH, withoutEnlargement: true }).webp({ quality: 70 }).toBuffer();
  await fs.promises.mkdir(DIR, { recursive: true }).catch(() => {});
  await fs.promises.writeFile(file, thumb).catch(() => {}); // no disk: just made again next time
  return thumb;
}

const hasThumb = (key) => fs.existsSync(fileFor(key));

async function sendThumb(res, key, loadImage) {
  const thumb = await getThumb(key, loadImage);
  if (!thumb) return res.status(204).end();
  res.set('Content-Type', 'image/webp');
  res.set('Cache-Control', 'private, max-age=2592000'); // the URL changes when the picture does
  res.send(thumb);
}

module.exports = { getThumb, hasThumb, sendThumb };
