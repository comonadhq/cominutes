import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

test("desktop shell keeps context isolation and sandbox on [control:desktop-secure-defaults]", () => {
  const source = readFileSync(
    join(import.meta.dir, "..", "src", "main.ts"),
    "utf8",
  );
  expect(source).toContain("contextIsolation: true");
  expect(source).toContain("sandbox: true");
  expect(source).toContain("nodeIntegration: false");
});
