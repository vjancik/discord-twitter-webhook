import he from "he";
import { type DiscordEmbed, type DiscordMessagePayload } from "./discord_types.js";
import { repairMojibake } from "./text_encoding.js";
import { type TwitterCardBindingValue, type TwitterTweet } from "./twitter_types.js";
import { authorUserNameMap } from "./util.js";

const MAX_EMBED_DESCRIPTION_LENGTH = 4096;

export type SocialPostContent = {
  authorHandle: string;
  text: string;
  url: string;
  createdAt: string;
  imageUrls: string[];
  videoUrls: string[];
};

export class DiscordTweetMessageFormatter {
  static formatTweets(tweets: TwitterTweet[]): DiscordMessagePayload[] {
    return tweets.map((tweet) => this.buildMessage(tweet));
  }

  private static buildMessage(tweet: TwitterTweet): DiscordMessagePayload {
    const authorHandle = '@' + (tweet.author.userName || authorUserNameMap[tweet.author.id] || "N/A");
    
    let decodedText = this.decodeText(tweet);

    // Remove t.co URLs
    decodedText = decodedText.replace(/https?:\/\/t\.co\/\w+/g, '').trim();

    return this.buildPayload({
      authorHandle,
      text: decodedText,
      url: tweet.url,
      createdAt: tweet.createdAt,
      imageUrls: this.extractImageUrls(tweet),
      videoUrls: this.extractVideoUrls(tweet),
    });
  }

  /** Builds the message for a post of any source (X or Bluesky). */
  static buildPayload(post: SocialPostContent): DiscordMessagePayload {
    const { authorHandle, url, imageUrls, videoUrls } = post;
    let text = post.text;

    const mediaLinks: string[] = [];
    videoUrls.forEach((url, i) => {
      mediaLinks.push(`[Video #${i + 1}](${url})`);
    });
    
    if (imageUrls.length > 4) {
      for (let i = 4; i < imageUrls.length; i++) {
        mediaLinks.push(`[Image #${i + 1}](${imageUrls[i]})`);
      }
    }

    if (mediaLinks.length > 0) {
      text += '\n\n*' + mediaLinks.join(', ') + '*';
    }

    const embedDescription = this.truncateDescription(text);
    const timestamp = this.toIsoTimestamp(post.createdAt);

    const embeds: DiscordEmbed[] = [];
    const numImages = Math.min(imageUrls.length, 4);

    if (numImages > 0) {
      for (let i = 0; i < numImages; i++) {
        const embed: DiscordEmbed = {
          url,
          image: { url: imageUrls[i] as string },
        };
        
        // Only the primary embed gets the content fields
        if (i === 0) {
          embed.description = embedDescription;
          embed.author = { name: authorHandle };
          if (timestamp) {
            embed.timestamp = timestamp;
          }
        }
        embeds.push(embed);
      }
    } else {
      const embed: DiscordEmbed = {
        description: embedDescription,
        author: { name: authorHandle },
        url,
      };
      if (timestamp) {
        embed.timestamp = timestamp;
      }
      embeds.push(embed);
    }

    return {
      embeds: embeds,
    };
  }

  private static decodeText(tweet: TwitterTweet): string {
    // Repair after he.decode so mojibake delivered as numeric entities (&#226;&#128;&#153;) is caught too.
    const { text, repairedCount, hasReplacementChars } = repairMojibake(he.decode(tweet.text));

    if (repairedCount > 0 || hasReplacementChars) {
      console.warn(
        new Date().toISOString() +
          ": Malformed characters in tweet " +
          tweet.id +
          " (repaired " +
          repairedCount +
          " sequence(s)" +
          (hasReplacementChars ? ", unrepairable U+FFFD remaining" : "") +
          ").\n  Raw:      " +
          JSON.stringify(tweet.text) +
          "\n  Repaired: " +
          JSON.stringify(text),
      );
    }

    return text;
  }

  private static truncateDescription(text: string): string {
    if (text.length + 4 <= MAX_EMBED_DESCRIPTION_LENGTH) {
      return '### ' + text;
    }

    return '### ' + text.slice(0, MAX_EMBED_DESCRIPTION_LENGTH - 7) + '...';
  }

  // private static formatCreatedAt(createdAt: string): string {
  //   const createdDate = new Date(createdAt);
  //   if (Number.isNaN(createdDate.getTime())) {
  //     return "Unknown";
  //   }

  //   return createdDate.toUTCString();
  // }

  private static toIsoTimestamp(createdAt: string): string | undefined {
    const createdDate = new Date(createdAt);
    if (Number.isNaN(createdDate.getTime())) {
      return undefined;
    }

    return createdDate.toISOString();
  }

  private static extractImageUrls(tweet: TwitterTweet): string[] {
    const urls = new Set<string>();

    const collect = (value?: string) => {
      if (typeof value === "string" && value.startsWith("http")) {
        urls.add(value);
      }
    };

    const extendedMedia = tweet.extendedEntities?.media ?? [];
    for (const media of extendedMedia ?? []) {
      if (media?.type && media.type !== "photo") {
        continue;
      }
      if (media?.media_url_https) {
        collect(media?.media_url_https);
      }
      // collect(media?.media_url ?? media?.url);
    }

    // const entitiesMedia = tweet.entities?.media ?? [];
    // for (const media of entitiesMedia ?? []) {
    //   if (media?.type && media.type !== "photo") {
    //     continue;
    //   }
    //   collect(media?.media_url_https ?? media?.media_url ?? media?.url);
    // }

    const bindingValues = [...(tweet.card?.binding_values ?? [])];
    bindingValues.sort((left, right) => this.getImageResolution(right) - this.getImageResolution(left));

    for (const binding of bindingValues) {
      const imageBinding = this.getImageUrlFromBinding(binding);
      if (imageBinding) {
        collect(imageBinding);
        break;
      }
    }

    return Array.from(urls);
  }

  private static extractVideoUrls(tweet: TwitterTweet): string[] {
    const urls = new Set<string>();

    const collect = (value?: string) => {
      if (typeof value === "string") {
        urls.add(value.startsWith("http") ? value : `https://${value}`);
      }
    };

    const extendedMedia = tweet.extendedEntities?.media ?? [];
    for (const media of extendedMedia ?? []) {
      if (media?.type && media.type !== "video" && media.type !== "animated_gif") {
        continue;
      }
      if (media?.display_url) {
        collect(media?.display_url);
      }
    }

    return Array.from(urls);
  }

  private static getImageUrlFromBinding(binding: TwitterCardBindingValue): string | undefined {
    return binding.value?.image_value?.url;
  }

  private static getImageResolution(binding: TwitterCardBindingValue): number {
    const width = binding.value?.image_value?.width;
    const height = binding.value?.image_value?.height;

    if (typeof width !== "number" || typeof height !== "number") {
      return 0;
    }

    return width * height;
  }
}

