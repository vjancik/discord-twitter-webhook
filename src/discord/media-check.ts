import type { Logger } from "../logger.ts";
import { sleep as realSleep, type Sleep } from "../util.ts";
import { mediaAddresses, type Media } from "../x/post.ts";
import type { DiscordWebhook, MediaState } from "./webhook.ts";

type Options = {
  webhook: Pick<DiscordWebhook, "edit" | "mediaStates">;
  signal?: AbortSignal;
  sleep?: Sleep;
};

/** Discord usually needs about two seconds. Media still loading after all of these counts as failed. */
const READ_WAITS = [2_000, 3_000, 5_000];
/** Pauses before the first, second and third retry of the same file. Smaller sizes follow without a pause. */
const RETRY_WAITS = [1_000, 3_000, 5_000];

/**
 * Makes sure Discord could load a message's photos and videos. If not, it retries under other addresses,
 * then with smaller sizes, and finally replaces the item with a link.
 *
 * Each message has one loop that owns it. It only edits once every item has settled, and always writes the
 * state of all items at once, so items that fail together can't undo each other's changes.
 */
export class MediaCheck {
  #webhook: Options["webhook"];
  #signal?: AbortSignal;
  #sleep: Sleep;

  constructor(options: Options) {
    this.#webhook = options.webhook;
    this.#signal = options.signal;
    this.#sleep = options.sleep ?? realSleep;
  }

  /** `render` builds the whole message from the number of failed addresses per media item. Never throws. */
  async run(messageId: string, media: Media[], render: (attempts: number[]) => object, log: Logger): Promise<void> {
    const attempts = media.map(() => 0);
    const givenUp = (i: number) => attempts[i]! >= mediaAddresses(media[i]!).length;
    try {
      for (;;) {
        // Items replaced by a link are gone from the message, so its gallery only holds the others
        const shown = [...media.keys()].filter((i) => !givenUp(i));
        if (shown.length === 0) break;
        const states = await this.#settled(messageId);
        if (states.length !== shown.length) {
          log.warn({ expected: shown.length, found: states.length }, "Message changed, its media is no longer checked");
          return;
        }
        const failed = shown.filter((_, position) => states[position] !== "loaded");
        if (failed.length === 0) break;

        await this.#sleep(Math.max(...failed.map((i) => RETRY_WAITS[attempts[i]!] ?? 0)), this.#signal);
        for (const i of failed) attempts[i]!++;
        await this.#webhook.edit(messageId, render([...attempts]));
      }
      const lost = media.filter((_, i) => givenUp(i)).map(({ url }) => url);
      if (lost.length) log.warn({ media: lost }, "Discord can't load some media, linked it instead");
      else if (attempts.some(Boolean)) log.info({ attempts }, "Media loaded after retrying");
    } catch (err) {
      if (!this.#signal?.aborted) log.warn({ err }, "Could not check this post's media");
    }
  }

  async #settled(messageId: string): Promise<MediaState[]> {
    let states: MediaState[] = [];
    for (const wait of READ_WAITS) {
      await this.#sleep(wait, this.#signal);
      states = await this.#webhook.mediaStates(messageId);
      if (!states.includes("loading")) break;
    }
    return states;
  }
}
