import { CloneRefused, ElevenLabsCloner } from '../../src/voices/voiceClones';

interface Sent {
  url: string;
  method: string;
  body?: unknown;
  headers?: Record<string, string>;
}

function cloner(respond: (sent: Sent) => { status: number; json?: unknown; bytes?: Buffer }): { cloner: ElevenLabsCloner; sent: Sent[] } {
  const sent: Sent[] = [];
  const fetchFn = async (url: string, init?: { method?: string; headers?: Record<string, string>; body?: unknown }) => {
    const request = { url, method: init?.method ?? 'GET', body: init?.body, headers: init?.headers };
    sent.push(request);
    const res = respond(request);
    return {
      ok: res.status >= 200 && res.status < 300,
      status: res.status,
      json: async () => res.json ?? {},
      arrayBuffer: async () => {
        const b = res.bytes ?? Buffer.alloc(0);
        return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;
      },
    };
  };
  return { cloner: new ElevenLabsCloner('sk_secret', 'eleven_flash_v2_5', fetchFn, 'https://el.test'), sent };
}

const AUDIO = { name: 'pgw alpha', audio: Buffer.from('RIFFdata'), filename: 'voice.wav', contentType: 'audio/wav' };

describe('ElevenLabsCloner', () => {
  it('uploads the speech as a named file and returns the new voice id', async () => {
    const { cloner: c, sent } = cloner(() => ({ status: 200, json: { voice_id: 'abcDEF1234567890', requires_verification: false } }));
    expect(await c.create(AUDIO)).toEqual({ voiceId: 'abcDEF1234567890' });
    expect(sent[0]!.url).toBe('https://el.test/v1/voices/add');
    expect(sent[0]!.headers).toEqual({ 'xi-api-key': 'sk_secret' });
    const form = sent[0]!.body as FormData;
    expect(form.get('name')).toBe('pgw alpha');
    expect(form.get('remove_background_noise')).toBe('false');
    const file = form.get('files') as File;
    expect(file.name).toBe('voice.wav');
    expect(file.type).toBe('audio/wav');
  });

  it('deletes and refuses a voice the provider wants to verify itself', async () => {
    const { cloner: c, sent } = cloner((s) => (s.method === 'POST' ? { status: 200, json: { voice_id: 'abcDEF1234567890', requires_verification: true } } : { status: 200 }));
    const error = await c.create(AUDIO).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(CloneRefused);
    expect((error as CloneRefused).reason).toBe('verification');
    expect(sent.map((s) => `${s.method} ${s.url}`)).toEqual(['POST https://el.test/v1/voices/add', 'DELETE https://el.test/v1/voices/abcDEF1234567890']);
  });

  it('deletes and refuses a voice that matches a protected library voice', async () => {
    const { cloner: c, sent } = cloner((s) =>
      s.method === 'POST' ? { status: 200, json: { voice_id: 'abcDEF1234567890', requires_verification: true, library_voice_match: { library_voice_id: 'x' } } } : { status: 200 },
    );
    const error = (await c.create(AUDIO).catch((e: unknown) => e)) as CloneRefused;
    expect(error.reason).toBe('protected_voice');
    expect(sent).toHaveLength(2);
  });

  it('reports audio the provider rejects as a refusal, without leaking the key', async () => {
    const { cloner: c } = cloner(() => ({ status: 422, json: { detail: { status: 'invalid_audio', message: 'bad file for key sk_secret' } } }));
    const error = (await c.create(AUDIO).catch((e: unknown) => e)) as CloneRefused;
    expect(error).toBeInstanceOf(CloneRefused);
    expect(error.reason).toBe('bad_audio');
    expect(error.message).not.toContain('sk_secret');
  });

  it('treats a voice that is already gone as deleted', async () => {
    const gone = cloner(() => ({ status: 400, json: { detail: { status: 'voice_does_not_exist', message: 'gone' } } }));
    await expect(gone.cloner.remove('abcDEF1234567890')).resolves.toBeUndefined();
    const broken = cloner(() => ({ status: 500, json: { detail: { status: 'server_error', message: 'boom' } } }));
    await expect(broken.cloner.remove('abcDEF1234567890')).rejects.toThrow('boom');
    await expect(broken.cloner.remove('../etc')).rejects.toThrow('malformed');
  });

  it('reads how many cloned voices the account has room for', async () => {
    const { cloner: c } = cloner(() => ({ status: 200, json: { can_use_instant_voice_cloning: true, voice_slots_used: 3, voice_limit: 10 } }));
    expect(await c.capacity()).toEqual({ allowed: true, used: 3, limit: 10 });
  });

  it('renders a listening sample as an MP3', async () => {
    const { cloner: c, sent } = cloner(() => ({ status: 200, bytes: Buffer.from('ID3audio') }));
    const sample = await c.sample('abcDEF1234567890', 'Hello there.');
    expect(sample.contentType).toBe('audio/mpeg');
    expect(sample.audio.toString()).toBe('ID3audio');
    expect(sent[0]!.url).toContain('/v1/text-to-speech/abcDEF1234567890?output_format=mp3');
    expect(JSON.parse(sent[0]!.body as string)).toEqual({ text: 'Hello there.', model_id: 'eleven_flash_v2_5' });
  });
});
