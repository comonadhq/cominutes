import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

const MAX_SYMLINK_HOPS = 40;

export function canonicalScopePath(targetPath: string): string {
  let currentTarget = resolve(targetPath);
  for (let hops = 0; hops < MAX_SYMLINK_HOPS; hops += 1) {
    let cursor = currentTarget;
    const trailing: string[] = [];
    let followedSymlink = false;
    while (true) {
      try {
        const realBase = realpathSync(cursor);
        return trailing.length === 0
          ? realBase
          : join(realBase, ...trailing.reverse());
      } catch {
        let isSymlink = false;
        try {
          isSymlink = lstatSync(cursor).isSymbolicLink();
        } catch {
          isSymlink = false;
        }
        if (isSymlink) {
          try {
            const rawLink = readlinkSync(cursor);
            const parentDir = dirname(cursor);
            let realParent = parentDir;
            try {
              realParent = realpathSync(parentDir);
            } catch {
              realParent = parentDir;
            }
            const linkTarget = resolve(realParent, rawLink);
            currentTarget =
              trailing.length === 0
                ? linkTarget
                : join(linkTarget, ...trailing.reverse());
            followedSymlink = true;
            break;
          } catch {
            return resolve(targetPath);
          }
        }
        const parent = dirname(cursor);
        if (parent === cursor) {
          return currentTarget;
        }
        trailing.push(basename(cursor));
        cursor = parent;
      }
    }
    if (!followedSymlink) {
      return currentTarget;
    }
  }
  return currentTarget;
}
