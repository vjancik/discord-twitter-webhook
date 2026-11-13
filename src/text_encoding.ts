// Repairs "mojibake": UTF-8 text whose bytes were mistakenly decoded as Windows-1252
// somewhere upstream, e.g. "didn’t" arriving as "didnâ€™t".

// Windows-1252 code points for bytes 0x80-0x9F. Undefined bytes (0x81, 0x8D, 0x8F, 0x90, 0x9D)
// are decoded by most decoders as the matching C1 control character, so they map to themselves.
const CP1252_HIGH_CODE_POINTS: ReadonlyArray<number | undefined> = [
  0x20ac, undefined, 0x201a, 0x0192, 0x201e, 0x2026, 0x2020, 0x2021,
  0x02c6, 0x2030, 0x0160, 0x2039, 0x0152, undefined, 0x017d, undefined,
  undefined, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014,
  0x02dc, 0x2122, 0x0161, 0x203a, 0x0153, undefined, 0x017e, 0x0178,
];

const cp1252ByteToCodePoint = (byte: number): number =>
  byte >= 0x80 && byte <= 0x9f ? (CP1252_HIGH_CODE_POINTS[byte - 0x80] ?? byte) : byte;

const cp1252CharToByte = new Map<string, number>();
for (let byte = 0x80; byte <= 0xff; byte++) {
  cp1252CharToByte.set(String.fromCharCode(cp1252ByteToCodePoint(byte)), byte);
}

const toUnicodeEscape = (codePoint: number): string =>
  '\\u' + codePoint.toString(16).padStart(4, '0');

// Character class matching the Windows-1252 rendering of a UTF-8 continuation byte (0x80-0xBF).
const continuationClass =
  '[' +
  Array.from({ length: 0x40 }, (_, i) => toUnicodeEscape(cp1252ByteToCodePoint(0x80 + i))).join('') +
  ']';

// A misdecoded UTF-8 sequence: a lead byte followed by the matching number of continuation bytes.
const mojibakeSequencePattern = new RegExp(
  '[\\u00c2-\\u00df]' + continuationClass +
    '|[\\u00e0-\\u00ef]' + continuationClass + '{2}' +
    '|[\\u00f0-\\u00f4]' + continuationClass + '{3}',
  'g',
);

// Some decoders replace the undefined byte 0x9D with U+FFFD, destroying it. "â€" + U+FFFD is by far
// most commonly a right double quotation mark (E2 80 9D), so restore that specifically.
const lostRightDoubleQuotePattern = /â€�/g;

const strictUtf8Decoder = new TextDecoder('utf-8', { fatal: true });

export type MojibakeRepairResult = {
  text: string;
  repairedCount: number;
  hasReplacementChars: boolean;
};

export function repairMojibake(text: string): MojibakeRepairResult {
  let repairedCount = 0;

  let repaired = text.replace(lostRightDoubleQuotePattern, () => {
    repairedCount++;
    return '”';
  });

  repaired = repaired.replace(mojibakeSequencePattern, (sequence) => {
    const bytes = Array.from(sequence, (char) => cp1252CharToByte.get(char) ?? -1);
    if (bytes.some((byte) => byte < 0)) {
      return sequence;
    }

    try {
      const decoded = strictUtf8Decoder.decode(Uint8Array.from(bytes));
      repairedCount++;
      return decoded;
    } catch {
      // Not valid UTF-8 (e.g. genuine Latin-1 text), leave untouched.
      return sequence;
    }
  });

  return {
    text: repaired,
    repairedCount,
    hasReplacementChars: repaired.includes('�'),
  };
}
