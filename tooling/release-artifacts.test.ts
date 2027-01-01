import { expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { builderArgs } from "./pack-desktop";
import { collectDistributables } from "./collect-release-artifacts";

const root = join(import.meta.dir, "..");

test("publish pack builds distributable artifacts [control:release-distributable-pack]", () => {
  expect(builderArgs(true)).toEqual([
    "bunx",
    "--no-install",
    "electron-builder",
    "--dir",
    "--publish",
    "never",
  ]);
  expect(builderArgs(false)).toEqual([
    "bunx",
    "--no-install",
    "electron-builder",
    "--publish",
    "never",
  ]);

  const pack = readFileSync(join(root, "tooling", "pack-desktop.ts"), "utf8");
  expect(pack).toContain("https://github.com/comonadhq/cominutes");
  expect(pack).toContain("maintainer:");

  const check = readFileSync(
    join(root, ".github", "workflows", "check.yml"),
    "utf8",
  );
  const nightly = readFileSync(
    join(root, ".github", "workflows", "nightly.yml"),
    "utf8",
  );
  const release = readFileSync(
    join(root, ".github", "workflows", "release.yml"),
    "utf8",
  );
  expect(check).toContain('PACK_UNPACKED: "1"');
  expect(nightly).not.toContain("PACK_UNPACKED");
  expect(release).not.toContain("PACK_UNPACKED");
  expect(nightly).toContain("collect-release-artifacts");
  expect(release).toContain("collect-release-artifacts");
  expect(nightly).not.toContain("maxdepth 3");
  expect(release).not.toContain("maxdepth 3");

  const releaseDir = mkdtempSync(join(tmpdir(), "cominutes-release-"));
  const outDir = mkdtempSync(join(tmpdir(), "cominutes-dist-"));
  mkdirSync(join(releaseDir, "linux-unpacked", "resources"), {
    recursive: true,
  });
  writeFileSync(
    join(releaseDir, "linux-unpacked", "resources", "app.asar"),
    "asar",
  );
  writeFileSync(join(releaseDir, "CoMinutes.AppImage"), "appimage");
  writeFileSync(join(releaseDir, "cominutes.deb"), "deb");
  writeFileSync(join(releaseDir, "CoMinutes.dmg"), "dmg");
  writeFileSync(join(releaseDir, "CoMinutes.zip"), "zip");
  writeFileSync(join(releaseDir, "CoMinutes.exe"), "exe");
  writeFileSync(join(releaseDir, "CoMinutes.AppImage.blockmap"), "blockmap");
  writeFileSync(join(releaseDir, "latest-linux.yml"), "latest");
  writeFileSync(join(releaseDir, "builder-debug.yml"), "debug");

  const copied = collectDistributables(releaseDir, outDir);
  expect(copied.sort()).toEqual(
    [
      "CoMinutes.AppImage",
      "CoMinutes.AppImage.blockmap",
      "CoMinutes.dmg",
      "CoMinutes.exe",
      "CoMinutes.zip",
      "cominutes.deb",
      "latest-linux.yml",
    ].sort(),
  );
  expect(readdirSync(outDir).sort()).toEqual(copied.sort());
});

test("nightly release create pins the built commit [control:nightly-release-target]", () => {
  const nightly = readFileSync(
    join(root, ".github", "workflows", "nightly.yml"),
    "utf8",
  );
  expect(nightly).toContain("--target");
  expect(nightly).toContain("COMMIT_SHA");
  expect(nightly).toContain("git rev-parse HEAD");
});
