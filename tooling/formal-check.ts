import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const TLC_VERSION = "1.7.4";
const TLC_URL =
  "https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar";
const TLC_SHA256 =
  "936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88";

const MODELS = [
  { module: "HubHandover", config: "HubHandover.cfg" },
  { module: "WorkerFencing", config: "WorkerFencing.cfg" },
  { module: "LocalOnlyBarrier", config: "LocalOnlyBarrier.cfg" },
] as const;

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

async function ensureJar(): Promise<string> {
  const fromEnv = process.env.ASTACK_TLC_JAR;
  if (fromEnv !== undefined && fromEnv !== "") {
    const bytes = readFileSync(fromEnv);
    if (sha256(bytes) !== TLC_SHA256) {
      throw new Error(`ASTACK_TLC_JAR does not match tla2tools ${TLC_VERSION}`);
    }
    return fromEnv;
  }
  const cacheDir = join(
    process.env.XDG_CACHE_HOME ?? join(process.env.HOME ?? "/tmp", ".cache"),
    "cominutes",
    "tla2tools",
    TLC_VERSION,
  );
  mkdirSync(cacheDir, { recursive: true });
  const jar = join(cacheDir, "tla2tools.jar");
  if (existsSync(jar) && sha256(readFileSync(jar)) === TLC_SHA256) return jar;
  const response = await fetch(TLC_URL);
  if (!response.ok) {
    throw new Error(`failed to download tla2tools.jar: ${response.status}`);
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (sha256(bytes) !== TLC_SHA256) {
    throw new Error("downloaded tla2tools.jar failed the pinned checksum");
  }
  writeFileSync(jar, bytes);
  return jar;
}

async function runTlc(
  jar: string,
  module: string,
  config: string,
): Promise<void> {
  const proc = Bun.spawn(
    [
      "java",
      "-XX:+UseParallelGC",
      "-cp",
      jar,
      "tlc2.TLC",
      "-workers",
      "1",
      "-seed",
      "1",
      "-config",
      config,
      `${module}.tla`,
    ],
    {
      cwd: join(process.cwd(), "formal"),
      stdout: "inherit",
      stderr: "inherit",
    },
  );
  const code = await proc.exited;
  if (code !== 0) {
    throw new Error(`TLC failed for ${module} with exit ${code}`);
  }
}

async function main(): Promise<number> {
  const jar = await ensureJar();
  for (const model of MODELS) {
    process.stdout.write(`formal: checking ${model.module}\n`);
    await runTlc(jar, model.module, model.config);
  }
  process.stdout.write("formal: all baseline models passed\n");
  return 0;
}

if (import.meta.main) {
  try {
    process.exit(await main());
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`${message}\n`);
    process.exit(1);
  }
}
