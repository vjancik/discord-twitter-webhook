import dotenv from 'dotenv';
import { type } from 'arktype';

import { DiscordWebhookClient } from './discord_webhook_client.js';
import { TwitterApiClient } from './websocket_tweets.js';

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

const unsubscribe = twitterApiClient.subscribe((messageText: string) => {
  void (async () => {
    try {
      const formattedMessages = formatMessage(messageText);
      for (const message of formattedMessages) {
        await discordWebhookClient.send(message);
      }
      console.log('Forwarded message to Discord at ' + new Date().toISOString() + '.');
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

function formatMessage(messageText: string) {
  const parsedMessage = JSON.parse(messageText);
  const prefix = '```json\n';
  const suffix = '\n```';
  const messageLength = 2000 - prefix.length - suffix.length;
  const formattedMessage = JSON.stringify(parsedMessage, null, 2);
  const messageParts = [];
  for (let i = 0; i < Math.ceil(formattedMessage.length / messageLength); ++i) {
    messageParts.push(prefix + formattedMessage.slice(i * messageLength, (i + 1) * messageLength) + suffix);
  }
  return messageParts;
}
