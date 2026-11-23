import { type TwitterTweet, type TwitterTweetEvent } from './twitter_types.js';

export type TwitterApiClientOptions = {
  apiKey: string;
  searchQuery: string;
  pollingIntervalSeconds: number;
  /** Look-back for since_time until the first successful poll. Defaults to pollingIntervalSeconds when undefined or negative. */
  catchUpIntervalSeconds?: number | undefined;
  apiUrl?: string;
};

type TweetSubscriber = (event: TwitterTweetEvent) => void;

type TwitterAdvancedSearchResponse = {
  tweets?: TwitterTweet[];
  has_next_page?: boolean;
  next_cursor?: string | null;
};

const defaultApiUrl = 'https://api.twitterapi.io/twitter/tweet/advanced_search';

const sleep = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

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
  // Backoff between attempts for retryable failures (network errors, 429, 5xx).
  private readonly retryDelaysMs = [5000, 15000, 30000, 60000];
  // Overlap between consecutive search windows to catch tweets indexed late; duplicates are dropped via seenTweetIds.
  private readonly windowOverlapSeconds = 60;
  // since_time for the next poll; only advances when a poll's first page succeeds, so failed windows are retried.
  private nextSinceTimeSec: number;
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
    const catchUpIntervalSeconds =
      options.catchUpIntervalSeconds === undefined || options.catchUpIntervalSeconds < 0
        ? this.pollingIntervalSeconds
        : Math.floor(options.catchUpIntervalSeconds);
    this.nextSinceTimeSec = Math.max(0, Math.floor(Date.now() / 1000) - catchUpIntervalSeconds);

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
      const pollStartTimeSec = Math.floor(Date.now() / 1000);
      const sinceTime = this.nextSinceTimeSec;
      // TODO: empty base queries should throw an error
      const query =
        this.searchQuery.length === 0
          ? 'since_time:' + sinceTime
          : this.searchQuery + ' since_time:' + sinceTime;

      // Throws only if the first page fails; later page failures are logged and the collected tweets returned.
      const { tweets, apiPageCount, lastPageTweetCount, totalTweetCount } = await this.fetchTweets(query);
      this.nextSinceTimeSec = Math.max(0, pollStartTimeSec - this.windowOverlapSeconds);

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
        sinceTimeSec: sinceTime,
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
      await sleep(remainingDelay);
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
    let firstPageTweetCount = 0;

    while (true) {
      const requestUrl = new URL(this.apiUrl);
      requestUrl.searchParams.set('query', query);
      requestUrl.searchParams.set('queryType', 'Latest');
      if (cursor) {
        requestUrl.searchParams.set('cursor', cursor);
      }

      let body: TwitterAdvancedSearchResponse;
      try {
        body = await this.fetchPage(requestUrl);
      } catch (error) {
        if (apiPageCount === 0) {
          throw error;
        }

        console.error(
          new Date().toISOString() +
            ': Failed to fetch page ' +
            (apiPageCount + 1) +
            ' of Twitter search, continuing with ' +
            collected.length +
            ' tweet(s) from previous page(s) (first page had ' +
            firstPageTweetCount +
            ').',
          error,
        );
        break;
      }

      apiPageCount++;

      const pageTweets = Array.isArray(body.tweets) ? body.tweets : [];
      lastPageTweetCount = pageTweets.length;
      if (apiPageCount === 1) {
        firstPageTweetCount = pageTweets.length;
      }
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

  private async fetchPage(requestUrl: URL): Promise<TwitterAdvancedSearchResponse> {
    const maxAttempts = this.retryDelaysMs.length + 1;

    for (let attempt = 1; ; attempt++) {
      await this.waitForRateLimit();

      const attemptSuffix = attempt > 1 ? ' (attempt ' + attempt + '/' + maxAttempts + ')' : '';
      console.log(new Date().toISOString() + ': GET ' + requestUrl.toString() + attemptSuffix);

      let response: Response | undefined;
      let failureReason = '';
      try {
        response = await fetch(requestUrl, {
          headers: {
            'X-API-Key': this.apiKey,
          },
        });
      } catch (error) {
        failureReason = 'network error: ' + (error instanceof Error ? error.message : String(error));
      }

      if (response) {
        if (response.ok) {
          return (await response.json()) as TwitterAdvancedSearchResponse;
        }

        const responseText = await response.text().catch(() => '');
        failureReason = 'status ' + response.status + (responseText ? ': ' + responseText.slice(0, 300) : '');

        const isRetryable = response.status === 429 || response.status >= 500;
        if (!isRetryable) {
          throw new Error('Twitter API request failed with ' + failureReason);
        }
      }

      const retryDelayMs = this.retryDelaysMs[attempt - 1];
      if (retryDelayMs === undefined || this.isDisconnecting) {
        throw new Error('Twitter API request failed after ' + attempt + ' attempt(s) with ' + failureReason);
      }

      console.warn(
        new Date().toISOString() +
          ': Twitter API request failed with ' +
          failureReason +
          '. Retrying in ' +
          retryDelayMs / 1000 +
          's.',
      );
      await sleep(retryDelayMs);
    }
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


