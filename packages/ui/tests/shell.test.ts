import { expect, test } from "bun:test";
import * as pkg from "../src/index";

test("@cominutes/ui shell exports a module", () => {
  expect(pkg).toBeDefined();
});
