export type DiscordEmbedField = {
  name: string;
  value: string;
  inline?: boolean;
};

export type DiscordEmbed = {
  title?: string;
  description?: string;
  url?: string;
  author?: {
    name: string;
    icon_url?: string;
  };
  fields?: DiscordEmbedField[];
  timestamp?: string;
  image?: {
    url: string;
  };
  video?: {
    url: string;
  };
};

export type DiscordMessagePayload = {
  content?: string;
  embeds?: DiscordEmbed[];
};
