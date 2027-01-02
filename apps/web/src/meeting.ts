export const turns = [
  {
    start: 0,
    minute: null,
    speaker: "You",
    text: "The beta feedback looks good. Are we ready to ship the new dashboard?",
  },
  {
    start: 5,
    minute: {
      kind: "Decision",
      summary: "Launch the dashboard on Friday with a staged rollout.",
    },
    speaker: "Maya",
    text: "Yes. Let’s launch on Friday and roll it out to everyone in stages.",
  },
  {
    start: 10,
    minute: {
      kind: "Action item",
      summary: "Send final design assets to engineering by Thursday afternoon.",
    },
    speaker: "You",
    text: "I’ll send the final design assets to engineering by Thursday afternoon.",
  },
  {
    start: 15,
    minute: {
      kind: "Follow-up",
      summary: "Maya will share adoption numbers at the next review.",
    },
    speaker: "Maya",
    text: "Great. I’ll bring the adoption numbers to our next product review.",
  },
] as const;
export const duration = 20;
export function position(seconds: number) {
  const line = turns.findLast((turn) => turn.start <= seconds) ?? turns[0];
  const words = line.text.split(" ");
  const end = turns.find((turn) => turn.start > line.start)?.start ?? duration;
  const offsets = words.map(
    (_, i) => line.start + (i * (end - line.start)) / words.length,
  );
  const index = Math.max(
    0,
    offsets.findLastIndex((at) => at <= seconds),
  );
  return { line, end, words, offsets, index, word: words[index] };
}
export type Posting = { term: string; start: number };
export function search(index: readonly Posting[], query: string) {
  const terms = query.toLowerCase().match(/[a-z0-9]+/g);
  if (!terms) return [];
  return turns
    .filter((line) =>
      terms.every((prefix) =>
        index.some(
          (hit) => hit.start === line.start && hit.term.startsWith(prefix),
        ),
      ),
    )
    .map((line) => line.start);
}
