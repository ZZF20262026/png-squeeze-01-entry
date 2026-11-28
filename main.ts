// png-squeeze entry: lossless PNG recompressor.
// Reads each /input/<id>/image.png (RGBA, colour type 6), re-encodes the exact
// same pixels as the smallest PNG it can build from a bounded set of
// deterministic candidates: colour-type reduction (palette / grey / grey+alpha
// / RGB / RGBA), per-row adaptive filtering scored by MSAD, an all-Paeth
// candidate, and zlib level 9 under a couple of strategies. Node built-ins only.
import { readFileSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { inflateSync, deflateSync, constants } from 'node:zlib';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// ---------- CRC32 (PNG chunk checksums) ----------
const CRC_TABLE = new Int32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c;
}
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}
const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// ---------- PNG decoding (input is type 6 / 8-bit; unfilters implemented) ----------
function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function decodePng(buf) {
  let width = 0, height = 0, colorType = -1, bitDepth = 0, interlace = 0;
  const idat = [];
  let off = 8;
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    off += 12 + len;
  }
  if (colorType !== 6 || bitDepth !== 8 || interlace !== 0) return null;
  const raw = inflateSync(Buffer.concat(idat));
  const bpp = 4;
  const rowBytes = width * bpp;
  const px = new Uint8Array(width * height * bpp);
  let prev = new Uint8Array(rowBytes);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (rowBytes + 1)];
    const src = raw.subarray(y * (rowBytes + 1) + 1, (y + 1) * (rowBytes + 1));
    const dst = px.subarray(y * rowBytes, (y + 1) * rowBytes);
    if (f === 0) {
      dst.set(src);
    } else if (f === 1) {
      for (let i = 0; i < rowBytes; i++) dst[i] = (src[i] + (i >= bpp ? dst[i - bpp] : 0)) & 0xff;
    } else if (f === 2) {
      for (let i = 0; i < rowBytes; i++) dst[i] = (src[i] + prev[i]) & 0xff;
    } else if (f === 3) {
      for (let i = 0; i < rowBytes; i++) {
        const l = i >= bpp ? dst[i - bpp] : 0;
        dst[i] = (src[i] + ((l + prev[i]) >> 1)) & 0xff;
      }
    } else if (f === 4) {
      for (let i = 0; i < rowBytes; i++) {
        const l = i >= bpp ? dst[i - bpp] : 0;
        const u = prev[i];
        const ul = i >= bpp ? prev[i - bpp] : 0;
        dst[i] = (src[i] + paeth(l, u, ul)) & 0xff;
      }
    } else {
      return null;
    }
    prev = dst;
  }
  return { width, height, px };
}

// ---------- Analysis: pick the smallest exact colour representation ----------
function analyse(px, npix) {
  const palette = new Map(); // rgba32 -> palette index
  let paletteFull = false;
  let allGrey = true;
  let anyAlpha = false;
  for (let i = 0; i < npix; i++) {
    const o = i * 4;
    const r = px[o], g = px[o + 1], b = px[o + 2], a = px[o + 3];
    if (r !== g || g !== b) allGrey = false;
    if (a !== 255) anyAlpha = true;
    if (!paletteFull) {
      const key = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
      if (!palette.has(key)) {
        if (palette.size >= 256) paletteFull = true;
        else palette.set(key, palette.size);
      }
    }
  }
  return { palette: paletteFull ? null : palette, allGrey, anyAlpha };
}

function buildChannels(px, npix, plan) {
  // Returns { data: Uint8Array of encoded (unfiltered) rows, bpp }
  const { kind, palette } = plan;
  if (kind === 3) {
    const data = new Uint8Array(npix);
    for (let i = 0; i < npix; i++) {
      const o = i * 4;
      const key = ((px[o] << 24) | (px[o + 1] << 16) | (px[o + 2] << 8) | px[o + 3]) >>> 0;
      data[i] = palette.get(key);
    }
    return { data, bpp: 1 };
  }
  if (kind === 0) {
    const data = new Uint8Array(npix);
    for (let i = 0; i < npix; i++) data[i] = px[i * 4];
    return { data, bpp: 1 };
  }
  if (kind === 4) {
    const data = new Uint8Array(npix * 2);
    for (let i = 0; i < npix; i++) {
      data[i * 2] = px[i * 4];
      data[i * 2 + 1] = px[i * 4 + 3];
    }
    return { data, bpp: 2 };
  }
  if (kind === 2) {
    const data = new Uint8Array(npix * 3);
    for (let i = 0; i < npix; i++) {
      data[i * 3] = px[i * 4];
      data[i * 3 + 1] = px[i * 4 + 1];
      data[i * 3 + 2] = px[i * 4 + 2];
    }
    return { data, bpp: 3 };
  }
  return { data: px, bpp: 4 };
}

// ---------- Filtering ----------
// Score of a filtered row under MSAD: sum of |signed byte|.
function msadScore(row, len) {
  let s = 0;
  for (let i = 0; i < len; i++) {
    const v = row[i];
    s += v < 128 ? v : 256 - v;
  }
  return s;
}

function filterRowInto(kind, src, prev, bpp, dst) {
  const len = src.length;
  if (kind === 0) {
    dst.set(src);
  } else if (kind === 1) {
    for (let i = 0; i < len; i++) dst[i] = (src[i] - (i >= bpp ? src[i - bpp] : 0)) & 0xff;
  } else if (kind === 2) {
    for (let i = 0; i < len; i++) dst[i] = (src[i] - prev[i]) & 0xff;
  } else if (kind === 3) {
    for (let i = 0; i < len; i++) {
      const l = i >= bpp ? src[i - bpp] : 0;
      dst[i] = (src[i] - ((l + prev[i]) >> 1)) & 0xff;
    }
  } else {
    for (let i = 0; i < len; i++) {
      const l = i >= bpp ? src[i - bpp] : 0;
      const u = prev[i];
      const ul = i >= bpp ? prev[i - bpp] : 0;
      dst[i] = (src[i] - paeth(l, u, ul)) & 0xff;
    }
  }
}

// mode 'msad': choose each row's filter by MSAD over all five.
// mode 'paeth': every row Paeth.
function filterImage(data, width, height, bpp, mode) {
  const rowBytes = width * bpp;
  const out = new Uint8Array(height * (rowBytes + 1));
  const scratch = new Uint8Array(rowBytes);
  const best = new Uint8Array(rowBytes);
  let prev = new Uint8Array(rowBytes);
  for (let y = 0; y < height; y++) {
    const src = data.subarray(y * rowBytes, (y + 1) * rowBytes);
    const oRow = y * (rowBytes + 1);
    if (mode === 'paeth') {
      out[oRow] = 4;
      filterRowInto(4, src, prev, bpp, scratch);
      out.set(scratch, oRow + 1);
    } else {
      let bestKind = 0, bestScore = Infinity;
      for (let f = 0; f < 5; f++) {
        filterRowInto(f, src, prev, bpp, scratch);
        const s = msadScore(scratch, rowBytes);
        if (s < bestScore) {
          bestScore = s;
          bestKind = f;
          best.set(scratch);
        }
      }
      out[oRow] = bestKind;
      out.set(best, oRow + 1);
    }
    prev = src;
  }
  return out;
}

// ---------- PNG writing ----------
function writePng(width, height, colorType, plte, trns, idatPayload) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = colorType;
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter method
  ihdr[12] = 0; // no interlace
  const parts = [PNG_SIG, chunk('IHDR', ihdr)];
  if (plte) parts.push(chunk('PLTE', plte));
  if (trns) parts.push(chunk('tRNS', trns));
  parts.push(chunk('IDAT', idatPayload));
  parts.push(chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}

function compressImage(img) {
  const { width, height, px } = img;
  const npix = width * height;
  const info = analyse(px, npix);

  // Every colour representation that reproduces the pixels exactly; each is
  // compressed and the smallest file wins. Palette entries are ordered by
  // their RGBA value so neighbouring shades get neighbouring indices and the
  // filters see small residuals (a first-appearance order scrambles them).
  const plans = [];
  if (info.palette) {
    const sorted = new Map();
    for (const key of [...info.palette.keys()].sort((a, b) => a - b)) {
      sorted.set(key, sorted.size);
    }
    plans.push({ kind: 3, palette: sorted });
  }
  if (info.allGrey && !info.anyAlpha) plans.push({ kind: 0 });
  if (info.allGrey && info.anyAlpha) plans.push({ kind: 4 });
  if (!info.anyAlpha && !info.allGrey) plans.push({ kind: 2 });
  if (plans.length === 0) plans.push({ kind: 6 });

  let best = null;
  for (const plan of plans) {
    const { data, bpp } = buildChannels(px, npix, plan);

    let plte = null, trns = null;
    if (plan.kind === 3) {
      plte = Buffer.alloc(plan.palette.size * 3);
      let lastAlpha = -1;
      const alphas = new Uint8Array(plan.palette.size).fill(255);
      for (const [key, idx] of plan.palette) {
        plte[idx * 3] = (key >>> 24) & 0xff;
        plte[idx * 3 + 1] = (key >>> 16) & 0xff;
        plte[idx * 3 + 2] = (key >>> 8) & 0xff;
        const a = key & 0xff;
        alphas[idx] = a;
        if (a !== 255) lastAlpha = Math.max(lastAlpha, idx);
      }
      if (lastAlpha >= 0) trns = Buffer.from(alphas.subarray(0, lastAlpha + 1));
    }

    // Candidate filtered streams and deflate settings, bounded by data size.
    const streams = [
      { filtered: filterImage(data, width, height, bpp, 'msad'), strategies: [0, constants.Z_FILTERED] },
      { filtered: filterImage(data, width, height, bpp, 'paeth'), strategies: [0, constants.Z_FILTERED] },
    ];
    if (bpp <= 2) streams[0].strategies.push(constants.Z_RLE);

    for (const { filtered, strategies } of streams) {
      for (const strategy of strategies) {
        const payload = deflateSync(filtered, { level: 9, strategy });
        const png = writePng(width, height, plan.kind, plte, trns, payload);
        if (!best || png.length < best.length) best = png;
      }
    }
  }
  return best;
}

// ---------- Main ----------
for (const id of readdirSync(INPUT_DIR).sort()) {
  const srcPath = join(INPUT_DIR, id, 'image.png');
  const outDir = join(OUTPUT_DIR, id);
  mkdirSync(outDir, { recursive: true });
  const src = readFileSync(srcPath);
  const img = decodePng(src);
  let out;
  if (!img) {
    out = src; // unexpected input shape: the stored PNG is itself a valid answer
  } else {
    out = compressImage(img);
    if (out.length > 4194304) out = src; // stay inside the 4 MiB cap no matter what
  }
  writeFileSync(join(outDir, 'image.png'), out);
}
