import { openingWithDisclosure } from '../../src/server';

describe('the opening line of a call spoken in a cloned voice', () => {
  it('is left alone when it already says an AI is speaking', () => {
    const line = "Hi, this is Sean's AI assistant calling to book a table.";
    expect(openingWithDisclosure(line, 'outbound')).toBe(line);
    expect(openingWithDisclosure('Hello, you have reached a virtual assistant.', 'inbound')).toBe('Hello, you have reached a virtual assistant.');
  });

  it('gets the sentence added before a closing question', () => {
    expect(openingWithDisclosure('Riverside Dental, this is Ava. How can I help you?', 'inbound')).toBe("Riverside Dental, this is Ava. I'm an AI assistant. How can I help you?");
  });

  it('gets the sentence added at the end otherwise', () => {
    expect(openingWithDisclosure('Hi! I am calling to book a table', 'outbound')).toBe("Hi! I am calling to book a table. I'm an AI assistant.");
    expect(openingWithDisclosure('Who am I speaking with?', 'inbound')).toBe("Who am I speaking with? I'm an AI assistant.");
    // "assistant" alone could be a person
    expect(openingWithDisclosure("Hi, this is Sean's assistant.", 'outbound')).toBe("Hi, this is Sean's assistant. I'm an AI assistant.");
  });

  it('is supplied when the call has none', () => {
    expect(openingWithDisclosure(undefined, 'outbound')).toBe('Hi, this is an AI assistant calling.');
    expect(openingWithDisclosure('  ', 'inbound')).toBe("Hello, you've reached an AI assistant. How can I help?");
  });
});
