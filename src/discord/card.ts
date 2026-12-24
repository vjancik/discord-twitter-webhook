import { mediaAddresses, type Media, type Post, type Source } from "../post.ts";
import { splitText } from "./split.ts";

/** The agreed layout. See docs/discord-message-format.md */

const COMPONENTS_V2 = 1 << 15;
const CONTAINER = 17;
const TEXT = 10;
const GALLERY = 12;

const MAX_TEXT = 4_000;
const MAX_QUOTE = 1_000;
const MAX_GALLERY_ITEMS = 10;
/** Links to media that can't be shown. Past this, the link to the post has to do */
const MAX_LINKS = 1_500;

const HEADING = "### ";
const SEPARATOR = "\n\n";
const CONTINUES = " · *continues in next card*";
const SITES: Record<Source, { view: string; repost: string }> = {
  twitter: { view: "View on X", repost: "reposted" },
  facebook: { view: "View on Facebook", repost: "shared" },
};

export type CardPart =
  { type: typeof TEXT; content: string } | { type: typeof GALLERY; items: { media: { url: string } }[] };
export type Card = ReturnType<typeof container>;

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

const displayName = ({ name, handle }: Post) => `**${escapeMarkdown(name ?? `@${handle}`)}**`;

function quoteBlock(quoted: Post): string {
  const text = truncate(escapeMarkdown(quoted.text), MAX_QUOTE);
  return [displayName(quoted), ...(text ? text.split("\n") : [])].map((line) => `> ${line}`).join("\n");
}

export function cardFooter(post: Post): string {
  const { view, repost } = SITES[post.source];
  const author = post.repostOf ? `${displayName(post)} ${repost} ${displayName(post.repostOf)}` : displayName(post);
  return `-# ${author} · <t:${post.createdAt}:R> · *[${view}](${(post.repostOf ?? post).url})*`;
}

/** Links to media that Discord couldn't load, or only in a lower quality. Videos and photos are numbered separately. */
function mediaLinks(media: Media[], attempts: number[]): string {
  const count = { photo: 0, video: 0 };
  const links = media.flatMap((item, i) => {
    const label = `${item.kind === "video" ? "Video" : "Photo"} #${++count[item.kind]}`;
    const attempt = attempts[i] ?? 0;
    const address = item.page ?? item.url;
    if (attempt >= mediaAddresses(item).length) return [`[${label}](${address})`];
    if (attempt > item.retries.length) return [`[${label} in full resolution](${address})`];
    return [];
  });
  let text = "";
  for (const link of links) {
    const longer = text ? `${text}, ${link}` : link;
    if (longer.length > MAX_LINKS) break;
    text = longer;
  }
  return text;
}

/** The most space that links to media can take up later. */
function reservedForLinks(media: Media[]): number {
  const longest = media.map(({ url, page }) => `, [Photo #99 in full resolution](${page ?? url})`.length);
  return Math.min(
    MAX_LINKS,
    longest.reduce((sum, length) => sum + length, 0),
  );
}

function container(components: CardPart[], accentColor?: number) {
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

type CardOptions = {
  accentColor?: number;
  /**
   * Counts the failed addresses of each media item, so it is also the index of the one to use.
   * Once all of them failed, a link takes the item's place.
   */
  attempts?: number[];
  /** Names of uploaded files to show instead of the media addresses */
  files?: string[];
};

/**
 * The cards for a post: one, or several if the text is too long. Media is on the first one, a quoted post on the last.
 * Where the text is cut doesn't depend on the options, so the first card can be replaced later.
 */
export function buildCards(post: Post, { accentColor, attempts = [], files }: CardOptions = {}): [Card, ...Card[]] {
  const shown = post.repostOf ?? post;
  const { media } = shown;
  const footer = cardFooter(post);
  const links = mediaLinks(media, attempts);

  const quote = shown.quoted ? quoteBlock(shown.quoted) : "";
  const body = escapeMarkdown(shown.text);
  const room = MAX_TEXT - footer.length;
  const parts = splitText(body && HEADING + body, (part) => {
    const available = room - (part === 0 ? reservedForLinks(media) : 0);
    return { more: available - CONTINUES.length, last: available - (quote ? quote.length + SEPARATOR.length : 0) };
  });
  if (quote) parts.push([parts.pop(), quote].filter(Boolean).join(SEPARATOR));

  const items = media.flatMap((item, i) => {
    const url = files ? files[i] && `attachment://${files[i]}` : mediaAddresses(item)[attempts[i] ?? 0];
    return url ? [{ media: { url } }] : [];
  });
  const galleries: CardPart[] = [];
  for (let i = 0; i < items.length; i += MAX_GALLERY_ITEMS) {
    galleries.push({ type: GALLERY, items: items.slice(i, i + MAX_GALLERY_ITEMS) });
  }

  const cards = parts.map((text, i) =>
    container(
      [
        // Discord rejects empty text
        ...(text ? [{ type: TEXT, content: text } as const] : []),
        ...(i === 0 ? galleries : []),
        ...(i === 0 && links ? [{ type: TEXT, content: links } as const] : []),
        { type: TEXT, content: i < parts.length - 1 ? footer + CONTINUES : footer },
      ],
      accentColor,
    ),
  );
  return cards as [Card, ...Card[]];
}
