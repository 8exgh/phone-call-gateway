import { VoiceSampleRecorder } from '../../src/voices/sampleRecorder';

const frame = (fill: number): Uint8Array => new Uint8Array(160).fill(fill);
const push = (r: VoiceSampleRecorder, n: number, info: { loud: boolean; clear: boolean }, fill = 1): void => {
  for (let i = 0; i < n; i++) r.push(frame(fill), info);
};
const LOUD = { loud: true, clear: true };
const QUIET = { loud: false, clear: true };

describe('VoiceSampleRecorder', () => {
  it('keeps nothing until it is started', () => {
    const r = new VoiceSampleRecorder();
    push(r, 50, LOUD);
    expect(r.speechMs).toBe(0);
    expect(r.audio().length).toBe(0);
  });

  it('keeps speech with a little silence either side, and drops the long silences between', () => {
    const r = new VoiceSampleRecorder();
    r.start();
    push(r, 100, QUIET, 9); // 2s of silence before they speak
    push(r, 50, LOUD); // 1s of speech
    push(r, 100, QUIET, 9); // 2s pause
    push(r, 50, LOUD);
    push(r, 100, QUIET, 9);
    expect(r.speechMs).toBe(2000);
    // each second of speech keeps 6 frames of lead-in and 12 of tail
    expect(r.audio().length).toBe((50 + 6 + 12) * 2 * 160);
    expect(r.keptMs).toBe((50 + 6 + 12) * 2 * 20);
  });

  it('ignores clicks and coughs', () => {
    const r = new VoiceSampleRecorder();
    r.start();
    push(r, 4, LOUD);
    push(r, 50, QUIET);
    expect(r.speechMs).toBe(0);
    expect(r.audio().length).toBe(0);
  });

  it('leaves out anything said while another voice is on the line', () => {
    const r = new VoiceSampleRecorder();
    r.start();
    push(r, 50, LOUD);
    push(r, 50, { loud: true, clear: false }, 7); // talking over the agent
    push(r, 50, QUIET);
    expect(r.speechMs).toBe(1000);
    expect([...r.audio()].includes(7)).toBe(false);
  });

  it('counts speech still in progress, stops when told, and forgets everything on reset', () => {
    const r = new VoiceSampleRecorder();
    r.start();
    push(r, 50, LOUD);
    expect(r.speechMs).toBe(1000);
    expect(r.audio().length).toBe(50 * 160);
    r.stop();
    push(r, 50, LOUD);
    expect(r.speechMs).toBe(1000);
    r.reset();
    expect(r.speechMs).toBe(0);
    expect(r.audio().length).toBe(0);
  });
});
