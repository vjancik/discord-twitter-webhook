import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { SkipReason } from "./select.ts";
import type { Post, RawPost } from "./x/post.ts";

export type NewPost = { raw: RawPost; post: Post; skip?: SkipReason };
export type PendingPost = {
  id: string;
  target: string;
  raw: RawPost;
  /** The Discord message that already shows this post as plain text, and still has to become a card */
  draftId?: string;
};

/** A post Discord rejects this many times is set aside, so it can't hold up the rest. */
export const MAX_ATTEMPTS = 5;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS targets (
  handle  TEXT PRIMARY KEY,   -- lower case, as in the config file
  user_id TEXT NOT NULL
) STRICT;

CREATE TABLE IF NOT EXISTS posts (
  id          TEXT PRIMARY KEY,
  target      TEXT NOT NULL,              -- lower-case handle
  created_at  INTEGER NOT NULL,           -- Unix seconds, on X
  fetched_at  INTEGER NOT NULL,           -- Unix seconds
  raw         TEXT NOT NULL,              -- the post as X returned it, JSON
  skip_reason TEXT,                       -- why it won't be sent; NULL if it should be
  posted      INTEGER NOT NULL DEFAULT 0, -- times sent to Discord; set to 0 to send it again
  posted_at   INTEGER,
  message_id  TEXT,                       -- Discord message
  attempts    INTEGER NOT NULL DEFAULT 0, -- times Discord rejected it
  last_error  TEXT
) STRICT;

-- Posts that are in Discord as plain text, but not yet as a card. Only used with WORKAROUND_EMPTY_NOTIFICATIONS
CREATE TABLE IF NOT EXISTS drafts (
  post_id    TEXT PRIMARY KEY,
  message_id TEXT NOT NULL
) STRICT;

CREATE INDEX IF NOT EXISTS posts_by_target ON posts (target, created_at);
CREATE INDEX IF NOT EXISTS posts_pending ON posts (target, created_at) WHERE posted = 0 AND skip_reason IS NULL;
`;

const key = (handle: string) => handle.toLowerCase();

export class Store {
  #db: Database;
  #now: () => number;

  constructor(path: string, now = Date.now) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.#db = new Database(path, { create: true, strict: true });
    this.#now = now;
    this.#db.run("PRAGMA journal_mode = WAL");
    this.#db.run("PRAGMA busy_timeout = 5000");
    this.#db.run(SCHEMA);
  }

  #seconds = () => Math.floor(this.#now() / 1000);

  userId(handle: string): string | undefined {
    return this.#db
      .query<{ user_id: string }, [string]>("SELECT user_id FROM targets WHERE handle = ?")
      .get(key(handle))?.user_id;
  }

  saveUserId(handle: string, userId: string): void {
    this.#db.query("INSERT OR REPLACE INTO targets (handle, user_id) VALUES (?, ?)").run(key(handle), userId);
  }

  /** When the newest saved post was made (Unix seconds). */
  newest(handle: string): number | undefined {
    return (
      this.#db
        .query<{ newest: number | null }, [string]>("SELECT max(created_at) AS newest FROM posts WHERE target = ?")
        .get(key(handle))?.newest ?? undefined
    );
  }

  /** Saves the posts that aren't stored yet and returns them. Stored posts are never changed. */
  save(handle: string, posts: NewPost[]): NewPost[] {
    const insert = this.#db.query(
      "INSERT OR IGNORE INTO posts (id, target, created_at, fetched_at, raw, skip_reason) VALUES (?, ?, ?, ?, ?, ?)",
    );
    return this.#db.transaction(() =>
      posts.filter(
        ({ post, raw, skip }) =>
          insert.run(post.id, key(handle), post.createdAt, this.#seconds(), JSON.stringify(raw), skip ?? null).changes >
          0,
      ),
    )();
  }

  /** Looks again at posts that were only skipped for being too old. */
  reviewOld(handle: string, since: number, decide: (raw: RawPost) => SkipReason | undefined): number {
    const rows = this.#db
      .query<{ id: string; raw: string }, [string, number]>(
        "SELECT id, raw FROM posts WHERE target = ? AND created_at >= ? AND skip_reason = 'before_window'",
      )
      .all(key(handle), since);
    const update = this.#db.query("UPDATE posts SET skip_reason = ? WHERE id = ?");
    return this.#db.transaction(() => {
      let queued = 0;
      for (const row of rows) {
        const skip = decide(JSON.parse(row.raw) as RawPost);
        update.run(skip ?? null, row.id);
        if (!skip) queued++;
      }
      return queued;
    })();
  }

  /** Posts still to be sent for these targets, oldest first. */
  pending(handles: string[]): PendingPost[] {
    return this.#db
      .query<{ id: string; target: string; raw: string; draftId: string | null }, [string, number]>(
        `SELECT id, target, raw, drafts.message_id AS draftId
         FROM posts LEFT JOIN drafts ON drafts.post_id = posts.id
         WHERE posted = 0 AND skip_reason IS NULL
           AND target IN (SELECT value FROM json_each(?)) AND attempts < ?
         ORDER BY created_at, length(id), id`,
      )
      .all(JSON.stringify(handles.map(key)), MAX_ATTEMPTS)
      .map((row) => ({ ...row, raw: JSON.parse(row.raw) as RawPost, draftId: row.draftId ?? undefined }));
  }

  /** Remembers the plain message of a post that still has to become a card. */
  saveDraft(id: string, messageId: string): void {
    this.#db.query("INSERT OR REPLACE INTO drafts (post_id, message_id) VALUES (?, ?)").run(id, messageId);
  }

  markPosted(id: string, messageId: string): void {
    this.#db.transaction(() => {
      this.#db
        .query("UPDATE posts SET posted = posted + 1, posted_at = ?, message_id = ?, last_error = NULL WHERE id = ?")
        .run(this.#seconds(), messageId, id);
      this.#db.query("DELETE FROM drafts WHERE post_id = ?").run(id);
    })();
  }

  /** Records a rejection and returns how many there have been. */
  markRejected(id: string, error: string): number {
    return this.#db
      .query<{ attempts: number }, [string, string]>(
        "UPDATE posts SET attempts = attempts + 1, last_error = ? WHERE id = ? RETURNING attempts",
      )
      .get(error, id)!.attempts;
  }

  close(): void {
    this.#db.close();
  }
}
