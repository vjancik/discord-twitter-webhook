import { logName, type Target } from "./config.ts";
import type { Logger } from "./logger.ts";
import type { Poller } from "./poller.ts";
import type { Publisher } from "./publisher.ts";
import { sleep as realSleep, type Sleep } from "./util.ts";

export function groupByInterval(targets: Target[]): Map<number, Target[]> {
  return Map.groupBy(targets, (target) => target.poll_interval);
}

/** Polls every target of a group, then sends what they produced as one batch in time order. */
export async function runCycle(
  targets: Target[],
  deps: { poller: Pick<Poller, "poll">; publisher: Pick<Publisher, "publish">; log: Logger; signal?: AbortSignal },
): Promise<void> {
  for (const target of targets) {
    if (deps.signal?.aborted) return;
    const result = await deps.poller.poll(target);
    if (deps.signal?.aborted) return;
    if ("error" in result) deps.log.warn({ ...logName(target), err: result.error }, "Polling failed");
  }
  await deps.publisher.publish(targets);
}

/** Runs a task now or after one interval, then once per interval, until the signal aborts. */
export async function every(
  interval: number,
  task: () => Promise<void>,
  options: { signal: AbortSignal; log: Logger; startNow?: boolean; sleep?: Sleep; now?: () => number },
): Promise<void> {
  const { signal, log, startNow = true, sleep = realSleep, now = Date.now } = options;
  let next = now() + (startNow ? 0 : interval);
  while (!signal.aborted) {
    try {
      await sleep(next - now(), signal);
    } catch {
      return; // Shutting down
    }
    // A slow run delays the next one. It doesn't cause a burst to catch up
    next = now() + interval;
    try {
      await task();
    } catch (err) {
      if (!signal.aborted) log.error({ err }, "Unexpected error");
    }
  }
}
