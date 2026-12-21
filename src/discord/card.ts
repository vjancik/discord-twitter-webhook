import { mediaAddresses, type Media, type Post } from "../x/post.ts";

/** The agreed layout. See docs/discord-message-format.md */

const SUPPRESS_EMBEDS = 1 << 2;
const COMPONENTS_V2 = 1 << 15;
const CONTAINER = 17;
const TEXT = 10;
const GALLERY = 12;

const MAX_TEXT = 4_000;
const MAX_PLAIN_TEXT = 2_000;
const MAX_QUOTE = 1_000;
const MAX_GALLERY_ITEMS = 10;

export type CardPart =
  { type: typeof TEXT; content: string } | { type: typeof GALLERY; items: { media: { url: string } }[] };
export type Card = ReturnType<typeof buildCard>;

const escapeMarkdown = (s: string) =>
  s
    .split(/(https?:\/\/\S+)/)
    .map((part, i) => (i % 2 ? part : part.replace(/([\\*_~`|])/g, "\\$1")))
    .join("");

/** Shortens text, without leaving half an emoji or half an escape at the cut. */
function truncate(s: string, max: number): string {
  if (s.length <= max) return s;
  const cut = s
    .slice(0, Math.max(0, max - 1))
    .replace(/[\uD800-\uDBFF]$/, "")
    .replace(/\\+$/, "");
  return `${cut.trimEnd()}…`;
}

function quoteBlock(quoted: Post): string {
  const text = truncate(escapeMarkdown(quoted.text), MAX_QUOTE);
  return [`**@${escapeMarkdown(quoted.handle)}**`, ...(text ? text.split("\n") : [])]
    .map((line) => `> ${line}`)
    .join("\n");
}

/** The post's text, with the first paragraph as a heading. Empty for a post that is only media. */
export function cardText(post: Post, max = MAX_TEXT): string {
  const shown = post.repostOf ?? post;
  const quote = shown.quoted ? quoteBlock(shown.quoted) : "";
  const heading = "### ";
  const separator = "\n\n";
  const body = truncate(escapeMarkdown(shown.text), max - heading.length - separator.length - quote.length);
  return [body && heading + body, quote].filter(Boolean).join(separator);
}

export function cardFooter(post: Post): string {
  const name = (p: Post) => `**@${escapeMarkdown(p.handle)}**`;
  const source = post.repostOf ? `${name(post)} reposted ${name(post.repostOf)}` : name(post);
  return `-# ${source} · <t:${post.createdAt}:R> · *[View on X](${(post.repostOf ?? post).url})*`;
}

/** Links to media that Discord couldn't load, or only in a lower quality. Videos and photos are numbered separately. */
function mediaLinks(media: Media[], attempts: number[]): string {
  const count = { photo: 0, video: 0 };
  const links = media.flatMap((item, i) => {
    const label = `${item.kind === "video" ? "Video" : "Photo"} #${++count[item.kind]}`;
    const attempt = attempts[i] ?? 0;
    if (attempt >= mediaAddresses(item).length) return [`[${label}](${item.url})`];
    if (attempt > item.retries.length) return [`[${label} in full resolution](${item.url})`];
    return [];
  });
  return links.join(", ");
}

/**
 * `attempts` counts the failed addresses of each media item, so it is also the index of the one to use.
 * Once all of them failed, a link takes the item's place.
 */
export function buildCard(post: Post, accentColor?: number, attempts: number[] = []) {
  const { media } = post.repostOf ?? post;
  const footer = cardFooter(post);
  const links = mediaLinks(media, attempts);
  const text = cardText(post, MAX_TEXT - footer.length - links.length);
  const items = media.flatMap((item, i) => {
    const url = mediaAddresses(item)[attempts[i] ?? 0];
    return url ? [{ media: { url } }] : [];
  });
  const galleries: CardPart[] = [];
  for (let i = 0; i < items.length; i += MAX_GALLERY_ITEMS) {
    galleries.push({ type: GALLERY, items: items.slice(i, i + MAX_GALLERY_ITEMS) });
  }
  const components: CardPart[] = [
    // Discord rejects empty text
    ...(text ? [{ type: TEXT, content: text } as const] : []),
    ...galleries,
    ...(links ? [{ type: TEXT, content: links } as const] : []),
    { type: TEXT, content: footer },
  ];
  return {
    flags: COMPONENTS_V2,
    allowed_mentions: { parse: [] },
    components: [
      {
        type: CONTAINER,
        ...(accentColor !== undefined && { accent_color: accentColor }),
        components,
      },
    ],
  };
}

/**
 * The post as a plain message, only there to give the notification some text. `draftToCard` then replaces it.
 * Markdown is not escaped, since the backslashes could show up in the notification.
 */
export function buildDraft(post: Post) {
  const { text } = post.repostOf ?? post;
  return {
    content: truncate(text, MAX_PLAIN_TEXT) || `New post from @${post.handle}`,
    // Link previews arrive late, and could end up on the finished card
    flags: SUPPRESS_EMBEDS,
    allowed_mentions: { parse: [] },
  };
}

/** The edit that turns a draft into this card. Discord only accepts it if the plain text is cleared as well. */
export const draftToCard = (card: Card) => ({ ...card, content: null, embeds: [] });
