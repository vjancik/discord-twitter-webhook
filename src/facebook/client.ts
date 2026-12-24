import { randomBytes } from "node:crypto";
import type { Logger } from "../logger.ts";
import type { Media, Post, PostSource, RawPost, TimelinePage } from "../post.ts";
import { backoff, formatDuration, sleep as realSleep, type Sleep } from "../util.ts";
import { DOC_ID, DOC_ID_FILES, findDocId, QUERY_NAME } from "./doc-id.ts";
import { objects, pageObjects, type Json } from "./json.ts";
import { findStories, parseStory, videoAddresses, withRetries, type RawStory, type VideoFiles } from "./post.ts";

type Options = {
  log: Logger;
  signal?: AbortSignal;
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  sleep?: Sleep;
  now?: () => number;
};

const SITE = "https://www.facebook.com";
const ATTEMPTS = 3;
const TIMEOUT = 30_000;
const PAUSE_BETWEEN_REQUESTS = 3_000;
const RATE_LIMIT_PAUSE = 30 * 60_000;
/** Addresses that stop working within this time are looked up again before sending. */
const EXPIRY_MARGIN = 12 * 3_600_000;

const BROWSER = {
  "user-agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36",
  "accept-language": "en-US,en;q=0.9",
};
/** Facebook refuses requests that lack what a browser would send along. */
const PAGE_HEADERS = {
  ...BROWSER,
  accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
  "sec-fetch-dest": "document",
  "sec-fetch-mode": "navigate",
  "sec-fetch-site": "none",
  "sec-fetch-user": "?1",
  "upgrade-insecure-requests": "1",
};
const QUERY_HEADERS = {
  ...BROWSER,
  origin: SITE,
  "sec-fetch-dest": "empty",
  "sec-fetch-mode": "cors",
  "sec-fetch-site": "same-origin",
};

/**
 * Feature switches of Facebook's website, with the values it uses itself for visitors who aren't logged in.
 * The query fails if one that it needs is missing, and ignores those it doesn't know.
 */
const SWITCHES = Object.fromEntries(
  Object.entries({
    GHLShouldChangeAdIdFieldName: false,
    GHLShouldChangeSponsoredDataFieldName: false,
    CometFeedStory_enable_reactor_facepile: false,
    CometFeedStory_enable_social_bubbles: false,
    CometFeedStory_enable_post_permalink_white_space_click: false,
    CometUFICommentActionLinksRewriteEnabled: false,
    IsWorkUser: false,
    CometUFICommentAvatarStickerAnimatedImage: false,
    CometUFICommentActionLinkStableIDs: false,
    ShowWorkplaceAgentAttribution: false,
    TestPilotShouldIncludeDemoAdUseCase: false,
    FBReels_deprecate_short_form_video_context_gk: false,
    CometUFI_dedicated_comment_routable_dialog_gk: true,
    FBReels_enable_view_dubbed_audio_type_gk: false,
    CometFeedShareMedia_shouldPrefetchShareImage: false,
    CometImmersivePhotoCanUserDisable3DMotion: false,
    WorkCometIsEmployeeGKProvider: false,
    IsMergQAPolls: false,
    FBReelsMediaFooter_comet_enable_reels_ads_gk: true,
    CometUFIReactionsEnableShortName: false,
    CometUFICommentAutoTranslationType: "AUTO_TRANSLATE",
    GeminiUFISaveToKnowledgeHubGK: false,
    CometUFIShareActionMigration: false,
    CometUFISingleLineUFI: true,
    relay_provider_comet_ufi_ssr_seo_defer: true,
    FBReelsIFUTileContent_reelsIFUPlayOnHover: false,
    GroupsCometGYSJFeedItemHeight: 150,
    StoriesShouldEnablePhotosensitiveContentWarning: true,
    ShouldEnableBakedInTextStories: false,
    StoriesShouldIncludeFbNotes: false,
  }).map(([name, value]) => [`__relay_internal__pv__${name}relayprovider`, value]),
);

export class FacebookRateLimitError extends Error {
  override name = "FacebookRateLimitError";
}
/** Facebook no longer accepts the query. Asking again won't help, a new doc_id might. */
export class OutdatedQueryError extends Error {
  override name = "OutdatedQueryError";
}
class LoginRequiredError extends Error {
  override name = "LoginRequiredError";
}
class HttpError extends Error {
  constructor(readonly status: number) {
    super(`Facebook answered ${status}`);
  }
}

/** Reads public Facebook profiles and pages without an account, the way the website does for visitors. */
export class FacebookSource implements PostSource {
  /** Facebook returns 3 posts at a time, so this is about 90 posts */
  readonly maxPages = 30;
  /** What visitors get to see varies. A post that was there can be missing for a while */
  readonly lateBy = 24 * 3_600;

  #log: Logger;
  #signal?: AbortSignal;
  #fetch: NonNullable<Options["fetch"]>;
  #sleep: Sleep;
  #now: () => number;
  #blockedUntil = 0;
  #nextRequestAt = 0;
  #docId = DOC_ID;
  #needsAttention = false;

  constructor(options: Options) {
    this.#log = options.log;
    this.#signal = options.signal;
    this.#fetch = options.fetch ?? fetch;
    this.#sleep = options.sleep ?? realSleep;
    this.#now = options.now ?? Date.now;
  }

  async resolveUserId(handle: string): Promise<string> {
    if (/^\d+$/.test(handle)) return handle;
    const html = await this.#page(`${SITE}/${handle}`);
    const id = html.match(/"fb:\/\/profile\/(\d+)"/)?.[1] ?? html.match(/"userID":"(\d{2,})"/)?.[1];
    if (!id) throw new Error(`Facebook shows no public profile or page named ${handle}`);
    return id;
  }

  async fetchPage(userId: string, cursor?: string): Promise<TimelinePage> {
    try {
      const page = await this.#timeline(this.#docId, userId, cursor);
      this.#needsAttention = false;
      return page;
    } catch (error) {
      if (!(error instanceof OutdatedQueryError)) throw error;
      return await this.#repair(error, userId, cursor);
    }
  }

  parse(raw: RawPost): Post {
    return parseStory(raw as RawStory);
  }

  async prepare(post: Post, log: Logger): Promise<Post> {
    const shown = post.repostOf ?? post;
    const media: Media[] = [];
    for (const item of shown.media) media.push(await this.#refresh(item, log));
    return post.repostOf ? { ...post, repostOf: { ...post.repostOf, media } } : { ...post, media };
  }

  /** The feed only has a reduced size of most photos, and all addresses expire after some days. */
  async #refresh(item: Media, log: Logger): Promise<Media> {
    if (!item.id || !item.page || (!item.reduced && !this.#expiresSoon(item.url))) return item;
    try {
      const html = await this.#page(item.page);
      if (item.kind === "video") {
        for (const object of pageObjects(html)) {
          if (object.id !== item.id) continue;
          const addresses = videoAddresses(object.videoDeliveryLegacyFields as VideoFiles | undefined);
          if (addresses) return { ...item, ...addresses };
        }
      } else {
        for (const { currMedia } of pageObjects(html)) {
          const photo = currMedia as { id?: string; image?: { uri?: string } } | undefined;
          if (photo?.id !== item.id || !photo.image?.uri) continue;
          const smaller = [...(item.reduced ? [item.url] : []), ...item.smaller];
          return { ...item, ...withRetries(photo.image.uri), smaller, reduced: false };
        }
      }
      throw new Error("The page has no address for it");
    } catch (err) {
      if (!this.#signal?.aborted) {
        log.warn({ err, page: item.page }, `Could not look up a ${item.kind}, using the address from the feed`);
      }
      return item;
    }
  }

  #expiresSoon(url: string): boolean {
    const expiry = URL.parse(url)?.searchParams.get("oe");
    // Previews of linked pages have no expiry date
    return !!expiry && Number.parseInt(expiry, 16) * 1000 < this.#now() + EXPIRY_MARGIN;
  }

  /** Looks for a newer doc_id where this one came from, and keeps it if it works. */
  async #repair(cause: OutdatedQueryError, userId: string, cursor?: string): Promise<TimelinePage> {
    let docId: string | undefined;
    try {
      docId = await this.#lookUpDocId();
      if (!docId) throw new Error("No doc_id found in RSSHub's code");
      if (docId === this.#docId) throw new Error("RSSHub still has the same doc_id");
      const page = await this.#timeline(docId, userId, cursor);
      this.#log.info({ notify: true, old: this.#docId, new: docId }, "Facebook retired a doc_id, found the new one");
      this.#docId = docId;
      this.#needsAttention = false;
      return page;
    } catch (err) {
      // Says nothing about the new number, so the next poll can try it again
      if (this.#signal?.aborted || err instanceof FacebookRateLimitError) throw err;
      if (!this.#needsAttention) {
        this.#needsAttention = true;
        this.#log.error(
          { err, facebook: cause.message, query: QUERY_NAME, docId: this.#docId, tried: docId, files: DOC_ID_FILES },
          "Facebook posts can't be fetched and repairing the doc_id failed, this needs a manual look",
        );
      }
      throw cause;
    }
  }

  async #lookUpDocId(): Promise<string | undefined> {
    for (const file of DOC_ID_FILES) {
      const response = await this.#fetch(file, { signal: AbortSignal.timeout(TIMEOUT) });
      const id = response.ok ? findDocId(await response.text()) : undefined;
      if (id) return id;
    }
  }

  async #timeline(docId: string, userId: string, cursor?: string): Promise<TimelinePage> {
    const lsd = randomBytes(16).toString("base64url");
    const text = await this.#request(`${SITE}/api/graphql/`, {
      method: "POST",
      redirect: "manual",
      headers: { ...QUERY_HEADERS, "x-fb-lsd": lsd },
      body: new URLSearchParams({
        lsd,
        // A checksum that the website derives from the token
        jazoest: `2${[...lsd].reduce((sum, char) => sum + char.charCodeAt(0), 0)}`,
        fb_api_req_friendly_name: QUERY_NAME,
        doc_id: docId,
        variables: JSON.stringify({
          ...SWITCHES,
          id: userId,
          cursor: cursor ?? null,
          count: 3,
          feedLocation: "TIMELINE",
          feedbackSource: 0,
          omitPinnedPost: true,
          privacySelectorRenderLocation: "COMET_STREAM",
          renderLocation: "timeline",
          run_with_continuation_key: false,
          scale: 1,
          stream_count: 1,
          useDefaultActor: false,
        }),
      }),
    });
    const lines = parseLines(text);
    this.#throwIfRefused(lines);

    const posts = findStories(lines);
    if (!cursor && posts.length === 0) throw new Error("Facebook returned an empty timeline");
    const info = findPageInfo(lines);
    // Without this, a post that failed to load could pass for the end of the timeline
    if (!info) throw new Error("Facebook's answer ends early");
    return { posts, next: (info.has_next_page && info.end_cursor) || undefined };
  }

  /** Facebook reports errors with status 200. */
  #throwIfRefused(lines: Json[]): void {
    const errors = lines.flatMap((line) => (line.errors as { message?: string }[] | undefined) ?? []);
    const message = errors.map((error) => error.message).join("; ") || (lines[0]?.errorSummary as string | undefined);
    if (!message) return;
    if (/rate limit/i.test(message)) this.#pause();
    if (/document .*not found|variable_value/i.test(message)) throw new OutdatedQueryError(message);
    // Parts of an answer can fail, such as a comment. Only a missing timeline matters
    if (!lines.some((line) => line.data)) throw new Error(`Facebook refused: ${message}`);
  }

  async #page(url: string): Promise<string> {
    return await this.#request(url, { headers: PAGE_HEADERS });
  }

  #pause(): never {
    this.#blockedUntil = this.#now() + RATE_LIMIT_PAUSE;
    throw new FacebookRateLimitError(`Facebook rate limit reached, pausing for ${formatDuration(RATE_LIMIT_PAUSE)}`);
  }

  /** Spaces requests out, retries temporary failures, and stops all requests while Facebook is rate limiting. */
  async #request(url: string, init: RequestInit): Promise<string> {
    for (let attempt = 0; ; attempt++) {
      const blockedFor = this.#blockedUntil - this.#now();
      if (blockedFor > 0) {
        throw new FacebookRateLimitError(
          `Not sent: Facebook is rate limiting for another ${formatDuration(blockedFor)}`,
        );
      }
      // Reserved right away, since polling and sending can both be waiting here
      const wait = this.#nextRequestAt - this.#now();
      this.#nextRequestAt = Math.max(this.#nextRequestAt, this.#now()) + PAUSE_BETWEEN_REQUESTS;
      if (wait > 0) await this.#sleep(wait, this.#signal);
      this.#signal?.throwIfAborted();

      try {
        const response = await this.#fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT) });
        if (response.status === 429) this.#pause();
        if (!response.ok) throw new HttpError(response.status);
        if (/\/(login|checkpoint)\b/.test(URL.parse(response.url)?.pathname ?? "")) {
          throw new LoginRequiredError("Facebook asks for a login");
        }
        return await response.text();
      } catch (error) {
        const refused = error instanceof HttpError && error.status < 500;
        const final = refused || error instanceof FacebookRateLimitError || error instanceof LoginRequiredError;
        if (final || attempt + 1 >= ATTEMPTS) throw error;
        const retryIn = backoff(attempt, 2_000);
        this.#log.debug({ err: error, attempt: attempt + 1, retryIn }, "Request to Facebook failed, retrying");
        await this.#sleep(retryIn, this.#signal);
      }
    }
  }
}

/** The answer comes as several JSON documents, one per line. */
function parseLines(text: string): Json[] {
  try {
    return text
      .replace(/^for \(;;\);/, "")
      .split("\n")
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line) as Json);
  } catch {
    throw new Error(`Facebook's answer is not JSON: ${text.slice(0, 100)}`);
  }
}

function findPageInfo(lines: Json[]): { has_next_page?: boolean; end_cursor?: string } | undefined {
  const isStory = (object: Json) => object.__typename === "Story";
  for (const line of lines) {
    for (const { page_info } of objects(line, (object) => !isStory(object))) {
      if (page_info) return page_info as { has_next_page?: boolean; end_cursor?: string };
    }
  }
}
