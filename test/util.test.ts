import { expect, test } from "bun:test";
import { backoff, formatDuration, Mutex, parseDuration } from "../src/util.ts";

test("durations", () => {
  expect(parseDuration("90s")).toBe(90_000);
  expect(parseDuration("5m")).toBe(300_000);
  expect(parseDuration("1h30m")).toBe(5_400_000);
  expect(parseDuration(" 2D ")).toBe(172_800_000);
  for (const bad of ["", "5", "m", "5 m", "-5m", "5x"]) expect(() => parseDuration(bad)).toThrow("Invalid duration");
  expect(formatDuration(5_400_000)).toBe("1h30m");
  expect(formatDuration(0)).toBe("0s");
});

test("back-off doubles, has jitter and a limit", () => {
  expect([0, 1, 2].map((n) => backoff(n, 1000, 60_000, () => 1))).toEqual([1000, 2000, 4000]);
  expect(backoff(0, 1000, 60_000, () => 0)).toBe(500);
  expect(backoff(20, 1000, 60_000, () => 1)).toBe(60_000);
});

test("mutex keeps order and survives a failing task", async () => {
  const mutex = new Mutex();
  const done: number[] = [];
  const first = mutex.run(async () => {
    await Bun.sleep(5);
    done.push(1);
    throw new Error("boom");
  });
  const second = mutex.run(async () => void done.push(2));
  await expect(first).rejects.toThrow("boom");
  await second;
  expect(done).toEqual([1, 2]);
});
