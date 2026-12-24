import fs from "node:fs";
import path from "node:path";
import { chromium } from "@playwright/test";

const ICONS_DIR = path.resolve("src-tauri/icons");

/**
 * Build a 100% Windows-spec-compliant multi-resolution .ico file:
 * - Sizes <= 128 use uncompressed 32-bit BGRA DIB (BITMAPINFOHEADER + bottom-up pixels + 1bpp AND mask)
 *   so NSIS makensis, tauri-winres, LoadIcon, and legacy Explorer views all parse cleanly.
 * - Size 256 uses PNG payload (standard Vista+ ICO format).
 */
function buildIco(frames) {
  const count = frames.length;
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type = 1 (icon)
  header.writeUInt16LE(count, 4);

  const entries = [];
  const payloads = [];
  let offset = 6 + count * 16;

  for (const frame of frames) {
    let payload;
    if (frame.size >= 256) {
      payload = frame.pngBuffer;
    } else {
      const w = frame.size;
      const h = frame.size;
      const rgba = frame.rgba;
      const xorSize = w * h * 4;
      const andStride = Math.ceil(w / 32) * 4;
      const andSize = andStride * h;
      const dib = Buffer.alloc(40 + xorSize + andSize);

      // BITMAPINFOHEADER
      dib.writeUInt32LE(40, 0); // biSize
      dib.writeInt32LE(w, 4); // biWidth
      dib.writeInt32LE(h * 2, 8); // biHeight (XOR + AND)
      dib.writeUInt16LE(1, 12); // biPlanes
      dib.writeUInt16LE(32, 14); // biBitCount
      dib.writeUInt32LE(0, 16); // biCompression (BI_RGB)
      dib.writeUInt32LE(xorSize + andSize, 20); // biSizeImage

      // Bottom-up BGRA pixels
      let dst = 40;
      for (let y = h - 1; y >= 0; y--) {
        for (let x = 0; x < w; x++) {
          const src = (y * w + x) * 4;
          dib[dst++] = rgba[src + 2]; // B
          dib[dst++] = rgba[src + 1]; // G
          dib[dst++] = rgba[src + 0]; // R
          dib[dst++] = rgba[src + 3]; // A
        }
      }

      // 1-bpp AND mask (bit=1 means transparent)
      const andBase = 40 + xorSize;
      for (let y = h - 1; y >= 0; y--) {
        const rowOff = andBase + (h - 1 - y) * andStride;
        for (let x = 0; x < w; x++) {
          const a = rgba[(y * w + x) * 4 + 3];
          if (a < 16) {
            dib[rowOff + (x >> 3)] |= 0x80 >> (x & 7);
          }
        }
      }
      payload = dib;
    }

    const entry = Buffer.alloc(16);
    entry.writeUInt8(frame.size >= 256 ? 0 : frame.size, 0);
    entry.writeUInt8(frame.size >= 256 ? 0 : frame.size, 1);
    entry.writeUInt8(0, 2);
    entry.writeUInt8(0, 3);
    entry.writeUInt16LE(1, 4);
    entry.writeUInt16LE(32, 6);
    entry.writeUInt32LE(payload.length, 8);
    entry.writeUInt32LE(offset, 12);

    entries.push(entry);
    payloads.push(payload);
    offset += payload.length;
  }

  return Buffer.concat([header, ...entries, ...payloads]);
}

async function rasterizeSvg(page, svgMarkup, size) {
  await page.setViewportSize({ width: size, height: size });
  const encoded = Buffer.from(svgMarkup, "utf8").toString("base64");
  const rgbaArr = await page.evaluate(
    async ({ b64, sz }) => {
      const img = new Image();
      img.width = sz;
      img.height = sz;
      await new Promise((resolve, reject) => {
        img.onload = resolve;
        img.onerror = reject;
        img.src = `data:image/svg+xml;base64,${b64}`;
      });
      const canvas = document.createElement("canvas");
      canvas.width = sz;
      canvas.height = sz;
      const ctx = canvas.getContext("2d");
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = "high";
      ctx.clearRect(0, 0, sz, sz);
      ctx.drawImage(img, 0, 0, sz, sz);
      const data = ctx.getImageData(0, 0, sz, sz).data;
      return Array.from(data);
    },
    { b64: encoded, sz: size }
  );

  // Also grab PNG bytes via canvas.toDataURL for crisp PNG files
  const pngBase64 = await page.evaluate(
    async ({ b64, sz }) => {
      const img = new Image();
      await new Promise((resolve, reject) => {
        img.onload = resolve;
        img.onerror = reject;
        img.src = `data:image/svg+xml;base64,${b64}`;
      });
      const canvas = document.createElement("canvas");
      canvas.width = sz;
      canvas.height = sz;
      const ctx = canvas.getContext("2d");
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(img, 0, 0, sz, sz);
      return canvas.toDataURL("image/png").split(",")[1];
    },
    { b64: encoded, sz: size }
  );

  return {
    size,
    rgba: Buffer.from(rgbaArr),
    pngBuffer: Buffer.from(pngBase64, "base64"),
  };
}

async function main() {
  const appSvg = fs.readFileSync(path.join(ICONS_DIR, "emde-app.svg"), "utf8");
  const mdSvg = fs.readFileSync(path.join(ICONS_DIR, "emde-md.svg"), "utf8");

  const browser = await chromium.launch();
  const page = await browser.newPage();

  const icoSizes = [16, 24, 32, 48, 64, 128, 256];
  const appFrames = [];
  for (const sz of icoSizes) {
    appFrames.push(await rasterizeSvg(page, appSvg, sz));
  }
  const app512 = await rasterizeSvg(page, appSvg, 512);

  // Write Tauri standard PNGs
  fs.writeFileSync(path.join(ICONS_DIR, "32x32.png"), appFrames.find((f) => f.size === 32).pngBuffer);
  fs.writeFileSync(path.join(ICONS_DIR, "128x128.png"), appFrames.find((f) => f.size === 128).pngBuffer);
  fs.writeFileSync(path.join(ICONS_DIR, "128x128@2x.png"), appFrames.find((f) => f.size === 256).pngBuffer);
  fs.writeFileSync(path.join(ICONS_DIR, "icon.png"), app512.pngBuffer);

  // Write Windows Store / Start Menu tile PNGs
  const storeSizes = [
    ["Square30x30Logo.png", 30],
    ["Square44x44Logo.png", 44],
    ["Square71x71Logo.png", 71],
    ["Square89x89Logo.png", 89],
    ["Square107x107Logo.png", 107],
    ["Square142x142Logo.png", 142],
    ["Square150x150Logo.png", 150],
    ["Square284x284Logo.png", 284],
    ["Square310x310Logo.png", 310],
    ["StoreLogo.png", 50],
  ];
  for (const [name, sz] of storeSizes) {
    const f = await rasterizeSvg(page, appSvg, sz);
    fs.writeFileSync(path.join(ICONS_DIR, name), f.pngBuffer);
  }

  // Write multi-resolution Windows app icon.ico
  fs.writeFileSync(path.join(ICONS_DIR, "icon.ico"), buildIco(appFrames));

  // Rasterize and write .md document icon (md-doc.ico + 256px preview png)
  const mdFrames = [];
  for (const sz of icoSizes) {
    mdFrames.push(await rasterizeSvg(page, mdSvg, sz));
  }
  fs.writeFileSync(path.join(ICONS_DIR, "md-doc.ico"), buildIco(mdFrames));
  fs.writeFileSync(path.join(ICONS_DIR, "md-doc-256.png"), mdFrames.find((f) => f.size === 256).pngBuffer);

  // Also place crisp favicon SVG in public/
  fs.mkdirSync(path.resolve("public"), { recursive: true });
  fs.copyFileSync(path.join(ICONS_DIR, "emde-app.svg"), path.resolve("public/emde-icon.svg"));

  await browser.close();
  console.log("Generated all EMDE app & document icons successfully.");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
