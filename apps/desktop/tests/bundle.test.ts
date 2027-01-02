import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const desktop = join(import.meta.dir, "..");

test("desktop bundles keep electron external [control:desktop-electron-external]", async () => {
  const proc = Bun.spawn(["bun", "run", "build"], {
    cwd: desktop,
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(await proc.exited).toBe(0);
  const main = readFileSync(join(desktop, "dist", "main.js"), "utf8");
  const preload = readFileSync(join(desktop, "dist", "preload.js"), "utf8");
  expect(main).not.toContain("node_modules/electron/index.js");
  expect(preload).not.toContain("node_modules/electron/index.js");
  expect(
    main.includes('from "electron"') || main.includes('require("electron")'),
  ).toBe(true);
});

test("sandboxed preload is CommonJS [control:desktop-preload-cjs]", async () => {
  const proc = Bun.spawn(["bun", "run", "build"], {
    cwd: desktop,
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(await proc.exited).toBe(0);
  const preload = readFileSync(join(desktop, "dist", "preload.js"), "utf8");
  expect(preload).not.toMatch(/^\s*import\s/m);
  expect(preload).toContain('require("electron")');
});

test("Vite renderer build emits index.html with strict CSP and relative assets", async () => {
  const proc = Bun.spawn(["bun", "run", "build"], {
    cwd: desktop,
    stdout: "pipe",
    stderr: "pipe",
  });
  expect(await proc.exited).toBe(0);
  const html = readFileSync(
    join(desktop, "dist", "renderer", "index.html"),
    "utf8",
  );
  expect(html).toContain("Content-Security-Policy");
  expect(html).toContain("script-src 'self'");
  expect(html).toContain("media-src 'self' cominutes-media: blob:");
  expect(html).toContain("object-src 'none'");
  expect(html).toContain("./assets/");
});
