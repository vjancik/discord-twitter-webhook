import { expect, test } from "bun:test";
import { splitText } from "../src/discord/split.ts";

const split = (text: string, more: number, last = more) => splitText(text, () => ({ more, last }));

test("cuts between paragraphs, or else lines, sentences, words, and only then inside a word", () => {
  expect(split("Short", 40)).toEqual(["Short"]);
  expect(split("", 40)).toEqual([""]);
  expect(split("One two three. Four five.\n\nSix seven eight nine ten.", 40)).toEqual([
    "One two three. Four five. …",
    "…Six seven eight nine ten.",
  ]);
  expect(split("One two three four five\nsix seven eight nine ten", 40)[0]).toBe("One two three four five …");
  expect(split("One two three four five. Six seven eight nine", 40)[0]).toBe("One two three four five. …");
  expect(split("One two three four five six seven eight nine", 40)[0]).toBe("One two three four five six seven…");
  expect(split("x".repeat(50), 40)).toEqual([`${"x".repeat(38)}…`, `…${"x".repeat(12)}`]);
});

test("random text: every part fits, nothing is lost, no half emoji or escape", () => {
  const bits = [
    "word",
    " ",
    " ",
    "\n",
    "\n\n",
    "🙂",
    "\\*",
    "\\\\",
    "end. ",
    "https://example.com/a_b?c=1",
    "x".repeat(70),
  ];
  const random = (n: number) => Math.floor(Math.random() * n);
  for (let i = 0; i < 3_000; i++) {
    const text = Array.from({ length: random(120) }, () => bits[random(bits.length)]).join("");
    const more = 40 + random(100);
    const last = more - random(20);
    const parts = split(text, more, last);
    const bare = parts.map((part, at) => {
      expect(part.length).toBeLessThanOrEqual(at === parts.length - 1 ? last : more);
      expect(part.isWellFormed()).toBe(true);
      const start = at ? part.slice(1) : part;
      return at < parts.length - 1 ? start.replace(/ ?…$/, "") : start;
    });
    for (const part of bare.slice(0, -1)) expect((part.match(/\\+$/)?.[0].length ?? 0) % 2).toBe(0);
    expect(bare.join("").replace(/\s/g, "")).toBe(text.replace(/\s/g, ""));
  }
});
