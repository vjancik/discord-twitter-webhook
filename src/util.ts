export function splitArray<T>(
  arr: T[],
  predicate: (item: T, index: number) => boolean
): [T[], T[]] {
  const matched: T[] = [];
  const unmatched: T[] = [];
  arr.forEach((item, index) => {
    if (predicate(item, index)) {
      matched.push(item);
    } else {
      unmatched.push(item);
    }
  });
  return [matched, unmatched];
}

export const POLYMARKET_TWITTER_ID = '1261335549215989760';
