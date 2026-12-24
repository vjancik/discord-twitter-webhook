import { expect, test } from "bun:test";
import { buildCards } from "../src/discord/card.ts";
import type { Media, Post } from "../src/post.ts";
import { parsePost } from "../src/x/post.ts";
import { cardGalleries, cardTexts, sample, sampleNews, post } from "./helpers.ts";

/** For posts that fit on one card */
const buildCard = (post: Post, accentColor?: number, attempts?: number[]) => {
  const cards = buildCards(post, { accentColor, attempts });
  expect(cards).toHaveLength(1);
  return cards[0];
};
const cardText = (post: Post) => cardTexts(buildCard(post))[0]!;

const item = (kind: "photo" | "video", url: string, smaller: string[] = []) => ({
  kind,
  url,
  retries: [`${url}?r=1`],
  smaller,
});
const photo = (n: number) => item("photo", `https://x.test/${n}.jpg`);

test("matches the documented payload", async () => {
  const doc = await Bun.file(new URL("../docs/discord-message-format.md", import.meta.url)).text();
  const expected = JSON.parse(doc.match(/```json\n([\s\S]+?)```/)![1]!);
  const card = buildCard(
    post({
      createdAt: 1789054826,
      text: "Introducing the new results page.\n\nLive updates for thousands of events, from local meetups to world finals.",
      media: [item("video", expected.components[0].components[1].items[0].media.url)],
      url: "https://x.com/Sample/status/2000000000000007000",
    }),
    0x1d9bf0,
  );
  expect(card).toEqual(expected);
});

test("a post with only media has no text component, and no media means no gallery", () => {
  expect(buildCard(post({ text: "", media: [photo(1)] })).components[0]!.components.map((c) => c.type)).toEqual([
    12, 10,
  ]);
  expect(buildCard(post()).components[0]!.components.map((c) => c.type)).toEqual([10, 10]);
  expect(buildCard(post()).components[0]).not.toHaveProperty("accent_color");
});

test("a quote without a comment, and underscores in handles", () => {
  const card = buildCard(post({ handle: "Sample_Account", text: "", quoted: post({ text: "Quoted" }) }));
  const [text, footer] = cardTexts(card);
  expect(text).toBe("> **@Sample**\n> Quoted");
  expect(footer).toStartWith("-# **@Sample\\_Account** · <t:");
});

test("Markdown is escaped, but not in links", () => {
  expect(cardText(post({ text: "a_b *x* https://a.co/x_y" }))).toBe("### a\\_b \\*x\\* https://a.co/x_y");
});

test("quotes and reposts", () => {
  const quoted = post({ handle: "some_one", text: "Line 1\n\nLine 2" });
  expect(cardText(post({ text: "Huge", isQuote: true, quoted }))).toBe(
    "### Huge\n\n> **@some\\_one**\n> Line 1\n> \n> Line 2",
  );
  const card = buildCard(
    post({
      createdAt: 5,
      repostOf: post({ handle: "Other", text: "Original", media: [photo(1)], url: "https://x.com/o/1" }),
    }),
  );
  expect(card.components[0]!.components.map((c) => c.type)).toEqual([10, 12, 10]);
  const [text, footer] = cardTexts(card);
  expect(text).toBe("### Original");
  expect(cardGalleries(card)).toEqual([[photo(1).url]]);
  expect(footer).toBe("-# **@Sample** reposted **@Other** · <t:5:R> · *[View on X](https://x.com/o/1)*");
});

test("a long post is split: media on the first card, the quote on the last, a footer on each", () => {
  const long = "😀_ ".repeat(5_000);
  const media = Array.from({ length: 12 }, (_, i) => photo(i));
  const url = "https://x.com/Sample/status/1";
  const cards = buildCards(post({ url, createdAt: 5, text: long, media, quoted: post({ text: long }) }));
  expect(cards.length).toBeGreaterThan(5);
  expect(cards.map((card) => cardGalleries(card).map((urls) => urls.length))).toEqual([
    [10, 2],
    ...cards.slice(1).map(() => []),
  ]);
  const footer = `-# **@Sample** · <t:5:R> · *[View on X](${url})*`;
  for (const [i, card] of cards.entries()) {
    const last = i === cards.length - 1;
    const texts = cardTexts(card);
    expect(texts.join("").length).toBeLessThanOrEqual(4_000);
    expect(texts[0]!.isWellFormed()).toBe(true);
    expect(texts[0]!.startsWith(i ? "…" : "### ")).toBe(true);
    expect(texts[0]!.includes("> **@Sample**")).toBe(last);
    expect(texts.at(-1)).toBe(last ? footer : `${footer} · *continues in next card*`);
  }
});

test("Facebook: site name, wording, and links to the page because addresses expire", () => {
  const original = post({ source: "facebook", handle: "a.b", name: "Ann_B", text: "Hi", url: "https://fb.test/2" });
  const media: Media = { ...item("video", "https://cdn.test/v.mp4?oe=1", ["sd"]), page: "https://fb.test/reel/1/" };
  const shared = post({ source: "facebook", createdAt: 5, text: "", repostOf: { ...original, media: [media] } });
  const texts = cardTexts(buildCard(shared, 1, [2]));
  expect(texts).toEqual([
    "### Hi",
    "[Video #1 in full resolution](https://fb.test/reel/1/)",
    "-# **@Sample** shared **Ann\\_B** · <t:5:R> · *[View on Facebook](https://fb.test/2)*",
  ]);
  const uploaded = buildCards(shared, { files: ["video-1.mp4"] })[0];
  expect(cardGalleries(uploaded)).toEqual([["attachment://video-1.mp4"]]);
});

test("failed media: retries, smaller sizes and links", () => {
  const video = (n: number) => item("video", `https://x.test/${n}.mp4`, [`https://x.test/${n}-720.mp4`]);
  const media = [video(1), photo(1), video(2), video(3), video(4)];
  const parts = (attempts: number[]) => {
    const card = buildCard(post({ media }), 1, attempts);
    return {
      types: card.components[0]!.components.map((c) => c.type),
      urls: cardGalleries(card)
        .flat()
        .map((url) => url.replace("https://x.test/", "")),
      links: cardTexts(card).slice(1, -1),
    };
  };
  expect(parts([1, 1, 0, 0, 0])).toEqual({
    urls: ["1.mp4?r=1", "1.jpg?r=1", "2.mp4", "3.mp4", "4.mp4"],
    links: [],
    types: [10, 12, 10],
  });
  expect(parts([0, 0, 2, 3, 2])).toEqual({
    types: [10, 12, 10, 10],
    urls: ["1.mp4", "1.jpg", "2-720.mp4", "4-720.mp4"],
    links: [
      "[Video #2 in full resolution](https://x.test/2.mp4), [Video #3](https://x.test/3.mp4), " +
        "[Video #4 in full resolution](https://x.test/4.mp4)",
    ],
  });
  expect(parts([3, 2, 3, 3, 3])).toMatchObject({ types: [10, 10, 10] }); // No empty gallery, which Discord would reject
  expect(parts([0, 2, 0, 0, 0]).links).toEqual(["[Photo #1](https://x.test/1.jpg)"]);
});

test("links to failed media never move the cut, and stay within the limit", () => {
  const media = Array.from({ length: 4 }, (_, i) => item("video", `https://x.test/${"a".repeat(150)}${i}.mp4`));
  const long = post({ text: "word ".repeat(1_800), media });
  const before = buildCards(long);
  const after = buildCards(long, { attempts: [2, 2, 2, 2] });
  expect(cardTexts(after[0])).toHaveLength(3);
  expect(cardTexts(after[0])[0]).toBe(cardTexts(before[0])[0]!);
  expect(after.slice(1)).toEqual(before.slice(1));
  expect(cardTexts(after[0]).join("").length).toBeLessThanOrEqual(4_000);
  // So many that they don't fit either
  const many = Array.from({ length: 60 }, (_, i) => photo(i));
  const [first] = buildCards({ ...long, media: many }, { attempts: many.map(() => 2) });
  expect(cardTexts(first).join("").length).toBeLessThanOrEqual(4_000);
});

test("every saved post makes a card", () => {
  for (const raw of [...sample, ...sampleNews]) {
    expect(cardTexts(buildCard(parsePost(raw))).at(-1)).toStartWith("-# **@");
  }
});
