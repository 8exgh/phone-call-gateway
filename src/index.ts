import 'dotenv/config';
import twilio from 'twilio';
import { loadConfig, type AppConfig } from './config';
import { buildServer, type ServerDeps } from './server';
import { FakeTwilioApi } from './fakes/fakeTwilioApi';
import { FakeSpeechSynthesizer } from './fakes/fakeSynthesizer';
import { FakeTranscriberFactory } from './fakes/fakeTranscriber';
import { defaultCallerScript } from './fakes/callerScript';
import { FakeChatClient, demoChatScript } from './fakes/fakeChatClient';
import { LiveTwilioApi } from './telephony/liveTwilioApi';
import { OpenAiSpeechSynthesizer } from './speech/openAiSynthesizer';
import { OpenAiTranscriberFactory } from './speech/openAiTranscriber';
import { OpenAiChatClient } from './orchestrator/openAiChatClient';
import { openAiRealtimeSocketFactory } from './realtime/realtimeSocket';
import { elevenLabsTtsFactory } from './speech/elevenLabsTts';
import { openAiWordSpotterFactory } from './realtime/wordSpotter';
import { ElevenLabsVoices } from './voices/elevenLabsVoices';
import { ElevenLabsCloner } from './voices/voiceClones';
import OpenAI, { toFile } from 'openai';

export function buildDeps(config: AppConfig, opts: { framePacingMs?: number } = {}): ServerDeps {
  if (config.mode === 'live') {
    // loadConfig guarantees these are present in live mode.
    return {
      twilioApi: new LiveTwilioApi({
        accountSid: config.twilioAccountSid!,
        authToken: config.twilioAuthToken,
        apiKeySid: config.twilioApiKeySid,
        apiKeySecret: config.twilioApiKeySecret,
      }),
      synthesizer: new OpenAiSpeechSynthesizer(config.openAiApiKey!, config.ttsModel, config.ttsVoice),
      transcriberFactory: new OpenAiTranscriberFactory(
        config.openAiApiKey!,
        config.transcribeModel,
        config.transcribeLanguage,
        config.transcribeSilenceMs,
      ),
      chatClientFactory: () => new OpenAiChatClient(config.openAiApiKey!, config.chatModel),
      ...(config.voiceEngine === 'realtime'
        ? {
            realtime: {
              socketFactory: openAiRealtimeSocketFactory(config.openAiApiKey!),
              model: config.realtimeModel,
              reasoningEffort: config.realtimeReasoning,
              voice: config.realtimeVoice,
              language: config.transcribeLanguage || undefined,
              tuning: config.voiceTuning,
              wordSpotterFactory: openAiWordSpotterFactory(config.openAiApiKey!, 'gpt-live-transcribe', config.transcribeLanguage),
              ...(config.elevenLabsApiKey
                ? {
                    ttsFactories: {
                      elevenlabs: elevenLabsTtsFactory({ apiKey: config.elevenLabsApiKey, model: config.elevenLabsModel }),
                    },
                  }
                : {}),
            },
          }
        : {}),
      ...(config.voiceEngine === 'realtime' && config.elevenLabsApiKey
        ? {
            voiceSources: [new ElevenLabsVoices(config.elevenLabsApiKey)],
            voiceCloning: {
              provider: new ElevenLabsCloner(config.elevenLabsApiKey, config.elevenLabsModel),
              guideVoice: config.voiceCloneGuideVoice,
              transcribe: async (audio: Buffer, filename: string): Promise<string> => {
                const openai = new OpenAI({ apiKey: config.openAiApiKey! });
                const result = await openai.audio.transcriptions.create({ model: 'gpt-transcribe', file: await toFile(audio, filename) });
                return result.text;
              },
            },
          }
        : {}),
      // Signature validation needs the account auth token; with API-key-only
      // auth the webhook is accepted unverified.
      webhookValidator: config.twilioAuthToken
        ? ({ signature, url, params }) =>
            twilio.validateRequest(config.twilioAuthToken!, signature ?? '', url, params)
        : undefined,
    };
  }
  return {
    // Realtime frame pacing by default so a mock demo behaves like a real call.
    twilioApi: new FakeTwilioApi({
      script: defaultCallerScript,
      framePacingMs: opts.framePacingMs ?? 20,
    }),
    synthesizer: new FakeSpeechSynthesizer(),
    transcriberFactory: new FakeTranscriberFactory(defaultCallerScript),
    chatClientFactory: () =>
      config.openAiApiKey
        ? new OpenAiChatClient(config.openAiApiKey, config.chatModel)
        : new FakeChatClient(demoChatScript),
  };
}

async function main(): Promise<void> {
  const config = loadConfig();
  const app = await buildServer(buildDeps(config), {
    publicWssUrl: config.publicWssUrl,
    ttsVoice: config.ttsVoice,
    twilioFromNumber: config.twilioFromNumber,
    inboundGoal: config.inboundGoal,
    inboundOpeningLine: config.inboundOpeningLine,
    adminApiKey: config.adminApiKey,
    dataDir: config.dataDir,
  });
  await app.listen({ port: config.port, host: '0.0.0.0' });
  console.log(`phone-call-gateway (${config.mode} mode) listening on port ${config.port}`);
}

if (require.main === module) {
  // Every call on this process dies with it. A stray rejection (a failed
  // upstream request in a code path nobody awaited) must not become a crash.
  process.on('unhandledRejection', (reason) => {
    console.error('[gateway] unhandled promise rejection (process kept running):', reason);
  });
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
