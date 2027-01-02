import { realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

export function canonicalScopePath(targetPath: string): string {
  let cursor = resolve(targetPath);
  const trailing: string[] = [];
  while (true) {
    try {
      const realBase = realpathSync(cursor);
      return trailing.length === 0
        ? realBase
        : join(realBase, ...trailing.reverse());
    } catch {
      const parent = dirname(cursor);
      if (parent === cursor) {
        return resolve(targetPath);
      }
      trailing.push(basename(cursor));
      cursor = parent;
    }
  }
}
