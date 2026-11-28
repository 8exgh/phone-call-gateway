import { randomInt } from 'node:crypto';

/**
 * A recording sent for voice cloning must open with a sentence that could not
 * have been lifted from somewhere else: consent to the cloning, plus three
 * words chosen for this request. Hearing them shows the recording was made
 * for this purpose, now, by someone who agreed to it.
 */

/** Common words with one spelling that transcribe reliably. */
const WORDS = [
  'amber', 'lantern', 'maple', 'velvet', 'compass', 'orchard', 'pebble', 'canyon', 'willow', 'saddle',
  'thunder', 'button', 'garden', 'pocket', 'silver', 'window', 'yellow', 'river', 'candle', 'marble',
  'ticket', 'rocket', 'planet', 'meadow', 'copper', 'ladder', 'basket', 'anchor', 'feather', 'tunnel',
  'walnut', 'hammer', 'bridge', 'forest', 'island', 'magnet', 'pepper', 'salmon', 'sunset', 'turtle',
  'pillow', 'kettle', 'bottle', 'cactus', 'dolphin', 'engine', 'falcon', 'guitar', 'helmet', 'jacket',
];

export interface ConsentChallenge {
  words: string[];
  /** What the person reads aloud at the start of their recording. */
  phrase: string;
}

export function makeChallenge(pick: (max: number) => number = randomInt): ConsentChallenge {
  const words: string[] = [];
  while (words.length < 3) {
    const word = WORDS[pick(WORDS.length)]!;
    if (!words.includes(word)) words.push(word);
  }
  return {
    words,
    phrase: `This is my own voice, and I agree to have it cloned for my assistant. My check words are ${words[0]}, ${words[1]}, ${words[2]}.`,
  };
}

const tokens = (text: string): string[] =>
  text
    .toLowerCase()
    .replace(/[^a-z\s']/g, ' ')
    .split(/\s+/)
    .filter(Boolean);

/** One slip of the tongue or the transcriber is tolerated per word. */
function near(a: string, b: string): boolean {
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  let j = 0;
  let edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      i++;
      j++;
      continue;
    }
    if (++edits > 1) return false;
    if (a.length > b.length) i++;
    else if (b.length > a.length) j++;
    else {
      i++;
      j++;
    }
  }
  return edits + (a.length - i) + (b.length - j) <= 1;
}

export interface ConsentCheck {
  ok: boolean;
  /** Why not, in words for the person who made the recording. */
  problem?: string;
  /** Words spoken in the whole recording. */
  wordCount: number;
}

/** Does this transcript contain the consent sentence with this request's check words, in order? */
export function checkConsent(transcript: string, challenge: ConsentChallenge): ConsentCheck {
  const said = tokens(transcript);
  const wordCount = said.length;
  let from = 0;
  for (const word of challenge.words) {
    const at = said.findIndex((t, i) => i >= from && near(t, word));
    if (at === -1) {
      return { ok: false, wordCount, problem: `the check words (${challenge.words.join(', ')}) were not all heard, in that order` };
    }
    from = at + 1;
  }
  const agrees = said.some((t) => /^(agree|agreed|consent|consenting)$/.test(t));
  const clone = said.some((t) => /^clon/.test(t));
  if (!agrees || !clone) {
    return { ok: false, wordCount, problem: 'the sentence agreeing to have the voice cloned was not heard' };
  }
  return { ok: true, wordCount };
}
