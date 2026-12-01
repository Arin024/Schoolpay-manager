import crypto from 'node:crypto';
import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import {
  getCurriculumStandard,
  getEducationStage,
  type CurriculumStandardId,
  type DifficultyLevelId,
  type EducationStageId,
} from './cbtCurriculumEngine.ts';

export interface GeneratedCbtQuestion {
  question_type: 'MCQ';
  question_text: string;
  option_a: string;
  option_b: string;
  option_c: string;
  option_d: string;
  correct_answer: 'A' | 'B' | 'C' | 'D';
  explanation: string;
  topic_tag: string;
  cognitive_level: 'RECALL' | 'UNDERSTANDING' | 'APPLICATION' | 'ANALYSIS';
  marks: number;
}

export interface GenerateCbtQuestionsParams {
  subjectName: string;
  classLabel: string;
  educationStage: EducationStageId;
  ageRange?: string;
  curriculumStandard: CurriculumStandardId;
  difficulty: DifficultyLevelId;
  questionCount: number;
  topicFocus?: string | null;
  marksPerQuestion?: number;
  excludeStems?: string[];
}

// Remember the last verified working model per API key fingerprint so subsequent
// requests hit the fastest working model immediately with zero fallback probe latency.
let cachedWorkingModel: { keyHash: string; model: string } | null = null;

function sanitizeApiKey(raw: string | undefined): string {
  if (!raw) return '';
  let key = raw.trim();
  // Strip accidental surrounding quotes pasted into Render/host env dashboards
  if ((key.startsWith('"') && key.endsWith('"')) || (key.startsWith("'") && key.endsWith("'"))) {
    key = key.slice(1, -1).trim();
  }
  return key;
}

export function isGeminiCbtConfigured(): boolean {
  const key = sanitizeApiKey(process.env.GEMINI_API_KEY) || sanitizeApiKey(process.env.GOOGLE_API_KEY);
  return Boolean(key && key !== 'MY_GEMINI_API_KEY');
}

function getApiKeyOrThrow(): string {
  const apiKey = sanitizeApiKey(process.env.GEMINI_API_KEY) || sanitizeApiKey(process.env.GOOGLE_API_KEY);
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    const err = new Error(
      'AI Question Generation requires GEMINI_API_KEY to be configured in your server environment variables (Render Environment or Settings > Secrets).'
    ) as Error & { status?: number; code?: string };
    err.status = 503;
    err.code = 'GEMINI_API_KEY_MISSING';
    throw err;
  }
  return apiKey;
}

function getGeminiClient(apiKey: string, timeoutMs: number): GoogleGenAI {
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      timeout: timeoutMs,
      // Disable the SDK's hidden 5x exponential-backoff retry loop (which can stall for 60s+ on 429/5xx)
      // so our model-fallback & timeout logic responds fast and predictably.
      retryOptions: {
        attempts: 1,
      },
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

/**
 * Returns the ordered list of active, non-deprecated Gemini models to try.
 * - Honors explicit GEMINI_CBT_MODEL override first if set.
 * - Uses the last working model first (cached in memory per key).
 * - On Render / external deployments, prioritizes GA public Gemini 2.5 Flash models
 *   for instant 2-4s responses without a 404 probe round-trip.
 * - In AI Studio Build preview, prioritizes gemini-4-hydrogen with instant fallback.
 */
export function getCandidateModels(apiKey: string): string[] {
  const keyHash = crypto.createHash('sha256').update(apiKey).digest('hex').slice(0, 12);
  const envOverride = sanitizeApiKey(process.env.GEMINI_CBT_MODEL);
  const isExternalRender = Boolean(process.env.RENDER || process.env.RENDER_EXTERNAL_URL || process.env.RENDER_SERVICE_ID);

  const defaults = isExternalRender
    ? ['gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-3.1-flash-lite', 'gemini-4-hydrogen']
    : ['gemini-4-hydrogen', 'gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-3.1-flash-lite'];

  const ordered: string[] = [];
  if (envOverride) ordered.push(envOverride);
  if (cachedWorkingModel && cachedWorkingModel.keyHash === keyHash) {
    ordered.push(cachedWorkingModel.model);
  }
  ordered.push(...defaults);

  // Deduplicate while preserving order
  return Array.from(new Set(ordered.filter(Boolean)));
}

function markWorkingModel(apiKey: string, model: string): void {
  const keyHash = crypto.createHash('sha256').update(apiKey).digest('hex').slice(0, 12);
  cachedWorkingModel = { keyHash, model };
}

function buildThinkingConfigForModel(model: string): Record<string, any> | undefined {
  const lower = model.toLowerCase();
  // Gemini 4 series uses ThinkingLevel (never thinkingBudget, never MINIMAL)
  if (lower.startsWith('gemini-4')) {
    return { thinkingLevel: ThinkingLevel.LOW };
  }
  // Gemini 3 series uses ThinkingLevel
  if (lower.startsWith('gemini-3')) {
    return {
      thinkingLevel: lower.includes('flash-lite') ? ThinkingLevel.MINIMAL : ThinkingLevel.LOW,
    };
  }
  // Gemini 2.5 Flash / Flash-Lite: disable thinking budget for fast 2-4s structured JSON CBT generation
  if (lower.startsWith('gemini-2.5')) {
    return { thinkingBudget: 0 };
  }
  return undefined;
}

export interface ParsedGeminiError {
  httpStatus: number;
  apiStatus: string;
  cleanMessage: string;
  isAuthError: boolean;
  isQuotaError: boolean;
  isModelNotFound: boolean;
  isThinkingConfigError: boolean;
  isTimeoutError: boolean;
  isTransientUpstream: boolean;
}

export function extractGeminiErrorDetails(err: any): ParsedGeminiError {
  let httpStatus = Number(err?.status || err?.statusCode || 0);
  let apiStatus = '';
  let rawMessage = String(err?.message || err || 'Unknown Gemini API error');

  // Unwrap JSON error payloads returned by @google/genai (e.g. '{"error":{"code":404,"message":"...","status":"NOT_FOUND"}}')
  const trimmed = rawMessage.trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed = JSON.parse(trimmed);
      const inner = parsed?.error || parsed;
      if (inner?.code && !httpStatus) httpStatus = Number(inner.code) || 0;
      if (inner?.status) apiStatus = String(inner.status);
      if (inner?.message) rawMessage = String(inner.message);
    } catch {
      // keep rawMessage
    }
  }

  const upper = `${apiStatus} ${rawMessage}`.toUpperCase();
  const isTimeoutError =
    err?.name === 'AbortError' ||
    err?.name === 'TimeoutError' ||
    upper.includes('TIMEOUT') ||
    upper.includes('TIMED OUT') ||
    upper.includes('ABORTED');

  const isAuthError =
    httpStatus === 401 ||
    httpStatus === 403 ||
    upper.includes('API_KEY_INVALID') ||
    upper.includes('API KEY NOT VALID') ||
    upper.includes('PERMISSION_DENIED') ||
    upper.includes('UNAUTHENTICATED') ||
    upper.includes('INVALID API KEY');

  const isQuotaError =
    httpStatus === 429 ||
    upper.includes('RESOURCE_EXHAUSTED') ||
    upper.includes('QUOTA') ||
    upper.includes('RATE LIMIT');

  const isModelNotFound =
    httpStatus === 404 ||
    upper.includes('NOT_FOUND') ||
    upper.includes('IS NOT FOUND FOR API VERSION') ||
    upper.includes('NOT SUPPORTED FOR GENERATECONTENT') ||
    upper.includes('MODEL NOT FOUND');

  const isThinkingConfigError =
    httpStatus === 400 &&
    (upper.includes('THINKING') || upper.includes('THINKING_LEVEL') || upper.includes('THINKING_BUDGET'));

  const isTransientUpstream =
    httpStatus === 500 ||
    httpStatus === 502 ||
    httpStatus === 503 ||
    httpStatus === 504 ||
    upper.includes('UNAVAILABLE') ||
    upper.includes('OVERLOADED') ||
    upper.includes('INTERNAL') ||
    upper.includes('FETCH FAILED') ||
    upper.includes('ECONNRESET') ||
    upper.includes('ETIMEDOUT');

  return {
    httpStatus,
    apiStatus,
    cleanMessage: rawMessage.slice(0, 260),
    isAuthError,
    isQuotaError,
    isModelNotFound,
    isThinkingConfigError,
    isTimeoutError,
    isTransientUpstream,
  };
}

function buildPedagogicalSystemInstruction(params: {
  stageLabel: string;
  ageRange: string;
  nationalBenchmark: string;
  internationalBenchmark: string;
  standardLabel: string;
  standardAuthority: string;
  difficulty: DifficultyLevelId;
}): string {
  const difficultyGuide =
    params.difficulty === 'FOUNDATIONAL'
      ? '60% core recall/comprehension, 40% direct application. Warm, crystal-clear wording.'
      : params.difficulty === 'HONORS'
        ? '25% deep understanding, 45% multi-step application, 30% analysis (Distinction WAEC A1 / Cambridge IGCSE Extended).'
        : '30% core conceptual recall, 50% practical application, 20% analytical reasoning.';

  return [
    'You are a Chief Examination Setter & International Curriculum Specialist creating official Computer-Based Test (CBT) MCQs.',
    `Learner Stage: ${params.stageLabel} (${params.ageRange}).`,
    `National Benchmark: ${params.nationalBenchmark}. International Benchmark: ${params.internationalBenchmark}.`,
    `Curriculum Alignment: ${params.standardLabel} (${params.standardAuthority}).`,
    `Rigor: ${difficultyGuide}`,
    'RULES:',
    '1. Strictly age-appropriate vocabulary and academic depth (Lower Primary: short concrete everyday questions; Upper Primary: Common Entrance/Checkpoint; JSS: BECE/Lower Secondary; SSS: WASSCE/NECO/JAMB/IGCSE).',
    '2. Every MCQ must have exactly ONE unambiguously correct answer among A, B, C, D and 3 plausible distractors (no "All of the above", no leading "A." prefixes, no markdown bold).',
    '3. Verify all arithmetic, formulas, grammar, and facts before setting correct_answer; vary answers across A, B, C, D.',
    '4. Give a concise 1-2 sentence educational explanation, a 2-4 word topic_tag, and cognitive_level.',
  ].join('\n');
}

const QUESTION_RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    questions: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          question_text: {
            type: Type.STRING,
            description: 'Clear, complete question prompt without leading numbering.',
          },
          option_a: { type: Type.STRING, description: 'Option A text without leading A.' },
          option_b: { type: Type.STRING, description: 'Option B text without leading B.' },
          option_c: { type: Type.STRING, description: 'Option C text without leading C.' },
          option_d: { type: Type.STRING, description: 'Option D text without leading D.' },
          correct_answer: {
            type: Type.STRING,
            description: 'Single uppercase letter: A, B, C, or D.',
          },
          explanation: {
            type: Type.STRING,
            description: 'Concise 1-2 sentence educational explanation for the student.',
          },
          topic_tag: {
            type: Type.STRING,
            description: 'Short 2-4 word curriculum topic label.',
          },
          cognitive_level: {
            type: Type.STRING,
            description: 'One of RECALL, UNDERSTANDING, APPLICATION, ANALYSIS.',
          },
        },
        required: [
          'question_text',
          'option_a',
          'option_b',
          'option_c',
          'option_d',
          'correct_answer',
          'explanation',
          'topic_tag',
          'cognitive_level',
        ],
      },
    },
  },
  required: ['questions'],
};

function parseAndValidateQuestions(
  rawText: string,
  subjectName: string,
  marksPerQ: number,
  alreadyGeneratedStems: string[],
  batchSize: number
): GeneratedCbtQuestion[] {
  // Strip optional markdown code fences just in case a model wraps JSON
  let cleaned = rawText.trim();
  if (cleaned.startsWith('```')) {
    cleaned = cleaned.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  }

  const parsed = JSON.parse(cleaned) as { questions?: any[] };
  const list = Array.isArray(parsed?.questions) ? parsed.questions : [];
  const seenNormalized = new Set(
    alreadyGeneratedStems.map((s) => s.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 80))
  );

  const cleanOption = (val: unknown) =>
    String(val ?? '')
      .trim()
      .replace(/^[A-Da-d][).:\-]\s+/, '');

  const validated: GeneratedCbtQuestion[] = [];
  for (const item of list) {
    const qText = String(item?.question_text || '')
      .trim()
      .replace(/^(?:Q(?:uestion)?\s*)?\d+[).:\-]\s+/i, '');
    const optA = cleanOption(item?.option_a);
    const optB = cleanOption(item?.option_b);
    const optC = cleanOption(item?.option_c);
    const optD = cleanOption(item?.option_d);
    const rawAns = String(item?.correct_answer || '')
      .trim()
      .toUpperCase()
      .replace(/[^A-D]/g, '')
      .slice(0, 1);

    if (!qText || !optA || !optB || !optC || !optD) continue;
    if (!['A', 'B', 'C', 'D'].includes(rawAns)) continue;

    const normKey = qText.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 80);
    if (seenNormalized.has(normKey)) continue;
    seenNormalized.add(normKey);

    const rawCog = String(item?.cognitive_level || 'APPLICATION').trim().toUpperCase();
    const cognitiveLevel: GeneratedCbtQuestion['cognitive_level'] =
      rawCog === 'RECALL' || rawCog === 'UNDERSTANDING' || rawCog === 'APPLICATION' || rawCog === 'ANALYSIS'
        ? rawCog
        : 'APPLICATION';

    validated.push({
      question_type: 'MCQ',
      question_text: qText,
      option_a: optA,
      option_b: optB,
      option_c: optC,
      option_d: optD,
      correct_answer: rawAns as 'A' | 'B' | 'C' | 'D',
      explanation: String(item?.explanation || '').trim() || `Option ${rawAns} is the correct answer.`,
      topic_tag: String(item?.topic_tag || subjectName).trim().slice(0, 60) || subjectName,
      cognitive_level: cognitiveLevel,
      marks: marksPerQ,
    });
  }

  return validated.slice(0, batchSize);
}

async function callModelOnce(
  ai: GoogleGenAI,
  model: string,
  prompt: string,
  systemInstruction: string,
  timeoutMs: number,
  includeThinkingConfig: boolean
): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  const thinkingConfig = includeThinkingConfig ? buildThinkingConfigForModel(model) : undefined;
  const config: Record<string, any> = {
    systemInstruction,
    responseMimeType: 'application/json',
    responseSchema: QUESTION_RESPONSE_SCHEMA,
    abortSignal: controller.signal,
  };
  if (thinkingConfig) {
    config.thinkingConfig = thinkingConfig;
  }

  try {
    const response = await ai.models.generateContent({
      model,
      contents: prompt,
      config,
    });
    const text = (response.text || '').trim();
    if (!text) {
      throw new Error('AI generator returned an empty response.');
    }
    return text;
  } finally {
    clearTimeout(timer);
  }
}

async function generateQuestionBatch(
  apiKey: string,
  params: GenerateCbtQuestionsParams,
  batchSize: number,
  alreadyGeneratedStems: string[]
): Promise<{ questions: GeneratedCbtQuestion[]; modelUsed: string }> {
  const stageSpec = getEducationStage(params.educationStage);
  const stdSpec = getCurriculumStandard(params.curriculumStandard);
  const effectiveAge = params.ageRange || stageSpec.ageRange;
  const marksPerQ = Math.max(0.5, Number(params.marksPerQuestion || 1) || 1);

  const systemInstruction = buildPedagogicalSystemInstruction({
    stageLabel: stageSpec.label,
    ageRange: effectiveAge,
    nationalBenchmark: stageSpec.nationalBenchmark,
    internationalBenchmark: stageSpec.internationalBenchmark,
    standardLabel: stdSpec.label,
    standardAuthority: stdSpec.authorityLine,
    difficulty: params.difficulty,
  });

  const avoidSnippet =
    alreadyGeneratedStems.length > 0
      ? `\nDo NOT repeat or paraphrase any of these already-used questions:\n${alreadyGeneratedStems
          .slice(-20)
          .map((s, idx) => `${idx + 1}. ${s.slice(0, 100)}`)
          .join('\n')}`
      : '';

  const topicLine = params.topicFocus?.trim()
    ? `Specific Topic Focus: "${params.topicFocus.trim()}". Center most questions on this topic.`
    : `Cover a balanced spread of core syllabus topics for ${params.classLabel} ${params.subjectName}.`;

  const prompt = [
    `Generate exactly ${batchSize} original curriculum-standard MCQ CBT questions.`,
    `Class / Level: ${params.classLabel} (${effectiveAge})`,
    `Subject: ${params.subjectName}`,
    `Curriculum Standard: ${stdSpec.label}`,
    `Difficulty: ${params.difficulty}`,
    topicLine,
    avoidSnippet,
  ].join('\n');

  // Strict per-call timeout so users never wait 1-2 minutes on a stuck call
  const perCallTimeoutMs = batchSize <= 6 ? 18000 : batchSize <= 12 ? 25000 : 35000;
  const ai = getGeminiClient(apiKey, perCallTimeoutMs);
  const candidateModels = getCandidateModels(apiKey);

  let lastParsedError: ParsedGeminiError | null = null;
  let allModelNotFound = true;
  const attemptedModels: string[] = [];

  for (const model of candidateModels) {
    attemptedModels.push(model);
    let includeThinking = true;

    for (let subTry = 0; subTry < 2; subTry++) {
      try {
        const rawText = await callModelOnce(
          ai,
          model,
          prompt,
          systemInstruction,
          perCallTimeoutMs,
          includeThinking
        );
        const validated = parseAndValidateQuestions(
          rawText,
          params.subjectName,
          marksPerQ,
          alreadyGeneratedStems,
          batchSize
        );
        if (validated.length > 0) {
          markWorkingModel(apiKey, model);
          return { questions: validated, modelUsed: model };
        }
        throw new Error('AI generator did not produce valid structured questions.');
      } catch (err: any) {
        const details = extractGeminiErrorDetails(err);
        lastParsedError = details;
        console.warn(
          `[CBT AI Generator] model=${model} status=${details.httpStatus || 'ERR'} apiStatus=${details.apiStatus || '-'} msg=${details.cleanMessage}`
        );

        // Hard auth / invalid API key error: abort immediately (0ms wasted!)
        if (details.isAuthError) {
          allModelNotFound = false;
          const authErr = new Error(
            'Gemini rejected the configured GEMINI_API_KEY (invalid or restricted key). Please verify your key in Google AI Studio and update GEMINI_API_KEY in your Render environment variables.'
          ) as Error & { status?: number; code?: string };
          authErr.status = 502;
          authErr.code = 'GEMINI_AUTH_ERROR';
          throw authErr;
        }

        // If this model rejected thinkingConfig, immediately retry the SAME model without thinkingConfig
        if (details.isThinkingConfigError && includeThinking && subTry === 0) {
          includeThinking = false;
          continue;
        }

        // Model does not exist / unavailable for this API key -> immediately fail over to next candidate model!
        if (details.isModelNotFound) {
          break;
        }

        allModelNotFound = false;

        // Quota/rate-limit or transient overload or timeout on this model -> fail over immediately to next candidate model
        if (details.isQuotaError || details.isTransientUpstream || details.isTimeoutError) {
          break;
        }

        // JSON parse / empty output glitch -> allow 1 quick retry on the same model, then move on
        if (subTry === 0) {
          continue;
        }
        break;
      }
    }
  }

  // All candidate models failed — return a clear, actionable HTTP error immediately
  if (lastParsedError?.isQuotaError) {
    const err = new Error(
      'Gemini API rate limit or free-tier quota reached for this API key. Please wait a minute and retry, or check your quota/billing in Google AI Studio.'
    ) as Error & { status?: number; code?: string };
    err.status = 429;
    err.code = 'GEMINI_QUOTA_EXCEEDED';
    throw err;
  }

  if (lastParsedError?.isTimeoutError) {
    const err = new Error(
      'AI question generation timed out while contacting Gemini. Please tap Launch again.'
    ) as Error & { status?: number; code?: string };
    err.status = 504;
    err.code = 'GEMINI_TIMEOUT';
    throw err;
  }

  if (allModelNotFound && lastParsedError?.isModelNotFound) {
    const err = new Error(
      `No compatible Gemini model was available for this API key (tried: ${attemptedModels.join(', ')}). Check your Google AI Studio API key or set GEMINI_CBT_MODEL=gemini-2.5-flash in Render Environment.`
    ) as Error & { status?: number; code?: string };
    err.status = 502;
    err.code = 'GEMINI_MODEL_UNAVAILABLE';
    throw err;
  }

  const err = new Error(
    `AI Question Generation failed: ${lastParsedError?.cleanMessage || 'Upstream Gemini service temporarily unavailable. Please try again.'}`
  ) as Error & { status?: number; code?: string };
  err.status = lastParsedError?.httpStatus && lastParsedError.httpStatus >= 400 && lastParsedError.httpStatus < 600
    ? lastParsedError.httpStatus
    : 502;
  err.code = 'AI_GENERATION_FAILED';
  throw err;
}

/**
 * Generates high-quality curriculum-standard CBT questions using Gemini on the server.
 * Automatically chunks requests > 15 questions for fast, reliable JSON generation.
 */
export async function generateStandardCbtQuestions(
  params: GenerateCbtQuestionsParams
): Promise<{
  questions: GeneratedCbtQuestion[];
  model: string;
  curriculumStandard: CurriculumStandardId;
  educationStage: EducationStageId;
}> {
  const apiKey = getApiKeyOrThrow();
  const targetCount = Math.max(1, Math.min(50, Math.round(Number(params.questionCount) || 10)));
  const exclude = [...(params.excludeStems || [])];
  const collected: GeneratedCbtQuestion[] = [];
  let modelUsed = 'gemini-2.5-flash';

  const maxChunk = 15;
  while (collected.length < targetCount) {
    const remaining = targetCount - collected.length;
    const chunkSize = Math.min(maxChunk, remaining);
    const batch = await generateQuestionBatch(apiKey, params, chunkSize, [
      ...exclude,
      ...collected.map((q) => q.question_text),
    ]);
    modelUsed = batch.modelUsed;
    if (batch.questions.length === 0) break;
    collected.push(...batch.questions);
    // Avoid extra round-trips if model returned fewer unique items
    if (batch.questions.length < Math.ceil(chunkSize * 0.5) && collected.length >= Math.min(targetCount, 5)) {
      break;
    }
  }

  return {
    questions: collected.slice(0, targetCount),
    model: modelUsed,
    curriculumStandard: params.curriculumStandard,
    educationStage: params.educationStage,
  };
}
