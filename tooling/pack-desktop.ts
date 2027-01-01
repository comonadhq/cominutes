import { cpSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const desktop = join(root, "apps", "desktop");
const stage = join(desktop, "pack-stage");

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

rmSync(stage, { recursive: true, force: true });
mkdirSync(join(stage, "dist"), { recursive: true });

await run(["bun", "run", "build"], desktop);
cpSync(join(desktop, "dist"), join(stage, "dist"), { recursive: true });
writeFileSync(
  join(stage, "package.json"),
  `${JSON.stringify(
    {
      name: "cominutes-desktop",
      version: "0.1.0",
      description: "CoMinutes Electron desktop shell",
      author: "CoMinutes contributors",
      license: "AGPL-3.0-only",
      main: "dist/main.js",
      devDependencies: {
        electron: "39.2.7",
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
asar: true
forceCodeSigning: false
electronVersion: 39.2.7
mac:
  target:
    - dmg
    - zip
  identity: null
win:
  target:
    - nsis
linux:
  target:
    - AppImage
    - deb
`,
);

await run(
  ["bunx", "--no-install", "electron-builder", "--dir", "--publish", "never"],
  stage,
);
