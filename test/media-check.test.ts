import { expect, test } from "bun:test";
import { buildCard } from "../src/discord/card.ts";
import { MediaCheck } from "../src/discord/media-check.ts";
import type { MediaState } from "../src/discord/webhook.ts";
import type { Media } from "../src/x/post.ts";
import { post, testClock, testLogger } from "./helpers.ts";

const video = (name: string): Media => ({
  kind: "video",
  url: name,
  retries: [`${name} r1`, `${name} r2`, `${name} r3`],
  smaller: [`${name} 720`, `${name} 360`],
});

/** Plays Discord: `load` says what becomes of an address, given how often the message was read since the last edit. */
async function run(media: Media[], load: (url: string, read: number) => MediaState, signal?: AbortSignal) {
  const clock = testClock();
  const { log, lines } = testLogger();
  const versions: string[][] = [];
  const render = (attempts: number[]) => buildCard(post({ text: "", media }), 1, attempts);
  let reads = 0;
  let current: ReturnType<typeof render>;
  const parts = () => current.components[0]!.components as any[];
  const urls = () =>
    parts()
      .flatMap((c) => c.items ?? [])
      .map((i): string => i.media.url);
  const show = (payload: object) => {
    current = payload as typeof current;
    reads = 0;
    versions.push(urls());
  };
  show(render([]));
  const webhook = {
    edit: async (_: string, payload: object) => show(payload),
    mediaStates: async () => (reads++, urls().map((url) => load(url, reads))),
  };
  await new MediaCheck({ webhook, signal, sleep: clock.sleep }).run("1", media, render, log);
  const texts = parts().filter((c) => c.type === 10);
  return { versions, links: texts.length > 1 ? texts[0].content : "", slept: clock.slept, lines };
}
const only =
  (...good: string[]) =>
  (url: string): MediaState =>
    good.includes(url) ? "loaded" : "failed";

test("loaded media is left alone, slow media gets time", async () => {
  expect(await run([video("a")], only("a"))).toMatchObject({ versions: [["a"]], slept: [2_000], lines: [] });
  const slow = await run([video("a")], (_, read) => (read < 3 ? "loading" : "loaded"));
  expect(slow).toMatchObject({ versions: [["a"]], slept: [2_000, 3_000, 5_000] });
});

test("retries the same file after 1, 3 and 5 seconds", async () => {
  const { versions, slept, links, lines } = await run([video("a")], only("a r3"));
  expect(versions).toEqual([["a"], ["a r1"], ["a r2"], ["a r3"]]);
  expect(slept).toEqual([2_000, 1_000, 2_000, 3_000, 2_000, 5_000, 2_000]);
  expect(links).toBe("");
  expect(lines.map((l) => [l.level, l.msg])).toEqual([["info", "Media loaded after retrying"]]);
});

test("then smaller sizes, with a link to the full resolution", async () => {
  const { versions, links } = await run([video("a")], only("a 360"));
  expect(versions.map((v) => v[0])).toEqual(["a", "a r1", "a r2", "a r3", "a 720", "a 360"]);
  expect(links).toBe("[Video #1 in full resolution](a)");
});

test("a link replaces a video that never loads", async () => {
  const { versions, links, lines } = await run([video("a")], only());
  expect(versions.at(-1)).toEqual([]);
  expect(links).toBe("[Video #1](a)");
  expect(lines).toMatchObject([{ level: "warn", media: ["a"] }]);
});

test("several failing videos: every edit keeps the progress of all of them", async () => {
  const media = [video("a"), video("b"), video("c"), video("d")];
  const { versions, links } = await run(media, only("a", "b r2", "d 720"));
  expect(versions).toEqual([
    ["a", "b", "c", "d"],
    ["a", "b r1", "c r1", "d r1"],
    ["a", "b r2", "c r2", "d r2"],
    ["a", "b r2", "c r3", "d r3"],
    ["a", "b r2", "c 720", "d 720"],
    ["a", "b r2", "c 360", "d 720"],
    ["a", "b r2", "d 720"], // c is gone, and d must not be mistaken for it
  ]);
  expect(links).toBe("[Video #3](c), [Video #4 in full resolution](d)");
});

test("no edit while another item is still loading", async () => {
  const { versions, slept } = await run([video("a"), video("b")], (url, read) => {
    if (url === "b") return read < 3 ? "loading" : "loaded";
    return only("a r1")(url);
  });
  expect(versions).toEqual([
    ["a", "b"],
    ["a r1", "b"],
  ]);
  expect(slept.slice(0, 4)).toEqual([2_000, 3_000, 5_000, 1_000]);
});

test("an item that breaks again after an edit is retried too", async () => {
  let edits = 0;
  const { versions } = await run([video("a"), video("b")], (url) => {
    if (url === "a r1") edits = 1;
    return url === "b" && !edits ? "loaded" : only("a r1", "b r1")(url);
  });
  expect(versions).toEqual([
    ["a", "b"],
    ["a r1", "b"],
    ["a r1", "b r1"],
  ]);
});

test("a message that no longer matches is left alone", async () => {
  const { log, lines } = testLogger();
  let edits = 0;
  const webhook = { mediaStates: async (): Promise<MediaState[]> => [], edit: async () => void edits++ };
  await new MediaCheck({ webhook, sleep: testClock().sleep }).run("1", [video("a")], () => ({}), log);
  expect(edits).toBe(0);
  expect(lines).toMatchObject([{ level: "warn" }]);
});

test("shutting down ends the check quietly", async () => {
  expect(await run([video("a")], only(), AbortSignal.abort())).toMatchObject({ versions: [["a"]], lines: [] });
});
