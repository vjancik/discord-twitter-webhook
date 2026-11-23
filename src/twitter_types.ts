export type TwitterApiEvent = {
  event_type?: string;
  timestamp?: number | string;
  tweets?: unknown;
  [key: string]: unknown;
};

export type TwitterTweetAuthor = {
  userName: string;
  name?: string;
  profilePicture?: string;
  id: string;
};

export type TwitterTweetMedia = {
  media_url_https?: string;
  media_url?: string;
  url?: string;
  type?: string;
  display_url?: string;
};

export type TwitterCardImageValue = {
  url?: string;
  width?: number;
  height?: number;
};

export type TwitterCardBindingValue = {
  key: string;
  value?: {
    image_value?: TwitterCardImageValue;
    string_value?: string;
  };
};

export type TwitterCard = {
  binding_values?: TwitterCardBindingValue[];
};

export type TwitterTweet = {
  id: string;
  url: string;
  text: string;
  createdAt: string;
  author: TwitterTweetAuthor;
  entities?: {
    media?: TwitterTweetMedia[];
  };
  extendedEntities?: {
    media?: TwitterTweetMedia[];
  };
  card?: TwitterCard;
};

export type TwitterTweetEvent = TwitterApiEvent & {
  event_type: "tweet";
  timestamp: number | string;
  tweets: TwitterTweet[];
  /** The since_time (unix seconds) sent with the search that produced these tweets. */
  sinceTimeSec: number;
  apiPageCount: number;
  lastPageTweetCount: number;
  totalTweetCount: number;
};
