import type { DestinationStream } from "pino";
import type { Logger } from "../logger.ts";
import type { DiscordWebhook } from "./webhook.ts";

type LogLine = {
  level: string;
  time: string;
  msg?: string;
  notify?: boolean;
  handle?: string;
  err?: { message?: string };
};

const ICONS: Record<string, string> = { info: "✅", warn: "⚠️", error: "❌", fatal: "🛑" };
const REPEAT_WINDOW = 30 * 60_000;
const MAX_WAITING = 50;

/**
 * A pino stream that forwards warnings, errors and lines marked `notify: true` to a Discord channel.
 * The same message about the same target is sent at most once per half hour, with a count of those held back.
 */
export class LogChannel implements DestinationStream {
  #webhook: Pick<DiscordWebhook, "send">;
  #log: Logger;
  #now: () => number;
  #recent = new Map<string, { sentAt: number; heldBack: number }>();
  #waiting = 0;
  #last: Promise<unknown> = Promise.resolve();

  /** `log` must not write to this channel, or a failure here would report itself forever. */
  constructor(webhook: Pick<DiscordWebhook, "send">, log: Logger, now = Date.now) {
    this.#webhook = webhook;
    this.#log = log;
    this.#now = now;
  }

  write(line: string): void {
    const entry = JSON.parse(line) as LogLine;
    if (!entry.notify && !["warn", "error", "fatal"].includes(entry.level)) return;

    const key = `${entry.level}|${entry.handle}|${entry.msg}`;
    const seen = this.#recent.get(key);
    if (seen && this.#now() - seen.sentAt < REPEAT_WINDOW) {
      seen.heldBack++;
      return;
    }
    // During a long Discord outage, keep the oldest messages: they show how it started
    if (this.#waiting >= MAX_WAITING) return;
    this.#recent.set(key, { sentAt: this.#now(), heldBack: 0 });

    this.#waiting++;
    this.#last = this.#webhook
      .send({ content: format(entry, seen?.heldBack ?? 0), allowed_mentions: { parse: [] } })
      .catch((err: unknown) => this.#log.warn({ err }, "Could not write to the log channel"))
      .finally(() => this.#waiting--);
  }

  /** Resolves once everything written so far was sent or given up on. */
  async flush(): Promise<void> {
    await this.#last;
  }
}

function format({ level, time, msg, notify, handle, err, ...rest }: LogLine, heldBack: number): string {
  const title = `${ICONS[level] ?? "ℹ️"} ${handle ? `**@${handle}** · ` : ""}${msg ?? ""}`;
  const details = [
    ...(err?.message ? [err.message] : []),
    ...Object.entries(rest).map(
      ([key, value]) => `${key}: ${typeof value === "string" ? value : JSON.stringify(value)}`,
    ),
    ...(heldBack ? [`(${heldBack} earlier repeats not shown)`] : []),
  ].join("\n");
  if (!details) return title.slice(0, 2_000);
  return `${title.slice(0, 300)}\n\`\`\`\n${details.replaceAll("```", "'''").slice(0, 1_600)}\n\`\`\``;
}
