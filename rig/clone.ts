import { config as dotenv } from 'dotenv';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import Fastify from 'fastify';
import formbody from '@fastify/formbody';
import websocket from '@fastify/websocket';
import OpenAI from 'openai';
import type { WebSocket } from 'ws';
import { decode as mulawDecode, encode as mulawEncode } from '../src/audio/mulaw';
import { fromBase64, toBase64 } from '../src/audio/frames';
import { downsample24kTo8k } from '../src/audio/resample';
import { FRAME, concat, rms, wavMonoBuffer, writeWavStereo } from './lib/audio';
import { getClip } from './lib/clips';
import { setVoiceUrl } from './lib/twilio';

dotenv({ path: join(__dirname, '..', '.env'), override: true });
if (existsSync(join(__dirname, '.state', 'session.env'))) dotenv({ path: join(__dirname, '.state', 'session.env') });

/**
 * Clone a voice through the gateway, end to end, and measure the result.
 *
 *   node --import tsx rig/clone.ts call        the gateway phones the "owner" (the rig's caller number);
 *                                              a robot owner answers, agrees, talks, and says "keep it"
 *   node --import tsx rig/clone.ts recording   the "owner" sends a voice recording instead
 *                                              (--wide: full-quality audio rather than phone-quality)
 *
 * The owner is a stand-in TTS voice (--owner, default onyx). Afterwards the
 * clone is compared to the owner with a speaker-verification model (build it
 * once: docker build -t rig-speaker-sim rig/bench/speaker-sim) and deleted
 * again unless --keep is given.
 *
 * Needs a rig session (rig/session.sh up, or `caller` for a deployed gateway)
 * and a gateway with client accounts: locally, start it with
 * RIG_ADMIN_KEY=<key> rig/session.sh gateway and export the same RIG_ADMIN_KEY
 * here; for a deployed gateway export RIG_GATEWAY_LOCAL=<url> and
 * RIG_GATEWAY_TOKEN=<key of a client whose owner number is the rig's caller number>.
 */
const mode = process.argv[2];
const flag = (name: string): boolean => process.argv.includes(`--${name}`);
const arg = (name: string, fallback: string): string => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1]! : fallback;
};
const OWNER_VOICE = arg('owner', 'onyx');
const GATEWAY = process.env.RIG_GATEWAY_LOCAL ?? 'http://127.0.0.1:3310';
const CALLER_PUBLIC = process.env.RIG_CALLER_PUBLIC;
const CALLER_PORT = Number(process.env.RIG_CALLER_PORT ?? 3311);
const AGENT_NUMBER = process.env.RIG_AGENT_NUMBER;
const CALLER_NUMBER = process.env.RIG_CALLER_NUMBER;
const CALLER_SID = process.env.RIG_CALLER_SID;
const STATE = join(__dirname, '.state');
const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
const outDir = join(__dirname, 'out', `${stamp}-clone-${mode}`);

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Things a person might say when asked to talk about their day, their work, a trip. */
const PASSAGES = [
  "Okay, so, my day. I got up around seven, made coffee, and spent a while answering email before anyone else was awake. Most of it was routine, a couple of invoices, somebody asking to move a meeting, that sort of thing.",
  "Then I drove over to the shop, because the truck needed its tires swapped before the snow really sets in. They told me forty minutes and it took closer to two hours, which is about what I expected, honestly.",
  "When you call a restaurant for me, just say hi, I'd like a table for four on Friday around seven, under my name, and if they don't have seven ask what's closest. I don't like a lot of back and forth.",
  "Last summer we drove out to the coast for two weeks. We stayed in a little cabin right by the water, the kids were in the ocean every single day, and I read three books, which never happens at home.",
  "I run a small consulting company. I started it about ten years ago after leaving a much bigger firm, mostly because I wanted to pick my own clients and stop spending half my life in airports.",
  "This weekend we're thinking of heading out to the lake if the weather holds. The kids want to skate, and I'd be happy just sitting by the fire with a book and not looking at a screen for a whole day.",
  "The thing I'd most like off my plate is the phone calls. Booking the dentist, chasing a refund, waiting on hold with the airline. None of it is hard, it just eats the middle of the day.",
  "For dinner we mostly cook at home. I do the weekends, usually something slow like a stew or a roast, and during the week it's whatever takes twenty minutes, pasta, stir fry, eggs if it's been a long day.",
];

let token = process.env.RIG_GATEWAY_TOKEN;

async function gw(method: string, path: string, body?: unknown, audio?: { type: string; data: Buffer }): Promise<{ status: number; json: Record<string, any>; bytes: Buffer }> {
  const res = await fetch(`${GATEWAY}${path}`, {
    method,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(audio ? { 'content-type': audio.type } : body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    body: audio ? new Uint8Array(audio.data) : body !== undefined ? JSON.stringify(body) : undefined,
  });
  const bytes = Buffer.from(await res.arrayBuffer());
  let json: Record<string, any> = {};
  try {
    json = JSON.parse(bytes.toString()) as Record<string, any>;
  } catch {
    /* audio */
  }
  return { status: res.status, json, bytes };
}

/** A client on a local gateway that owns the agent test number and whose owner is the rig's caller number. */
async function ensureClient(): Promise<void> {
  if (token) return;
  const file = join(STATE, 'clone-client.json');
  if (existsSync(file)) {
    token = (JSON.parse(readFileSync(file, 'utf8')) as { apiKey: string }).apiKey;
    if ((await gw('GET', '/voice-clone')).status === 200) return;
  }
  const admin = process.env.RIG_ADMIN_KEY;
  if (!admin) throw new Error('no client: export RIG_GATEWAY_TOKEN, or RIG_ADMIN_KEY for a local gateway started with it');
  token = admin;
  const made = await gw('POST', '/clients', { name: 'rig-owner', phoneNumber: AGENT_NUMBER, ownerNumber: CALLER_NUMBER });
  if (made.status !== 201) throw new Error(`could not create the test client: ${made.status} ${made.bytes.toString().slice(0, 200)}`);
  mkdirSync(STATE, { recursive: true });
  writeFileSync(file, JSON.stringify({ id: made.json.id, apiKey: made.json.apiKey }));
  token = made.json.apiKey as string;
}

/** Cosine similarity of speaker embeddings between a reference recording and others (1.0 = same voice). */
function similarity(reference: string, others: string[]): Record<string, number> | null {
  try {
    const out = execFileSync('docker', ['run', '--rm', '-v', `${outDir}:/a:ro`, 'rig-speaker-sim', `/a/${reference}`, ...others.map((o) => `/a/${o}`)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    return JSON.parse(out.trim().split('\n').pop()!) as Record<string, number>;
  } catch {
    console.log('(speaker similarity skipped: build the scorer with `docker build -t rig-speaker-sim rig/bench/speaker-sim`)');
    return null;
  }
}

function report(scores: Record<string, number> | null): void {
  if (!scores) return;
  console.log('\nspeaker similarity to the owner (1.0 = identical voice; a different person of the same sex scores about 0.6 to 0.85):');
  for (const [file, score] of Object.entries(scores).sort((a, b) => b[1] - a[1])) console.log(`  ${score.toFixed(3)}  ${file.replace(/\.wav$/, '').replace(/-/g, ' ')}`);
}

async function cleanup(): Promise<void> {
  if (flag('keep')) return;
  const gone = await gw('DELETE', '/voice-clone');
  console.log(`clone deleted: ${gone.json.removed === true ? 'yes' : JSON.stringify(gone.json)}`);
}

// ---------- a robot owner on the phone ----------

class RobotOwner {
  readonly agent: Int16Array[] = [];
  readonly owner: Int16Array[] = [];
  /** Tick at which the agent first spoke after the voice was built (the clone's first words). */
  cloneFromTick: number | null = null;
  building = false;
  built = false;
  private playing: { pcm: Int16Array; offset: number } | null = null;
  private agentSpokeMs = 0;
  private quietMs = 0;
  private said = 0;
  private saidKeep = false;
  private heardBuilt = false;
  private passage = 0;
  readonly lines: string[] = [];
  private resolveDone!: () => void;
  readonly done = new Promise<void>((resolve) => (this.resolveDone = resolve));

  constructor(private readonly clips: Map<string, Int16Array>) {}

  attach(ws: WebSocket): void {
    let streamSid: string | null = null;
    ws.on('message', (data: Buffer | string) => {
      const msg = JSON.parse(data.toString()) as { event?: string; start?: { streamSid?: string }; media?: { payload?: string } };
      if (msg.event === 'start') streamSid = msg.start?.streamSid ?? null;
      else if (msg.event === 'media' && msg.media?.payload) {
        const out = this.tick(mulawDecode(fromBase64(msg.media.payload)));
        if (streamSid && ws.readyState === ws.OPEN) ws.send(JSON.stringify({ event: 'media', streamSid, media: { payload: toBase64(mulawEncode(out)) } }));
      } else if (msg.event === 'stop') this.resolveDone();
    });
    ws.on('close', () => this.resolveDone());
  }

  private next(): string | null {
    if (this.said === 0) return 'Yes, I agree.';
    if (this.built && !this.saidKeep) {
      this.saidKeep = true;
      return 'Keep it, please.';
    }
    if (this.saidKeep) return null; // the guide says goodbye and hangs up
    return PASSAGES[this.passage++ % PASSAGES.length]!;
  }

  private tick(agent: Int16Array): Int16Array {
    this.agent.push(agent);
    const voiced = rms(agent) > 180;
    if (this.built && !this.heardBuilt) {
      // Whatever the guide said before the voice was ready is not the playback: wait to hear that.
      this.heardBuilt = true;
      this.agentSpokeMs = 0;
    }
    if (voiced) {
      this.agentSpokeMs += 20;
      this.quietMs = 0;
      if (this.built && this.cloneFromTick === null) this.cloneFromTick = this.agent.length - 1;
    } else this.quietMs += 20;

    let out = new Int16Array(FRAME);
    if (this.playing) {
      out = new Int16Array(FRAME);
      out.set(this.playing.pcm.subarray(this.playing.offset, this.playing.offset + FRAME));
      this.playing.offset += FRAME;
      if (this.playing.offset >= this.playing.pcm.length) {
        this.playing = null;
        this.agentSpokeMs = 0;
        this.quietMs = 0;
      }
    } else if (this.agentSpokeMs >= 300 && this.quietMs >= 1000 && !(this.building && !this.built)) {
      // The guide has had its say and gone quiet: answer. (While the voice is being built, just wait.)
      const line = this.next();
      if (line) {
        this.lines.push(line);
        this.said++;
        this.playing = { pcm: this.clips.get(line)!, offset: 0 };
      }
      this.agentSpokeMs = 0;
    }
    this.owner.push(out);
    return out;
  }
}

async function runCall(): Promise<void> {
  if (!CALLER_PUBLIC || !CALLER_NUMBER || !CALLER_SID) throw new Error('rig session not up: run rig/session.sh up (or caller)');
  await ensureClient();
  const before = await gw('GET', '/voice-clone');
  if (before.status !== 200) throw new Error(`gateway refused GET /voice-clone: ${before.status} ${before.bytes.toString().slice(0, 200)}`);
  console.log(`before: ${JSON.stringify({ available: before.json.available, reason: before.json.reason, call: before.json.methods?.call })}`);

  const clips = new Map<string, Int16Array>();
  for (const line of ['Yes, I agree.', 'Keep it, please.', ...PASSAGES]) clips.set(line, await getClip(line, 'natural', OWNER_VOICE));

  const robot = new RobotOwner(clips);
  const app = Fastify();
  await app.register(formbody);
  await app.register(websocket);
  app.get('/rig/health', async () => ({ ok: true, rig: 'owner' }));
  app.post('/rig/voice', async (_req, reply) => {
    reply.type('text/xml');
    return `<?xml version="1.0" encoding="UTF-8"?><Response><Connect><Stream url="${CALLER_PUBLIC.replace(/^http/, 'ws')}/rig/owner-media" /></Connect></Response>`;
  });
  app.register(async (instance) => {
    instance.get('/rig/owner-media', { websocket: true }, (socket) => robot.attach(socket as unknown as WebSocket));
  });
  await app.listen({ port: CALLER_PORT, host: '127.0.0.1' });
  for (let i = 0; ; i++) {
    try {
      if ((await fetch(`${CALLER_PUBLIC}/rig/health`, { signal: AbortSignal.timeout(5000) })).ok) break;
    } catch {
      /* tunnel warming up */
    }
    if (i > 40) throw new Error(`caller tunnel ${CALLER_PUBLIC} never became reachable`);
    await sleep(3000);
  }
  await setVoiceUrl(CALLER_SID, `${CALLER_PUBLIC}/rig/voice`);

  const started = await gw('POST', '/voice-clone', { method: 'call' });
  if (started.status !== 202) {
    await app.close();
    throw new Error(`POST /voice-clone -> ${started.status} ${started.bytes.toString().slice(0, 300)}`);
  }
  console.log(`cloning call placed to the owner (${started.json.to}); orchestration ${started.json.orchestrationId}`);
  const statusUrl = started.json.statusUrl as string;

  // Follow the gateway's own timeline to know when the voice is being built and when it is ready.
  let record: Record<string, any> = {};
  const startedAt = Date.now();
  for (;;) {
    record = (await gw('GET', statusUrl)).json;
    const events = (record.events as string[] | undefined) ?? [];
    if (!robot.building && events.some((e) => e.includes('tool create_voice called'))) robot.building = true;
    if (!robot.built && events.some((e) => e.includes('tool create_voice -> The voice is built'))) robot.built = true;
    // (a failed build: stop waiting and let the guide finish the call)
    if (robot.building && !robot.built && events.some((e) => /tool create_voice -> (?!The voice is built)/.test(e))) robot.building = false;
    if (record.status === 'ended' || record.status === 'failed') break;
    if (Date.now() - startedAt > 8 * 60_000) {
      console.log('! call exceeded 8 minutes; giving up');
      break;
    }
    await sleep(400);
  }
  await Promise.race([robot.done, sleep(5000)]);
  await app.close();
  await setVoiceUrl(CALLER_SID, '');

  mkdirSync(outDir, { recursive: true });
  const agent = concat(robot.agent);
  const owner = concat(robot.owner);
  writeWavStereo(join(outDir, 'call.wav'), owner, agent);
  writeFileSync(join(outDir, 'record.json'), JSON.stringify(record, null, 2));
  console.log(`\ncall ${record.status}${record.reason ? ` (${record.reason})` : ''} after ${Math.round(agent.length / 8000)}s; the owner said ${robot.lines.length} lines`);
  for (const t of (record.turns as { role: string; text: string }[] | undefined) ?? []) console.log(`  ${t.role === 'agent' ? 'GUIDE' : 'OWNER'}: ${t.text.slice(0, 160)}`);
  for (const e of ((record.events as string[] | undefined) ?? []).filter((x) => /tool |voice ->/.test(x))) console.log(`  · ${e}`);

  await sleep(1500);
  const after = await gw('GET', '/voice-clone');
  console.log(`\nresult: ${JSON.stringify({ clone: after.json.clone, lastAttempt: after.json.lastAttempt })}`);
  const config = await gw('GET', '/voice-config');
  console.log(`default voice now: ${JSON.stringify(config.json.voice?.id)}`);

  if (robot.cloneFromTick !== null) {
    const from = robot.cloneFromTick * FRAME;
    writeFileSync(join(outDir, 'owner-on-the-call.wav'), wavMonoBuffer(owner));
    writeFileSync(join(outDir, 'clone-on-the-call.wav'), wavMonoBuffer(agent.subarray(from)));
    writeFileSync(join(outDir, 'guide-voice.wav'), wavMonoBuffer(agent.subarray(0, from)));
    report(similarity('owner-on-the-call.wav', ['clone-on-the-call.wav', 'guide-voice.wav']));
  } else console.log('the clone never spoke on the call');
  const preview = await gw('GET', '/voice-clone/preview');
  if (preview.status === 200) writeFileSync(join(outDir, 'preview.mp3'), preview.bytes);
  console.log(`recordings: ${outDir}`);
  await cleanup();
}

// ---------- a recording sent in chat ----------

async function runRecording(): Promise<void> {
  await ensureClient();
  const started = await gw('POST', '/voice-clone', { method: 'recording' });
  if (started.status !== 200) throw new Error(`POST /voice-clone -> ${started.status} ${started.bytes.toString().slice(0, 300)}`);
  const phrase = started.json.phrase as string;
  console.log(`phrase to read: ${phrase}`);
  const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
  const text = `${phrase} ${PASSAGES.slice(0, 5).join(' ')}`;
  mkdirSync(outDir, { recursive: true });
  let audio: { type: string; data: Buffer };
  const speak = async (format: 'pcm' | 'opus'): Promise<Buffer> =>
    Buffer.from(
      await (
        await openai.audio.speech.create({
          model: 'gpt-4o-mini-tts',
          voice: OWNER_VOICE as 'alloy',
          input: text,
          instructions: 'You are an ordinary person recording a voice note. Casual, natural, conversational pace.',
          response_format: format,
        })
      ).arrayBuffer(),
    );
  if (flag('wide')) {
    audio = { type: 'audio/ogg', data: await speak('opus') };
    writeFileSync(join(outDir, 'recording.ogg'), audio.data);
  } else {
    // What the same person sounds like through a phone: the stand-in voice at full quality is refused by the provider.
    const bytes = await speak('pcm');
    const pcm8 = downsample24kTo8k(new Int16Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + (bytes.byteLength & ~1))));
    audio = { type: 'audio/wav', data: wavMonoBuffer(mulawDecode(mulawEncode(pcm8))) };
    writeFileSync(join(outDir, 'recording.wav'), audio.data);
  }
  const t0 = Date.now();
  const made = await gw('POST', '/voice-clone/recording', undefined, audio);
  console.log(`upload (${audio.type}, ${Math.round(audio.data.length / 1024)} KB) -> ${made.status} in ${Date.now() - t0}ms: ${JSON.stringify(made.json)}`);
  if (made.status !== 201) return;
  const preview = await gw('GET', '/voice-clone/preview');
  if (preview.status === 200) writeFileSync(join(outDir, 'preview.mp3'), preview.bytes);
  console.log(`preview -> ${preview.status} (${preview.bytes.length} bytes)`);
  const confirmed = await gw('POST', '/voice-clone/confirm');
  console.log(`confirm -> ${confirmed.status}: ${JSON.stringify(confirmed.json.clone)}`);
  console.log(`default voice now: ${JSON.stringify((await gw('GET', '/voice-config')).json.voice?.id)}`);
  if (!flag('wide')) report(similarity('recording.wav', ['preview.mp3']));
  console.log(`recordings: ${outDir}`);
  await cleanup();
}

(mode === 'call' ? runCall() : mode === 'recording' ? runRecording() : Promise.reject(new Error('usage: rig/clone.ts call|recording [--owner <voice>] [--wide] [--keep]'))).catch((error) => {
  console.error(error);
  process.exit(1);
});
