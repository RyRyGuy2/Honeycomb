#!/usr/bin/env node
/**
 * Builds the Honeycomb Remote phone app.
 *
 * The browser build is deliberately separate from the desktop build: it gets its
 * own TypeScript configuration with no Node or Electron types, and emits a flat
 * bundle that both GitHub Pages and the PC gateway can serve.
 */
import { execFileSync } from "node:child_process";
import { copyFile, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";

const root = fileURLToPath(new URL("..", import.meta.url));
const compiled = join(root, "dist/pwa");
const output = join(root, "dist/remote-web");

/** Rewrites the shared contract import to the flat bundle layout. */
function flatten(source) {
  return source
    .replace(/(["'])(?:\.\.\/)+src\/shared\/remote-contracts\.js\1/g, '"./remote-contracts.js"')
    .replace(/(["'])\.\.\/\.\.\/src\/shared\/remote-contracts\.js\1/g, '"./remote-contracts.js"');
}

/* ------------------------------------------------------------------- icons */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

/** A flat RGBA PNG, so the icons need no image tooling or third-party dependency. */
function encodePng(width, height, pixels) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;      // bit depth
  header[9] = 6;      // truecolour with alpha
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    const row = y * (width * 4 + 1);
    raw[row] = 0;     // no filter
    pixels.copy(raw, row + 1, y * width * 4, (y + 1) * width * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

/** Distance to a hexagon edge, for a flat-top cell centred in its own box. */
function hexDistance(x, y, radius) {
  const dx = Math.abs(x);
  const dy = Math.abs(y);
  return Math.max(dy, dx * 0.8660254 + dy * 0.5) / radius;
}

function drawIcon(size, { padding, background }) {
  const pixels = Buffer.alloc(size * size * 4);
  const centre = size / 2;
  // Seven cells: one centre and a ring at 2 × 0.866 of a hex's circumradius.
  // Keeping the ring spacing at 1.72r means the whole flower spans 2.72r.
  const radius = (size / 2 - padding) / 2.72;
  const cells = [
    [0, -1], [0, 1], [-0.8660254, -0.5], [-0.8660254, 0.5], [0.8660254, -0.5], [0.8660254, 0.5], [0, 0],
  ];
  const spacing = radius * 1.72;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const px = x + 0.5 - centre;
      const py = y + 0.5 - centre;
      let color = background;
      for (const [cx, cy] of cells) {
        const distance = hexDistance(px - cx * spacing, py - cy * spacing, radius);
        if (distance <= 1) {
          // A soft amber gradient, brighter towards the top-left of each cell.
          const shade = Math.max(0, Math.min(1, 0.55 + (1 - distance) * 0.3 - py / size * 0.25));
          color = [
            Math.round(255),
            Math.round(150 + shade * 60),
            Math.round(10 + shade * 40),
            255,
          ];
          if (distance > 0.93) color = [145, 81, 31, 255];
        }
      }
      const offset = (y * size + x) * 4;
      pixels[offset] = color[0];
      pixels[offset + 1] = color[1];
      pixels[offset + 2] = color[2];
      pixels[offset + 3] = color[3];
    }
  }
  return encodePng(size, size, pixels);
}

async function writeIcons(directory) {
  const icons = join(directory, "icons");
  await mkdir(icons, { recursive: true });
  await copyFile(join(root, "pwa/public/icons/icon.svg"), join(icons, "icon.svg"));
  const dark = [30, 30, 30, 255];
  await writeFile(join(icons, "icon-192.png"), drawIcon(192, { padding: 12, background: dark }));
  await writeFile(join(icons, "icon-512.png"), drawIcon(512, { padding: 32, background: dark }));
  // A maskable icon keeps its content inside the safe zone so a launcher can crop it.
  await writeFile(join(icons, "icon-maskable-512.png"), drawIcon(512, { padding: 84, background: dark }));
  await writeFile(join(icons, "apple-touch-icon.png"), drawIcon(180, { padding: 8, background: dark }));
}

/* -------------------------------------------------------------------- build */

async function build() {
  await rm(compiled, { recursive: true, force: true });
  await rm(output, { recursive: true, force: true });
  execFileSync(process.execPath, [join(root, "node_modules/typescript/bin/tsc"), "-p", join(root, "pwa/tsconfig.json")], {
    cwd: root, stdio: "inherit",
  });
  await mkdir(output, { recursive: true });
  // Public assets are copied as-is; they are the only files published.
  for (const entry of await readdir(join(root, "pwa/public"), { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    await copyFile(join(root, "pwa/public", entry.name), join(output, entry.name));
  }
  const emitted = join(compiled, "pwa/src");
  for (const entry of await readdir(emitted, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".js")) continue;
    const source = await readFile(join(emitted, entry.name), "utf8");
    await writeFile(join(output, entry.name), flatten(source));
  }
  // The shared contract compiles beside the PWA sources, because it sits outside
  // the PWA folder; the browser bundle needs it as a flat sibling.
  const contracts = await readFile(join(compiled, "src/shared/remote-contracts.js"), "utf8");
  await writeFile(join(output, "remote-contracts.js"), contracts);
  await writeIcons(output);
  // A version file lets the phone show "Update required" against the gateway.
  await writeFile(join(output, "version.json"), JSON.stringify({
    protocolVersion: 1,
    builtAt: new Date().toISOString(),
  }));
  const files = await readdir(output);
  console.log(`Built Honeycomb Remote into dist/remote-web (${files.length} files).`);
}

await build();
