import crypto from 'node:crypto';

export type EducationStageId =
  | 'LOWER_PRIMARY'
  | 'UPPER_PRIMARY'
  | 'JUNIOR_SECONDARY'
  | 'SENIOR_SECONDARY';

export type CurriculumStandardId =
  | 'NERDC_NATIONAL'
  | 'CAMBRIDGE_INTERNATIONAL'
  | 'COMMON_CORE_US'
  | 'BLENDED_GLOBAL';

export type DifficultyLevelId = 'FOUNDATIONAL' | 'STANDARD' | 'HONORS';

export interface EducationStageSpec {
  id: EducationStageId;
  label: string;
  shortLabel: string;
  ageRange: string;
  description: string;
  nationalBenchmark: string;
  internationalBenchmark: string;
  classLevels: Array<{ id: string; label: string; ageBand: string; internationalEquivalent: string }>;
  subjects: string[];
  recommendedQuestions: number;
  recommendedDurationMinutes: number;
}

export interface CurriculumStandardSpec {
  id: CurriculumStandardId;
  label: string;
  shortLabel: string;
  description: string;
  authorityLine: string;
}

export interface PublicCbtPackageSpec {
  code: 'SINGLE_EXAM' | 'SCHOLAR_5_PACK' | 'CHAMPION_MONTHLY';
  name: string;
  audience: string;
  priceNaira: number;
  priceKobo: number;
  credits: number;
  questionsPerExam: number;
  validityDays: number;
  certificateIncluded: boolean;
  highlights: string[];
  popular?: boolean;
}

export const CURRICULUM_STANDARDS: CurriculumStandardSpec[] = [
  {
    id: 'BLENDED_GLOBAL',
    label: 'National + International Excellence (Recommended)',
    shortLabel: 'Blended Global',
    description: 'Aligns Nigerian NERDC/WAEC/BECE competencies with Cambridge International & STEM critical thinking.',
    authorityLine: 'NERDC · WAEC / BECE / NCEE · Cambridge International',
  },
  {
    id: 'NERDC_NATIONAL',
    label: 'Nigerian National Curriculum (NERDC / WAEC / NECO / JAMB)',
    shortLabel: 'Nigerian National',
    description: 'Strictly aligned to UBEC/NERDC syllabuses, NCEE Common Entrance, BECE, WASSCE, NECO & JAMB UTME.',
    authorityLine: 'NERDC · UBEC · WAEC · NECO · JAMB',
  },
  {
    id: 'CAMBRIDGE_INTERNATIONAL',
    label: 'Cambridge International (Primary / Checkpoint / IGCSE)',
    shortLabel: 'Cambridge Intl',
    description: 'Modeled on Cambridge Assessment International Education stages, inquiry science, and IGCSE problem solving.',
    authorityLine: 'Cambridge Primary · Lower Secondary · IGCSE',
  },
  {
    id: 'COMMON_CORE_US',
    label: 'US Common Core & NGSS / SAT Readiness',
    shortLabel: 'Common Core & SAT',
    description: 'Aligned to Common Core State Standards (CCSS), Next Generation Science Standards, and SAT reasoning.',
    authorityLine: 'CCSS · NGSS · College Board SAT',
  },
];

export const EDUCATION_STAGES: EducationStageSpec[] = [
  {
    id: 'LOWER_PRIMARY',
    label: 'Lower Primary School',
    shortLabel: 'Lower Primary',
    ageRange: 'Ages 5–8',
    description: 'Foundational literacy, phonics, early numeracy, basic science observation, and everyday citizenship.',
    nationalBenchmark: 'NERDC Lower Basic (Primary 1–3)',
    internationalBenchmark: 'Cambridge Primary Stages 1–3 · Grade 1–3',
    classLevels: [
      { id: 'PRIMARY_1', label: 'Primary 1 (Grade 1)', ageBand: 'Ages 5–6', internationalEquivalent: 'Year 1 / Grade 1' },
      { id: 'PRIMARY_2', label: 'Primary 2 (Grade 2)', ageBand: 'Ages 6–7', internationalEquivalent: 'Year 2 / Grade 2' },
      { id: 'PRIMARY_3', label: 'Primary 3 (Grade 3)', ageBand: 'Ages 7–8', internationalEquivalent: 'Year 3 / Grade 3' },
    ],
    subjects: [
      'Mathematics',
      'English Studies',
      'Basic Science & Technology',
      'Quantitative Reasoning',
      'Verbal Reasoning',
      'Civic Education',
      'Social Studies',
      'Computer Studies (ICT)',
      'Health Habits & General Knowledge',
    ],
    recommendedQuestions: 15,
    recommendedDurationMinutes: 20,
  },
  {
    id: 'UPPER_PRIMARY',
    label: 'Upper Primary School',
    shortLabel: 'Upper Primary',
    ageRange: 'Ages 9–11',
    description: 'Core numeracy, fractions & geometry, reading comprehension, experimental science, and Common Entrance mastery.',
    nationalBenchmark: 'NERDC Middle Basic (Primary 4–6 · NCEE)',
    internationalBenchmark: 'Cambridge Primary Stages 4–6 · Grade 4–6',
    classLevels: [
      { id: 'PRIMARY_4', label: 'Primary 4 (Grade 4)', ageBand: 'Ages 8–9', internationalEquivalent: 'Year 4 / Grade 4' },
      { id: 'PRIMARY_5', label: 'Primary 5 (Grade 5)', ageBand: 'Ages 9–10', internationalEquivalent: 'Year 5 / Grade 5' },
      { id: 'PRIMARY_6', label: 'Primary 6 (Common Entrance / Grade 6)', ageBand: 'Ages 10–11', internationalEquivalent: 'Year 6 / Grade 6' },
    ],
    subjects: [
      'Mathematics',
      'English Language',
      'Basic Science',
      'Basic Technology',
      'Quantitative Reasoning',
      'Verbal Reasoning',
      'Social Studies',
      'Civic Education',
      'Computer Studies (ICT)',
      'Agricultural Science',
      'Home Economics',
      'Common Entrance General Paper',
    ],
    recommendedQuestions: 20,
    recommendedDurationMinutes: 25,
  },
  {
    id: 'JUNIOR_SECONDARY',
    label: 'Junior Secondary School',
    shortLabel: 'Junior Secondary',
    ageRange: 'Ages 11–14',
    description: 'Algebra, geometry, integrated sciences, business literacy, digital skills, and BECE / Checkpoint readiness.',
    nationalBenchmark: 'NERDC Upper Basic (JSS 1–3 · BECE / JSCE)',
    internationalBenchmark: 'Cambridge Lower Secondary · UK KS3 · Grade 7–9',
    classLevels: [
      { id: 'JSS_1', label: 'JSS 1 (Year 7 / Grade 7)', ageBand: 'Ages 11–12', internationalEquivalent: 'Year 7 / Grade 7' },
      { id: 'JSS_2', label: 'JSS 2 (Year 8 / Grade 8)', ageBand: 'Ages 12–13', internationalEquivalent: 'Year 8 / Grade 8' },
      { id: 'JSS_3', label: 'JSS 3 (BECE / Year 9 / Grade 9)', ageBand: 'Ages 13–14', internationalEquivalent: 'Year 9 / Grade 9' },
    ],
    subjects: [
      'Mathematics',
      'English Language',
      'Basic Science',
      'Basic Technology',
      'Business Studies',
      'Civic Education',
      'Social Studies',
      'Computer Studies & Digital Literacy',
      'Agricultural Science',
      'Home Economics',
      'Physical & Health Education',
      'Cultural & Creative Arts',
    ],
    recommendedQuestions: 25,
    recommendedDurationMinutes: 30,
  },
  {
    id: 'SENIOR_SECONDARY',
    label: 'Senior Secondary School',
    shortLabel: 'Senior Secondary',
    ageRange: 'Ages 14–18',
    description: 'Exam-grade mastery for WASSCE, NECO SSCE, JAMB UTME, Cambridge IGCSE, and university entrance readiness.',
    nationalBenchmark: 'NERDC Senior Secondary (SSS 1–3 · WAEC / NECO / JAMB)',
    internationalBenchmark: 'Cambridge IGCSE · O-Level · Grade 10–12 / SAT',
    classLevels: [
      { id: 'SSS_1', label: 'SSS 1 (Year 10 / Grade 10)', ageBand: 'Ages 14–15', internationalEquivalent: 'Year 10 / Grade 10' },
      { id: 'SSS_2', label: 'SSS 2 (Year 11 / Grade 11)', ageBand: 'Ages 15–16', internationalEquivalent: 'Year 11 / Grade 11' },
      { id: 'SSS_3', label: 'SSS 3 (WAEC / JAMB / IGCSE / Grade 12)', ageBand: 'Ages 16–18', internationalEquivalent: 'Year 12 / Grade 12' },
    ],
    subjects: [
      'Mathematics',
      'Further Mathematics',
      'English Language',
      'Physics',
      'Chemistry',
      'Biology',
      'Economics',
      'Government',
      'Literature-in-English',
      'Financial Accounting',
      'Commerce',
      'Geography',
      'Civic Education',
      'Computer Science / Data Processing',
      'Agricultural Science',
      'JAMB UTME General Mock',
    ],
    recommendedQuestions: 30,
    recommendedDurationMinutes: 40,
  },
];

export const PUBLIC_CBT_PACKAGES: PublicCbtPackageSpec[] = [
  {
    code: 'SINGLE_EXAM',
    name: 'Single Standard CBT Pass',
    audience: 'For trying a full timed exam on one subject',
    priceNaira: 500,
    priceKobo: 50_000,
    credits: 1,
    questionsPerExam: 20,
    validityDays: 30,
    certificateIncluded: true,
    highlights: [
      '1 full AI-generated standard CBT exam (20 questions)',
      'Any class from Primary 1 to SSS 3 (National or Intl)',
      'Instant WAEC + International grading & full explanations',
      'Verifiable digital Certificate of Achievement & Merit Badge',
    ],
  },
  {
    code: 'SCHOLAR_5_PACK',
    name: 'Scholar 5-Exam Pack',
    audience: 'For learners preparing across multiple subjects',
    priceNaira: 2000,
    priceKobo: 200_000,
    credits: 5,
    questionsPerExam: 25,
    validityDays: 90,
    certificateIncluded: true,
    popular: true,
    highlights: [
      '5 full AI-generated standard exams (25 questions each)',
      'Reusable Pass Code valid for 90 days across any class/subject',
      'Topic-by-topic mastery analytics & study recommendations',
      'Verifiable Certificate & Merit Award for every exam completed',
    ],
  },
  {
    code: 'CHAMPION_MONTHLY',
    name: 'Champion 30-Day Exam Pass',
    audience: 'For intensive WAEC, JAMB, BECE, NCEE & IGCSE prep',
    priceNaira: 5000,
    priceKobo: 500_000,
    credits: 30,
    questionsPerExam: 30,
    validityDays: 30,
    certificateIncluded: true,
    highlights: [
      'Up to 30 full standard exams (30 questions each) in 30 days',
      'Switch freely across Lower Primary, Upper Primary, JSS & SSS',
      'Supports NERDC, WAEC/JAMB, Cambridge IGCSE & Common Core',
      'Full answer review, Merit XP history & verifiable certificates',
    ],
  },
];

export function getPublicCbtPackage(code: string): PublicCbtPackageSpec | null {
  const upper = String(code || '').trim().toUpperCase();
  return PUBLIC_CBT_PACKAGES.find((p) => p.code === upper) || null;
}

export function getEducationStage(stageId?: string | null): EducationStageSpec {
  const upper = String(stageId || '').trim().toUpperCase();
  return EDUCATION_STAGES.find((s) => s.id === upper) || EDUCATION_STAGES[2]; // Default JSS
}

export function getCurriculumStandard(standardId?: string | null): CurriculumStandardSpec {
  const upper = String(standardId || '').trim().toUpperCase();
  return CURRICULUM_STANDARDS.find((c) => c.id === upper) || CURRICULUM_STANDARDS[0];
}

/**
 * Infers the appropriate Education Stage and Target Age Range from any school class name
 * (e.g. "Primary 2", "Basic 5", "Grade 3", "JSS 1", "Year 8", "SSS 3", "SS2", "Nursery 2").
 */
export function inferEducationStageFromClassName(className?: string | null): {
  stage: EducationStageId;
  ageRange: string;
  classLabel: string;
} {
  const raw = String(className || '').trim();
  const norm = raw.toLowerCase();

  if (/(nursery|kg|kindergarten|reception|pry\s*[1-3]|primary\s*[1-3]|basic\s*[1-3]|grade\s*[1-3]|year\s*[1-3]\b)/i.test(norm)) {
    return { stage: 'LOWER_PRIMARY', ageRange: 'Ages 5–8', classLabel: raw || 'Primary 2 (Grade 2)' };
  }
  if (/(pry\s*[4-6]|primary\s*[4-6]|basic\s*[4-6]|grade\s*[4-6]|year\s*[4-6]\b|common\s*entrance|ncee)/i.test(norm)) {
    return { stage: 'UPPER_PRIMARY', ageRange: 'Ages 9–11', classLabel: raw || 'Primary 5 (Grade 5)' };
  }
  if (/(jss|js\s*[1-3]|junior|basic\s*[7-9]|grade\s*[7-9]|year\s*[7-9]\b|bece|jsce)/i.test(norm)) {
    return { stage: 'JUNIOR_SECONDARY', ageRange: 'Ages 11–14', classLabel: raw || 'JSS 2 (Year 8)' };
  }
  if (/(sss|ss\s*[1-3]|senior|grade\s*1[0-2]|year\s*1[0-2]|waec|neco|jamb|igcse|utme|sat)/i.test(norm)) {
    return { stage: 'SENIOR_SECONDARY', ageRange: 'Ages 14–18', classLabel: raw || 'SSS 2 (Year 11)' };
  }
  if (/primary|basic/i.test(norm)) {
    return { stage: 'UPPER_PRIMARY', ageRange: 'Ages 9–11', classLabel: raw || 'Primary 5' };
  }
  return { stage: 'JUNIOR_SECONDARY', ageRange: 'Ages 11–14', classLabel: raw || 'JSS 2 (Year 8)' };
}

export function computeInternationalBand(percentage: number): string {
  const p = Number(percentage || 0);
  if (p >= 90) return 'A* (Distinction)';
  if (p >= 80) return 'A (Excellent)';
  if (p >= 70) return 'B (Very Good)';
  if (p >= 60) return 'C (Credit)';
  if (p >= 50) return 'D (Pass)';
  if (p >= 40) return 'E (Developing)';
  return 'U (Needs Support)';
}

export interface ComputedCbtReward {
  rewardTier: 'PLATINUM_SCHOLAR' | 'GOLD_HONOR' | 'SILVER_MERIT' | 'BRONZE_PASS' | 'RISING_CHALLENGER';
  badgeLabel: string;
  xpEarned: number;
  stars: number;
  encouragement: string;
}

export function computeCbtReward(params: {
  percentage: number;
  passed: boolean;
  totalQuestions: number;
  unansweredCount: number;
  passMarkPercent?: number;
}): ComputedCbtReward {
  const pct = Math.max(0, Math.min(100, Number(params.percentage || 0)));
  const completionBonus = params.unansweredCount === 0 && params.totalQuestions >= 5 ? 15 : 0;
  const perfectBonus = pct >= 100 ? 35 : 0;

  if (pct >= 90) {
    return {
      rewardTier: 'PLATINUM_SCHOLAR',
      badgeLabel: 'Platinum Distinction Scholar',
      xpEarned: 150 + completionBonus + perfectBonus,
      stars: 5,
      encouragement: 'Outstanding mastery across national and international standards!',
    };
  }
  if (pct >= 80) {
    return {
      rewardTier: 'GOLD_HONOR',
      badgeLabel: 'Gold Honor Roll Achiever',
      xpEarned: 120 + completionBonus,
      stars: 4,
      encouragement: 'Excellent analytical accuracy and command of this subject.',
    };
  }
  if (pct >= 70) {
    return {
      rewardTier: 'SILVER_MERIT',
      badgeLabel: 'Silver Merit Medalist',
      xpEarned: 90 + completionBonus,
      stars: 3,
      encouragement: 'Strong performance with solid curriculum mastery.',
    };
  }
  if (params.passed || pct >= Number(params.passMarkPercent ?? 50)) {
    return {
      rewardTier: 'BRONZE_PASS',
      badgeLabel: 'Bronze Standard Achiever',
      xpEarned: 60 + completionBonus,
      stars: 2,
      encouragement: 'Well done! Review missed explanations to climb to Silver & Gold.',
    };
  }
  return {
    rewardTier: 'RISING_CHALLENGER',
    badgeLabel: 'Rising Scholar Challenger',
    xpEarned: 25 + Math.min(10, completionBonus),
    stars: 1,
    encouragement: 'Great effort completing the test! Focus on the highlighted topics below and try again.',
  };
}

export interface TopicMasteryEntry {
  topic: string;
  total: number;
  correct: number;
  accuracyPercent: number;
  masteryLevel: 'MASTERED' | 'DEVELOPING' | 'NEEDS_FOCUS';
}

export function computeTopicBreakdown(
  reviewItems: Array<{ topic_tag?: string | null; is_correct: boolean }>
): TopicMasteryEntry[] {
  const map = new Map<string, { total: number; correct: number }>();
  for (const item of reviewItems) {
    const topic = String(item.topic_tag || 'Core Curriculum').trim() || 'Core Curriculum';
    const cur = map.get(topic) || { total: 0, correct: 0 };
    cur.total += 1;
    if (item.is_correct) cur.correct += 1;
    map.set(topic, cur);
  }

  return Array.from(map.entries())
    .map(([topic, stats]) => {
      const accuracyPercent = stats.total > 0 ? Math.round((stats.correct / stats.total) * 100) : 0;
      const masteryLevel: TopicMasteryEntry['masteryLevel'] =
        accuracyPercent >= 75 ? 'MASTERED' : accuracyPercent >= 50 ? 'DEVELOPING' : 'NEEDS_FOCUS';
      return {
        topic,
        total: stats.total,
        correct: stats.correct,
        accuracyPercent,
        masteryLevel,
      };
    })
    .sort((a, b) => b.accuracyPercent - a.accuracyPercent);
}

export function generateCertificateCode(prefix: 'SCH' | 'OPEN'): string {
  const year = new Date().getFullYear();
  const rand = crypto.randomBytes(4).toString('hex').toUpperCase();
  return `CERT-BIQ-${prefix}-${year}-${rand}`;
}

export function generatePublicPassCode(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(6);
  let suffix = '';
  for (let i = 0; i < 6; i++) {
    suffix += alphabet[bytes[i] % alphabet.length];
  }
  return `BIQ-CBT-${suffix}`;
}
