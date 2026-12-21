import { expect, test } from "bun:test";
import { skipReason } from "../src/select.ts";
import { post, target } from "./helpers.ts";

const keyword = (text: string, case_sensitive = true, match: "anywhere" | "start" = "anywhere") => ({
  text,
  case_sensitive,
  match,
});

test("post types follow the target's settings", () => {
  expect(skipReason(post(), target())).toBeUndefined();
  expect(skipReason(post({ isQuote: true }), target())).toBeUndefined();
  expect(skipReason(post({ isQuote: true }), target({ include_quotes: false }))).toBe("quote");
  expect(skipReason(post({ reply: "other" }), target({ include_thread_replies: true }))).toBe("reply");
  expect(skipReason(post({ reply: "other" }), target({ include_replies: true }))).toBeUndefined();
  expect(skipReason(post({ reply: "thread" }), target({ include_replies: true }))).toBe("thread_reply");
  expect(skipReason(post({ reply: "thread" }), target({ include_thread_replies: true }))).toBeUndefined();
  expect(skipReason(post({ repostOf: post() }), target())).toBe("repost");
  expect(skipReason(post({ repostOf: post() }), target({ include_reposts: true }))).toBeUndefined();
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
