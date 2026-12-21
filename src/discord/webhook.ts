import type { Logger } from "../logger.ts";
import { backoff, Mutex, sleep as realSleep, type Sleep } from "../util.ts";

/** Discord won't accept this message. Sending other messages still works. */
export class MessageRejectedError extends Error {
  override name = "MessageRejectedError";
}

/** The message to edit was deleted. */
export class MessageGoneError extends MessageRejectedError {
  override name = "MessageGoneError";
}

/** Nothing can be sent for now: Discord is unreachable, or the webhook was deleted. */
export class WebhookUnavailableError extends Error {
  override name = "WebhookUnavailableError";
}

export type MediaState = "loading" | "loaded" | "failed";

type Options = {
  log: Logger;
  /** Interrupts waiting, but never a message that is already on its way */
  signal?: AbortSignal;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  sleep?: Sleep;
  now?: () => number;
};

const ATTEMPTS = 5;
const TIMEOUT = 30_000;
/** Discord's own code, which tells a deleted message from a deleted webhook. Both are a 404 */
const UNKNOWN_MESSAGE = 10008;

export class DiscordWebhook {
  #url: string;
  #log: Logger;
  #signal?: AbortSignal;
  #fetch: NonNullable<Options["fetch"]>;
  #sleep: Sleep;
  #now: () => number;
  #queue = new Mutex();
  #readyAt = 0;

  constructor(url: string, options: Options) {
    const full = new URL(url);
    this.#url = full.origin + full.pathname.replace(/\/$/, "");
    this.#log = options.log;
    this.#signal = options.signal;
    this.#fetch = options.fetch ?? fetch;
    this.#sleep = options.sleep ?? realSleep;
    this.#now = options.now ?? Date.now;
  }

  /** Sends a message and returns its ID. Everything goes out one at a time, within Discord's rate limits. */
  async send(payload: object): Promise<string> {
    const body = await this.#request("POST", "?wait=true&with_components=true", payload);
    return String((parseJson(body) as { id?: string } | undefined)?.id ?? "");
  }

  async edit(messageId: string, payload: object): Promise<void> {
    await this.#request("PATCH", `/messages/${messageId}?with_components=true`, payload);
  }

  /** How Discord got on with each gallery item of a message, in order. */
  async mediaStates(messageId: string): Promise<MediaState[]> {
    const message = parseJson(await this.#request("GET", `/messages/${messageId}`)) as Component | undefined;
    return galleryItems(message?.components ?? []).map(mediaState);
  }

  #request(method: string, path: string, payload?: object): Promise<string> {
    const init = { method, headers: { "Content-Type": "application/json" }, body: payload && JSON.stringify(payload) };
    return this.#queue.run(() => this.#attempt(this.#url + path, init));
  }

  async #attempt(url: string, init: RequestInit): Promise<string> {
    let failures = 0;
    for (;;) {
      const wait = this.#readyAt - this.#now();
      if (wait > 0) await this.#sleep(wait, this.#signal);
      this.#signal?.throwIfAborted();

      let problem: string;
      try {
        const response = await this.#fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT) });
        const text = await response.text();

        if (response.status === 429) {
          // Being told to wait is normal, so it doesn't count as a failure
          const seconds = retryAfter(response, text);
          this.#readyAt = this.#now() + seconds * 1000;
          this.#log.debug({ seconds }, "Discord rate limit reached, waiting");
          continue;
        }
        if (response.headers.get("x-ratelimit-remaining") === "0") {
          this.#readyAt = this.#now() + Number(response.headers.get("x-ratelimit-reset-after") ?? 0) * 1000;
        }
        // The message exists once Discord says so. An unreadable body must not cause a second one
        if (response.ok) return text;

        problem = `Discord answered ${response.status}: ${text.slice(0, 500)}`;
        if ((parseJson(text) as { code?: number } | undefined)?.code === UNKNOWN_MESSAGE) {
          throw new MessageGoneError(problem);
        }
        if ([401, 403, 404].includes(response.status)) throw new WebhookUnavailableError(problem);
        if (response.status < 500) throw new MessageRejectedError(problem);
      } catch (error) {
        if (error instanceof MessageRejectedError || error instanceof WebhookUnavailableError) throw error;
        // Not passed on as the cause, since fetch errors include the webhook URL
        problem = `Could not reach Discord: ${(error as Error).name}`;
      }

      if (++failures >= ATTEMPTS) throw new WebhookUnavailableError(problem);
      const retryIn = backoff(failures - 1);
      this.#log.debug({ problem, retryIn }, "Discord request failed, retrying");
      await this.#sleep(retryIn, this.#signal);
    }
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function retryAfter(response: Response, body: string): number {
  // Cloudflare's own 429 page is not JSON
  const seconds = (parseJson(body) as { retry_after?: number } | undefined)?.retry_after;
  const value = Number(seconds ?? response.headers.get("retry-after"));
  return value > 0 ? value : 5;
}

type MediaItem = { media: { width?: number | null; loading_state?: number } };
type Component = { type?: number; components?: Component[]; items?: MediaItem[] };

const galleryItems = (components: Component[]): MediaItem[] =>
  components.flatMap((c) => [...(c.items ?? []), ...galleryItems(c.components ?? [])]);

/** Seen in practice: 1 while loading, 2 when done and 3 when not found. A failed read can also end as 2 without a size. */
function mediaState({ media }: MediaItem): MediaState {
  if (media.width) return "loaded";
  return media.loading_state === 2 || media.loading_state === 3 ? "failed" : "loading";
}
