// Subset of the public Bluesky AppView response types used by this bot.
// https://docs.bsky.app/docs/api/app-bsky-feed-get-author-feed

export type BlueskyLinkFacet = {
  /** UTF-8 byte offsets into the post text, not string indices. */
  index: { byteStart: number; byteEnd: number };
  features: { $type: string; uri?: string }[];
};

export type BlueskyEmbedView = {
  $type: string;
  /** app.bsky.embed.images#view */
  images?: { thumb: string; fullsize: string; alt?: string }[];
  /** app.bsky.embed.external#view (link card) */
  external?: { uri: string; title?: string; description?: string; thumb?: string };
};

export type BlueskyPost = {
  uri: string;
  author: { did: string; handle: string; displayName?: string };
  record: {
    text: string;
    createdAt: string;
    facets?: BlueskyLinkFacet[];
    reply?: unknown;
  };
  embed?: BlueskyEmbedView;
  indexedAt: string;
};

export type BlueskyFeedItem = {
  post: BlueskyPost;
  /** Set for reposts and pinned posts. */
  reason?: unknown;
};

export type BlueskyAuthorFeedResponse = {
  feed: BlueskyFeedItem[];
  cursor?: string;
};
