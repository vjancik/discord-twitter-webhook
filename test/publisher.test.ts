import { expect, spyOn, test } from "bun:test";
import type { Card } from "../src/discord/card.ts";
import { MessageGoneError, MessageRejectedError, WebhookUnavailableError } from "../src/discord/webhook.ts";
import { Publisher } from "../src/publisher.ts";
import { Store } from "../src/store.ts";
import { parsePost } from "../src/x/post.ts";
import { cardTexts, sampleNews, rawPost, target, testLogger } from "./helpers.ts";

const targets = [target({ accent_color: 1 }), target({ handle: "SampleNews", accent_color: 2 })];

function setup(answer: (text: string) => Error | void = () => {}) {
  const store = new Store(":memory:");
  const save = (handle: string, id: string, at: number) => {
    const raw = rawPost({ id, at });
    store.save(handle, [{ raw, post: parsePost(raw) }]);
  };
  const sent: [string, number][] = [];
  const { log, lines } = testLogger();
  const webhook = {
    edit: async () => expect.unreachable(),
    async send(payload: object) {
      const card = payload as Card;
      const id = cardTexts(card)[0]!.match(/Post (\d+)/)![1]!;
      const error = answer(id);
      if (error) throw error;
      sent.push([id, card.components[0]!.accent_color!]);
      return `m${id}`;
    },
  };
  return { store, save, sent, lines, publisher: new Publisher({ store, webhook, log }) };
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
  const publisher = new Publisher({
    store,
    log: testLogger().log,
    webhook: { send: async () => `message ${steps.push("sent")}`, edit: async () => {} },
    mediaCheck: {
      run: async (id, media) => {
        steps.push([id, media.length]);
        await slow.promise;
        steps.push("checked");
      },
    },
  });
  await publisher.publish(targets);
  save("Sample", "2", 2_000_000_001);
  await publisher.publish(targets);
  expect(steps).toEqual(["sent", "sent", ["message 1", parsePost(raw).media.length], "sent"]);
  slow.resolve();
  await publisher.idle();
  expect(steps.at(-1)).toBe("checked");
});

/** Plays Discord with the workaround for empty notifications on. `fail` can break any request, given what was requested so far. */
function setupDrafts(fail: (request: string, all: string[]) => Error | void = () => {}) {
  const store = new Store(":memory:");
  const requests: string[] = [];
  const channel = new Map<string, "text" | "card">();
  const { log, lines } = testLogger();
  const request = (description: string) => {
    requests.push(description);
    const error = fail(description, requests);
    if (error) throw error;
  };
  const kind = (payload: object) => ("components" in payload ? "card" : "text");
  const webhook = {
    async send(payload: object) {
      const id = `m${channel.size + 1}`;
      request(`send ${kind(payload)}`);
      channel.set(id, kind(payload));
      return id;
    },
    async edit(id: string, payload: object) {
      request(`edit ${id}`);
      expect(payload).toMatchObject({ content: null, embeds: [], flags: 1 << 15 });
      channel.set(id, kind(payload));
    },
  };
  for (const n of [1, 2]) {
    const raw = rawPost({ id: String(n), at: n });
    store.save("Sample", [{ raw, post: parsePost(raw) }]);
  }
  /** A new publisher on the same database, as after a restart */
  const start = (workaroundEmptyNotifications = true) =>
    new Publisher({ store, webhook, log, workaroundEmptyNotifications });
  return { store, requests, channel, lines, start };
}
const down = new WebhookUnavailableError("down");

test("empty notification workaround: every post is sent as text, then edited into a card", async () => {
  const { start, requests, channel, store } = setupDrafts();
  expect(await start().publish(targets)).toBe(2);
  expect(requests).toEqual(["send text", "edit m1", "send text", "edit m2"]);
  expect([...channel.values()]).toEqual(["card", "card"]);
  expect(store.pending(["Sample"])).toEqual([]);
});

test.each([true, false])("a failed edit is repeated after a restart, before later posts (setting: %p)", async (on) => {
  let broken = true;
  const { start, requests, channel, store } = setupDrafts((r) => (broken && r === "edit m1" ? down : undefined));
  expect(await start().publish(targets)).toBe(0);
  expect(requests).toEqual(["send text", "edit m1"]);
  expect(store.pending(["Sample"]).map((p) => p.draftId)).toEqual(["m1", undefined]);

  broken = false;
  requests.length = 0;
  expect(await start(on).publish(targets)).toBe(2);
  expect(requests).toEqual(on ? ["edit m1", "send text", "edit m2"] : ["edit m1", "send card"]);
  expect([...channel.values()]).toEqual(["card", "card"]);
});

test("a rejected edit never sends the text twice and doesn't block others", async () => {
  const { start, requests, channel, lines } = setupDrafts((r) =>
    r === "edit m1" ? new MessageRejectedError("bad") : undefined,
  );
  const publisher = start();
  for (let i = 0; i < 7; i++) await publisher.publish(targets);
  expect(requests.filter((r) => r === "send text")).toHaveLength(2);
  expect(requests.filter((r) => r === "edit m1")).toHaveLength(5);
  expect([...channel.values()]).toEqual(["text", "card"]);
  expect(lines.filter((l) => l.level === "error")).toHaveLength(1);
});

test("the card is sent on its own if its text is rejected or was deleted", async () => {
  const rejected = setupDrafts((r) => (r === "send text" ? new MessageRejectedError("empty") : undefined));
  await rejected.start().publish(targets);
  expect(rejected.requests).toEqual(["send text", "send card", "send text", "send card"]);
  expect(rejected.store.pending(["Sample"])).toEqual([]);

  const deleted = setupDrafts((r) => (r === "edit m1" ? new MessageGoneError("gone") : undefined));
  await deleted.start().publish(targets);
  expect(deleted.requests).toEqual(["send text", "edit m1", "send card", "send text", "edit m3"]);
  expect(deleted.store.pending(["Sample"])).toEqual([]);
});

test("the text is not sent again if the database fails before the edit", async () => {
  const { start, requests, store } = setupDrafts();
  const publisher = start();
  const broken = spyOn(store, "saveDraft").mockImplementationOnce(() => {
    throw new Error("disk full");
  });
  await publisher.publish(targets);
  await publisher.publish(targets);
  broken.mockRestore();
  expect(requests).toEqual(["send text", "send text", "edit m2", "edit m1"]);
  expect(store.pending(["Sample"])).toEqual([]);
});
