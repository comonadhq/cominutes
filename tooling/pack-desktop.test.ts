import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DITTO_LEFT_PATH,
  DITTO_RIGHT_PATH,
  decodeRgbaPng,
  encodeRgbaPng,
  generateDittoBrandAssets,
  rasterizeAppIconPng,
  rasterizeTrayRecordingPng,
  resolveElectronVersion,
  stagePlaudCliBinary,
} from "./pack-desktop";

describe("Ditto build-time brand icon and tray raster generator", () => {
  test("generates deterministic PNGs, favicon.ico, monochrome tray templates, #EF4444 recording tray icons, and macOS .icns", async () => {
    const outA = mkdtempSync(join(tmpdir(), "cominutes-brand-a-"));
    const outB = mkdtempSync(join(tmpdir(), "cominutes-brand-b-"));
    try {
      const first = await generateDittoBrandAssets(outA);
      const second = await generateDittoBrandAssets(outB);

      const retina = ["", "2x.png"].join("@");
      const trayTemplate2x = `trayTemplate${retina}`;
      const trayRecording2x = `trayRecording${retina}`;
      const expectedCommon = [
        "app-icon.svg",
        "apple-touch-icon.png",
        "favicon.ico",
        "icon-1024.png",
        "icon-16.png",
        "icon-180.png",
        "icon-192.png",
        "icon-32.png",
        "icon-512.png",
        "tray-recording.svg",
        "tray-template.svg",
        "trayRecording.png",
        trayRecording2x,
        "trayTemplate.png",
        trayTemplate2x,
      ];
      for (const file of expectedCommon) {
        expect(first.files).toContain(file);
      }

      const appSvg = readFileSync(join(outA, "app-icon.svg"), "utf8");
      const canonicalAppSvg = readFileSync(
        join(import.meta.dir, "..", "assets", "brand", "app-icon.svg"),
        "utf8",
      );
      expect(appSvg).toBe(canonicalAppSvg);
      expect(appSvg).toContain(DITTO_LEFT_PATH);
      expect(appSvg).toContain(DITTO_RIGHT_PATH);
      expect(readFileSync(join(outA, "tray-template.svg"), "utf8")).toBe(
        readFileSync(
          join(import.meta.dir, "..", "assets", "brand", "tray-template.svg"),
          "utf8",
        ),
      );
      expect(readFileSync(join(outA, "tray-recording.svg"), "utf8")).toBe(
        readFileSync(
          join(import.meta.dir, "..", "assets", "brand", "tray-recording.svg"),
          "utf8",
        ),
      );
      expect(resolveElectronVersion()).toBe("45.8.3");

      const expectedDims: ReadonlyArray<readonly [string, number]> = [
        ["icon-16.png", 16],
        ["icon-32.png", 32],
        ["icon-48.png", 48],
        ["icon-180.png", 180],
        ["apple-touch-icon.png", 180],
        ["icon-192.png", 192],
        ["icon-256.png", 256],
        ["icon-512.png", 512],
        ["icon-1024.png", 1024],
        ["trayTemplate.png", 16],
        [trayTemplate2x, 32],
        ["trayRecording.png", 16],
        [trayRecording2x, 32],
      ];

      for (const [name, dim] of expectedDims) {
        const bytesA = new Uint8Array(readFileSync(join(outA, name)));
        const bytesB = new Uint8Array(readFileSync(join(outB, name)));
        expect(Buffer.compare(bytesA, bytesB)).toBe(0);
        expect(bytesA).toEqual(bytesB);
        const decodedA = decodeRgbaPng(bytesA);
        const decodedB = decodeRgbaPng(bytesB);
        expect(decodedA.width).toBe(dim);
        expect(decodedA.height).toBe(dim);
        expect(Buffer.compare(decodedA.rgba, decodedB.rgba)).toBe(0);
        expect(decodedA).toEqual(decodedB);
        const roundTripped = encodeRgbaPng(
          decodedA.width,
          decodedA.height,
          decodedA.rgba,
        );
        expect(Buffer.compare(roundTripped, bytesA)).toBe(0);
      }

      for (const templateName of ["trayTemplate.png", trayTemplate2x]) {
        const decoded = decodeRgbaPng(
          new Uint8Array(readFileSync(join(outA, templateName))),
        );
        let hasOpaque = false;
        let hasTransparent = false;
        for (let i = 0; i < decoded.rgba.byteLength; i += 4) {
          expect(decoded.rgba[i]).toBe(0);
          expect(decoded.rgba[i + 1]).toBe(0);
          expect(decoded.rgba[i + 2]).toBe(0);
          const alpha = decoded.rgba[i + 3] ?? 0;
          if (alpha === 255) hasOpaque = true;
          if (alpha === 0) hasTransparent = true;
        }
        expect(hasOpaque).toBe(true);
        expect(hasTransparent).toBe(true);
      }

      for (const recName of ["trayRecording.png", trayRecording2x]) {
        const decoded = decodeRgbaPng(
          new Uint8Array(readFileSync(join(outA, recName))),
        );
        let redDotPixels = 0;
        let glyphPixels = 0;
        for (let i = 0; i < decoded.rgba.byteLength; i += 4) {
          const r = decoded.rgba[i] ?? 0;
          const g = decoded.rgba[i + 1] ?? 0;
          const b = decoded.rgba[i + 2] ?? 0;
          const a = decoded.rgba[i + 3] ?? 0;
          if (r === 239 && g === 68 && b === 68 && a === 255) {
            redDotPixels += 1;
          } else if (r === 0 && g === 0 && b === 0 && a === 255) {
            glyphPixels += 1;
          }
        }
        expect(redDotPixels).toBeGreaterThan(0);
        expect(glyphPixels).toBeGreaterThan(0);
      }

      const icoBytes = new Uint8Array(readFileSync(join(outA, "favicon.ico")));
      const icoBytesB = new Uint8Array(readFileSync(join(outB, "favicon.ico")));
      expect(Buffer.compare(icoBytes, icoBytesB)).toBe(0);
      expect(icoBytes[0]).toBe(0);
      expect(icoBytes[1]).toBe(0);
      expect(icoBytes[2]).toBe(1);
      expect(icoBytes[3]).toBe(0);
      expect(icoBytes[4]).toBe(2);

      const appIcoBytes = new Uint8Array(readFileSync(join(outA, "app.ico")));
      const appIcoBytesB = new Uint8Array(readFileSync(join(outB, "app.ico")));
      expect(Buffer.compare(appIcoBytes, appIcoBytesB)).toBe(0);
      expect(appIcoBytes[0]).toBe(0);
      expect(appIcoBytes[1]).toBe(0);
      expect(appIcoBytes[2]).toBe(1);
      expect(appIcoBytes[3]).toBe(0);
      expect(appIcoBytes[4]).toBe(4);
      const entryWidths: number[] = [];
      for (let idx = 0; idx < 4; idx++) {
        entryWidths.push(appIcoBytes[6 + idx * 16] ?? -1);
      }
      expect(entryWidths).toEqual([16, 32, 48, 0]);

      const packScript = readFileSync(
        join(import.meta.dir, "pack-desktop.ts"),
        "utf8",
      );
      expect(packScript).toContain("icon: dist/brand/app.ico");
      expect(packScript).toContain("stageMacosCaptureBinary");
      expect(packScript).toContain("stagePlaudCliBinary");

      const fakePlaudSrc = join(outA, "synthetic-plaud-cli");
      const fakeStageDir = join(outB, "stage");
      await Bun.write(fakePlaudSrc, "#!/bin/sh\nexit 0\n");
      const stagedPlaud = stagePlaudCliBinary(fakeStageDir, fakePlaudSrc);
      expect(stagedPlaud).toBeDefined();
      if (stagedPlaud !== undefined) {
        expect(stagedPlaud.startsWith(join(fakeStageDir, "resources"))).toBe(
          true,
        );
      }

      if (process.platform === "darwin") {
        expect(first.icnsPath).toBeDefined();
        expect(second.icnsPath).toBeDefined();
        if (first.icnsPath !== undefined && second.icnsPath !== undefined) {
          const icnsBytes = new Uint8Array(readFileSync(first.icnsPath));
          const icnsBytesB = new Uint8Array(readFileSync(second.icnsPath));
          expect(new TextDecoder().decode(icnsBytes.subarray(0, 4))).toBe(
            "icns",
          );
          expect(Buffer.compare(icnsBytes, icnsBytesB)).toBe(0);
        }
      }

      const binCheck = spawnSync("bun", ["tooling/check-binaries.ts"], {
        cwd: join(import.meta.dir, ".."),
        encoding: "utf8",
      });
      expect(binCheck.status).toBe(0);
      expect(binCheck.stdout).toContain("0 tracked binary files");
    } finally {
      rmSync(outA, { recursive: true, force: true });
      rmSync(outB, { recursive: true, force: true });
    }
  });

  test("rasterizeAppIconPng and decodeRgbaPng satisfy exact byte-for-byte raster equality and assoc law [control:desktop-brand-packaging]", () => {
    const compose =
      <A, B, C>(g: (b: B) => C, f: (a: A) => B) =>
      (a: A): C =>
        g(f(a));

    const reencodeDecoded = (
      info: ReturnType<typeof decodeRgbaPng>,
    ): Uint8Array => encodeRgbaPng(info.width, info.height, info.rgba);

    const lhs = compose(
      compose(reencodeDecoded, decodeRgbaPng),
      rasterizeAppIconPng,
    );
    const rhs = compose(
      reencodeDecoded,
      compose(decodeRgbaPng, rasterizeAppIconPng),
    );

    const expectedRgbaDigests: ReadonlyArray<readonly [number, string]> = [
      [16, "897b25c705b316b463800d782ce1a3d9a177520474d25842498c983b0e1a55e3"],
      [32, "01596e2b483ff9e9474c0b39f812fdc0ebfe8d8390513f8dbf19683ed880c77f"],
    ];

    for (const [size, expectedRgbaSha256] of expectedRgbaDigests) {
      const originalPng = rasterizeAppIconPng(size);
      expect(Array.from(originalPng.subarray(0, 8))).toEqual([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      ]);

      const leftPng = lhs(size);
      const rightPng = rhs(size);
      expect(Buffer.compare(leftPng, rightPng)).toBe(0);
      expect(leftPng).toEqual(rightPng);
      expect(Buffer.compare(leftPng, originalPng)).toBe(0);
      expect(leftPng).toEqual(originalPng);

      const decodedLeft = decodeRgbaPng(leftPng);
      const decodedRight = decodeRgbaPng(rightPng);
      expect(decodedLeft.width).toBe(size);
      expect(decodedLeft.height).toBe(size);
      expect(decodedLeft.rgba.byteLength).toBe(size * size * 4);
      expect(Buffer.compare(decodedLeft.rgba, decodedRight.rgba)).toBe(0);
      expect(decodedLeft).toEqual(decodedRight);
      expect(createHash("sha256").update(decodedLeft.rgba).digest("hex")).toBe(
        expectedRgbaSha256,
      );
    }
  });

  test("rasterized app icon and tray recording icon match canonical assets/brand SVG geometry and colors", () => {
    const app64 = decodeRgbaPng(rasterizeAppIconPng(64));
    expect(app64.rgba[3]).toBe(0);
    const topCenterIdx = (2 * 64 + 32) * 4;
    expect(app64.rgba[topCenterIdx + 3]).toBe(255);
    expect(app64.rgba[topCenterIdx]).toBe(29);
    expect(app64.rgba[topCenterIdx + 1]).toBe(29);
    expect(app64.rgba[topCenterIdx + 2]).toBe(33);

    const glyphIdx = (26 * 64 + 22) * 4;
    expect(Array.from(app64.rgba.subarray(glyphIdx, glyphIdx + 4))).toEqual([
      250, 250, 250, 255,
    ]);

    const trayRec64 = decodeRgbaPng(rasterizeTrayRecordingPng(64));
    const dotCenterIdx = (54 * 64 + 55) * 4;
    expect(
      Array.from(trayRec64.rgba.subarray(dotCenterIdx, dotCenterIdx + 4)),
    ).toEqual([239, 68, 68, 255]);

    const outsideDotIdx = (54 * 64 + 46) * 4;
    expect(trayRec64.rgba[outsideDotIdx + 3]).toBe(0);
    const oldDotEdgeIdx = (44 * 64 + 48) * 4;
    expect(trayRec64.rgba[oldDotEdgeIdx]).not.toBe(239);
  });
});
