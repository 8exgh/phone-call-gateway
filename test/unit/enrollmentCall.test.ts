import { ENROLLMENT_AUDITION, VoiceEnrollmentCall } from '../../src/voices/enrollmentCall';
import { CloneRefused } from '../../src/voices/voiceClones';

const frame = new Uint8Array(160).fill(1);
function talk(call: VoiceEnrollmentCall, seconds: number): void {
  for (let i = 0; i < seconds * 50; i++) call.onCallerAudio(frame, { loud: true, clear: true });
}

function setup(overrides: { createVoice?: (sample: Uint8Array) => Promise<string> } = {}) {
  const created: number[] = [];
  const discarded: string[] = [];
  const told: string[] = [];
  const call = new VoiceEnrollmentCall({
    tell: (text) => void told.push(text),
    createVoice: overrides.createVoice ?? (async (sample) => (created.push(sample.length), `voice${created.length}`)),
    discardVoice: async (id) => void discarded.push(id),
    targetSpeechMs: 10_000,
    retrySpeechMs: 5_000,
  });
  const tools = call.tools();
  const run = (name: string, args = '{}'): Promise<string> => Promise.resolve(tools.find((t) => t.name === name)!.run(args));
  return { call, run, created, discarded, told };
}

describe('VoiceEnrollmentCall', () => {
  it('records nothing and builds nothing before consent', async () => {
    const { call, run, created } = setup();
    talk(call, 20);
    expect(await run('recording_status')).toContain('consent has not been recorded');
    expect(await run('create_voice')).toContain('consent has not been recorded');
    expect(await run('record_consent', '{"words":""}')).toContain('Not recorded');
    expect(created).toEqual([]);
    expect(call.outcome()).toEqual({ consent: null, voiceId: null, decision: null, speechSeconds: 0 });
  });

  it('walks from consent through enough speech to a kept voice', async () => {
    const { call, run, created } = setup();
    expect(await run('record_consent', '{"words":"Yes, I agree."}')).toContain('recording has started');
    talk(call, 4);
    expect(await run('recording_status')).toContain('about 6 more needed');
    expect(await run('create_voice')).toContain('Not built');
    talk(call, 7);
    expect(await run('recording_status')).toContain('call create_voice now');
    expect(await run('create_voice')).toContain(ENROLLMENT_AUDITION);
    expect(created).toEqual([11 * 50 * 160]);
    expect(await run('keep_voice')).toContain('Kept');
    const outcome = call.outcome();
    expect(outcome).toEqual(expect.objectContaining({ voiceId: 'voice1', decision: 'keep', speechSeconds: 11 }));
    expect(outcome.consent?.words).toBe('Yes, I agree.');
  });

  it('tells the guide once when enough is recorded, and again after a "try again"', async () => {
    const { call, run, told } = setup();
    talk(call, 20); // before consent: not recorded, nothing to announce
    expect(told).toEqual([]);
    await run('record_consent', '{"words":"yes"}');
    talk(call, 9);
    expect(told).toEqual([]);
    talk(call, 5);
    expect(told).toEqual(['The recording is complete. When they finish what they are saying, call create_voice.']);
    await run('create_voice');
    await run('try_again');
    talk(call, 4);
    expect(told).toHaveLength(1);
    talk(call, 2);
    expect(told).toHaveLength(2);
  });

  it('on "try again" deletes that version and asks for more speech on top of what it has', async () => {
    const { call, run, created, discarded } = setup();
    await run('record_consent', '{"words":"yes"}');
    talk(call, 10);
    await run('create_voice');
    expect(await run('try_again')).toContain('about 5 more seconds');
    expect(discarded).toEqual(['voice1']);
    expect(call.outcome().voiceId).toBeNull();
    expect(await run('create_voice')).toContain('Not built');
    talk(call, 5);
    expect(await run('create_voice')).toContain('now speaking in it');
    expect(created).toEqual([10 * 50 * 160, 15 * 50 * 160]);
    expect(call.outcome().voiceId).toBe('voice2');
  });

  it('on "discard" deletes the voice and the recording', async () => {
    const { call, run, discarded } = setup();
    await run('record_consent', '{"words":"yes"}');
    talk(call, 10);
    await run('create_voice');
    expect(await run('discard_voice')).toContain('no voice and no recording was kept');
    expect(discarded).toEqual(['voice1']);
    expect(call.outcome()).toEqual(expect.objectContaining({ voiceId: null, decision: 'discard', speechSeconds: 0 }));
    expect(call.recorder.audio().length).toBe(0);
  });

  it('tells the guide plainly when the voice cannot be built, and keeps nothing', async () => {
    const { call, run } = setup({ createVoice: async () => { throw new CloneRefused('verification', 'the provider wants verification'); } });
    await run('record_consent', '{"words":"yes"}');
    talk(call, 10);
    const result = await run('create_voice');
    expect(result).toContain('could not be built: the provider wants verification');
    expect(result).toContain('Nothing was kept');
    expect(call.outcome()).toEqual(expect.objectContaining({ voiceId: null, failure: 'the provider wants verification' }));
    expect(await run('keep_voice')).toContain('no voice to keep');
  });
});
