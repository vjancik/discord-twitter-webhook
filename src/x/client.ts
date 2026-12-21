import { Rettiwt } from "rettiwt-api";
import type { Logger } from "../logger.ts";
import { backoff, formatDuration, sleep as realSleep, type Sleep } from "../util.ts";
import type { RawPost } from "./post.ts";

export type TimelinePage = { posts: RawPost[]; next?: string };

/** Where posts come from. The rest of the app depends on this, not on Rettiwt. */
export interface PostSource {
  resolveUserId(handle: string): Promise<string>;
  fetchPage(userId: string, cursor?: string): Promise<TimelinePage>;
}

/** The parts of Rettiwt in use, so tests can replace it. */
type RettiwtUser = {
  details(handle: string): Promise<{ id: string } | undefined>;
  timeline(id: string, count?: number, cursor?: string): Promise<{ list: { raw: RawPost }[]; next: string }>;
};

type Options = {
  log: Logger;
  signal?: AbortSignal;
  sleep?: Sleep;
  now?: () => number;
  user?: RettiwtUser;
};

const ATTEMPTS = 3;
const PAUSE_BETWEEN_REQUESTS = 2_000;
const DEFAULT_RATE_LIMIT_PAUSE = 15 * 60_000;
/** A normal page holds about 20 posts plus the pinned one. The highlights list holds about 100. */
const MAX_NORMAL_PAGE = 40;

export class XRateLimitError extends Error {
  override name = "XRateLimitError";
}

type HttpError = { status?: number; response?: { status?: number; headers?: Record<string, unknown> } };

export class RettiwtSource implements PostSource {
  #user: RettiwtUser;
  #log: Logger;
  #signal?: AbortSignal;
  #sleep: Sleep;
  #now: () => number;
  #blockedUntil = 0;
  #lastRequestAt = 0;

  constructor(options: Options) {
    // No API key means guest mode. Rettiwt's own handler hides the cause of most errors, so pass them through
    this.#user =
      options.user ??
      new Rettiwt({
        timeout: 30_000,
        errorHandler: {
          handle(error) {
            throw error;
          },
        },
      }).user;
    this.#log = options.log;
    this.#signal = options.signal;
    this.#sleep = options.sleep ?? realSleep;
    this.#now = options.now ?? Date.now;
  }

  async resolveUserId(handle: string): Promise<string> {
    const user = await this.#request(`look up @${handle}`, () => this.#user.details(handle));
    if (!user) throw new Error(`X has no public account named @${handle}`);
    return user.id;
  }

  async fetchPage(userId: string, cursor?: string): Promise<TimelinePage> {
    const page = await this.#request("fetch timeline", () => this.#user.timeline(userId, undefined, cursor));
    if (!cursor && page.list.length === 0) throw new Error("X returned an empty timeline");
    if (!page.next && page.list.length > MAX_NORMAL_PAGE) {
      throw new Error("X returned its list of old highlights instead of the latest posts");
    }
    return { posts: page.list.map((tweet) => tweet.raw), next: page.next || undefined };
  }

  /** Spaces requests out, retries temporary failures, and stops all requests while X is rate limiting. */
  async #request<T>(action: string, send: () => Promise<T>): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      const blockedFor = this.#blockedUntil - this.#now();
      if (blockedFor > 0) {
        throw new XRateLimitError(`Not sent: X is rate limiting for another ${formatDuration(blockedFor)}`);
      }
      const wait = this.#lastRequestAt + PAUSE_BETWEEN_REQUESTS - this.#now();
      if (wait > 0) await this.#sleep(wait, this.#signal);
      this.#signal?.throwIfAborted();
      this.#lastRequestAt = this.#now();

      try {
        return await send();
      } catch (error) {
        const { status, response } = (error ?? {}) as HttpError;
        const code = response?.status ?? status;
        if (code === 429) {
          this.#blockedUntil = Math.max(
            this.#now() + 60_000,
            Number(response?.headers?.["x-rate-limit-reset"]) * 1000 || this.#now() + DEFAULT_RATE_LIMIT_PAUSE,
          );
          throw new XRateLimitError(
            `X rate limit reached, pausing for ${formatDuration(this.#blockedUntil - this.#now())}`,
          );
        }
        // Refusals won't change on a quick retry. Repeating them would only look like abuse
        if (code === 401 || code === 403 || attempt + 1 >= ATTEMPTS) throw error;
        const retryIn = backoff(attempt, 2_000);
        this.#log.debug({ err: error, attempt: attempt + 1, retryIn }, `Failed to ${action}, retrying`);
        await this.#sleep(retryIn, this.#signal);
      }
    }
  }
}
