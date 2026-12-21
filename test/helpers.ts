import { BaseType, CursoredData, type Tweet } from "rettiwt-api";
import type { Target } from "../src/config.ts";
import type { Card } from "../src/discord/card.ts";
import { createLogger } from "../src/logger.ts";
import { parsePost, type Post, type RawPost } from "../src/x/post.ts";

/** Pages in the exact format X returns, with made-up names, text, IDs and links. */
async function rawPage(name: string): Promise<RawPost[]> {
  const body = await Bun.file(new URL(`fixtures/${name}-timeline.raw.json`, import.meta.url)).json();
  return new CursoredData<Tweet>(body, BaseType.TWEET).list.map((tweet) => tweet.raw);
}
export const sample = await rawPage("sample");
export const sampleNews = await rawPage("sample-news");

export const SAMPLE_ID = "1000000000000000001";

export const target = (overrides: Partial<Target> = {}): Target => ({
  handle: "Sample",
  poll_interval: 300_000,
  include_replies: false,
  include_thread_replies: false,
  include_quotes: true,
  include_reposts: false,
  keywords: { include: [], exclude: [] },
  ...overrides,
});

type RawOptions = {
  id: string;
  /** Unix seconds */
  at: number;
  text?: string;
  conversation?: string;
  replyTo?: { id: string; userId: string };
  authorId?: string;
  pinned?: boolean;
};

/** The parts of a raw post that tests change. Rettiwt's own type only allows complete posts. */
type EditableRawPost = {
  rest_id: string;
  legacy: Record<string, unknown>;
  core: { user_results: { result: { rest_id: string; legacy: Record<string, unknown> } } };
  card?: unknown;
  note_tweet?: unknown;
  quoted_status_result?: unknown;
};
/** The same object, under a type that can be changed. */
export const editable = (raw: RawPost) => raw as unknown as EditableRawPost;

/** A plain post in X's own format, made from a real one. */
export function rawPost({
  id,
  at,
  text = `Post ${id}`,
  conversation = id,
  replyTo,
  authorId,
  pinned,
}: RawOptions): RawPost {
  const post = structuredClone(sample.find((r) => !r.legacy.extended_entities && !r.legacy.retweeted_status_result)!);
  const raw = editable(post);
  raw.rest_id = id;
  Object.assign(raw.legacy, {
    id_str: id,
    conversation_id_str: conversation,
    created_at: new Date(at * 1000).toUTCString(),
    full_text: text,
    entities: {},
  });
  if (replyTo)
    Object.assign(raw.legacy, { in_reply_to_status_id_str: replyTo.id, in_reply_to_user_id_str: replyTo.userId });
  const user = raw.core.user_results.result;
  if (authorId) user.rest_id = authorId;
  user.legacy.pinned_tweet_ids_str = pinned ? [id] : [];
  return post;
}

export const post = (overrides: Partial<Post> = {}): Post => ({
  ...parsePost(rawPost({ id: "1", at: 1_000 })),
  text: "Hello",
  ...overrides,
});

/** The text blocks of a card, in order. */
export const cardTexts = (card: Card) =>
  card.components[0]!.components.flatMap((part) => (part.type === 10 ? [part.content] : []));

/** The media addresses in each gallery of a card. */
export const cardGalleries = (card: Card) =>
  card.components[0]!.components.flatMap((part) =>
    part.type === 12 ? [part.items.map((item) => item.media.url)] : [],
  );

/** A logger that collects its lines. */
export function testLogger() {
  const lines: Record<string, unknown>[] = [];
  const output = { write: (line: string) => void lines.push(JSON.parse(line)) };
  return { log: createLogger({ level: "trace", interactive: false, output }), lines };
}

/** A clock that only moves when something sleeps. */
export function testClock(start = 1_800_000_000_000) {
  const clock = {
    time: start,
    slept: [] as number[],
    now: () => clock.time,
    sleep: async (ms: number, signal?: AbortSignal) => {
      signal?.throwIfAborted();
      clock.slept.push(ms);
      clock.time += Math.max(0, ms);
    },
  };
  return clock;
}
