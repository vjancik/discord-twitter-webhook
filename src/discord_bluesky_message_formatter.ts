import { type BlueskyPost } from './bluesky_types.js';
import { DiscordTweetMessageFormatter } from './discord_tweet_message_formatter.js';
import { type DiscordMessagePayload } from './discord_types.js';

// How far the mirror's posts are behind the original tweets. Subtracted from the timestamps shown on Discord,
// unless the post links the original tweet, whose exact time is known from its ID. Set to 0 to show the mirror's time.
const MIRROR_DELAY_MINUTES = 5.5;

// The X mirror can't carry videos and attaches a link card to the original tweet instead.
const ORIGINAL_TWEET_PATTERN = /^https?:\/\/(?:www\.)?(?:x|twitter)\.com\/\w+\/status\/(\d+)/;
// Any other card pointing at X only has a generic X logo as its image.
const X_LINK_PATTERN = /^https?:\/\/(?:www\.)?(?:x|twitter)\.com(?:\/|$)/;
const T_CO_PATTERN = /^https?:\/\/t\.co\//;

// Tweet IDs are snowflakes: the bits above the lowest 22 are the milliseconds since this epoch.
const TWITTER_EPOCH_MS = 1288834974657n;

export class DiscordBlueskyMessageFormatter {
  static formatPost(post: BlueskyPost): DiscordMessagePayload {
    const postUrl = 'https://bsky.app/profile/' + post.author.handle + '/post/' + post.uri.split('/').at(-1);

    return DiscordTweetMessageFormatter.buildPayload({
      authorHandle: '@' + (post.author.displayName || post.author.handle),
      text: this.removeLinks(post),
      url: postUrl,
      createdAt: this.getOriginalTime(post),
      ...this.extractMedia(post, postUrl),
    });
  }

  /** Time of the original tweet: exact if the post links it, otherwise estimated from the time of the mirror post. */
  private static getOriginalTime(post: BlueskyPost): string {
    const tweetId = post.embed?.external?.uri.match(ORIGINAL_TWEET_PATTERN)?.[1];
    const timeMs = tweetId
      ? Number((BigInt(tweetId) >> 22n) + TWITTER_EPOCH_MS)
      : Date.parse(post.record.createdAt) - MIRROR_DELAY_MINUTES * 60 * 1000;

    return new Date(timeMs).toISOString();
  }

  private static extractMedia(post: BlueskyPost, postUrl: string): { imageUrls: string[]; videoUrls: string[] } {
    const embed = post.embed;
    const card = embed?.external;

    switch (embed?.$type) {
      case undefined:
        return { imageUrls: [], videoUrls: [] };
      case 'app.bsky.embed.images#view':
        return { imageUrls: (embed.images ?? []).map((image) => image.fullsize), videoUrls: [] };
      case 'app.bsky.embed.video#view':
        // Bluesky only exposes an HLS playlist, so link the post, which has a player.
        return { imageUrls: [], videoUrls: [postUrl] };
      case 'app.bsky.embed.external#view':
        if (card && ORIGINAL_TWEET_PATTERN.test(card.uri)) {
          return { imageUrls: [], videoUrls: [card.uri] };
        }
        return { imageUrls: card?.thumb && !X_LINK_PATTERN.test(card.uri) ? [card.thumb] : [], videoUrls: [] };
      default:
        console.warn('Ignoring unsupported embed ' + embed?.$type + ' in ' + postUrl);
        return { imageUrls: [], videoUrls: [] };
    }
  }

  /**
   * Removes t.co links and lines consisting only of a link, which the mirror appends as "🔗 polymarket.com/r/...".
   * Other links within a sentence are kept.
   */
  private static removeLinks(post: BlueskyPost): string {
    const textBytes = Buffer.from(post.record.text, 'utf8');
    const links: { uri: string; label: string }[] = [];
    let textWithPlaceholders = '';
    let position = 0;

    const facets = [...(post.record.facets ?? [])].sort((a, b) => a.index.byteStart - b.index.byteStart);
    for (const { index, features } of facets) {
      const uri = features.find((feature) => feature.$type === 'app.bsky.richtext.facet#link')?.uri;
      if (!uri || index.byteStart < position) {
        continue;
      }

      textWithPlaceholders += textBytes.toString('utf8', position, index.byteStart) + '\0' + links.length + '\0';
      links.push({ uri, label: textBytes.toString('utf8', index.byteStart, index.byteEnd) });
      position = index.byteEnd;
    }
    textWithPlaceholders += textBytes.toString('utf8', position);

    const placeholderPattern = /\0(\d+)\0/g;
    return textWithPlaceholders
      .split('\n')
      .filter((line) => {
        const lineWithoutLinks = line.replace(placeholderPattern, '');
        return lineWithoutLinks === line || /[\p{L}\p{N}]/u.test(lineWithoutLinks);
      })
      .join('\n')
      .replace(placeholderPattern, (_, linkIndex: string) => {
        const link = links[Number(linkIndex)];
        return !link || T_CO_PATTERN.test(link.uri) ? '' : link.label;
      })
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }
}
