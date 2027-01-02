import { createHash } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

const TLC_VERSION = "1.7.4";
const TLC_URL =
  "https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar";
const TLC_SHA256 =
  "936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88";

type NegativeControl = {
  readonly file: string;
  readonly action: string;
  readonly original: string;
  readonly replacement: string;
  readonly defect: string;
  readonly expect: {
    readonly kind: "invariant" | "property";
    readonly name: string;
  };
};

type ModelEntry = {
  readonly name: string;
  readonly model: {
    readonly module: string;
    readonly config: string;
  };
  readonly negative: NegativeControl;
  readonly extraNegatives?: readonly NegativeControl[];
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseNegative(raw: unknown): NegativeControl {
  if (!isRecord(raw) || !isRecord(raw["expect"])) {
    throw new Error("Invalid negative control entry in formal/models.json");
  }
  const file = raw["file"];
  const action = raw["action"];
  const original = raw["original"];
  const replacement = raw["replacement"];
  const defect = raw["defect"];
  const kind = raw["expect"]["kind"];
  const name = raw["expect"]["name"];
  if (
    typeof file !== "string" ||
    typeof action !== "string" ||
    typeof original !== "string" ||
    typeof replacement !== "string" ||
    typeof defect !== "string" ||
    (kind !== "invariant" && kind !== "property") ||
    typeof name !== "string"
  ) {
    throw new Error("Malformed negative control fields in formal/models.json");
  }
  return {
    file,
    action,
    original,
    replacement,
    defect,
    expect: { kind, name },
  };
}

function loadExtraNegatives(
  root: string,
): ReadonlyMap<string, readonly NegativeControl[]> {
  const path = join(root, "formal", "negative-controls.json");
  const grouped = new Map<string, NegativeControl[]>();
  if (!existsSync(path)) {
    return grouped;
  }
  const raw: unknown = JSON.parse(readFileSync(path, "utf8"));
  if (!isRecord(raw) || !Array.isArray(raw["controls"])) {
    throw new Error("Invalid formal/negative-controls.json");
  }
  for (const item of raw["controls"]) {
    if (!isRecord(item) || typeof item["model"] !== "string") {
      throw new Error("Invalid control in formal/negative-controls.json");
    }
    const control = parseNegative(item);
    const list = grouped.get(item["model"]) ?? [];
    list.push(control);
    grouped.set(item["model"], list);
  }
  return grouped;
}

function loadModelsManifest(root: string): readonly ModelEntry[] {
  const raw: unknown = JSON.parse(
    readFileSync(join(root, "formal", "models.json"), "utf8"),
  );
  if (!isRecord(raw) || !Array.isArray(raw["models"])) {
    throw new Error("Invalid formal/models.json");
  }
  const extraByModel = loadExtraNegatives(root);
  const entries: ModelEntry[] = [];
  for (const item of raw["models"]) {
    if (!isRecord(item) || !isRecord(item["model"])) {
      throw new Error("Invalid model entry in formal/models.json");
    }
    const name = item["name"];
    const modulePath = item["model"]["module"];
    const configPath = item["model"]["config"];
    if (
      typeof name !== "string" ||
      typeof modulePath !== "string" ||
      typeof configPath !== "string"
    ) {
      throw new Error("Invalid model paths in formal/models.json");
    }
    const negative = parseNegative(item["negative"]);
    entries.push({
      name,
      model: { module: modulePath, config: configPath },
      negative,
      extraNegatives: extraByModel.get(name) ?? [],
    });
  }
  return entries;
}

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

async function runTlcCapture(
  jar: string,
  cwd: string,
  moduleFile: string,
  configFile: string,
): Promise<{ readonly code: number; readonly output: string }> {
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
      "-cleanup",
      "-config",
      configFile,
      moduleFile,
    ],
    {
      cwd,
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, output: `${stdout}${stderr}` };
}

function mutateActionBlock(
  source: string,
  action: string,
  original: string,
  replacement: string,
): string {
  const lines = source.split("\n");
  const startRe = new RegExp(`^${action}(?:\\([^)]*\\))?\\s*==`);
  const startIndex = lines.findIndex((line) => startRe.test(line));
  if (startIndex === -1) {
    throw new Error(`action "${action}" not found in module`);
  }
  let endIndex = lines.length;
  for (let i = startIndex + 1; i < lines.length; i++) {
    const line = lines[i];
    if (line !== undefined && (line.trim() === "" || line.startsWith("===="))) {
      endIndex = i;
      break;
    }
  }
  const block = lines.slice(startIndex, endIndex).join("\n");
  const occurrences = block.split(original).length - 1;
  if (occurrences !== 1) {
    throw new Error(
      `action "${action}" expected 1 occurrence of guard, found ${occurrences}`,
    );
  }
  const mutatedBlock = block.replace(original, replacement);
  return [
    ...lines.slice(0, startIndex),
    mutatedBlock,
    ...lines.slice(endIndex),
  ].join("\n");
}

async function runNegativeControl(
  jar: string,
  root: string,
  entry: ModelEntry,
  control: NegativeControl,
): Promise<void> {
  const scratch = mkdtempSync(join(tmpdir(), "cominutes-tlc-neg-"));
  try {
    cpSync(join(root, "formal"), scratch, { recursive: true });
    const targetFile = join(scratch, basename(control.file));
    const source = readFileSync(targetFile, "utf8");
    const mutated = mutateActionBlock(
      source,
      control.action,
      control.original,
      control.replacement,
    );
    writeFileSync(targetFile, mutated);

    const res = await runTlcCapture(
      jar,
      scratch,
      basename(entry.model.module),
      basename(entry.model.config),
    );
    if (res.code === 0) {
      throw new Error(
        `negative control for ${entry.name} (${control.action}) unexpectedly passed TLC`,
      );
    }
    const expectedText =
      control.expect.kind === "invariant"
        ? `Invariant ${control.expect.name} is violated`
        : control.expect.name;
    if (!res.output.includes(expectedText)) {
      throw new Error(
        `negative control for ${entry.name} (${control.action}) failed without expected "${expectedText}":\n${res.output}`,
      );
    }
    process.stdout.write(
      `formal: negative PASS ${entry.name}/${control.action} -> violated ${control.expect.name}\n`,
    );
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

async function main(): Promise<number> {
  const root = process.cwd();
  const jar = await ensureJar();
  const models = loadModelsManifest(root);

  for (const entry of models) {
    process.stdout.write(`formal: checking ${entry.name}\n`);
    const positive = await runTlcCapture(
      jar,
      join(root, "formal"),
      basename(entry.model.module),
      basename(entry.model.config),
    );
    process.stdout.write(positive.output);
    if (positive.code !== 0) {
      throw new Error(
        `TLC failed for ${entry.name} with exit ${positive.code}`,
      );
    }

    const controls = [entry.negative, ...(entry.extraNegatives ?? [])];
    for (const control of controls) {
      await runNegativeControl(jar, root, entry, control);
    }
  }
  process.stdout.write("formal: all positive and negative controls passed\n");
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
