import type { Media, Post } from "../post.ts";
import { objects, type Json } from "./json.ts";

/** The parts of a Facebook post that the bot reads. Anything can be missing. */
type Actor = { id: string; name: string; url?: string };
type Image = { uri?: string } | null;
export type VideoFiles = { browser_native_hd_url?: string | null; browser_native_sd_url?: string | null } | null;
type FacebookMedia = {
  __typename?: string;
  id?: string;
  /** Full size. Often lacks an address */
  viewer_image?: Image;
  photo_image?: Image;
  image?: Image;
  large_share_image?: Image;
  permalink_url?: string;
  videoDeliveryLegacyFields?: VideoFiles;
  /** Videos in albums keep their files here */
  video_grid_renderer?: { video?: { permalink_url?: string; videoDeliveryLegacyFields?: VideoFiles } } | null;
} | null;
type Attachment = {
  styles?: {
    attachment?: {
      media?: FacebookMedia;
      all_subattachments?: { nodes: { media?: FacebookMedia }[] };
      story_attachment_link_renderer?: { attachment?: { web_link?: { url?: string } } } | null;
    };
  } | null;
};
type Content = {
  actors?: Actor[];
  post_id?: string;
  wwwURL?: string;
  message?: { text?: string } | null;
  attachments?: Attachment[];
  attached_story?: Content | null;
};

/** What gets saved of a post: its content as Facebook returned it, without tracking data and player internals. */
export type RawStory = { post_id: string; creation_time: number; permalink_url: string; story: Content };

const NOISE = /tracking|^(__dr|__module|dash_|drm_|captions_url$|mobileUrl$)/;

function withoutNoise(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutNoise);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !NOISE.test(key))
      .map(([key, child]) => [key, withoutNoise(child)]),
  );
}

const isStory = (object: Json) => object.__typename === "Story" && !!object.comet_sections && !!object.post_id;

/** Finds the posts in an answer from Facebook. Posts shared inside another post stay part of it. */
export function findStories(answer: unknown): RawStory[] {
  return [...objects(answer, (object) => !isStory(object))].filter(isStory).map((node) => ({
    post_id: node.post_id as string,
    creation_time: node.creation_time as number,
    permalink_url: node.permalink_url as string,
    story: withoutNoise((node.comet_sections as { content?: { story?: unknown } }).content?.story) as Content,
  }));
}

const RETRIES = [1, 2, 3];

/** Facebook's media servers ignore unknown parameters, so these count as new addresses for Discord. */
export const withRetries = (url: string) => ({
  url,
  retries: RETRIES.map((n) => `${url}${url.includes("?") ? "&" : "?"}r=${n}`),
});

export function videoAddresses(files: VideoFiles | undefined): Pick<Media, "url" | "retries" | "smaller"> | undefined {
  const [best, ...smaller] = [files?.browser_native_hd_url, files?.browser_native_sd_url].filter((url) => !!url);
  return best ? { ...withRetries(best), smaller: smaller as string[] } : undefined;
}

function toMedia(media: FacebookMedia | undefined, link?: string): Media[] {
  if (!media) return [];
  const { id } = media;
  if (media.__typename === "Video") {
    const video = media.video_grid_renderer?.video;
    const addresses = videoAddresses(video?.videoDeliveryLegacyFields ?? media.videoDeliveryLegacyFields);
    const page = `https://www.facebook.com/reel/${id}/`;
    return addresses && id ? [{ kind: "video", ...addresses, id, page }] : [];
  }
  if (media.__typename === "Photo") {
    const full = media.viewer_image?.uri;
    const feed = (media.photo_image ?? media.image)?.uri;
    const url = full ?? feed;
    if (!url || !id) return [];
    const smaller = full && feed && feed !== full ? [feed] : [];
    const page = `https://www.facebook.com/photo.php?fbid=${id}`;
    return [{ kind: "photo", ...withRetries(url), smaller, id, page, ...(!full && { reduced: true }) }];
  }
  // The preview of a linked page
  const preview = media.large_share_image?.uri;
  return preview ? [{ kind: "photo", ...withRetries(preview), smaller: [], ...(link && { page: link }) }] : [];
}

/** The page that a link leads to, without Facebook's redirect and click ID. */
export function cleanLink(link: string): string {
  try {
    let url = new URL(link);
    if (/^lm?\.facebook\.com$/.test(url.hostname)) url = new URL(url.searchParams.get("u") ?? link);
    if (url.searchParams.has("fbclid")) url.searchParams.delete("fbclid");
    return url.href;
  } catch {
    return link;
  }
}

/** The page behind an attached link preview. Photos and videos have a link too, but only to Facebook itself. */
function previewLink(attachment: Attachment): string | undefined {
  const link = attachment.styles?.attachment?.story_attachment_link_renderer?.attachment?.web_link?.url;
  const url = link && cleanLink(link);
  return url && !/(^|\.)facebook\.com$/.test(URL.parse(url)?.hostname ?? "facebook.com") ? url : undefined;
}

function mentions(text: string, link: string): boolean {
  const { hostname, pathname } = new URL(link);
  return text.includes(hostname.replace(/^www\./, "") + pathname.replace(/\/$/, ""));
}

const NAME_IN_URL = /^https:\/\/www\.facebook\.com\/(?!profile\.php|people\/)([\w.-]+)\/?$/;

function toPost(story: Content, meta: { id: string; url: string; createdAt: number }): Post {
  const actor = story.actors?.[0];
  if (!actor?.id) throw new Error("The post has no author");
  const attachments = story.attachments ?? [];
  const text = story.message?.text?.trim() ?? "";
  const links = attachments.flatMap((a) => previewLink(a) ?? []).filter((link) => !mentions(text, link));
  const handle = actor.url?.match(NAME_IN_URL)?.[1];
  return {
    source: "facebook",
    ...meta,
    handle: handle ?? actor.id,
    ...(!handle && { name: actor.name }),
    authorId: actor.id,
    conversationId: meta.id,
    text: [text, ...links].filter(Boolean).join("\n\n"),
    media: attachments.flatMap((attachment) => {
      const { all_subattachments, media } = attachment.styles?.attachment ?? {};
      return all_subattachments
        ? all_subattachments.nodes.flatMap((node) => toMedia(node.media))
        : toMedia(media, previewLink(attachment));
    }),
    isQuote: false,
    isPinned: false,
  };
}

export function parseStory(raw: RawStory): Post {
  const { post_id, creation_time, permalink_url, story } = raw;
  if (!post_id || !creation_time || !permalink_url || !story) throw new Error("The post is incomplete");
  const post = toPost(story, { id: `facebook:${post_id}`, url: permalink_url, createdAt: creation_time });

  const shared = story.attached_story;
  if (!shared?.actors?.length) return post;
  // Facebook doesn't say when the original was made
  const original = toPost(shared, {
    id: `facebook:${shared.post_id}`,
    url: shared.wwwURL ?? permalink_url,
    createdAt: creation_time,
  });
  original.name = shared.actors[0]!.name;
  // Like on X: sharing with a comment makes a quote, without one it is a repost
  return post.text || post.media.length
    ? { ...post, isQuote: true, quoted: original }
    : { ...post, repostOf: original };
}
