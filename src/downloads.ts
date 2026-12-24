import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Upload } from "./discord/webhook.ts";
import type { Logger } from "./logger.ts";
import { mediaAddresses, type Media } from "./post.ts";
import { sleep as realSleep, type Sleep } from "./util.ts";

type Options = {
  /** Holds files only while a post is being sent. Emptied on start */
  folder: string;
  log: Logger;
  signal?: AbortSignal;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  sleep?: Sleep;
};

export type Download = Upload & { size: number };

const TIMEOUT = 5 * 60_000;
const RETRY_WAIT = 1_000;
/** No Discord server accepts larger files from a webhook */
const MAX_SIZE = 100 * 1024 * 1024;

const TYPES: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/gif": "gif",
  "image/webp": "webp",
  "video/mp4": "mp4",
};

class TooLargeError extends Error {}

/** Copies media to disk, so that it never has to fit into memory. */
export class Downloads {
  #options: Options;

  constructor(options: Options) {
    this.#options = options;
  }

  /** Removes what an earlier run left behind. */
  async clear(): Promise<void> {
    await rm(this.#options.folder, { recursive: true, force: true });
  }

  /** Runs a task with an empty folder, which is removed afterwards whatever happens. */
  async withFolder<T>(task: (folder: string) => Promise<T>): Promise<T> {
    await mkdir(this.#options.folder, { recursive: true });
    const folder = await mkdtemp(join(this.#options.folder, "post-"));
    try {
      return await task(folder);
    } finally {
      await rm(folder, { recursive: true, force: true });
    }
  }

  /**
   * Downloads each item from the first address that works, starting at `attempts`, which then says which one it was.
   * Throws if an item can't be downloaded at all.
   */
  async fetch(media: Media[], attempts: number[], folder: string): Promise<Download[]> {
    const files: Download[] = [];
    for (const [i, item] of media.entries()) files.push(await this.#item(item, i, attempts, folder));
    return files;
  }

  async #item(item: Media, index: number, attempts: number[], folder: string): Promise<Download> {
    const { log, signal, sleep = realSleep } = this.#options;
    const addresses = mediaAddresses(item);
    for (;;) {
      const url = addresses[attempts[index]!];
      if (!url) throw new Error(`Could not download the ${item.kind}`);
      try {
        return await this.#file(url, join(folder, `${item.kind}-${index + 1}`));
      } catch (err) {
        signal?.throwIfAborted();
        log.debug({ err, url }, "Download failed");
        // The other addresses lead to the same file, so only a smaller version can help
        const firstSmaller = 1 + item.retries.length;
        attempts[index] =
          err instanceof TooLargeError ? Math.max(firstSmaller, attempts[index]! + 1) : attempts[index]! + 1;
        if (attempts[index]! < addresses.length) await sleep(RETRY_WAIT, signal);
      }
    }
  }

  async #file(url: string, base: string): Promise<Download> {
    const { signal, fetch: request = fetch } = this.#options;
    const timeout = AbortSignal.timeout(TIMEOUT);
    const response = await request(url, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    if (!response.ok || !response.body) throw new Error(`The media server answered ${response.status}`);
    const type = response.headers.get("content-type")?.split(";")[0]?.trim() ?? "";
    const extension = TYPES[type];
    if (!extension) throw new Error(`Not a photo or video: ${type}`);
    if (Number(response.headers.get("content-length")) > MAX_SIZE) throw new TooLargeError("Over 100 MiB");

    const path = `${base}.${extension}`;
    const writer = Bun.file(path).writer();
    let size = 0;
    try {
      for await (const chunk of response.body) {
        size += chunk.length;
        if (size > MAX_SIZE) throw new TooLargeError("Over 100 MiB");
        writer.write(chunk);
        await writer.flush();
      }
    } finally {
      await writer.end();
    }
    if (size === 0) throw new Error("The file is empty");
    return { name: path.slice(path.lastIndexOf("/") + 1), path, type, size };
  }
}
