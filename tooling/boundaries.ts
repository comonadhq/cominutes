import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

export type BoundaryFinding = {
  readonly file: string;
  readonly specifier: string;
};

const FORBIDDEN_RUNTIME =
  /^(?:bun(?::|\/|$)|electron(?:\/|$)|expo(?:$|[-/])|@expo\/|react-native(?:\/|$)|cloudflare:|@cloudflare\/|wrangler(?:\/|$))/;

const FORBIDDEN_EFFECT = /^(?:effect(?:\/|$)|@effect\/)/;

const FORBIDDEN_RAW_UI_SDK = /^@ui-sdk(?:\/|$)/;

const FORBIDDEN_CONTRACT_DEPS =
  /^(?:@cominutes\/(?:core|runtime|hub|worker|mcp|db|supabase)(?:\/|$))/;

const IMPORT_RE =
  /(?:(?:import|export)\s+(?:type\s+)?[\s\S]*?\s+from\s+|import\s*\(\s*|require\s*\(\s*|import\s+)["']([^"']+)["']/g;

function stripComments(source: string): string {
  return source
    .replaceAll(/\/\*[\s\S]*?\*\//g, "")
    .replaceAll(/(^|[^:])\/\/.*$/gm, "$1");
}

function matchSpecifiers(source: string, pattern: RegExp): string[] {
  const cleaned = stripComments(source);
  const found: string[] = [];
  for (const match of cleaned.matchAll(IMPORT_RE)) {
    const specifier = match[1];
    if (specifier !== undefined && pattern.test(specifier)) {
      found.push(specifier);
    }
  }
  return found;
}

export function findForbiddenImports(source: string): string[] {
  return matchSpecifiers(source, FORBIDDEN_RUNTIME);
}

const SKIP_DIRS = new Set([
  "node_modules",
  "dist",
  "tests",
  "__tests__",
  ".turbo",
  "release",
  "pack-stage",
]);

function walkWorkspaceSources(dir: string, files: string[]): void {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const entry of entries.sort()) {
    if (SKIP_DIRS.has(entry)) continue;
    const path = join(dir, entry);
    const stat = statSync(path);
    if (stat.isDirectory()) {
      walkWorkspaceSources(path, files);
      continue;
    }
    if (
      /\.(?:ts|tsx|mts|cts|js|jsx)$/.test(entry) &&
      !/\.test\.[a-z]+$/.test(entry)
    ) {
      files.push(path);
    }
  }
}

function scanPackageSources(
  root: string,
  packageDir: string,
  patterns: readonly RegExp[],
): BoundaryFinding[] {
  const files: string[] = [];
  walkWorkspaceSources(packageDir, files);
  const findings: BoundaryFinding[] = [];
  for (const file of files) {
    const source = readFileSync(file, "utf8");
    for (const pattern of patterns) {
      for (const specifier of matchSpecifiers(source, pattern)) {
        findings.push({ file: relative(root, file), specifier });
      }
    }
  }
  return findings;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function scanPackageManifest(
  root: string,
  packageDir: string,
  patterns: readonly RegExp[],
): BoundaryFinding[] {
  const manifestPath = join(packageDir, "package.json");
  let raw: string;
  try {
    raw = readFileSync(manifestPath, "utf8");
  } catch {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!isRecord(parsed)) return [];
  const findings: BoundaryFinding[] = [];
  const sections = ["dependencies", "devDependencies", "peerDependencies"];
  for (const section of sections) {
    const deps = parsed[section];
    if (!isRecord(deps)) continue;
    for (const depName of Object.keys(deps).sort()) {
      for (const pattern of patterns) {
        if (pattern.test(depName)) {
          findings.push({
            file: relative(root, manifestPath),
            specifier: depName,
          });
        }
      }
    }
  }
  return findings;
}

export function scanCore(root: string): BoundaryFinding[] {
  const coreDir = join(root, "packages", "core");
  return [
    ...scanPackageSources(root, coreDir, [FORBIDDEN_RUNTIME]),
    ...scanPackageManifest(root, coreDir, [FORBIDDEN_RUNTIME]),
  ];
}

export function scanZeroEffect(root: string): BoundaryFinding[] {
  const contractsDir = join(root, "packages", "contracts");
  const uiDir = join(root, "packages", "ui");
  const contractsPatterns = [
    FORBIDDEN_EFFECT,
    FORBIDDEN_RUNTIME,
    FORBIDDEN_CONTRACT_DEPS,
  ];
  const uiPatterns = [FORBIDDEN_EFFECT, FORBIDDEN_RUNTIME];
  return [
    ...scanPackageSources(root, contractsDir, contractsPatterns),
    ...scanPackageManifest(root, contractsDir, contractsPatterns),
    ...scanPackageSources(root, uiDir, uiPatterns),
    ...scanPackageManifest(root, uiDir, uiPatterns),
  ];
}

export function scanUiSdkSeam(root: string): BoundaryFinding[] {
  const findings: BoundaryFinding[] = [];
  for (const group of ["apps", "packages"]) {
    const groupDir = join(root, group);
    let entries: string[];
    try {
      entries = readdirSync(groupDir);
    } catch {
      continue;
    }
    for (const entry of entries.sort()) {
      if (group === "packages" && entry === "ui") continue;
      const pkgDir = join(groupDir, entry);
      findings.push(
        ...scanPackageSources(root, pkgDir, [FORBIDDEN_RAW_UI_SDK]),
        ...scanPackageManifest(root, pkgDir, [FORBIDDEN_RAW_UI_SDK]),
      );
    }
  }
  return findings;
}

export function scanWorkspaceBoundaries(root: string): BoundaryFinding[] {
  return [...scanCore(root), ...scanZeroEffect(root), ...scanUiSdkSeam(root)];
}

function main(): number {
  const findings = scanWorkspaceBoundaries(process.cwd());
  if (findings.length === 0) {
    process.stdout.write(
      "boundaries: 0 forbidden imports across core, contracts, ui and ui-sdk seam\n",
    );
    return 0;
  }
  for (const finding of findings) {
    process.stderr.write(
      `boundaries: ${finding.file} imports ${finding.specifier}\n`,
    );
  }
  return 1;
}

if (import.meta.main) {
  process.exit(main());
}
