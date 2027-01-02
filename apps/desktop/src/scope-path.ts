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
  readonly env?: Readonly<Record<string, string | undefined>>;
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

function isUncRoot(root: string): boolean {
  return root.length > 2 && root.startsWith("\\\\");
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
  if (isUncRoot(slashesFixed)) {
    const withTrailing = slashesFixed.endsWith("\\")
      ? slashesFixed
      : `${slashesFixed}\\`;
    return withTrailing.toLowerCase();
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

function canonicalizeRoot(
  root: string,
  isWin32: boolean,
  pathMod: ScopePathModule,
  realpathNativeFn: (target: string) => string,
): string {
  if (!isWin32) {
    return root;
  }
  const parsedRoot = pathMod.parse(root).root;
  if (parsedRoot !== root || !isUncRoot(root)) {
    return root;
  }
  try {
    const real = normalizeResolvedPath(realpathNativeFn(root), true, pathMod);
    const realRoot = pathMod.parse(real).root;
    if (real === realRoot) {
      return normalizeWin32Root(realRoot);
    }
    if (real.length > realRoot.length && real.endsWith("\\")) {
      return real.slice(0, -1);
    }
    return real;
  } catch {
    return normalizeWin32Root(root).toLowerCase();
  }
}

function lookupDriveCwd(
  driveLetter: string,
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const upperKey = `=${driveLetter.toUpperCase()}:`;
  const directUpper = env[upperKey];
  if (typeof directUpper === "string" && directUpper.length > 0) {
    return directUpper;
  }
  const lowerKey = `=${driveLetter.toLowerCase()}:`;
  const directLower = env[lowerKey];
  if (typeof directLower === "string" && directLower.length > 0) {
    return directLower;
  }
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === upperKey) {
      const value = env[key];
      if (typeof value === "string" && value.length > 0) {
        return value;
      }
    }
  }
  return undefined;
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
  env: Readonly<Record<string, string | undefined>>,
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
    const driveCwd = lookupDriveCwd(targetDrive, env);
    if (driveCwd !== undefined) {
      const driveCwdRoot = pathMod.parse(driveCwd).root;
      if (
        driveCwdRoot.length >= 3 &&
        driveCwdRoot[1] === ":" &&
        (driveCwdRoot[0] ?? "").toUpperCase() === targetDrive
      ) {
        return {
          root: `${targetDrive}:\\`,
          segments: [
            ...splitSegments(driveCwd.slice(driveCwdRoot.length), true),
            ...splitSegments(remainder, true),
          ],
        };
      }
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
  const canonicalRoot = canonicalizeRoot(
    root,
    isWin32,
    pathMod,
    realpathNativeFn,
  );
  const withCanonicalRoot =
    canonicalRoot !== root
      ? `${canonicalRoot}${normalized.slice(root.length)}`
      : normalized;
  if (
    withCanonicalRoot.length > canonicalRoot.length &&
    (withCanonicalRoot.endsWith("/") ||
      (isWin32 && withCanonicalRoot.endsWith("\\")))
  ) {
    return withCanonicalRoot.slice(0, -1);
  }
  return withCanonicalRoot;
}

export function canonicalScopePath(
  targetPath: string,
  deps?: ScopePathDeps,
): string {
  const pathMod = deps?.pathMod ?? nodePath;
  const cwdFn = deps?.cwd ?? process.cwd;
  const env = deps?.env ?? process.env;
  const lstatFn = deps?.lstatSync ?? lstatSync;
  const readlinkFn = deps?.readlinkSync ?? defaultReadlink;
  const realpathNativeFn = deps?.realpathNative ?? defaultRealpathNative;
  const isWin32 = pathMod.sep === "\\";

  const baseDir = canonicalBaseDir(cwdFn, realpathNativeFn, isWin32, pathMod);
  const initial = resolveRootAndSegments(
    targetPath,
    baseDir,
    isWin32,
    pathMod,
    env,
  );
  let resolved = canonicalizeRoot(
    initial.root,
    isWin32,
    pathMod,
    realpathNativeFn,
  );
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
          env,
        );
        resolved = canonicalizeRoot(
          next.root,
          isWin32,
          pathMod,
          realpathNativeFn,
        );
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
