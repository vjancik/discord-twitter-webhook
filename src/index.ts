import dotenv from 'dotenv';
import { type } from 'arktype';

import { DiscordTweetMessageFormatter } from './discord_tweet_message_formatter.js';
import { DiscordWebhookClient } from './discord_webhook_client.js';
import { TwitterApiClient } from './twitter_rest_api.js';
import { allowedTwitterIds, splitArray } from './util.js';
import { type TwitterTweet, type TwitterTweetEvent } from './twitter_types.js';

dotenv.config();

const envSchema = type({
  DISCORD_WEBHOOK_URL: 'string',
  DISCORD_DEBUG_WEBHOOK_URL: 'string',
  TWITTER_POSTS_API: 'string',
  TWITTER_SEARCH_QUERY: 'string',
  POLLING_INTERVAL_SECONDS: 'string',
});

const parsedEnv = envSchema({
  DISCORD_WEBHOOK_URL: process.env['DISCORD_WEBHOOK_URL'],
  DISCORD_DEBUG_WEBHOOK_URL: process.env['DISCORD_DEBUG_WEBHOOK_URL'],
  TWITTER_POSTS_API: process.env['TWITTER_POSTS_API'],
  TWITTER_SEARCH_QUERY: process.env['TWITTER_SEARCH_QUERY'],
  POLLING_INTERVAL_SECONDS: process.env['POLLING_INTERVAL_SECONDS'],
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

const {
  DISCORD_WEBHOOK_URL: webhookUrl,
  DISCORD_DEBUG_WEBHOOK_URL: debugWebhookUrl,
  TWITTER_POSTS_API: twitterApiKey,
  TWITTER_SEARCH_QUERY: twitterSearchQuery,
} = parsedEnv;

const discordWebhookClient = new DiscordWebhookClient(webhookUrl);
const discordDebugWebhookClient = new DiscordWebhookClient(debugWebhookUrl);
const twitterApiClient = new TwitterApiClient({
  apiKey: twitterApiKey,
  searchQuery: twitterSearchQuery,
  pollingIntervalSeconds,
});

console.log('Starting Twitter REST subscription.');
discordDebugWebhookClient.send({ content: '*Polymarket Twitter Bot started.*' }).catch((error) => {
  console.error('Failed to send startup debug message.', error);
});

// NOTE: Temporary filter to only forward tweets from a specific author due to API bug.
// const TEMP_AUTHOR_FILTER = 'Polymarket';
// const TEMP_AUTHOR_ID_FILTER = '1261335549215989760';
// TODO: env variable
const TEMP_TIME_FILTER = 30 * 60 * 1000 // 30 minutes

const isValidTweet = (tweet: TwitterTweet): boolean => {
  if (!tweet) return false;
  
  const isTargetAuthor = allowedTwitterIds.includes(tweet.author.id);
  const isRecentEnough = new Date(tweet.createdAt).getTime() > Date.now() - TEMP_TIME_FILTER;

  return isTargetAuthor && isRecentEnough;
};

const unsubscribe = twitterApiClient.subscribeTweets((event: TwitterTweetEvent) => {
  const forwardTweets = async () => {
    const tweets = event.tweets.reverse();

    const [validTweets, invalidTweets] = splitArray(tweets, isValidTweet);

    const formattedMessages = DiscordTweetMessageFormatter.formatTweets(validTweets);

    // if (formattedMessages.length === 0) {
    //   console.log('Received tweet event without tweets to forward.');
    //   return;
    // }

    if (invalidTweets.length !== 0) {
      console.log('Filtered out ' + invalidTweets.length + ' tweet(s) that don\'t match the filter.');
      await discordDebugWebhookClient.send({ content: '*API Bug: Filtered out ' + invalidTweets.length + ' tweets.*' });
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

const handleShutdown = async (signal: NodeJS.Signals): Promise<void> => {
  console.log('Received ' + signal + '. Cleaning up and exiting.');
  unsubscribe();
  twitterApiClient.disconnect();
  try {
    await discordDebugWebhookClient.send({ content: `*Polymarket Twitter Bot stopped: Received ${signal}.*` });
  } catch (error) {
    console.error('Failed to send shutdown debug message.', error);
  }
  process.exit(0);
};

process.on('SIGINT', handleShutdown);
process.on('SIGTERM', handleShutdown);
