import { expect, spyOn, test } from "bun:test";
import type { Card } from "../src/discord/card.ts";
import { FileTooLargeError, MessageRejectedError, WebhookUnavailableError } from "../src/discord/webhook.ts";
import { parseStory, type RawStory } from "../src/facebook/post.ts";
import type { Media } from "../src/post.ts";
import { Publisher, type Channel } from "../src/publisher.ts";
import { Store } from "../src/store.ts";
import { parsePost, type RawTweet } from "../src/x/post.ts";
import { cardGalleries, cardTexts, sampleNews, stories, rawPost, target, testLogger } from "./helpers.ts";

const targets = [target({ accent_color: 1 }), target({ handle: "SampleNews", accent_color: 2 })];
const sources = {
  twitter: { parse: (raw: object) => parsePost(raw as RawTweet) },
  facebook: { parse: (raw: object) => parseStory(raw as RawStory) },
};
const URLS = { x: target().webhook_url, facebook: "https://discord.com/api/webhooks/2/other" };
const page = target({
  source: "facebook",
  handle: "sample.author",
  webhook_url: URLS.facebook,
  attachment_mode: "upload",
});

type Sent = { url: string; card: Card; files?: string[]; finish?: boolean };

function setup(answer: (id: string, sent: Sent) => Error | void = () => {}) {
  const store = new Store(":memory:");
  const save = (handle: string, id: string, at: number, text?: string) => {
    const raw = rawPost({ id, at, text });
    store.save(handle, [{ raw, post: parsePost(raw) }]);
  };
  const saveStory = (raw: RawStory) => store.save("facebook:sample.author", [{ raw, post: parseStory(raw) }]);
  const sent: [string, number][] = [];
  const all: Sent[] = [];
  const checked: string[] = [];
  const { log, lines } = testLogger();
  const stop = new AbortController();
  const channel = (url: string): Channel => ({
    webhook: {
      async send(payload, { files, finish } = {}) {
        const message: Sent = { url, card: payload as Card, files: files?.map((f) => f.name), finish };
        const id = cardTexts(message.card)[0]!.match(/Post (\d+)/)?.[1] ?? "";
        const error = answer(id, message);
        if (error) throw error;
        all.push(message);
        sent.push([id, message.card.components[0]!.accent_color!]);
        return `m${all.length}`;
      },
      messageUrl: async (id) => `https://discord.com/channels/1/2/${id}`,
    },
    mediaCheck: { run: async (id) => void checked.push(id) },
  });
  /** Pretends that files of these sizes were downloaded, from the address that `attempts` points to. */
  let sizes: number[] = [];
  let folders = 0;
  const downloads = {
    withFolder: async <T>(task: (folder: string) => Promise<T>) => (folders++, task("/tmp")),
    fetch: async (media: Media[], attempts: number[]) => {
      if (downloads.broken) throw new Error("Could not download the photo");
      return media.map(({ kind }, i) => {
        const name = `${kind}-${i + 1}${attempts[i]! > 3 ? "-small" : ""}.x`;
        return { name, path: name, type: "x/x", size: sizes[i] ?? 1 };
      });
    },
    broken: false,
  };
  const publisher = new Publisher({ store, sources, channel, downloads, log, signal: stop.signal });
  const warnings = () => lines.filter((l) => l.level === "warn").map((l) => l.msg);
  const setSizes = (...value: number[]) => void (sizes = value);
  return {
    store,
    save,
    saveStory,
    sent,
    all,
    checked,
    lines,
    warnings,
    downloads,
    setSizes,
    stop,
    publisher,
    folders: () => folders,
  };
}

test("targets are interleaved in time order, each post once", async () => {
  const { save, sent, publisher } = setup();
  save("Sample", "3", 300);
  save("Sample", "1", 100);
  save("SampleNews", "2", 200);
  expect(await publisher.publish(targets)).toBe(3);
  expect(sent).toEqual([
    ["1", 1],
    ["2", 2],
    ["3", 1],
  ]);
  expect(await publisher.publish(targets)).toBe(0);
});

test("an outage keeps the queue and its order", async () => {
  let down = true;
  const { save, sent, publisher, store } = setup((id) =>
    down && id === "2" ? new WebhookUnavailableError("down") : undefined,
  );
  for (const n of [1, 2, 3]) save("Sample", String(n), n);
  await publisher.publish(targets);
  expect(sent.map(([id]) => id)).toEqual(["1"]);
  down = false;
  await publisher.publish(targets);
  expect(sent.map(([id]) => id)).toEqual(["1", "2", "3"]);
  expect(store.pending(["Sample"])).toEqual([]);
});

test("a rejected post doesn't block others and is set aside after five tries", async () => {
  const { save, sent, publisher, lines, store } = setup((id) =>
    id === "1" ? new MessageRejectedError("bad") : undefined,
  );
  save("Sample", "1", 1);
  save("Sample", "2", 2);
  for (let i = 0; i < 7; i++) await publisher.publish(targets);
  expect(sent.map(([id]) => id)).toEqual(["2"]);
  expect(lines.filter((l) => l.level === "warn")).toHaveLength(4);
  expect(lines.filter((l) => l.level === "error").map((l) => l.msg)).toEqual([
    "Post set aside after repeated rejections",
  ]);
  expect(store.pending(["Sample"])).toEqual([]);
});

test("a post is not sent again if the database fails after sending", async () => {
  const { save, sent, publisher, store } = setup();
  save("Sample", "1", 1);
  const broken = spyOn(store, "markPosted").mockImplementation(() => {
    throw new Error("disk full");
  });
  await expect(publisher.publish(targets)).rejects.toThrow("disk full");
  await expect(publisher.publish(targets)).rejects.toThrow("disk full");
  broken.mockRestore();
  await publisher.publish(targets);
  expect(sent).toHaveLength(1);
  expect(store.pending(["Sample"])).toEqual([]);
});

test("media checks start after the whole batch and don't hold up the next one", async () => {
  const { store, save } = setup();
  const raw = sampleNews.find((r) => !r.legacy.in_reply_to_status_id_str && r.legacy.extended_entities)!;
  store.save("SampleNews", [{ raw, post: parsePost(raw) }]);
  save("Sample", "1", 2_000_000_000); // Newer, so it goes out last
  const steps: unknown[] = [];
  const slow = Promise.withResolvers<void>();
  const channel: Channel = {
    webhook: { send: async () => `message ${steps.push("sent")}`, messageUrl: async () => undefined },
    mediaCheck: {
      run: async (id, media) => {
        steps.push([id, media.length]);
        await slow.promise;
        steps.push("checked");
      },
    },
  };
  const { downloads } = setup();
  const publisher = new Publisher({ store, sources, downloads, log: testLogger().log, channel: () => channel });
  await publisher.publish(targets);
  save("Sample", "2", 2_000_000_001);
  await publisher.publish(targets);
  expect(steps).toEqual(["sent", "sent", ["message 1", parsePost(raw).media.length], "sent"]);
  slow.resolve();
  await publisher.idle();
  expect(steps.at(-1)).toBe("checked");
});

const long = (id: string) => `Post ${id} ${"word ".repeat(1_800)}`;
const starts = (all: Sent[]) => all.map(({ card }) => cardTexts(card)[0]!.slice(0, 10));

test("a split post: if Discord fails in between, it goes on with the next card", async () => {
  let calls = 0;
  const { save, all, publisher, store } = setup(() =>
    ++calls === 2 ? new WebhookUnavailableError("down") : undefined,
  );
  save("Sample", "1", 1, long("1"));
  save("Sample", "2", 2);
  expect(await publisher.publish(targets)).toBe(0);
  expect(all).toHaveLength(1);
  expect(await publisher.publish(targets)).toBe(2);
  expect(starts(all)).toEqual(["### Post 1", "…word word", "…word word", "### Post 2"]);
  expect(all.map(({ finish }) => !!finish)).toEqual([false, true, true, false]);
  expect(store.pending(["Sample"])).toEqual([]);
});

test("shutting down finishes the post that is being sent, but starts no other", async () => {
  const context = setup(() => context.stop.abort());
  context.save("Sample", "1", 1, long("1"));
  context.save("Sample", "2", 2);
  await context.publisher.publish(targets);
  expect(context.all).toHaveLength(3);
  expect(context.store.pending(["Sample"]).map((p) => p.id)).toEqual(["2"]);
});

test("a broken channel doesn't hold up the others", async () => {
  const { save, saveStory, all, publisher, store } = setup((_, { url }) =>
    url === URLS.x ? new WebhookUnavailableError("gone") : undefined,
  );
  save("Sample", "1", 1);
  saveStory(stories.textOnly);
  expect(await publisher.publish([...targets, page])).toBe(1);
  expect(all.map(({ url }) => url)).toEqual([URLS.facebook]);
  expect(store.pending(["Sample"])).toHaveLength(1);
});

test("upload: files are attached and not checked or edited afterwards", async () => {
  const { saveStory, all, checked, warnings, publisher } = setup();
  saveStory(stories.albumMixed);
  await publisher.publish([page]);
  await publisher.idle();
  expect(all.map(({ files }) => files)).toEqual([["video-1.x", "photo-2.x"]]);
  expect(cardGalleries(all[0]!.card)).toEqual([["attachment://video-1.x", "attachment://photo-2.x"]]);
  expect(checked).toEqual([]);
  expect(warnings()).toEqual([]);
});

test("upload: too large tries the smaller version of the large files, with a link to the full one", async () => {
  const { saveStory, all, setSizes, warnings, publisher, folders } = setup((_, { files }) =>
    files?.includes("video-1.x") ? new FileTooLargeError("413") : undefined,
  );
  setSizes(50_000_000, 1_000_000);
  saveStory(stories.albumVideos);
  await publisher.publish([page]);
  expect(all.map(({ files }) => files)).toEqual([["video-1-small.x", "video-2.x"]]);
  const id = parseStory(stories.albumVideos).media[0]!.id;
  expect(cardTexts(all[0]!.card)[1]).toBe(`[Video #1 in full resolution](https://www.facebook.com/reel/${id}/)`);
  expect(folders()).toBe(2);
  expect(warnings()).toEqual([]);
});

test("upload: if nothing helps, the media is linked and checked, with a warning", async () => {
  const cases = [new FileTooLargeError("413"), new MessageRejectedError("400"), new WebhookUnavailableError("timeout")];
  for (const error of [...cases, undefined]) {
    const { saveStory, all, checked, warnings, publisher, downloads } = setup((_, { files }) =>
      files ? error : undefined,
    );
    downloads.broken = !error;
    saveStory(stories.video);
    await publisher.publish([page]);
    await publisher.idle();
    expect(all.map(({ files }) => files)).toEqual([undefined]);
    expect(cardGalleries(all[0]!.card)).toEqual([[parseStory(stories.video).media[0]!.url]]);
    expect(checked).toEqual(["m1"]);
    expect(warnings()).toEqual(["Could not upload the media, linked it instead"]);
  }
});

test("upload: if Discord is down altogether, the post stays in the queue", async () => {
  const { saveStory, all, publisher, store, warnings } = setup(() => new WebhookUnavailableError("down"));
  saveStory(stories.video);
  await publisher.publish([page]);
  expect(all).toEqual([]);
  expect(store.pending(["facebook:sample.author"])).toHaveLength(1);
  expect(warnings()).toEqual([]);
});

test("a Facebook share with a comment asks for a review, one without doesn't", async () => {
  const { saveStory, warnings, publisher } = setup();
  saveStory(stories.sharedPhoto);
  const commented = structuredClone(stories.sharedLink);
  commented.story.message = { text: "Look" };
  commented.creation_time = stories.sharedPhoto.creation_time + 1;
  saveStory(commented);
  await publisher.publish([page]);
  expect(warnings()).toEqual([
    "Shared on Facebook with a comment, please check how the card looks: https://discord.com/channels/1/2/m2",
  ]);
});
