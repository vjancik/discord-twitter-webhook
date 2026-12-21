import { setTimeout as delay } from "node:timers/promises";

const UNIT_MS = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 } as const;

/** Parses durations such as "90s", "5m", "1h30m" or "2d" into milliseconds. */
export function parseDuration(input: string): number {
  const text = input.trim().toLowerCase();
  if (!/^(\d+[smhd])+$/.test(text)) {
    throw new Error(`Invalid duration "${input}". Use a number and a unit, e.g. 90s, 5m, 1h30m or 2d`);
  }
  let ms = 0;
  for (const [, amount, unit] of text.matchAll(/(\d+)([smhd])/g)) {
    ms += Number(amount) * UNIT_MS[unit as keyof typeof UNIT_MS];
  }
  return ms;
}

/** The inverse of parseDuration, for logs: 5400000 → "1h30m". */
export function formatDuration(ms: number): string {
  let rest = Math.round(ms / 1000);
  let out = "";
  for (const [unit, size] of [
    ["d", 86_400],
    ["h", 3_600],
    ["m", 60],
    ["s", 1],
  ] as const) {
    const amount = Math.floor(rest / size);
    if (amount) out += `${amount}${unit}`;
    rest %= size;
  }
  return out || "0s";
}

export type Sleep = (ms: number, signal?: AbortSignal) => Promise<void>;

/** Waits, and rejects early if the signal aborts. */
export const sleep: Sleep = async (ms, signal) => {
  await delay(Math.max(0, ms), undefined, { signal });
};

/** Exponential back-off with jitter: about base, 2×base, 4×base… up to max. */
export function backoff(attempt: number, base = 1_000, max = 60_000, random = Math.random): number {
  const full = Math.min(max, base * 2 ** attempt);
  return Math.round(full / 2 + (random() * full) / 2);
}

/** Runs tasks one at a time, in the order they were added. */
export class Mutex {
  #tail: Promise<unknown> = Promise.resolve();

  run<T>(task: () => Promise<T>): Promise<T> {
    const result = this.#tail.then(task);
    this.#tail = result.catch(() => {});
    return result;
  }
}
