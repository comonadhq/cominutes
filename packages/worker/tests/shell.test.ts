import { expect, test } from "bun:test";
import * as pkg from "../src/index";

test("@cominutes/worker shell exports a module", () => {
  expect(pkg).toBeDefined();
});
