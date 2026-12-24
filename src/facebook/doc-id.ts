/**
 * Facebook's website asks for posts with a stored query, named by a number (doc_id) that changes from time to time.
 * RSSHub uses the same query and keeps its number up to date, so that is where a new one can be found.
 */
export const QUERY_NAME = "ProfileCometTimelineFeedRefetchQuery";
/** From RSSHub, last changed there on 2026-11-02 */
export const DOC_ID = "39524813640499646";

const FOLDER = "https://raw.githubusercontent.com/DIYgod/RSSHub/master/lib/routes/facebook";
/** The first one has the number today. The other is where shared code lives, in case it moves */
export const DOC_ID_FILES = [`${FOLDER}/page.ts`, `${FOLDER}/utils.ts`];

/** Farther away, a number more likely belongs to another query. */
const MAX_GAP = 2_000;

/**
 * Finds the number that belongs to a query in someone else's source code. The code may change, so this only expects
 * a quoted number near the query's name, in any case, so that a constant named after the query counts too.
 * The next number after the name wins over one before it.
 */
export function findDocId(code: string, queryName = QUERY_NAME): string | undefined {
  const names = [...code.matchAll(new RegExp(queryName, "gi"))].map(({ index }) => index);
  const candidates = [...code.matchAll(/["'`](\d{14,20})["'`]/g)].flatMap(({ 0: literal, 1: id, index }) =>
    names.map((name) => {
      const after = index > name;
      return { id, after, gap: after ? index - name - queryName.length : name - index - literal.length };
    }),
  );
  return candidates
    .filter(({ gap }) => gap <= MAX_GAP)
    .sort((a, b) => Number(b.after) - Number(a.after) || a.gap - b.gap)[0]?.id;
}
