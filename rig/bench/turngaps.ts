import { readWavStereo, rms } from '../lib/audio';

/**
 * How long the agent took to start speaking after each thing the caller said,
 * measured from a rig call recording (left = caller, right = agent).
 *
 *   node --import tsx rig/bench/turngaps.ts rig/out/<run>/call.wav
 */
const { left: caller, right: agent } = readWavStereo(process.argv[2]!);
const F = 160;
const loud = (pcm: Int16Array, i: number, threshold: number): boolean => rms(pcm, i * F, (i + 1) * F) > threshold;
const gaps: number[] = [];
let callerEnd = -1;
let answered = true;
for (let i = 0; i < Math.floor(caller.length / F); i++) {
  if (loud(caller, i, 300)) {
    callerEnd = i;
    answered = false;
  } else if (!answered && i - callerEnd > 5 && loud(agent, i, 180)) {
    gaps.push((i - callerEnd) * 20);
    answered = true;
  }
}
// Pauses inside one caller line also show up as short "gaps" when the agent is mid-sentence; a turn gap is over 300ms.
const turns = gaps.filter((g) => g > 300);
console.log(`caller finished -> agent speaks (ms): ${turns.join(', ')}`);
console.log(`median ${[...turns].sort((a, b) => a - b)[Math.floor(turns.length / 2)]}ms`);
