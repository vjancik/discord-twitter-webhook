import type { Target } from "./config.ts";
import { buildCard } from "./discord/card.ts";
import type { MediaCheck } from "./discord/media-check.ts";
import { WebhookUnavailableError, type DiscordWebhook } from "./discord/webhook.ts";
import type { Logger } from "./logger.ts";
import { MAX_ATTEMPTS, type Store } from "./store.ts";
import { Mutex } from "./util.ts";
import { parsePost } from "./x/post.ts";

type Options = {
  store: Store;
  webhook: Pick<DiscordWebhook, "send">;
  mediaCheck?: Pick<MediaCheck, "run">;
  log: Logger;
  signal?: AbortSignal;
};

/** Sends saved posts to Discord. */
export class Publisher {
  #store: Store;
  #webhook: Pick<DiscordWebhook, "send">;
  #mediaCheck?: Pick<MediaCheck, "run">;
  #log: Logger;
  #signal?: AbortSignal;
  #oneBatchAtATime = new Mutex();
  #checks = new Set<Promise<void>>();
  /** Sent, but not yet recorded because the database failed (post ID → message ID). Never send these again. */
  #unrecorded = new Map<string, string>();

  constructor(options: Options) {
    this.#store = options.store;
    this.#webhook = options.webhook;
    this.#mediaCheck = options.mediaCheck;
    this.#log = options.log;
    this.#signal = options.signal;
  }

  /** Sends everything unsent for these targets, oldest first across all of them. Returns how many were sent. */
  publish(targets: Target[]): Promise<number> {
    return this.#oneBatchAtATime.run(() => this.#publish(targets));
  }

  /** Resolves once all media checks are done. They run in the background, so that they don't hold up later posts. */
  async idle(): Promise<void> {
    await Promise.all(this.#checks);
  }

  async #publish(targets: Target[]): Promise<number> {
    const checks: (() => Promise<void>)[] = [];
    try {
      return await this.#send(targets, checks);
    } finally {
      // Only now, so that checks don't use up Discord's rate limit while posts are still waiting
      for (const check of checks) {
        const running: Promise<void> = check().finally(() => this.#checks.delete(running));
        this.#checks.add(running);
      }
    }
  }

  async #send(targets: Target[], checks: (() => Promise<void>)[]): Promise<number> {
    const byHandle = new Map(targets.map((t) => [t.handle.toLowerCase(), t]));
    let sent = 0;

    for (const { id, target, raw } of this.#store.pending([...byHandle.keys()])) {
      if (this.#signal?.aborted) break;
      const log = this.#log.child({ handle: byHandle.get(target)?.handle, id });
      if (!this.#unrecorded.has(id)) {
        try {
          const post = parsePost(raw);
          const color = byHandle.get(target)?.accent_color;
          const messageId = await this.#webhook.send(buildCard(post, color));
          this.#unrecorded.set(id, messageId);
          const { media } = post.repostOf ?? post;
          if (messageId && media.length) {
            checks.push(async () =>
              this.#mediaCheck?.run(messageId, media, (attempts) => buildCard(post, color, attempts), log),
            );
          }
          sent++;
          log.info({ url: post.url }, "Posted");
        } catch (err) {
          if (this.#signal?.aborted) break;
          if (err instanceof WebhookUnavailableError) {
            // Stop here, so that the rest still goes out in order next time
            this.#log.error({ err }, "Discord is unavailable, posts will be sent later");
            break;
          }
          const attempts = this.#store.markRejected(id, String(err));
          if (attempts >= MAX_ATTEMPTS) log.error({ err, attempts }, "Post set aside after repeated rejections");
          else log.warn({ err, attempts }, "Post rejected, will try again");
          continue;
        }
      }
      this.#store.markPosted(id, this.#unrecorded.get(id)!);
      this.#unrecorded.delete(id);
    }
    return sent;
  }
}
