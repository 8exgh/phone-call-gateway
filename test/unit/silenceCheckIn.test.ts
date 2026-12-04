import { shouldCheckIn } from '../../src/orchestrator/silenceCheckIn';

it('checks in once after a conversation and stays quiet through a hold, transfer, or dialled menu', () => {
  const check = 'Hello, are you still there?';
  const caller = (text: string) => ({ role: 'caller', text });
  const agent = (text: string) => ({ role: 'agent', text });
  expect(shouldCheckIn([], check)).toBe(false);
  expect(shouldCheckIn([caller('I have the vehicle here.'), agent('What is the price?')], check)).toBe(true);
  expect(shouldCheckIn([caller('I have the vehicle here.'), agent(check)], check)).toBe(false);
  for (const text of ['One moment.', "I'll transfer you.", 'Could you hold?', 'Please stay on the line.']) {
    expect(shouldCheckIn([caller(text), agent('Thank you.'), caller('[music]')], check)).toBe(false);
    expect(shouldCheckIn([caller(text), caller('This is Kim in sales.'), agent('Hello Kim')], check)).toBe(true);
  }
  expect(shouldCheckIn([caller('Press one for sales.'), agent('[pressed 1]')], check)).toBe(false);
});
