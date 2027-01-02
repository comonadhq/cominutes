import { err, ok, type Result } from "../result";

export type SearchQueryError = {
  readonly kind: "empty-search-query";
};

const TOKEN_RE = /[\p{L}\p{N}\p{M}]+/gu;

export function normalizeSearchText(text: string): string {
  return text.normalize("NFC");
}

export function buildFts5Query(
  rawText: string,
): Result<string, SearchQueryError> {
  const normalized = normalizeSearchText(rawText).toLowerCase();
  const matches = normalized.match(TOKEN_RE);
  if (matches === null || matches.length === 0) {
    return err({ kind: "empty-search-query" });
  }
  const query = matches.map((token) => `"${token}"*`).join(" ");
  return ok(query);
}
