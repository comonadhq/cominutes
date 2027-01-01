import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

test("manual release checks out the requested tag [control:release-checkout-tag]", () => {
  const workflow = readFileSync(
    join(import.meta.dir, "..", ".github", "workflows", "release.yml"),
    "utf8",
  );
  expect(workflow).toContain("github.event.inputs.tag");
  expect(workflow).toMatch(/ref:\s*\$\{\{/);
});
