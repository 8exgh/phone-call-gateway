/**
 * Cloning a person's own voice: the provider seam, and the ElevenLabs
 * implementation (instant voice cloning).
 */

export interface CloneCapacity {
  /** The speech account's plan includes cloning. */
  allowed: boolean;
  /** Custom voices in use / allowed on the account (shared by every client). */
  used: number;
  limit: number;
}

/** The provider would not make, or would not let us use, a voice from this audio. */
export class CloneRefused extends Error {
  constructor(
    readonly reason: 'verification' | 'protected_voice' | 'bad_audio' | 'no_capacity' | 'not_allowed',
    message: string,
  ) {
    super(message);
  }
}

export interface CloneProvider {
  /** Prefix of the voice ids it makes ("elevenlabs"). */
  readonly provider: string;
  capacity(): Promise<CloneCapacity>;
  /** Returns the provider's voice id (no prefix). Throws CloneRefused when the audio is not accepted. */
  create(opts: { name: string; description?: string; audio: Buffer; filename: string; contentType: string }): Promise<{ voiceId: string }>;
  /** Deleting a voice that is already gone is not an error. */
  remove(voiceId: string): Promise<void>;
  /** A spoken sample at full quality, for listening to outside a phone call. */
  sample(voiceId: string, text: string): Promise<{ audio: Buffer; contentType: string }>;
}

type FetchLike = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: unknown; signal?: AbortSignal }) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
  arrayBuffer(): Promise<ArrayBuffer>;
}>;

interface ElevenError {
  detail?: { status?: string; message?: string } | string;
}

export class ElevenLabsCloner implements CloneProvider {
  readonly provider = 'elevenlabs';

  constructor(
    private readonly apiKey: string,
    private readonly model = 'eleven_flash_v2_5',
    private readonly fetchFn: FetchLike = fetch as unknown as FetchLike,
    private readonly host = 'https://api.elevenlabs.io',
  ) {}

  private describe(status: number, body: unknown): string {
    const detail = (body as ElevenError | null)?.detail;
    const text = typeof detail === 'string' ? detail : (detail?.message ?? detail?.status ?? 'request failed');
    return `ElevenLabs HTTP ${status}: ${text}`.replaceAll(this.apiKey, '[redacted]').slice(0, 300);
  }

  async capacity(): Promise<CloneCapacity> {
    const res = await this.fetchFn(`${this.host}/v1/user/subscription`, {
      headers: { 'xi-api-key': this.apiKey },
      signal: AbortSignal.timeout(8000),
    });
    const body = (await res.json().catch(() => ({}))) as {
      can_use_instant_voice_cloning?: boolean;
      voice_slots_used?: number;
      voice_limit?: number;
    };
    if (!res.ok) throw new Error(this.describe(res.status, body));
    return {
      allowed: body.can_use_instant_voice_cloning === true,
      used: body.voice_slots_used ?? 0,
      limit: body.voice_limit ?? 0,
    };
  }

  async create(opts: { name: string; description?: string; audio: Buffer; filename: string; contentType: string }): Promise<{ voiceId: string }> {
    const form = new FormData();
    form.set('name', opts.name);
    if (opts.description) form.set('description', opts.description);
    // The speech is a person talking into a phone or a voice note: denoising clean speech makes clones worse.
    form.set('remove_background_noise', 'false');
    form.append('files', new Blob([new Uint8Array(opts.audio)], { type: opts.contentType }), opts.filename);
    const res = await this.fetchFn(`${this.host}/v1/voices/add`, {
      method: 'POST',
      headers: { 'xi-api-key': this.apiKey },
      body: form,
      signal: AbortSignal.timeout(60_000),
    });
    const body = (await res.json().catch(() => ({}))) as {
      voice_id?: string;
      requires_verification?: boolean;
      library_voice_match?: unknown;
    } & ElevenError;
    if (!res.ok || !body.voice_id) {
      const message = this.describe(res.status, body);
      if (res.status === 400 || res.status === 422) throw new CloneRefused('bad_audio', message);
      throw new Error(message);
    }
    if (!/^[A-Za-z0-9]{10,40}$/.test(body.voice_id)) throw new Error('ElevenLabs returned a malformed voice id');
    // A voice that needs the provider's own verification cannot speak; do not leave it occupying a slot.
    if (body.library_voice_match) {
      await this.remove(body.voice_id).catch(() => undefined);
      throw new CloneRefused('protected_voice', 'the recording matches a protected voice in the provider\'s library');
    }
    if (body.requires_verification) {
      await this.remove(body.voice_id).catch(() => undefined);
      throw new CloneRefused('verification', 'the speech provider wants its own identity verification before it will use this recording');
    }
    return { voiceId: body.voice_id };
  }

  async remove(voiceId: string): Promise<void> {
    if (!/^[A-Za-z0-9]{10,40}$/.test(voiceId)) throw new Error('malformed voice id');
    const res = await this.fetchFn(`${this.host}/v1/voices/${voiceId}`, {
      method: 'DELETE',
      headers: { 'xi-api-key': this.apiKey },
      signal: AbortSignal.timeout(15_000),
    });
    if (res.ok || res.status === 404) return;
    const body = await res.json().catch(() => ({}));
    // ElevenLabs answers 400 "voice_does_not_exist" for a voice already deleted.
    const status = ((body as ElevenError).detail as { status?: string } | undefined)?.status ?? '';
    if (/not_found|does_not_exist/.test(status)) return;
    throw new Error(this.describe(res.status, body));
  }

  async sample(voiceId: string, text: string): Promise<{ audio: Buffer; contentType: string }> {
    if (!/^[A-Za-z0-9]{10,40}$/.test(voiceId)) throw new Error('malformed voice id');
    const res = await this.fetchFn(`${this.host}/v1/text-to-speech/${voiceId}?output_format=mp3_44100_128`, {
      method: 'POST',
      headers: { 'xi-api-key': this.apiKey, 'content-type': 'application/json' },
      body: JSON.stringify({ text, model_id: this.model }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new Error(this.describe(res.status, await res.json().catch(() => ({}))));
    return { audio: Buffer.from(await res.arrayBuffer()), contentType: 'audio/mpeg' };
  }
}
