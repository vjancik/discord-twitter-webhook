import { expect, test } from "bun:test";
import { skipReason } from "../src/select.ts";
import { post, target } from "./helpers.ts";

const keyword = (text: string, case_sensitive = true, match: "anywhere" | "start" = "anywhere") => ({
  text,
  case_sensitive,
  match,
});

test("every kind of post is sent unless its option is turned off", () => {
  const kinds = [
    [post({ isQuote: true }), "include_quotes", "quote"],
    [post({ reply: "other" }), "include_replies", "reply"],
    [post({ reply: "thread" }), "include_thread_replies", "thread_reply"],
    [post({ repostOf: post() }), "include_reposts", "repost"],
  ] as const;
  expect(skipReason(post(), target())).toBeUndefined();
  for (const [kind, option, reason] of kinds) {
    expect(skipReason(kind, target())).toBeUndefined();
    expect(skipReason(kind, target({ [option]: false }))).toBe(reason);
    for (const [, other] of kinds) {
      if (other !== option) expect(skipReason(kind, target({ [other]: false }))).toBeUndefined();
    }
  }
});

test("keywords: case and position", () => {
  const sent = (text: string, k: ReturnType<typeof keyword>) =>
    !skipReason(post({ text }), target({ keywords: { include: [k], exclude: [] } }));
  expect(sent("Now BREAKING: x", keyword("BREAKING"))).toBe(true);
  expect(sent("Now breaking: x", keyword("BREAKING"))).toBe(false);
  expect(sent("Now breaking: x", keyword("BREAKING", false))).toBe(true);
  expect(sent("Now BREAKING: x", keyword("BREAKING", true, "start"))).toBe(false);
  expect(sent("BREAKING: x", keyword("BREAKING", true, "start"))).toBe(true);
  expect(sent("Breaking: x", keyword("BREAKING", false, "start"))).toBe(true);
});

test("keywords: any include is enough, any exclude blocks", () => {
  const t = target({ keywords: { include: [keyword("A"), keyword("B")], exclude: [keyword("spam")] } });
  expect(skipReason(post({ text: "B" }), t)).toBeUndefined();
  expect(skipReason(post({ text: "C" }), t)).toBe("keyword");
  expect(skipReason(post({ text: "A spam" }), t)).toBe("keyword");
});

test("keywords look at the original text of a repost", () => {
  const t = target({ include_reposts: true, keywords: { include: [keyword("video")], exclude: [] } });
  expect(skipReason(post({ text: "RT @x: cut…", repostOf: post({ text: "the video" }) }), t)).toBeUndefined();
});
