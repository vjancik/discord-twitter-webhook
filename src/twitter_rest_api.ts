import { type TwitterTweet, type TwitterTweetEvent } from './twitter_types.js';

export type TwitterApiClientOptions = {
  apiKey: string;
  searchQuery: string;
  pollingIntervalSeconds: number;
  apiUrl?: string;
};

type TweetSubscriber = (event: TwitterTweetEvent) => void;

type TwitterAdvancedSearchResponse = {
  tweets?: TwitterTweet[];
  has_next_page?: boolean;
  next_cursor?: string | null;
};

const defaultApiUrl = 'https://api.twitterapi.io/twitter/tweet/advanced_search';

export class TwitterApiClient {
  private readonly apiKey: string;
  private readonly searchQuery: string;
  private readonly pollingIntervalSeconds: number;
  private readonly pollingIntervalMs: number;
  private readonly apiUrl: string;
  private readonly subscribers = new Set<TweetSubscriber>();
  private readonly seenTweetIds = new Set<string>();
  private readonly seenTweetOrder: string[] = [];
  private readonly maxSeenTweetIds = 100;
  private readonly minimumRequestIntervalMs = 10000;
  private static maxObservedTweetsPerPage = 0;
  private pollTimer: NodeJS.Timeout | undefined;
  private lastRequestTimeMs = 0;
  private isPolling = false;
  private isDisconnecting = false;

  constructor(options: TwitterApiClientOptions) {
    this.apiKey = options.apiKey;
    this.searchQuery = options.searchQuery.trim();
    this.pollingIntervalSeconds = Math.max(1, Math.floor(options.pollingIntervalSeconds));
    this.pollingIntervalMs = this.pollingIntervalSeconds * 1000;
    this.apiUrl = options.apiUrl ?? defaultApiUrl;

    this.startPolling();
  }

  subscribeTweets(handler: TweetSubscriber): () => void {
    this.subscribers.add(handler);
    return () => {
      this.subscribers.delete(handler);
    };
  }

  disconnect(): void {
    this.isDisconnecting = true;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
  }

  private startPolling(): void {
    this.poll().catch((error) => {
      console.error('Failed to poll Twitter API.', error);
    });

    this.pollTimer = setInterval(() => {
      this.poll().catch((error) => {
        console.error('Failed to poll Twitter API.', error);
      });
    }, this.pollingIntervalMs);
  }

  private async poll(): Promise<void> {
    if (this.isDisconnecting || this.isPolling) {
      return;
    }

    this.isPolling = true;
    try {
      const sinceTime = Math.max(0, Math.floor(Date.now() / 1000) - this.pollingIntervalSeconds);
      // TODO: empty base queries should throw an error
      const query =
        this.searchQuery.length === 0
          ? 'since_time:' + sinceTime
          : this.searchQuery + ' since_time:' + sinceTime;

      const { tweets, apiPageCount, lastPageTweetCount, totalTweetCount } = await this.fetchTweets(query);
      if (tweets.length === 0) {
        return;
      }

      const newTweets = this.filterNewTweets(tweets);
      if (newTweets.length === 0) {
        return;
      }

      const event: TwitterTweetEvent = {
        event_type: 'tweet',
        timestamp: Date.now(),
        tweets: newTweets,
        apiPageCount,
        lastPageTweetCount,
        totalTweetCount,
      };

      this.notifyTweetSubscribers(event);
    } finally {
      this.isPolling = false;
    }
  }

  private async waitForRateLimit(): Promise<void> {
    if (this.lastRequestTimeMs === 0) {
      this.lastRequestTimeMs = Date.now();
      return;
    }

    const now = Date.now();
    const elapsed = now - this.lastRequestTimeMs;
    const remainingDelay = this.minimumRequestIntervalMs - elapsed;

    if (remainingDelay > 0) {
      await new Promise((resolve) => {
        setTimeout(resolve, remainingDelay);
      });
    }

    this.lastRequestTimeMs = Date.now();
  }

  private async fetchTweets(query: string): Promise<{
    tweets: TwitterTweet[];
    apiPageCount: number;
    lastPageTweetCount: number;
    totalTweetCount: number;
  }> {
    const collected: TwitterTweet[] = [];
    let cursor: string | undefined;
    let apiPageCount = 0;
    let lastPageTweetCount = 0;

    while (true) {
      const requestUrl = new URL(this.apiUrl);
      requestUrl.searchParams.set('query', query);
      requestUrl.searchParams.set('queryType', 'Latest');
      if (cursor) {
        requestUrl.searchParams.set('cursor', cursor);
      }

      await this.waitForRateLimit();

      const requestUrlString = requestUrl.toString();
      console.log(new Date().toISOString() + ': GET ' + requestUrlString);

      const response = await fetch(requestUrl, {
        headers: {
          'X-API-Key': this.apiKey,
        },
      });

      if (response.status === 429) {
        console.warn(new Date().toISOString() + ': Received 429 from Twitter API.');
      }

      if (!response.ok) {
        throw new Error('Twitter API request failed with status ' + response.status);
      }

      const body = (await response.json()) as TwitterAdvancedSearchResponse;
      apiPageCount++;

      const pageTweets = Array.isArray(body.tweets) ? body.tweets : [];
      lastPageTweetCount = pageTweets.length;
      collected.push(...pageTweets);

      const hasNextPage =
        Boolean(body.has_next_page) &&
        typeof body.next_cursor === 'string' &&
        body.next_cursor !== '' &&
        pageTweets.length > TwitterApiClient.maxObservedTweetsPerPage;

      if (pageTweets.length > TwitterApiClient.maxObservedTweetsPerPage) {
        TwitterApiClient.maxObservedTweetsPerPage = pageTweets.length;
      }

      if (hasNextPage && body.next_cursor) {
        cursor = body.next_cursor;
        continue;
      }

      break;
    }

    return {
      tweets: collected,
      apiPageCount,
      lastPageTweetCount,
      totalTweetCount: collected.length,
    };
  }

  private filterNewTweets(tweets: TwitterTweet[]): TwitterTweet[] {
    const freshTweets: TwitterTweet[] = [];

    for (const tweet of tweets) {
      const tweetId = tweet.id;
      if (!tweetId || this.seenTweetIds.has(tweetId)) {
        continue;
      }

      this.seenTweetIds.add(tweetId);
      this.seenTweetOrder.push(tweetId);
      freshTweets.push(tweet);

      if (this.seenTweetOrder.length > this.maxSeenTweetIds) {
        const oldestTweetId = this.seenTweetOrder.shift();
        if (oldestTweetId) {
          this.seenTweetIds.delete(oldestTweetId);
        }
      }
    }

    return freshTweets;
  }

  private notifyTweetSubscribers(event: TwitterTweetEvent): void {
    for (const handler of this.subscribers) {
      try {
        handler(event);
      } catch (error) {
        console.error('Tweet subscriber threw an error.', error);
      }
    }
  }
}


