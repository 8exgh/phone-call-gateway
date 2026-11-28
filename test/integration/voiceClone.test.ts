import { existsSync, mkdtempSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { startGateway, type Gateway } from './helpers';
import type { RealtimeSocket } from '../../src/realtime/realtimeSocket';
import { encode as mulawEncode } from '../../src/audio/mulaw';
import type { TtsStreamFactory } from '../../src/speech/ttsStream';
import { CloneRefused, type CloneProvider } from '../../src/voices/voiceClones';
import { ENROLLMENT_AUDITION, ENROLLMENT_OPENING } from '../../src/voices/enrollmentCall';
import type { VoiceSource } from '../../src/voices/catalog';

const ADMIN = 'admin-secret';
const GUIDE = 'elevenlabs:guideVoice12345';
const OWNER = '+15557770001';

async function call(
  gw: Gateway,
  method: string,
  route: string,
  opts: { token?: string; body?: unknown; audio?: { type: string; data: Buffer } } = {},
): Promise<{ status: number; json: Record<string, any>; headers: Headers; bytes: Buffer }> {
  const res = await fetch(`${gw.baseUrl}${route}`, {
    method,
    headers: {
      ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(opts.audio ? { 'content-type': opts.audio.type } : {}),
      ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
    },
    body: opts.audio ? new Uint8Array(opts.audio.data) : opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const bytes = Buffer.from(await res.arrayBuffer());
  let json: Record<string, any> = {};
  try {
    json = JSON.parse(bytes.toString()) as Record<string, any>;
  } catch {
    /* not JSON (audio) */
  }
  return { status: res.status, json, headers: res.headers, bytes };
}

/** The speech provider's cloning side: hands out voice ids, remembers what was made and deleted. */
function fakeProvider(opts: { refuse?: () => CloneRefused | null; limit?: number } = {}) {
  const state = { created: [] as { name: string; filename: string; bytes: number }[], removed: [] as string[], used: 0 };
  const provider: CloneProvider = {
    provider: 'elevenlabs',
    capacity: async () => ({ allowed: true, used: state.used, limit: opts.limit ?? 10 }),
    create: async (o) => {
      const refusal = opts.refuse?.();
      if (refusal) throw refusal;
      state.created.push({ name: o.name, filename: o.filename, bytes: o.audio.length });
      state.used++;
      return { voiceId: `cloneVoice${String(state.created.length).padStart(6, '0')}` };
    },
    remove: async (id) => {
      state.removed.push(id);
      state.used--;
    },
    sample: async (id, text) => ({ audio: Buffer.from(`mp3:${id}:${text}`), contentType: 'audio/mpeg' }),
  };
  return { provider, state };
}

/** A speech engine that records which voice said what. */
function fakeTts() {
  const spoken: { voice: string; text: string }[] = [];
  const factory: TtsStreamFactory = (voiceId) => ({
    begin(audio, done) {
      let text = '';
      return {
        push: (more: string) => void (text += more),
        cancel() {},
        end(finalText?: string) {
          text += finalText ?? '';
          spoken.push({ voice: voiceId, text });
          audio(mulawEncode(new Int16Array(160).fill(4000)));
          done();
        },
      };
    },
    close() {},
  });
  return { factory, spoken };
}

interface ModelMove {
  text?: string;
  calls?: { name: string; args?: string }[];
}

/**
 * A model that writes text (the calls here speak through a speech engine).
 * `decide` plays the model: given the latest tool result (if any), what next.
 */
function textModel(decide: (lastToolOutput: string | null) => ModelMove) {
  const sessions: Record<string, any>[] = [];
  let seq = 0;
  const factory = (): RealtimeSocket => {
    let onEvent: ((event: Record<string, unknown>) => void) | null = null;
    let onOpen: (() => void) | null = null;
    let lastOutput: string | null = null;
    setTimeout(() => onOpen?.(), 0);
    return {
      send(event) {
        if (event.type === 'session.update') {
          sessions.push(event.session as Record<string, any>);
          setTimeout(() => onEvent?.({ type: 'session.updated' }), 0);
        } else if (event.type === 'input_audio_buffer.commit') {
          const itemId = `user_${++seq}`;
          setTimeout(() => onEvent?.({ type: 'input_audio_buffer.committed', item_id: itemId }), 0);
        } else if (event.type === 'conversation.item.create') {
          const item = event.item as { type?: string; output?: string };
          if (item.type === 'function_call_output') lastOutput = item.output ?? '';
        } else if (event.type === 'response.create') {
          if ((event.response as { conversation?: string } | undefined)?.conversation === 'none') return;
          const move = decide(lastOutput);
          lastOutput = null;
          const id = `resp_${++seq}`;
          setTimeout(() => {
            onEvent?.({ type: 'response.created', response: { id } });
            if (move.text) {
              onEvent?.({ type: 'response.output_item.added', response_id: id, item: { id: `msg_${id}`, type: 'message' } });
              onEvent?.({ type: 'response.output_text.delta', response_id: id, delta: move.text });
              onEvent?.({ type: 'response.output_text.done', response_id: id });
            }
            (move.calls ?? []).forEach((c, i) => {
              const item = { id: `fc_${id}_${i}`, type: 'function_call', call_id: `call_${id}_${i}`, name: c.name, arguments: c.args ?? '{}' };
              onEvent?.({ type: 'response.output_item.added', response_id: id, item });
              onEvent?.({ type: 'response.output_item.done', response_id: id, item });
            });
            onEvent?.({ type: 'response.done', response: { id, status: 'completed' } });
          }, 0);
        }
      },
      close() {},
      onOpen(handler) {
        onOpen = handler;
      },
      onEvent(handler) {
        onEvent = handler;
      },
      onClosed() {},
    };
  };
  return { factory, sessions };
}

async function until<T>(read: () => Promise<T | undefined | false>, timeoutMs = 20_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > deadline) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** What a transcriber would hear in a good recording: the phrase, then a minute of talk. */
const goodTranscript = (phrase: string): string => `${phrase} ${'So my day started early and I had a lot to get through. '.repeat(12)}`;

describe('cloning the owner\'s own voice', () => {
  let gw: Gateway;
  afterEach(async () => {
    await gw.close();
  });

  async function setup(opts: {
    provider?: ReturnType<typeof fakeProvider>;
    transcribe?: (audio: Buffer) => Promise<string>;
    model?: ReturnType<typeof textModel>;
    script?: Parameters<typeof startGateway>[0] extends infer O ? (O extends { script?: infer S } ? S : never) : never;
    framePacingMs?: number;
    voiceSources?: VoiceSource[];
    dataDir?: string;
  } = {}) {
    const provider = opts.provider ?? fakeProvider();
    const tts = fakeTts();
    const model = opts.model ?? textModel(() => ({ text: 'Okay.' }));
    let heard = '';
    gw = await startGateway({
      script: opts.script ?? [{ pauseMs: 200 }, { hangup: true }],
      framePacingMs: opts.framePacingMs,
      serverConfig: { adminApiKey: ADMIN, ...(opts.dataDir ? { dataDir: opts.dataDir } : {}) },
      realtime: { socketFactory: model.factory, model: 'test', voice: 'marin', ttsFactories: { elevenlabs: tts.factory } },
      voiceSources: opts.voiceSources,
      voiceCloning: {
        provider: provider.provider,
        guideVoice: GUIDE,
        targetSpeechMs: 2000,
        transcribe: opts.transcribe ?? (async () => heard),
      },
    });
    const mint = async (name: string, ownerNumber?: string): Promise<{ id: string; token: string }> => {
      const made = (await call(gw, 'POST', '/clients', { token: ADMIN, body: { name, ...(ownerNumber ? { ownerNumber } : {}) } })).json;
      await call(gw, 'POST', '/numbers', { token: made.apiKey, body: { areaCode: '415' } });
      return { id: made.id as string, token: made.apiKey as string };
    };
    return { provider, tts, model, mint, hears: (text: string) => void (heard = text) };
  }

  const OGG = { type: 'audio/ogg', data: Buffer.alloc(40_000, 7) };

  /** Clone from a recording and confirm it; returns the provider's voice id. */
  async function cloneByRecording(token: string, hears: (text: string) => void): Promise<void> {
    const started = await call(gw, 'POST', '/voice-clone', { token, body: { method: 'recording' } });
    hears(goodTranscript(started.json.phrase as string));
    expect((await call(gw, 'POST', '/voice-clone/recording', { token, audio: OGG })).status).toBe(201);
    expect((await call(gw, 'POST', '/voice-clone/confirm', { token })).status).toBe(200);
  }

  it('says what is possible: a call only to the number the operator put on file, or a recording', async () => {
    const { mint } = await setup();
    const withOwner = await mint('alpha', OWNER);
    const without = await mint('beta');
    const a = await call(gw, 'GET', '/voice-clone', { token: withOwner.token });
    expect(a.json).toEqual(expect.objectContaining({ available: true, clone: null, inProgress: false }));
    expect(a.json.methods.call).toEqual(expect.objectContaining({ available: true, to: 'number ending 0001' }));
    expect(a.json.methods.recording.available).toBe(true);
    const b = await call(gw, 'GET', '/voice-clone', { token: without.token });
    expect(b.json.methods.call.available).toBe(false);
    // a client cannot name the number to call
    const refused = await call(gw, 'POST', '/voice-clone', { token: without.token, body: { method: 'call', to: '+15559990000' } });
    expect(refused.status).toBe(412);
    expect(gw.twilioApi.mediaClients).toHaveLength(0);
    // nor set it: that is the operator's
    expect((await call(gw, 'PUT', `/clients/${without.id}/owner-number`, { token: without.token, body: { phoneNumber: OWNER } })).status).toBe(403);
    expect((await call(gw, 'PUT', `/clients/${without.id}/owner-number`, { token: ADMIN, body: { phoneNumber: OWNER } })).status).toBe(200);
    expect((await call(gw, 'GET', '/voice-clone', { token: without.token })).json.methods.call.available).toBe(true);
    expect((await call(gw, 'GET', '/voice-clone', { token: ADMIN })).status).toBe(400);
  });

  it('clones from a recording only when it opens with the consent phrase and has enough speech', async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), 'pgw-clone-'));
    const { mint, provider, hears } = await setup({ dataDir });
    const { id, token } = await mint('alpha');
    // no phrase requested yet
    expect((await call(gw, 'POST', '/voice-clone/recording', { token, audio: OGG })).status).toBe(409);
    const started = await call(gw, 'POST', '/voice-clone', { token, body: { method: 'recording' } });
    expect(started.status).toBe(200);
    const phrase = started.json.phrase as string;
    expect(phrase).toMatch(/^This is my own voice, and I agree to have it cloned for my assistant\. My check words are \w+, \w+, \w+\.$/);

    expect((await call(gw, 'POST', '/voice-clone/recording', { token, audio: { type: 'audio/aac', data: OGG.data } })).status).toBe(415);
    expect((await call(gw, 'POST', '/voice-clone/recording', { token, audio: { type: 'audio/ogg', data: Buffer.alloc(100) } })).status).toBe(422);

    hears('Hi, this is just me talking about my day for a while without the phrase.');
    const noPhrase = await call(gw, 'POST', '/voice-clone/recording', { token, audio: OGG });
    expect(noPhrase.status).toBe(422);
    expect(noPhrase.json.phrase).toBe(phrase);
    expect(noPhrase.json.heard).toContain('just me talking');

    hears(`${phrase} That is all.`);
    const short = await call(gw, 'POST', '/voice-clone/recording', { token, audio: OGG });
    expect(short.status).toBe(422);
    expect(short.json.error).toContain('seconds of speech');
    expect(provider.state.created).toHaveLength(0);

    hears(goodTranscript(phrase));
    const made = await call(gw, 'POST', '/voice-clone/recording', { token, audio: OGG });
    expect(made.status).toBe(201);
    expect(made.json.clone).toEqual(expect.objectContaining({ status: 'pending', method: 'recording', isDefault: false }));
    expect(provider.state.created).toEqual([{ name: `pgw ${id}`, filename: 'recording.ogg', bytes: 40_000 }]);
    expect(readdirSync(path.join(dataDir, 'voice-clones', id))).toEqual(['sample.ogg']);
    // the phrase is single-use
    expect((await call(gw, 'POST', '/voice-clone/recording', { token, audio: OGG })).status).toBe(409);
    // and good for only a handful of failed tries
    await call(gw, 'POST', '/voice-clone', { token, body: { method: 'recording' } });
    hears('Nothing like the phrase.');
    for (let i = 0; i < 5; i++) expect((await call(gw, 'POST', '/voice-clone/recording', { token, audio: OGG })).status).toBe(422);
    expect((await call(gw, 'POST', '/voice-clone/recording', { token, audio: OGG })).status).toBe(429);
    expect((await call(gw, 'POST', '/voice-clone/recording', { token, audio: OGG })).status).toBe(409);

    // undecided: listed and playable, but not what calls use
    expect((await call(gw, 'GET', '/voice-config', { token })).json).toEqual(expect.objectContaining({ ownVoice: 'pending', voice: expect.objectContaining({ id: 'marin' }) }));
    const preview = await call(gw, 'GET', '/voice-clone/preview', { token });
    expect(preview.headers.get('content-type')).toBe('audio/mpeg');
    expect(preview.bytes.toString()).toBe(`mp3:cloneVoice000001:${ENROLLMENT_AUDITION}`);
    expect((await call(gw, 'POST', '/voice-config', { token, body: { voice: 'mine' } })).status).toBe(400);

    // An empty POST is accepted whatever content type a proxy stamps on it; unknown content is not.
    const stamped = (body?: string) =>
      fetch(`${gw.baseUrl}/voice-clone/confirm`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/octet-stream' }, body });
    expect((await stamped('junk')).status).toBe(415);
    expect((await stamped()).status).toBe(200);
    const confirmed = await call(gw, 'POST', '/voice-clone/confirm', { token });
    expect(confirmed.json.clone).toEqual(expect.objectContaining({ status: 'active', isDefault: true }));
    const listed = await call(gw, 'GET', '/voices', { token });
    expect(listed.json.default).toBe('mine');
    expect(listed.json.voices[0]).toEqual(expect.objectContaining({ id: 'mine', name: 'Your voice', previewUrl: '/voice-clone/preview' }));

    // survives a restart
    await gw.close();
    const again = await setup({ dataDir, provider });
    void again;
    expect((await call(gw, 'GET', '/voice-clone', { token })).json.clone).toEqual(expect.objectContaining({ status: 'active', isDefault: true }));
  });

  it('speaks calls in the clone, as an AI assistant, and lets the owner switch away and back', async () => {
    const { mint, tts, model, hears } = await setup();
    const { token } = await mint('alpha');
    await cloneByRecording(token, hears);
    tts.spoken.length = 0;

    const dialed = await call(gw, 'POST', '/orchestrations', { token, body: { to: '+15550001111', goal: 'Book a table.', openingLine: 'Hi there. Do you have a table tonight?' } });
    expect(dialed.status).toBe(202);
    expect(dialed.json.voice).toBe('mine');
    // the gateway itself makes the first words say that an AI is speaking
    const opening = "Hi there. I'm an AI assistant. Do you have a table tonight?";
    await until(async () => tts.spoken.some((s) => s.text === opening));
    expect(tts.spoken.find((s) => s.text === opening)!.voice).toBe('cloneVoice000001');
    const instructions = model.sessions.at(-1)!.instructions as string;
    expect(instructions).toContain('You are their AI assistant, not them');
    expect(instructions).toContain('Never say or imply that you are that person');

    // another voice for one call, then as the default; no disclosure rule for a stock voice
    const cedar = await call(gw, 'POST', '/orchestrations', { token, body: { to: '+15550001111', goal: 'Book a table.', voice: 'cedar' } });
    expect(cedar.json.voice).toBe('cedar');
    await until(async () => model.sessions.length >= 2);
    expect(model.sessions.at(-1)!.instructions).not.toContain('AI assistant, not them');
    expect(tts.spoken.filter((s) => s.text.includes('AI assistant'))).toHaveLength(1);
    expect((await call(gw, 'POST', '/voice-config', { token, body: { voice: 'coral' } })).status).toBe(200);
    expect((await call(gw, 'GET', '/voice-config', { token })).json).toEqual(expect.objectContaining({ ownVoice: 'active', voice: expect.objectContaining({ id: 'coral' }) }));
    // ...still usable per call, and back as the default
    expect((await call(gw, 'POST', '/orchestrations', { token, body: { to: '+15550001111', goal: 'x', voice: 'mine' } })).json.voice).toBe('mine');
    const back = await call(gw, 'POST', '/voice-config', { token, body: { voice: 'mine' } });
    expect(back.json.voice).toEqual(expect.objectContaining({ id: 'mine' }));
    expect((await call(gw, 'GET', '/voices', { token })).json.default).toBe('mine');
    // and for answering incoming calls
    expect((await call(gw, 'POST', '/inbound-config', { token, body: { goal: 'Take a message.', voice: 'mine' } })).json.inbound.voice).toBe('mine');
  });

  it('keeps one client\'s clone out of every other client\'s reach', async () => {
    const { mint, tts, hears } = await setup();
    const a = await mint('alpha');
    const b = await mint('beta');
    await cloneByRecording(a.token, hears);
    tts.spoken.length = 0;

    expect((await call(gw, 'GET', '/voices', { token: b.token })).json.voices.some((v: { id: string }) => v.id === 'mine' || v.id.includes('cloneVoice'))).toBe(false);
    expect((await call(gw, 'GET', '/voice-clone/preview', { token: b.token })).status).toBe(404);
    expect((await call(gw, 'POST', '/voice-config', { token: b.token, body: { voice: 'elevenlabs:cloneVoice000001' } })).status).toBe(400);
    expect((await call(gw, 'POST', '/voice-config', { token: b.token, body: { voice: 'mine' } })).status).toBe(400);
    const dialed = await call(gw, 'POST', '/orchestrations', { token: b.token, body: { to: '+15550001111', goal: 'x', voice: 'elevenlabs:cloneVoice000001' } });
    expect(dialed.json.voice).toBe('marin');
    expect(dialed.json.warnings[0]).toContain('unknown voice');
    const own = await call(gw, 'POST', '/orchestrations', { token: b.token, body: { to: '+15550001111', goal: 'x', voice: 'mine' } });
    expect(own.json.voice).toBe('marin');
    expect(own.json.warnings[0]).toContain('no cloned voice');
    expect(tts.spoken.some((s) => s.voice === 'cloneVoice000001')).toBe(false);
  });

  it('deletes the clone at the provider and on disk, and falls back to the server voice', async () => {
    const dataDir = mkdtempSync(path.join(tmpdir(), 'pgw-clone-'));
    const { mint, provider, hears } = await setup({ dataDir });
    const { id, token } = await mint('alpha');
    await cloneByRecording(token, hears);
    const gone = await call(gw, 'DELETE', '/voice-clone', { token });
    expect(gone.json).toEqual(expect.objectContaining({ removed: true, voice: expect.objectContaining({ id: 'marin' }) }));
    expect(provider.state.removed).toEqual(['cloneVoice000001']);
    expect(existsSync(path.join(dataDir, 'voice-clones', id))).toBe(false);
    expect((await call(gw, 'GET', '/voice-clone', { token })).json.clone).toBeNull();
    expect((await call(gw, 'GET', '/voices', { token })).json.default).toBe('marin');

    // a new clone replaces an old one; removing the client or changing its owner removes the voice
    await cloneByRecording(token, hears);
    await cloneByRecording(token, hears);
    expect(provider.state.removed).toEqual(['cloneVoice000001', 'cloneVoice000002']);
    await call(gw, 'PUT', `/clients/${id}/owner-number`, { token: ADMIN, body: { phoneNumber: OWNER } });
    expect(provider.state.removed).toHaveLength(2);
    const moved = await call(gw, 'PUT', `/clients/${id}/owner-number`, { token: ADMIN, body: { phoneNumber: '+15557770002' } });
    expect(moved.json.voiceCloneRemoved).toBe(true);
    expect(provider.state.removed).toEqual(['cloneVoice000001', 'cloneVoice000002', 'cloneVoice000003']);
    await cloneByRecording(token, hears);
    const listed = await call(gw, 'GET', '/voice-clones', { token: ADMIN });
    expect(listed.json).toEqual(expect.objectContaining({ count: 1, capacity: { allowed: true, used: 1, limit: 10 } }));
    await call(gw, 'DELETE', `/clients/${id}`, { token: ADMIN });
    expect(provider.state.removed).toHaveLength(4);
  });

  it('explains a provider refusal and a full account instead of making a voice', async () => {
    const provider = fakeProvider({ refuse: () => new CloneRefused('verification', 'the speech provider wants its own identity verification'), limit: 1 });
    const { mint, hears } = await setup({ provider });
    const a = await mint('alpha', OWNER);
    const started = await call(gw, 'POST', '/voice-clone', { token: a.token, body: { method: 'recording' } });
    hears(goodTranscript(started.json.phrase as string));
    const refused = await call(gw, 'POST', '/voice-clone/recording', { token: a.token, audio: OGG });
    expect(refused.status).toBe(422);
    expect(refused.json.error).toContain('identity verification');
    expect(refused.json.suggestion).toContain('"method": "call"');
    expect((await call(gw, 'GET', '/voice-clone', { token: a.token })).json.lastAttempt).toEqual(expect.objectContaining({ method: 'recording', result: 'refused by the speech provider' }));

    provider.state.used = 1;
    const full = await call(gw, 'POST', '/voice-clone', { token: a.token, body: { method: 'call' } });
    expect(full.status).toBe(503);
    expect(full.json.error).toContain('in use');
    expect(gw.twilioApi.mediaClients).toHaveLength(0);
  });

  it('keeps nothing from a cloning call that ends without consent, and hides the call from the ordinary call list', async () => {
    const model = textModel(() => ({ text: 'No problem, nothing was recorded. Goodbye.', calls: [{ name: 'end_call' }] }));
    const { mint, provider, tts } = await setup({
      model,
      framePacingMs: 5,
      script: [{ pauseMs: 300 }, { speak: { text: 'No thanks', durationMs: 700 } }, { pauseMs: 6000 }, { hangup: true }],
    });
    const { token } = await mint('alpha', OWNER);
    const started = await call(gw, 'POST', '/voice-clone', { token, body: { method: 'call' } });
    expect(started.status).toBe(202);
    expect(started.json.to).toBe('number ending 0001');
    expect((await call(gw, 'POST', '/voice-clone', { token, body: { method: 'call' } })).status).toBe(409);
    const record = await until(async () => {
      const r = (await call(gw, 'GET', started.json.statusUrl as string, { token })).json;
      return r.status === 'ended' && r;
    });
    expect(record.kind).toBe('voice-enrollment');
    expect(record.to).toBe(OWNER);
    expect(tts.spoken[1]).toEqual({ voice: 'guideVoice12345', text: ENROLLMENT_OPENING });
    expect(model.sessions.at(-1)!.instructions).toContain('voice setup guide');
    expect(model.sessions.at(-1)!.tools.map((t: { name: string }) => t.name)).toEqual(
      expect.arrayContaining(['record_consent', 'recording_status', 'create_voice', 'keep_voice', 'try_again', 'discard_voice']),
    );
    const after = await until(async () => {
      const s = (await call(gw, 'GET', '/voice-clone', { token })).json;
      return s.lastAttempt && s;
    });
    expect(after.lastAttempt).toEqual(expect.objectContaining({ method: 'call', result: 'no consent given' }));
    expect(after.clone).toBeNull();
    expect(provider.state.created).toHaveLength(0);
    expect((await call(gw, 'GET', '/orchestrations', { token })).json.count).toBe(0);
    expect((await call(gw, 'GET', '/orchestrations?kind=voice-enrollment', { token })).json.count).toBe(1);
  });

  it('on the call: records after consent, builds the voice, plays it back in the clone and keeps it', async () => {
    let stage = 'consent';
    const model = textModel((out) => {
      if (out?.includes('recording has started')) return (stage = 'asking'), { text: 'Tell me about your day.' };
      if (out?.includes('call create_voice now')) return { calls: [{ name: 'create_voice' }] };
      if (out?.includes('more needed')) return (stage = 'asking'), { text: 'Tell me more.' };
      if (out?.includes('now speaking in it')) return (stage = 'audition'), { text: `${ENROLLMENT_AUDITION} Keep it?` };
      if (out?.includes('Kept')) return (stage = 'done'), { text: 'Saved. Goodbye.', calls: [{ name: 'end_call' }] };
      if (stage === 'consent') return { calls: [{ name: 'record_consent', args: '{"words":"Yes, I agree."}' }] };
      if (stage === 'asking') return { calls: [{ name: 'recording_status' }] };
      if (stage === 'audition') return { calls: [{ name: 'keep_voice' }] };
      return { text: 'Okay.' };
    });
    const dataDir = mkdtempSync(path.join(tmpdir(), 'pgw-clone-'));
    const { mint, provider, tts } = await setup({
      model,
      dataDir,
      framePacingMs: 20,
      script: [
        { pauseMs: 400 },
        { speak: { text: 'Yes, I agree.', durationMs: 800 } },
        { pauseMs: 3500 },
        { speak: { text: 'My day started early and went on for a while.', durationMs: 3200 } },
        { pauseMs: 5000 },
        { speak: { text: 'Keep it.', durationMs: 800 } },
        { pauseMs: 8000 },
        { hangup: true },
      ],
    });
    const { id, token } = await mint('alpha', OWNER);
    const started = await call(gw, 'POST', '/voice-clone', { token, body: { method: 'call' } });
    expect(started.status).toBe(202);
    const done = await until(async () => {
      const s = (await call(gw, 'GET', '/voice-clone', { token })).json;
      return s.lastAttempt && s;
    }, 40_000);
    expect(done.lastAttempt).toEqual(expect.objectContaining({ method: 'call', result: 'kept' }));
    expect(done.clone).toEqual(expect.objectContaining({ status: 'active', method: 'call', isDefault: true }));
    expect(done.clone.speechSeconds).toBeGreaterThanOrEqual(2);
    // the upload was the owner's speech from the phone line, as a WAV
    expect(provider.state.created).toHaveLength(1);
    expect(provider.state.created[0]).toEqual(expect.objectContaining({ name: `pgw ${id}`, filename: 'voice.wav' }));
    expect(provider.state.created[0]!.bytes).toBeGreaterThan(2 * 16_000);
    expect(readdirSync(path.join(dataDir, 'voice-clones', id))).toEqual(['sample.wav']);
    // the guide spoke first; from the audition on, the clone spoke
    const audition = tts.spoken.find((s) => s.text.startsWith(ENROLLMENT_AUDITION))!;
    expect(audition.voice).toBe('cloneVoice000001');
    expect(tts.spoken.find((s) => s.text === 'Tell me about your day.')!.voice).toBe('guideVoice12345');
    expect((await call(gw, 'GET', '/voices', { token })).json.default).toBe('mine');
    const record = (await call(gw, 'GET', started.json.statusUrl as string, { token })).json;
    expect(record.status).toBe('ended');
  }, 60_000);
});
