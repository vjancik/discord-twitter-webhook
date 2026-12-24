import { expect, test } from "bun:test";
import { FacebookSource } from "../src/facebook/client.ts";
import { DOC_ID, findDocId } from "../src/facebook/doc-id.ts";
import { parseStory } from "../src/facebook/post.ts";
import { facebookPage, stories, testClock, testLogger } from "./helpers.ts";

const NEW_ID = "11111111111111111";
const rsshub = (id: string) => `fetchStories(\n 'ProfileCometTimelineFeedRefetchQuery',\n '${id}',\n { id: pageId })`;
const refusal = (message: string) => JSON.stringify({ errors: [{ message, severity: "CRITICAL" }] });
const notFound = (id: string) => refusal(`The GraphQL document with ID ${id} was not found.`);
const script = (data: unknown) => `<script type="application/json" data-sjs>${JSON.stringify(data)}</script>`;

type Request = { url: string; docId?: string; variables?: Record<string, unknown> };

function setup(answer: (request: Request, call: number) => string | Response | Error) {
  const clock = testClock();
  const { log, lines } = testLogger();
  const requests: Request[] = [];
  const source = new FacebookSource({
    log,
    sleep: clock.sleep,
    now: clock.now,
    fetch: async (url, init) => {
      const form = init.body as URLSearchParams | undefined;
      const variables = form && JSON.parse(form.get("variables")!);
      requests.push({ url, ...(form && { docId: form.get("doc_id")!, variables }) });
      const result = answer(requests.at(-1)!, requests.length);
      if (result instanceof Error) throw result;
      return typeof result === "string" ? new Response(result) : result;
    },
  });
  const important = () => lines.filter((line) => line.level !== "debug").map(({ level, notify }) => [level, notify]);
  return { source, clock, requests, lines, log, important };
}

test("reads pages of a timeline", async () => {
  const { source, requests, clock } = setup((_, call) =>
    call === 1 ? facebookPage([stories.photo, stories.video, stories.textOnly], "next") : facebookPage([]),
  );
  const page = await source.fetchPage("7");
  expect(page).toEqual({ posts: [stories.photo, stories.video, stories.textOnly], next: "next" });
  expect(await source.fetchPage("7", page.next)).toEqual({ posts: [], next: undefined });
  expect(requests.map((r) => [r.docId, r.variables!.id, r.variables!.cursor])).toEqual([
    [DOC_ID, "7", null],
    [DOC_ID, "7", "next"],
  ]);
  expect(clock.slept).toEqual([3_000]);
});

test("looks up the ID behind a username", async () => {
  const works = setup(() => `<meta property="al:android:url" content="fb://profile/668" />`);
  expect(await works.source.resolveUserId("some.page")).toBe("668");
  expect(await works.source.resolveUserId("100012345678901")).toBe("100012345678901");
  expect(works.requests).toEqual([{ url: "https://www.facebook.com/some.page" }]);
  await expect(setup(() => "<html>").source.resolveUserId("nobody")).rejects.toThrow("no public profile");
});

test("an unusable answer is an error, not an empty timeline", async () => {
  await expect(setup(() => facebookPage([])).source.fetchPage("7")).rejects.toThrow("empty timeline");
  const cut = facebookPage([stories.photo]).split("\n").slice(0, -1).join("\n");
  await expect(setup(() => cut).source.fetchPage("7")).rejects.toThrow("ends early");
  await expect(setup(() => "<html>").source.fetchPage("7")).rejects.toThrow("not JSON");
  await expect(setup(() => refusal("Something else")).source.fetchPage("7")).rejects.toThrow("Something else");
});

test("a rate limit stops all requests for a while and isn't mistaken for a retired doc_id", async () => {
  const { source, clock, requests } = setup((_, call) =>
    call === 1 ? refusal("Rate limit exceeded") : facebookPage([stories.photo]),
  );
  await expect(source.fetchPage("7")).rejects.toThrow("pausing for 30m");
  await expect(source.fetchPage("7")).rejects.toThrow("Not sent");
  expect(requests).toHaveLength(1);
  clock.time += 30 * 60_000;
  expect((await source.fetchPage("7")).posts).toHaveLength(1);
});

test("temporary failures are retried, refusals aren't", async () => {
  const works = setup((_, call) => (call < 3 ? new Response("", { status: 502 }) : facebookPage([stories.photo])));
  await works.source.fetchPage("7");
  expect(works.requests).toHaveLength(3);
  const refused = setup(() => new Response("", { status: 400 }));
  await expect(refused.source.fetchPage("7")).rejects.toThrow("400");
  expect(refused.requests).toHaveLength(1);
});

test("doc_id: a retired one is replaced by RSSHub's, which is then kept", async () => {
  const { source, requests, important } = setup(({ url, docId }) => {
    if (url.startsWith("https://raw.githubusercontent.com/")) return rsshub(NEW_ID);
    return docId === NEW_ID ? facebookPage([stories.photo]) : notFound(docId!);
  });
  expect((await source.fetchPage("7")).posts).toHaveLength(1);
  await source.fetchPage("7");
  expect(requests.map((r) => r.docId)).toEqual([DOC_ID, undefined, NEW_ID, NEW_ID]);
  expect(important()).toEqual([["info", true]]);
});

test("doc_id: if it can't be repaired there is one error, until it works again", async () => {
  const code: Record<string, string> = {
    "the same number": rsshub(DOC_ID),
    "a number that doesn't work either": rsshub(NEW_ID),
    "code without a number": "export const route = {}",
  };
  for (const answer of Object.values(code)) {
    let fixed = false;
    const { source, important, lines } = setup(({ url, docId }) => {
      if (url.startsWith("https://raw.githubusercontent.com/")) return answer;
      return fixed ? facebookPage([stories.photo]) : notFound(docId!);
    });
    await expect(source.fetchPage("7")).rejects.toThrow("was not found");
    await expect(source.fetchPage("7")).rejects.toThrow("was not found");
    expect(important()).toEqual([["error", undefined]]);
    expect(lines.find((l) => l.level === "error")!.msg).toContain("needs a manual look");
    fixed = true;
    await source.fetchPage("7");
    fixed = false;
    await expect(source.fetchPage("7")).rejects.toThrow();
    expect(important()).toHaveLength(2);
  }
});

test("doc_id: found by its distance to the query's name, however the code is written", () => {
  expect(findDocId(rsshub(NEW_ID))).toBe(NEW_ID);
  const constant = `const reelsDocId = "22222222222222222";\nconst profileCometTimelineFeedRefetchQueryDocId = "${NEW_ID}";`;
  expect(findDocId(constant)).toBe(NEW_ID);
  expect(findDocId(`{ doc_id: "${NEW_ID}", name: "ProfileCometTimelineFeedRefetchQuery" }`)).toBe(NEW_ID);
  expect(findDocId(`x('OtherQuery', '22222222222222222')`)).toBeUndefined();
  expect(findDocId(`'ProfileCometTimelineFeedRefetchQuery' ${" ".repeat(3_000)} '22222222222222222'`)).toBeUndefined();
});

test("prepare: full-size photos are looked up, the feed's size stays as a fallback", async () => {
  const post = parseStory(stories.photo);
  const [photo] = post.media;
  const full = "https://scontent.test.fbcdn.net/full.jpg?oe=7FFFFFFF";
  const { source, requests, log } = setup(() =>
    script({
      a: [
        { currMedia: { id: "other", image: { uri: "wrong" } } },
        { currMedia: { id: photo!.id, image: { uri: full } } },
      ],
    }),
  );
  const { media } = await source.prepare(post, log);
  expect(media).toMatchObject([
    { url: full, retries: [`${full}&r=1`, `${full}&r=2`, `${full}&r=3`], smaller: [photo!.url] },
  ]);
  expect(requests.map((r) => r.url)).toEqual([photo!.page!]);
});

test("prepare: videos are only looked up when their addresses are about to expire, also in shared posts", async () => {
  const post = parseStory(stories.video);
  const id = post.media[0]!.id;
  const fresh = { browser_native_hd_url: "https://v.test/hd.mp4", browser_native_sd_url: "https://v.test/sd.mp4" };
  const { source, requests, log, clock } = setup(() => script({ x: { id, videoDeliveryLegacyFields: fresh } }));
  const expiry = Number.parseInt(new URL(post.media[0]!.url).searchParams.get("oe")!, 16) * 1000;
  clock.time = expiry - 13 * 3_600_000;
  expect(await source.prepare(post, log)).toEqual(post);
  expect(requests).toHaveLength(0);
  clock.time = expiry - 11 * 3_600_000;
  const shared = await source.prepare({ ...post, media: [], repostOf: post }, log);
  expect(shared.repostOf!.media).toMatchObject([
    { url: fresh.browser_native_hd_url, smaller: [fresh.browser_native_sd_url] },
  ]);
});

test("prepare: if the lookup fails, the post goes out with what the feed had", async () => {
  const post = parseStory(stories.photo);
  const { source, log, important } = setup(() => "<html>");
  expect(await source.prepare(post, log)).toEqual(post);
  expect(important()).toEqual([["warn", undefined]]);
});
