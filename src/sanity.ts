import { logName, targetKey, type Target } from "./config.ts";
import type { Logger } from "./logger.ts";
import type { Poller } from "./poller.ts";

type Options = {
  targets: Target[];
  poller: Pick<Poller, "poll" | "lastSuccess">;
  log: Logger;
  interval: number;
  signal?: AbortSignal;
  now?: () => number;
};

/**
 * Confirms that posts can still be fetched. Normal polling already shows this for most targets,
 * so only those without a recent success cost an extra request.
 */
export class SanityCheck {
  #options: Options;
  #failing = new Set<string>();

  constructor(options: Options) {
    this.#options = options;
  }

  /** Returns the targets that can't be fetched. */
  async run(): Promise<string[]> {
    const { targets, poller, log, interval, signal, now = Date.now } = this.#options;
    for (const target of targets) {
      const key = targetKey(target);
      const lastSuccess = poller.lastSuccess(target);
      // A target polled less often than this check runs is only late after its own interval
      const allowed = Math.max(interval, target.poll_interval * 1.5);
      if (lastSuccess === undefined || now() - lastSuccess > allowed) {
        const result = await poller.poll(target, true);
        if (signal?.aborted) break;
        if ("error" in result) {
          this.#failing.add(key);
          const since = lastSuccess === undefined ? "never" : new Date(lastSuccess).toISOString();
          log.warn(
            { ...logName(target), err: result.error, lastSuccess: since },
            "Sanity check failed, posts can't be fetched",
          );
          continue;
        }
      }
      if (this.#failing.delete(key)) log.info({ ...logName(target), notify: true }, "Working again");
    }
    if (this.#failing.size === 0 && !signal?.aborted) log.info({ targets: targets.length }, "Sanity check passed");
    return [...this.#failing];
  }
}
