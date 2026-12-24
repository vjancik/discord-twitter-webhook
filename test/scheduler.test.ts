import { expect, test } from "bun:test";
import type { PollResult } from "../src/poller.ts";
import { SanityCheck } from "../src/sanity.ts";
import { every, groupByInterval, runCycle } from "../src/scheduler.ts";
import { target, testClock, testLogger } from "./helpers.ts";

test("targets are grouped by interval", () => {
  const [a, b, c] = [target({ handle: "a" }), target({ handle: "b", poll_interval: 600_000 }), target({ handle: "c" })];
  expect([...groupByInterval([a!, b!, c!])]).toEqual([
    [300_000, [a!, c!]],
    [600_000, [b!]],
  ]);
});

test("a cycle polls every target, then publishes once, even if one fails", async () => {
  const steps: string[] = [];
  const { log, lines } = testLogger();
  await runCycle([target({ handle: "a" }), target({ handle: "b" })], {
    poller: {
      poll: async ({ handle }) => {
        steps.push(handle);
        return handle === "a" ? { ok: false, error: new Error("X is down") } : { ok: true, queued: 1 };
      },
    },
    publisher: { publish: async (targets) => steps.push(`publish ${targets.length}`) },
    log,
  });
  expect(steps).toEqual(["a", "b", "publish 2"]);
  expect(lines).toMatchObject([{ level: "warn", handle: "a", err: { message: "X is down" } }]);
});

test("tasks repeat at the interval, survive errors and stop on abort", async () => {
  const clock = testClock(0);
  const stop = new AbortController();
  const { log, lines } = testLogger();
  const runs: number[] = [];
  const task = async () => {
    runs.push(clock.time);
    if (runs.length === 1) throw new Error("oops");
    if (runs.length === 2) clock.time += 250; // Slower than the interval
    if (runs.length === 4) stop.abort();
  };
  await every(100, task, { signal: stop.signal, log, ...clock, now: clock.now });
  expect(runs).toEqual([0, 100, 350, 450]);
  expect(lines.map((l) => l.msg)).toEqual(["Unexpected error"]);
});

test("without startNow the first run is one interval later", async () => {
  const clock = testClock(0);
  const stop = new AbortController();
  const task = async () => stop.abort();
  await every(100, task, { signal: stop.signal, log: testLogger().log, startNow: false, ...clock, now: clock.now });
  expect(clock.time).toBe(100);
});

test("sanity check: free when polling works, warns when it doesn't, reports recovery", async () => {
  const clock = testClock();
  const { log, lines } = testLogger();
  let last: number | undefined = clock.time;
  let result: PollResult = { ok: false, error: new Error("X is down") };
  let requests = 0;
  const poller = {
    lastSuccess: () => last,
    poll: async () => {
      requests++;
      return result;
    },
  };
  const check = new SanityCheck({ targets: [target()], poller, log, interval: 3_600_000, now: clock.now });

  expect(await check.run()).toEqual([]);
  expect(requests).toBe(0);

  clock.time += 4_000_000;
  expect(await check.run()).toEqual(["sample"]);
  expect(requests).toBe(1);

  result = { ok: true, queued: 0 };
  last = clock.time;
  expect(await check.run()).toEqual([]);
  expect(lines.map((l) => [l.level, l.msg, l.notify])).toEqual([
    ["info", "Sanity check passed", undefined],
    ["warn", "Sanity check failed, posts can't be fetched", undefined],
    ["info", "Working again", true],
    ["info", "Sanity check passed", undefined],
  ]);
});

test("sanity check: a target polled rarely isn't reported between its polls", async () => {
  const clock = testClock();
  let requests = 0;
  const poller = {
    lastSuccess: () => clock.time - 5 * 3_600_000,
    poll: async () => (requests++, { ok: true as const, queued: 0 }),
  };
  const targets = [target({ poll_interval: 6 * 3_600_000 })];
  await new SanityCheck({ targets, poller, log: testLogger().log, interval: 3_600_000, now: clock.now }).run();
  expect(requests).toBe(0);
});
