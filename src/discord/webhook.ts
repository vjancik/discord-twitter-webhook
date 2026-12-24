import type { Logger } from "../logger.ts";
import { backoff, Mutex, sleep as realSleep, type Sleep } from "../util.ts";

/** Discord won't accept this message. Sending other messages still works. */
export class MessageRejectedError extends Error {
  override name = "MessageRejectedError";
}

/** Discord won't accept files of this size. */
export class FileTooLargeError extends MessageRejectedError {
  override name = "FileTooLargeError";
}

/** Nothing can be sent for now: Discord is unreachable, or the webhook was deleted. */
export class WebhookUnavailableError extends Error {
  override name = "WebhookUnavailableError";
}

/** A file on disk, to be sent along with a message. */
export type Upload = { name: string; path: string; type: string };

type SendOptions = {
  files?: Upload[];
  /** Send this even while shutting down */
  finish?: boolean;
};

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
/** Uploads can be large. If one keeps failing, there are other ways to show the media */
const UPLOAD_ATTEMPTS = 2;
const UPLOAD_TIMEOUT = 5 * 60_000;
/** Discord's error code for a file over the server's limit */
const TOO_LARGE = 40_005;

export class DiscordWebhook {
  #url: string;
  #log: Logger;
  #signal?: AbortSignal;
  #fetch: NonNullable<Options["fetch"]>;
  #sleep: Sleep;
  #now: () => number;
  #queue = new Mutex();
  #readyAt = 0;
  #channelUrl?: string;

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
  async send(payload: object, { files, finish }: SendOptions = {}): Promise<string> {
    const body = await this.#request("POST", "?wait=true&with_components=true", payload, { files, finish });
    return String((parseJson(body) as { id?: string } | undefined)?.id ?? "");
  }

  async edit(messageId: string, payload: object): Promise<void> {
    await this.#request("PATCH", `/messages/${messageId}?with_components=true`, payload);
  }

  /** A link that opens a message in Discord, or undefined if it can't be found out. */
  async messageUrl(messageId: string): Promise<string | undefined> {
    if (!this.#channelUrl) {
      const info = parseJson(await this.#request("GET", "")) as { guild_id?: string; channel_id?: string } | undefined;
      if (!info?.guild_id || !info.channel_id) return;
      this.#channelUrl = `https://discord.com/channels/${info.guild_id}/${info.channel_id}`;
    }
    return `${this.#channelUrl}/${messageId}`;
  }

  /** How Discord got on with each gallery item of a message, in order. */
  async mediaStates(messageId: string): Promise<MediaState[]> {
    const message = parseJson(await this.#request("GET", `/messages/${messageId}`)) as Component | undefined;
    return galleryItems(message?.components ?? []).map(mediaState);
  }

  #request(method: string, path: string, payload?: object, { files, finish }: SendOptions = {}): Promise<string> {
    const json = { headers: { "Content-Type": "application/json" }, body: payload && JSON.stringify(payload) };
    // Made anew for each attempt, because a stream can only be read once
    const init = (): RequestInit => ({ method, ...(payload && files?.length ? multipart(payload, files) : json) });
    const limits = files?.length
      ? { attempts: UPLOAD_ATTEMPTS, timeout: UPLOAD_TIMEOUT }
      : { attempts: ATTEMPTS, timeout: TIMEOUT };
    const signal = finish ? undefined : this.#signal;
    return this.#queue.run(() => this.#attempt(this.#url + path, init, limits, signal));
  }

  async #attempt(
    url: string,
    init: () => RequestInit,
    limits: { attempts: number; timeout: number },
    signal?: AbortSignal,
  ): Promise<string> {
    let failures = 0;
    for (;;) {
      const wait = this.#readyAt - this.#now();
      if (wait > 0) await this.#sleep(wait, signal);
      signal?.throwIfAborted();

      let problem: string;
      try {
        const response = await this.#fetch(url, { ...init(), signal: AbortSignal.timeout(limits.timeout) });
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
        if ([401, 403, 404].includes(response.status)) throw new WebhookUnavailableError(problem);
        const { code } = (parseJson(text) ?? {}) as { code?: number };
        if (response.status === 413 || code === TOO_LARGE) throw new FileTooLargeError(problem);
        if (response.status < 500) throw new MessageRejectedError(problem);
      } catch (error) {
        if (error instanceof MessageRejectedError || error instanceof WebhookUnavailableError) throw error;
        // Not passed on as the cause, since fetch errors include the webhook URL
        problem = `Could not reach Discord: ${(error as Error).name}`;
      }

      if (++failures >= limits.attempts) throw new WebhookUnavailableError(problem);
      const retryIn = backoff(failures - 1);
      this.#log.debug({ problem, retryIn }, "Discord request failed, retrying");
      await this.#sleep(retryIn, signal);
    }
  }
}

/**
 * A form with the message and its files, read from disk while sending.
 * Bun's own FormData would load every file into memory first, twice.
 */
function multipart(payload: object, files: Upload[]): RequestInit {
  const boundary = `----bot${crypto.randomUUID()}`;
  const encode = (text: string) => new TextEncoder().encode(text);
  const field = (header: string) => `--${boundary}\r\nContent-Disposition: form-data; ${header}\r\n\r\n`;
  const attachments = files.map(({ name }, id) => ({ id, filename: name }));
  const message = encode(`${field('name="payload_json"')}${JSON.stringify({ ...payload, attachments })}\r\n`);
  const parts = files.map(({ name, path, type }, i) => ({
    header: encode(field(`name="files[${i}]"; filename="${name}"\r\nContent-Type: ${type}`)),
    file: Bun.file(path),
  }));
  const newline = encode("\r\n");
  const end = encode(`--${boundary}--\r\n`);

  const size = parts.reduce(
    (sum, { header, file }) => sum + header.length + file.size + newline.length,
    message.length + end.length,
  );
  async function* body() {
    yield message;
    for (const { header, file } of parts) {
      yield header;
      yield* file.stream();
      yield newline;
    }
    yield end;
  }
  return {
    headers: { "Content-Type": `multipart/form-data; boundary=${boundary}`, "Content-Length": String(size) },
    body: body(),
  };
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
