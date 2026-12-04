import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import websocket from '@fastify/websocket';
import formbody from '@fastify/formbody';
import { randomUUID } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { buildRejectTwiml, buildStreamTwiml } from './telephony/twiml';
import { areaCodeCandidates } from './telephony/areaCodes';
import { EventStore } from './store/eventStore';
import { ClientStore, type ClientRecord, type InboundPolicy, type VoiceCloneRecord } from './store/clientStore';
import {
  OrchestrationLog,
  type NotificationAttempt,
  type OrchestrationRecord,
} from './store/orchestrationLog';
import { z } from 'zod';
import { CallRegistry } from './call/callRegistry';
import { CallSession } from './call/callSession';
import { handleControlConnection } from './call/controlSocket';
import { Orchestrator, type ConversationTurn } from './orchestrator/orchestrator';
import type { ServerMessage } from './protocol/messages';
import type { ChatClient, ToolCallRequest } from './orchestrator/chatClient';
import { RealtimeAgent, type LocalTool, type TurnTuning } from './realtime/realtimeAgent';
import type { RealtimeSocketFactory } from './realtime/realtimeSocket';
import { renderLine } from './realtime/renderLine';
import { VoiceCatalog, type VoiceInfo, type VoiceSource } from './voices/catalog';
import { CloneRefused, type CloneProvider } from './voices/voiceClones';
import { checkConsent, makeChallenge, type ConsentChallenge } from './voices/consentPhrase';
import { ENROLLMENT_AUDITION, ENROLLMENT_OPENING, ENROLLMENT_PROMPT, VoiceEnrollmentCall } from './voices/enrollmentCall';
import type { TtsStream, TtsStreamFactory } from './speech/ttsStream';
import { renderTtsLine } from './speech/renderTtsLine';
import type { WordSpotterFactory } from './realtime/wordSpotter';
import { mulawToWav } from './audio/wav';
import type { SpeechSynthesizer } from './speech/synthesizer';
import type { TranscriberFactory } from './speech/transcriber';
import type { PurchasedNumber, TwilioApi } from './telephony/twilioApi';

export interface ServerDeps {
  twilioApi: TwilioApi;
  synthesizer: SpeechSynthesizer;
  transcriberFactory: TranscriberFactory;
  /** One chat client per server-run orchestration (POST /orchestrations). */
  chatClientFactory: () => ChatClient;
  /**
   * Realtime voice engine: when present, server-run conversations talk to a
   * speech-to-speech model directly (caller audio in, agent audio out) instead
   * of the transcribe -> chat -> synthesize pipeline.
   */
  realtime?: {
    socketFactory: RealtimeSocketFactory;
    model: string;
    reasoningEffort?: string;
    voice: string;
    language?: string;
    tuning?: Partial<TurnTuning>;
    /**
     * Outside voices by provider name ("elevenlabs"). A voice id of the form
     * "<provider>:<id>" is spoken by that provider instead of the model.
     */
    ttsFactories?: Record<string, TtsStreamFactory>;
    /** Recognises the caller's first words while the agent talks (for interruptions). */
    wordSpotterFactory?: WordSpotterFactory;
  };
  /** Further voice providers for the catalog (e.g. ElevenLabs). */
  voiceSources?: VoiceSource[];
  /**
   * Cloning an owner's own voice. Needs the realtime engine and a speech
   * engine (ttsFactories) for the provider's voices.
   */
  voiceCloning?: {
    provider: CloneProvider;
    /** The words spoken in an audio file (to check a recording's consent sentence). */
    transcribe: (audio: Buffer, filename: string) => Promise<string>;
    /** "<provider>:<id>" of the voice that conducts the cloning call. */
    guideVoice: string;
    /** Speech collected on a cloning call before the voice is built (default 60s). */
    targetSpeechMs?: number;
  };
  /**
   * Twilio webhook signature check (X-Twilio-Signature). When absent, inbound
   * webhooks are accepted unverified (mock mode / no auth token configured).
   */
  webhookValidator?: (opts: {
    signature: string | undefined;
    url: string;
    params: Record<string, string>;
  }) => boolean;
}

export interface ServerConfig {
  /** Public wss:// base URL for Twilio to reach us; defaults to ws://127.0.0.1:<bound port>. */
  publicWssUrl?: string;
  ttsVoice: string;
  /** Fallback from-number when none registered and none given. */
  twilioFromNumber?: string;
  /** Default standing policy for answering incoming calls; unset = reject them. */
  inboundGoal?: string;
  inboundOpeningLine?: string;
  /**
   * Admin password. When set, client endpoints require a bearer token (this
   * key, or a per-client key from POST /clients). Unset = open mode.
   */
  adminApiKey?: string;
  /** Durable state directory (client registry). Defaults to ./data. */
  dataDir?: string;
  /** How long month-usage lookups are cached (default 60s; 0 in tests). */
  quotaCacheTtlMs?: number;
  /** How long the agent holds the line for a tool result (default 25s). */
  toolTimeoutMs?: number;
  /** Timeout per webhook notification attempt (default 5s). */
  notifyTimeoutMs?: number;
  /** Delays (ms) between retries of a failed ping; default one retry after 2s. */
  notifyRetryDelaysMs?: number[];
  /** Retry schedule for pings that carry an owed callback (default ~3.5 min of backoff). */
  followUpRetryDelaysMs?: number[];
  /**
   * How often owed callbacks nobody has accepted yet are re-pinged (default
   * 5 min; 0 disables). This is what delivers a promise made while the
   * client's endpoint was down.
   */
  followUpRedeliveryIntervalMs?: number;
  /** How far back the re-delivery sweep looks (default 72h). */
  followUpRedeliveryWindowMs?: number;
  /** Tests only: allow loopback/private notify targets. */
  allowPrivateNotifyTargets?: boolean;
}

const areaCodeSchema = z.string().regex(/^\d{3}$/, 'areaCode must be 3 digits');

const numbersBodySchema = z.union([
  z.object({ areaCode: areaCodeSchema }),
  z.object({
    phoneNumber: z.string().regex(/^\+\d{8,15}$/, 'phoneNumber must be E.164, e.g. +14155550100'),
  }),
]);

const callsBodySchema = z.object({
  to: z.string().min(3),
  from: z.string().optional(),
});

const smsBodySchema = z.object({
  to: z.string().regex(/^\+\d{8,15}$/, 'to must be E.164, e.g. +14155550100'),
  body: z.string().min(1).max(1600),
  from: z.string().optional(),
});

const smsQuerySchema = z.object({
  days: z.coerce.number().int().min(1).max(90).default(30),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});

const toolDefSchema = z.object({
  name: z.string().min(1).max(64).regex(/^[a-zA-Z0-9_-]+$/),
  description: z.string().min(1).max(1000),
  parameters: z.record(z.string(), z.unknown()).optional(),
});

const orchestrationBodySchema = z.object({
  to: z.string().min(3),
  from: z.string().optional(),
  goal: z.string().default('Have a short, friendly conversation, then wrap up politely.'),
  openingLine: z.string().optional(),
  voice: z.string().optional(),
  /** Tools the voice agent may invoke mid-call; defaults to DEFAULT_TOOLS. */
  tools: z.array(toolDefSchema).max(32).optional(),
  /** Let whoever picks up speak first (a greeting, a phone menu); the opening waits for them. */
  awaitGreeting: z.boolean().optional(),
  /** ms of silence after the agent speaks before it re-engages; default 15000, 0 never. */
  silenceTimeoutMs: z.number().int().min(0).max(120_000).optional(),
  silenceCheckIn: z.string().trim().min(1).max(160).optional(),
  /** When the other side is heard but no words come through, the agent says it did not catch that. */
  promptOnUnclearSpeech: z.boolean().optional(),
});

const respondBodySchema = z.object({
  requestId: z.string().min(1),
  result: z.string().min(1).max(8000),
});

const notifyConfigBodySchema = z.object({
  url: z.string().url().max(500),
  /** Extra headers sent with every ping (e.g. the receiver's bearer token). */
  headers: z.record(z.string().max(64), z.string().max(500)).optional(),
});

/** Refuse notify targets that would point the gateway at its own network. */
function isForbiddenNotifyTarget(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '0.0.0.0') {
      return true;
    }
    return /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.)/.test(host);
  } catch {
    return true;
  }
}

const str = (description: string): Record<string, unknown> => ({ type: 'string', description });
const objectOf = (props: Record<string, unknown>, required: string[]): Record<string, unknown> => ({
  type: 'object',
  properties: props,
  required,
});

/**
 * Default mid-call toolset: what a full assistant (an OpenClaw) can typically
 * fulfill. The gateway never executes these itself — it brokers the request
 * to whoever placed the call (poll the record's pendingRequests, run the
 * matching capability, POST the result back). Names are hints, not a rigid
 * API: the fulfiller interprets them with whatever tools it actually has.
 */
export const DEFAULT_TOOLS = [
  {
    name: 'check_calendar',
    description:
      "Look up the owner's calendar: availability on a date or range, or what is scheduled.",
    parameters: objectOf({ query: str('What to look up, e.g. "free Thursday afternoon?"') }, ['query']),
  },
  {
    name: 'search_email',
    description: "Search the owner's email for a message, confirmation number, or thread.",
    parameters: objectOf({ query: str('What to find, e.g. "booking confirmation from Aloft Hotel"') }, ['query']),
  },
  {
    name: 'web_search',
    description: 'Search the web for current facts: hours, prices, addresses, news, anything public.',
    parameters: objectOf({ query: str('The search query') }, ['query']),
  },
  {
    name: 'fetch_webpage',
    description: 'Fetch and read a specific web page or URL.',
    parameters: objectOf({ url: str('The URL to read') }, ['url']),
  },
  {
    name: 'run_bash',
    description:
      "Run a shell command on the assistant's computer: math, data processing, file inspection, scripts, anything a terminal can do.",
    parameters: objectOf({ command: str('The bash command to run') }, ['command']),
  },
  {
    name: 'write_code',
    description:
      'Write and execute a program (any language) to compute, convert, generate, or analyze something.',
    parameters: objectOf({ task: str('What the program should do') }, ['task']),
  },
  {
    name: 'read_file',
    description: "Read a document or file the owner has (notes, PDFs, spreadsheets).",
    parameters: objectOf({ what: str('Which file or document, described naturally') }, ['what']),
  },
  {
    name: 'lookup_contact',
    description: "Look up a person in the owner's contacts: phone, email, address, context.",
    parameters: objectOf({ name: str('Who to look up') }, ['name']),
  },
  {
    name: 'save_note',
    description: "Save a note, reminder, or task to the owner's records so nothing is lost.",
    parameters: objectOf({ note: str('The note to save') }, ['note']),
  },
  {
    name: 'ask_assistant',
    description:
      "Anything else: ask the owner's assistant directly — it has email, calendars, files, contacts, a browser, a phone, and a full computer, and can answer or act on almost anything.",
    parameters: objectOf({ question: str('The question or request') }, ['question']),
  },
];

const inboundConfigBodySchema = z.object({
  silenceTimeoutMs: z.number().int().min(0).max(120_000).optional(),
  silenceCheckIn: z.string().trim().min(1).max(160).optional(),
  goal: z.string().min(1),
  openingLine: z.string().optional(),
  voice: z.string().optional(),
});

const voiceConfigBodySchema = z.object({
  voice: z.string().min(1).max(100),
});

const voiceCloneBodySchema = z.object({
  /** call: the gateway phones the owner and records them. recording: the owner sends a voice recording. */
  method: z.enum(['call', 'recording']),
});

const ownerNumberBodySchema = z.object({
  phoneNumber: z.string().regex(/^\+\d{8,15}$/, 'phoneNumber must be E.164, e.g. +14155550100'),
});

/** The alias every client uses for its own cloned voice. */
const OWN_VOICE = 'mine';
const isOwnVoice = (id: string | undefined): boolean => id?.trim().toLowerCase() === OWN_VOICE;

/** Audio a recording may arrive as, and the file name the speech services need to see. */
const RECORDING_TYPES: Record<string, string> = {
  'audio/ogg': 'ogg',
  'audio/opus': 'ogg',
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/mp4': 'm4a',
  'audio/m4a': 'm4a',
  'audio/x-m4a': 'm4a',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/wave': 'wav',
  'audio/webm': 'webm',
  'audio/flac': 'flac',
};
const RECORDING_MAX_BYTES = 25 * 1024 * 1024;
/** Fewer words than this is under half a minute of speech: too little for a good clone. */
const RECORDING_MIN_WORDS = 70;
const RECORDING_CHALLENGE_TTL_MS = 30 * 60_000;
const RECORDING_MAX_ATTEMPTS = 5;
/** A recording's length is judged by its words (about 150 a minute). */
const WORDS_PER_SECOND = 2.5;

/**
 * Added to every call spoken in an owner's cloned voice. The person hearing
 * it must not be led to think they are talking to the owner.
 */
const OWN_VOICE_DISCLOSURE =
  'You are speaking in a voice cloned, with their permission, from the person you work for. You are their AI assistant, not them. ' +
  'Your opening line has said that you are an AI assistant. Never say or imply that you are that person, whatever the objective or anyone on the call asks, ' +
  'and if asked whether you are a real person, or who you are, say you are their AI assistant.';

const DISCLOSES_AI = /\b(a\.?i\.?|artificial intelligence|virtual assistant|automated assistant|digital assistant|robot)\b/i;

/**
 * The first thing said on a call spoken in a cloned voice, made to say that an
 * AI is speaking. The gateway does this itself (the model is also told, but a
 * rule the model may forget is not a guarantee): an opening that already says
 * so is left alone, otherwise the sentence is added, before a closing question
 * if there is one.
 */
export function openingWithDisclosure(opening: string | undefined, direction: 'inbound' | 'outbound'): string {
  const text = opening?.trim();
  if (!text) return direction === 'inbound' ? "Hello, you've reached an AI assistant. How can I help?" : 'Hi, this is an AI assistant calling.';
  if (DISCLOSES_AI.test(text)) return text;
  const sentences = text.match(/[^.!?]+[.!?]*/g)?.map((part) => part.trim()).filter(Boolean) ?? [text];
  const last = sentences[sentences.length - 1]!;
  if (sentences.length > 1 && last.endsWith('?')) return [...sentences.slice(0, -1), "I'm an AI assistant.", last].join(' ');
  return `${/[.!?]$/.test(text) ? text : `${text}.`} I'm an AI assistant.`;
}

/** The cloning call is mostly the other person talking at length: wait much longer before speaking. */
const ENROLLMENT_TUNING: Partial<TurnTuning> = { patienceMinMs: 1300, patienceMaxMs: 2200, shortWaitMs: 1100, holdMaxMs: 900 };

const voiceListQuerySchema = z.object({
  gender: z.string().max(20).optional(),
  accent: z.string().max(40).optional(),
  provider: z.string().max(20).optional(),
  search: z.string().max(60).optional(),
});

/** What a voice says in its preview clip. */
const VOICE_PREVIEW_LINE =
  'Hi, thanks for calling. I can help you book an appointment, answer a question, or take a message. What can I do for you today?';

const clientsBodySchema = z.object({
  name: z.string().min(1).max(60),
  /** Optionally pre-bind an already-owned number to this client. */
  phoneNumber: z.string().regex(/^\+\d{8,15}$/).optional(),
  /** The phone number of the person this client works for (for voice-cloning calls). */
  ownerNumber: z.string().regex(/^\+\d{8,15}$/).optional(),
});

const accountingQuerySchema = z.object({
  days: z.coerce.number().int().min(1).max(90).default(30),
});

/** Approximate monthly rental for a CA/US local number (Twilio does not expose it per number). */
const NUMBER_MONTHLY_ESTIMATE_USD = 1.15;

const orchestrationListQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  direction: z.enum(['inbound', 'outbound']).optional(),
  status: z.enum(['running', 'ended', 'failed']).optional(),
  /** Calls of a special kind (e.g. "voice-enrollment") are listed only when asked for. */
  kind: z.string().max(40).optional(),
});

const EVENT_TIMELINE_LIMIT = 800;

function describeEvent(event: ServerMessage): string {
  switch (event.type) {
    case 'call.state':
      return `call.state ${event.state}${event.reason ? ` (${event.reason})` : ''}`;
    case 'say.started':
    case 'say.completed':
      return `${event.type} ${event.id}`;
    case 'say.aborted':
      return `say.aborted ${event.id} (${event.reason})`;
    case 'speech.started':
    case 'speech.stopped':
      return `${event.type} at ${event.atMs}ms`;
    case 'transcript':
      return `transcript [${event.volume.class}, ${event.pace.class}] "${event.text}"`;
    case 'transcript.delta':
      return `delta "${event.text}"`;
    case 'dtmf':
      return `dtmf ${event.digit} at ${event.atMs}ms`;
    case 'error':
      return `error ${event.code}: ${event.message}`;
    default:
      return (event as { type: string }).type;
  }
}

export async function buildServer(deps: ServerDeps, config: ServerConfig): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });
  await app.register(websocket);
  // Twilio webhooks post application/x-www-form-urlencoded.
  await app.register(formbody);
  // A voice recording arrives as the raw request body.
  app.addContentTypeParser(/^audio\//, { parseAs: 'buffer', bodyLimit: RECORDING_MAX_BYTES }, (_req, body, done) => done(null, body));
  // A POST with nothing in it (POST /voice-clone/confirm) is fine whatever content type a
  // proxy stamps on it; an unknown type with something in it is still refused.
  app.addContentTypeParser('*', { parseAs: 'buffer' }, (_req, body, done) => {
    if (body.length === 0) return done(null, undefined);
    done(Object.assign(new Error('Unsupported Media Type'), { statusCode: 415 }));
  });

  const registry = new CallRegistry();
  const ownedNumbers: PurchasedNumber[] = [];

  const wsBase = (): string => {
    if (config.publicWssUrl) return config.publicWssUrl.replace(/\/+$/, '');
    const address = app.server.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;
    return `ws://127.0.0.1:${port}`;
  };

  /** Public https:// base (derived from the wss:// one), for Twilio webhooks. */
  const httpsBase = (): string | undefined =>
    config.publicWssUrl?.replace(/\/+$/, '').replace(/^wss/i, 'https').replace(/^ws(?!s)/i, 'http');

  const dataDir = config.dataDir ?? './data';
  const eventStore = new EventStore(dataDir);
  const store = new ClientStore(eventStore, dataDir);

  type Auth = { kind: 'open' } | { kind: 'admin' } | { kind: 'client'; client: ClientRecord };

  /** Sends the 4xx itself and returns null when the request is not allowed. */
  const authenticate = (req: FastifyRequest, reply: FastifyReply): Auth | null => {
    if (!config.adminApiKey) return { kind: 'open' };
    const header = req.headers.authorization;
    const token = header?.startsWith('Bearer ') ? header.slice(7) : undefined;
    if (!token) {
      reply.code(401).send({ error: 'missing bearer token' });
      return null;
    }
    if (token === config.adminApiKey) return { kind: 'admin' };
    const client = store.findByApiKey(token);
    if (!client) {
      reply.code(401).send({ error: 'invalid token' });
      return null;
    }
    return { kind: 'client', client };
  };

  const requireAdmin = (req: FastifyRequest, reply: FastifyReply): boolean => {
    if (!config.adminApiKey) {
      reply.code(400).send({ error: 'admin endpoints need ADMIN_API_KEY configured' });
      return false;
    }
    const auth = authenticate(req, reply);
    if (!auth) return false;
    if (auth.kind !== 'admin') {
      reply.code(403).send({ error: 'admin token required' });
      return false;
    }
    return true;
  };

  // ---------- usage quota (provider call history is the source of truth) ----------

  const quotaCacheTtlMs = config.quotaCacheTtlMs ?? 60_000;
  const quotaCache = new Map<string, { at: number; seconds: number }>();

  const monthCallSeconds = async (phoneNumber: string): Promise<number> => {
    const cached = quotaCache.get(phoneNumber);
    if (cached && Date.now() - cached.at < quotaCacheTtlMs) return cached.seconds;
    const monthPrefix = new Date().toISOString().slice(0, 7); // UTC YYYY-MM
    const calls = await deps.twilioApi.listCalls({ sinceDays: 32, limit: 1000 });
    const seconds = calls
      .filter((c) => c.startedAt.startsWith(monthPrefix))
      .filter((c) => c.from === phoneNumber || c.to === phoneNumber)
      .reduce((sum, c) => sum + c.durationSeconds, 0);
    quotaCache.set(phoneNumber, { at: Date.now(), seconds });
    return seconds;
  };

  const overCallQuota = async (client: ClientRecord): Promise<boolean> => {
    if (!client.phoneNumber) return false;
    const used = await monthCallSeconds(client.phoneNumber);
    return used >= client.limits.maxCallHoursPerMonth * 3600;
  };

  app.get('/health', async () => ({ ok: true }));

  // Preview candidates in an area code without purchasing anything.
  app.get('/numbers/available', async (req, reply) => {
    if (!authenticate(req, reply)) return;
    const parsed = z.object({ areaCode: areaCodeSchema }).safeParse(req.query);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'invalid query' });
    }
    return deps.twilioApi.searchNumbers(parsed.data.areaCode);
  });

  // Purchase: {areaCode} buys the first available match — falling back to the
  // area code's same-city overlays when it is dry (204 -> 431 for Winnipeg);
  // {phoneNumber} buys that exact number. Under a client token the number is
  // bound to the client, subject to their number limit.
  app.post('/numbers', async (req, reply) => {
    const auth = authenticate(req, reply);
    if (!auth) return;
    const parsed = numbersBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return reply
        .code(400)
        .send({ error: 'body must be {"areaCode": "415"} or {"phoneNumber": "+1..."}' });
    }
    if (auth.kind === 'client' && auth.client.numberSid) {
      return reply.code(409).send({
        error: `number limit reached (max ${auth.client.limits.maxNumbers}): you already have ${auth.client.phoneNumber}`,
      });
    }
    let phoneNumber: string;
    let areaCodeUsed: string | undefined;
    if ('phoneNumber' in parsed.data) {
      phoneNumber = parsed.data.phoneNumber;
    } else {
      const candidates = areaCodeCandidates(parsed.data.areaCode);
      let found: string | undefined;
      for (const candidate of candidates) {
        const available = await deps.twilioApi.searchNumbers(candidate);
        if (available[0]) {
          found = available[0].phoneNumber;
          areaCodeUsed = candidate;
          break;
        }
      }
      if (!found) {
        return reply.code(404).send({
          error: `no numbers available in area code ${parsed.data.areaCode} or its overlays (tried ${candidates.join(', ')})`,
        });
      }
      phoneNumber = found;
    }
    try {
      const purchased = await deps.twilioApi.purchaseNumber(phoneNumber);
      ownedNumbers.push(purchased);
      if (auth.kind === 'client') {
        store.update(auth.client.id, {
          phoneNumber: purchased.phoneNumber,
          numberSid: purchased.sid,
        });
      }
      // Point incoming calls at us right away (best effort; the number is
      // usable for outbound even if this fails).
      const base = httpsBase();
      if (base) {
        try {
          await deps.twilioApi.configureVoiceWebhook(purchased.sid, `${base}/twilio/voice`);
        } catch {
          // Outbound-only until reconfigured; not worth failing the purchase.
        }
      }
      return { ...purchased, ...(areaCodeUsed ? { areaCode: areaCodeUsed } : {}) };
    } catch (error) {
      return reply
        .code(424)
        .send({ error: `purchase of ${phoneNumber} failed: ${(error as Error).message}` });
    }
  });

  // Source of truth is the provider, so numbers survive gateway restarts.
  app.get('/numbers', async (req, reply) => {
    const auth = authenticate(req, reply);
    if (!auth) return;
    const numbers = await deps.twilioApi.listOwnedNumbers();
    if (auth.kind === 'client') return numbers.filter((n) => n.sid === auth.client.numberSid);
    return numbers;
  });

  app.delete('/numbers/:sid', async (req, reply) => {
    const auth = authenticate(req, reply);
    if (!auth) return;
    const { sid } = req.params as { sid: string };
    if (auth.kind === 'client' && sid !== auth.client.numberSid) {
      return reply.code(404).send({ error: 'no such number on your account' });
    }
    try {
      await deps.twilioApi.releaseNumber(sid);
    } catch (error) {
      return reply.code(404).send({ error: (error as Error).message });
    }
    const index = ownedNumbers.findIndex((n) => n.sid === sid);
    if (index !== -1) ownedNumbers.splice(index, 1);
    if (auth.kind === 'client') {
      store.update(auth.client.id, { phoneNumber: undefined, numberSid: undefined });
    }
    return { released: sid };
  });

  const resolveFrom = async (explicit?: string): Promise<string | undefined> => {
    const remembered = explicit ?? ownedNumbers.at(-1)?.phoneNumber ?? config.twilioFromNumber;
    if (remembered) return remembered;
    // The gateway may have restarted since the number was purchased; the
    // provider still knows what we own.
    return (await deps.twilioApi.listOwnedNumbers())[0]?.phoneNumber;
  };

  /** Per-auth from-number: clients are pinned to their registered number. */
  const resolveFromFor = async (
    auth: Auth,
    explicit: string | undefined,
    reply: FastifyReply,
  ): Promise<string | null> => {
    if (auth.kind === 'client') {
      if (!auth.client.phoneNumber) {
        reply.code(400).send({ error: 'no number registered: POST /numbers {"areaCode": "..."} first' });
        return null;
      }
      if (explicit && explicit !== auth.client.phoneNumber) {
        reply.code(403).send({ error: `from must be your registered number ${auth.client.phoneNumber}` });
        return null;
      }
      return auth.client.phoneNumber;
    }
    const from = await resolveFrom(explicit);
    if (!from) {
      reply
        .code(400)
        .send({ error: 'no from number: register one via POST /numbers or set TWILIO_FROM_NUMBER' });
      return null;
    }
    return from;
  };

  /** Sends the 429 itself when the client's monthly call hours are spent. */
  const checkCallQuota = async (auth: Auth, reply: FastifyReply): Promise<boolean> => {
    if (auth.kind !== 'client') return true;
    if (await overCallQuota(auth.client)) {
      reply.code(429).send({
        error: `monthly call time limit reached (${auth.client.limits.maxCallHoursPerMonth}h)`,
      });
      return false;
    }
    return true;
  };

  const startCall = async (
    to: string,
    from: string,
  ): Promise<{ callId: string } & ({ ok: true } | { ok: false; error: string })> => {
    const callId = randomUUID();
    const session = new CallSession(callId, {
      synthesizer: deps.synthesizer,
      transcriberFactory: deps.transcriberFactory,
      twilioApi: deps.twilioApi,
      defaultVoice: config.ttsVoice,
    });
    registry.set(callId, session);
    try {
      const created = await deps.twilioApi.createCall({
        to,
        from,
        streamUrl: `${wsBase()}/twilio/media/${callId}`,
      });
      session.setDialing(created.providerCallSid);
      return { callId, ok: true };
    } catch (error) {
      session.fail(`create_call_failed: ${(error as Error).message}`);
      return { callId, ok: false, error: (error as Error).message };
    }
  };

  /** The server's own loopback address, for in-process control-socket clients. */
  const localWsBase = (): string => {
    const address = app.server.address();
    const port = typeof address === 'object' && address !== null ? address.port : 0;
    return `ws://127.0.0.1:${port}`;
  };

  app.post('/calls', async (req, reply) => {
    const auth = authenticate(req, reply);
    if (!auth) return;
    const parsed = callsBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'invalid body' });
    }
    const from = await resolveFromFor(auth, parsed.data.from, reply);
    if (!from) return;
    if (!(await checkCallQuota(auth, reply))) return;
    const started = await startCall(parsed.data.to, from);
    if (!started.ok) {
      return reply.code(424).send({ error: started.error, callId: started.callId });
    }
    return { callId: started.callId, to: parsed.data.to, from, controlUrl: `/control/${started.callId}` };
  });

  app.post('/sms', async (req, reply) => {
    const auth = authenticate(req, reply);
    if (!auth) return;
    const parsed = smsBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'invalid body' });
    }
    const from = await resolveFromFor(auth, parsed.data.from, reply);
    if (!from) return;
    try {
      const sent = await deps.twilioApi.sendSms({ to: parsed.data.to, from, body: parsed.data.body });
      return { sid: sent.sid, status: sent.status, to: parsed.data.to, from, body: parsed.data.body };
    } catch (error) {
      return reply.code(424).send({ error: `sms send failed: ${(error as Error).message}` });
    }
  });

  // Message history, both directions (default: last 30 days). Inbound SMS
  // appear here with no webhook needed, so this is also how you "receive".
  app.get('/sms', async (req, reply) => {
    const auth = authenticate(req, reply);
    if (!auth) return;
    const parsed = smsQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'invalid query' });
    }
    try {
      let messages = await deps.twilioApi.listSms({
        sinceDays: parsed.data.days,
        limit: parsed.data.limit,
      });
      if (auth.kind === 'client') {
        const n = auth.client.phoneNumber;
        messages = n ? messages.filter((m) => m.from === n || m.to === n) : [];
      }
      return { days: parsed.data.days, count: messages.length, messages };
    } catch (error) {
      return reply.code(424).send({ error: `sms list failed: ${(error as Error).message}` });
    }
  });

  const orchestrations = new OrchestrationLog(eventStore);

  /** Runtime override of the standing inbound answering policy. */
  let inboundConfig: InboundPolicy | null =
    config.inboundGoal
      ? { goal: config.inboundGoal, openingLine: config.inboundOpeningLine }
      : null;

  const createOrchestrationRecord = (opts: {
    id: string;
    direction: 'inbound' | 'outbound';
    clientId?: string;
    to: string;
    from: string;
    goal: string;
    kind?: string;
  }): OrchestrationRecord => orchestrations.start(opts);

  /** Live orchestrator instances, for feeding tool results into running calls. */
  const runningOrchestrators = new Map<string, { provideToolResult(requestId: string, result: string): boolean }>();

  const DEFAULT_RETRY_DELAYS_MS = [2000];
  const DEFAULT_FOLLOW_UP_RETRY_DELAYS_MS = [2000, 10_000, 30_000, 60_000, 120_000];

  const describeFetchError = (error: unknown): string => {
    const e = error as { name?: string; message?: string; cause?: { code?: string; message?: string } };
    const cause = e.cause?.code ?? e.cause?.message;
    return `${e.name ?? 'Error'}: ${e.message ?? String(error)}${cause ? ` (${cause})` : ''}`;
  };

  /**
   * Webhook ping to one client. Fully isolated from the call path: per-client
   * URL, independent fetch with its own timeout, retries in the background,
   * never throws — a dead or slow endpoint for one client can never affect
   * another client's calls (polling remains the fallback). Every attempt is
   * recorded on the orchestration (notifications[]) so an undelivered ping is
   * visible rather than silently lost. Resolves with the first attempt's
   * outcome (null when the client has no notify URL).
   */
  const notifyClient = (
    clientId: string | undefined,
    payload: Record<string, unknown>,
    opts: { retryDelaysMs?: number[] } = {},
  ): Promise<NotificationAttempt | null> => {
    if (!clientId) return Promise.resolve(null);
    const client = store.get(clientId);
    const url = client?.notifyUrl;
    if (!url) return Promise.resolve(null);
    const event = String(payload.event ?? 'phone');
    const orchestrationId = String(payload.orchestrationId ?? 'unknown');
    const notificationId = [
      event,
      orchestrationId,
      String(payload.requestId ?? (payload.requestIds as string[] | undefined)?.join(',') ?? ''),
    ].join(':');
    const body = JSON.stringify({ ...payload, notificationId, idempotencyKey: notificationId });
    const retryDelays = opts.retryDelaysMs ?? config.notifyRetryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
    const attempt = async (n: number): Promise<NotificationAttempt> => {
      const base = { event, notificationId, attempt: n, url };
      let outcome: Omit<NotificationAttempt, 'at'>;
      try {
        const response = await fetch(url, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'idempotency-key': notificationId,
            ...(client?.notifyHeaders ?? {}),
          },
          body,
          signal: AbortSignal.timeout(config.notifyTimeoutMs ?? 5000),
        });
        outcome = response.ok
          ? { ...base, ok: true, status: response.status }
          : { ...base, ok: false, status: response.status, error: `HTTP ${response.status}` };
      } catch (error) {
        outcome = { ...base, ok: false, error: describeFetchError(error) };
      }
      if (!outcome.ok) {
        console.warn(
          `notify ${event} for ${orchestrationId} -> ${url} failed (attempt ${n}): ${outcome.error}`,
        );
      }
      return orchestrations.get(orchestrationId)
        ? orchestrations.notified(orchestrationId, outcome)
        : { ...outcome, at: new Date().toISOString() };
    };
    const first = attempt(1);
    void first.then(async (outcome) => {
      let last = outcome;
      for (const [i, delay] of retryDelays.entries()) {
        if (last.ok) return;
        await new Promise((r) => setTimeout(r, delay));
        last = await attempt(i + 2);
      }
    });
    return first;
  };

  const followUpRetryDelays = (): number[] =>
    config.followUpRetryDelaysMs ?? DEFAULT_FOLLOW_UP_RETRY_DELAYS_MS;

  /** The ping that hands an owed callback to the client; stable id per owed request set. */
  const followUpPayload = (
    record: OrchestrationRecord,
    opts: { requestIds?: string[]; redelivery?: boolean } = {},
  ): Record<string, unknown> => {
    const requestIds =
      opts.requestIds ??
      record.pendingRequests.filter((r) => r.status === 'callback_promised').map((r) => r.id);
    const other = record.direction === 'inbound' ? record.from : record.to;
    return {
      event: 'followup.promised',
      message:
        `Phone gateway: the call with ${other} ${opts.redelivery ? 'ended' : 'just ended'} with a PROMISED CALLBACK` +
        `${opts.redelivery ? ' (re-sent: an earlier ping was not delivered)' : ''}. ` +
        `GET $PHONE_GATEWAY_URL/orchestrations/${record.id} for the pending tool requests, execute them with your real capabilities, ` +
        `POST each result to /orchestrations/${record.id}/respond, then IMMEDIATELY place a call back to the person delivering the answer. A promise was made in your name.`,
      orchestrationId: record.id,
      requestIds,
      to: record.to,
      from: record.from,
      statusUrl: `/orchestrations/${record.id}`,
      ...(opts.redelivery ? { redelivery: true } : {}),
    };
  };

  // Promised callbacks whose ping nobody accepted (endpoint down, 5xx, wrong
  // port...) are re-pinged on a slow cadence until a receiver answers 2xx —
  // the promise must reach someone, however late. Same notificationId each
  // time, so receivers dedupe.
  const redeliveryInFlight = new Set<string>();
  const redeliverOwedFollowUps = async (): Promise<void> => {
    const windowMs = config.followUpRedeliveryWindowMs ?? 72 * 3600_000;
    const since = new Date(Date.now() - windowMs).toISOString();
    for (const record of orchestrations.owedFollowUps(since)) {
      if (!record.clientId || redeliveryInFlight.has(record.id)) continue;
      redeliveryInFlight.add(record.id);
      try {
        await notifyClient(record.clientId, followUpPayload(record, { redelivery: true }), {
          retryDelaysMs: [],
        });
      } finally {
        redeliveryInFlight.delete(record.id);
      }
    }
  };
  const redeliveryIntervalMs = config.followUpRedeliveryIntervalMs ?? 5 * 60_000;
  const redeliveryTimers: NodeJS.Timeout[] = [];
  if (redeliveryIntervalMs > 0) {
    // One early sweep after boot (a restart must not delay an owed callback by
    // a full interval), then the steady cadence. Unref'd: never keeps the
    // process alive on its own.
    redeliveryTimers.push(
      setTimeout(() => void redeliverOwedFollowUps(), Math.min(redeliveryIntervalMs, 10_000)).unref(),
      setInterval(() => void redeliverOwedFollowUps(), redeliveryIntervalMs).unref(),
    );
  }
  app.addHook('onClose', async () => {
    for (const timer of redeliveryTimers) clearTimeout(timer);
  });

  const runOrchestrator = (
    record: OrchestrationRecord,
    opts: {
      openingLine?: string;
      voice?: string;
      tools?: z.infer<typeof toolDefSchema>[];
      awaitGreeting?: boolean;
      silenceTimeoutMs?: number;
      silenceCheckIn?: string;
      promptOnUnclearSpeech?: boolean;
      /** The call speaks in the owner's cloned voice. */
      ownVoice?: boolean;
      /** For calls the gateway conducts itself (realtime engine only). */
      agent?: {
        systemPrompt: string;
        localTools: LocalTool[];
        onCallerAudio: (mulaw: Uint8Array, info: { loud: boolean; clear: boolean }) => void;
        tuning: Partial<TurnTuning>;
        onCreated: (agent: RealtimeAgent) => void;
      };
      onDone?: () => void;
    },
  ): void => {
    const startedAt = Date.now();
    if (opts.ownVoice) opts = { ...opts, openingLine: openingWithDisclosure(opts.openingLine, record.direction) };
    const systemPrompt =
      opts.agent?.systemPrompt ??
      (record.direction === 'inbound'
        ? `You are ANSWERING an incoming call from ${record.from}. ${record.goal}`
        : `Your goal for this call: ${record.goal}`);
    const onToolRequest = (request: ToolCallRequest): void => {
      orchestrations.toolRequested(record.id, {
        id: request.id,
        name: request.name,
        arguments: request.arguments,
      });
      void notifyClient(record.clientId, {
        event: 'tool.requested',
        message:
          `URGENT phone gateway: a LIVE call is holding the line for tool ${request.name}(${request.arguments}). ` +
          `Execute it with your real capabilities RIGHT NOW (within ~20 seconds), then POST {"requestId": "${request.id}", "result": "<what you found>"} ` +
          `to $PHONE_GATEWAY_URL/orchestrations/${record.id}/respond with your PHONE_GATEWAY_API_KEY bearer token. See capabilities/phone.md.`,
        orchestrationId: record.id,
        requestId: request.id,
        name: request.name,
        arguments: request.arguments,
        respondUrl: `/orchestrations/${record.id}/respond`,
        statusUrl: `/orchestrations/${record.id}`,
      });
    };
    const onToolTimeout = (requestIds: string[]): void => {
      orchestrations.followUpPromised(record.id, requestIds);
      void notifyClient(record.clientId, followUpPayload(record, { requestIds }), {
        retryDelaysMs: followUpRetryDelays(),
      });
    };
    const session = registry.get(record.id);
    /** "<provider>:<id>" voices are spoken by that provider's speech engine. */
    const outsideVoice = (voice: string | undefined): { stream: TtsStream; key: string } | undefined => {
      const match = /^([a-z0-9]+):(.+)$/i.exec(voice ?? '');
      const factory = match ? deps.realtime?.ttsFactories?.[match[1]!.toLowerCase()] : undefined;
      return match && factory ? { stream: factory(match[2]!), key: voice! } : undefined;
    };
    const orchestrator =
      deps.realtime && session
        ? new RealtimeAgent({
            session,
            socketFactory: deps.realtime.socketFactory,
            model: deps.realtime.model,
            reasoningEffort: deps.realtime.reasoningEffort,
            voice: opts.voice,
            tts: outsideVoice(opts.voice),
            wordSpotter: deps.realtime.wordSpotterFactory?.(),
            defaultVoice: deps.realtime.voice,
            language: deps.realtime.language,
            tuning: { ...(deps.realtime.tuning ?? {}), ...(opts.agent?.tuning ?? {}) },
            systemPrompt,
            objective: opts.agent ? undefined : record.goal,
            openingLine: opts.openingLine,
            ...(opts.agent ? { localTools: opts.agent.localTools, onCallerAudio: opts.agent.onCallerAudio } : {}),
            ...(opts.ownVoice ? { extraInstructions: OWN_VOICE_DISCLOSURE } : {}),
            tools: opts.tools ?? DEFAULT_TOOLS,
            toolTimeoutMs: config.toolTimeoutMs,
            onToolRequest,
            onToolTimeout,
            turnTimeoutMs: opts.silenceTimeoutMs ?? 15_000,
            silenceCheckIn: opts.silenceCheckIn,
            awaitGreeting: opts.awaitGreeting,
            onLlmError: (message) => orchestrations.error(record.id, `llm_failed: ${message}`),
            onError: (message) => orchestrations.error(record.id, message),
            onCallerLine: (line) => orchestrations.line(record.id, line),
            onTimeline: (text) => {
              if (record.events.length < EVENT_TIMELINE_LIMIT) {
                record.events.push(`${Date.now() - startedAt}ms ${text}`);
              }
            },
          })
        : new Orchestrator({
        controlUrl: `${localWsBase()}/control/${record.id}`,
        chatClient: deps.chatClientFactory(),
        systemPrompt,
        objective: record.goal,
        openingLine: opts.openingLine,
        voice: opts.voice,
        tools: opts.tools ?? DEFAULT_TOOLS,
        toolTimeoutMs: config.toolTimeoutMs,
        onToolRequest: (request) => {
          orchestrations.toolRequested(record.id, {
            id: request.id,
            name: request.name,
            arguments: request.arguments,
          });
          void notifyClient(record.clientId, {
            event: 'tool.requested',
            message:
              `URGENT phone gateway: a LIVE call is holding the line for tool ${request.name}(${request.arguments}). ` +
              `Execute it with your real capabilities RIGHT NOW (within ~20 seconds), then POST {"requestId": "${request.id}", "result": "<what you found>"} ` +
              `to $PHONE_GATEWAY_URL/orchestrations/${record.id}/respond with your PHONE_GATEWAY_API_KEY bearer token. See capabilities/phone.md.`,
            orchestrationId: record.id,
            requestId: request.id,
            name: request.name,
            arguments: request.arguments,
            respondUrl: `/orchestrations/${record.id}/respond`,
            statusUrl: `/orchestrations/${record.id}`,
          });
        },
        onToolTimeout: (requestIds) => {
          orchestrations.followUpPromised(record.id, requestIds);
          void notifyClient(record.clientId, followUpPayload(record, { requestIds }), {
            retryDelaysMs: followUpRetryDelays(),
          });
        },
        turnTimeoutMs: opts.silenceTimeoutMs ?? 15_000,
        silenceCheckIn: opts.silenceCheckIn,
        awaitGreeting: opts.awaitGreeting,
        promptOnUnclearSpeech: opts.promptOnUnclearSpeech,
        onLlmError: (message) => orchestrations.error(record.id, `llm_failed: ${message}`),
        onEvent: (event) => {
          // The debug timeline stays in memory while the call runs and is
          // persisted in one piece with the finished event.
          if (record.events.length < EVENT_TIMELINE_LIMIT) {
            record.events.push(`${Date.now() - startedAt}ms ${describeEvent(event)}`);
          }
          if (event.type === 'transcript') {
            const stutter = event.stutter.detected ? ', stuttering' : '';
            orchestrations.line(
              record.id,
              `[${event.volume.class}, ${event.pace.class}${stutter}] ${event.text}`,
            );
          } else if (event.type === 'dtmf') {
            orchestrations.line(record.id, `[key] ${event.digit}`);
          } else if (event.type === 'error') {
            orchestrations.error(record.id, `${event.code}: ${event.message}`);
          }
        },
      });
    if (orchestrator instanceof RealtimeAgent) opts.agent?.onCreated(orchestrator);
    runningOrchestrators.set(record.id, orchestrator);
    void orchestrator
      .run()
      .then((result) => {
        orchestrations.finish(record.id, {
          status: result.finalState,
          reason: result.reason,
          turns: result.turns,
          timeline: record.events,
        });
        if (record.direction === 'inbound' || record.followUpRequired) {
          void notifyClient(
            record.clientId,
            {
              event: 'call.ended',
              message:
                `Phone gateway: the ${record.direction} call with ${record.direction === 'inbound' ? record.from : record.to} ended (${record.status}${record.reason ? `: ${record.reason}` : ''}). ` +
                (record.followUpRequired
                  ? 'A CALLBACK IS OWED: fetch the record, execute the pending requests, respond, and call them back now.'
                  : `Review the transcript at $PHONE_GATEWAY_URL/orchestrations/${record.id} and act on any message taken.`),
              orchestrationId: record.id,
              direction: record.direction,
              from: record.from,
              to: record.to,
              status: record.status,
              reason: record.reason,
              followUpRequired: record.followUpRequired,
              statusUrl: `/orchestrations/${record.id}`,
            },
            record.followUpRequired ? { retryDelaysMs: followUpRetryDelays() } : {},
          );
        }
      })
      .catch((error: Error) => {
        orchestrations.finish(record.id, {
          status: 'failed',
          reason: error.message,
          turns: [],
          timeline: record.events,
        });
      })
      .finally(() => {
        runningOrchestrators.delete(record.id);
        opts.onDone?.();
      });
  };

  // One-shot, agent-friendly surface: a single POST places the call and runs
  // the whole conversation server-side toward the given goal; poll the status
  // URL for the live transcript and final result.
  app.post('/orchestrations', async (req, reply) => {
    const auth = authenticate(req, reply);
    if (!auth) return;
    const parsed = orchestrationBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'invalid body' });
    }
    const from = await resolveFromFor(auth, parsed.data.from, reply);
    if (!from) return;
    if (!(await checkCallQuota(auth, reply))) return;
    const spoken = await resolveVoice(parsed.data.voice, auth.kind === 'client' ? auth.client.id : undefined);
    try {
      spoken.voice = await preparePhoneVoice(spoken.voice, spoken.own);
    } catch (error) {
      return reply.code(424).send({ error: `voice unavailable: ${(error as Error).message}`, voice: spoken.own ? OWN_VOICE : spoken.voice });
    }
    // Voice preparation must succeed BEFORE Twilio rings the person.
    const started = await startCall(parsed.data.to, from);
    if (!started.ok) {
      return reply.code(424).send({ error: started.error, callId: started.callId });
    }

    const record = createOrchestrationRecord({
      id: started.callId,
      direction: 'outbound',
      ...(auth.kind === 'client' ? { clientId: auth.client.id } : {}),
      to: parsed.data.to,
      from,
      goal: parsed.data.goal,
    });
    runOrchestrator(record, {
      openingLine: parsed.data.openingLine,
      voice: spoken.voice,
      ownVoice: spoken.own,
      tools: parsed.data.tools,
      awaitGreeting: parsed.data.awaitGreeting,
      silenceTimeoutMs: parsed.data.silenceTimeoutMs,
      silenceCheckIn: parsed.data.silenceCheckIn,
      promptOnUnclearSpeech: parsed.data.promptOnUnclearSpeech,
    });

    return reply.code(202).send({
      orchestrationId: record.id,
      callId: record.id,
      to: record.to,
      from,
      goal: record.goal,
      voice: spoken.own ? OWN_VOICE : spoken.voice,
      ...(spoken.warning ? { warnings: [spoken.warning] } : {}),
      status: record.status,
      statusUrl: `/orchestrations/${record.id}`,
    });
  });

  app.get('/orchestrations/:id', async (req, reply) => {
    const auth = authenticate(req, reply);
    if (!auth) return;
    const { id } = req.params as { id: string };
    const record = orchestrations.get(id);
    if (!record) return reply.code(404).send({ error: 'no such orchestration' });
    if (auth.kind === 'client' && record.clientId !== auth.client.id) {
      return reply.code(404).send({ error: 'no such orchestration' });
    }
    return record;
  });

  // Discovery surface: how a polling agent notices calls it did not place
  // (notably answered inbound calls). Newest first; summaries only.
  app.get('/orchestrations', async (req, reply) => {
    const auth = authenticate(req, reply);
    if (!auth) return;
    const parsed = orchestrationListQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'invalid query' });
    }
    const records = orchestrations
      .list()
      .filter((r) => auth.kind !== 'client' || r.clientId === auth.client.id)
      .filter((r) => !parsed.data.direction || r.direction === parsed.data.direction)
      .filter((r) => !parsed.data.status || r.status === parsed.data.status)
      .filter((r) => (r.kind ?? undefined) === parsed.data.kind)
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
      .slice(0, parsed.data.limit)
      .map((r) => ({
        id: r.id,
        direction: r.direction,
        ...(r.kind ? { kind: r.kind } : {}),
        startedAt: r.startedAt,
        clientId: r.clientId,
        followUpRequired: r.followUpRequired,
        followUpDelivered: r.followUpDelivered,
        openRequests: r.pendingRequests.filter((q) => q.status !== 'answered').length,
        to: r.to,
        from: r.from,
        goal: r.goal,
        status: r.status,
        reason: r.reason,
        turnCount: r.turns.length,
        statusUrl: `/orchestrations/${r.id}`,
      }));
    return { count: records.length, orchestrations: records };
  });

  // Standing policy for answering incoming calls. Client tokens read/write
  // their own persisted persona (routed by which number was dialed); the
  // global fallback covers unbound numbers, with INBOUND_GOAL as boot default.
  app.post('/inbound-config', async (req, reply) => {
    const auth = authenticate(req, reply);
    if (!auth) return;
    const parsed = inboundConfigBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'invalid body' });
    }
    if (isOwnVoice(parsed.data.voice)) {
      if (auth.kind !== 'client' || auth.client.voiceClone?.status !== 'active') {
        return reply.code(400).send({ error: 'you have no cloned voice to answer with (see GET /voice-clone)' });
      }
      parsed.data.voice = OWN_VOICE;
    } else if (parsed.data.voice) {
      try {
        parsed.data.voice = await preparePhoneVoice(parsed.data.voice);
      } catch (error) {
        return reply.code(424).send({ error: `voice unavailable: ${(error as Error).message}` });
      }
    }
    if (auth.kind === 'client') {
      store.update(auth.client.id, { inbound: parsed.data });
      return { inbound: parsed.data };
    }
    inboundConfig = parsed.data;
    return { inbound: inboundConfig };
  });

  app.get('/inbound-config', async (req, reply) => {
    const auth = authenticate(req, reply);
    if (!auth) return;
    if (auth.kind === 'client') return { inbound: auth.client.inbound ?? null };
    return { inbound: inboundConfig };
  });

  app.delete('/inbound-config', async (req, reply) => {
    const auth = authenticate(req, reply);
    if (!auth) return;
    if (auth.kind === 'client') {
      store.update(auth.client.id, { inbound: null });
      return { inbound: null };
    }
    inboundConfig = null;
    return { inbound: null };
  });

  // Twilio hits this when someone dials one of our numbers. Answer with a
  // media-stream TwiML and hand the call to the standing inbound persona.
  app.post('/twilio/voice', async (req, reply) => {
    const params = (req.body ?? {}) as Record<string, string>;
    if (deps.webhookValidator) {
      const url = `${httpsBase() ?? `http://${req.headers.host ?? 'localhost'}`}/twilio/voice`;
      const signature = req.headers['x-twilio-signature'];
      const ok = deps.webhookValidator({
        signature: typeof signature === 'string' ? signature : undefined,
        url,
        params,
      });
      if (!ok) return reply.code(403).send({ error: 'invalid twilio signature' });
    }

    reply.type('text/xml');
    // Route by the dialed number: a bound number answers with its client's
    // persona (subject to that client's quota); unbound numbers use the
    // global fallback policy.
    const owner = params.To ? store.findByNumber(params.To) : undefined;
    const policy = owner ? (owner.inbound ?? null) : inboundConfig;
    if (!policy) return buildRejectTwiml();
    if (owner && (await overCallQuota(owner))) return buildRejectTwiml();

    const spoken = await resolveVoice(policy.voice, owner?.id);
    try {
      spoken.voice = await preparePhoneVoice(spoken.voice, spoken.own);
    } catch (error) {
      // Do not accept the incoming call into a speech engine known to fail.
      app.log.warn({ voice: spoken.voice, error: (error as Error).message }, 'inbound voice unavailable');
      return buildRejectTwiml();
    }

    const callId = randomUUID();
    const session = new CallSession(callId, {
      synthesizer: deps.synthesizer,
      transcriberFactory: deps.transcriberFactory,
      twilioApi: deps.twilioApi,
      defaultVoice: config.ttsVoice,
    });
    if (typeof params.CallSid === 'string' && params.CallSid.length > 0) {
      session.setDialing(params.CallSid);
    }
    registry.set(callId, session);

    const record = createOrchestrationRecord({
      id: callId,
      direction: 'inbound',
      ...(owner ? { clientId: owner.id } : {}),
      to: params.To ?? ownedNumbers.at(-1)?.phoneNumber ?? 'unknown',
      from: params.From ?? 'unknown',
      goal: policy.goal,
    });
    void notifyClient(owner?.id, {
      event: 'call.inbound.started',
      message:
        `Phone gateway: incoming call from ${record.from} is being answered on your number right now. ` +
        `Watch $PHONE_GATEWAY_URL/orchestrations/${record.id} every few seconds until it ends and fulfill any open tool request immediately (see capabilities/phone.md).`,
      orchestrationId: record.id,
      from: record.from,
      to: record.to,
      statusUrl: `/orchestrations/${record.id}`,
    });
    runOrchestrator(record, {
      openingLine: policy.openingLine,
      silenceTimeoutMs: policy.silenceTimeoutMs,
      silenceCheckIn: policy.silenceCheckIn,
      voice: spoken.voice,
      ownVoice: spoken.own,
    });

    return buildStreamTwiml(`${wsBase()}/twilio/media/${callId}`);
  });

  // ---------- voices ----------

  const voices = new VoiceCatalog(deps.voiceSources ?? []);
  /** Runtime default for callers without a per-client one (admin / open mode). */
  let defaultVoiceOverride: string | null = null;
  const previewCache = new Map<string, Buffer>();

  const serverDefaultVoice = (): string => defaultVoiceOverride ?? deps.realtime?.voice ?? config.ttsVoice;

  /**
   * Catalog samples alone do not establish permission to synthesize speech.
   * `own`: the voice is the client's own clone, which no catalog lists.
   */
  const preparePhoneVoice = async (id: string, own = false): Promise<string> => {
    if (!id.includes(':')) return id;
    const provider = id.split(':')[0]!.toLowerCase();
    const factory = deps.realtime?.ttsFactories?.[provider];
    if (!factory) throw new Error(`${provider} speech engine is not configured`);
    const voice = own ? { id } : await voices.prepare(id);
    await renderTtsLine(factory, voice.id.slice(voice.id.indexOf(':') + 1), 'Hello.');
    return voice.id;
  };

  /** The client's cloned voice, when it has one it may speak with. */
  const activeClone = (clientId?: string): VoiceCloneRecord | undefined => {
    const clone = clientId ? store.get(clientId)?.voiceClone : undefined;
    return clone?.status === 'active' && deps.realtime?.ttsFactories?.[clone.voiceId.split(':')[0]!] ? clone : undefined;
  };

  /**
   * The voice a call will speak with. An explicit choice wins, then the
   * client's default, then the server's. An unknown name never fails the call:
   * it falls back and says so. "mine" is the client's own cloned voice, which
   * only that client can use.
   */
  const resolveVoice = async (
    requested: string | undefined,
    clientId?: string,
  ): Promise<{ voice: string; warning?: string; own?: boolean }> => {
    const clone = activeClone(clientId);
    const stored = clientId ? store.get(clientId)?.voice : undefined;
    const fallback: { voice: string; own?: boolean } = isOwnVoice(stored)
      ? clone
        ? { voice: clone.voiceId, own: true }
        : { voice: serverDefaultVoice() }
      : { voice: stored ?? serverDefaultVoice() };
    if (!requested) return fallback;
    if (isOwnVoice(requested) || (clone && requested === clone.voiceId)) {
      if (clone) return { voice: clone.voiceId, own: true };
      return { ...fallback, warning: 'you have no cloned voice (see GET /voice-clone): using your default voice instead' };
    }
    const unknown = {
      ...fallback,
      warning: `unknown voice "${requested}": using "${fallback.own ? OWN_VOICE : fallback.voice}" instead (GET /voices lists the choices)`,
    };
    // Another client's cloned voice is nobody else's to use.
    if (store.list().some((c) => c.voiceClone?.voiceId === requested)) return unknown;
    // The classic engine hands the name straight to the TTS provider, as it always has.
    if (!deps.realtime) return { voice: voices.get(requested)?.id ?? requested };
    const known = await voices.find(requested).catch(() => undefined);
    // A provider voice is only usable when that provider's speech engine is configured.
    const provider = /^([a-z0-9]+):/i.exec(known?.id ?? '')?.[1]?.toLowerCase();
    if (known && (!provider || deps.realtime.ttsFactories?.[provider])) return { voice: known.id };
    return unknown;
  };

  /** How a client's own cloned voice appears in listings. */
  const ownVoiceInfo = (clone: VoiceCloneRecord): VoiceInfo => ({
    id: OWN_VOICE,
    name: 'Your voice',
    provider: clone.voiceId.split(':')[0] as VoiceInfo['provider'],
    gender: 'neutral',
    accent: 'Your own',
    age: 'middle-aged',
    description:
      clone.status === 'active'
        ? 'cloned from your own voice'
        : 'cloned from your own voice; not confirmed yet (POST /voice-clone/confirm to keep it)',
    previewUrl: '/voice-clone/preview',
  });

  /** The voice in use, described for a response (a clone is always shown as "mine"). */
  const describeVoice = async (spoken: { voice: string; own?: boolean }, clientId?: string): Promise<VoiceInfo | { id: string }> => {
    const clone = activeClone(clientId);
    if (spoken.own && clone) return ownVoiceInfo(clone);
    return (await voices.find(spoken.voice).catch(() => undefined)) ?? { id: spoken.voice };
  };

  // Browse the voices: filter by gender / accent / provider or free text, then
  // pass the chosen id as `voice` on a call, a persona, or POST /voice-config.
  app.get('/voices', async (req, reply) => {
    const auth = authenticate(req, reply);
    if (!auth) return;
    const parsed = voiceListQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'invalid query' });
    }
    const [found, everything] = await Promise.all([voices.listAll(parsed.data), voices.listAll()]);
    const notes = voices.notes();
    const clone = auth.kind === 'client' ? auth.client.voiceClone : undefined;
    const filtered = Boolean(parsed.data.gender || parsed.data.accent || parsed.data.provider || parsed.data.search);
    const list = clone && !filtered ? [ownVoiceInfo(clone), ...found] : found;
    const current = await resolveVoice(undefined, auth.kind === 'client' ? auth.client.id : undefined);
    return {
      count: list.length,
      default: current.own ? OWN_VOICE : current.voice,
      filters: voices.facets(everything),
      ...(notes.length > 0 ? { notes } : {}),
      voices: list,
    };
  });

  // A short spoken sample of one voice, as it sounds on a phone line (WAV).
  app.get('/voices/:id/preview', async (req, reply) => {
    const auth = authenticate(req, reply);
    if (!auth) return;
    if (isOwnVoice((req.params as { id: string }).id)) return sendClonePreview(auth, reply);
    const voice = await voices.find((req.params as { id: string }).id).catch(() => undefined);
    if (!voice) return reply.code(404).send({ error: 'unknown voice (GET /voices lists the choices)' });
    // Render through the same transport as calls: a public provider sample
    // can play even when this account cannot use the voice for synthesis.
    if (voice.provider !== 'openai') {
      const factory = deps.realtime?.ttsFactories?.[voice.provider];
      if (factory) {
        try {
          const prepared = await voices.prepare(voice.id);
          const audio = await renderTtsLine(factory, prepared.id.slice(prepared.id.indexOf(':') + 1), VOICE_PREVIEW_LINE);
          return reply.type('audio/wav').header('cache-control', 'no-store').send(mulawToWav(audio));
        } catch (error) {
          return reply.code(424).send({ error: `could not render preview: ${(error as Error).message}` });
        }
      }
    }
    if (voice.provider !== 'openai' || !deps.realtime) {
      return reply.code(501).send({ error: 'previews are not available for this voice on this server' });
    }
    let wav = previewCache.get(voice.id);
    if (!wav) {
      try {
        wav = mulawToWav(await renderLine(deps.realtime.socketFactory, deps.realtime.model, voice.id, VOICE_PREVIEW_LINE));
      } catch (error) {
        return reply.code(424).send({ error: `could not render preview: ${(error as Error).message}` });
      }
      previewCache.set(voice.id, wav);
    }
    return reply.type('audio/wav').header('cache-control', 'private, max-age=86400').send(wav);
  });

  // The default voice for this caller's calls (both directions). A client
  // token sets its own; the admin key / open mode sets the server-wide default.
  app.post('/voice-config', async (req, reply) => {
    const auth = authenticate(req, reply);
    if (!auth) return;
    const parsed = voiceConfigBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'invalid body' });
    }
    if (isOwnVoice(parsed.data.voice)) {
      const clone = auth.kind === 'client' ? activeClone(auth.client.id) : undefined;
      if (auth.kind !== 'client' || !clone) {
        return reply.code(400).send({ error: 'you have no cloned voice to switch to (see GET /voice-clone)' });
      }
      store.update(auth.client.id, { voice: OWN_VOICE });
      return { voice: ownVoiceInfo(clone) };
    }
    let voice = await voices.find(parsed.data.voice).catch(() => undefined);
    if (!voice) {
      return reply.code(400).send({ error: `unknown voice "${parsed.data.voice}" (GET /voices lists the choices)` });
    }
    try {
      voice = { ...voice, id: await preparePhoneVoice(voice.id) };
    } catch (error) {
      return reply.code(424).send({ error: `voice unavailable: ${(error as Error).message}` });
    }
    if (auth.kind === 'client') store.update(auth.client.id, { voice: voice.id });
    else defaultVoiceOverride = voice.id;
    return { voice };
  });

  app.get('/voice-config', async (req, reply) => {
    const auth = authenticate(req, reply);
    if (!auth) return;
    const clientId = auth.kind === 'client' ? auth.client.id : undefined;
    const spoken = await resolveVoice(undefined, clientId);
    const own = auth.kind === 'client' ? Boolean(auth.client.voice) : defaultVoiceOverride !== null;
    return {
      voice: await describeVoice(spoken, clientId),
      source: own ? 'configured' : 'server default',
      // Whether "mine" can be chosen (POST /voice-config {"voice": "mine"}).
      ...(auth.kind === 'client' ? { ownVoice: auth.client.voiceClone?.status ?? 'none' } : {}),
    };
  });

  app.delete('/voice-config', async (req, reply) => {
    const auth = authenticate(req, reply);
    if (!auth) return;
    if (auth.kind === 'client') store.update(auth.client.id, { voice: undefined });
    else defaultVoiceOverride = null;
    const clientId = auth.kind === 'client' ? auth.client.id : undefined;
    return { voice: await describeVoice(await resolveVoice(undefined, clientId), clientId), source: 'server default' };
  });

  // ---------- cloning the owner's own voice ----------
  //
  // Two ways to collect the speech, both ending in a voice only this client can
  // use (as "mine"): a call the gateway places to the owner's number, or a
  // recording the owner sends through their assistant. Either way the owner
  // says, in their own voice, that they agree.

  const cloning = deps.voiceCloning;
  const cloneTts = cloning ? deps.realtime?.ttsFactories?.[cloning.provider.provider] : undefined;
  /** Clients with a cloning call in progress. */
  const enrolling = new Set<string>();
  const recordingChallenges = new Map<string, { challenge: ConsentChallenge; expiresAt: number; attempts: number }>();
  /** How each client's latest attempt ended, for the assistant to explain (not kept across restarts). */
  const lastCloneAttempt = new Map<string, { at: string; method: 'call' | 'recording'; result: string; detail?: string }>();
  const clonePreviews = new Map<string, { audio: Buffer; contentType: string }>();
  const cloneDir = (clientId: string): string => path.join(dataDir, 'voice-clones', clientId);
  const maskNumber = (n: string): string => `number ending ${n.slice(-4)}`;

  const publicClone = (client: ClientRecord): Record<string, unknown> | null =>
    client.voiceClone
      ? {
          status: client.voiceClone.status,
          method: client.voiceClone.method,
          createdAt: client.voiceClone.createdAt,
          speechSeconds: client.voiceClone.speechSeconds,
          isDefault: client.voiceClone.status === 'active' && isOwnVoice(client.voice),
          previewUrl: '/voice-clone/preview',
        }
      : null;

  /** Sends the 4xx/5xx itself; null when this caller cannot clone a voice right now. */
  const cloningClient = (req: FastifyRequest, reply: FastifyReply): ClientRecord | null => {
    const auth = authenticate(req, reply);
    if (!auth) return null;
    if (auth.kind !== 'client') {
      reply.code(400).send({ error: 'a cloned voice belongs to one client: use a client token' });
      return null;
    }
    if (!cloning || !cloneTts) {
      reply.code(503).send({ error: 'voice cloning is not set up on this server' });
      return null;
    }
    // Read fresh: the token lookup may predate an update made in this same request cycle.
    return store.get(auth.client.id) ?? auth.client;
  };

  /** Why a new clone cannot be made now, or null. */
  const cloneBlocked = async (): Promise<string | null> => {
    try {
      const capacity = await cloning!.provider.capacity();
      if (!capacity.allowed) return 'the speech account\'s plan does not include voice cloning';
      if (capacity.used >= capacity.limit) return `all ${capacity.limit} cloned-voice places on the speech account are in use; the operator needs to free one or upgrade the plan`;
      return null;
    } catch (error) {
      return `the speech provider could not be reached (${(error as Error).message})`;
    }
  };

  const deleteCloneAudio = async (voiceId: string): Promise<void> => {
    clonePreviews.delete(voiceId);
    await cloning?.provider.remove(voiceId.slice(voiceId.indexOf(':') + 1)).catch((error: Error) => {
      console.warn(`voice clone ${voiceId} could not be deleted at the provider: ${error.message}`);
    });
  };

  /** Record a newly made clone on its client, replacing (and deleting) any earlier one. */
  const saveClone = async (
    clientId: string,
    made: { providerVoiceId: string; method: 'call' | 'recording'; keep: boolean; speechSeconds: number; consent: VoiceCloneRecord['consent'] },
    sample: { data: Buffer; ext: string },
  ): Promise<VoiceCloneRecord | null> => {
    const client = store.get(clientId);
    const voiceId = `${cloning!.provider.provider}:${made.providerVoiceId}`;
    if (!client) {
      // The client was removed while its voice was being made: nobody owns it.
      await deleteCloneAudio(voiceId);
      return null;
    }
    const previous = client.voiceClone;
    try {
      rmSync(cloneDir(clientId), { recursive: true, force: true });
      mkdirSync(cloneDir(clientId), { recursive: true });
      writeFileSync(path.join(cloneDir(clientId), `sample.${sample.ext}`), sample.data);
    } catch (error) {
      console.warn(`voice sample for ${clientId} could not be stored: ${(error as Error).message}`);
    }
    const record: VoiceCloneRecord = {
      voiceId,
      status: made.keep ? 'active' : 'pending',
      method: made.method,
      createdAt: new Date().toISOString(),
      speechSeconds: made.speechSeconds,
      consent: made.consent,
    };
    store.update(clientId, { voiceClone: record, ...(made.keep ? { voice: OWN_VOICE } : {}) });
    if (previous && previous.voiceId !== voiceId) await deleteCloneAudio(previous.voiceId);
    return record;
  };

  const removeClone = async (clientId: string): Promise<boolean> => {
    const client = store.get(clientId);
    if (!client?.voiceClone) return false;
    await deleteCloneAudio(client.voiceClone.voiceId);
    rmSync(cloneDir(clientId), { recursive: true, force: true });
    store.update(clientId, { voiceClone: undefined, ...(isOwnVoice(client.voice) ? { voice: undefined } : {}) });
    return true;
  };

  /** A new voice can take a moment before it will speak. */
  const waitUntilSpeaks = async (providerVoiceId: string): Promise<void> => {
    let last: Error | undefined;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await renderTtsLine(cloneTts!, providerVoiceId, 'Hello.', 8000);
        return;
      } catch (error) {
        last = error as Error;
        await new Promise((r) => setTimeout(r, 700));
      }
    }
    throw new Error(`the new voice would not speak (${last?.message ?? 'unknown reason'})`);
  };

  const placeCloningCall = async (
    client: ClientRecord,
  ): Promise<{ ok: true; record: OrchestrationRecord } | { ok: false; code: number; error: string }> => {
    const guide = cloning!.guideVoice;
    const guideId = guide.slice(guide.indexOf(':') + 1);
    try {
      // The guide must be able to speak BEFORE the owner's phone rings.
      await renderTtsLine(cloneTts!, guideId, 'Hello.');
    } catch (error) {
      return { ok: false, code: 424, error: `voice unavailable: ${(error as Error).message}` };
    }
    const started = await startCall(client.ownerNumber!, client.phoneNumber!);
    if (!started.ok) return { ok: false, code: 424, error: started.error };
    enrolling.add(client.id);

    const record = createOrchestrationRecord({
      id: started.callId,
      direction: 'outbound',
      clientId: client.id,
      to: client.ownerNumber!,
      from: client.phoneNumber!,
      goal: 'Voice cloning call: record the owner, with their agreement, and make a copy of their voice.',
      kind: 'voice-enrollment',
    });

    let agent: RealtimeAgent | undefined;
    let over = false;
    let sample: Uint8Array = new Uint8Array(0);
    /** Voices made on this call that still exist at the provider. */
    const made = new Set<string>();
    const enrollment = new VoiceEnrollmentCall({
      createVoice: async (speech) => {
        const { voiceId } = await cloning!.provider.create({
          name: `pgw ${client.id}`,
          description: `Cloned on a call for phone gateway client ${client.id}`,
          audio: mulawToWav(speech),
          filename: 'voice.wav',
          contentType: 'audio/wav',
        });
        made.add(voiceId);
        sample = speech;
        try {
          await waitUntilSpeaks(voiceId);
        } catch (error) {
          made.delete(voiceId);
          await deleteCloneAudio(`${cloning!.provider.provider}:${voiceId}`);
          throw error;
        }
        if (!over) agent?.setTts({ stream: cloneTts!(voiceId), key: `${cloning!.provider.provider}:${voiceId}` });
        return voiceId;
      },
      discardVoice: async (voiceId) => {
        made.delete(voiceId);
        if (!over) agent?.setTts({ stream: cloneTts!(guideId), key: guide });
        await deleteCloneAudio(`${cloning!.provider.provider}:${voiceId}`);
      },
      targetSpeechMs: cloning!.targetSpeechMs,
      tell: (text) => agent?.tell(text),
    });

    runOrchestrator(record, {
      openingLine: ENROLLMENT_OPENING,
      voice: guide,
      tools: [],
      silenceTimeoutMs: 20_000,
      agent: {
        systemPrompt: ENROLLMENT_PROMPT,
        localTools: enrollment.tools(),
        onCallerAudio: (mulaw, info) => enrollment.onCallerAudio(mulaw, info),
        tuning: ENROLLMENT_TUNING,
        onCreated: (created) => {
          agent = created;
        },
      },
      onDone: () => {
        over = true;
        enrolling.delete(client.id);
        const outcome = enrollment.outcome();
        const at = new Date().toISOString();
        void (async () => {
          if (outcome.voiceId && outcome.consent && made.has(outcome.voiceId)) {
            const keep = outcome.decision === 'keep';
            await saveClone(
              client.id,
              {
                providerVoiceId: outcome.voiceId,
                method: 'call',
                keep,
                speechSeconds: outcome.speechSeconds,
                consent: { ...outcome.consent, orchestrationId: record.id },
              },
              { data: mulawToWav(sample), ext: 'wav' },
            );
            lastCloneAttempt.set(client.id, { at, method: 'call', result: keep ? 'kept' : 'undecided' });
          } else {
            // Nothing is kept from a call that did not end with a voice.
            for (const voiceId of made) await deleteCloneAudio(`${cloning!.provider.provider}:${voiceId}`);
            const result = outcome.failure ? 'failed' : outcome.decision === 'discard' ? 'discarded' : !outcome.consent ? 'no consent given' : 'ended before a voice was made';
            lastCloneAttempt.set(client.id, { at, method: 'call', result, ...(outcome.failure ? { detail: outcome.failure } : {}) });
          }
        })().catch((error: Error) => console.error(`voice cloning call ${record.id} could not be settled: ${error.message}`));
      },
    });
    return { ok: true, record };
  };

  const sendClonePreview = async (auth: Auth, reply: FastifyReply): Promise<unknown> => {
    const clone = auth.kind === 'client' ? store.get(auth.client.id)?.voiceClone : undefined;
    if (!clone || !cloning) return reply.code(404).send({ error: 'you have no cloned voice (see GET /voice-clone)' });
    let preview = clonePreviews.get(clone.voiceId);
    if (!preview) {
      try {
        preview = await cloning.provider.sample(clone.voiceId.slice(clone.voiceId.indexOf(':') + 1), ENROLLMENT_AUDITION);
      } catch (error) {
        return reply.code(424).send({ error: `could not render preview: ${(error as Error).message}` });
      }
      if (clonePreviews.size > 50) clonePreviews.clear();
      clonePreviews.set(clone.voiceId, preview);
    }
    return reply.type(preview.contentType).header('cache-control', 'no-store').send(preview.audio);
  };

  // What the owner can do about a cloned voice, and where things stand.
  app.get('/voice-clone', async (req, reply) => {
    const auth = authenticate(req, reply);
    if (!auth) return;
    if (auth.kind !== 'client') return reply.code(400).send({ error: 'a cloned voice belongs to one client: use a client token' });
    if (!cloning || !cloneTts) return { available: false, reason: 'voice cloning is not set up on this server', clone: null };
    const client = store.get(auth.client.id) ?? auth.client;
    const blocked = client.voiceClone ? null : await cloneBlocked();
    const last = lastCloneAttempt.get(client.id);
    return {
      available: !blocked,
      ...(blocked ? { reason: blocked } : {}),
      clone: publicClone(client),
      inProgress: enrolling.has(client.id),
      ...(last ? { lastAttempt: last } : {}),
      methods: {
        call: client.ownerNumber && client.phoneNumber
          ? { available: true, to: maskNumber(client.ownerNumber), about: 'a call of about three minutes; the voice is played back before the call ends' }
          : {
              available: false,
              reason: client.phoneNumber
                ? 'no owner phone number is on file for this account (the operator sets it; it cannot be supplied here)'
                : 'this account has no phone number yet',
            },
        recording: { available: true, seconds: { minimum: 30, recommended: '60 to 90' }, formats: [...new Set(Object.values(RECORDING_TYPES))] },
      },
    };
  });

  // Start cloning. {"method": "call"} phones the owner now; {"method":
  // "recording"} returns the sentence their recording must begin with.
  app.post('/voice-clone', async (req, reply) => {
    const client = cloningClient(req, reply);
    if (!client) return;
    const parsed = voiceCloneBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'method must be "call" or "recording"' });
    }
    if (enrolling.has(client.id)) return reply.code(409).send({ error: 'a voice cloning call is already in progress' });
    const blocked = await cloneBlocked();
    if (blocked) return reply.code(503).send({ error: `a voice cannot be cloned right now: ${blocked}` });

    if (parsed.data.method === 'recording') {
      const challenge = makeChallenge();
      const expiresAt = Date.now() + RECORDING_CHALLENGE_TTL_MS;
      recordingChallenges.set(client.id, { challenge, expiresAt, attempts: 0 });
      return {
        method: 'recording',
        phrase: challenge.phrase,
        instructions:
          'Ask the owner for ONE voice recording of 60 to 90 seconds. It must begin with the phrase above, read word for word; after that they just talk naturally about anything (their day, their work, a trip). ' +
          'A quiet room, one take, nobody else speaking. Then send the audio file as the body of POST /voice-clone/recording.',
        seconds: { minimum: 30, recommended: '60 to 90' },
        expiresAt: new Date(expiresAt).toISOString(),
      };
    }

    if (!client.phoneNumber) {
      return reply.code(400).send({ error: 'no number registered: POST /numbers {"areaCode": "..."} first' });
    }
    if (!client.ownerNumber) {
      return reply.code(412).send({
        error: 'no owner phone number is on file for this account, so a cloning call cannot be placed. The operator sets it; it cannot be supplied here. Use {"method": "recording"} instead.',
      });
    }
    if (await overCallQuota(client)) {
      return reply.code(429).send({ error: `monthly call time limit reached (${client.limits.maxCallHoursPerMonth}h)` });
    }
    const placed = await placeCloningCall(client);
    if (!placed.ok) return reply.code(placed.code).send({ error: placed.error });
    return reply.code(202).send({
      method: 'call',
      orchestrationId: placed.record.id,
      to: maskNumber(client.ownerNumber),
      status: placed.record.status,
      statusUrl: `/orchestrations/${placed.record.id}`,
      next: 'Poll statusUrl until status is "ended", then GET /voice-clone for the result.',
    });
  });

  // The owner's recording, as the raw request body (Content-Type: audio/...).
  app.post('/voice-clone/recording', { bodyLimit: RECORDING_MAX_BYTES }, async (req, reply) => {
    const client = cloningClient(req, reply);
    if (!client) return;
    const pending = recordingChallenges.get(client.id);
    if (!pending || pending.expiresAt < Date.now()) {
      recordingChallenges.delete(client.id);
      return reply.code(409).send({ error: 'start with POST /voice-clone {"method": "recording"}: it gives the phrase the recording must begin with (valid for 30 minutes)' });
    }
    const type = String(req.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
    const ext = RECORDING_TYPES[type];
    if (!ext || !Buffer.isBuffer(req.body)) {
      return reply.code(415).send({ error: `send the audio file itself as the request body with its Content-Type (${Object.keys(RECORDING_TYPES).join(', ')})` });
    }
    const audio = req.body;
    if (audio.length < 20_000) return reply.code(422).send({ error: 'the recording is too short: 60 to 90 seconds of speech is needed' });
    if (enrolling.has(client.id)) return reply.code(409).send({ error: 'a voice cloning call is in progress' });
    // Each try is transcribed: a phrase is good for a handful of recordings, not an endless stream.
    if (++pending.attempts > RECORDING_MAX_ATTEMPTS) {
      recordingChallenges.delete(client.id);
      return reply.code(429).send({ error: 'too many recordings for this phrase: start again with POST /voice-clone {"method": "recording"}' });
    }

    let transcript: string;
    try {
      transcript = await cloning!.transcribe(audio, `recording.${ext}`);
    } catch (error) {
      return reply.code(424).send({ error: `the recording could not be read: ${(error as Error).message}` });
    }
    const consent = checkConsent(transcript, pending.challenge);
    const at = new Date().toISOString();
    const refuse = (code: number, result: string, error: string, extra: Record<string, unknown> = {}): unknown => {
      lastCloneAttempt.set(client.id, { at, method: 'recording', result, detail: error });
      return reply.code(code).send({ error, ...extra });
    };
    if (!consent.ok) {
      return refuse(422, 'consent phrase not heard', `the recording must begin with the phrase, read word for word: ${consent.problem}`, {
        phrase: pending.challenge.phrase,
        heard: transcript.slice(0, 240),
      });
    }
    const speechSeconds = Math.round(consent.wordCount / WORDS_PER_SECOND);
    if (consent.wordCount < RECORDING_MIN_WORDS) {
      return refuse(422, 'too short', `only about ${speechSeconds} seconds of speech were heard; 60 to 90 seconds makes a good copy. Ask for a longer recording (it must begin with the same phrase).`, {
        phrase: pending.challenge.phrase,
      });
    }
    const blocked = await cloneBlocked();
    if (blocked) return refuse(503, 'failed', `a voice cannot be cloned right now: ${blocked}`);

    let providerVoiceId: string;
    try {
      providerVoiceId = (
        await cloning!.provider.create({
          name: `pgw ${client.id}`,
          description: `Cloned from a recording for phone gateway client ${client.id}`,
          audio,
          filename: `recording.${ext}`,
          contentType: type,
        })
      ).voiceId;
      await waitUntilSpeaks(providerVoiceId).catch(async (error: Error) => {
        await deleteCloneAudio(`${cloning!.provider.provider}:${providerVoiceId}`);
        throw error;
      });
    } catch (error) {
      const message = (error as Error).message;
      if (error instanceof CloneRefused) {
        const canCall = Boolean(client.ownerNumber && client.phoneNumber);
        return refuse(422, 'refused by the speech provider', `the voice could not be made from this recording: ${message}.`, {
          suggestion: canCall
            ? 'Offer the owner the call instead: POST /voice-clone {"method": "call"}.'
            : 'A different recording (another device, a quieter room) may be accepted.',
        });
      }
      return refuse(424, 'failed', `the voice could not be made: ${message}`);
    }
    recordingChallenges.delete(client.id);
    await saveClone(
      client.id,
      { providerVoiceId, method: 'recording', keep: false, speechSeconds, consent: { at, words: transcript.slice(0, 300) } },
      { data: audio, ext },
    );
    lastCloneAttempt.set(client.id, { at, method: 'recording', result: 'undecided' });
    return reply.code(201).send({
      clone: publicClone(store.get(client.id)!),
      next: 'Let the owner hear it (GET /voice-clone/preview is an audio file). Then POST /voice-clone/confirm to keep it as the default voice, or DELETE /voice-clone to discard it.',
    });
  });

  // The cloned voice saying a couple of sentences (an audio file).
  app.get('/voice-clone/preview', async (req, reply) => {
    const auth = authenticate(req, reply);
    if (!auth) return;
    return sendClonePreview(auth, reply);
  });

  // The owner heard their voice and wants it: it becomes the default voice.
  app.post('/voice-clone/confirm', async (req, reply) => {
    const client = cloningClient(req, reply);
    if (!client) return;
    if (!client.voiceClone) return reply.code(404).send({ error: 'you have no cloned voice (see GET /voice-clone)' });
    store.update(client.id, { voiceClone: { ...client.voiceClone, status: 'active' }, voice: OWN_VOICE });
    const last = lastCloneAttempt.get(client.id);
    if (last?.result === 'undecided') lastCloneAttempt.set(client.id, { ...last, result: 'kept' });
    const updated = store.get(client.id)!;
    return { clone: publicClone(updated), voice: ownVoiceInfo(updated.voiceClone!) };
  });

  // Delete the cloned voice, at the speech provider and here.
  app.delete('/voice-clone', async (req, reply) => {
    const auth = authenticate(req, reply);
    if (!auth) return;
    if (auth.kind !== 'client') return reply.code(400).send({ error: 'a cloned voice belongs to one client: use a client token' });
    if (enrolling.has(auth.client.id)) return reply.code(409).send({ error: 'a voice cloning call is in progress' });
    recordingChallenges.delete(auth.client.id);
    const removed = await removeClone(auth.client.id);
    const clientId = auth.client.id;
    return { removed, voice: await describeVoice(await resolveVoice(undefined, clientId), clientId) };
  });

  // Where the gateway pings this client when their calls need attention
  // (tool.requested / followup.promised / call.inbound.started / call.ended).
  app.post('/notify-config', async (req, reply) => {
    const auth = authenticate(req, reply);
    if (!auth) return;
    if (auth.kind !== 'client') {
      return reply.code(400).send({ error: 'notify-config is per-client: use a client token' });
    }
    const parsed = notifyConfigBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'invalid body' });
    }
    if (!config.allowPrivateNotifyTargets && isForbiddenNotifyTarget(parsed.data.url)) {
      return reply.code(400).send({ error: 'notify url must be a public http(s) endpoint' });
    }
    store.update(auth.client.id, {
      notifyUrl: parsed.data.url,
      notifyHeaders: parsed.data.headers,
    });
    return { notifyUrl: parsed.data.url, headers: Object.keys(parsed.data.headers ?? {}) };
  });

  app.get('/notify-config', async (req, reply) => {
    const auth = authenticate(req, reply);
    if (!auth) return;
    if (auth.kind !== 'client') {
      return reply.code(400).send({ error: 'notify-config is per-client: use a client token' });
    }
    return { notifyUrl: auth.client.notifyUrl ?? null };
  });

  app.delete('/notify-config', async (req, reply) => {
    const auth = authenticate(req, reply);
    if (!auth) return;
    if (auth.kind !== 'client') {
      return reply.code(400).send({ error: 'notify-config is per-client: use a client token' });
    }
    store.update(auth.client.id, { notifyUrl: undefined, notifyHeaders: undefined });
    return { notifyUrl: null };
  });

  // ---------- admin: client management ----------

  // Mint a new client + API key. Admin only; the key is shown once here.
  app.post('/clients', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const parsed = clientsBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'invalid body' });
    }
    try {
      const client = store.create(parsed.data.name, parsed.data.phoneNumber);
      if (parsed.data.ownerNumber) store.update(client.id, { ownerNumber: parsed.data.ownerNumber });
      return reply.code(201).send(store.get(client.id));
    } catch (error) {
      return reply.code(409).send({ error: (error as Error).message });
    }
  });

  app.get('/clients', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    return store.list();
  });

  // Raw event-log audit view (admin): the append-only source of truth.
  app.get('/events', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const parsed = z
      .object({
        limit: z.coerce.number().int().min(1).max(500).default(100),
        stream: z.string().optional(),
      })
      .safeParse(req.query);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'invalid query' });
    }
    const events = eventStore.readRecent(parsed.data.limit, parsed.data.stream);
    return { count: events.length, events };
  });

  app.delete('/clients/:id', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const { id } = req.params as { id: string };
    if (!store.get(id)) return reply.code(404).send({ error: 'no such client' });
    // A cloned voice does not outlive the account it was made for.
    await removeClone(id);
    store.remove(id);
    // The number (if any) stays owned by the Twilio account; release it
    // separately via DELETE /numbers/:sid if it should stop billing.
    return { removed: id };
  });

  // The phone number of the person a client works for: the only number a
  // voice-cloning call may dial. Operator-set, so an assistant cannot be
  // talked into recording somebody else.
  app.put('/clients/:id/owner-number', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const { id } = req.params as { id: string };
    const client = store.get(id);
    if (!client) return reply.code(404).send({ error: 'no such client' });
    const parsed = ownerNumberBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'invalid body' });
    }
    // A voice cloned from one person is not carried over to a different owner.
    const changed = Boolean(client.ownerNumber && client.ownerNumber !== parsed.data.phoneNumber);
    const cloneRemoved = changed ? await removeClone(id) : false;
    store.update(id, { ownerNumber: parsed.data.phoneNumber });
    return { id, ownerNumber: parsed.data.phoneNumber, ...(cloneRemoved ? { voiceCloneRemoved: true } : {}) };
  });

  app.delete('/clients/:id/owner-number', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const { id } = req.params as { id: string };
    if (!store.get(id)) return reply.code(404).send({ error: 'no such client' });
    store.update(id, { ownerNumber: undefined });
    return { id, ownerNumber: null };
  });

  // Every cloned voice and how full the speech account is (admin).
  app.get('/voice-clones', async (req, reply) => {
    if (!requireAdmin(req, reply)) return;
    const clones = store
      .list()
      .filter((c) => c.voiceClone)
      .map((c) => ({ clientId: c.id, name: c.name, ...c.voiceClone }));
    const capacity = cloning ? await cloning.provider.capacity().catch((error: Error) => ({ error: error.message })) : null;
    return { available: Boolean(cloning && cloneTts), capacity, count: clones.length, clones };
  });

  // ---------- accounting ----------

  // Charges from the provider's records (the billing source of truth),
  // attributed to whichever client's number was involved. Admin sees all
  // accounts plus unattributed traffic; a client token sees its own.
  app.get('/accounting', async (req, reply) => {
    const auth = authenticate(req, reply);
    if (!auth) return;
    const parsed = accountingQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'invalid query' });
    }
    const days = parsed.data.days;
    try {
      const [calls, messages] = await Promise.all([
        deps.twilioApi.listCalls({ sinceDays: days, limit: 1000 }),
        deps.twilioApi.listSms({ sinceDays: days, limit: 500 }),
      ]);

      const attributedCallSids = new Set<string>();
      const attributedSmsSids = new Set<string>();
      const round = (v: number): number => Math.round(v * 10000) / 10000;

      const summarize = (phoneNumber: string | undefined) => {
        const myCalls = phoneNumber
          ? calls.filter((c) => c.from === phoneNumber || c.to === phoneNumber)
          : [];
        const mySms = phoneNumber
          ? messages.filter((m) => m.from === phoneNumber || m.to === phoneNumber)
          : [];
        for (const c of myCalls) attributedCallSids.add(c.sid);
        for (const m of mySms) attributedSmsSids.add(m.sid);
        const callSeconds = myCalls.reduce((sum, c) => sum + c.durationSeconds, 0);
        const callCost = myCalls.reduce((sum, c) => sum + (c.priceUsd ?? 0), 0);
        const smsCost = mySms.reduce((sum, m) => sum + (m.priceUsd ?? 0), 0);
        const rental = phoneNumber ? NUMBER_MONTHLY_ESTIMATE_USD : 0;
        return {
          calls: { count: myCalls.length, minutes: round(callSeconds / 60), costUsd: round(callCost) },
          sms: { count: mySms.length, costUsd: round(smsCost) },
          numberMonthlyEstimateUsd: rental,
          totalUsd: round(callCost + smsCost + rental),
        };
      };

      const clients = (auth.kind === 'client' ? [auth.client] : store.list()).map((c) => ({
        clientId: c.id,
        name: c.name,
        phoneNumber: c.phoneNumber ?? null,
        limits: c.limits,
        ...summarize(c.phoneNumber),
      }));

      if (auth.kind === 'client') {
        return { days, currency: 'USD', account: clients[0] };
      }

      const leftoverCalls = calls.filter((c) => !attributedCallSids.has(c.sid));
      const leftoverSms = messages.filter((m) => !attributedSmsSids.has(m.sid));
      const unattributed = {
        calls: {
          count: leftoverCalls.length,
          minutes: round(leftoverCalls.reduce((s, c) => s + c.durationSeconds, 0) / 60),
          costUsd: round(leftoverCalls.reduce((s, c) => s + (c.priceUsd ?? 0), 0)),
        },
        sms: {
          count: leftoverSms.length,
          costUsd: round(leftoverSms.reduce((s, m) => s + (m.priceUsd ?? 0), 0)),
        },
      };
      const totalUsd = round(
        clients.reduce((s, c) => s + c.totalUsd, 0) +
          unattributed.calls.costUsd +
          unattributed.sms.costUsd,
      );
      return { days, currency: 'USD', clients, unattributed, totalUsd };
    } catch (error) {
      return reply.code(424).send({ error: `accounting failed: ${(error as Error).message}` });
    }
  });

  // Fulfill a mid-call tool request: while the call is live the result is fed
  // straight into the conversation; after the call it records the answer and
  // clears the follow-up flag (the fulfiller then calls the person back).
  app.post('/orchestrations/:id/respond', async (req, reply) => {
    const auth = authenticate(req, reply);
    if (!auth) return;
    const { id } = req.params as { id: string };
    const record = orchestrations.get(id);
    if (!record || (auth.kind === 'client' && record.clientId !== auth.client.id)) {
      return reply.code(404).send({ error: 'no such orchestration' });
    }
    const parsed = respondBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: parsed.error.issues[0]?.message ?? 'invalid body' });
    }
    const request = record.pendingRequests.find((r) => r.id === parsed.data.requestId);
    if (!request) return reply.code(404).send({ error: 'no such tool request' });
    if (request.status === 'answered') {
      return reply.code(409).send({ error: 'request already answered' });
    }
    orchestrations.toolAnswered(id, request.id, parsed.data.result);
    const live = runningOrchestrators.get(id)?.provideToolResult(request.id, parsed.data.result);
    return { request, deliveredLive: live ?? false };
  });

  // Re-send the owed-callback ping on demand (after fixing a dead receiver,
  // say) and report how that delivery went — the same ping, same
  // notificationId, so an agent that did get it earlier just dedupes.
  app.post('/orchestrations/:id/notify', async (req, reply) => {
    const auth = authenticate(req, reply);
    if (!auth) return;
    const { id } = req.params as { id: string };
    const record = orchestrations.get(id);
    if (!record || (auth.kind === 'client' && record.clientId !== auth.client.id)) {
      return reply.code(404).send({ error: 'no such orchestration' });
    }
    if (!record.followUpRequired) {
      return reply.code(409).send({ error: 'no callback is owed on this orchestration' });
    }
    if (!record.clientId || !store.get(record.clientId)?.notifyUrl) {
      return reply.code(400).send({ error: 'this client has no notify url (POST /notify-config first)' });
    }
    const attempt = await notifyClient(record.clientId, followUpPayload(record, { redelivery: true }), {
      retryDelaysMs: [],
    });
    return { orchestrationId: id, followUpDelivered: record.followUpDelivered, attempt };
  });

  app.get('/calls/:callId', async (req, reply) => {
    const { callId } = req.params as { callId: string };
    const session = registry.get(callId);
    if (!session) return reply.code(404).send({ error: 'no such call' });
    return { callId, state: session.currentState };
  });

  app.delete('/calls/:callId', async (req, reply) => {
    const { callId } = req.params as { callId: string };
    const session = registry.get(callId);
    if (!session) return reply.code(404).send({ error: 'no such call' });
    void session.hangup();
    return reply.code(202).send({ callId, state: session.currentState });
  });

  await app.register(async (instance) => {
    instance.get('/twilio/media/:callId', { websocket: true }, (socket, req) => {
      const { callId } = req.params as { callId: string };
      const session = registry.get(callId);
      if (!session) {
        socket.close();
        return;
      }
      session.attachMediaWs(socket);
    });

    instance.get('/control/:callId', { websocket: true }, (socket, req) => {
      const { callId } = req.params as { callId: string };
      handleControlConnection(socket, registry.get(callId));
    });
  });

  return app;
}
