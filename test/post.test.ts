import { expect, test } from "bun:test";
import { parsePost, type RawTweet } from "../src/x/post.ts";
import { editable, sample, SAMPLE_ID, sampleNews, rawPost } from "./helpers.ts";

const withMedia = (raw: RawTweet, link: string) => {
  editable(raw).legacy.extended_entities = {
    media: [{ id_str: "9", type: "photo", url: link, media_url_https: "https://pbs.twimg.com/a.jpg" }],
  };
  return raw;
};

test("saved pages: only the media link is removed, every real link stays", () => {
  for (const raw of [...sample, ...sampleNews]) {
    const { text } = parsePost(raw);
    const links = text.match(/https:\/\/t\.co\/\w+/g) ?? [];
    if (!raw.legacy.retweeted_status_result) expect(links.length).toBe(raw.legacy.entities.urls?.length ?? 0);
  }
});

test("saved pages: pinned posts, reposts and thread replies are recognised", () => {
  const posts = sampleNews.map(parsePost);
  expect(posts.filter((p) => p.isPinned).map((p) => p.id)).toEqual([posts[0]!.id]);
  expect(posts.filter((p) => p.reply === "thread").length).toBe(5);
  expect(posts.filter((p) => p.reply === "other").length).toBe(0);

  const reposts = sample.map(parsePost).filter((p) => p.repostOf);
  expect(reposts.map((p) => [p.handle, p.repostOf!.handle, p.repostOf!.media.length])).toEqual([
    ["Sample", "Sample_Account", 2],
  ]);
});

test("text cleanup", () => {
  const media = "https://t.co/media";
  const text = (t: string, attach = true) => {
    const raw = rawPost({ id: "1", at: 1, text: t });
    return parsePost(attach ? withMedia(raw, media) : raw).text;
  };
  expect(text(media)).toBe("");
  expect(text(`A https://t.co/a ${media}`)).toBe("A https://t.co/a");
  expect(text("A https://t.co/a")).toBe("A https://t.co/a");
  expect(text("A https://t.co/a", false)).toBe("A https://t.co/a");
  expect(text("a &lt; b &amp;amp; c", false)).toBe("a < b &amp; c");
});

test("a long post with media keeps its last real link", () => {
  const raw = withMedia(rawPost({ id: "1", at: 1, text: "Short… https://t.co/media" }), "https://t.co/media");
  editable(raw).note_tweet = { note_tweet_results: { result: { text: "The full text https://t.co/real" } } };
  expect(parsePost(raw).text).toBe("The full text https://t.co/real");
});

test("replies to others and quotes", () => {
  expect(parsePost(rawPost({ id: "2", at: 1, replyTo: { id: "1", userId: "42" } })).reply).toBe("other");
  expect(parsePost(rawPost({ id: "2", at: 1, replyTo: { id: "1", userId: SAMPLE_ID } })).reply).toBe("thread");

  const raw = rawPost({ id: "3", at: 1, text: "This is huge" });
  editable(raw).legacy.is_quote_status = true;
  expect(parsePost(raw)).toMatchObject({ isQuote: true, quoted: undefined });
  editable(raw).quoted_status_result = { result: rawPost({ id: "2", at: 1, text: "Quoted" }) };
  expect(parsePost(raw)).toMatchObject({ isQuote: true, quoted: { text: "Quoted" } });
});

test("media addresses", () => {
  const photo = sampleNews.map(parsePost).find((p) => p.media.length === 2)!.media[0]!;
  const base = photo.url.replace(/\.\w+$/, "?format=jpg&name=");
  expect(photo).toMatchObject({
    kind: "photo",
    smaller: [],
    retries: [`${base}large`, `${base}medium`, `${base}orig`],
  });

  const raw = sample.find((r) => r.legacy.extended_entities?.media?.[0]?.video_info)!;
  const { kind, url, retries, smaller } = parsePost(raw).media[0]!;
  expect(kind).toBe("video");
  expect(url).toContain("/1920x1080/");
  expect(retries).toEqual([`${url}&r=1`, `${url}&r=2`, `${url}&r=3`]);
  expect(smaller.map((u) => u.match(/\/(\d+x\d+)\//)?.[1])).toEqual(["1280x720", "640x360", "480x270"]);
});

test("the image of a link preview is used when a post has no media of its own", () => {
  const raw = sampleNews.find((r) => editable(r).card)!;
  const { media, text } = parsePost(raw);
  const base = media[0]!.url.replace(/orig$/, "");
  expect(base).toStartWith("https://pbs.twimg.com/card_img/");
  expect(media).toEqual([
    {
      kind: "photo",
      url: `${base}orig`,
      retries: [`${base}large`, `${base}medium`, `${base}2048x2048_2_exp`],
      smaller: [],
    },
  ]);
  expect(text).toMatch(/https:\/\/t\.co\/\w+$/); // The link stays

  const both = withMedia(structuredClone(raw), "https://t.co/media");
  expect(parsePost(both).media.map((m) => m.url)).toEqual(["https://pbs.twimg.com/a.jpg"]);

  const noImage = structuredClone(raw);
  editable(noImage).card = { legacy: { binding_values: [{ key: "title", value: {} }] } };
  expect(parsePost(noImage).media).toEqual([]);
});
