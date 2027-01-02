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

const IMPORT_RE =
  /(?:from\s+|import\s*\(\s*|require\s*\(\s*|import\s+)["']([^"']+)["']/g;

function matchSpecifiers(source: string, pattern: RegExp): string[] {
  const found: string[] = [];
  for (const match of source.matchAll(IMPORT_RE)) {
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

function walk(dir: string, files: string[]): void {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const entry of entries.sort()) {
    const path = join(dir, entry);
    const stat = statSync(path);
    if (stat.isDirectory()) {
      if (entry === "node_modules" || entry === "dist") continue;
      walk(path, files);
      continue;
    }
    if (/\.(?:ts|tsx|mts|cts|js|jsx)$/.test(entry)) files.push(path);
  }
}

function scanDir(
  root: string,
  targetDir: string,
  patterns: readonly RegExp[],
): BoundaryFinding[] {
  const files: string[] = [];
  walk(targetDir, files);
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

export function scanCore(root: string): BoundaryFinding[] {
  return scanDir(root, join(root, "packages", "core", "src"), [
    FORBIDDEN_RUNTIME,
  ]);
}

export function scanZeroEffect(root: string): BoundaryFinding[] {
  const patterns = [FORBIDDEN_EFFECT, FORBIDDEN_RUNTIME];
  return [
    ...scanDir(root, join(root, "packages", "contracts", "src"), patterns),
    ...scanDir(root, join(root, "packages", "ui", "src"), patterns),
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
      const srcDir = join(groupDir, entry, "src");
      findings.push(...scanDir(root, srcDir, [FORBIDDEN_RAW_UI_SDK]));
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
