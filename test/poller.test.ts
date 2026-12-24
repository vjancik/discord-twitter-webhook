import { expect, test } from "bun:test";
import { parseStory, type RawStory } from "../src/facebook/post.ts";
import { Poller } from "../src/poller.ts";
import type { PostSource, RawPost, TimelinePage } from "../src/post.ts";
import { Store } from "../src/store.ts";
import { parsePost, type RawTweet } from "../src/x/post.ts";
import { FACEBOOK_ID, SAMPLE_ID, stories, rawPost, target, testClock, testLogger } from "./helpers.ts";

const MINUTE = 60;
const start = testClock().time / 1000;
/** A post made so many minutes before the start. IDs grow with time, as on X. */
const ago = (minutes: number, extra: Partial<Parameters<typeof rawPost>[0]> = {}) =>
  rawPost({ id: String(1_000_000 - minutes), at: start - minutes * MINUTE, ...extra });

class FakeX implements PostSource {
  timeline: RawTweet[] = [];
  pinned: RawTweet[] = [];
  maxPages = 10;
  lateBy = 3_600;
  pageSize = 5;
  requests = 0;
  lookups = 0;
  failOnPage?: number;
  parse(raw: RawPost) {
    return parsePost(raw as RawTweet);
  }
  async resolveUserId() {
    this.lookups++;
    return SAMPLE_ID;
  }
  async fetchPage(_: string, cursor = "0"): Promise<TimelinePage> {
    this.requests++;
    const from = Number(cursor);
    if (this.failOnPage === from / this.pageSize + 1) throw new Error("X is down");
    const next = from + this.pageSize;
    return {
      posts: [...this.pinned, ...this.timeline.slice(from, next)],
      next: next < this.timeline.length ? String(next) : undefined,
    };
  }
}

function setup(options: { catchup?: number; store?: Store; x?: FakeX; facebook?: PostSource } = {}) {
  const clock = testClock();
  const x = options.x ?? new FakeX();
  const store = options.store ?? new Store(":memory:", clock.now);
  const { log, lines } = testLogger();
  const poller = new Poller({
    sources: { twitter: x, facebook: options.facebook ?? x },
    store,
    log,
    now: clock.now,
    catchup: options.catchup,
  });
  const pending = () => store.pending(["Sample"]).map((p) => 1_000_000 - Number(p.id));
  return { x, store, poller, pending, clock, lines };
}
const minutes = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => ago(from + i));

test("first run: only the last polling interval is sent, older posts are saved as skipped", async () => {
  const { x, store, poller, pending } = setup();
  x.timeline = minutes(1, 60);
  x.pageSize = 20;
  expect(await poller.poll(target())).toEqual({ ok: true, queued: 5 });
  expect(pending()).toEqual([5, 4, 3, 2, 1]);
  expect(x.requests).toBe(1);
  expect(
    store.save(
      "Sample",
      x.timeline.slice(0, 20).map((raw) => ({ raw, post: parsePost(raw) })),
    ),
  ).toEqual([]);
  expect(store.newest("Sample")).toBe(start - MINUTE);
});

test("later polls fetch one page and queue only new posts", async () => {
  const { x, poller, pending } = setup();
  x.timeline = minutes(10, 30);
  await poller.poll(target());
  x.timeline = [ago(-2), ago(-1), ...x.timeline];
  x.requests = 0;
  expect(await poller.poll(target())).toEqual({ ok: true, queued: 2 });
  expect(pending()).toEqual([-1, -2]);
  expect(x.requests).toBe(1);
  expect(x.lookups).toBe(1);
});

test("restart: reads back to the last saved post", async () => {
  const first = setup();
  first.x.timeline = minutes(100, 130);
  await first.poller.poll(target());
  const second = setup({ store: first.store });
  second.x.timeline = minutes(88, 130);
  await second.poller.poll(target());
  expect(second.pending()).toEqual([99, 98, 97, 96, 95, 94, 93, 92, 91, 90, 89, 88]);
  expect(second.x.requests).toBe(3);
});

test("restart with a catch-up interval: sends unsent posts inside it, however recent the last saved one is", async () => {
  const first = setup();
  first.x.timeline = minutes(1, 40);
  await first.poller.poll(target());
  first.store.markPosted(String(1_000_000 - 1), "m");
  first.store.markPosted(String(1_000_000 - 2), "m");

  const second = setup({ store: first.store, catchup: 12 * MINUTE * 1000 });
  second.x.timeline = first.x.timeline;
  await second.poller.poll(target());
  expect(second.pending()).toEqual([12, 11, 10, 9, 8, 7, 6, 5, 4, 3]);
});

test("a catch-up interval also shortens a long gap, and only applies once", async () => {
  const first = setup();
  first.x.timeline = minutes(500, 510);
  await first.poller.poll(target());
  const second = setup({ store: first.store, catchup: 3 * MINUTE * 1000 });
  second.x.timeline = minutes(1, 510);
  await second.poller.poll(target());
  expect(second.pending()).toEqual([3, 2, 1]);
  second.x.timeline = [ago(-1), ...second.x.timeline];
  second.x.requests = 0;
  await second.poller.poll(target());
  expect(second.pending()).toEqual([3, 2, 1, -1]);
  expect(second.x.requests).toBe(1);
});

test("a pinned post is neither sent for being old nor taken as the end", async () => {
  const { x, poller, pending } = setup();
  x.timeline = minutes(20, 30);
  await poller.poll(target());
  x.pinned = [ago(5_000, { pinned: true })];
  x.timeline = [...minutes(-12, -1), ...x.timeline];
  await poller.poll(target());
  expect(pending()).toEqual([-1, -2, -3, -4, -5, -6, -7, -8, -9, -10, -11, -12]);
});

test("a new reply under an old post doesn't end paging early", async () => {
  const { x, poller, pending } = setup();
  x.timeline = minutes(20, 30);
  await poller.poll(target());
  const old = ago(25);
  const reply = ago(-12, { conversation: old.rest_id, replyTo: { id: old.rest_id, userId: SAMPLE_ID } });
  x.timeline = [old, reply, ...minutes(-11, -1), ...minutes(20, 30)];
  await poller.poll(target({ include_thread_replies: true }));
  expect(pending()).toEqual([-1, -2, -3, -4, -5, -6, -7, -8, -9, -10, -11, -12]);
});

test("a post that X shows late is still sent", async () => {
  const { x, poller, pending } = setup();
  x.timeline = minutes(20, 30);
  await poller.poll(target());
  x.timeline = [ago(-9), ...minutes(20, 30)];
  await poller.poll(target());
  x.timeline = [ago(-9), ago(-3), ...minutes(20, 30)];
  await poller.poll(target());
  expect(pending()).toEqual([-3, -9]);
});

test("how late a post may show up depends on the source", async () => {
  for (const [lateBy, expected] of [
    [3_600, []],
    [86_400, [300]],
  ] as const) {
    const { x, poller, pending } = setup({ catchup: 600 * MINUTE * 1000 });
    x.lateBy = lateBy;
    x.timeline = [ago(10)];
    await poller.poll(target());
    x.timeline = [ago(10), ago(300)];
    await poller.poll(target());
    expect(pending().filter((minute) => minute !== 10)).toEqual([...expected]);
  }
});

test("posts by others are ignored, filtered ones are saved as skipped", async () => {
  const { x, store, poller, pending } = setup();
  x.timeline = [ago(1, { text: "BREAKING" }), ago(2), ago(3, { authorId: "42", text: "BREAKING" })];
  const only = target({
    keywords: { include: [{ text: "BREAKING", case_sensitive: true, match: "anywhere" }], exclude: [] },
  });
  await poller.poll(only);
  expect(pending()).toEqual([1]);
  await poller.poll(target()); // Without the filter
  expect(pending()).toEqual([1]);
  expect(store.save("Sample", [])).toEqual([]);
});

test("paging stops at the limit with a warning", async () => {
  const { x, poller, pending, lines } = setup({ catchup: 86_400_000 });
  x.timeline = minutes(1, 200);
  await poller.poll(target());
  expect(x.requests).toBe(10);
  expect(pending()).toHaveLength(50);
  expect(lines.filter((l) => l.level === "warn").map((l) => l.msg)).toEqual([
    "Stopped at the page limit, older posts may be missing",
  ]);
});

test("if a later page fails nothing is saved, so the gap is read again", async () => {
  const { x, poller, pending } = setup({ catchup: 86_400_000 });
  x.timeline = minutes(1, 12);
  x.failOnPage = 2;
  expect(await poller.poll(target())).toMatchObject({ ok: false });
  expect(pending()).toEqual([]);
  expect(await poller.poll(target(), true)).toMatchObject({ ok: false });
  // The third time it settles for what it could get
  expect(await poller.poll(target(), true)).toMatchObject({ ok: true, queued: 5 });
});

test("a failed first run loses nothing, and failures are retried less and less often", async () => {
  const { x, poller, pending, clock } = setup();
  x.timeline = minutes(3, 8);
  x.failOnPage = 1;
  const polled: number[] = [];
  for (let i = 0; i < 16; i++) {
    const before = x.requests;
    await poller.poll(target());
    if (x.requests > before) polled.push(i);
    clock.time += 300_000;
  }
  expect(polled).toEqual([0, 1, 3, 7, 15]);
  expect(poller.lastSuccess(target())).toBeUndefined();
  x.failOnPage = undefined;
  await poller.poll(target(), true);
  expect(pending()).toEqual([5, 4, 3]);
  expect(poller.lastSuccess(target())).toBe(clock.time);
});

test("sources: same handle, separate accounts, and a slow one doesn't hold up the other", async () => {
  const slow = Promise.withResolvers<void>();
  const facebook: PostSource = {
    maxPages: 30,
    lateBy: 86_400,
    resolveUserId: async () => FACEBOOK_ID,
    fetchPage: async () => (await slow.promise, { posts: [{ ...stories.photo, creation_time: start - 1 }] }),
    parse: (raw) => parseStory(raw as RawStory),
  };
  const { x, poller, store } = setup({ facebook });
  x.timeline = minutes(1, 3);
  const waiting = poller.poll(target({ source: "facebook" }));
  expect(await poller.poll(target())).toEqual({ ok: true, queued: 3 });
  slow.resolve();
  expect(await waiting).toEqual({ ok: true, queued: 1 });
  expect(store.pending(["facebook:sample"]).map((p) => p.id)).toEqual([`facebook:${stories.photo.post_id}`]);
  expect(store.pending(["sample"])).toHaveLength(3);
  expect(poller.lastSuccess(target({ source: "facebook" }))).toBeDefined();
});
