import { spawnSync } from "node:child_process";

const EXEMPT = [
  /^LICENSE$/,
  /^\.cursor\/astack\//,
  /^\.cursor\/skills\//,
  /^apps\/web\/public\/(?:og-image\.png|favicon\.ico)$/,
];

function trackedFiles(): string[] {
  const listed = spawnSync("git", ["ls-files", "-z"], { encoding: "buffer" });
  if (listed.status !== 0) {
    throw new Error("git ls-files failed");
  }
  return listed.stdout
    .toString("utf8")
    .split("\0")
    .filter((path) => path !== "");
}

function isBinary(path: string): boolean {
  const probed = spawnSync("file", ["--mime", path], { encoding: "utf8" });
  return probed.stdout.includes("charset=binary");
}

function main(): number {
  let failed = 0;
  for (const path of trackedFiles()) {
    if (EXEMPT.some((pattern) => pattern.test(path))) continue;
    if (isBinary(path)) {
      process.stderr.write(`binary file not allowed: ${path}\n`);
      failed = 1;
    }
  }
  if (failed === 0) process.stdout.write("binaries: 0 tracked binary files\n");
  return failed;
}

if (import.meta.main) {
  process.exit(main());
}
