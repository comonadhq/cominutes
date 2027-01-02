import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  findForbiddenImports,
  scanCore,
  scanUiSdkSeam,
  scanZeroEffect,
} from "./boundaries";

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
        'import { registerRootComponent } from "expo/build/launch/registerRootComponent";',
      ),
    ).toEqual(["expo/build/launch/registerRootComponent"]);
    expect(
      findForbiddenImports('import { app } from "electron/main";'),
    ).toEqual(["electron/main"]);
    expect(
      findForbiddenImports('import { Database } from "bun/sqlite";'),
    ).toEqual(["bun/sqlite"]);
    expect(
      findForbiddenImports(
        'import { WorkerEntrypoint } from "cloudflare:workers";',
      ),
    ).toEqual(["cloudflare:workers"]);
    expect(
      findForbiddenImports('import { getPlatformProxy } from "wrangler";'),
    ).toEqual(["wrangler"]);
    expect(
      findForbiddenImports('import { unstable_dev } from "wrangler/unstable";'),
    ).toEqual(["wrangler/unstable"]);
  });

  test("rejects side-effect Electron and Bun imports even before subsequent imports", () => {
    expect(findForbiddenImports('import "electron";')).toEqual(["electron"]);
    expect(findForbiddenImports('import "bun:sqlite";')).toEqual([
      "bun:sqlite",
    ]);
    expect(
      findForbiddenImports(
        'import "bun:sqlite";\nimport { Schema } from "effect";\n',
      ),
    ).toEqual(["bun:sqlite"]);
  });

  test("allows Effect and relative imports and ignores comments or strings", () => {
    expect(
      findForbiddenImports(
        'import { Effect } from "effect";\nimport { BlobId } from "./blobs";\n// import "bun:sqlite";\nconst msg = \'import "electron"\';\nconst rx = /["\']/;\n',
      ),
    ).toEqual([]);
  });

  test("catches type imports, re-exports, dynamic imports and require calls", () => {
    expect(
      findForbiddenImports(
        'import type { Database } from "bun:sqlite";\nexport * from "electron";\nconst mod = require("expo-av");\nconst dyn = import("cloudflare:workers");\n',
      ),
    ).toEqual(["bun:sqlite", "electron", "expo-av", "cloudflare:workers"]);
  });

  test("handles import.meta, regex literals, JSX apostrophes, generics, import types and nested templates", () => {
    expect(
      findForbiddenImports(
        'if (import.meta.main) { const mod = await import("bun:sqlite"); }',
      ),
    ).toEqual(["bun:sqlite"]);
    expect(
      findForbiddenImports('if (ready) /import "electron"/.test(text);'),
    ).toEqual([]);
    expect(
      findForbiddenImports(
        'export function View() { return <div>It\'s OK</div>; }\nconst m = import("electron");',
      ),
    ).toEqual(["electron"]);
    expect(
      findForbiddenImports(
        'import type { Database } from\n"bun:sqlite";\nexport type App = import("electron").App;\nconst identity = <T>(value: T) => value;\n',
      ),
    ).toEqual(["bun:sqlite", "electron"]);
    expect(
      findForbiddenImports(
        'import { type Database } from "bun:sqlite";\nconst tpl = `outer ${`inner\nimport type { X } from "electron";\n`}`;',
      ),
    ).toEqual(["bun:sqlite"]);
  });
});

describe("zero-Effect and UI SDK seam boundaries [control:ui-boundaries]", () => {
  test("packages/contracts and packages/ui currently have zero Effect or runtime imports", () => {
    const findings = scanZeroEffect(join(import.meta.dir, ".."));
    expect(findings).toEqual([]);
  });

  test("rejects Effect imports inside packages/contracts and packages/ui", () => {
    const root = mkdtempSync(join(tmpdir(), "cominutes-zero-effect-"));
    const uiSrc = join(root, "packages", "ui", "src");
    const contractsSrc = join(root, "packages", "contracts", "src");
    mkdirSync(uiSrc, { recursive: true });
    mkdirSync(contractsSrc, { recursive: true });
    writeFileSync(join(uiSrc, "leak.ts"), 'import { Schema } from "effect";\n');
    writeFileSync(
      join(contractsSrc, "leak.ts"),
      'import * as E from "@effect/schema";\n',
    );
    const findings = scanZeroEffect(root);
    expect(findings.map((f) => f.specifier)).toEqual([
      "@effect/schema",
      "effect",
    ]);
  });

  test("rejects Effect imports and dependencies inside apps/web", () => {
    const root = mkdtempSync(join(tmpdir(), "cominutes-web-boundary-"));
    const webDir = join(root, "apps", "web");
    mkdirSync(join(webDir, "src"), { recursive: true });
    mkdirSync(join(webDir, ".next"), { recursive: true });
    writeFileSync(
      join(webDir, "src", "leak.ts"),
      'import "bun";\nimport { Effect } from "effect";\nimport "@cominutes/core";\n',
    );
    writeFileSync(join(webDir, ".next", "built.js"), 'import "effect";\n');
    writeFileSync(
      join(webDir, "package.json"),
      JSON.stringify({ dependencies: { "@effect/platform": "1.0.0" } }),
    );
    expect(scanZeroEffect(root)).toEqual([
      { file: "apps/web/src/leak.ts", specifier: "effect" },
      { file: "apps/web/src/leak.ts", specifier: "@cominutes/core" },
      { file: "apps/web/package.json", specifier: "@effect/platform" },
    ]);
  });

  test("rejects raw @ui-sdk imports outside packages/ui including root app entry points", () => {
    const root = mkdtempSync(join(tmpdir(), "cominutes-uisdk-seam-"));
    const appSrc = join(root, "apps", "desktop", "src");
    const mobileDir = join(root, "apps", "mobile");
    const uiSrc = join(root, "packages", "ui", "src");
    mkdirSync(appSrc, { recursive: true });
    mkdirSync(mobileDir, { recursive: true });
    mkdirSync(uiSrc, { recursive: true });
    writeFileSync(
      join(appSrc, "bad.tsx"),
      'import { createPopup } from "@ui-sdk/react";\n',
    );
    writeFileSync(
      join(mobileDir, "App.tsx"),
      'import { createCommand } from "@ui-sdk/core";\n',
    );
    writeFileSync(
      join(uiSrc, "allowed.tsx"),
      'import { createPopup } from "@ui-sdk/react";\n',
    );
    const findings = scanUiSdkSeam(root);
    expect(findings).toEqual([
      { file: "apps/desktop/src/bad.tsx", specifier: "@ui-sdk/react" },
      { file: "apps/mobile/App.tsx", specifier: "@ui-sdk/core" },
    ]);
  });

  test("rejects Effect dependency declarations and contracts runtime imports", () => {
    const root = mkdtempSync(join(tmpdir(), "cominutes-manifest-boundary-"));
    const uiDir = join(root, "packages", "ui");
    const contractsSrc = join(root, "packages", "contracts", "src");
    mkdirSync(uiDir, { recursive: true });
    mkdirSync(contractsSrc, { recursive: true });
    writeFileSync(
      join(uiDir, "package.json"),
      JSON.stringify({
        name: "@cominutes/ui",
        optionalDependencies: { effect: "4.2.0" },
      }),
    );
    writeFileSync(
      join(contractsSrc, "bad.ts"),
      'import { createNodeCryptoAdapter } from "@cominutes/runtime";\n',
    );
    const findings = scanZeroEffect(root);
    expect(findings).toEqual([
      {
        file: "packages/contracts/src/bad.ts",
        specifier: "@cominutes/runtime",
      },
      { file: "packages/ui/package.json", specifier: "effect" },
    ]);
  });
});
