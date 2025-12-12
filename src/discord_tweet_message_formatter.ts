import he from "he";
import { type DiscordEmbed, type DiscordMessagePayload } from "./discord_types.js";
import { type TwitterCardBindingValue, type TwitterTweet } from "./twitter_types.js";
import { POLYMARKET_TWITTER_ID } from "./util.js";

const MAX_EMBED_DESCRIPTION_LENGTH = 4096;

export class DiscordTweetMessageFormatter {
  static formatTweets(tweets: TwitterTweet[]): DiscordMessagePayload[] {
    return tweets.map((tweet) => this.buildMessage(tweet));
  }

  private static buildMessage(tweet: TwitterTweet): DiscordMessagePayload {
    const authorHandle = '@' + (tweet.author.userName || tweet.author.id === POLYMARKET_TWITTER_ID ? "Polymarket" : "N/A");
    // const formattedCreatedAt = this.formatCreatedAt(tweet.createdAt);
    const decodedText = he.decode(tweet.text);
    const embedDescription = this.truncateDescription(decodedText);
    const timestamp = this.toIsoTimestamp(tweet.createdAt);

    const imageUrls = this.extractImageUrls(tweet);
    const [primaryImage] = imageUrls;

    const primaryEmbed: DiscordEmbed = {
      description: embedDescription,
      author: {
        name: authorHandle,
      },
      // fields: [
      //   {
      //     name: "Created",
      //     value: formattedCreatedAt,
      //   },
      // ],
    };

    if (timestamp) {
      primaryEmbed.timestamp = timestamp;
    }

    if (primaryImage) {
      primaryEmbed.image = { url: primaryImage };
    }

    // const additionalImageEmbeds: DiscordEmbed[] = additionalImages.map((imageUrl) => ({
    //   image: { url: imageUrl },
    // }));

    return {
      // content: "New tweet from @" + authorHandle,
      embeds: [primaryEmbed /*, ...additionalImageEmbeds*/],
    };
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
      collect(media?.media_url_https ?? media?.media_url ?? media?.url);
    }

    const entitiesMedia = tweet.entities?.media ?? [];
    for (const media of entitiesMedia ?? []) {
      if (media?.type && media.type !== "photo") {
        continue;
      }
      collect(media?.media_url_https ?? media?.media_url ?? media?.url);
    }

    const bindingValues = [...(tweet.card?.binding_values ?? [])];
    bindingValues.sort((left, right) => this.getImageResolution(right) - this.getImageResolution(left));

    for (const binding of bindingValues) {
      const imageBinding = this.getImageUrlFromBinding(binding);
      collect(imageBinding);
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

