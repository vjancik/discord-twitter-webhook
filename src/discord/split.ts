type Limits = {
  /** For a part that others follow */
  more: number;
  /** For a part that is the last one */
  last: number;
};

const BREAKS = [/()\n\n/g, /()\n/g, /([.!?…]["”’)]*)\s/g];

/** Where the last match ends that still fits into `room`, or -1. */
function lastBreak(text: string, room: number, pattern: RegExp): number {
  let at = -1;
  for (const match of text.slice(0, room + 1).matchAll(pattern)) {
    const end = match.index + match[1]!.length;
    if (end <= room) at = end;
  }
  return at;
}

/** Cuts through a word. Doesn't leave half an emoji or half an escape behind. */
function hardBreak(text: string, room: number): number {
  let cut = room;
  if (/[\uD800-\uDBFF]$/.test(text.slice(0, cut))) cut--;
  const backslashes = text.slice(0, cut).match(/\\+$/)?.[0].length ?? 0;
  return backslashes % 2 ? cut - 1 : cut;
}

/**
 * Splits Markdown-escaped text into parts, with an ellipsis on both sides of each cut. It cuts between paragraphs
 * if that doesn't leave a part half empty, or else between lines, sentences or words.
 */
export function splitText(text: string, limits: (part: number) => Limits): string[] {
  const parts: string[] = [];
  let rest = text.trim();
  let lead = "";
  while (lead.length + rest.length > limits(parts.length).last) {
    // At least one character is left for the next part, which may have less room because it is the last
    const room = Math.min(limits(parts.length).more - lead.length - " …".length, rest.length - 1);
    const tidy = BREAKS.map((pattern) => lastBreak(rest, room, pattern)).find((at) => at >= room / 2);
    const word = lastBreak(rest, room, /()\s/g);
    const cut = tidy ?? (word > 0 ? word : hardBreak(rest, room));
    parts.push(lead + rest.slice(0, cut).trimEnd() + (tidy === undefined ? "…" : " …"));
    rest = rest.slice(cut).trimStart();
    lead = "…";
  }
  return [...parts, lead + rest];
}
