import { expect, test } from "bun:test";
import { LogChannel } from "../src/discord/log-channel.ts";
import { createLogger } from "../src/logger.ts";
import { testClock, testLogger } from "./helpers.ts";

function setup(fail = false) {
  const clock = testClock();
  const messages: string[] = [];
  const own = testLogger();
  const webhook = {
    async send(payload: object) {
      if (fail) throw new Error("no channel");
      messages.push((payload as { content: string }).content);
      return "1";
    },
  };
  const channel = new LogChannel(webhook, own.log, clock.now);
  const output: string[] = [];
  const log = createLogger({
    level: "info",
    interactive: false,
    logChannel: channel,
    output: { write: (l) => void output.push(l) },
  });
  return { log, channel, messages, output, clock, own };
}

test("JSON for machines, readable text for people", () => {
  for (const interactive of [false, true]) {
    let out = "";
    createLogger({ level: "info", interactive, output: { write: (l) => void (out += l) } }).info(
      { handle: "Sample" },
      "Hello",
    );
    if (interactive) {
      expect(() => JSON.parse(out)).toThrow();
      expect(out).toContain("INFO");
    } else expect(JSON.parse(out)).toMatchObject({ level: "info", handle: "Sample", msg: "Hello" });
    expect(out).toContain("Hello");
  }
});

test("errors are logged without webhook secrets or request data", () => {
  const { log, output } = setup();
  const url = "https://discord.com/api/webhooks/123/secret-token";
  log.warn(
    { err: Object.assign(new Error(`failed ${url}`), { path: url, config: { huge: true }, code: "ECONNRESET" }) },
    "Oops",
  );
  expect(output[0]).not.toContain("secret-token");
  expect(output[0]).not.toContain("huge");
  expect(JSON.parse(output[0]!).err).toMatchObject({
    message: "failed https://discord.com/api/webhooks/123/<redacted>",
    code: "ECONNRESET",
  });
});

test("the channel gets warnings, errors and marked lines, not everyday ones", async () => {
  const { log, channel, messages } = setup();
  log.info("Polled");
  log.warn({ handle: "Sample", err: new Error("X is down"), attempts: 2 }, "Polling failed");
  log.info({ handle: "Sample", notify: true }, "Working again");
  await channel.flush();
  expect(messages).toEqual([
    "⚠️ **@Sample** · Polling failed\n```\nX is down\nattempts: 2\n```",
    "✅ **@Sample** · Working again",
  ]);
});

test("repeats are held back and counted", async () => {
  const { log, channel, messages, clock } = setup();
  for (let i = 0; i < 4; i++) log.warn({ handle: "Sample" }, "Polling failed");
  log.warn({ handle: "SampleNews" }, "Polling failed");
  clock.time += 31 * 60_000;
  log.warn({ handle: "Sample" }, "Polling failed");
  await channel.flush();
  expect(messages).toHaveLength(3);
  expect(messages[2]).toContain("3 earlier repeats");
});

test("long messages fit, and a failing channel doesn't report to itself", async () => {
  const long = setup();
  long.log.error({ err: new Error("x".repeat(5_000)) }, "y".repeat(3_000));
  await long.channel.flush();
  expect(long.messages[0]!.length).toBeLessThanOrEqual(2_000);

  const broken = setup(true);
  broken.log.warn("Oops");
  await broken.channel.flush();
  expect(broken.own.lines.map((l) => l.msg)).toEqual(["Could not write to the log channel"]);
});
