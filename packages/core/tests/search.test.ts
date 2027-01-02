import { describe, expect, test } from "bun:test";
import { buildFts5Query } from "../src/index";

describe("FTS5 query sanitization", () => {
  test("sanitizes arbitrary user text with quotes, operators and punctuation", () => {
    const q1 = buildFts5Query('  Q3 "roadmap" OR budget-review: NOT secret! ');
    expect(q1).toEqual({
      ok: true,
      value: '"q3"* "roadmap"* "or"* "budget"* "review"* "not"* "secret"*',
    });

    const q2 = buildFts5Query("Quarterly   Roadmap");
    expect(q2).toEqual({
      ok: true,
      value: '"quarterly"* "roadmap"*',
    });
  });

  test("rejects empty or punctuation-only queries", () => {
    expect(buildFts5Query("").ok).toBe(false);
    expect(buildFts5Query("   ").ok).toBe(false);
    expect(buildFts5Query('"" --- !!!').ok).toBe(false);
  });
});
