import { expect, test } from "bun:test";
import { buildCards } from "../src/discord/card.ts";
import { cleanLink, findStories, parseStory, type RawStory } from "../src/facebook/post.ts";
import { FACEBOOK_ID, cardTexts, facebookPage, stories } from "./helpers.ts";

const lines = (page: string) => page.split("\n").map((line) => JSON.parse(line));

test("posts are found in an answer and saved without tracking data", () => {
  const all = Object.values(stories);
  expect(findStories(lines(facebookPage(all)))).toEqual(all);
});

test("photos: only a reduced size in the feed, except in albums", () => {
  const [photo] = parseStory(stories.photo).media;
  expect(photo).toMatchObject({ kind: "photo", reduced: true, smaller: [] });
  expect(photo!.page).toBe(`https://www.facebook.com/photo.php?fbid=${photo!.id}`);
  expect(photo!.retries).toEqual([1, 2, 3].map((n) => `${photo!.url}&r=${n}`));

  const [video, inAlbum] = parseStory(stories.albumMixed).media;
  expect(video!.kind).toBe("video");
  expect(inAlbum).toMatchObject({ kind: "photo", smaller: [expect.stringContaining("https://")] });
  expect(inAlbum).not.toHaveProperty("reduced");
});

test("videos: HD first, SD as the smaller version, alone and in albums", () => {
  for (const { kind, url, smaller, page, id } of [stories.video, stories.albumVideos].flatMap(
    (raw) => parseStory(raw).media,
  )) {
    expect(kind).toBe("video");
    expect(url).toContain("/hd-");
    expect(smaller).toEqual([expect.stringContaining("/sd-")]);
    expect(page).toBe(`https://www.facebook.com/reel/${id}/`);
  }
  expect(parseStory(stories.albumVideos).media).toHaveLength(2);
});

test("basic fields", () => {
  expect(parseStory(stories.textOnly)).toMatchObject({
    source: "facebook",
    id: `facebook:${stories.textOnly.post_id}`,
    url: stories.textOnly.permalink_url,
    handle: "sample.author",
    authorId: FACEBOOK_ID,
    createdAt: stories.textOnly.creation_time,
    text: "Sample text of the textOnly post.",
    media: [],
    isQuote: false,
  });
  expect(() => parseStory({ ...stories.photo, post_id: "" })).toThrow("incomplete");
});

test("a share without a comment is a repost, with its link and preview", () => {
  const post = parseStory(stories.sharedLink);
  expect(post.isQuote).toBe(false);
  expect(post.repostOf).toMatchObject({
    name: "Other Person",
    text: "Sample text of the sharedLink post.\n\nhttps://news.example.com/article?id=1",
    media: [{ kind: "photo", page: "https://news.example.com/article?id=1" }],
  });
  expect(cardTexts(buildCards(post)[0]).at(-1)).toStartWith("-# **@sample.author** shared **Other Person** · <t:");
  expect(parseStory(stories.sharedPhoto).repostOf!.media).toMatchObject([{ kind: "photo", reduced: true }]);
});

test("a share with a comment is a quote", () => {
  const raw: RawStory = structuredClone(stories.sharedLink);
  raw.story.message = { text: "Look at this" };
  const post = parseStory(raw);
  expect(post).toMatchObject({ isQuote: true, text: "Look at this", quoted: { name: "Other Person" } });
  expect(post.repostOf).toBeUndefined();
  expect(cardTexts(buildCards(post)[0])[0]).toStartWith("### Look at this\n\n> **Other Person**\n> Sample text");
});

test("links lose Facebook's redirect and click ID, and aren't repeated", () => {
  expect(cleanLink("https://l.facebook.com/l.php?u=https%3A%2F%2Fa.test%2Fb%3Fc%3D1%26fbclid%3Dxyz&h=AT0")).toBe(
    "https://a.test/b?c=1",
  );
  const raw: RawStory = structuredClone(stories.sharedLink);
  raw.story.attached_story!.message = { text: "See news.example.com/article for more" };
  expect(parseStory(raw).repostOf!.text).toBe("See news.example.com/article for more");
});
