import type { Logger } from "./logger.ts";

export type Source = "twitter" | "facebook";

export type Media = {
  kind: "photo" | "video";
  /** The best quality */
  url: string;
  /** The same file under other addresses, for when Discord fails to load it */
  retries: string[];
  /** Lower qualities, best first */
  smaller: string[];
  /** Where people can see it. Set when `url` stops working after a while */
  page?: string;
  /** The source's ID for it, if fresh addresses can be looked up */
  id?: string;
  /** Only a reduced size is known so far */
  reduced?: boolean;
};

/** Every address to try, in order. */
export const mediaAddresses = ({ url, retries, smaller }: Media) => [url, ...retries, ...smaller];

/** A post, reduced to what the bot needs. Always built from the raw data that the source returned. */
export type Post = {
  source: Source;
  /** Unique across all sources */
  id: string;
  url: string;
  handle: string;
  /** Shown instead of the handle */
  name?: string;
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
  /** Missing on a quote post when the source no longer has the quoted post */
  quoted?: Post;
  /** The original post, if this is a repost */
  repostOf?: Post;
};

/** A post in the source's own format, as saved in the database. */
export type RawPost = object;

export type TimelinePage = { posts: RawPost[]; next?: string };

/** Where posts come from. The rest of the app depends on this, not on X or Facebook. */
export interface PostSource {
  /** How many pages one poll may read */
  readonly maxPages: number;
  /** Posts sometimes show up after newer ones. Within this many seconds they still count as new */
  readonly lateBy: number;
  resolveUserId(handle: string): Promise<string>;
  fetchPage(userId: string, cursor?: string): Promise<TimelinePage>;
  parse(raw: RawPost): Post;
  /** Looks up media addresses right before a post is sent. Keeps the known ones if that fails. */
  prepare?(post: Post, log: Logger): Promise<Post>;
}

export type Sources = Record<Source, PostSource>;
