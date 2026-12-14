/**
 * Incident classifier for Nigeria security events.
 *
 * Pipeline: cheap keyword prefilter → in-memory LRU cache → Groq batch call.
 * Groq is still the final gatekeeper, but most items never reach it.
 *
 * Graceful failure: if GROQ_API_KEY is unset, or the call fails after retries,
 * or the response is unparseable, the per-item result is null. Callers MUST
 * treat null as "skip this item" — there is no regex fallback.
 */

import axios from "axios";
import crypto from "node:crypto";
import { Annotation, END, START, StateGraph } from "@langchain/langgraph";
import { z } from "zod";
import { looksLikeSecurityIncident } from "./prefilter";
import { extractState, geocode } from "../geocoder";

const GROQ_API_URL = "https://api.groq.com/openai/v1/chat/completions";
const RETIRED_MODEL_REPLACEMENTS: Record<string, string> = {
  "llama-3.1-8b-instant": "openai/gpt-oss-20b",
  "meta-llama/llama-4-scout-17b-16e-instruct": "openai/gpt-oss-20b",
  "llama-3.3-70b-versatile": "openai/gpt-oss-120b",
};

function resolveGroqModel(configured: string | undefined, fallback: string) {
  const requested = configured || fallback;
  const replacement = RETIRED_MODEL_REPLACEMENTS[requested];
  if (replacement) {
    console.warn(`[classifier] ${requested} is retired; using ${replacement}`);
    return replacement;
  }
  return requested;
}

const GROQ_MODEL = resolveGroqModel(process.env.GROQ_MODEL, "openai/gpt-oss-20b");
const GROQ_TIMEOUT_MS = parseInt(process.env.GROQ_TIMEOUT_MS || "30000", 10);
const GROQ_MAX_RETRIES = parseInt(process.env.GROQ_MAX_RETRIES || "5", 10);
// Conservative defaults for Groq's free-plan token limit. Slots are tracked
// per model, so the positive-only verification pass has its own pacing chain.
const GROQ_MIN_INTERVAL_MS = parseInt(
  process.env.GROQ_MIN_INTERVAL_MS || "12000",
  10,
);
// Second-opinion pass on positives only. Different model on purpose: Groq
// rate limits are per-model, so verification doesn't eat the triage quota.
const GROQ_VERIFY_MODEL =
  resolveGroqModel(process.env.GROQ_VERIFY_MODEL, "openai/gpt-oss-120b");
const GROQ_VERIFY_ENABLED = process.env.GROQ_VERIFY_ENABLED !== "false";
// Reject incidents whose extracted event date predates publication by more
// than this many days — they're retrospectives, not fresh incidents.
const MAX_EVENT_AGE_DAYS = parseInt(
  process.env.CLASSIFIER_MAX_EVENT_AGE_DAYS || "3",
  10,
);
const GROQ_BATCH_SIZE = Math.max(
  1,
  parseInt(process.env.GROQ_BATCH_SIZE || "5", 10),
);
const CLASSIFIER_MAX_TITLE_CHARS = parseInt(
  process.env.CLASSIFIER_MAX_TITLE_CHARS || "300",
  10,
);
const CLASSIFIER_MAX_DESCRIPTION_CHARS = parseInt(
  process.env.CLASSIFIER_MAX_DESCRIPTION_CHARS || "1200",
  10,
);
const CACHE_MAX = Math.max(
  100,
  parseInt(process.env.CLASSIFIER_CACHE_MAX || "5000", 10),
);

const classifierHealth = {
  configured: Boolean(process.env.GROQ_API_KEY),
  model: GROQ_MODEL,
  verify_model: GROQ_VERIFY_MODEL,
  verify_enabled: GROQ_VERIFY_ENABLED,
  model_available: null as boolean | null,
  verify_model_available: null as boolean | null,
  last_success_at: null as string | null,
  last_failure_at: null as string | null,
  last_error: null as string | null,
  // When a model's daily token cap is used up: until when no calls are made.
  paused_until: {} as Record<string, string>,
};

const INCIDENT_TYPES = [
  "bombing",
  "kidnapping",
  "massacre",
  "banditry",
  "herder_clash",
  "terrorism",
  "armed_attack",
  "cult_violence",
  "displacement",
];

const SEVERITIES = ["RED", "ORANGE", "YELLOW", "BLUE"];

const NON_INCIDENT = Object.freeze({
  is_security_incident: false,
  reasoning: null,
  type: null,
  location_text: null,
  date: null,
  actors: null,
  fatalities: 0,
  victims: 0,
  severity: "BLUE",
  summary: null,
});

const FOLLOW_UP_RE = new RegExp(
  [
    'contacts?\\s+.*family',
    'seeks?\\s+release',
    'demands?\\s+(rescue|release|action|justice)',
    'pledges?\\s+rescue',
    'vows?\\s+rescue',
    'talks?\\b',
    'negotiat(?:e|es|ed|ing|ion)',
    'condition\\b',
    'protests?\\b',
    'rall(?:y|ies)',
    'solidarity',
    'strike\\b',
    'faults?\\s+security',
    'tracking\\s+.*kidnappers?',
    'nabs?\\b',
    'arrests?\\b',
    'rescues?\\b',
    'rescued\\b',
    'releases?\\b',
    'released\\b',
    'mourns?\\b',
    'condemns?\\b',
    'outrage\\s+spreads',
    'morning\\s+recap',
    'high\\s+alert',
  ].join('|'),
  'i',
);

const FOREIGN_PLACE_RE = new RegExp(
  [
    'pakistan',
    'iraq',
    'london',
    'ukraine',
    'russia',
    'chad',
    'mali',
    'south\\s+africa',
    'east\\s+london',
    'poltava',
  ].join('|'),
  'i',
);

const ClassificationSchema = z.object({
  is_security_incident: z.boolean(),
  reasoning: z.string().nullable().optional(),
  reason: z.string().nullable().optional(),
  type: z.enum(INCIDENT_TYPES as [string, ...string[]]).nullable().optional(),
  location_text: z.string().nullable().optional(),
  date: z.string().nullable().optional(),
  actors: z.string().nullable().optional(),
  fatalities: z.number().int().min(0).max(500).nullable().optional(),
  casualty_count: z.number().int().min(0).max(500).nullable().optional(),
  victims: z.number().int().min(0).max(500).nullable().optional(),
  severity: z.enum(SEVERITIES as [string, ...string[]]).nullable().optional(),
  summary: z.string().nullable().optional(),
});

const buildSystemPrompt = (today) => `You are a security analyst. Your job: identify events that require a NEW security intervention.

Today's date is ${today}. Items may include a "Published:" line with the article's publication date — judge freshness against it.

CRITICAL: You must distinguish between the VIOLENCE itself and everything that follows it (rescues, arrests, trials, condemnations, investigations). Only the violence is a new incident.

For each item, follow these steps IN ORDER:

STEP 1 — WHAT IS THE NEW EVENT BEING REPORTED?
Identify what actually happened that is new news. Be precise:
- "Police rescue 15 abducted people" → the NEW event is the RESCUE, not the abduction
- "President condemns bombing" → the NEW event is the STATEMENT, not the bombing
- "Gunmen ambush convoy, kill 5" → the NEW event is the ATTACK itself
- "Court arraigns suspect for past murder" → the NEW event is the COURT PROCEEDING

STEP 2 — DOES THE NEW EVENT REQUIRE SECURITY INTERVENTION?
Set is_security_incident=true ONLY if the new event itself is an active act of violence or imminent threat:
- Active attacks, ambushes, bombings, kidnappings, massacres, armed assaults
- Fresh displacement caused by violence happening now/recently

Set is_security_incident=false for everything else:
- Rescue/recovery operations ("police rescue hostages", "victims freed", "bodies recovered") — the violence already happened
- Arrests or security operations referencing past crimes — the violence already happened
- Political reactions/condemnations ("X condemns Y", "X calls for investigation")
- Court/legal proceedings about past violence (bail, arraignment, trial, sentencing)
- Retrospective/cumulative reports ("X killed since 2020", "toll rises this year")
- Old events resurfacing: violence that happened more than a few days before the Published date, or that the text dates to a past month/year
- Feature/analysis/opinion journalism
- Road accidents, disease outbreaks, economics, appointments, weather

STEP 3 — TYPE (pick exactly one if is_security_incident=true):
bombing | kidnapping | massacre | banditry | herder_clash | terrorism | armed_attack | cult_violence | displacement

STEP 4 — EXTRACT STRUCTURED INCIDENT FACTS (THIS incident only):
- location_text: most specific location mentioned, or null
- date: when the violence HAPPENED as YYYY-MM-DD. Resolve relative phrases ("on Thursday", "yesterday") against the Published date. null only if truly undeterminable.
- actors: people/groups involved, or null
- summary: one sentence describing only the new incident
- fatalities: killed IN THIS EVENT (0 if unknown)
- victims:    abducted/kidnapped/displaced IN THIS EVENT (0 if not applicable)

STEP 5 — SEVERITY:
RED    → ≥30 killed, OR bombing/massacre with deaths, OR ≥100 kidnapped/displaced
ORANGE → ≥10 killed, OR ≥20 kidnapped, OR terrorism with deaths, OR ≥5 kidnapped
YELLOW → ≥1 fatality or victim, OR bombing/terrorism/kidnapping with unconfirmed count
BLUE   → security news with no casualties

---
FEW-SHOT EXAMPLES:

Input:
[
  {"id":0,"text":"Headline: Gunmen attack military convoy in Borno, kill 5 soldiers\\n\\nDescription: Suspected ISWAP fighters ambushed an army patrol vehicle on the Maiduguri-Damboa road on Thursday, killing five soldiers and injuring two others."},
  {"id":1,"text":"Headline: Tinubu condemns Kaduna market bombing, orders probe\\n\\nDescription: President Bola Tinubu has condemned the deadly explosion at Kasuwan Barci market and directed security agencies to investigate."},
  {"id":2,"text":"Headline: Lagos frees policemen who killed six traders over land\\n\\nDescription: Lagos DPP releases four policemen accused in the Owode Onirin traders killing, citing self-defence. Activist Femi Falana contests the decision."},
  {"id":3,"text":"Headline: 1,000 Abducted Nigerians: Families Face Agonizing Silence\\n\\nDescription: More than a thousand Nigerians abducted by bandits since 2020 remain missing as families wait for news."},
  {"id":4,"text":"Headline: Bandits abduct 43 passengers on Abuja-Kaduna highway\\n\\nDescription: Armed men intercepted a luxury bus on Thursday, marching 43 passengers into the forest. A ransom demand has been made."},
  {"id":5,"text":"Headline: IED blast kills 3 traders at Biu market, Borno\\n\\nDescription: A roadside bomb exploded near the Monday market in Biu, killing three civilians and wounding several others."},
  {"id":6,"text":"Headline: Police rescue 15 abducted on Calabar – Oron waterway\\n\\nDescription: Police have rescued 15 persons who were abducted by gunmen along the Calabar-Oron waterway in Cross River State. The suspects fled into the forest after a shootout with security operatives."},
  {"id":7,"text":"Headline: Army kills 12 bandits, rescues 30 hostages in Zamfara\\n\\nDescription: Troops of Operation Hadin Kai engaged armed bandits in their forest hideout, killing 12 and freeing 30 captives who were being held for ransom."}
]

Output:
{"results":[
  {"id":0,"reasoning":"Fresh ambush attack with confirmed soldier fatalities","is_security_incident":true,"type":"terrorism","location_text":"Maiduguri-Damboa road, Borno","date":null,"actors":"Suspected ISWAP fighters; Nigerian soldiers","fatalities":5,"victims":0,"severity":"ORANGE","summary":"Suspected ISWAP fighters ambushed an army patrol on the Maiduguri-Damboa road, killing five soldiers."},
  {"id":1,"reasoning":"Presidential condemnation of past event, not the incident","is_security_incident":false,"type":null,"location_text":null,"date":null,"actors":null,"fatalities":0,"victims":0,"severity":"BLUE","summary":null},
  {"id":2,"reasoning":"Court/DPP decision about a past killing, violence is not new","is_security_incident":false,"type":null,"location_text":null,"date":null,"actors":null,"fatalities":0,"victims":0,"severity":"BLUE","summary":null},
  {"id":3,"reasoning":"Retrospective feature on cumulative abductions since 2020","is_security_incident":false,"type":null,"location_text":null,"date":null,"actors":null,"fatalities":0,"victims":0,"severity":"BLUE","summary":null},
  {"id":4,"reasoning":"New kidnapping with confirmed victim count reported today","is_security_incident":true,"type":"kidnapping","location_text":"Abuja-Kaduna highway","date":null,"actors":"Armed men; bus passengers","fatalities":0,"victims":43,"severity":"RED","summary":"Armed men intercepted a bus on the Abuja-Kaduna highway and abducted 43 passengers."},
  {"id":5,"reasoning":"New IED blast with confirmed civilian deaths at market","is_security_incident":true,"type":"bombing","location_text":"Biu market, Borno","date":null,"actors":"Unknown bombers; traders","fatalities":3,"victims":0,"severity":"ORANGE","summary":"An IED exploded near Biu market in Borno, killing three traders."},
  {"id":6,"reasoning":"Rescue operation; abduction already happened","is_security_incident":false,"type":null,"location_text":null,"date":null,"actors":null,"fatalities":0,"victims":0,"severity":"BLUE","summary":null},
  {"id":7,"reasoning":"Military rescue operation, not new attack","is_security_incident":false,"type":null,"location_text":null,"date":null,"actors":null,"fatalities":0,"victims":0,"severity":"BLUE","summary":null}
]}

---
Now classify the real input. Respond ONLY with a JSON object containing a results array. Each element must be:
{"id": <same id as input>, "reasoning": "<≤16 words>", "is_security_incident": boolean, "type": string|null, "location_text": string|null, "date": "YYYY-MM-DD"|null, "actors": string|null, "fatalities": integer, "victims": integer, "severity": string, "summary": string|null}
Do not include any other text.`;

const CLASSIFICATION_RESPONSE_SCHEMA = {
  type: "object",
  properties: {
    results: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: { type: "integer" },
          reasoning: { type: ["string", "null"] },
          is_security_incident: { type: "boolean" },
          type: { type: ["string", "null"], enum: [...INCIDENT_TYPES, null] },
          location_text: { type: ["string", "null"] },
          date: { type: ["string", "null"] },
          actors: { type: ["string", "null"] },
          fatalities: { type: "integer", minimum: 0, maximum: 500 },
          victims: { type: "integer", minimum: 0, maximum: 500 },
          severity: { type: "string", enum: SEVERITIES },
          summary: { type: ["string", "null"] },
        },
        required: [
          "id", "reasoning", "is_security_incident", "type", "location_text",
          "date", "actors", "fatalities", "victims", "severity", "summary",
        ],
        additionalProperties: false,
      },
    },
  },
  required: ["results"],
  additionalProperties: false,
};

const VERIFICATION_RESPONSE_SCHEMA = {
  type: "object",
  properties: {
    results: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: { type: "integer" },
          confirmed: { type: "boolean" },
          reason: { type: "string" },
        },
        required: ["id", "confirmed", "reason"],
        additionalProperties: false,
      },
    },
  },
  required: ["results"],
  additionalProperties: false,
};

// ── Daily token cap (one pause per model) ──────────────────────────────────
// A per-day 429 ("tokens per day") does not clear in a minute, so retrying it
// only stalls the scrape cycle and the batch is dropped anyway. Instead the
// model is paused until the time Groq names, and calls fail at once until
// then. Failed items stay unprocessed, so the next scrape picks them up.
const DAILY_CAP_FALLBACK_MS = 10 * 60_000;
const _pausedUntilByModel = new Map<string, number>();

class GroqPausedError extends Error {
  until: number;
  constructor(model: string, until: number) {
    super(`Groq daily limit for ${model} reached; resumes at ${new Date(until).toISOString()}`);
    this.until = until;
  }
}

/** True when a 429 is a per-day cap rather than a per-minute one. */
function isDailyCap(message: string) {
  return /per day \((TPD|RPD)\)/i.test(message);
}

/** "Please try again in 1h2m31.488s" → milliseconds, or null if absent. */
function parseTryAgainMs(message: string) {
  const match = /try again in ((?:\d+h)?(?:\d+m)?(?:[\d.]+s)?)/i.exec(message || "");
  if (!match?.[1]) return null;
  const part = (unit: string) => Number(new RegExp(`([\\d.]+)${unit}`).exec(match[1])?.[1] || 0);
  const ms = (part("h") * 3600 + part("m") * 60 + part("s")) * 1000;
  return ms > 0 ? Math.ceil(ms) : null;
}

function pausedUntil(model: string) {
  const until = _pausedUntilByModel.get(model) || 0;
  if (until > Date.now()) return until;
  if (until) {
    _pausedUntilByModel.delete(model);
    delete classifierHealth.paused_until[model];
    console.log(`[classifier] Groq daily limit for ${model} has reset; resuming.`);
  }
  return 0;
}

function pauseModel(model: string, message: string, retryAfterSec: number) {
  const waitMs = Math.max(parseTryAgainMs(message) || 0, retryAfterSec * 1000) || DAILY_CAP_FALLBACK_MS;
  const until = Date.now() + waitMs;
  if (until > (_pausedUntilByModel.get(model) || 0)) {
    _pausedUntilByModel.set(model, until);
    classifierHealth.paused_until[model] = new Date(until).toISOString();
    console.warn(
      `[classifier] Groq daily limit for ${model} reached; pausing calls for ${Math.ceil(waitMs / 60_000)} min (until ${new Date(until).toISOString()}).`,
    );
  }
  return until;
}

// ── Slot-based rate limiter (one slot chain per model) ─────────────────────
const _nextSlotByModel = new Map();

async function _enforceRateLimit(model) {
  const now = Date.now();
  const waitUntil = Math.max(_nextSlotByModel.get(model) || 0, now);
  _nextSlotByModel.set(model, waitUntil + GROQ_MIN_INTERVAL_MS);
  const waitMs = waitUntil - now;
  if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
}

// ── LRU cache keyed by sha1(title|description) ─────────────────────────────
const _cache = new Map();

function cacheKey(title, description) {
  return crypto
    .createHash("sha1")
    .update(`${title}\n${description || ""}`)
    .digest("hex");
}

function cacheGet(key) {
  if (!_cache.has(key)) return undefined;
  const val = _cache.get(key);
  _cache.delete(key);
  _cache.set(key, val);
  return val;
}

function cacheSet(key, val) {
  if (_cache.has(key)) _cache.delete(key);
  _cache.set(key, val);
  if (_cache.size > CACHE_MAX) {
    const oldest = _cache.keys().next().value;
    _cache.delete(oldest);
  }
}

function isGroqEnabled() {
  return Boolean(process.env.GROQ_API_KEY);
}

function getClassifierHealth() {
  return { ...classifierHealth, paused_until: { ...classifierHealth.paused_until } };
}

async function checkClassifierModels() {
  classifierHealth.configured = isGroqEnabled();
  if (!classifierHealth.configured) {
    classifierHealth.model_available = false;
    classifierHealth.verify_model_available = false;
    classifierHealth.last_error = "GROQ_API_KEY is not configured";
    return getClassifierHealth();
  }

  try {
    const response = await axios.get("https://api.groq.com/openai/v1/models", {
      headers: { Authorization: `Bearer ${process.env.GROQ_API_KEY}` },
      timeout: GROQ_TIMEOUT_MS,
    });
    const models = new Set((response.data?.data || []).map((item: any) => item.id));
    classifierHealth.model_available = models.has(GROQ_MODEL);
    classifierHealth.verify_model_available = models.has(GROQ_VERIFY_MODEL);
    classifierHealth.last_error = !classifierHealth.model_available
      ? `Configured model is unavailable: ${GROQ_MODEL}`
      : GROQ_VERIFY_ENABLED && !classifierHealth.verify_model_available
        ? `Configured verification model is unavailable: ${GROQ_VERIFY_MODEL}`
        : null;
  } catch (error: any) {
    classifierHealth.model_available = null;
    classifierHealth.verify_model_available = null;
    classifierHealth.last_error = error?.response?.data?.error?.message || error?.message || "Model check failed";
  }
  return getClassifierHealth();
}

function sanitize(raw) {
  if (!raw || typeof raw !== "object") return null;

  const parsed = ClassificationSchema.safeParse(raw);
  if (!parsed.success) return { ...NON_INCIDENT };
  const value = parsed.data;

  if (value.is_security_incident !== true) {
    return {
      ...NON_INCIDENT,
      reasoning: value.reasoning || value.reason || null,
    };
  }

  if (!value.type || !INCIDENT_TYPES.includes(value.type)) {
    return { ...NON_INCIDENT, reasoning: value.reasoning || value.reason || null };
  }

  const type = value.type;
  const severity = value.severity && SEVERITIES.includes(value.severity) ? value.severity : "YELLOW";

  // Cap at 500 — genuine single-incident counts rarely exceed this;
  // larger numbers usually come from cumulative/retrospective reporting.
  const fatalities = Number.isFinite(value.fatalities) ? Math.floor(value.fatalities || 0) : 0;
  const victims = Number.isFinite(value.victims) ? Math.floor(value.victims || 0) : 0;

  return {
    is_security_incident: true,
    reasoning: value.reasoning || value.reason || null,
    type,
    location_text: value.location_text || null,
    date: value.date || null,
    actors: value.actors || null,
    fatalities,
    casualty_count: fatalities,
    victims,
    severity,
    summary: value.summary || null,
  };
}

function extractJSON(text) {
  if (!text || typeof text !== "string") return null;
  try {
    return JSON.parse(text);
  } catch {}

  const fence = text.match(/```(?:json)?\s*\n?([\s\S]*?)\n?\s*```/);
  if (fence) {
    try {
      return JSON.parse(fence[1]);
    } catch {}
  }

  // Try object or array slice
  for (const [open, close] of [
    ["[", "]"],
    ["{", "}"],
  ]) {
    const s = text.indexOf(open);
    const e = text.lastIndexOf(close);
    if (s !== -1 && e > s) {
      try {
        return JSON.parse(text.slice(s, e + 1));
      } catch {}
    }
  }
  return null;
}

function itemText(b) {
  const published = b.publishedAt
    ? `\nPublished: ${String(b.publishedAt).slice(0, 10)}`
    : "";
  return `Headline: ${(b.title || "").slice(0, CLASSIFIER_MAX_TITLE_CHARS)}${published}\n\nDescription: ${(b.description || "(none)").slice(0, CLASSIFIER_MAX_DESCRIPTION_CHARS)}`;
}

/**
 * One Groq chat call returning a JSON array, with per-model rate limiting
 * and 429/503 retries. Throws on unrecoverable errors (incl. 413 — callers
 * split the batch).
 */
async function callGroqArray({ model, systemPrompt, userContent, maxTokens, label, schema }) {
  let lastError = null;

  for (let attempt = 1; attempt <= GROQ_MAX_RETRIES; attempt++) {
    // Checked before and after the slot wait: another call may hit the cap
    // while this one is queued.
    let paused = pausedUntil(model);
    if (paused) throw new GroqPausedError(model, paused);
    await _enforceRateLimit(model);
    paused = pausedUntil(model);
    if (paused) throw new GroqPausedError(model, paused);

    try {
      const resp = await axios.post(
        GROQ_API_URL,
        {
          model,
          messages: [
            { role: "system", content: systemPrompt },
            { role: "user", content: userContent },
          ],
          temperature: 0,
          max_tokens: maxTokens,
          reasoning_effort: "low",
          include_reasoning: false,
          response_format: {
            type: "json_schema",
            json_schema: {
              name: `${label}_results`,
              strict: true,
              schema,
            },
          },
        },
        {
          headers: {
            Authorization: `Bearer ${process.env.GROQ_API_KEY}`,
            "Content-Type": "application/json",
          },
          timeout: GROQ_TIMEOUT_MS,
        },
      );

      const content = resp.data?.choices?.[0]?.message?.content;
      if (!content) throw new Error("Groq returned empty content");

      const parsed = extractJSON(content);
      if (!Array.isArray(parsed?.results)) {
        throw new Error(`Expected a results array, got: ${content.slice(0, 200)}`);
      }
      classifierHealth.last_success_at = new Date().toISOString();
      classifierHealth.last_error = null;
      return parsed.results;
    } catch (err) {
      const status = err.response?.status;
      lastError = err;
      classifierHealth.last_failure_at = new Date().toISOString();
      classifierHealth.last_error = err?.response?.data?.error?.message || err?.message || "Classifier request failed";

      if (status === 429 && isDailyCap(classifierHealth.last_error || "")) {
        const retryAfterSec = parseInt(err.response?.headers?.["retry-after"] || "0", 10) || 0;
        throw new GroqPausedError(model, pauseModel(model, classifierHealth.last_error || "", retryAfterSec));
      }

      if (status === 429 && attempt < GROQ_MAX_RETRIES) {
        const retryAfterMs =
          parseInt(err.response?.headers?.["retry-after"] || "0", 10) * 1000 ||
          0;
        const backoffMs = Math.min(
          retryAfterMs || GROQ_MIN_INTERVAL_MS * Math.pow(2, attempt - 1),
          60000,
        );
        console.warn(
          `[${label}] 429 (attempt ${attempt}/${GROQ_MAX_RETRIES}), waiting ${Math.round(backoffMs / 1000)}s…`,
        );
        _nextSlotByModel.set(model, Date.now() + backoffMs);
        await new Promise((r) => setTimeout(r, backoffMs));
        continue;
      }

      if (status === 503 && attempt < GROQ_MAX_RETRIES) {
        const backoffMs = Math.min(
          GROQ_MIN_INTERVAL_MS * Math.pow(2, attempt - 1),
          30000,
        );
        console.warn(
          `[${label}] 503 (attempt ${attempt}/${GROQ_MAX_RETRIES}), waiting ${Math.round(backoffMs / 1000)}s…`,
        );
        await new Promise((r) => setTimeout(r, backoffMs));
        continue;
      }

      throw err;
    }
  }

  throw lastError || new Error(`[${label}] retries exhausted`);
}

async function callGroqBatch(batch) {
  const payload = batch.map((b, i) => ({ id: i, text: itemText(b) }));

  try {
    const parsed = await callGroqArray({
      model: GROQ_MODEL,
      systemPrompt: buildSystemPrompt(new Date().toISOString().slice(0, 10)),
      userContent: JSON.stringify(payload),
      maxTokens: 320 * batch.length + 200,
      label: "classifier",
      schema: CLASSIFICATION_RESPONSE_SCHEMA,
    });

    const byId = new Map();
    for (const r of parsed) {
      if (r && Number.isInteger(r.id)) {
        byId.set(r.id, r);
        if (r.reasoning || r.reason) {
          const verdict = r.is_security_incident ? `✓ ${r.type}` : "✗ skip";
          console.log(`  [${verdict}] ${r.reasoning || r.reason}`);
        }
      }
    }
    return batch.map((_, i) => sanitize(byId.get(i)));
  } catch (err) {
    if (err instanceof GroqPausedError) {
      console.warn(`[classifier] ${batch.length} item(s) left for a later run: ${err.message}.`);
      return batch.map(() => null);
    }
    const status = err.response?.status;

    if (status === 413 && batch.length > 1) {
      const mid = Math.ceil(batch.length / 2);
      console.warn(
        `[classifier] Batch too large (${batch.length}); splitting into ${mid}+${batch.length - mid}.`,
      );
      const left = await callGroqBatch(batch.slice(0, mid));
      const right = await callGroqBatch(batch.slice(mid));
      return [...left, ...right];
    }

    const msg = err.response?.data?.error?.message || err.message;
    console.warn(
      `[classifier] Groq batch failed (${status ?? "n/a"}): ${msg}. Dropping batch.`,
    );
    return batch.map(() => null);
  }
}

const buildVerifySystemPrompt = (today) => `You audit security-incident classifications for a Nigeria operations map. Today's date is ${today}.

For each item, a fast model already flagged it as a NEW security incident. Your job is to catch its mistakes. Confirm ONLY if the text is a report of a fresh act of violence or imminent threat in NIGERIA that occurred within the last few days (judge against the Published date when present).

Reject (confirmed=false) if the item is actually:
- A rescue, arrest, surrender, or security operation about violence that already happened
- A political reaction, condemnation, condolence, or policy debate
- A court or legal proceeding about past violence
- A retrospective, cumulative toll, anniversary, analysis, opinion, or explainer piece
- Violence that happened weeks or months before the Published date
- An event outside Nigeria
- Not about violence at all (accidents, disease, economics, sports)

Respond ONLY with a JSON object: {"results":[{"id": <input id>, "confirmed": boolean, "reason": "<≤12 words>"}]}`;

/**
 * Second-opinion check on triage positives. Returns one verdict per item:
 * {confirmed, reason} or null when verification was unavailable. Downstream
 * confidence scoring treats unavailable verification as human-review only.
 */
async function callVerifyBatch(batch) {
  const payload = batch.map((b, i) => ({ id: i, text: itemText(b) }));

  try {
    const parsed = await callGroqArray({
      model: GROQ_VERIFY_MODEL,
      systemPrompt: buildVerifySystemPrompt(
        new Date().toISOString().slice(0, 10),
      ),
      userContent: JSON.stringify(payload),
      maxTokens: 60 * batch.length + 100,
      label: "verify",
      schema: VERIFICATION_RESPONSE_SCHEMA,
    });

    const byId = new Map();
    for (const r of parsed) {
      if (r && Number.isInteger(r.id)) byId.set(r.id, r);
    }
    return batch.map((_, i) => byId.get(i) ?? null);
  } catch (err) {
    const status = err.response?.status;

    if (status === 413 && batch.length > 1) {
      const mid = Math.ceil(batch.length / 2);
      const left = await callVerifyBatch(batch.slice(0, mid));
      const right = await callVerifyBatch(batch.slice(mid));
      return [...left, ...right];
    }

    const msg = err.response?.data?.error?.message || err.message;
    console.warn(
      `[verify] Batch failed (${status ?? "n/a"}): ${msg}. Keeping triage results unverified.`,
    );
    return batch.map(() => null);
  }
}

const ClassifierGraphState = Annotation.Root({
  runId: Annotation<string>(),
  items: Annotation<any[]>(),
  results: Annotation<any[]>(),
  toCall: Annotation<any[]>(),
  stats: Annotation<any>(),
});

function classifierPrefilterNode(state) {
  const results = new Array(state.items.length);
  const toCall = [];

  for (let i = 0; i < state.items.length; i++) {
    const title = state.items[i].title || "";
    const description = state.items[i].description || "";

    if (!looksLikeSecurityIncident(title, description)) {
      results[i] = { ...NON_INCIDENT };
      continue;
    }

    const key = cacheKey(title, description);
    const cached = cacheGet(key);
    if (cached !== undefined) {
      results[i] = cached;
      continue;
    }

    toCall.push({
      index: i,
      key,
      title,
      description,
      publishedAt: state.items[i].publishedAt || null,
    });
  }

  const filteredOrCached = state.items.length - toCall.length;
  console.log(
    `[graph:${state.runId}:prefilter] ${state.items.length} item(s) -> ${filteredOrCached} filtered/cached, ${toCall.length} need LLM`,
  );

  return {
    results,
    toCall,
    stats: {
      input: state.items.length,
      filteredOrCached,
      llmItems: toCall.length,
    },
  };
}

function routeAfterPrefilter(state) {
  const route = state.toCall?.length ? "triage_extract" : "done";
  console.log(`[graph:${state.runId}:route] prefilter -> ${route}`);
  return route;
}

async function triageExtractNode(state) {
  const results = [...state.results];
  console.log(`[graph:${state.runId}:triage_extract] entering with ${state.toCall.length} item(s)`);

  if (!isGroqEnabled()) {
    console.warn("[classifier] GROQ_API_KEY not set — skipping LLM items.");
    for (const t of state.toCall) results[t.index] = null;
    console.log(`[graph:${state.runId}:triage_extract] no Groq key -> returning null results`);
    return { results };
  }

  const batches = [];
  for (let i = 0; i < state.toCall.length; i += GROQ_BATCH_SIZE) {
    batches.push(state.toCall.slice(i, i + GROQ_BATCH_SIZE));
  }

  console.log(
    `[classifier:${state.runId}] ${state.items.length} items: ${state.stats.filteredOrCached} filtered/cached, ${state.toCall.length} → ${batches.length} LLM batch(es)`,
  );

  let incidents = 0;
  for (let batchIndex = 0; batchIndex < batches.length; batchIndex++) {
    const batch = batches[batchIndex];
    const paused = pausedUntil(GROQ_MODEL);
    if (paused) {
      const left = batches.slice(batchIndex).flat();
      for (const t of left) results[t.index] = null;
      console.warn(
        `[graph:${state.runId}:triage_extract] Groq paused until ${new Date(paused).toISOString()}; ${left.length} item(s) left for a later run.`,
      );
      break;
    }
    console.log(
      `[graph:${state.runId}:triage_extract] Groq batch ${batchIndex + 1}/${batches.length}: ${batch.length} item(s)`,
    );
    const batchResults = await callGroqBatch(
      batch.map((t) => ({
        title: t.title,
        description: t.description,
        publishedAt: t.publishedAt,
      })),
    );

    for (let j = 0; j < batch.length; j++) {
      const t = batch[j];
      const r = batchResults[j];
      results[t.index] = r;
      if (r) {
        cacheSet(t.key, r);
        if (r.is_security_incident) incidents++;
      }
    }
  }

  console.log(
    `[graph:${state.runId}:triage_extract] ${state.toCall.length} LLM item(s) -> ${incidents} incident(s)`,
  );

  return {
    results,
    stats: {
      ...state.stats,
      incidents,
      batches: batches.length,
    },
  };
}

async function verifyNode(state) {
  const results = [...state.results];
  const keyByIndex = new Map(
    (state.toCall || []).map((t) => [t.index, t.key]),
  );

  // Only re-check positives from THIS run's LLM calls — cached positives
  // already survived verification when they were first classified.
  const positives = [];
  for (let i = 0; i < results.length; i++) {
    if (results[i]?.is_security_incident && keyByIndex.has(i))
      positives.push(i);
  }

  if (!positives.length || !GROQ_VERIFY_ENABLED || !isGroqEnabled()) {
    if (positives.length) {
      console.log(
        `[graph:${state.runId}:verify] disabled — keeping ${positives.length} unverified positive(s)`,
      );
      for (const idx of positives) {
        results[idx] = { ...results[idx], verification_status: "unavailable" };
        const key = keyByIndex.get(idx);
        if (key) cacheSet(key, results[idx]);
      }
    }
    return { results };
  }

  let rejected = 0;
  for (let s = 0; s < positives.length; s += GROQ_BATCH_SIZE) {
    const slice = positives.slice(s, s + GROQ_BATCH_SIZE);
    const verdicts = await callVerifyBatch(
      slice.map((i) => ({
        title: state.items[i]?.title || "",
        description: state.items[i]?.description || "",
        publishedAt: state.items[i]?.publishedAt || null,
      })),
    );

    for (let j = 0; j < slice.length; j++) {
      const verdict = verdicts[j];
      const idx = slice[j];
      const key = keyByIndex.get(idx);
      if (!verdict) {
        results[idx] = { ...results[idx], verification_status: "unavailable" };
        if (key) cacheSet(key, results[idx]);
        continue;
      }
      if (verdict.confirmed !== false) {
        results[idx] = { ...results[idx], verification_status: "confirmed" };
        if (key) cacheSet(key, results[idx]);
        continue;
      }

      rejected++;
      results[idx] = {
        ...NON_INCIDENT,
        reasoning: `verify: ${verdict.reason || "rejected by second pass"}`,
        verification_status: "rejected",
      };
      console.log(`  [✗ verify] ${verdict.reason || "rejected"}`);
      if (key) cacheSet(key, results[idx]);
    }
  }

  console.log(
    `[graph:${state.runId}:verify] ${positives.length} positive(s) -> ${rejected} rejected by ${GROQ_VERIFY_MODEL}`,
  );

  return {
    results,
    stats: {
      ...state.stats,
      incidents: Math.max(0, (state.stats.incidents || 0) - rejected),
      verifyRejected: rejected,
    },
  };
}

function publishGuardNode(state) {
  const results = [...state.results];
  let guardRejected = 0;
  let incidents = 0;

  for (let i = 0; i < results.length; i++) {
    const result = results[i];
    if (!result?.is_security_incident) continue;

    const item = state.items[i] || {};
    const text = `${item.title || ""} ${item.description || ""}`;
    const locationText = result.location_text || "";
    const guardText = `${text} ${locationText}`;
    const geo = geocode(locationText) || geocode(text);
    const stateName = geo?.state || extractState(guardText);

    // Stale-event check: only enforceable when the caller supplied a
    // publication date (hot RSS/Telegram items). Cold backfill sources
    // (HAPI, ReliefWeb) omit publishedAt and skip this on purpose.
    let staleDays = null;
    if (result.date && item.publishedAt) {
      const eventMs = new Date(result.date).getTime();
      const publishedMs = new Date(item.publishedAt).getTime();
      if (Number.isFinite(eventMs) && Number.isFinite(publishedMs)) {
        staleDays = (publishedMs - eventMs) / 86400000;
      }
    }

    let reason = null;
    const guardFlags = [];
    if (FOLLOW_UP_RE.test(text)) {
      reason = "Follow-up story, not a fresh incident";
    } else if (FOREIGN_PLACE_RE.test(guardText) && !stateName) {
      reason = "Foreign or non-Nigeria story";
    }
    if (!geo && !stateName) guardFlags.push("location_unresolved");
    if (staleDays !== null && staleDays > MAX_EVENT_AGE_DAYS) guardFlags.push("stale_event");

    if (reason) {
      guardRejected++;
      results[i] = {
        ...NON_INCIDENT,
        reasoning: reason,
      };
      continue;
    }

    results[i] = { ...result, guard_flags: guardFlags };
    incidents++;
  }

  console.log(
    `[graph:${state.runId}:publish_guard] ${state.stats.incidents || 0} candidate incident(s) -> ${incidents} ready for evidence scoring, ${guardRejected} rejected`,
  );

  return {
    results,
    stats: {
      ...state.stats,
      incidents,
      guardRejected,
    },
  };
}

const classifierGraph = new StateGraph(ClassifierGraphState)
  .addNode("prefilter", classifierPrefilterNode)
  .addNode("triage_extract", triageExtractNode)
  .addNode("verify", verifyNode)
  .addNode("publish_guard", publishGuardNode)
  .addEdge(START, "prefilter")
  .addConditionalEdges("prefilter", routeAfterPrefilter, {
    triage_extract: "triage_extract",
    done: END,
  })
  .addEdge("triage_extract", "verify")
  .addEdge("verify", "publish_guard")
  .addEdge("publish_guard", END)
  .compile();

/**
 * Classify a single item. Returns the sanitized result, or null on failure.
 * Goes through prefilter and cache, same as classifyMany.
 */
async function classify(title, description = "") {
  const [result] = await classifyMany([{ title, description }]);
  return result;
}

/**
 * Classify many items. Preserves input order. Each result is either a
 * sanitized object or null (on per-item failure).
 *
 * Steps per item:
 *   1. prefilter  — regex gate; misses return NON_INCIDENT without API call
 *   2. cache      — sha1(title|description) lookup
 *   3. batch call — remaining items grouped into Groq calls of BATCH_SIZE
 */
async function classifyMany(items) {
  const start = Date.now();
  const runId = crypto.randomBytes(2).toString("hex");
  const finalState = await classifierGraph.invoke({ runId, items });
  const results = finalState.results || new Array(items.length).fill(null);
  const stats = finalState.stats || {};

  const elapsed = ((Date.now() - start) / 1000).toFixed(1);
  if (!stats.llmItems) {
    console.log(
      `[classifier:${runId}] ${items.length} items: ${stats.filteredOrCached ?? items.length} filtered/cached, 0 LLM calls`,
    );
  }
  console.log(
    `[classifier:${runId}] LangGraph done in ${elapsed}s — ${stats.incidents || 0} incidents from ${stats.llmItems || 0} LLM items`,
  );
  return results;
}

export { classify, classifyMany, isGroqEnabled, checkClassifierModels, getClassifierHealth, resolveGroqModel, isDailyCap, parseTryAgainMs };
