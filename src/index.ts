import dotenv from 'dotenv';
import { type } from 'arktype';

import { DiscordTweetMessageFormatter } from './discord_tweet_message_formatter.js';
import { DiscordWebhookClient } from './discord_webhook_client.js';
import { TwitterApiClient } from './websocket_tweets.js';
import { type TwitterTweetEvent } from './twitter_types.js';

dotenv.config();

const envSchema = type({
  DISCORD_WEBHOOK_URL: 'string',
  TWITTER_POSTS_API: 'string',
});

const parsedEnv = envSchema({
  DISCORD_WEBHOOK_URL: process.env['DISCORD_WEBHOOK_URL'],
  TWITTER_POSTS_API: process.env['TWITTER_POSTS_API'],
});

if (parsedEnv instanceof type.errors) {
  console.error('Invalid environment configuration.');
  console.error(parsedEnv.summary);
  process.exitCode = 1;
  throw new Error(parsedEnv.summary);
}

const {
  DISCORD_WEBHOOK_URL: webhookUrl,
  TWITTER_POSTS_API: twitterApiKey,
} = parsedEnv;

const discordWebhookClient = new DiscordWebhookClient(webhookUrl);
const twitterApiClient = new TwitterApiClient({ apiKey: twitterApiKey });

console.log('Starting Twitter stream subscription.');

const unsubscribe = twitterApiClient.subscribeTweets((event: TwitterTweetEvent) => {
  void (async () => {
    try {
      const formattedMessages = DiscordTweetMessageFormatter.formatTweets(event.tweets.reverse());
      if (formattedMessages.length === 0) {
        console.log('Received tweet event without tweets to forward.');
        return;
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
    } catch (error) {
      console.error('Failed to forward Twitter message.', error);
    }
  })();
});

const handleShutdown = (signal: NodeJS.Signals): void => {
  console.log('Received ' + signal + '. Cleaning up and exiting.');
  unsubscribe();
  twitterApiClient.disconnect();
  process.exit(0);
};

process.on('SIGINT', handleShutdown);
process.on('SIGTERM', handleShutdown);
