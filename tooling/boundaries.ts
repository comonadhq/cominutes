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

const TSX_TRANSPILER = new Bun.Transpiler({ loader: "tsx" });

function stripBlockAndLineComments(source: string): string {
  let out = "";
  let i = 0;
  while (i < source.length) {
    const ch = source[i] ?? "";
    const next = source[i + 1] ?? "";
    if (ch === "/" && next === "/") {
      i += 2;
      while (i < source.length && source[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (
        i + 1 < source.length &&
        !(source[i] === "*" && source[i + 1] === "/")
      ) {
        if (source[i] === "\n") out += "\n";
        i += 1;
      }
      i += 2;
      continue;
    }
    if (ch === "`") {
      out += " ";
      i += 1;
      while (i < source.length) {
        const t = source[i] ?? "";
        if (t === "\\") {
          i += 2;
          continue;
        }
        if (t === "\n") {
          out += "\n";
        }
        if (t === "`") {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      out += ch;
      i += 1;
      while (i < source.length) {
        const q = source[i] ?? "";
        if (q === "\\") {
          out += q + (source[i + 1] ?? "");
          i += 2;
          continue;
        }
        out += q;
        i += 1;
        if (q === ch || q === "\n") break;
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

const TYPE_ONLY_IMPORT_EXPORT_RE =
  /^[ \t]*(?:import|export)[ \t]+(?:type[ \t]+[\s\S]*?|\{[^}]*\btype\b[^}]*\})[ \t]+from[ \t]*["']([^"']+)["']/gm;

function extractImportSpecifiers(source: string): string[] {
  const specifiers: string[] = [];
  const seen = new Set<string>();

  const add = (spec: string): void => {
    if (!seen.has(spec)) {
      seen.add(spec);
      specifiers.push(spec);
    }
  };

  for (const imp of TSX_TRANSPILER.scanImports(source)) {
    add(imp.path);
  }

  const withoutComments = stripBlockAndLineComments(source);
  for (const match of withoutComments.matchAll(TYPE_ONLY_IMPORT_EXPORT_RE)) {
    const spec = match[1];
    if (spec !== undefined) {
      add(spec);
    }
  }

  return specifiers;
}

function matchSpecifiers(source: string, pattern: RegExp): string[] {
  return extractImportSpecifiers(source).filter((spec) => pattern.test(spec));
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
    const specifiers = extractImportSpecifiers(source);
    for (const pattern of patterns) {
      for (const specifier of specifiers) {
        if (pattern.test(specifier)) {
          findings.push({ file: relative(root, file), specifier });
        }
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
  const sections = [
    "dependencies",
    "devDependencies",
    "peerDependencies",
    "optionalDependencies",
  ];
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
