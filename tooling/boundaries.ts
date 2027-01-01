import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

export type BoundaryFinding = {
  readonly file: string;
  readonly specifier: string;
};

const FORBIDDEN =
  /^(?:bun(?::|\/|$)|electron(?:\/|$)|expo(?:$|[-/])|@expo\/|react-native(?:\/|$)|cloudflare:|@cloudflare\/|wrangler(?:\/|$))/;

const IMPORT_RE =
  /(?:from\s+|import\s*\(\s*|require\s*\(\s*|import\s+)["']([^"']+)["']/g;

export function findForbiddenImports(source: string): string[] {
  const found: string[] = [];
  for (const match of source.matchAll(IMPORT_RE)) {
    const specifier = match[1];
    if (specifier !== undefined && FORBIDDEN.test(specifier)) {
      found.push(specifier);
    }
  }
  return found;
}

function walk(dir: string, files: string[]): void {
  for (const entry of readdirSync(dir)) {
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

export function scanCore(root: string): BoundaryFinding[] {
  const core = join(root, "packages", "core", "src");
  const files: string[] = [];
  try {
    walk(core, files);
  } catch {
    return [];
  }
  const findings: BoundaryFinding[] = [];
  for (const file of files) {
    const source = readFileSync(file, "utf8");
    for (const specifier of findForbiddenImports(source)) {
      findings.push({ file: relative(root, file), specifier });
    }
  }
  return findings;
}

function main(): number {
  const findings = scanCore(process.cwd());
  if (findings.length === 0) {
    process.stdout.write("boundaries: 0 forbidden imports in packages/core\n");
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
