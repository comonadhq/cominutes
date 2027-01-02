import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import * as nodePath from "node:path";

const MAX_SYMLINK_HOPS = 40;

export type ScopePathStat = {
  readonly isSymbolicLink: () => boolean;
};

export type ScopePathModule = {
  readonly sep: string;
  readonly dirname: (p: string) => string;
  readonly join: (...paths: string[]) => string;
  readonly parse: (p: string) => { readonly root: string };
};

export type ScopePathDeps = {
  readonly pathMod?: ScopePathModule;
  readonly cwd?: () => string;
  readonly lstatSync?: (target: string) => ScopePathStat;
  readonly readlinkSync?: (target: string) => string;
  readonly realpathNative?: (target: string) => string;
};

function defaultRealpathNative(target: string): string {
  return typeof realpathSync.native === "function"
    ? realpathSync.native(target)
    : realpathSync(target);
}

function defaultReadlink(target: string): string {
  return String(readlinkSync(target));
}

function normalizeWin32Root(rawRoot: string): string {
  const slashesFixed = rawRoot.replaceAll("/", "\\");
  if (
    slashesFixed.length >= 2 &&
    slashesFixed[1] === ":" &&
    /[a-z]/i.test(slashesFixed[0] ?? "")
  ) {
    const drive = (slashesFixed[0] ?? "").toUpperCase();
    return slashesFixed.length === 2
      ? `${drive}:\\`
      : `${drive}:${slashesFixed.slice(2)}`;
  }
  if (
    slashesFixed.length > 2 &&
    slashesFixed.startsWith("\\\\") &&
    !slashesFixed.endsWith("\\")
  ) {
    return `${slashesFixed}\\`;
  }
  return slashesFixed;
}

function normalizeResolvedPath(
  resolved: string,
  isWin32: boolean,
  pathMod: ScopePathModule,
): string {
  if (!isWin32) {
    return resolved;
  }
  const parsedRoot = pathMod.parse(resolved).root;
  if (parsedRoot.length === 0) {
    return resolved.replaceAll("/", "\\");
  }
  const normalizedRoot = normalizeWin32Root(parsedRoot);
  const rest = resolved.slice(parsedRoot.length).replaceAll("/", "\\");
  return `${normalizedRoot}${rest}`;
}

function splitSegments(raw: string, isWin32: boolean): string[] {
  if (raw.length === 0) {
    return [];
  }
  return isWin32 ? raw.split(/[\\/]+/) : raw.split("/");
}

function resolveRootAndSegments(
  input: string,
  baseDir: string,
  isWin32: boolean,
  pathMod: ScopePathModule,
): { readonly root: string; readonly segments: string[] } {
  const parsedRoot = pathMod.parse(input).root;
  if (parsedRoot.length === 0) {
    return {
      root: baseDir,
      segments: splitSegments(input, isWin32),
    };
  }
  const remainder = input.slice(parsedRoot.length);
  if (!isWin32) {
    return {
      root: parsedRoot,
      segments: splitSegments(remainder, false),
    };
  }
  if (parsedRoot === "\\" || parsedRoot === "/") {
    const baseRoot = pathMod.parse(baseDir).root;
    const effectiveRoot =
      baseRoot.length > 0 ? normalizeWin32Root(baseRoot) : "\\";
    return {
      root: effectiveRoot,
      segments: splitSegments(remainder, true),
    };
  }
  if (parsedRoot.length === 2 && parsedRoot[1] === ":") {
    const targetDrive = (parsedRoot[0] ?? "").toUpperCase();
    const baseRoot = pathMod.parse(baseDir).root;
    if (
      baseRoot.length >= 2 &&
      baseRoot[1] === ":" &&
      (baseRoot[0] ?? "").toUpperCase() === targetDrive
    ) {
      return {
        root: baseDir,
        segments: splitSegments(remainder, true),
      };
    }
    return {
      root: `${targetDrive}:\\`,
      segments: splitSegments(remainder, true),
    };
  }
  return {
    root: normalizeWin32Root(parsedRoot),
    segments: splitSegments(remainder, true),
  };
}

function canonicalBaseDir(
  cwdFn: () => string,
  realpathNativeFn: (target: string) => string,
  isWin32: boolean,
  pathMod: ScopePathModule,
): string {
  const rawCwd = cwdFn();
  let resolved: string;
  try {
    resolved = realpathNativeFn(rawCwd);
  } catch {
    resolved = rawCwd;
  }
  const normalized = normalizeResolvedPath(resolved, isWin32, pathMod);
  const root = pathMod.parse(normalized).root;
  if (
    normalized.length > root.length &&
    (normalized.endsWith("/") || (isWin32 && normalized.endsWith("\\")))
  ) {
    return normalized.slice(0, -1);
  }
  return normalized;
}

export function canonicalScopePath(
  targetPath: string,
  deps?: ScopePathDeps,
): string {
  const pathMod = deps?.pathMod ?? nodePath;
  const cwdFn = deps?.cwd ?? process.cwd;
  const lstatFn = deps?.lstatSync ?? lstatSync;
  const readlinkFn = deps?.readlinkSync ?? defaultReadlink;
  const realpathNativeFn = deps?.realpathNative ?? defaultRealpathNative;
  const isWin32 = pathMod.sep === "\\";

  const baseDir = canonicalBaseDir(cwdFn, realpathNativeFn, isWin32, pathMod);
  const initial = resolveRootAndSegments(targetPath, baseDir, isWin32, pathMod);
  let resolved = initial.root;
  const queue = [...initial.segments];
  let hops = 0;

  while (queue.length > 0) {
    const seg = queue.shift();
    if (seg === undefined || seg === "" || seg === ".") {
      continue;
    }
    if (seg === "..") {
      resolved = pathMod.dirname(resolved);
      continue;
    }
    const candidate = pathMod.join(resolved, seg);
    let stat: ScopePathStat | undefined;
    try {
      stat = lstatFn(candidate);
    } catch {
      stat = undefined;
    }
    if (
      stat !== undefined &&
      stat.isSymbolicLink() &&
      hops < MAX_SYMLINK_HOPS
    ) {
      try {
        const rawLink = readlinkFn(candidate);
        hops += 1;
        const next = resolveRootAndSegments(
          rawLink,
          resolved,
          isWin32,
          pathMod,
        );
        resolved = next.root;
        queue.unshift(...next.segments);
        continue;
      } catch {
        resolved = candidate;
        continue;
      }
    }
    if (stat !== undefined && !stat.isSymbolicLink()) {
      try {
        resolved = normalizeResolvedPath(
          realpathNativeFn(candidate),
          isWin32,
          pathMod,
        );
        continue;
      } catch {
        resolved = candidate;
        continue;
      }
    }
    resolved = candidate;
  }

  return resolved;
}
