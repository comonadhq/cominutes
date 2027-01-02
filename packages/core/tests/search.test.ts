import { describe, expect, test } from "bun:test";
import { buildFts5Query } from "../src/index";

describe("FTS5 query sanitization and Unicode normalization", () => {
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

  test("normalizes NFC and NFD Unicode equivalently and keeps non-ASCII digits", () => {
    const nfc = buildFts5Query("séparation");
    const nfd = buildFts5Query("se\u0301paration");
    expect(nfc).toEqual(nfd);
    expect(nfc).toEqual({ ok: true, value: '"séparation"*' });

    expect(buildFts5Query("٣٤५")).toEqual({ ok: true, value: '"٣٤५"*' });
  });

  test("rejects empty or punctuation-only queries", () => {
    expect(buildFts5Query("").ok).toBe(false);
    expect(buildFts5Query("   ").ok).toBe(false);
    expect(buildFts5Query('"" --- !!!').ok).toBe(false);
  });
});
