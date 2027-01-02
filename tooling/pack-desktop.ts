import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { deflateSync, inflateSync } from "node:zlib";

const root = join(import.meta.dir, "..");
const desktop = join(root, "apps", "desktop");
const stage = join(desktop, "pack-stage");
const maintainerEmail = ["cominutes", "users.noreply.github.com"].join("@");
const maintainer = `CoMinutes contributors <${maintainerEmail}>`;

export const DITTO_LEFT_PATH =
  "M8 32 A20 20 0 0 1 28 12 V32 A20 20 0 0 1 8 52 V44 L20 32Z";
export const DITTO_RIGHT_PATH =
  "M36 32 A20 20 0 0 1 56 12 V32 A20 20 0 0 1 36 52 V44 L48 32Z";
export const RECORDING_DOT_HEX = "#EF4444";

const PNG_SIGNATURE = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);

const ISO3309_PNG_CRC32_POLY = 0xedb8_8320;

const PNG_CRC_TABLE: readonly number[] = (() => {
  const entries: number[] = [];
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? ISO3309_PNG_CRC32_POLY ^ (c >>> 1) : c >>> 1;
    }
    entries.push(c >>> 0);
  }
  return entries;
})();

function pngCrc32(bytes: Uint8Array): number {
  let crc = 0xffff_ffff;
  for (let i = 0; i < bytes.byteLength; i++) {
    const b = bytes[i] ?? 0;
    const entry = PNG_CRC_TABLE[(crc ^ b) & 0xff] ?? 0;
    crc = (entry ^ (crc >>> 8)) >>> 0;
  }
  return (crc ^ 0xffff_ffff) >>> 0;
}

function writeUInt32BE(
  target: Uint8Array,
  offset: number,
  value: number,
): void {
  target[offset] = (value >>> 24) & 0xff;
  target[offset + 1] = (value >>> 16) & 0xff;
  target[offset + 2] = (value >>> 8) & 0xff;
  target[offset + 3] = value & 0xff;
}

function readUInt32BE(bytes: Uint8Array, offset: number): number {
  const b0 = bytes[offset] ?? 0;
  const b1 = bytes[offset + 1] ?? 0;
  const b2 = bytes[offset + 2] ?? 0;
  const b3 = bytes[offset + 3] ?? 0;
  return ((b0 << 24) | (b1 << 16) | (b2 << 8) | b3) >>> 0;
}

function writeUInt16LE(
  target: Uint8Array,
  offset: number,
  value: number,
): void {
  target[offset] = value & 0xff;
  target[offset + 1] = (value >>> 8) & 0xff;
}

function writeUInt32LE(
  target: Uint8Array,
  offset: number,
  value: number,
): void {
  target[offset] = value & 0xff;
  target[offset + 1] = (value >>> 8) & 0xff;
  target[offset + 2] = (value >>> 16) & 0xff;
  target[offset + 3] = (value >>> 24) & 0xff;
}

function makePngChunk(type: string, data: Uint8Array): Uint8Array {
  const typeBytes = new TextEncoder().encode(type);
  const crcBody = new Uint8Array(4 + data.byteLength);
  crcBody.set(typeBytes, 0);
  crcBody.set(data, 4);
  const crc = pngCrc32(crcBody);

  const chunk = new Uint8Array(12 + data.byteLength);
  writeUInt32BE(chunk, 0, data.byteLength);
  chunk.set(crcBody, 4);
  writeUInt32BE(chunk, 8 + data.byteLength, crc);
  return chunk;
}

export function encodeRgbaPng(
  width: number,
  height: number,
  rgba: Uint8Array,
): Uint8Array {
  const stride = width * 4;
  const rawScanlines = new Uint8Array(height * (stride + 1));
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    rawScanlines[rowStart] = 0;
    rawScanlines.set(rgba.subarray(y * stride, (y + 1) * stride), rowStart + 1);
  }
  const compressed = new Uint8Array(deflateSync(rawScanlines, { level: 9 }));

  const ihdr = new Uint8Array(13);
  writeUInt32BE(ihdr, 0, width);
  writeUInt32BE(ihdr, 4, height);
  ihdr[8] = 8;
  ihdr[9] = 6;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const chunks = [
    PNG_SIGNATURE,
    makePngChunk("IHDR", ihdr),
    makePngChunk("IDAT", compressed),
    makePngChunk("IEND", new Uint8Array(0)),
  ];
  const total = chunks.reduce((sum, c) => sum + c.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of chunks) {
    out.set(part, offset);
    offset += part.byteLength;
  }
  return out;
}

export type DecodedPngInfo = {
  readonly width: number;
  readonly height: number;
  readonly rgba: Uint8Array;
};

export function decodeRgbaPng(png: Uint8Array): DecodedPngInfo {
  if (png.byteLength < 33) {
    throw new Error("PNG buffer is too short");
  }
  for (let i = 0; i < PNG_SIGNATURE.byteLength; i++) {
    if (png[i] !== PNG_SIGNATURE[i]) {
      throw new Error("Invalid PNG signature");
    }
  }
  let offset = 8;
  let width = 0;
  let height = 0;
  const idatParts: Uint8Array[] = [];
  let sawIend = false;

  while (offset + 12 <= png.byteLength) {
    const length = readUInt32BE(png, offset);
    const type = new TextDecoder().decode(png.subarray(offset + 4, offset + 8));
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > png.byteLength) {
      throw new Error(`Truncated PNG chunk ${type}`);
    }
    const storedCrc = readUInt32BE(png, dataEnd);
    const actualCrc = pngCrc32(png.subarray(offset + 4, dataEnd));
    if (storedCrc !== actualCrc) {
      throw new Error(`PNG chunk ${type} CRC mismatch`);
    }
    const data = png.subarray(dataStart, dataEnd);
    if (type === "IHDR") {
      width = readUInt32BE(data, 0);
      height = readUInt32BE(data, 4);
    } else if (type === "IDAT") {
      idatParts.push(data);
    } else if (type === "IEND") {
      sawIend = true;
      break;
    }
    offset = dataEnd + 4;
  }
  if (!sawIend || width <= 0 || height <= 0) {
    throw new Error("Incomplete PNG structure");
  }
  const combinedIdatLen = idatParts.reduce((s, p) => s + p.byteLength, 0);
  const combinedIdat = new Uint8Array(combinedIdatLen);
  let idatCursor = 0;
  for (const part of idatParts) {
    combinedIdat.set(part, idatCursor);
    idatCursor += part.byteLength;
  }
  const raw = new Uint8Array(inflateSync(combinedIdat));
  const stride = width * 4;
  const rgba = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    const srcStart = y * (stride + 1) + 1;
    rgba.set(raw.subarray(srcStart, srcStart + stride), y * stride);
  }
  return { width, height, rgba };
}

function insideSingleDittoGlyph(lx: number, ly: number): boolean {
  if (lx < 8 || lx > 28 || ly < 12 || ly > 52) return false;
  if (ly < 32) {
    const dx = lx - 28;
    const dy = ly - 32;
    return dx * dx + dy * dy <= 400;
  }
  const dx = lx - 8;
  const dy = ly - 32;
  return dx * dx + dy * dy <= 400 && lx + ly >= 52;
}

function insideDittoMark(x: number, y: number): boolean {
  return insideSingleDittoGlyph(x, y) || insideSingleDittoGlyph(x - 28, y);
}

type RgbaColor = {
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly a: number;
};

type SvgRectSpec = {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly rx: number;
  readonly stroke: RgbaColor;
  readonly strokeWidth: number;
};

type SvgCircleSpec = {
  readonly cx: number;
  readonly cy: number;
  readonly r: number;
  readonly fill: RgbaColor;
};

type SvgGroupTransform = {
  readonly tx: number;
  readonly ty: number;
  readonly scale: number;
  readonly fill: RgbaColor | undefined;
};

type AppIconSvgSpec = {
  readonly viewWidth: number;
  readonly viewHeight: number;
  readonly gradientTop: RgbaColor;
  readonly gradientBottom: RgbaColor;
  readonly rect: SvgRectSpec;
  readonly glyphTransform: SvgGroupTransform;
  readonly glyphFill: RgbaColor;
};

type TraySvgSpec = {
  readonly viewWidth: number;
  readonly viewHeight: number;
  readonly glyphTransform: SvgGroupTransform;
  readonly dot: SvgCircleSpec | undefined;
};

function parseSvgColor(raw: string): RgbaColor {
  const trimmed = raw.trim();
  if (trimmed === "currentColor") {
    return { r: 0, g: 0, b: 0, a: 1 };
  }
  const hexMatch = /^#([0-9a-fA-F]{6})$/.exec(trimmed);
  if (hexMatch !== null && hexMatch[1] !== undefined) {
    const hex = hexMatch[1];
    return {
      r: Number.parseInt(hex.slice(0, 2), 16),
      g: Number.parseInt(hex.slice(2, 4), 16),
      b: Number.parseInt(hex.slice(4, 6), 16),
      a: 1,
    };
  }
  const rgbaMatch =
    /^rgba\(\s*([0-9.]+)\s*,\s*([0-9.]+)\s*,\s*([0-9.]+)\s*,\s*([0-9.]+)\s*\)$/.exec(
      trimmed,
    );
  if (
    rgbaMatch !== null &&
    rgbaMatch[1] !== undefined &&
    rgbaMatch[2] !== undefined &&
    rgbaMatch[3] !== undefined &&
    rgbaMatch[4] !== undefined
  ) {
    return {
      r: Number(rgbaMatch[1]),
      g: Number(rgbaMatch[2]),
      b: Number(rgbaMatch[3]),
      a: Number(rgbaMatch[4]),
    };
  }
  throw new Error(`Unsupported SVG color value: ${raw}`);
}

function readAttr(tag: string, attrName: string): string {
  const re = new RegExp(`\\b${attrName}="([^"]+)"`);
  const match = re.exec(tag);
  if (match === null || match[1] === undefined) {
    throw new Error(`SVG tag missing required attribute ${attrName}: ${tag}`);
  }
  return match[1];
}

function readNumberAttr(tag: string, attrName: string): number {
  const parsed = Number(readAttr(tag, attrName));
  if (!Number.isFinite(parsed)) {
    throw new Error(`SVG attribute ${attrName} is not a finite number`);
  }
  return parsed;
}

function parseViewBox(svg: string): {
  readonly width: number;
  readonly height: number;
} {
  const match = /\bviewBox="([^"]+)"/.exec(svg);
  if (match === null || match[1] === undefined) {
    throw new Error("Canonical SVG is missing viewBox");
  }
  const parts = match[1].trim().split(/\s+/).map(Number);
  const width = parts[2];
  const height = parts[3];
  if (
    parts.length !== 4 ||
    width === undefined ||
    height === undefined ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    throw new Error(`Invalid SVG viewBox: ${match[1]}`);
  }
  return { width, height };
}

function parseOptionalGroupTransform(svg: string): SvgGroupTransform {
  const groupMatch = /<g\b[^>]*>/.exec(svg);
  if (groupMatch === null) {
    return { tx: 0, ty: 0, scale: 1, fill: undefined };
  }
  const tag = groupMatch[0];
  let tx = 0;
  let ty = 0;
  let scale = 1;
  const transformMatch = /\btransform="([^"]+)"/.exec(tag);
  if (transformMatch !== null && transformMatch[1] !== undefined) {
    const transform = transformMatch[1];
    const transMatch = /translate\(\s*([0-9.-]+)\s+([0-9.-]+)\s*\)/.exec(
      transform,
    );
    if (
      transMatch !== null &&
      transMatch[1] !== undefined &&
      transMatch[2] !== undefined
    ) {
      tx = Number(transMatch[1]);
      ty = Number(transMatch[2]);
    }
    const scaleMatch = /scale\(\s*([0-9.-]+)\s*\)/.exec(transform);
    if (scaleMatch !== null && scaleMatch[1] !== undefined) {
      scale = Number(scaleMatch[1]);
    }
  }
  const fillMatch = /\bfill="([^"]+)"/.exec(tag);
  const fill =
    fillMatch !== null && fillMatch[1] !== undefined
      ? parseSvgColor(fillMatch[1])
      : undefined;
  return { tx, ty, scale, fill };
}

function assertCanonicalDittoPaths(svg: string): void {
  if (!svg.includes(DITTO_LEFT_PATH) || !svg.includes(DITTO_RIGHT_PATH)) {
    throw new Error("Canonical SVG is missing expected Ditto mark paths");
  }
}

function parseAppIconSvgSpec(svg: string): AppIconSvgSpec {
  assertCanonicalDittoPaths(svg);
  const view = parseViewBox(svg);
  const stopTags = svg.match(/<stop\b[^>]*>/g) ?? [];
  const topTag = stopTags.find((t) => /\boffset="0%"/.test(t));
  const bottomTag = stopTags.find((t) => /\boffset="100%"/.test(t));
  if (topTag === undefined || bottomTag === undefined) {
    throw new Error("App icon SVG missing 0% or 100% gradient stops");
  }
  const rectMatch = /<rect\b[^>]*>/.exec(svg);
  if (rectMatch === null) {
    throw new Error("App icon SVG missing background <rect>");
  }
  const rectTag = rectMatch[0];
  const glyphTransform = parseOptionalGroupTransform(svg);
  if (glyphTransform.fill === undefined) {
    throw new Error("App icon SVG missing glyph fill color");
  }
  return {
    viewWidth: view.width,
    viewHeight: view.height,
    gradientTop: parseSvgColor(readAttr(topTag, "stop-color")),
    gradientBottom: parseSvgColor(readAttr(bottomTag, "stop-color")),
    rect: {
      x: readNumberAttr(rectTag, "x"),
      y: readNumberAttr(rectTag, "y"),
      width: readNumberAttr(rectTag, "width"),
      height: readNumberAttr(rectTag, "height"),
      rx: readNumberAttr(rectTag, "rx"),
      stroke: parseSvgColor(readAttr(rectTag, "stroke")),
      strokeWidth: readNumberAttr(rectTag, "stroke-width"),
    },
    glyphTransform,
    glyphFill: glyphTransform.fill,
  };
}

function parseTraySvgSpec(svg: string): TraySvgSpec {
  assertCanonicalDittoPaths(svg);
  const view = parseViewBox(svg);
  const glyphTransform = parseOptionalGroupTransform(svg);
  const circleMatch = /<circle\b[^>]*>/.exec(svg);
  let dot: SvgCircleSpec | undefined;
  if (circleMatch !== null) {
    const circleTag = circleMatch[0];
    dot = {
      cx: readNumberAttr(circleTag, "cx"),
      cy: readNumberAttr(circleTag, "cy"),
      r: readNumberAttr(circleTag, "r"),
      fill: parseSvgColor(readAttr(circleTag, "fill")),
    };
  }
  return {
    viewWidth: view.width,
    viewHeight: view.height,
    glyphTransform,
    dot,
  };
}

function roundedRectSignedDistance(
  x: number,
  y: number,
  rect: SvgRectSpec,
): number {
  const cx = rect.x + rect.width / 2;
  const cy = rect.y + rect.height / 2;
  const bx = rect.width / 2 - rect.rx;
  const by = rect.height / 2 - rect.rx;
  const dx = Math.abs(x - cx) - bx;
  const dy = Math.abs(y - cy) - by;
  return (
    Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) +
    Math.min(Math.max(dx, dy), 0) -
    rect.rx
  );
}

function compositeOver(dst: RgbaColor, src: RgbaColor): RgbaColor {
  const outA = src.a + dst.a * (1 - src.a);
  if (outA <= 0) {
    return { r: 0, g: 0, b: 0, a: 0 };
  }
  return {
    r: (src.r * src.a + dst.r * dst.a * (1 - src.a)) / outA,
    g: (src.g * src.a + dst.g * dst.a * (1 - src.a)) / outA,
    b: (src.b * src.a + dst.b * dst.a * (1 - src.a)) / outA,
    a: outA,
  };
}

function readCanonicalBrandSvg(
  fileName: string,
  fallback: () => string,
): string {
  const canonicalPath = join(root, "assets", "brand", fileName);
  if (existsSync(canonicalPath)) {
    return readFileSync(canonicalPath, "utf8");
  }
  return fallback();
}

export function renderAppIconSvg(): string {
  return readCanonicalBrandSvg("app-icon.svg", () =>
    [
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" fill="none">',
      "  <defs>",
      '    <linearGradient id="cominutes-obsidian" x1="0" y1="0" x2="0" y2="1">',
      '      <stop offset="0%" stop-color="#1E1E22"/>',
      '      <stop offset="100%" stop-color="#09090B"/>',
      "    </linearGradient>",
      "  </defs>",
      '  <rect x="1" y="1" width="62" height="62" rx="14" fill="url(#cominutes-obsidian)" stroke="rgba(255,255,255,0.12)" stroke-width="1.5"/>',
      '  <g transform="translate(11.52 11.52) scale(0.64)" fill="#FAFAFA">',
      `    <path d="${DITTO_LEFT_PATH}"/>`,
      `    <path d="${DITTO_RIGHT_PATH}"/>`,
      "  </g>",
      "</svg>",
    ].join("\n"),
  );
}

export function renderFaviconSvg(): string {
  return readCanonicalBrandSvg("favicon.svg", () => renderAppIconSvg());
}

export function renderTrayTemplateSvg(): string {
  return readCanonicalBrandSvg("tray-template.svg", () =>
    [
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" fill="currentColor">',
      `  <path d="${DITTO_LEFT_PATH}"/>`,
      `  <path d="${DITTO_RIGHT_PATH}"/>`,
      "</svg>",
    ].join("\n"),
  );
}

export function renderTrayRecordingSvg(): string {
  return readCanonicalBrandSvg("tray-recording.svg", () =>
    [
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" fill="currentColor">',
      `  <path d="${DITTO_LEFT_PATH}"/>`,
      `  <path d="${DITTO_RIGHT_PATH}"/>`,
      `  <circle cx="55" cy="54" r="7" fill="${RECORDING_DOT_HEX}"/>`,
      "</svg>",
    ].join("\n"),
  );
}

function rasterizeAppIconSpecPng(
  spec: AppIconSvgSpec,
  size: number,
): Uint8Array {
  const rgba = new Uint8Array(size * size * 4);
  const sub = size < 256 ? 4 : 2;
  const invSamples = 1 / (sub * sub);
  const halfStroke = spec.rect.strokeWidth / 2;
  const transparent: RgbaColor = { r: 0, g: 0, b: 0, a: 0 };

  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let rAcc = 0;
      let gAcc = 0;
      let bAcc = 0;
      let aAcc = 0;

      for (let sy = 0; sy < sub; sy++) {
        const y = ((py + (sy + 0.5) / sub) * spec.viewHeight) / size;
        const gy = (y - spec.glyphTransform.ty) / spec.glyphTransform.scale;
        const gradT = Math.min(
          1,
          Math.max(0, (y - spec.rect.y) / spec.rect.height),
        );
        const bgColor: RgbaColor = {
          r: spec.gradientTop.r * (1 - gradT) + spec.gradientBottom.r * gradT,
          g: spec.gradientTop.g * (1 - gradT) + spec.gradientBottom.g * gradT,
          b: spec.gradientTop.b * (1 - gradT) + spec.gradientBottom.b * gradT,
          a: 1,
        };

        for (let sx = 0; sx < sub; sx++) {
          const x = ((px + (sx + 0.5) / sub) * spec.viewWidth) / size;
          const sd = roundedRectSignedDistance(x, y, spec.rect);
          let sample = transparent;
          if (sd <= 0) {
            sample = bgColor;
          }
          if (Math.abs(sd) <= halfStroke) {
            sample = compositeOver(sample, spec.rect.stroke);
          }
          const gx = (x - spec.glyphTransform.tx) / spec.glyphTransform.scale;
          if (insideDittoMark(gx, gy)) {
            sample = compositeOver(sample, spec.glyphFill);
          }
          if (sample.a > 0) {
            rAcc += sample.r * sample.a;
            gAcc += sample.g * sample.a;
            bAcc += sample.b * sample.a;
            aAcc += sample.a;
          }
        }
      }

      const idx = (py * size + px) * 4;
      const alpha = aAcc * invSamples;
      if (alpha > 0) {
        rgba[idx] = Math.round(rAcc / aAcc);
        rgba[idx + 1] = Math.round(gAcc / aAcc);
        rgba[idx + 2] = Math.round(bAcc / aAcc);
        rgba[idx + 3] = Math.round(alpha * 255);
      }
    }
  }
  return encodeRgbaPng(size, size, rgba);
}

export function rasterizeAppIconPng(size: number): Uint8Array {
  return rasterizeAppIconSpecPng(parseAppIconSvgSpec(renderAppIconSvg()), size);
}

export function rasterizeFaviconPng(size: number): Uint8Array {
  return rasterizeAppIconSpecPng(parseAppIconSvgSpec(renderFaviconSvg()), size);
}

export function rasterizeTrayTemplatePng(size: number): Uint8Array {
  const spec = parseTraySvgSpec(renderTrayTemplateSvg());
  const rgba = new Uint8Array(size * size * 4);
  const sub = 4;
  const invSamples = 1 / (sub * sub);

  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let hits = 0;
      for (let sy = 0; sy < sub; sy++) {
        const y = ((py + (sy + 0.5) / sub) * spec.viewHeight) / size;
        const gy = (y - spec.glyphTransform.ty) / spec.glyphTransform.scale;
        for (let sx = 0; sx < sub; sx++) {
          const x = ((px + (sx + 0.5) / sub) * spec.viewWidth) / size;
          const gx = (x - spec.glyphTransform.tx) / spec.glyphTransform.scale;
          if (insideDittoMark(gx, gy)) hits += 1;
        }
      }
      const idx = (py * size + px) * 4;
      rgba[idx] = 0;
      rgba[idx + 1] = 0;
      rgba[idx + 2] = 0;
      rgba[idx + 3] = Math.round(hits * invSamples * 255);
    }
  }
  return encodeRgbaPng(size, size, rgba);
}

export function rasterizeTrayRecordingPng(size: number): Uint8Array {
  const spec = parseTraySvgSpec(renderTrayRecordingSvg());
  const dot = spec.dot;
  if (dot === undefined) {
    throw new Error("Tray recording SVG missing recording indicator <circle>");
  }
  const rgba = new Uint8Array(size * size * 4);
  const sub = 4;
  const invSamples = 1 / (sub * sub);
  const dotRadiusSq = dot.r * dot.r;
  const glyphColor: RgbaColor = { r: 0, g: 0, b: 0, a: 1 };
  const transparent: RgbaColor = { r: 0, g: 0, b: 0, a: 0 };

  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let rAcc = 0;
      let gAcc = 0;
      let bAcc = 0;
      let aAcc = 0;

      for (let sy = 0; sy < sub; sy++) {
        const y = ((py + (sy + 0.5) / sub) * spec.viewHeight) / size;
        const gy = (y - spec.glyphTransform.ty) / spec.glyphTransform.scale;
        const dyDot = y - dot.cy;
        for (let sx = 0; sx < sub; sx++) {
          const x = ((px + (sx + 0.5) / sub) * spec.viewWidth) / size;
          let sample = transparent;
          const gx = (x - spec.glyphTransform.tx) / spec.glyphTransform.scale;
          if (insideDittoMark(gx, gy)) {
            sample = glyphColor;
          }
          const dxDot = x - dot.cx;
          if (dxDot * dxDot + dyDot * dyDot <= dotRadiusSq) {
            sample = compositeOver(sample, dot.fill);
          }
          if (sample.a > 0) {
            rAcc += sample.r * sample.a;
            gAcc += sample.g * sample.a;
            bAcc += sample.b * sample.a;
            aAcc += sample.a;
          }
        }
      }

      const idx = (py * size + px) * 4;
      const alpha = aAcc * invSamples;
      if (alpha > 0) {
        rgba[idx] = Math.round(rAcc / aAcc);
        rgba[idx + 1] = Math.round(gAcc / aAcc);
        rgba[idx + 2] = Math.round(bAcc / aAcc);
        rgba[idx + 3] = Math.round(alpha * 255);
      }
    }
  }
  return encodeRgbaPng(size, size, rgba);
}

export function encodeIcoFromPngs(
  frames: readonly { readonly size: number; readonly png: Uint8Array }[],
): Uint8Array {
  const headerSize = 6 + frames.length * 16;
  const bodySize = frames.reduce((sum, f) => sum + f.png.byteLength, 0);
  const ico = new Uint8Array(headerSize + bodySize);

  writeUInt16LE(ico, 0, 0);
  writeUInt16LE(ico, 2, 1);
  writeUInt16LE(ico, 4, frames.length);

  let dataOffset = headerSize;
  for (let i = 0; i < frames.length; i++) {
    const frame = frames[i];
    if (frame === undefined) continue;
    const entryOffset = 6 + i * 16;
    ico[entryOffset] = frame.size >= 256 ? 0 : frame.size;
    ico[entryOffset + 1] = frame.size >= 256 ? 0 : frame.size;
    ico[entryOffset + 2] = 0;
    ico[entryOffset + 3] = 0;
    writeUInt16LE(ico, entryOffset + 4, 1);
    writeUInt16LE(ico, entryOffset + 6, 32);
    writeUInt32LE(ico, entryOffset + 8, frame.png.byteLength);
    writeUInt32LE(ico, entryOffset + 12, dataOffset);
    ico.set(frame.png, dataOffset);
    dataOffset += frame.png.byteLength;
  }
  return ico;
}

export type GeneratedBrandAssets = {
  readonly outputDir: string;
  readonly files: readonly string[];
  readonly icnsPath: string | undefined;
};

export async function generateDittoBrandAssets(
  outputDir: string,
  options?: { readonly generateIcnsOnMac?: boolean },
): Promise<GeneratedBrandAssets> {
  mkdirSync(outputDir, { recursive: true });

  const pngBySize = new Map<number, Uint8Array>();
  function getAppPng(size: number): Uint8Array {
    const cached = pngBySize.get(size);
    if (cached !== undefined) return cached;
    const rendered = rasterizeAppIconPng(size);
    pngBySize.set(size, rendered);
    return rendered;
  }

  const icon16 = getAppPng(16);
  const icon32 = getAppPng(32);
  const icon48 = getAppPng(48);
  const icon180 = getAppPng(180);
  const icon192 = getAppPng(192);
  const icon256 = getAppPng(256);
  const icon512 = getAppPng(512);
  const icon1024 = getAppPng(1024);

  const tray16 = rasterizeTrayTemplatePng(16);
  const tray32 = rasterizeTrayTemplatePng(32);
  const trayRec16 = rasterizeTrayRecordingPng(16);
  const trayRec32 = rasterizeTrayRecordingPng(32);
  const favicon = encodeIcoFromPngs([
    { size: 16, png: rasterizeFaviconPng(16) },
    { size: 32, png: rasterizeFaviconPng(32) },
  ]);
  const appIco = encodeIcoFromPngs([
    { size: 16, png: icon16 },
    { size: 32, png: icon32 },
    { size: 48, png: icon48 },
    { size: 256, png: icon256 },
  ]);

  const retina = ["", "2x.png"].join("@");
  const outputs: ReadonlyArray<readonly [string, Uint8Array | string]> = [
    ["app-icon.svg", renderAppIconSvg()],
    ["tray-template.svg", renderTrayTemplateSvg()],
    ["tray-recording.svg", renderTrayRecordingSvg()],
    ["icon-16.png", icon16],
    ["icon-32.png", icon32],
    ["icon-48.png", icon48],
    ["icon-180.png", icon180],
    ["apple-touch-icon.png", icon180],
    ["icon-192.png", icon192],
    ["icon-256.png", icon256],
    ["icon-512.png", icon512],
    ["icon-1024.png", icon1024],
    ["favicon.ico", favicon],
    ["app.ico", appIco],
    ["trayTemplate.png", tray16],
    [`trayTemplate${retina}`, tray32],
    ["trayRecording.png", trayRec16],
    [`trayRecording${retina}`, trayRec32],
  ];

  const writtenFiles: string[] = [];
  for (const [name, content] of outputs) {
    const filePath = join(outputDir, name);
    writeFileSync(filePath, content);
    writtenFiles.push(name);
  }

  let icnsPath: string | undefined;
  const shouldBuildIcns =
    (options?.generateIcnsOnMac ?? true) && process.platform === "darwin";
  if (shouldBuildIcns) {
    const iconsetDir = join(outputDir, "CoMinutes.iconset");
    const targetIcns = join(outputDir, "icon.icns");
    rmSync(iconsetDir, { recursive: true, force: true });
    mkdirSync(iconsetDir, { recursive: true });
    const iconsetEntries: ReadonlyArray<readonly [string, number]> = [
      ["icon_16x16.png", 16],
      [`icon_16x16${retina}`, 32],
      ["icon_32x32.png", 32],
      [`icon_32x32${retina}`, 64],
      ["icon_128x128.png", 128],
      [`icon_128x128${retina}`, 256],
      ["icon_256x256.png", 256],
      [`icon_256x256${retina}`, 512],
      ["icon_512x512.png", 512],
      [`icon_512x512${retina}`, 1024],
    ];
    for (const [entryName, dim] of iconsetEntries) {
      writeFileSync(join(iconsetDir, entryName), getAppPng(dim));
    }
    const proc = Bun.spawn(
      ["iconutil", "-c", "icns", iconsetDir, "-o", targetIcns],
      { stdout: "pipe", stderr: "pipe" },
    );
    const exitCode = await proc.exited;
    rmSync(iconsetDir, { recursive: true, force: true });
    if (exitCode === 0 && existsSync(targetIcns)) {
      icnsPath = targetIcns;
      writtenFiles.push("icon.icns");
    }
  }

  return {
    outputDir,
    files: writtenFiles.sort(),
    icnsPath,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function resolvePackVersion(
  env: NodeJS.Dict<string> = process.env,
  desktopManifestPath = join(desktop, "package.json"),
): string {
  const fromEnv = env.RELEASE_VERSION?.trim() ?? "";
  if (fromEnv !== "") {
    return fromEnv.startsWith("v") ? fromEnv.slice(1) : fromEnv;
  }
  const parsed: unknown = JSON.parse(readFileSync(desktopManifestPath, "utf8"));
  const version = isRecord(parsed) ? parsed["version"] : undefined;
  if (typeof version !== "string" || version === "") {
    throw new Error(`${desktopManifestPath} is missing version`);
  }
  return version;
}

export function resolveElectronVersion(
  desktopManifestPath = join(desktop, "package.json"),
  rootManifestPath = join(root, "package.json"),
): string {
  const parsed: unknown = JSON.parse(readFileSync(desktopManifestPath, "utf8"));
  const devDeps = isRecord(parsed) ? parsed["devDependencies"] : undefined;
  const raw = isRecord(devDeps) ? devDeps["electron"] : undefined;
  if (typeof raw !== "string" || raw.length === 0) {
    throw new Error(
      `${desktopManifestPath} is missing devDependencies.electron`,
    );
  }
  if (raw !== "catalog:") {
    return raw;
  }
  const rootParsed: unknown = JSON.parse(
    readFileSync(rootManifestPath, "utf8"),
  );
  const workspaces = isRecord(rootParsed)
    ? rootParsed["workspaces"]
    : undefined;
  const catalog = isRecord(workspaces) ? workspaces["catalog"] : undefined;
  const catalogVersion = isRecord(catalog) ? catalog["electron"] : undefined;
  if (typeof catalogVersion !== "string" || catalogVersion.length === 0) {
    throw new Error(
      `${rootManifestPath} is missing workspaces.catalog.electron`,
    );
  }
  return catalogVersion;
}

export function builderArgs(unpacked: boolean): string[] {
  const args = [
    "bunx",
    "--no-install",
    "electron-builder",
    "--publish",
    "never",
  ];
  if (unpacked) args.splice(3, 0, "--dir");
  return args;
}

async function run(command: string[], cwd: string): Promise<void> {
  const proc = Bun.spawn(command, {
    cwd,
    stdout: "inherit",
    stderr: "inherit",
    env: process.env,
  });
  const code = await proc.exited;
  if (code !== 0) {
    throw new Error(`${command.join(" ")} exited ${code}`);
  }
}

export async function stageMacosCaptureBinary(
  stageDir: string,
): Promise<string | undefined> {
  if (process.platform !== "darwin") return undefined;
  const swiftPackageDir = join(desktop, "native", "macos-capture");
  await run(
    ["swift", "build", "-c", "release", "--package-path", swiftPackageDir],
    root,
  );
  const builtBinary = join(
    swiftPackageDir,
    ".build",
    "release",
    "macos-capture",
  );
  if (!existsSync(builtBinary)) {
    throw new Error(`Expected Swift capture binary at ${builtBinary}`);
  }
  const resourcesDir = join(stageDir, "resources");
  mkdirSync(resourcesDir, { recursive: true });
  const stagedBinary = join(resourcesDir, "macos-capture");
  cpSync(builtBinary, stagedBinary);
  return stagedBinary;
}

export function stagePlaudCliBinary(
  stageDir: string,
  explicitSourcePath?: string,
): string | undefined {
  const sourcePath = (
    explicitSourcePath ??
    process.env.COMINUTES_PLAUD_CLI_PATH ??
    ""
  ).trim();
  if (sourcePath.length === 0 || !existsSync(sourcePath)) {
    return undefined;
  }
  const resourcesDir = join(stageDir, "resources");
  mkdirSync(resourcesDir, { recursive: true });
  const fileName = process.platform === "win32" ? "plaud-cli.exe" : "plaud-cli";
  const stagedBinary = join(resourcesDir, fileName);
  cpSync(sourcePath, stagedBinary);
  return stagedBinary;
}

async function packDesktop(): Promise<void> {
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(join(stage, "dist"), { recursive: true });

  await run(["bun", "run", "build"], desktop);
  cpSync(join(desktop, "dist"), join(stage, "dist"), { recursive: true });

  const brandDir = join(stage, "dist", "brand");
  const brand = await generateDittoBrandAssets(brandDir);
  const stagedCaptureBinary = await stageMacosCaptureBinary(stage);
  const stagedPlaudBinary = stagePlaudCliBinary(stage);
  const plaudCliName =
    process.platform === "win32" ? "plaud-cli.exe" : "plaud-cli";
  const macIconLine =
    brand.icnsPath !== undefined ? "  icon: dist/brand/icon.icns\n" : "";

  const extraResourceEntries: string[] = [];
  if (stagedCaptureBinary !== undefined) {
    extraResourceEntries.push(
      `  - from: resources/macos-capture\n    to: macos-capture`,
    );
  }
  if (stagedPlaudBinary !== undefined) {
    extraResourceEntries.push(
      `  - from: resources/${plaudCliName}\n    to: ${plaudCliName}`,
    );
  }
  const extraResourcesBlock =
    extraResourceEntries.length > 0
      ? `extraResources:\n${extraResourceEntries.join("\n")}\n`
      : "";

  const electronVersion = resolveElectronVersion();

  writeFileSync(
    join(stage, "package.json"),
    `${JSON.stringify(
      {
        name: "cominutes-desktop",
        version: resolvePackVersion(),
        description: "CoMinutes Electron desktop shell",
        author: maintainer,
        homepage: "https://github.com/comonadhq/cominutes",
        license: "AGPL-3.0-only",
        main: "dist/main.js",
        devDependencies: {
          electron: electronVersion,
        },
      },
      null,
      2,
    )}\n`,
  );
  writeFileSync(
    join(stage, "electron-builder.yml"),
    `appId: org.comonadhq.cominutes
productName: CoMinutes
directories:
  output: ../release
files:
  - dist/**
  - package.json
${extraResourcesBlock}asar: true
forceCodeSigning: false
electronVersion: ${electronVersion}
mac:
${macIconLine}  target:
    - dmg
    - zip
  identity: null
win:
  icon: dist/brand/app.ico
  target:
    - nsis
linux:
  maintainer: ${maintainer}
  icon: dist/brand/icon-512.png
  target:
    - AppImage
    - deb
`,
  );

  await run(builderArgs(process.env.PACK_UNPACKED === "1"), stage);
}

if (import.meta.main) {
  await packDesktop();
}
