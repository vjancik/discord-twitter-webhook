import { type BlueskyAuthorFeedResponse, type BlueskyFeedItem, type BlueskyPost } from './bluesky_types.js';

// Hardcoded conventions, i.e. what the bot never forwards regardless of configuration:
// - replies:  excluded by the API through FEED_FILTER, and checked again in isExcludedPost
// - reposts:  (the "retweets" of Bluesky) feed items with a `reason`
// - quotes:   native quote posts, and quote tweets, which the X mirror posts as a screenshot of the
//             quoted tweet plus a twitter.com/i/status/... link
// Which of the remaining posts are forwarded is configurable, see BLUESKY_KEYWORDS.
const FEED_FILTER = 'posts_no_replies';
const MIRRORED_QUOTE_LINK_PATTERN = /^https?:\/\/(?:www\.)?twitter\.com\/i\/status\/\d+/;
const QUOTE_EMBED_TYPES = ['app.bsky.embed.record#view', 'app.bsky.embed.recordWithMedia#view'];

const isExcludedPost = ({ post, reason }: BlueskyFeedItem): boolean => {
  const isReply = post.record.reply !== undefined;
  const isRepost = reason !== undefined;
  const isQuote =
    QUOTE_EMBED_TYPES.includes(post.embed?.$type ?? '') ||
    (post.record.facets ?? []).some((facet) =>
      facet.features.some((feature) => MIRRORED_QUOTE_LINK_PATTERN.test(feature.uri ?? '')),
    );

  return isReply || isRepost || isQuote;
};

/**
 * Builds a pattern matching any of the comma separated keywords (OR) as whole words, ignoring case.
 * Whitespace inside a keyword matches any amount of whitespace, so "JUST IN" also matches "JUST  IN".
 * Returns undefined, meaning "match everything", when there are no keywords.
 */
export const buildKeywordPattern = (commaSeparatedKeywords: string): RegExp | undefined => {
  const alternatives = commaSeparatedKeywords
    .split(',')
    .map((keyword) => keyword.trim())
    .filter((keyword) => keyword.length > 0)
    .map((keyword) =>
      keyword
        .split(/\s+/)
        .map((word) => word.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&'))
        .join('\\s+'),
    );

  if (alternatives.length === 0) {
    return undefined;
  }

  return new RegExp('(?<![\\p{L}\\p{N}_])(?:' + alternatives.join('|') + ')(?![\\p{L}\\p{N}_])', 'iu');
};

export type BlueskyApiClientOptions = {
  /** Handle or DID of the account to follow. */
  actor: string;
  /** Comma separated, see buildKeywordPattern. */
  keywords: string;
  pollingIntervalSeconds: number;
  /** Look-back of the first successful poll. Defaults to pollingIntervalSeconds when undefined or negative. */
  catchUpIntervalSeconds?: number | undefined;
  /** Called once each time the account goes without a new post for SILENCE_ALERT_HOURS. */
  onSilence?: (message: string) => void;
  apiUrl?: string;
};

type PostSubscriber = (posts: BlueskyPost[]) => void;

const defaultApiUrl = 'https://public.api.bsky.app/xrpc/app.bsky.feed.getAuthorFeed';

// The Polymarket mirror normally posts at least every ~3 hours, longer gaps have been mirror outages.
const SILENCE_ALERT_HOURS = 6;

const sleep = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

export class BlueskyApiClient {
  private readonly actor: string;
  private readonly keywordPattern: RegExp | undefined;
  private readonly pollingIntervalMs: number;
  private readonly onSilence: ((message: string) => void) | undefined;
  private readonly apiUrl: string;
  private readonly subscribers = new Set<PostSubscriber>();
  private readonly seenPostUris = new Set<string>();
  private readonly maxSeenPostUris = 1000;
  // Plenty for a routine poll (the mirror posts at most ~6 times per 15 minutes). If the window has more posts,
  // the remaining pages use the API maximum to keep the number of requests low.
  private readonly firstPageSize = 25;
  private readonly nextPageSize = 100;
  private readonly maxPagesPerPoll = 10;
  private readonly requestTimeoutMs = 30000;
  // Backoff between attempts for retryable failures (network errors, 5xx). When throttled (429) the client waits for
  // the next poll instead, which covers the missed window as well.
  private readonly retryDelaysMs = [5000, 15000, 30000, 60000];
  // Overlap between consecutive windows, covers the ~30s response cache of the public API.
  // Duplicates are dropped via seenPostUris.
  private readonly windowOverlapMs = 2 * 60 * 1000;
  // Start of the next poll's window; only advances when a poll succeeds, so failed windows are retried.
  private nextSinceTimeMs: number;
  // Until a post has been seen, silence is measured from startup.
  private lastPostTimeMs = Date.now();
  private hasSeenAnyPost = false;
  private isSilenceReported = false;
  private pollTimer: NodeJS.Timeout | undefined;
  private isPolling = false;
  private isDisconnecting = false;

  constructor(options: BlueskyApiClientOptions) {
    this.actor = options.actor;
    this.keywordPattern = buildKeywordPattern(options.keywords);
    this.pollingIntervalMs = options.pollingIntervalSeconds * 1000;
    this.onSilence = options.onSilence;
    this.apiUrl = options.apiUrl ?? defaultApiUrl;
    const catchUpIntervalMs =
      options.catchUpIntervalSeconds === undefined || options.catchUpIntervalSeconds < 0
        ? this.pollingIntervalMs
        : options.catchUpIntervalSeconds * 1000;
    this.nextSinceTimeMs = Date.now() - catchUpIntervalMs;

    this.startPolling();
  }

  /** Handlers receive new posts that passed all filters, oldest first. */
  subscribePosts(handler: PostSubscriber): () => void {
    this.subscribers.add(handler);
    return () => {
      this.subscribers.delete(handler);
    };
  }

  disconnect(): void {
    this.isDisconnecting = true;
    clearInterval(this.pollTimer);
    this.pollTimer = undefined;
  }

  private startPolling(): void {
    const pollAndLogErrors = () => {
      this.poll().catch((error) => {
        console.error(new Date().toISOString() + ': Failed to poll Bluesky API.', error);
      });
    };

    pollAndLogErrors();
    this.pollTimer = setInterval(pollAndLogErrors, this.pollingIntervalMs);
  }

  private async poll(): Promise<void> {
    if (this.isDisconnecting || this.isPolling) {
      return;
    }

    this.isPolling = true;
    try {
      const pollStartTimeMs = Date.now();
      const items = await this.fetchItemsSince(this.nextSinceTimeMs);
      this.nextSinceTimeMs = pollStartTimeMs - this.windowOverlapMs;

      const newItems = items.filter((item) => this.markAsSeen(item.post.uri));
      const allowedItems = newItems.filter((item) => !isExcludedPost(item));
      const posts = allowedItems
        .map((item) => item.post)
        .filter((post) => this.keywordPattern?.test(post.record.text) ?? true)
        .sort((a, b) => Date.parse(a.indexedAt) - Date.parse(b.indexedAt));

      console.log(
        new Date().toISOString() +
          ': Bluesky poll found ' +
          newItems.length +
          ' new post(s), excluded ' +
          (newItems.length - allowedItems.length) +
          ' repost(s)/quote(s)/replies and ' +
          (allowedItems.length - posts.length) +
          ' without a keyword.',
      );

      if (posts.length > 0 && !this.isDisconnecting) {
        this.notifySubscribers(posts);
      }
    } finally {
      this.isPolling = false;
      // Also after failed polls, as the account disappearing makes every request fail.
      this.checkSilence();
    }
  }

  /** Fetches all feed items indexed since the given time, requesting more pages until one reaches past it. */
  private async fetchItemsSince(sinceTimeMs: number): Promise<BlueskyFeedItem[]> {
    const collected: BlueskyFeedItem[] = [];
    let cursor: string | undefined;

    for (let page = 1; page <= this.maxPagesPerPoll; page++) {
      const requestUrl = new URL(this.apiUrl);
      requestUrl.searchParams.set('actor', this.actor);
      requestUrl.searchParams.set('filter', FEED_FILTER);
      requestUrl.searchParams.set('limit', String(page === 1 ? this.firstPageSize : this.nextPageSize));
      if (cursor) {
        requestUrl.searchParams.set('cursor', cursor);
      }

      const body = await this.fetchPage(requestUrl);
      // Reposts carry the time of the original post, so they say nothing about the window.
      const ownItems = body.feed.filter((item) => item.reason === undefined);
      for (const item of ownItems) {
        this.trackLatestPost(Date.parse(item.post.indexedAt));
      }

      collected.push(...body.feed.filter((item) => Date.parse(item.post.indexedAt) >= sinceTimeMs));

      const reachedWindowStart = ownItems.some((item) => Date.parse(item.post.indexedAt) < sinceTimeMs);
      if (reachedWindowStart || !body.cursor) {
        return collected;
      }
      cursor = body.cursor;
    }

    console.warn('Bluesky poll stopped after ' + this.maxPagesPerPoll + ' pages, older posts were skipped.');
    return collected;
  }

  private async fetchPage(requestUrl: URL): Promise<BlueskyAuthorFeedResponse> {
    const maxAttempts = this.retryDelaysMs.length + 1;

    for (let attempt = 1; ; attempt++) {
      const attemptSuffix = attempt > 1 ? ' (attempt ' + attempt + '/' + maxAttempts + ')' : '';
      console.log(new Date().toISOString() + ': GET ' + requestUrl.toString() + attemptSuffix);

      let failureReason: string;
      let isRetryable = true;
      try {
        const response = await fetch(requestUrl, { signal: AbortSignal.timeout(this.requestTimeoutMs) });
        if (response.ok) {
          const body = (await response.json()) as Partial<BlueskyAuthorFeedResponse>;
          if (Array.isArray(body.feed)) {
            return body as BlueskyAuthorFeedResponse;
          }
          failureReason = 'a response without a feed';
        } else {
          const responseText = await response.text().catch(() => '');
          failureReason = 'status ' + response.status + ': ' + responseText.slice(0, 300);
          isRetryable = response.status >= 500;
        }
      } catch (error) {
        failureReason = 'network error: ' + (error instanceof Error ? error.message : String(error));
      }

      const retryDelayMs = this.retryDelaysMs[attempt - 1];
      if (!isRetryable || retryDelayMs === undefined || this.isDisconnecting) {
        throw new Error('Bluesky API request failed after ' + attempt + ' attempt(s) with ' + failureReason);
      }

      console.warn(
        new Date().toISOString() +
          ': Bluesky API request failed with ' +
          failureReason +
          '. Retrying in ' +
          retryDelayMs / 1000 +
          's.',
      );
      await sleep(retryDelayMs);
    }
  }

  /** Returns false if the post was already seen. */
  private markAsSeen(uri: string): boolean {
    if (this.seenPostUris.has(uri)) {
      return false;
    }

    this.seenPostUris.add(uri);
    if (this.seenPostUris.size > this.maxSeenPostUris) {
      // Sets iterate in insertion order, so the first entry is the oldest.
      for (const oldestUri of this.seenPostUris) {
        this.seenPostUris.delete(oldestUri);
        break;
      }
    }
    return true;
  }

  private trackLatestPost(postTimeMs: number): void {
    if (!this.hasSeenAnyPost || postTimeMs > this.lastPostTimeMs) {
      this.hasSeenAnyPost = true;
      this.lastPostTimeMs = postTimeMs;
    }
  }

  private checkSilence(): void {
    const silentHours = (Date.now() - this.lastPostTimeMs) / (60 * 60 * 1000);
    if (silentHours < SILENCE_ALERT_HOURS) {
      this.isSilenceReported = false;
      return;
    }

    if (this.isSilenceReported || this.isDisconnecting) {
      return;
    }

    this.isSilenceReported = true;
    const message =
      'No new Bluesky posts from ' + this.actor + ' for ' + silentHours.toFixed(1) + ' hours, the mirror may be down.';
    console.warn(message);
    this.onSilence?.(message);
  }

  private notifySubscribers(posts: BlueskyPost[]): void {
    for (const handler of this.subscribers) {
      try {
        handler(posts);
      } catch (error) {
        console.error('Post subscriber threw an error.', error);
      }
    }
  }
}
