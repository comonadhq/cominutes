import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { buildIndex } from "../src/search-index";
import { search, position } from "../src/meeting";

test("[control:web-search] FTS5 terms intersect within one speaker turn and resolve to its audio offset", () => {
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

type Seconds = number;
type Cursor = ReturnType<typeof position>;
type SpokenWord = Cursor["word"];
function spokenWord(cursor: Cursor): SpokenWord {
  return cursor.word;
}
function compose<A, B, C>(g: (value: B) => C, f: (value: A) => B) {
  return (value: A) => g(f(value));
}
test("[control:web-cursor] composing the playback cursor with word selection preserves boundaries", () => {
  const id = <T>(value: T) => value;
  for (const [seconds, expected] of [
    [0, "The"],
    [5, "Yes."],
    [5 + 5 / 13, "Let’s"],
    [10, "I’ll"],
    [20, "review."],
  ] as const) {
    const cursor = position(seconds);
    expect(compose(id, position)(seconds)).toEqual(cursor);
    expect(compose(position, id<Seconds>)(seconds)).toEqual(cursor);
    expect(compose(id, spokenWord)(cursor)).toBe(expected);
    expect(compose(spokenWord, id<Cursor>)(cursor)).toBe(expected);
    expect(compose(compose(spokenWord, id<Cursor>), position)(seconds)).toBe(
      expected,
    );
    expect(compose(spokenWord, compose(id<Cursor>, position))(seconds)).toBe(
      expected,
    );
  }
});
