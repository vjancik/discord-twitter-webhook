import { expect, test } from "bun:test";
import type { SkipReason } from "../src/select.ts";
import { MAX_ATTEMPTS, Store } from "../src/store.ts";
import { parsePost } from "../src/x/post.ts";
import { rawPost } from "./helpers.ts";

const row = (id: string, at: number, skip?: SkipReason) => {
  const raw = rawPost({ id, at });
  return { raw, post: parsePost(raw), skip };
};
const ids = (rows: { id: string }[]) => rows.map((r) => r.id);

test("pending posts of several targets come back in time order", () => {
  const store = new Store(":memory:");
  store.save("Sample", [row("30", 300), row("10", 100), row("9", 100)]);
  store.save("SampleNews", [row("20", 200), row("40", 400, "quote")]);
  store.save("Other", [row("5", 50)]);
  expect(ids(store.pending(["sample", "SampleNews"]))).toEqual(["9", "10", "20", "30"]);
  expect(store.pending(["sample"])[0]!.raw).toEqual(rawPost({ id: "9", at: 100 }));
  expect(store.newest("SAMPLE")).toBe(300);
  expect(store.newest("nobody")).toBeUndefined();
});

test("saving again changes nothing, so new filters aren't retroactive", () => {
  const store = new Store(":memory:");
  expect(store.save("a", [row("1", 1, "keyword")])).toHaveLength(1);
  expect(store.save("a", [row("1", 1)])).toHaveLength(0);
  expect(store.pending(["a"])).toHaveLength(0);
});

test("posted and rejected posts leave the queue", () => {
  const store = new Store(":memory:");
  store.save("a", [row("1", 1), row("2", 2)]);
  store.markPosted("1", "message");
  expect(ids(store.pending(["a"]))).toEqual(["2"]);
  for (let i = 1; i <= MAX_ATTEMPTS; i++) expect(store.markRejected("2", "bad")).toBe(i);
  expect(store.pending(["a"])).toHaveLength(0);
});

test("only posts skipped for their age are looked at again", () => {
  const store = new Store(":memory:");
  store.save("a", [
    row("1", 1, "before_window"),
    row("2", 200, "before_window"),
    row("3", 300, "keyword"),
    row("4", 400, "before_window"),
  ]);
  expect(store.reviewOld("a", 100, (raw) => (raw.rest_id === "4" ? "quote" : undefined))).toBe(1);
  expect(ids(store.pending(["a"]))).toEqual(["2"]);
});

test("user IDs", () => {
  const store = new Store(":memory:");
  expect(store.userId("Sample")).toBeUndefined();
  store.saveUserId("Sample", "7");
  expect(store.userId("sample")).toBe("7");
});

test("a draft stays with its post until that is posted", () => {
  const store = new Store(":memory:");
  store.save("a", [row("1", 1), row("2", 2)]);
  store.saveDraft("1", "message");
  store.markRejected("1", "bad");
  expect(store.pending(["a"]).map((p) => p.draftId)).toEqual(["message", undefined]);
  store.markPosted("1", "message");
  store.saveDraft("2", "other");
  expect(store.pending(["a"]).map((p) => p.draftId)).toEqual(["other"]);
});
