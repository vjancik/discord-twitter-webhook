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
export const KALSHI_TWITTER_ID = '1071484733543079936';
export const authorUserNameMap: { [key: string]: string } = {
  [POLYMARKET_TWITTER_ID]: 'Polymarket',
  [KALSHI_TWITTER_ID]: 'Kalshi',
}
