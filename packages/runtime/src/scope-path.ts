import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { dirname } from "node:path";

const MAX_SYMLINK_HOPS = 40;

function realpathNative(target: string): string {
  return typeof realpathSync.native === "function"
    ? realpathSync.native(target)
    : realpathSync(target);
}

function canonicalBaseDir(): string {
  const cwd = process.cwd();
  try {
    return realpathNative(cwd);
  } catch {
    return cwd;
  }
}

export function canonicalScopePath(targetPath: string): string {
  let resolved = targetPath.startsWith("/") ? "/" : canonicalBaseDir();
  const queue = targetPath.split("/");
  let hops = 0;

  while (queue.length > 0) {
    const seg = queue.shift();
    if (seg === undefined || seg === "" || seg === ".") {
      continue;
    }
    if (seg === "..") {
      resolved = dirname(resolved);
      continue;
    }
    const candidate = resolved === "/" ? `/${seg}` : `${resolved}/${seg}`;
    let stat: ReturnType<typeof lstatSync> | undefined;
    try {
      stat = lstatSync(candidate);
    } catch {
      stat = undefined;
    }
    if (
      stat !== undefined &&
      stat.isSymbolicLink() &&
      hops < MAX_SYMLINK_HOPS
    ) {
      try {
        const rawLink = readlinkSync(candidate);
        hops += 1;
        if (rawLink.startsWith("/")) {
          resolved = "/";
        }
        queue.unshift(...rawLink.split("/"));
        continue;
      } catch {
        resolved = candidate;
        continue;
      }
    }
    if (stat !== undefined && !stat.isSymbolicLink()) {
      try {
        resolved = realpathNative(candidate);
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
