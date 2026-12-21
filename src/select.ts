import type { Keyword, Target } from "./config.ts";
import type { Post } from "./x/post.ts";

export type SkipReason = "before_window" | "repost" | "reply" | "thread_reply" | "quote" | "keyword";

function matches(text: string, keyword: Keyword): boolean {
  const [haystack, needle] = keyword.case_sensitive
    ? [text, keyword.text]
    : [text.toLowerCase(), keyword.text.toLowerCase()];
  return keyword.match === "start" ? haystack.startsWith(needle) : haystack.includes(needle);
}

/** Why this target's settings leave the post out, or undefined if it should be sent. */
export function skipReason(post: Post, target: Target): SkipReason | undefined {
  if (post.repostOf && !target.include_reposts) return "repost";
  if (post.reply === "other" && !target.include_replies) return "reply";
  if (post.reply === "thread" && !target.include_thread_replies) return "thread_reply";
  if (post.isQuote && !target.include_quotes) return "quote";

  const { include, exclude } = target.keywords;
  const { text } = post.repostOf ?? post;
  if (include.length && !include.some((keyword) => matches(text, keyword))) return "keyword";
  if (exclude.some((keyword) => matches(text, keyword))) return "keyword";
}
