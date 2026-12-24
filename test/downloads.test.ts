import { afterAll, expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Downloads } from "../src/downloads.ts";
import type { Media } from "../src/post.ts";
import { testClock, testLogger } from "./helpers.ts";

const root = await mkdtemp(join(tmpdir(), "bot-test-"));
afterAll(() => rm(root, { recursive: true }));

const file = (content: string, type = "image/jpeg", headers = {}) =>
  new Response(content, { headers: { "Content-Type": type, ...headers } });
const media = (url: string): Media => ({ kind: "photo", url, retries: [`${url} r1`], smaller: [`${url} small`] });

function setup(answer: (url: string) => Response) {
  const folder = join(root, crypto.randomUUID());
  const downloads = new Downloads({
    folder,
    log: testLogger().log,
    sleep: testClock().sleep,
    fetch: async (url) => answer(url),
  });
  return { folder, downloads };
}

test("files are there during the task and gone afterwards, even if it fails", async () => {
  const { folder, downloads } = setup((url) => (url === "b" ? file("BB", "video/mp4") : file("AAA")));
  const attempts = [0, 0];
  await downloads.withFolder(async (path) => {
    const files = await downloads.fetch([media("a"), { ...media("b"), kind: "video" }], attempts, path);
    expect(files.map(({ name, type, size }) => [name, type, size])).toEqual([
      ["photo-1.jpg", "image/jpeg", 3],
      ["video-2.mp4", "video/mp4", 2],
    ]);
    expect(await Bun.file(files[0]!.path).text()).toBe("AAA");
  });
  expect(await readdir(folder)).toEqual([]);
  await expect(downloads.withFolder(() => Promise.reject(new Error("no")))).rejects.toThrow("no");
  expect(await readdir(folder)).toEqual([]);
  expect(attempts).toEqual([0, 0]);
});

test("tries the other addresses, and says which one worked", async () => {
  const broken = () => new Response("", { status: 403 });
  const { downloads } = setup((url) => (url === "a r1" || url === "b small" ? file("x") : broken()));
  const attempts = [0, 0];
  await downloads.withFolder((path) => downloads.fetch([media("a"), media("b")], attempts, path));
  expect(attempts).toEqual([1, 2]);
  const none = setup(broken).downloads;
  await expect(none.withFolder((path) => none.fetch([media("a")], [0], path))).rejects.toThrow("Could not download");
});

test("a file over the limit goes straight to the smaller size, and web pages aren't media", async () => {
  const seen: string[] = [];
  const { downloads } = setup((url) => {
    seen.push(url);
    return url.endsWith("small") ? file("x") : file("x", "image/jpeg", { "Content-Length": "200000000" });
  });
  await downloads.withFolder((path) => downloads.fetch([media("a")], [0], path));
  expect(seen).toEqual(["a", "a small"]);
  const page = setup(() => file("<html>", "text/html")).downloads;
  await expect(page.withFolder((path) => page.fetch([media("a")], [0], path))).rejects.toThrow("Could not download");
});

test("leftovers are cleared", async () => {
  const { folder, downloads } = setup(() => file("x"));
  await Bun.write(join(folder, "post-old", "video-1.mp4"), "left over from a crash");
  await downloads.clear();
  await downloads.withFolder(async () => {});
  expect(await readdir(folder)).toEqual([]);
});
