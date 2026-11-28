import { config as dotenv } from 'dotenv';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import OpenAI from 'openai';
import { decode as mulawDecode, encode as mulawEncode } from '../../src/audio/mulaw';
import { downsample24kTo8k, upsample8kTo24k } from '../../src/audio/resample';
import { elevenLabsTtsFactory } from '../../src/speech/elevenLabsTts';
import { renderTtsLine } from '../../src/speech/renderTtsLine';
import { wavMonoBuffer } from '../lib/audio';

dotenv({ path: join(__dirname, '..', '..', '.env'), override: true });

/**
 * Does a voice cloned from a phone line sound like the person? A stand-in
 * "owner" (a TTS voice) speaks for about a minute; the speech is cloned from
 * what a phone call carries (8kHz mu-law) and from the wideband original (what
 * a voice note sent in chat is like). Each clone then says a passage it never
 * heard, over the phone speech path, and a speaker-verification model scores
 * how close it is to the owner saying the same passage. Controls anchor the
 * scale: the owner again in other words (the ceiling), other people, and a
 * stock voice (the floor).
 *
 * Needs the scoring container once: docker build -t rig-speaker-sim rig/bench/speaker-sim
 *
 *   node --import tsx rig/bench/clone.ts [--owner onyx] [--others ash,echo] [--keep]
 */
const arg = (name: string, fallback: string): string => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1]! : fallback;
};
const OWNER = arg('owner', 'onyx');
const OTHERS = arg('others', 'ash,echo').split(',');
const KEEP = process.argv.includes('--keep');
const outDir = join(__dirname, '..', 'out', 'clone');
mkdirSync(outDir, { recursive: true });

const MONOLOGUE = [
  "Okay, so, my day. I got up around seven, made coffee, and spent a while answering email before anyone else was awake. Most of it was routine, a couple of invoices, somebody asking to move a meeting, that sort of thing.",
  "Then I drove over to the shop, because the truck needed its tires swapped before the snow really sets in. They told me forty minutes and it took closer to two hours, which is about what I expected, honestly.",
  "When I call a restaurant I usually just say hi, I'd like a table for four on Friday around seven, under my name, and if they don't have seven I ask what's closest. I don't like a lot of back and forth.",
  "This weekend we're thinking of heading out to the lake if the weather holds. The kids want to skate, and I'd be happy just sitting by the fire with a book and not looking at a screen for a whole day.",
  "The thing I'd most like off my plate is the phone calls. Booking the dentist, chasing a refund, waiting on hold with the airline. None of it is hard, it just eats the middle of the day.",
];
const TEST_PASSAGE =
  "Hi there, I'm calling to see whether you have anything open on Thursday afternoon, ideally some time after two o'clock. It's for a regular cleaning, nothing urgent. If Thursday is full, Friday morning would work just as well, and you can put it under the name Bennett.";
const TEST_PASSAGE_2 =
  "Thanks for getting back to me. I looked at the quote and it's fine, so go ahead and order the parts. I can drop the truck off on Monday before nine, and I'll need a ride back to the office if somebody is free.";

const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
const ELEVEN = process.env.ELEVENLABS_API_KEY!;

async function speak(voice: string, text: string): Promise<Int16Array> {
  const res = await openai.audio.speech.create({
    model: 'gpt-4o-mini-tts',
    voice: voice as 'alloy',
    input: text,
    instructions: 'You are an ordinary person talking on the phone. Casual, natural, conversational pace. Not a narrator.',
    response_format: 'pcm',
  });
  const bytes = Buffer.from(await res.arrayBuffer());
  return new Int16Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + (bytes.byteLength & ~1)));
}

const join16 = (parts: Int16Array[]): Int16Array => {
  const out = new Int16Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
};

/** What the phone line does to speech: 8kHz, mu-law. */
const overPhone = (pcm24: Int16Array): Int16Array => mulawDecode(mulawEncode(downsample24kTo8k(pcm24)));

async function clone(name: string, file: Buffer, filename: string, type: string): Promise<string> {
  const form = new FormData();
  form.set('name', name);
  form.set('remove_background_noise', 'false');
  form.append('files', new Blob([new Uint8Array(file)], { type }), filename);
  const res = await fetch('https://api.elevenlabs.io/v1/voices/add', { method: 'POST', headers: { 'xi-api-key': ELEVEN }, body: form });
  const body = (await res.json()) as { voice_id?: string; requires_verification?: boolean; detail?: unknown };
  if (!res.ok || !body.voice_id) throw new Error(`clone ${name} failed: HTTP ${res.status} ${JSON.stringify(body).slice(0, 300)}`);
  console.log(`cloned ${name}: ${JSON.stringify({ ...body, voice_id: undefined })}`);
  return body.voice_id;
}

async function remove(id: string): Promise<void> {
  const res = await fetch(`https://api.elevenlabs.io/v1/voices/${id}`, { method: 'DELETE', headers: { 'xi-api-key': ELEVEN } });
  console.log(`deleted clone: HTTP ${res.status}`);
}

/** Cosine similarity of speaker embeddings (GE2E, via the rig-speaker-sim container; see rig/bench/speaker-sim/). */
function similarity(reference: string, others: string[]): Record<string, number> {
  const out = execFileSync('docker', ['run', '--rm', '-v', `${outDir}:/a:ro`, 'rig-speaker-sim', `/a/${reference}`, ...others.map((o) => `/a/${o}`)], { encoding: 'utf8' });
  return JSON.parse(out.trim().split('\n').pop()!) as Record<string, number>;
}

async function elevenVoice(gender: string): Promise<{ id: string; name: string } | undefined> {
  const res = await fetch('https://api.elevenlabs.io/v2/voices?page_size=100', { headers: { 'xi-api-key': ELEVEN } });
  const body = (await res.json()) as { voices?: { voice_id: string; name: string; category?: string; labels?: Record<string, string> }[] };
  const v = (body.voices ?? []).find((x) => x.category === 'premade' && x.labels?.gender === gender && x.labels?.accent === 'american');
  return v ? { id: v.voice_id, name: v.name } : undefined;
}

async function main(): Promise<void> {
  console.log(`owner stand-in "${OWNER}", other speakers ${OTHERS.join(', ')}`);
  const [parts, ownerTest, ownerTest2, ...otherTests] = await Promise.all([
    Promise.all(MONOLOGUE.map((p) => speak(OWNER, p))),
    speak(OWNER, TEST_PASSAGE),
    speak(OWNER, TEST_PASSAGE_2),
    ...OTHERS.map((o) => speak(o, TEST_PASSAGE)),
  ]);
  const wide = join16(parts);
  const phone = overPhone(wide);
  console.log(`training speech: ${(wide.length / 24000).toFixed(1)}s`);

  const files: string[] = [];
  const save = (name: string, pcm: Int16Array, rate = 8000): string => {
    const file = `${name.replace(/[^a-z0-9]+/gi, '-')}.wav`;
    writeFileSync(join(outDir, file), wavMonoBuffer(pcm, rate));
    files.push(file);
    return file;
  };
  const reference = save('owner', overPhone(ownerTest));
  save('owner again (other words)', overPhone(ownerTest2));
  OTHERS.forEach((o, i) => save(`other person ${o}`, overPhone(otherTests[i]!)));

  const tts = elevenLabsTtsFactory({ apiKey: ELEVEN, model: process.env.ELEVENLABS_MODEL || 'eleven_flash_v2_5' });
  const stock = await elevenVoice('male');
  if (stock) save(`stock voice ${stock.name}`, mulawDecode(await renderTtsLine(tts, stock.id, TEST_PASSAGE, 20000)));

  const sources: [string, Buffer, string, string][] = [
    ['phone audio', wavMonoBuffer(phone, 8000), 'voice.wav', 'audio/wav'],
    ['phone audio upsampled', wavMonoBuffer(upsample8kTo24k(phone), 24000), 'voice.wav', 'audio/wav'],
    ['wideband audio', wavMonoBuffer(wide, 24000), 'voice.wav', 'audio/wav'],
  ];
  const stamp = Date.now().toString(36);
  const ids: string[] = [];
  try {
    for (const [kind, file, filename, type] of sources) {
      try {
        const id = await clone(`rig-clone-${kind.replace(/\W+/g, '-')}-${stamp}`, file, filename, type);
        ids.push(id);
        const t0 = Date.now();
        const audio = await renderTtsLine(tts, id, TEST_PASSAGE, 20000);
        console.log(`  spoke in ${Date.now() - t0}ms (${(audio.length / 8000).toFixed(1)}s of speech)`);
        save(`clone from ${kind}`, mulawDecode(audio));
      } catch (error) {
        console.log(`  clone from ${kind}: ${(error as Error).message}`);
      }
    }
  } finally {
    if (!KEEP) for (const id of ids) await remove(id);
  }

  const scores = similarity(reference, files.filter((f) => f !== reference));
  console.log('\nspeaker similarity to the owner (1.0 = identical voice):');
  for (const [file, score] of Object.entries(scores).sort((x, y) => y[1] - x[1])) console.log(`  ${score.toFixed(3)}  ${file.replace(/\.wav$/, '').replace(/-/g, ' ')}`);
  console.log(`\nrecordings: ${outDir}`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
