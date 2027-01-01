import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

function workspaceManifests(): string[] {
  const roots = ["apps", "packages"];
  const files = ["package.json", "tooling/package.json"];
  for (const root of roots) {
    for (const entry of readdirSync(root)) {
      files.push(join(root, entry, "package.json"));
    }
  }
  return files;
}

function main(): number {
  const license = readFileSync("LICENSE", "utf8");
  if (!license.includes("GNU AFFERO GENERAL PUBLIC LICENSE")) {
    process.stderr.write("licenses: LICENSE is not AGPL-3.0\n");
    return 1;
  }
  let failed = 0;
  for (const file of workspaceManifests()) {
    const parsed = JSON.parse(readFileSync(file, "utf8")) as {
      license?: string;
    };
    if (parsed.license !== "AGPL-3.0-only") {
      process.stderr.write(`licenses: ${file} is not AGPL-3.0-only\n`);
      failed = 1;
    }
  }
  if (failed === 0) process.stdout.write("licenses: AGPL-3.0-only\n");
  return failed;
}

if (import.meta.main) {
  const mode = Bun.argv[2];
  if (mode !== "--check") {
    process.stderr.write("usage: bun tooling/licenses.ts --check\n");
    process.exit(2);
  }
  process.exit(main());
}
