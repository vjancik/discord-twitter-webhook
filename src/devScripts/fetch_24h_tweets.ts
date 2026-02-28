import dotenv from 'dotenv';
import { type } from 'arktype';
import fs from 'fs/promises';
import path from 'path';
import { TwitterApiClient } from '../twitter_rest_api.js';
import { type TwitterTweetEvent } from '../twitter_types.js';

import { fileURLToPath } from 'url';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const envSchema = type({
  TWITTER_POSTS_API: 'string',
  TWITTER_SEARCH_QUERY: 'string',
});

const parsedEnv = envSchema({
  TWITTER_POSTS_API: process.env['TWITTER_POSTS_API'],
  TWITTER_SEARCH_QUERY: process.env['TWITTER_SEARCH_QUERY'],
});

if (parsedEnv instanceof type.errors) {
  console.error('Invalid environment configuration.');
  console.error(parsedEnv.summary);
  process.exitCode = 1;
  throw new Error(parsedEnv.summary);
}

const {
  TWITTER_POSTS_API: twitterApiKey,
  TWITTER_SEARCH_QUERY: twitterSearchQuery,
} = parsedEnv;

// 24 hours in seconds
const pollingIntervalSeconds = 24 * 60 * 60;

console.log('Starting Twitter API client to fetch tweets from the past 24 hours...');

const twitterApiClient = new TwitterApiClient({
  apiKey: twitterApiKey,
  searchQuery: twitterSearchQuery,
  pollingIntervalSeconds,
});

const unsubscribe = twitterApiClient.subscribeTweets(async (event: TwitterTweetEvent) => {
  console.log(`Received event with ${event.tweets.length} new tweets (total ${event.totalTweetCount} in page search).`);
  
  try {
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const filename = `tweets_24h_${timestamp}.json`;
    const targetDir = path.join(__dirname, 'tweets');
    const outputPath = path.join(targetDir, filename);
    
    await fs.mkdir(targetDir, { recursive: true });
    await fs.writeFile(outputPath, JSON.stringify(event, null, 2), 'utf-8');
    
    console.log(`Successfully dumped tweets to ${outputPath}`);
  } catch (error) {
    console.error('Failed to write tweets to file.', error);
  } finally {
    unsubscribe();
    twitterApiClient.disconnect();
    process.exit(0);
  }
});

const handleShutdown = (signal: NodeJS.Signals): void => {
  console.log(`Received ${signal}. Cleaning up and exiting.`);
  unsubscribe();
  twitterApiClient.disconnect();
  process.exit(0);
};

process.on('SIGINT', handleShutdown);
process.on('SIGTERM', handleShutdown);
