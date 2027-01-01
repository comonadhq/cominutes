import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

test("mobile shell uses Expo Dev Build metadata", () => {
  const app = JSON.parse(
    readFileSync(join(import.meta.dir, "..", "app.json"), "utf8"),
  ) as { expo: { slug: string } };
  expect(app.expo.slug).toBe("cominutes");
});
