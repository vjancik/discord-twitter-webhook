import type { Target } from "./config.ts";
import { buildCard, buildDraft, draftToCard, type Card } from "./discord/card.ts";
import type { MediaCheck } from "./discord/media-check.ts";
import {
  MessageGoneError,
  MessageRejectedError,
  WebhookUnavailableError,
  type DiscordWebhook,
} from "./discord/webhook.ts";
import type { Logger } from "./logger.ts";
import { MAX_ATTEMPTS, type Store } from "./store.ts";
import { Mutex } from "./util.ts";
import { parsePost, type Post } from "./x/post.ts";

type Options = {
  store: Store;
  webhook: Pick<DiscordWebhook, "send" | "edit">;
  mediaCheck?: Pick<MediaCheck, "run">;
  /**
   * Temporary workaround for a Discord bug: notifications about cards arrive without text. Sends plain text first,
   * then edits it into the card. Remove once https://github.com/discord/discord-api-docs/issues/7854 is fixed.
   */
  workaroundEmptyNotifications?: boolean;
  log: Logger;
  signal?: AbortSignal;
};

/** Sends saved posts to Discord. */
export class Publisher {
  #store: Store;
  #webhook: Options["webhook"];
  #mediaCheck?: Pick<MediaCheck, "run">;
  #workaroundEmptyNotifications: boolean;
  #log: Logger;
  #signal?: AbortSignal;
  #oneBatchAtATime = new Mutex();
  #checks = new Set<Promise<void>>();
  /** Sent, but not yet recorded because the database failed (post ID → message ID). Never send these again. */
  #unrecorded = new Map<string, string>();
  /** Sent as plain text but not a card yet (post ID → message ID). Also in the database, unless that failed. */
  #drafts = new Map<string, string>();

  constructor(options: Options) {
    this.#store = options.store;
    this.#webhook = options.webhook;
    this.#mediaCheck = options.mediaCheck;
    this.#workaroundEmptyNotifications = options.workaroundEmptyNotifications ?? false;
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

    for (const { id, target, raw, draftId } of this.#store.pending([...byHandle.keys()])) {
      if (this.#signal?.aborted) break;
      const log = this.#log.child({ handle: byHandle.get(target)?.handle, id });
      if (!this.#unrecorded.has(id)) {
        try {
          const post = parsePost(raw);
          const color = byHandle.get(target)?.accent_color;
          const messageId = await this.#deliver(post, buildCard(post, color), draftId ?? this.#drafts.get(id), log);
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
      this.#drafts.delete(id);
    }
    return sent;
  }

  /** Puts the card in Discord and returns its message ID. Continues with the draft if an earlier try left one. */
  async #deliver(post: Post, card: Card, draftId: string | undefined, log: Logger): Promise<string> {
    if (draftId === undefined) {
      if (!this.#workaroundEmptyNotifications) return this.#webhook.send(card);
      try {
        draftId = await this.#webhook.send(buildDraft(post));
      } catch (err) {
        if (!(err instanceof MessageRejectedError)) throw err;
        log.warn({ err }, "Discord rejected the notification text, sending only the card");
        return this.#webhook.send(card);
      }
      if (!draftId) {
        log.warn("Discord returned no message ID, so this post stays plain text");
        return "";
      }
      // Before the edit, so that a failure or restart continues with this message instead of sending another
      this.#drafts.set(post.id, draftId);
      this.#store.saveDraft(post.id, draftId);
    }
    try {
      await this.#webhook.edit(draftId, draftToCard(card));
      return draftId;
    } catch (err) {
      if (!(err instanceof MessageGoneError)) throw err;
      log.warn("The plain message was deleted before it became a card, sending the card as a new message");
      return this.#webhook.send(card);
    }
  }
}
