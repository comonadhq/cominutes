import { independence } from "../links";

type Tone = "accent" | "green" | "amber";
export type Block =
  | { kind: "p"; text: string }
  | { kind: "h3"; text: string }
  | { kind: "list"; ordered: boolean; items: readonly string[] }
  | { kind: "callout"; tone: Tone; title: string; text: string }
  | { kind: "notice"; text: string }
  | { kind: "code"; code: string }
  | {
      kind: "table";
      caption: string;
      head: readonly string[];
      rows: readonly (readonly string[])[];
    }
  | { kind: "analytics-choice" };

type Section = { heading: string; blocks: readonly Block[] };
export type Article = {
  eyebrow: string;
  heading: string;
  lead: string;
  author: "founder" | "company";
  sections: readonly Section[];
};

export const p = (text: string): Block => ({ kind: "p", text });
export const h3 = (text: string): Block => ({ kind: "h3", text });
export const ul = (...items: string[]): Block => ({
  kind: "list",
  ordered: false,
  items,
});
export const ol = (...items: string[]): Block => ({
  kind: "list",
  ordered: true,
  items,
});
export const callout = (tone: Tone, title: string, text: string): Block => ({
  kind: "callout",
  tone,
  title,
  text,
});
export const notice = (text: string): Block => ({ kind: "notice", text });
export const independenceNotice = notice(independence);
export const code = (...lines: string[]): Block => ({
  kind: "code",
  code: lines.join("\n"),
});
export const table = (
  caption: string,
  head: readonly string[],
  ...rows: (readonly string[])[]
): Block => ({ kind: "table", caption, head, rows });
export const section = (heading: string, ...blocks: Block[]): Section => ({
  heading,
  blocks,
});

export function slug(heading: string) {
  return heading
    .toLowerCase()
    .replace(/['’]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

type Inline =
  | { kind: "text" | "strong" | "code"; text: string }
  | { kind: "link"; text: string; href: string };

export function inline(source: string): Inline[] {
  const parts: Inline[] = [];
  let at = 0;
  for (const match of source.matchAll(
    /\[([^\]]+)\]\(([^)\s]+)\)|\*\*([^*]+)\*\*|`([^`]+)`/g,
  )) {
    if (match.index > at)
      parts.push({ kind: "text", text: source.slice(at, match.index) });
    const [whole, label, href, strong, literal] = match;
    if (label !== undefined && href !== undefined)
      parts.push({ kind: "link", text: label, href });
    else if (strong !== undefined) parts.push({ kind: "strong", text: strong });
    else if (literal !== undefined) parts.push({ kind: "code", text: literal });
    at = match.index + whole.length;
  }
  if (at < source.length) parts.push({ kind: "text", text: source.slice(at) });
  return parts;
}
