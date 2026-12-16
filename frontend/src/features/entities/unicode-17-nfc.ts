import { canonicalDecompositions, combiningClassRanges, excludedCompositionPairs } from './unicode-17-nfc-data';

const hangul = { syllable: 0xac00, leading: 0x1100, vowel: 0x1161, trailing: 0x11a7 };
const leadingCount = 19;
const vowelCount = 21;
const trailingCount = 28;
const syllablesPerLeading = vowelCount * trailingCount;
const syllableCount = leadingCount * syllablesPerLeading;

const classes = new Map<number, number>();
for (const [first, last, rank] of combiningClassRanges) {
  for (let point = first; point <= last; point++) classes.set(point, rank);
}

const decomposition = new Map<number, readonly [number, number]>();
const composition = new Map<number, number>();
const excluded = new Set(excludedCompositionPairs);
const pairKey = (first: number, second: number) => first * 0x110000 + second;
for (const [point, first, second] of canonicalDecompositions) {
  decomposition.set(point, [first, second]);
  if (second && !excluded.has(point)) composition.set(pairKey(first, second), point);
}

function composePair(first: number, second: number): number | undefined {
  const leading = first - hangul.leading;
  const vowel = second - hangul.vowel;
  if (leading >= 0 && leading < leadingCount && vowel >= 0 && vowel < vowelCount) {
    return hangul.syllable + (leading * vowelCount + vowel) * trailingCount;
  }
  const syllable = first - hangul.syllable;
  const trailing = second - hangul.trailing;
  if (syllable >= 0 && syllable < syllableCount && syllable % trailingCount === 0 &&
      trailing > 0 && trailing < trailingCount) {
    return first + trailing;
  }
  return composition.get(pairKey(first, second));
}

// UAX #15 for Unicode 17.0.0, using canonical data and algorithmic Hangul.
export function normalizeNfc17(value: string): string {
  return normalize17(value, true);
}

export function normalizeNfd17(value: string): string {
  return normalize17(value, false);
}

function normalize17(value: string, compose: boolean): string {
  if (!/[^\x00-\x7f]/.test(value)) return value;
  const result: number[] = [];
  const marks: { point: number; rank: number }[] = [];
  let starter = -1;
  let previousRank = 0;

  function append(point: number, rank: number) {
    if (compose && starter >= 0 && (previousRank === 0 || previousRank < rank)) {
      const combined = composePair(result[starter], point);
      if (combined !== undefined) {
        result[starter] = combined;
        return;
      }
    }
    if (rank === 0) starter = result.length;
    result.push(point);
    previousRank = rank;
  }

  function flushMarks() {
    if (!marks.length) return;
    // Stable ordering preserves marks with the same canonical combining class.
    marks.sort((a, b) => a.rank - b.rank);
    for (const { point, rank } of marks) append(point, rank);
    marks.length = 0;
  }

  function decompose(point: number) {
    const syllable = point - hangul.syllable;
    if (syllable >= 0 && syllable < syllableCount) {
      flushMarks();
      append(hangul.leading + Math.floor(syllable / syllablesPerLeading), 0);
      append(hangul.vowel + Math.floor(syllable / trailingCount) % vowelCount, 0);
      const trailing = syllable % trailingCount;
      if (trailing) append(hangul.trailing + trailing, 0);
      return;
    }
    const split = decomposition.get(point);
    if (split) {
      decompose(split[0]);
      if (split[1]) decompose(split[1]);
      return;
    }
    const rank = classes.get(point) ?? 0;
    if (rank) {
      marks.push({ point, rank });
    } else {
      flushMarks();
      append(point, 0);
    }
  }

  for (const character of value) decompose(character.codePointAt(0)!);
  flushMarks();
  return result.map(point => String.fromCodePoint(point)).join('');
}
