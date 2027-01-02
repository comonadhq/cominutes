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

type LexToken =
  | { readonly kind: "ident"; readonly value: string }
  | { readonly kind: "string"; readonly value: string }
  | { readonly kind: "punct"; readonly value: string }
  | { readonly kind: "other" };

const REGEX_PRECEDING_KEYWORDS = new Set([
  "return",
  "case",
  "throw",
  "in",
  "of",
  "typeof",
  "void",
  "delete",
  "new",
  "yield",
  "await",
  "else",
  "do",
]);

function canStartRegex(prev: LexToken | undefined): boolean {
  if (prev === undefined) return true;
  if (prev.kind === "ident") return REGEX_PRECEDING_KEYWORDS.has(prev.value);
  if (prev.kind === "punct") {
    return prev.value !== ")" && prev.value !== "]";
  }
  return false;
}

function isIdentStart(ch: string): boolean {
  return (
    (ch >= "a" && ch <= "z") ||
    (ch >= "A" && ch <= "Z") ||
    ch === "_" ||
    ch === "$"
  );
}

function isIdentPart(ch: string): boolean {
  return isIdentStart(ch) || (ch >= "0" && ch <= "9");
}

function readQuotedString(
  source: string,
  start: number,
  quote: string,
): { readonly value: string; readonly next: number } {
  let i = start + 1;
  let value = "";
  while (i < source.length) {
    const ch = source[i] ?? "";
    if (ch === "\\") {
      const escaped = source[i + 1] ?? "";
      value += escaped;
      i += 2;
      continue;
    }
    if (ch === quote) {
      return { value, next: i + 1 };
    }
    value += ch;
    i += 1;
  }
  return { value, next: i };
}

function tokenizeSource(source: string): LexToken[] {
  const tokens: LexToken[] = [];
  const templateBraceStack: number[] = [];
  let braceDepth = 0;
  let i = 0;

  const push = (token: LexToken): void => {
    tokens.push(token);
  };

  while (i < source.length) {
    const ch = source[i] ?? "";
    const next = source[i + 1] ?? "";

    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      i += 1;
      continue;
    }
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
        i += 1;
      }
      i += 2;
      continue;
    }
    if (ch === "/" && canStartRegex(tokens[tokens.length - 1])) {
      i += 1;
      let inClass = false;
      while (i < source.length) {
        const r = source[i] ?? "";
        if (r === "\\") {
          i += 2;
          continue;
        }
        if (r === "[") inClass = true;
        else if (r === "]") inClass = false;
        else if (r === "/" && !inClass) {
          i += 1;
          while (i < source.length && isIdentStart(source[i] ?? "")) i += 1;
          break;
        } else if (r === "\n") {
          break;
        }
        i += 1;
      }
      push({ kind: "other" });
      continue;
    }
    if (ch === '"' || ch === "'") {
      const read = readQuotedString(source, i, ch);
      push({ kind: "string", value: read.value });
      i = read.next;
      continue;
    }
    if (ch === "`") {
      i += 1;
      let literal = "";
      let hasInterpolation = false;
      while (i < source.length) {
        const t = source[i] ?? "";
        if (t === "\\") {
          literal += source[i + 1] ?? "";
          i += 2;
          continue;
        }
        if (t === "$" && source[i + 1] === "{") {
          hasInterpolation = true;
          templateBraceStack.push(braceDepth);
          braceDepth += 1;
          i += 2;
          push({ kind: "other" });
          break;
        }
        if (t === "`") {
          i += 1;
          if (!hasInterpolation) {
            push({ kind: "string", value: literal });
          } else {
            push({ kind: "other" });
          }
          break;
        }
        literal += t;
        i += 1;
      }
      continue;
    }
    if (ch === "{") {
      braceDepth += 1;
      push({ kind: "punct", value: "{" });
      i += 1;
      continue;
    }
    if (ch === "}") {
      braceDepth = Math.max(0, braceDepth - 1);
      const topTemplate = templateBraceStack[templateBraceStack.length - 1];
      if (topTemplate !== undefined && braceDepth === topTemplate) {
        templateBraceStack.pop();
        i += 1;
        while (i < source.length) {
          const t = source[i] ?? "";
          if (t === "\\") {
            i += 2;
            continue;
          }
          if (t === "$" && source[i + 1] === "{") {
            templateBraceStack.push(braceDepth);
            braceDepth += 1;
            i += 2;
            break;
          }
          if (t === "`") {
            i += 1;
            break;
          }
          i += 1;
        }
        push({ kind: "other" });
        continue;
      }
      push({ kind: "punct", value: "}" });
      i += 1;
      continue;
    }
    if (isIdentStart(ch)) {
      let end = i + 1;
      while (end < source.length && isIdentPart(source[end] ?? "")) end += 1;
      push({ kind: "ident", value: source.slice(i, end) });
      i = end;
      continue;
    }
    if (ch >= "0" && ch <= "9") {
      let end = i + 1;
      while (
        end < source.length &&
        (isIdentPart(source[end] ?? "") || source[end] === ".")
      ) {
        end += 1;
      }
      push({ kind: "other" });
      i = end;
      continue;
    }
    push({ kind: "punct", value: ch });
    i += 1;
  }

  return tokens;
}

function isPropertyAccess(tokens: readonly LexToken[], index: number): boolean {
  const prev = index > 0 ? tokens[index - 1] : undefined;
  return prev !== undefined && prev.kind === "punct" && prev.value === ".";
}

function skipBraceGroup(tokens: readonly LexToken[], start: number): number {
  let depth = 0;
  let i = start;
  while (i < tokens.length) {
    const tok = tokens[i];
    if (tok?.kind === "punct" && tok.value === "{") depth += 1;
    else if (tok?.kind === "punct" && tok.value === "}") {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
    i += 1;
  }
  return i;
}

function extractImportSpecifiers(source: string): string[] {
  const tokens = tokenizeSource(source);
  const specifiers: string[] = [];
  let i = 0;

  while (i < tokens.length) {
    const tok = tokens[i];
    if (tok === undefined || tok.kind !== "ident") {
      i += 1;
      continue;
    }
    if (isPropertyAccess(tokens, i)) {
      i += 1;
      continue;
    }

    if (tok.value === "require") {
      const open = tokens[i + 1];
      const arg = tokens[i + 2];
      if (
        open?.kind === "punct" &&
        open.value === "(" &&
        arg?.kind === "string"
      ) {
        specifiers.push(arg.value);
        i += 3;
        continue;
      }
      i += 1;
      continue;
    }

    if (tok.value === "import") {
      const next = tokens[i + 1];
      if (next?.kind === "string") {
        specifiers.push(next.value);
        i += 2;
        continue;
      }
      if (next?.kind === "punct" && next.value === "(") {
        const arg = tokens[i + 2];
        if (arg?.kind === "string") {
          specifiers.push(arg.value);
          i += 3;
          continue;
        }
        i += 2;
        continue;
      }
      let j = i + 1;
      while (j < tokens.length) {
        const cur = tokens[j];
        if (cur === undefined) break;
        if (cur.kind === "punct" && cur.value === "{") {
          j = skipBraceGroup(tokens, j);
          continue;
        }
        if (cur.kind === "punct" && cur.value === ";") {
          j += 1;
          break;
        }
        if (cur.kind === "ident" && cur.value === "from") {
          const spec = tokens[j + 1];
          if (spec?.kind === "string") {
            specifiers.push(spec.value);
            j += 2;
            break;
          }
        }
        if (cur.kind === "ident" && cur.value === "require") {
          const open = tokens[j + 1];
          const spec = tokens[j + 2];
          if (
            open?.kind === "punct" &&
            open.value === "(" &&
            spec?.kind === "string"
          ) {
            specifiers.push(spec.value);
            j += 3;
            break;
          }
        }
        if (
          cur.kind === "ident" &&
          (cur.value === "import" || cur.value === "export")
        ) {
          break;
        }
        j += 1;
      }
      i = j;
      continue;
    }

    if (tok.value === "export") {
      let j = i + 1;
      const maybeType = tokens[j];
      if (maybeType?.kind === "ident" && maybeType.value === "type") {
        j += 1;
      }
      const clause = tokens[j];
      if (clause?.kind === "punct" && clause.value === "{") {
        j = skipBraceGroup(tokens, j);
        const fromTok = tokens[j];
        const spec = tokens[j + 1];
        if (
          fromTok?.kind === "ident" &&
          fromTok.value === "from" &&
          spec?.kind === "string"
        ) {
          specifiers.push(spec.value);
          i = j + 2;
          continue;
        }
      } else if (clause?.kind === "punct" && clause.value === "*") {
        j += 1;
        const asTok = tokens[j];
        if (asTok?.kind === "ident" && asTok.value === "as") {
          j += 2;
        }
        const fromTok = tokens[j];
        const spec = tokens[j + 1];
        if (
          fromTok?.kind === "ident" &&
          fromTok.value === "from" &&
          spec?.kind === "string"
        ) {
          specifiers.push(spec.value);
          i = j + 2;
          continue;
        }
      }
      i += 1;
      continue;
    }

    i += 1;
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
