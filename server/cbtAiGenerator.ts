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

const GEMINI_CBT_MODEL = 'gemini-4-hydrogen';

function getGeminiClient(): GoogleGenAI {
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
    const err = new Error(
      'AI Question Generation requires GEMINI_API_KEY to be configured in Settings > Secrets on the server.'
    ) as Error & { status?: number; code?: string };
    err.status = 503;
    err.code = 'GEMINI_API_KEY_MISSING';
    throw err;
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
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
      ? 'Focus 60% on core recall/comprehension and 40% on direct application. Keep wording super clear and confidence-building.'
      : params.difficulty === 'HONORS'
        ? 'Focus 25% on deep understanding, 45% on multi-step application, and 30% on higher-order analysis/problem-solving comparable to Olympiad, Distinction WAEC A1, and Cambridge IGCSE Extended.'
        : 'Use a balanced examination distribution: 30% core conceptual recall/understanding, 50% practical application, and 20% analytical reasoning.';

  return [
    'You are a Chief Examination Setter and International Curriculum Specialist designing official Computer-Based Test (CBT) questions.',
    `Target Learner Stage: ${params.stageLabel} (${params.ageRange}).`,
    `National Benchmark: ${params.nationalBenchmark}.`,
    `International Benchmark: ${params.internationalBenchmark}.`,
    `Selected Curriculum Alignment: ${params.standardLabel} (${params.standardAuthority}).`,
    `Cognitive Rigor Directive: ${difficultyGuide}`,
    'STRICT QUALITY & FAIRNESS RULES:',
    '1. Every question MUST be strictly age-appropriate in vocabulary, sentence length, and mathematical/scientific depth for the exact class and age range.',
    '2. For Lower Primary (Ages 5-8): use short, clear, warm sentences, concrete everyday examples (fruits, classroom objects, family, animals, simple sums), zero complex jargon.',
    '3. For Upper Primary (Ages 9-11): match Common Entrance / Cambridge Primary Checkpoint clarity with real-world word problems and foundational science/grammar.',
    '4. For Junior Secondary (Ages 11-14): match BECE / Cambridge Lower Secondary rigor.',
    '5. For Senior Secondary (Ages 14-18): match WASSCE / NECO / JAMB UTME / Cambridge IGCSE exam rigor with precise academic terminology and worked-out numerical verification.',
    '6. Every single MCQ MUST have exactly ONE unambiguously correct answer among options A, B, C, and D, and 3 plausible distractors (never "All of the above" or obvious joke options).',
    '7. Double-check all arithmetic, algebra, formulas, grammar rules, dates, and scientific facts before choosing correct_answer.',
    '8. Vary the distribution of correct_answer evenly across A, B, C, and D.',
    '9. Provide a crisp, encouraging 1-2 sentence educational explanation for why the correct answer is right so students learn during review.',
    '10. Tag each question with a concise 2-4 word curriculum topic_tag (e.g., "Fractions & Decimals", "Cell Biology", "Parts of Speech") and cognitive_level.',
  ].join('\n');
}

async function generateQuestionBatch(
  ai: GoogleGenAI,
  params: GenerateCbtQuestionsParams,
  batchSize: number,
  alreadyGeneratedStems: string[]
): Promise<GeneratedCbtQuestion[]> {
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
          .slice(-25)
          .map((s, idx) => `${idx + 1}. ${s.slice(0, 110)}`)
          .join('\n')}`
      : '';

  const topicLine = params.topicFocus?.trim()
    ? `Specific Topic Focus requested: "${params.topicFocus.trim()}". Center the majority of questions around this topic while keeping full curriculum authenticity.`
    : `Cover a well-rounded spread of core syllabus topics for ${params.classLabel} ${params.subjectName}.`;

  const prompt = [
    `Generate exactly ${batchSize} original, high-quality, curriculum-standard multiple-choice CBT questions.`,
    `Class / Grade Level: ${params.classLabel} (${effectiveAge})`,
    `Subject: ${params.subjectName}`,
    `Curriculum Standard: ${stdSpec.label}`,
    `Difficulty Tier: ${params.difficulty}`,
    topicLine,
    'Ensure zero formatting markdown like **bold** inside options, no leading "A." prefixes inside option_a..option_d strings, and exact mathematical/factual accuracy.',
    avoidSnippet,
  ].join('\n');

  let lastError: any = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const response = await ai.models.generateContent({
        model: GEMINI_CBT_MODEL,
        contents: prompt,
        config: {
          systemInstruction,
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
          responseMimeType: 'application/json',
          responseSchema: {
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
          },
        },
      });

      const rawText = (response.text || '').trim();
      if (!rawText) {
        throw new Error('AI generator returned an empty response.');
      }

      const parsed = JSON.parse(rawText) as { questions?: any[] };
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
          topic_tag: String(item?.topic_tag || params.subjectName).trim().slice(0, 60) || params.subjectName,
          cognitive_level: cognitiveLevel,
          marks: marksPerQ,
        });
      }

      if (validated.length > 0) {
        return validated.slice(0, batchSize);
      }
      throw new Error('AI generator did not produce valid structured questions.');
    } catch (err: any) {
      lastError = err;
      const status = Number(err?.status || err?.code || 0);
      const msg = String(err?.message || '');
      // Do not retry hard auth/permission/invalid-key errors
      if (
        status === 400 ||
        status === 401 ||
        status === 403 ||
        msg.includes('API_KEY_INVALID') ||
        msg.includes('PERMISSION_DENIED')
      ) {
        break;
      }
      if (attempt < 2) {
        await new Promise((r) => setTimeout(r, 900 * attempt));
      }
    }
  }

  const rawMsg = String(lastError?.message || 'Unable to generate AI CBT questions at this time.');
  if (rawMsg.includes('API_KEY_INVALID') || rawMsg.includes('PERMISSION_DENIED') || lastError?.status === 403) {
    const err = new Error(
      'AI Question Generation could not authenticate with Gemini. Please check your GEMINI_API_KEY in Settings > Secrets.'
    ) as Error & { status?: number; code?: string };
    err.status = 502;
    err.code = 'GEMINI_AUTH_ERROR';
    throw err;
  }
  if (rawMsg.includes('RESOURCE_EXHAUSTED') || lastError?.status === 429) {
    const err = new Error(
      'AI Question Generation rate limit reached. Please retry in a few moments or check your quota in Settings > Secrets.'
    ) as Error & { status?: number; code?: string };
    err.status = 429;
    err.code = 'GEMINI_QUOTA_EXCEEDED';
    throw err;
  }

  const err = new Error(`AI Question Generation failed: ${rawMsg}`) as Error & { status?: number; code?: string };
  err.status = lastError?.status || 502;
  err.code = lastError?.code || 'AI_GENERATION_FAILED';
  throw err;
}

/**
 * Generates high-quality curriculum-standard CBT questions using Gemini on the server.
 * Automatically chunks requests > 18 questions for fast, reliable JSON generation.
 */
export async function generateStandardCbtQuestions(
  params: GenerateCbtQuestionsParams
): Promise<{
  questions: GeneratedCbtQuestion[];
  model: string;
  curriculumStandard: CurriculumStandardId;
  educationStage: EducationStageId;
}> {
  const ai = getGeminiClient();
  const targetCount = Math.max(1, Math.min(50, Math.round(Number(params.questionCount) || 10)));
  const exclude = [...(params.excludeStems || [])];
  const collected: GeneratedCbtQuestion[] = [];

  const maxChunk = 18;
  while (collected.length < targetCount) {
    const remaining = targetCount - collected.length;
    const chunkSize = Math.min(maxChunk, remaining);
    const batch = await generateQuestionBatch(ai, params, chunkSize, [
      ...exclude,
      ...collected.map((q) => q.question_text),
    ]);
    if (batch.length === 0) break;
    collected.push(...batch);
    // Avoid infinite loops if model returns slightly fewer items
    if (batch.length < Math.ceil(chunkSize * 0.5) && collected.length >= Math.min(targetCount, 5)) {
      break;
    }
  }

  return {
    questions: collected.slice(0, targetCount),
    model: GEMINI_CBT_MODEL,
    curriculumStandard: params.curriculumStandard,
    educationStage: params.educationStage,
  };
}
