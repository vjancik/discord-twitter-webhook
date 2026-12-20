import dotenv from 'dotenv';
import { type } from 'arktype';

import { BlueskyApiClient } from './bluesky_api.js';
import { type BlueskyPost } from './bluesky_types.js';
import { DiscordBlueskyMessageFormatter } from './discord_bluesky_message_formatter.js';
import { DiscordTweetMessageFormatter } from './discord_tweet_message_formatter.js';
import { DiscordWebhookClient } from './discord_webhook_client.js';
import { TwitterApiClient } from './twitter_rest_api.js';
import { allowedTwitterIds, compareTweetIdsAscending } from './util.js';
import { type TwitterTweet, type TwitterTweetEvent } from './twitter_types.js';

dotenv.config();

const envSchema = type({
  DISCORD_WEBHOOK_URL: 'string',
  DISCORD_DEBUG_WEBHOOK_URL: 'string',
  POST_SOURCE: "'bluesky' | 'twitter'",
  POLLING_INTERVAL_SECONDS: 'string',
  CATCH_UP_INTERVAL_SECONDS: 'string | undefined',
});

const parsedEnv = envSchema({
  DISCORD_WEBHOOK_URL: process.env['DISCORD_WEBHOOK_URL'],
  DISCORD_DEBUG_WEBHOOK_URL: process.env['DISCORD_DEBUG_WEBHOOK_URL'],
  POST_SOURCE: process.env['POST_SOURCE'] || 'bluesky',
  POLLING_INTERVAL_SECONDS: process.env['POLLING_INTERVAL_SECONDS'],
  CATCH_UP_INTERVAL_SECONDS: process.env['CATCH_UP_INTERVAL_SECONDS'],
});

if (parsedEnv instanceof type.errors) {
  console.error('Invalid environment configuration.');
  console.error(parsedEnv.summary);
  process.exitCode = 1;
  throw new Error(parsedEnv.summary);
}

const pollingIntervalSeconds = Number(parsedEnv.POLLING_INTERVAL_SECONDS);
if (!Number.isFinite(pollingIntervalSeconds) || pollingIntervalSeconds <= 0) {
  const message = 'POLLING_INTERVAL_SECONDS must be a positive number.';
  console.error(message);
  process.exitCode = 1;
  throw new Error(message);
}

// Unset or empty falls back to the polling interval (negative values too, handled by the client).
const rawCatchUpInterval = parsedEnv.CATCH_UP_INTERVAL_SECONDS?.trim();
const catchUpIntervalSeconds = rawCatchUpInterval ? Number(rawCatchUpInterval) : undefined;
if (catchUpIntervalSeconds !== undefined && !Number.isFinite(catchUpIntervalSeconds)) {
  const message = 'CATCH_UP_INTERVAL_SECONDS must be a number when set.';
  console.error(message);
  process.exitCode = 1;
  throw new Error(message);
}

// Settings of the post sources are only required for the source in use.
const getRequiredEnv = (name: string): string => {
  const value = process.env[name];
  if (value === undefined) {
    const message = name + ' must be set when POST_SOURCE is ' + parsedEnv.POST_SOURCE + '.';
    console.error(message);
    process.exitCode = 1;
    throw new Error(message);
  }
  return value;
};

const {
  DISCORD_WEBHOOK_URL: webhookUrl,
  DISCORD_DEBUG_WEBHOOK_URL: debugWebhookUrl,
  POST_SOURCE: postSource,
} = parsedEnv;

const discordWebhookClient = new DiscordWebhookClient(webhookUrl);
const discordDebugWebhookClient = new DiscordWebhookClient(debugWebhookUrl);

// NOTE: Workarounds for two API bugs:
// - the API sometimes ignores `from:` and returns tweets from other authors
// - the API sometimes ignores `since_time` and resends old tweets
// The debug channel reports each separately; once a counter stays at 0 its check can be removed.
// Margin below since_time because createdAt is rounded to the minute.
const SINCE_TIME_MARGIN_MS = 2 * 60 * 1000;

type TweetRejectionReason = 'wrongAuthor' | 'olderThanWindow';

const getTweetRejectionReason = (tweet: TwitterTweet, sinceTimeSec: number): TweetRejectionReason | undefined => {
  if (!tweet?.author || !allowedTwitterIds.includes(tweet.author.id)) {
    return 'wrongAuthor';
  }

  const createdAtMs = new Date(tweet.createdAt).getTime();
  if (!(createdAtMs >= sinceTimeSec * 1000 - SINCE_TIME_MARGIN_MS)) {
    return 'olderThanWindow';
  }

  return undefined;
};

type PostSource = { disconnect: () => void };

const startTwitterSource = (): PostSource => {
  const twitterApiClient = new TwitterApiClient({
    apiKey: getRequiredEnv('TWITTER_POSTS_API'),
    searchQuery: getRequiredEnv('TWITTER_SEARCH_QUERY'),
    pollingIntervalSeconds,
    catchUpIntervalSeconds,
  });

  const unsubscribe = twitterApiClient.subscribeTweets((event: TwitterTweetEvent) => {
    const forwardTweets = async () => {
      // API order is roughly newest-first but not guaranteed, so sort oldest-first by snowflake ID.
      const tweets = [...event.tweets].sort(compareTweetIdsAscending);

      const validTweets: TwitterTweet[] = [];
      const rejectionCounts: Record<TweetRejectionReason, number> = { wrongAuthor: 0, olderThanWindow: 0 };
      for (const tweet of tweets) {
        const reason = getTweetRejectionReason(tweet, event.sinceTimeSec);
        if (reason) {
          rejectionCounts[reason]++;
        } else {
          validTweets.push(tweet);
        }
      }

      const formattedMessages = DiscordTweetMessageFormatter.formatTweets(validTweets);

      // if (formattedMessages.length === 0) {
      //   console.log('Received tweet event without tweets to forward.');
      //   return;
      // }

      const { wrongAuthor, olderThanWindow } = rejectionCounts;
      if (wrongAuthor + olderThanWindow !== 0) {
        const summary = 'wrong author: ' + wrongAuthor + ', older than window: ' + olderThanWindow;
        console.log('Filtered out ' + (wrongAuthor + olderThanWindow) + ' tweet(s) (' + summary + ').');
        await discordDebugWebhookClient.send({ content: '*API Bug: Filtered out tweets (' + summary + ').*' });
      }

      if (event.apiPageCount && event.apiPageCount >= 2) {
        const debugMsg = `*Event with multiple pages: ${event.apiPageCount} pages, total ${event.totalTweetCount} tweets, last page has ${event.lastPageTweetCount} tweets.*`;
        await discordDebugWebhookClient.send({ content: debugMsg });
      }

      for (const message of formattedMessages) {
        await discordWebhookClient.send(message);
      }

      console.log(
        'Forwarded ' +
        formattedMessages.length +
        ' formatted tweet message(s) to Discord at ' +
        new Date().toISOString() +
        '.',
      );
    };

    forwardTweets().catch((error) => {
      console.error('Failed to forward Twitter message.', error);
    });
  });

  return {
    disconnect: () => {
      unsubscribe();
      twitterApiClient.disconnect();
    },
  };
};

const startBlueskySource = (): PostSource => {
  const blueskyApiClient = new BlueskyApiClient({
    actor: getRequiredEnv('BLUESKY_ACTOR'),
    keywords: getRequiredEnv('BLUESKY_KEYWORDS'),
    pollingIntervalSeconds,
    catchUpIntervalSeconds,
    onSilence: (message) => {
      discordDebugWebhookClient.send({ content: '*' + message + '*' }).catch((error) => {
        console.error('Failed to send silence debug message.', error);
      });
    },
  });

  const forwardPosts = async (posts: BlueskyPost[]) => {
    let forwardedCount = 0;
    for (const post of posts) {
      try {
        await discordWebhookClient.send(DiscordBlueskyMessageFormatter.formatPost(post));
        forwardedCount++;
      } catch (error) {
        console.error('Failed to forward Bluesky post ' + post.uri + '.', error);
      }
    }

    console.log(
      new Date().toISOString() + ': Forwarded ' + forwardedCount + ' of ' + posts.length + ' Bluesky post(s) to Discord.',
    );
  };

  blueskyApiClient.subscribePosts((posts) => {
    forwardPosts(posts).catch((error) => {
      console.error('Failed to forward Bluesky posts.', error);
    });
  });

  return blueskyApiClient;
};

console.log('Starting ' + postSource + ' subscription.');
const activeSource = postSource === 'twitter' ? startTwitterSource() : startBlueskySource();

discordDebugWebhookClient.send({ content: '*Polymarket Bot started (source: ' + postSource + ').*' }).catch((error) => {
  console.error('Failed to send startup debug message.', error);
});

const handleShutdown = async (signal: NodeJS.Signals): Promise<void> => {
  console.log('Received ' + signal + '. Cleaning up and exiting.');
  activeSource.disconnect();
  try {
    await discordDebugWebhookClient.send({ content: `*Polymarket Bot stopped: Received ${signal}.*` });
  } catch (error) {
    console.error('Failed to send shutdown debug message.', error);
  }
  process.exit(0);
};

process.on('SIGINT', handleShutdown);
process.on('SIGTERM', handleShutdown);
