import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { buildIndex } from "../search-index";
import { search, position } from "../src/meeting";

test("FTS5 terms intersect within one speaker turn and resolve to its audio offset", () => {
  const db = new Database();
  try {
    const index = buildIndex(db);
    expect(search(index, " FRID launch ")).toEqual([5]);
    expect(search(index, "launch assets")).toEqual([]);
    expect(search(index, "!!!")).toEqual([]);
    expect(position(5).line.speaker).toBe("Maya");
    expect(position(20).word).toBe("review.");
  } finally {
    db.close();
  }
});
test("a boundary selects exactly the word spoken even at fractional offsets", () => {
  expect(position(5 + 5 / 13).word).toBe("Let’s");
  expect(position(5 + 10 / 13).word).toBe("launch");
  expect(position(15 + 5 / 11).word).toBe("I’ll");
  expect(position(5 + 15 / 13).word).toBe("on");
  expect(position(10 + 45 / 11).word).toBe("Thursday");
});
