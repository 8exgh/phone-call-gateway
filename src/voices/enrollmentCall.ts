import type { LocalTool } from '../realtime/realtimeAgent';
import { VoiceSampleRecorder } from './sampleRecorder';
import { CloneRefused } from './voiceClones';

/**
 * The call in which a person's voice is cloned: they agree, they talk for a
 * minute, the clone is made while they wait, and it speaks to them so they can
 * keep it, try again, or throw it away. This is the script and the tools the
 * voice agent runs it with; the caller of this module supplies the cloning and
 * the switch of the call's voice.
 */

export const ENROLLMENT_OPENING =
  "Hi, this is the voice setup you asked your assistant for. I'll record about a minute of you talking, make a copy of your voice, and play it back to you. Do you agree to have your voice recorded and cloned for your assistant's phone calls?";

export const ENROLLMENT_AUDITION =
  'This is how I sound as you. I can book appointments, chase refunds and wait on hold, all in this voice.';

export const ENROLLMENT_PROMPT = `You are the voice setup guide for an AI assistant. The person you are calling asked their assistant to clone their voice, and this call does it. Your opening line has already asked whether they agree to be recorded and cloned.

Follow these steps in order. The tools tell you where you are; do what their results say.

1. Consent. If they clearly agree, call record_consent with the words they used. If they decline, are unsure, or are plainly not the person who asked for this, tell them nothing was recorded, say goodbye and call end_call. Never call record_consent without a clear yes.

2. Get them talking. Recording starts once consent is recorded. Tell them once: "Just talk the way you normally do on the phone; long answers are best, a minute on each is perfect." Then ask ONE open question that takes a long answer, for example: what their day has been like so far, how they would want you to introduce yourself when booking something for them, a trip they enjoyed, or what they do for work and how they got into it. Pick a different question each time; never repeat one.
   Nothing is recorded while you speak, so keep your own turns to a few words plus the next question, never comment on what they said, and never say "mm-hmm" while they talk. When an answer has ended, move straight on to the next question.
   Keep going until a note from the phone system says the recording is complete. (If they ask how much longer, recording_status tells you.)

3. Build. As soon as the phone system says the recording is complete, call create_voice (say nothing else in that turn; the caller is told to wait).

4. Play it back. When create_voice succeeds you are speaking in THEIR cloned voice from then on. Say exactly the line the result gives you, then ask: keep it, try again, or discard it?
   - keep: call keep_voice.
   - try again: call try_again, then go back to step 2 for more speech.
   - discard: call discard_voice.
   If they are unsure, the voice is kept aside undecided and their assistant will ask them later; tell them so.

5. Finish: confirm in one sentence what happened, say goodbye and call end_call.

If a tool reports a failure, tell them plainly what went wrong in one sentence, that nothing was kept unless the result says otherwise, and that their assistant can try again; then say goodbye and call end_call.
If you reach voicemail, leave one short message saying the voice setup call was missed and they can ask their assistant to try again, then call end_call.
These steps are the objective of this call. Asking open questions and waiting through long answers is the job here, not small talk.`;

export interface EnrollmentOutcome {
  consent: { at: string; words: string } | null;
  /** A clone that exists at the provider when the call ends. */
  voiceId: string | null;
  decision: 'keep' | 'discard' | null;
  speechSeconds: number;
  /** Why no voice was made, when one was attempted. */
  failure?: string;
}

export interface EnrollmentDeps {
  /** Make a voice from this speech (8kHz mu-law) and switch the call to speak with it. Returns its id. */
  createVoice(sample: Uint8Array): Promise<string>;
  /** Delete a voice made on this call and switch the call back to the guide's voice. */
  discardVoice(voiceId: string): Promise<void>;
  /** Tell the guide something without anyone speaking (a note from the phone system). */
  tell?(text: string): void;
  /** Length of recording needed before a clone is attempted (default 60s) ... */
  targetSpeechMs?: number;
  /** ... and how much more is asked for on each "try again" (default 30s). */
  retrySpeechMs?: number;
}

const str = (description: string): Record<string, unknown> => ({ type: 'string', description });

export class VoiceEnrollmentCall {
  readonly recorder = new VoiceSampleRecorder();
  private consent: { at: string; words: string } | null = null;
  private voiceId: string | null = null;
  private decision: 'keep' | 'discard' | null = null;
  private failure: string | undefined;
  private targetMs: number;
  private readonly retryMs: number;
  /** The guide has been told there is enough for the current target. */
  private announced = false;

  constructor(private readonly deps: EnrollmentDeps) {
    this.targetMs = deps.targetSpeechMs ?? 60_000;
    this.retryMs = deps.retrySpeechMs ?? 30_000;
  }

  outcome(): EnrollmentOutcome {
    return {
      consent: this.consent,
      voiceId: this.voiceId,
      decision: this.decision,
      speechSeconds: Math.round(this.recorder.keptMs / 1000),
      ...(this.failure ? { failure: this.failure } : {}),
    };
  }

  /** One inbound frame of the call. Tells the guide, once, when there is enough. */
  onCallerAudio(mulaw: Uint8Array, info: { loud: boolean; clear: boolean }): void {
    this.recorder.push(mulaw, info);
    if (this.consent && !this.voiceId && !this.announced && this.recorder.keptMs >= this.targetMs) {
      this.announced = true;
      this.deps.tell?.('The recording is complete. When they finish what they are saying, call create_voice.');
    }
  }

  private status(): string {
    const have = Math.round(this.recorder.keptMs / 1000);
    const need = Math.ceil((this.targetMs - this.recorder.keptMs) / 1000);
    if (need <= 0) return `${have} seconds recorded. That is enough: call create_voice now.`;
    return `${have} seconds recorded; about ${need} more needed. Ask another open question and let them talk.`;
  }

  tools(): LocalTool[] {
    const none = { type: 'object', properties: {} };
    return [
      {
        name: 'record_consent',
        thenReply: 'if-silent',
        description: 'Record that the person clearly agreed to have their voice recorded and cloned. Recording starts when this is called.',
        parameters: { type: 'object', properties: { words: str('What they said to agree, as closely as you heard it') }, required: ['words'] },
        run: (args) => {
          let words = '';
          try {
            words = String((JSON.parse(args) as { words?: unknown }).words ?? '').slice(0, 300);
          } catch {
            /* malformed arguments: no words */
          }
          if (!words.trim()) return 'Not recorded: pass the words they used to agree.';
          this.consent ??= { at: new Date().toISOString(), words };
          this.recorder.start();
          return 'Consent recorded and recording has started. Tell them to talk the way they normally do on the phone, then ask your first open question.';
        },
      },
      {
        name: 'recording_status',
        thenReply: 'if-silent',
        description: 'How much has been recorded and how much more is needed. Only for when they ask; you are told when the recording is complete.',
        parameters: none,
        run: () => (this.consent ? this.status() : 'Nothing is being recorded: consent has not been recorded yet.'),
      },
      {
        name: 'create_voice',
        description: 'Build the cloned voice from what has been recorded. Takes a few seconds. After it succeeds, you speak in the cloned voice.',
        parameters: none,
        holdLine: 'Thanks, that is plenty. Give me a few seconds while I build your voice.',
        run: async () => {
          if (!this.consent) return 'Not built: consent has not been recorded.';
          if (this.voiceId) return 'A voice was already built on this call. Ask whether to keep it, try again or discard it.';
          if (this.recorder.keptMs < this.targetMs) return `Not built: ${this.status()}`;
          this.recorder.stop();
          try {
            this.voiceId = await this.deps.createVoice(this.recorder.audio());
          } catch (error) {
            this.failure = (error as Error).message;
            return error instanceof CloneRefused
              ? `The voice could not be built: ${this.failure}. Nothing was kept. Tell them, and that their assistant can help them try another way.`
              : `The voice could not be built because of a technical problem (${this.failure}). Nothing was kept. Tell them their assistant can try again later.`;
          }
          return `The voice is built and you are now speaking in it. Say exactly: "${ENROLLMENT_AUDITION}" Then ask whether they want to keep it, try again, or discard it.`;
        },
      },
      {
        name: 'keep_voice',
        thenReply: 'if-silent',
        description: 'They want to keep the cloned voice: make it the default voice for their assistant\'s calls.',
        parameters: none,
        run: () => {
          if (!this.voiceId) return 'There is no voice to keep yet.';
          this.decision = 'keep';
          return 'Kept. From now on their assistant\'s calls use this voice. Tell them that, and that they can switch to another voice or delete this one any time by asking their assistant. Then say goodbye and call end_call.';
        },
      },
      {
        name: 'try_again',
        description: 'They do not like the cloned voice and want another attempt with more of their speech.',
        parameters: none,
        run: async () => {
          if (!this.voiceId) return 'There is no voice to redo yet.';
          const old = this.voiceId;
          this.voiceId = null;
          this.decision = null;
          await this.deps.discardVoice(old);
          this.targetMs = this.recorder.keptMs + this.retryMs;
          this.announced = false;
          this.recorder.start();
          return `That version is deleted and you are back in your own guide voice. Recording again, adding to what you have: about ${Math.round(this.retryMs / 1000)} more seconds needed. Ask a new open question.`;
        },
      },
      {
        name: 'discard_voice',
        thenReply: 'if-silent',
        description: 'They do not want a cloned voice: delete it and keep nothing.',
        parameters: none,
        run: async () => {
          const old = this.voiceId;
          this.voiceId = null;
          this.decision = 'discard';
          this.recorder.stop();
          this.recorder.reset();
          if (old) await this.deps.discardVoice(old);
          return 'Deleted: no voice and no recording was kept. Tell them that, say goodbye and call end_call.';
        },
      },
    ];
  }
}
