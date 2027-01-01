import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findForbiddenImports, scanCore } from "./boundaries";

describe("core runtime boundary [control:boundaries-reject-runtime]", () => {
  test("packages/core currently has zero forbidden runtime imports", () => {
    const findings = scanCore(join(import.meta.dir, ".."));
    expect(findings).toEqual([]);
  });

  test("rejects a Bun import inside packages/core", () => {
    const root = mkdtempSync(join(tmpdir(), "cominutes-boundary-"));
    const core = join(root, "packages", "core", "src");
    mkdirSync(core, { recursive: true });
    writeFileSync(
      join(core, "leak.ts"),
      'import { Database } from "bun:sqlite";\nexport const db = Database;\n',
    );
    const findings = scanCore(root);
    expect(findings.length).toBeGreaterThan(0);
    expect(findings[0]?.specifier).toBe("bun:sqlite");
  });

  test("rejects Electron, Expo and Cloudflare imports", () => {
    expect(findForbiddenImports('import { app } from "electron";')).toEqual([
      "electron",
    ]);
    expect(findForbiddenImports('import { Audio } from "expo-av";')).toEqual([
      "expo-av",
    ]);
    expect(
      findForbiddenImports(
        'import { WorkerEntrypoint } from "cloudflare:workers";',
      ),
    ).toEqual(["cloudflare:workers"]);
  });

  test("rejects side-effect Electron and Bun imports", () => {
    expect(findForbiddenImports('import "electron";')).toEqual(["electron"]);
    expect(findForbiddenImports('import "bun:sqlite";')).toEqual([
      "bun:sqlite",
    ]);
  });

  test("allows Effect and relative imports", () => {
    expect(
      findForbiddenImports(
        'import { Effect } from "effect";\nimport { BlobId } from "./blobs";\n',
      ),
    ).toEqual([]);
  });
});
