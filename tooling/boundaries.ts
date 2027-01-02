import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { parse, type ParserPlugin } from "@babel/parser";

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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readStringLiteral(node: unknown): string | undefined {
  if (!isRecord(node)) return undefined;
  if (node["type"] === "StringLiteral" && typeof node["value"] === "string") {
    return node["value"];
  }
  if (
    node["type"] === "TemplateLiteral" &&
    Array.isArray(node["expressions"]) &&
    node["expressions"].length === 0 &&
    Array.isArray(node["quasis"]) &&
    node["quasis"].length === 1
  ) {
    const quasi = node["quasis"][0];
    if (
      isRecord(quasi) &&
      isRecord(quasi["value"]) &&
      typeof quasi["value"]["cooked"] === "string"
    ) {
      return quasi["value"]["cooked"];
    }
  }
  return undefined;
}

function parseModuleAst(source: string, fileName?: string): unknown {
  const tsPlugins: ParserPlugin[] = ["typescript", "decorators-legacy"];
  const tsxPlugins: ParserPlugin[] = ["typescript", "jsx", "decorators-legacy"];
  const opts = {
    sourceType: "unambiguous" as const,
    allowReturnOutsideFunction: true,
    errorRecovery: false,
  };

  if (fileName !== undefined) {
    const isJsx = /\.(?:tsx|jsx)$/.test(fileName);
    return parse(source, { ...opts, plugins: isJsx ? tsxPlugins : tsPlugins });
  }

  try {
    return parse(source, { ...opts, plugins: tsPlugins });
  } catch {
    return parse(source, { ...opts, plugins: tsxPlugins });
  }
}

function extractImportSpecifiers(source: string, fileName?: string): string[] {
  const ast = parseModuleAst(source, fileName);
  const specifiers: string[] = [];

  function visit(node: unknown): void {
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (!isRecord(node)) return;

    const nodeType = node["type"];
    if (
      nodeType === "ImportDeclaration" ||
      nodeType === "ExportNamedDeclaration" ||
      nodeType === "ExportAllDeclaration"
    ) {
      const spec = readStringLiteral(node["source"]);
      if (spec !== undefined) specifiers.push(spec);
    } else if (nodeType === "TSExternalModuleReference") {
      const spec = readStringLiteral(node["expression"]);
      if (spec !== undefined) specifiers.push(spec);
    } else if (nodeType === "TSImportType") {
      const spec = readStringLiteral(node["argument"]);
      if (spec !== undefined) specifiers.push(spec);
    } else if (nodeType === "ImportExpression") {
      const spec = readStringLiteral(node["source"]);
      if (spec !== undefined) specifiers.push(spec);
    } else if (nodeType === "CallExpression") {
      const callee = node["callee"];
      const args = node["arguments"];
      const isImportCall = isRecord(callee) && callee["type"] === "Import";
      const isRequireCall =
        isRecord(callee) &&
        callee["type"] === "Identifier" &&
        callee["name"] === "require";
      if ((isImportCall || isRequireCall) && Array.isArray(args)) {
        const spec = readStringLiteral(args[0]);
        if (spec !== undefined) specifiers.push(spec);
      }
    }

    for (const [key, value] of Object.entries(node)) {
      if (
        key === "loc" ||
        key === "start" ||
        key === "end" ||
        key === "tokens" ||
        key === "comments" ||
        key === "extra"
      ) {
        continue;
      }
      if (typeof value === "object" && value !== null) {
        visit(value);
      }
    }
  }

  visit(ast);
  return specifiers;
}

function matchSpecifiers(
  source: string,
  pattern: RegExp,
  fileName?: string,
): string[] {
  return extractImportSpecifiers(source, fileName).filter((spec) =>
    pattern.test(spec),
  );
}

export function findForbiddenImports(source: string): string[] {
  return matchSpecifiers(source, FORBIDDEN_RUNTIME);
}

const SKIP_DIRS = new Set([
  "node_modules",
  "dist",
  ".next",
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
    const specifiers = extractImportSpecifiers(source, file);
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
  const webDir = join(root, "apps", "web");
  const webPatterns = [FORBIDDEN_EFFECT, FORBIDDEN_CONTRACT_DEPS];
  return [
    ...scanPackageSources(root, contractsDir, contractsPatterns),
    ...scanPackageManifest(root, contractsDir, contractsPatterns),
    ...scanPackageSources(root, uiDir, uiPatterns),
    ...scanPackageManifest(root, uiDir, uiPatterns),
    ...scanPackageSources(root, webDir, webPatterns),
    ...scanPackageManifest(root, webDir, webPatterns),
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
      "boundaries: 0 forbidden imports across core, contracts, ui, web and ui-sdk seam\n",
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
