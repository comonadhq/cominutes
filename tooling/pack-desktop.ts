import {
  cpSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const desktop = join(root, "apps", "desktop");
const stage = join(desktop, "pack-stage");
const maintainerEmail = ["cominutes", "users.noreply.github.com"].join("@");
const maintainer = `CoMinutes contributors <${maintainerEmail}>`;

export function resolvePackVersion(
  env: NodeJS.Dict<string> = process.env,
  desktopManifestPath = join(desktop, "package.json"),
): string {
  const fromEnv = env.RELEASE_VERSION?.trim() ?? "";
  if (fromEnv !== "") {
    return fromEnv.startsWith("v") ? fromEnv.slice(1) : fromEnv;
  }
  const parsed = JSON.parse(readFileSync(desktopManifestPath, "utf8")) as {
    version?: string;
  };
  if (parsed.version === undefined || parsed.version === "") {
    throw new Error(`${desktopManifestPath} is missing version`);
  }
  return parsed.version;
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

async function packDesktop(): Promise<void> {
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(join(stage, "dist"), { recursive: true });

  await run(["bun", "run", "build"], desktop);
  cpSync(join(desktop, "dist"), join(stage, "dist"), { recursive: true });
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
  maintainer: ${maintainer}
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
