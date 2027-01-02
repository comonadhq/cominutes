import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";

function manifest(directory) {
  return JSON.parse(readFileSync(directory + "/package.json", "utf8"));
}

const previous = JSON.parse(
  execFileSync("git", ["show", process.argv[2] + ":package.json"], {
    encoding: "utf8",
  }),
);
const current = manifest(".");
if (
  previous.packageManager !== current.packageManager ||
  previous.engines?.node !== current.engines?.node
) {
  process.exit(1);
}

for (const directory of ["apps/web", "packages/ui", "packages/contracts"]) {
  const { dependencies, devDependencies } = manifest(directory);
  for (const [name, spec] of Object.entries({
    ...dependencies,
    ...devDependencies,
  })) {
    if (
      spec === "catalog:" &&
      previous.workspaces.catalog[name] !== current.workspaces.catalog[name]
    ) {
      process.exit(1);
    }
  }
}
