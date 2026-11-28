import { checkConsent, makeChallenge } from '../../src/voices/consentPhrase';

describe('consent phrase for a voice recording', () => {
  const challenge = { words: ['amber', 'lantern', 'willow'], phrase: 'x' };

  it('picks three different check words and puts them in the phrase to read', () => {
    let n = 0;
    const picks = [3, 3, 7, 11];
    const made = makeChallenge(() => picks[n++]!);
    expect(new Set(made.words).size).toBe(3);
    expect(made.phrase).toContain(`My check words are ${made.words.join(', ')}.`);
    expect(made.phrase).toContain('I agree to have it cloned');
  });

  it('accepts the phrase as a transcriber writes it, and counts the words spoken', () => {
    const heard = checkConsent('This is my own voice and I agree to have it cloned for my assistant. My check words are Amber, lantern, willow! Okay, so my day.', challenge);
    expect(heard).toEqual({ ok: true, wordCount: 26 });
  });

  it('tolerates one slip in a check word', () => {
    expect(checkConsent('I agree to have my voice cloned. Check words: ambar, lanterns, willow.', challenge).ok).toBe(true);
  });

  it('rejects a recording without the check words, or with them out of order', () => {
    expect(checkConsent('I agree to have my voice cloned. Just talking about my day.', challenge).ok).toBe(false);
    const swapped = checkConsent('I agree to have my voice cloned. Willow, lantern, amber.', challenge);
    expect(swapped.ok).toBe(false);
    expect(swapped.problem).toContain('amber, lantern, willow');
  });

  it('rejects check words read without agreeing to the cloning', () => {
    const heard = checkConsent('My check words are amber, lantern, willow. Then I talked for a while.', challenge);
    expect(heard.ok).toBe(false);
    expect(heard.problem).toContain('agreeing');
  });
});
