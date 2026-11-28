/**
 * Collects one person's speech from a phone call for cloning their voice:
 * only what they say while nobody else is audible, with the silences between
 * taken out (a clone learns nothing from a pause).
 */
const FRAME_MS = 20;
/** Kept from before speech starts, so first syllables are whole. */
const LEAD_FRAMES = 6;
/** Kept after speech stops: word endings, and the natural gap between phrases. */
const TAIL_FRAMES = 12;
/** Speech shorter than this is a cough or a click. */
const MIN_BURST_FRAMES = 8;
const MAX_KEPT_MS = 5 * 60_000;

export class VoiceSampleRecorder {
  private readonly kept: Uint8Array[] = [];
  private lead: Uint8Array[] = [];
  /** A run of speech not yet known to be long enough to keep. */
  private burst: Uint8Array[] = [];
  private burstLoud = 0;
  private tail = 0;
  private speechFrames = 0;
  private recording = false;

  /** Start (or resume) keeping speech. Nothing is kept before this is called. */
  start(): void {
    this.recording = true;
  }

  stop(): void {
    this.recording = false;
    this.flushBurst();
  }

  /** Throw away everything collected so far. */
  reset(): void {
    this.kept.length = 0;
    this.lead = [];
    this.burst = [];
    this.burstLoud = 0;
    this.tail = 0;
    this.speechFrames = 0;
  }

  /** One inbound frame. `clear` is false when someone else's sound may be mixed in. */
  push(mulaw: Uint8Array, info: { loud: boolean; clear: boolean }): void {
    if (!this.recording) return;
    if (!info.clear) {
      // Whatever was building is cut short by the other voice: keep it only if it stands on its own.
      this.flushBurst();
      this.lead = [];
      this.tail = 0;
      return;
    }
    const frame = new Uint8Array(mulaw);
    if (info.loud) {
      if (this.burst.length === 0) this.burst.push(...this.lead);
      this.lead = [];
      this.burst.push(frame);
      this.burstLoud++;
      this.tail = TAIL_FRAMES;
      return;
    }
    if (this.tail > 0) {
      this.burst.push(frame);
      if (--this.tail === 0) this.flushBurst();
      return;
    }
    this.lead.push(frame);
    if (this.lead.length > LEAD_FRAMES) this.lead.shift();
  }

  private flushBurst(): void {
    if (this.burstLoud >= MIN_BURST_FRAMES && this.keptMs < MAX_KEPT_MS) {
      this.kept.push(...this.burst);
      this.speechFrames += this.burstLoud;
    }
    this.burst = [];
    this.burstLoud = 0;
    this.tail = 0;
  }

  /**
   * Length of the recording so far, in ms: speech with the short gaps between
   * its phrases (long silences and anything not kept are not in it).
   */
  get keptMs(): number {
    return (this.kept.length + (this.burstLoud >= MIN_BURST_FRAMES ? this.burst.length : 0)) * FRAME_MS;
  }

  /** Of that, the time someone was actually making sound. */
  get speechMs(): number {
    return (this.speechFrames + this.burstLoud) * FRAME_MS;
  }

  /** Everything kept, as 8kHz mu-law. */
  audio(): Uint8Array {
    const frames = this.burstLoud >= MIN_BURST_FRAMES ? [...this.kept, ...this.burst] : this.kept;
    const out = new Uint8Array(frames.reduce((n, f) => n + f.length, 0));
    let offset = 0;
    for (const f of frames) {
      out.set(f, offset);
      offset += f.length;
    }
    return out;
  }
}
