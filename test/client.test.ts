import { expect, test } from "bun:test";
import { RettiwtSource } from "../src/x/client.ts";
import { rawPost, testClock, testLogger } from "./helpers.ts";

function setup(timeline: (call: number) => unknown) {
  const clock = testClock();
  let calls = 0;
  const source = new RettiwtSource({
    ...testLogger(),
    ...clock,
    now: clock.now,
    user: {
      details: async () => undefined,
      timeline: async () => {
        const result = timeline(++calls);
        if (result instanceof Error) throw result;
        return result as never;
      },
    },
  });
  return { source, clock, calls: () => calls };
}

const httpError = (status: number, headers = {}) =>
  Object.assign(new Error(`HTTP ${status}`), { response: { status, headers } });
const page = (count: number, next: string) => ({
  list: Array.from({ length: count }, (_, i) => ({ raw: rawPost({ id: `${i}`, at: i }) })),
  next,
});

test("temporary failures are retried, then given up on", async () => {
  const works = setup((call) => (call < 3 ? httpError(502) : page(21, "c")));
  expect((await works.source.fetchPage("1")).posts).toHaveLength(21);
  expect(works.calls()).toBe(3);

  const fails = setup(() => httpError(502));
  await expect(fails.source.fetchPage("1")).rejects.toThrow("HTTP 502");
  expect(fails.calls()).toBe(3);
});

test("a refusal is not retried", async () => {
  const { source, calls } = setup(() => httpError(403));
  await expect(source.fetchPage("1")).rejects.toThrow("HTTP 403");
  expect(calls()).toBe(1);
});

test("a rate limit stops all requests until X's reset time", async () => {
  const { source, clock, calls } = setup((call) =>
    call === 1 ? httpError(429, { "x-rate-limit-reset": "1800000600" }) : page(5, "c"),
  );
  await expect(source.fetchPage("1")).rejects.toThrow("pausing for 10m");
  await expect(source.fetchPage("2")).rejects.toThrow("Not sent");
  expect(calls()).toBe(1);
  clock.time += 600_000;
  await source.fetchPage("1");
  expect(calls()).toBe(2);
});

test("requests are spaced out", async () => {
  const { source, clock } = setup(() => page(5, "c"));
  await source.fetchPage("1");
  await source.fetchPage("1");
  expect(clock.slept).toEqual([2_000]);
});

test("useless answers count as failures", async () => {
  await expect(setup(() => page(0, "")).source.fetchPage("1")).rejects.toThrow("empty");
  await expect(setup(() => page(100, "")).source.fetchPage("1")).rejects.toThrow("highlights");
  expect((await setup(() => page(3, "")).source.fetchPage("1")).posts).toHaveLength(3); // A small account
  expect((await setup(() => page(0, "")).source.fetchPage("1", "cursor")).posts).toHaveLength(0); // The end
  await expect(setup(() => page(1, "")).source.resolveUserId("nobody")).rejects.toThrow("@nobody");
});
