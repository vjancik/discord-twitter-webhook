import { logName, targetKey, type Target } from "./config.ts";
import { buildCards } from "./discord/card.ts";
import type { MediaCheck } from "./discord/media-check.ts";
import { FileTooLargeError, WebhookUnavailableError, type DiscordWebhook } from "./discord/webhook.ts";
import type { Downloads } from "./downloads.ts";
import type { Logger } from "./logger.ts";
import type { Post, PostSource, Sources } from "./post.ts";
import { MAX_ATTEMPTS, type PendingPost, type Store } from "./store.ts";
import { Mutex } from "./util.ts";

/** A Discord channel, reached through its webhook. */
export type Channel = {
  webhook: Pick<DiscordWebhook, "send" | "messageUrl">;
  mediaCheck?: Pick<MediaCheck, "run">;
};

type Options = {
  store: Store;
  sources: Record<keyof Sources, Pick<PostSource, "parse" | "prepare">>;
  /** The channel behind a webhook URL */
  channel: (webhookUrl: string) => Channel;
  downloads: Pick<Downloads, "withFolder" | "fetch">;
  log: Logger;
  signal?: AbortSignal;
};

type Check = () => Promise<void> | undefined;

/** Discord takes at most 10 files with a message. */
const MAX_FILES = 10;
/** What every Discord server accepts. Some accept more. */
const ALWAYS_ACCEPTED = 20 * 1024 * 1024;

/** Sends saved posts to Discord. */
export class Publisher {
  #options: Options;
  #log: Logger;
  #signal?: AbortSignal;
  /** One batch at a time for each channel, so that a slow or broken one doesn't hold up the others */
  #queues = new Map<string, Mutex>();
  #checks = new Set<Promise<void>>();
  /**
   * Message IDs of posts that aren't recorded as sent yet, either because Discord or the database failed halfway.
   * These cards are never sent again. Only kept in memory: after a crash, a split post starts over.
   */
  #sent = new Map<string, string[]>();

  constructor(options: Options) {
    this.#options = options;
    this.#log = options.log;
    this.#signal = options.signal;
  }

  /**
   * Sends everything unsent for these targets. Those that share a channel are sent as one batch, oldest first.
   * Returns how many posts were sent.
   */
  async publish(targets: Target[]): Promise<number> {
    const channels = Map.groupBy(targets, (target) => target.webhook_url);
    const results = await Promise.allSettled(
      [...channels].map(([url, group]) => {
        let queue = this.#queues.get(url);
        if (!queue) this.#queues.set(url, (queue = new Mutex()));
        return queue.run(() => this.#publish(this.#options.channel(url), group));
      }),
    );
    let sent = 0;
    for (const result of results) {
      if (result.status === "rejected") throw result.reason;
      sent += result.value;
    }
    return sent;
  }

  /** Resolves once all media checks are done. They run in the background, so that they don't hold up later posts. */
  async idle(): Promise<void> {
    await Promise.all(this.#checks);
  }

  async #publish(channel: Channel, targets: Target[]): Promise<number> {
    const checks: Check[] = [];
    try {
      return await this.#sendAll(channel, targets, checks);
    } finally {
      // Only now, so that checks don't use up Discord's rate limit while posts are still waiting
      for (const check of checks) {
        const running: Promise<void> = Promise.resolve(check()).finally(() => this.#checks.delete(running));
        this.#checks.add(running);
      }
    }
  }

  async #sendAll(channel: Channel, targets: Target[], checks: Check[]): Promise<number> {
    const { store } = this.#options;
    const byKey = new Map(targets.map((target) => [targetKey(target), target]));
    let sent = 0;

    for (const pending of store.pending([...byKey.keys()])) {
      if (this.#signal?.aborted) break;
      const target = byKey.get(pending.target)!;
      const log = this.#log.child({ ...logName(target), id: pending.id });
      try {
        if (await this.#sendPost(channel, target, pending, checks, log)) sent++;
      } catch (err) {
        if (this.#signal?.aborted) break;
        if (err instanceof WebhookUnavailableError) {
          // Stop here, so that the rest still goes out in order next time
          log.error({ err }, "Discord is unavailable, posts will be sent later");
          break;
        }
        const attempts = store.markRejected(pending.id, String(err));
        if (attempts >= MAX_ATTEMPTS) {
          this.#sent.delete(pending.id);
          log.error({ err, attempts }, "Post set aside after repeated rejections");
        } else log.warn({ err, attempts }, "Post rejected, will try again");
        continue;
      }
      store.markPosted(pending.id, this.#sent.get(pending.id)!.join(","));
      this.#sent.delete(pending.id);
    }
    return sent;
  }

  /** Sends the cards of a post that haven't been sent yet. Returns whether there were any. */
  async #sendPost(
    channel: Channel,
    target: Target,
    pending: PendingPost,
    checks: Check[],
    log: Logger,
  ): Promise<boolean> {
    const { id, raw } = pending;
    const post = this.#options.sources[target.source].parse(raw);
    const cards = buildCards(post, { accentColor: target.accent_color });
    const messageIds = this.#sent.get(id) ?? [];
    if (messageIds.length >= cards.length) return false;

    if (messageIds.length === 0) {
      messageIds.push(await this.#sendFirst(channel, target, post, checks, log));
      this.#sent.set(id, messageIds);
    }
    for (const card of cards.slice(messageIds.length)) {
      messageIds.push(await channel.webhook.send(card, { finish: true }));
    }
    log.info({ url: post.url, ...(cards.length > 1 && { cards: cards.length }) }, "Posted");
    if (post.source === "facebook" && post.isQuote) await this.#askForReview(channel, messageIds[0]!, log);
    return true;
  }

  /** Sends the card with the media, uploaded or as links. */
  async #sendFirst(channel: Channel, target: Target, parsed: Post, checks: Check[], log: Logger): Promise<string> {
    const post = (await this.#options.sources[target.source].prepare?.(parsed, log)) ?? parsed;
    this.#signal?.throwIfAborted();
    const { media } = post.repostOf ?? post;
    const render = (attempts: number[] = []) => buildCards(post, { accentColor: target.accent_color, attempts })[0];

    let uploadError: unknown;
    if (target.attachment_mode === "upload" && media.length) {
      try {
        return await this.#upload(channel, target, post, media, log);
      } catch (error) {
        this.#signal?.throwIfAborted();
        uploadError = error;
      }
    }
    // If Discord as a whole is unavailable, this fails too
    const messageId = await channel.webhook.send(render());
    if (uploadError) log.warn({ err: uploadError, url: post.url }, "Could not upload the media, linked it instead");
    if (messageId && media.length) checks.push(() => channel.mediaCheck?.run(messageId, media, render, log));
    return messageId;
  }

  async #upload(channel: Channel, target: Target, post: Post, media: Post["media"], log: Logger): Promise<string> {
    if (media.length > MAX_FILES) throw new Error(`Discord takes ${MAX_FILES} files at most, not ${media.length}`);
    const { downloads } = this.#options;
    const attempts = media.map(() => 0);

    const send = () =>
      downloads.withFolder(async (folder) => {
        const files = await downloads.fetch(media, attempts, folder);
        const names = files.map(({ name }) => name);
        const [card] = buildCards(post, { accentColor: target.accent_color, attempts, files: names });
        try {
          return await channel.webhook.send(card, { files });
        } catch (error) {
          // Discord doesn't say which file is too large. Any that every server accepts can't be it
          const large = files.flatMap(({ size }, i) => (size > ALWAYS_ACCEPTED ? [i] : []));
          const smaller = (large.length ? large : [...files.keys()]).filter(
            (i) => media[i]!.smaller.length && attempts[i]! <= media[i]!.retries.length,
          );
          if (!(error instanceof FileTooLargeError) || !smaller.length) throw error;
          log.debug({ err: error }, "Files are too large, trying smaller ones");
          for (const i of smaller) attempts[i] = 1 + media[i]!.retries.length;
        }
      });
    return (await send()) ?? (await send()) ?? Promise.reject(new FileTooLargeError("Smaller files are too large too"));
  }

  /** No example of this kind of post was available when the layout was made. */
  async #askForReview(channel: Channel, messageId: string, log: Logger): Promise<void> {
    const message = await channel.webhook.messageUrl(messageId).catch(() => undefined);
    // In the text rather than a field, because the log channel only makes links there clickable
    log.warn(`Shared on Facebook with a comment, please check how the card looks: ${message ?? "(no link)"}`);
  }
}
