import { err, ok, type Result } from "../result";

export type SearchQueryError = {
  readonly kind: "empty-search-query";
};

const TOKEN_RE = /[0-9\p{L}]+/gu;

export function buildFts5Query(
  rawText: string,
): Result<string, SearchQueryError> {
  const matches = rawText.toLowerCase().match(TOKEN_RE);
  if (matches === null || matches.length === 0) {
    return err({ kind: "empty-search-query" });
  }
  const query = matches.map((token) => `"${token}"*`).join(" ");
  return ok(query);
}
