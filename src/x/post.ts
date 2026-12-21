import { Tweet, type IRawTweet } from "rettiwt-api";

export type Media = {
  kind: "photo" | "video";
  /** The best quality */
  url: string;
  /** The same file under other addresses, for when Discord fails to load it */
  retries: string[];
  /** Lower qualities, best first */
  smaller: string[];
};

/** Every address to try, in order. */
export const mediaAddresses = ({ url, retries, smaller }: Media) => [url, ...retries, ...smaller];

/** An X post, reduced to what the bot needs. Always built from the raw data that X returned. */
export type Post = {
  id: string;
  url: string;
  handle: string;
  authorId: string;
  conversationId: string;
  /** Unix seconds */
  createdAt: number;
  /** Decoded text without the link that X appends for attached media */
  text: string;
  /** Attached media, or else the image of the link preview */
  media: Media[];
  /** "thread" is a reply to the account's own post, "other" is a reply to someone else */
  reply?: "thread" | "other";
  isQuote: boolean;
  isPinned: boolean;
  /** Missing on a quote post when X no longer has the quoted post */
  quoted?: Post;
  /** The original post, if this is a repost */
  repostOf?: Post;
};

export type RawPost = IRawTweet;

/** Fields X sends that Rettiwt's types leave out. */
type ExtraLegacy = {
  in_reply_to_user_id_str?: string;
  extended_entities?: {
    media?: { url?: string; video_info?: { variants?: { bitrate?: number; url: string }[] } }[];
  };
};

/** X's preview of a linked page. Rettiwt leaves this out too. */
type ExtraRaw = {
  card?: { legacy?: { binding_values?: { key: string; value?: { image_value?: { url?: string } } }[] } };
};

const decode = (s: string) => s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");

function cleanText(text: string, mediaLinks: (string | undefined)[]): string {
  let out = text.trim();
  // Attached media share one t.co link at the very end. Any other link belongs to the post
  const link = mediaLinks.find((url) => url && out.endsWith(url));
  if (link) out = out.slice(0, -link.length);
  return decode(out).trim();
}

/** Discord remembers a failed read for a while, so every retry needs an address it hasn't seen. */
function toMedia(url: string, variants: { bitrate?: number; url: string }[] = []): Media {
  const photo = url.match(/^(https:\/\/pbs\.twimg\.com\/media\/[\w-]+)\.(\w+)$/);
  if (photo) {
    // X's photo server only accepts parameters it knows. None of these is smaller than the normal address
    const retries = ["large", "medium", "orig"].map((name) => `${photo[1]}?format=${photo[2]}&name=${name}`);
    return { kind: "photo", url, retries, smaller: [] };
  }
  // Its video server ignores unknown parameters
  const retries = [1, 2, 3].map((n) => `${url}${url.includes("?") ? "&" : "?"}r=${n}`);
  const best = variants.find((v) => v.url === url)?.bitrate ?? 0;
  const smaller = variants
    .filter((v) => v.bitrate && v.bitrate < best)
    .sort((a, b) => b.bitrate! - a.bitrate!)
    .map((v) => v.url);
  return { kind: "video", url, retries, smaller };
}

/** The large image of a link preview. The link itself stays in the text. */
function previewImage(tweet: Tweet): Media[] {
  const values = (tweet.raw as ExtraRaw).card?.legacy?.binding_values;
  const url = values?.find(({ key }) => key === "photo_image_full_size_original")?.value?.image_value?.url;
  if (!url) return [];
  const retries = ["large", "medium", "2048x2048_2_exp"].map((name) => url.replace(/name=\w+$/, `name=${name}`));
  return [{ kind: "photo", url, retries, smaller: [] }];
}

function fromTweet(tweet: Tweet): Post {
  const legacy = tweet.raw.legacy as unknown as ExtraLegacy;
  const authorId = tweet.tweetBy.id;
  const media = (tweet.media ?? [])
    .map(({ url }, i) => toMedia(url, legacy.extended_entities?.media?.[i]?.video_info?.variants))
    .filter(({ url }) => url);
  return {
    id: tweet.id,
    url: tweet.url,
    handle: tweet.tweetBy.userName,
    authorId,
    conversationId: tweet.conversationId,
    createdAt: Math.floor(Date.parse(tweet.createdAt) / 1000),
    text: cleanText(tweet.fullText, legacy.extended_entities?.media?.map((m) => m.url) ?? []),
    media: media.length ? media : previewImage(tweet),
    reply: !tweet.replyTo ? undefined : legacy.in_reply_to_user_id_str === authorId ? "thread" : "other",
    // X also sets is_quote_status on a repost of a quote post, which is not a quote by this account
    isQuote: !tweet.retweetedTweet && (tweet.raw.legacy.is_quote_status || !!tweet.quoted),
    isPinned: tweet.tweetBy.pinnedTweets?.includes(tweet.id) ?? false,
    quoted: tweet.quoted && fromTweet(tweet.quoted),
    repostOf: tweet.retweetedTweet && fromTweet(tweet.retweetedTweet),
  };
}

export const parsePost = (raw: RawPost): Post => fromTweet(new Tweet(raw));
