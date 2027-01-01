import { expect, test } from "bun:test";
import { parseLegs } from "./gates";

test("parseLegs rejects a missing equals sign", () => {
  const parsed = parseLegs(["lint"]);
  expect(parsed.ok).toBe(false);
});
