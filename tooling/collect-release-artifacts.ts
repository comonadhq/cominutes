import { copyFileSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";

export function isDistributable(name: string): boolean {
  return (
    /\.(?:AppImage|deb|dmg|zip|exe|blockmap)$/.test(name) ||
    /^latest.*\.yml$/.test(name)
  );
}

export function collectDistributables(
  releaseDir: string,
  outDir: string,
): string[] {
  mkdirSync(outDir, { recursive: true });
  const copied: string[] = [];
  for (const entry of readdirSync(releaseDir)) {
    const path = join(releaseDir, entry);
    if (!statSync(path).isFile()) continue;
    if (!isDistributable(entry)) continue;
    copyFileSync(path, join(outDir, entry));
    copied.push(entry);
  }
  if (copied.length === 0) {
    throw new Error(`no distributable artifacts in ${releaseDir}`);
  }
  return copied;
}

if (import.meta.main) {
  const releaseDir = Bun.argv[2];
  const outDir = Bun.argv[3];
  if (releaseDir === undefined || outDir === undefined) {
    process.stderr.write(
      "usage: bun tooling/collect-release-artifacts.ts <release-dir> <out-dir>\n",
    );
    process.exit(2);
  }
  const copied = collectDistributables(releaseDir, outDir);
  process.stdout.write(`collected ${copied.length} artifacts\n`);
}
