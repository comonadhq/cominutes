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

const BATCH = 100;

function findBinaries(paths: string[]): string[] {
  const probed = spawnSync("file", ["--mime", "--brief", "--", ...paths], {
    encoding: "utf8",
  });
  if (probed.status !== 0) {
    throw new Error("file --mime failed");
  }
  const types = probed.stdout.trimEnd().split("\n");
  if (types.length !== paths.length) {
    throw new Error("file --mime returned an unexpected number of results");
  }
  return paths.filter((_, i) => types[i]?.includes("charset=binary"));
}

function main(): number {
  const paths = trackedFiles().filter(
    (path) => !EXEMPT.some((pattern) => pattern.test(path)),
  );
  const binaries: string[] = [];
  for (let i = 0; i < paths.length; i += BATCH) {
    binaries.push(...findBinaries(paths.slice(i, i + BATCH)));
  }
  for (const path of binaries) {
    process.stderr.write(`binary file not allowed: ${path}\n`);
  }
  if (binaries.length > 0) return 1;
  process.stdout.write("binaries: 0 tracked binary files\n");
  return 0;
}

if (import.meta.main) {
  process.exit(main());
}
