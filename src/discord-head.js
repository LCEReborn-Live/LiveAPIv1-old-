import { crc32, deflateSync } from 'node:zlib';
import { PNG } from 'pngjs';

// Same two 8x8 layers as renderSkinFace in the website's app.js.
export function profileHead(skinPng) {
  const bytes = Buffer.from(skinPng);
  if (bytes.length < 33 || bytes.readUInt32BE(16) !== 64 || ![32, 64].includes(bytes.readUInt32BE(20)))
    throw new Error('Invalid skin dimensions');
  const skin = PNG.sync.read(bytes);
  const face = new PNG({ width: 64, height: 64 });
  for (let y = 0; y < 64; y++) {
    for (let x = 0; x < 64; x++) {
      const base = ((8 + (y >> 3)) * skin.width + 8 + (x >> 3)) * 4;
      const hat = base + 32 * 4;
      const out = (y * 64 + x) * 4;
      const overlay = skin.data[hat + 3] / 255;
      const under = skin.data[base + 3] / 255 * (1 - overlay);
      const alpha = overlay + under;
      if (!alpha) continue;
      for (let c = 0; c < 3; c++)
        face.data[out + c] = Math.round((skin.data[hat + c] * overlay + skin.data[base + c] * under) / alpha);
      face.data[out + 3] = Math.round(alpha * 255);
    }
  }
  return PNG.sync.write(face);
}

const colors = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';

function chunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length);
  out.write(type, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, -4)), out.length - 4);
  return out;
}

// Each of the 64 face pixels has three 6-bit color channels, or "..." for transparent.
export function discordHead(pixels) {
  if (pixels.length === 173) return cubePortrait(pixels);
  if (pixels.length !== 192 || !/^(?:[A-Za-z0-9_-]{3}|\.{3}){64}$/.test(pixels)) return null;
  const size = 64;
  const stride = 1 + size * 4; // PNG filter byte followed by RGBA.
  const rows = Buffer.alloc(stride * size);
  for (let i = 0; i < 64; i++) {
    if (pixels[i * 3] === '.') continue;
    const rgba = Buffer.from([0, 1, 2].map(c => Math.round(colors.indexOf(pixels[i * 3 + c]) * 255 / 63)).concat(255));
    for (let y = 0; y < 8; y++) {
      const start = (Math.floor(i / 8) * 8 + y) * stride + 1 + (i % 8) * 32;
      rows.fill(rgba, start, start + 32);
    }
  }
  return png(size, rows);
}

function png(size, rows) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8;
  header[9] = 6;
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
}

function cubePortrait(encoded) {
  if (!/^[A-Za-z0-9_-]{173}$/.test(encoded)) return null;
  const palette = [[0, 0, 0, 0]];
  for (let i = 0; i < 45; i += 3) {
    const rgb = Array.from(encoded.slice(i, i + 3), c => Math.round(colors.indexOf(c) * 255 / 63));
    palette.push([...rgb, 255]);
  }
  const texels = [];
  let bits = 0, count = 0;
  for (const c of encoded.slice(45)) {
    bits = (bits << 6) | colors.indexOf(c);
    count += 6;
    while (count >= 4) {
      count -= 4;
      texels.push(palette[(bits >>> count) & 15]);
    }
  }
  const size = 128;
  const rows = Buffer.alloc((1 + size * 4) * size);
  // Draw the three textured parallelograms in a transparent square.
  function face(first, x0, y0, ux, uy, vx, vy, light) {
    const det = ux * vy - uy * vx;
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const dx = x + 0.5 - x0, dy = y + 0.5 - y0;
        const u = (dx * vy - dy * vx) / det, v = (dy * ux - dx * uy) / det;
        if (u < 0 || u >= 1 || v < 0 || v >= 1) continue;
        const color = texels[first + Math.floor(v * 8) * 8 + Math.floor(u * 8)];
        const at = y * (1 + 4 * size) + 1 + x * 4;
        for (let c = 0; c < 3; c++) rows[at + c] = Math.round(color[c] * light);
        rows[at + 3] = color[3];
      }
    }
  }
  face(128, 46, 7, 71, 19, -35, 21, 1.0); // top
  face(64, 82, 47, 35, -21, 0, 72, 0.76); // right
  face(0, 11, 28, 71, 19, 0, 72, 0.96);   // front
  return png(size, rows);
}
