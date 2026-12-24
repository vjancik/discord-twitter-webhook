import { logName, targetKey, type Target } from "./config.ts";
import type { Logger } from "./logger.ts";
import type { Post, PostSource, RawPost, Source, Sources } from "./post.ts";
import { skipReason } from "./select.ts";
import type { NewPost, Store } from "./store.ts";
import { formatDuration, Mutex } from "./util.ts";

type Options = {
  sources: Sources;
  store: Store;
  log: Logger;
  /** On start, look back this far instead of to the last saved post */
  catchup?: number;
  now?: () => number;
};

export type PollResult = { ok: true; queued: number } | { ok: false; error: unknown } | { ok: false; waiting: true };

type Health = { lastSuccess?: number; failures: number; retryAt: number; brokenWalks: number; floor: number };

const MAX_FAILURE_PAUSE = 3_600_000;
/** How often to start over when a later page fails, before settling for the pages that did load. */
const MAX_BROKEN_WALKS = 3;

/** Fetches new posts and saves them, along with the decision to send or skip each one. */
export class Poller {
  #sources: Sources;
  #store: Store;
  #log: Logger;
  #catchup?: number;
  #now: () => number;
  #startedAt: number;
  #health = new Map<string, Health>();
  /** One poll at a time for each source, so that a slow one doesn't hold up the others */
  #queues: Record<Source, Mutex> = { twitter: new Mutex(), facebook: new Mutex() };

  constructor(options: Options) {
    this.#sources = options.sources;
    this.#store = options.store;
    this.#log = options.log;
    this.#catchup = options.catchup;
    this.#now = options.now ?? Date.now;
    this.#startedAt = this.#now();
  }

  lastSuccess(target: Target): number | undefined {
    return this.#health.get(targetKey(target))?.lastSuccess;
  }

  /** Never throws. After repeated failures a target is polled less often, unless `force` is set. */
  poll(target: Target, force = false): Promise<PollResult> {
    return this.#queues[target.source].run(async () => {
      const health = this.#healthOf(targetKey(target));
      if (!force && this.#now() < health.retryAt) return { ok: false, waiting: true };
      try {
        const queued = await this.#poll(target, health);
        Object.assign(health, { lastSuccess: this.#now(), failures: 0, retryAt: 0, brokenWalks: 0 });
        return { ok: true, queued };
      } catch (error) {
        health.failures++;
        const pause = Math.min(target.poll_interval * 2 ** (health.failures - 1), MAX_FAILURE_PAUSE);
        // Half an interval early, so that the poll this lands on isn't missed by a few milliseconds
        health.retryAt = this.#now() + pause - target.poll_interval / 2;
        return { ok: false, error };
      }
    });
  }

  #healthOf(key: string): Health {
    let health = this.#health.get(key);
    if (!health) this.#health.set(key, (health = { failures: 0, retryAt: 0, brokenWalks: 0, floor: 0 }));
    return health;
  }

  async #poll(target: Target, health: Health): Promise<number> {
    const key = targetKey(target);
    const source = this.#sources[target.source];
    const log = this.#log.child(logName(target));

    let userId = this.#store.userId(key);
    if (!userId) {
      userId = await source.resolveUserId(target.handle);
      this.#store.saveUserId(key, userId);
    }

    const newest = this.#store.newest(key);
    const catchingUp = health.lastSuccess === undefined && this.#catchup !== undefined;
    const lookBack = (ms: number) => Math.floor((this.#startedAt - ms) / 1000);

    /** Posts made before `cutoff` are saved but not sent. Paging stops once it gets back to `readTo`. */
    let cutoff: number;
    let readTo: number;
    if (catchingUp) cutoff = readTo = lookBack(this.#catchup!);
    else if (newest === undefined) cutoff = readTo = lookBack(target.poll_interval);
    else [cutoff, readTo] = [Math.max(newest - source.lateBy, health.floor), newest];
    // Where this run started stays the limit for late posts too
    if (catchingUp || newest === undefined) health.floor = cutoff;

    const found = await this.#read(source, userId, readTo, health, log);
    const saved = this.#store.save(
      key,
      found.map(({ raw, post }): NewPost => ({
        raw,
        post,
        skip: post.createdAt < cutoff ? "before_window" : skipReason(post, target),
      })),
    );

    let queued = saved.filter(({ skip }) => !skip).length;
    if (catchingUp) queued += this.#store.reviewOld(key, cutoff, (raw) => skipReason(source.parse(raw), target));

    const skipped: Record<string, number> = {};
    for (const { skip } of saved) if (skip) skipped[skip] = (skipped[skip] ?? 0) + 1;
    log[saved.length || queued ? "info" : "debug"]({ saved: saved.length, queued, skipped }, "Polled");
    return queued;
  }

  /** Reads pages, newest first, until one reaches back to `readTo`. Returns the account's own posts. */
  async #read(source: PostSource, userId: string, readTo: number, health: Health, log: Logger) {
    const found = new Map<string, { raw: RawPost; post: Post }>();
    let cursor: string | undefined;

    for (let pages = 1; ; pages++) {
      let page;
      try {
        page = await source.fetchPage(userId, cursor);
      } catch (error) {
        // Saving only the newest pages would hide the gap from the next poll, so read it all again then
        if (pages === 1 || ++health.brokenWalks < MAX_BROKEN_WALKS) throw error;
        log.warn({ err: error, pages: pages - 1 }, "Older pages keep failing, some posts may be missing");
        break;
      }

      const posts: Post[] = [];
      for (const raw of page.posts) {
        try {
          const post = source.parse(raw);
          posts.push(post);
          // A reply to someone else can come with the post it answers
          if (post.authorId === userId) found.set(post.id, { raw, post });
        } catch (err) {
          const { rest_id, post_id } = (raw ?? {}) as { rest_id?: string; post_id?: string };
          log.warn({ err, id: rest_id ?? post_id }, "Could not read a post");
        }
      }
      if (page.posts.length > 0 && posts.length === 0) throw new Error("No post on the page could be read");

      cursor = page.next;
      if (!cursor || posts.length === 0 || reaches(posts, readTo)) break;
      if (pages >= source.maxPages) {
        const oldest = Math.min(
          ...[...found.values()].filter(({ post }) => !post.isPinned).map(({ post }) => post.createdAt),
        );
        log.warn(
          { pages, readBack: formatDuration(this.#now() - oldest * 1000) },
          "Stopped at the page limit, older posts may be missing",
        );
        break;
      }
    }
    return [...found.values()];
  }
}

/**
 * Whether the page goes back to `time`. X sorts conversations by their newest post, so an old post
 * can sit near the top because of a new reply below it. Only a whole conversation can tell the age.
 * The pinned post comes first whatever its age, so it says nothing.
 */
function reaches(posts: Post[], time: number): boolean {
  const conversations = new Map<string, number>();
  for (const post of posts) {
    if (post.isPinned) continue;
    conversations.set(post.conversationId, Math.max(post.createdAt, conversations.get(post.conversationId) ?? 0));
  }
  return [...conversations.values()].some((newest) => newest <= time);
}
