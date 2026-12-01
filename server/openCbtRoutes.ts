import crypto from 'node:crypto';
import { Router, type Request } from 'express';
import { cacheDb, getPgPool, queryPg } from './db.ts';
import { dbAll, dbGet, newId } from './accessControl.ts';
import { wrapRouterAsync } from './securityUtils.ts';
import { paymentService } from './paymentService.ts';
import {
  CURRICULUM_STANDARDS,
  EDUCATION_STAGES,
  PUBLIC_CBT_PACKAGES,
  computeCbtReward,
  computeInternationalBand,
  computeTopicBreakdown,
  generateCertificateCode,
  generatePublicPassCode,
  getCurriculumStandard,
  getEducationStage,
  getPublicCbtPackage,
  type CurriculumStandardId,
  type DifficultyLevelId,
  type EducationStageId,
} from './cbtCurriculumEngine.ts';
import { generateStandardCbtQuestions, isGeminiCbtConfigured } from './cbtAiGenerator.ts';

export const openCbtRouter = wrapRouterAsync(Router());

async function execWrite(pgSql: string, sqliteSql: string, pgParams: any[], sqliteParams?: any[]) {
  const pool = getPgPool();
  if (pool) {
    await queryPg(pgSql, pgParams);
  }
  try {
    cacheDb.prepare(sqliteSql).run(...(sqliteParams ?? pgParams));
  } catch (err: any) {
    console.warn('[Open CBT SQLite Sync Notice]', err?.message);
  }
}

function getClientIp(req: Request): string {
  const fwd = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return fwd || req.ip || '127.0.0.1';
}

function getAppOrigin(req: Request): string {
  if (process.env.APP_URL && /^https?:\/\//i.test(process.env.APP_URL)) {
    return process.env.APP_URL.replace(/\/+$/, '');
  }
  const proto = String(req.headers['x-forwarded-proto'] || req.protocol || 'http').split(',')[0].trim();
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || 'localhost:3000').split(',')[0].trim();
  return `${proto}://${host}`;
}

function computeWaecGrade(percentage: number): string {
  const p = Number(percentage || 0);
  if (p >= 75) return 'A1';
  if (p >= 70) return 'B2';
  if (p >= 65) return 'B3';
  if (p >= 60) return 'C4';
  if (p >= 55) return 'C5';
  if (p >= 50) return 'C6';
  if (p >= 45) return 'D7';
  if (p >= 40) return 'E8';
  return 'F9';
}

function safeParseJson<T>(raw: unknown, fallback: T): T {
  if (!raw) return fallback;
  if (typeof raw === 'object') return raw as T;
  try {
    return JSON.parse(String(raw)) as T;
  } catch {
    return fallback;
  }
}

function sanitizePublicQuestion(q: any) {
  return {
    id: q.id,
    question_order: Number(q.question_order || 1),
    question_type: q.question_type || 'MCQ',
    question_text: q.question_text,
    option_a: q.option_a || null,
    option_b: q.option_b || null,
    option_c: q.option_c || null,
    option_d: q.option_d || null,
    topic_tag: q.topic_tag || null,
    cognitive_level: q.cognitive_level || 'APPLICATION',
    marks: Number(q.marks || 1),
  };
}

interface StoredAnswerEntry {
  selected?: string;
  flagged?: boolean;
  updated_at?: string;
}

async function finalizePublicExam(
  exam: any,
  answersMap: Record<string, StoredAnswerEntry>,
  status: 'SUBMITTED' | 'AUTO_SUBMITTED'
) {
  const questions = await dbAll(
    `SELECT * FROM public_cbt_questions WHERE public_exam_id = $1 ORDER BY question_order ASC`,
    `SELECT * FROM public_cbt_questions WHERE public_exam_id = ? ORDER BY question_order ASC`,
    [exam.id]
  );

  let answeredCount = 0;
  let correctCount = 0;
  let wrongCount = 0;
  let unansweredCount = 0;
  let scoreObtained = 0;
  let maxScore = 0;
  const reviewItems: any[] = [];

  for (const q of questions) {
    const marks = Number(q.marks || 1);
    maxScore += marks;
    const entry = answersMap[q.id];
    const selected = entry?.selected ? String(entry.selected).trim().toUpperCase() : '';
    const correct = String(q.correct_answer || '').trim().toUpperCase();
    const isAnswered = selected.length > 0;
    const isCorrect = isAnswered && selected === correct;

    if (!isAnswered) {
      unansweredCount++;
    } else {
      answeredCount++;
      if (isCorrect) {
        correctCount++;
        scoreObtained += marks;
      } else {
        wrongCount++;
      }
    }

    reviewItems.push({
      question_id: q.id,
      question_order: Number(q.question_order || 1),
      question_type: q.question_type || 'MCQ',
      question_text: q.question_text,
      option_a: q.option_a || null,
      option_b: q.option_b || null,
      option_c: q.option_c || null,
      option_d: q.option_d || null,
      selected_answer: selected || null,
      correct_answer: correct,
      explanation: q.explanation || null,
      topic_tag: q.topic_tag || exam.subject_name,
      cognitive_level: q.cognitive_level || 'APPLICATION',
      marks,
      earned_marks: isCorrect ? marks : 0,
      is_correct: isCorrect,
      flagged: Boolean(entry?.flagged),
    });
  }

  scoreObtained = Math.round(scoreObtained * 100) / 100;
  maxScore = Math.round(maxScore * 100) / 100;
  const percentage = maxScore > 0 ? Math.round((scoreObtained / maxScore) * 10000) / 100 : 0;
  const grade = computeWaecGrade(percentage);
  const internationalBand = computeInternationalBand(percentage);
  const passMark = Number(exam.pass_mark_percent ?? 50);
  const passed = percentage >= passMark ? 1 : 0;
  const reward = computeCbtReward({
    percentage,
    passed: passed === 1,
    totalQuestions: questions.length,
    unansweredCount,
    passMarkPercent: passMark,
  });
  const topicBreakdown = computeTopicBreakdown(reviewItems);
  const certCode = exam.certificate_code || (Number(exam.is_free_sample) === 0 ? generateCertificateCode('OPEN') : null);

  const startedMs = exam.started_at ? new Date(exam.started_at).getTime() : Date.now();
  const maxDurSec = Number(exam.duration_minutes || 20) * 60;
  const elapsedSec = Math.max(1, Math.min(maxDurSec, Math.floor((Date.now() - startedMs) / 1000)));
  const submittedAt = new Date().toISOString();

  await execWrite(
    `UPDATE public_cbt_exams
     SET status = $1, submitted_at = $2, time_spent_seconds = $3, answers_json = $4,
         total_questions = $5, answered_count = $6, correct_count = $7, wrong_count = $8,
         unanswered_count = $9, score_obtained = $10, max_score = $11, percentage = $12,
         grade = $13, international_band = $14, passed = $15, xp_earned = $16,
         reward_tier = $17, reward_badge_label = $18, reward_stars = $19,
         certificate_code = $20, topic_breakdown_json = $21, updated_at = CURRENT_TIMESTAMP
     WHERE id = $22`,
    `UPDATE public_cbt_exams
     SET status = ?, submitted_at = ?, time_spent_seconds = ?, answers_json = ?,
         total_questions = ?, answered_count = ?, correct_count = ?, wrong_count = ?,
         unanswered_count = ?, score_obtained = ?, max_score = ?, percentage = ?,
         grade = ?, international_band = ?, passed = ?, xp_earned = ?,
         reward_tier = ?, reward_badge_label = ?, reward_stars = ?,
         certificate_code = ?, topic_breakdown_json = ?, updated_at = CURRENT_TIMESTAMP
     WHERE id = ?`,
    [
      status,
      submittedAt,
      elapsedSec,
      JSON.stringify(answersMap),
      questions.length,
      answeredCount,
      correctCount,
      wrongCount,
      unansweredCount,
      scoreObtained,
      maxScore,
      percentage,
      grade,
      internationalBand,
      passed,
      reward.xpEarned,
      reward.rewardTier,
      reward.badgeLabel,
      reward.stars,
      certCode,
      JSON.stringify(topicBreakdown),
      exam.id,
    ]
  );

  const updated = await dbGet(
    `SELECT * FROM public_cbt_exams WHERE id = $1`,
    `SELECT * FROM public_cbt_exams WHERE id = ?`,
    [exam.id]
  );

  return { updated, reviewItems, reward, topicBreakdown };
}

// ==============================================================================
// 1. PUBLIC CATALOG (ZERO LOGIN REQUIRED)
// ==============================================================================

openCbtRouter.get('/catalog', async (_req, res) => {
  const bachsConfigured = Boolean(process.env.BACHS_API_KEY || process.env.BACHS_SECRET_KEY);
  const allowSandbox = process.env.NODE_ENV !== 'production' || process.env.ALLOW_SANDBOX_PAYMENTS === 'true';

  const statsRow = await dbGet(
    `SELECT COUNT(*) as total_exams,
            COUNT(CASE WHEN status IN ('SUBMITTED', 'AUTO_SUBMITTED') THEN 1 END) as completed_exams
     FROM public_cbt_exams`,
    `SELECT COUNT(*) as total_exams,
            COUNT(CASE WHEN status IN ('SUBMITTED', 'AUTO_SUBMITTED') THEN 1 END) as completed_exams
     FROM public_cbt_exams`,
    []
  );

  return res.json({
    success: true,
    stages: EDUCATION_STAGES,
    standards: CURRICULUM_STANDARDS,
    packages: PUBLIC_CBT_PACKAGES,
    free_sample: {
      enabled: true,
      questions: 5,
      duration_minutes: 8,
      description: 'Try a quick 5-question AI-generated diagnostic sample at zero cost before purchasing a Full Standard Pass.',
    },
    payment: {
      provider: 'BACHS',
      provider_label: 'Bachs.io',
      live_configured: bachsConfigured,
      sandbox_available: !bachsConfigured && allowSandbox,
      currency: 'NGN',
    },
    ai_configured: isGeminiCbtConfigured(),
    stats: {
      total_exams: Number(statsRow?.total_exams || 0),
      completed_exams: Number(statsRow?.completed_exams || 0),
    },
  });
});

// ==============================================================================
// 2. BACHS.IO MONETIZED CHECKOUT & PASS CODE ACTIVATION
// ==============================================================================

openCbtRouter.post('/checkout/initialize', async (req, res) => {
  const b = req.body || {};
  const packageCode = String(b.package_code || '').trim().toUpperCase();
  const candidateName = String(b.candidate_name || '').trim().slice(0, 120);
  const candidateEmail = String(b.candidate_email || '').trim().toLowerCase().slice(0, 160);
  const candidatePhone = String(b.candidate_phone || '').trim().slice(0, 32) || null;

  const pkg = getPublicCbtPackage(packageCode);
  if (!pkg) {
    return res.status(400).json({ error: 'INVALID_PACKAGE', message: 'Select a valid Open CBT exam pass package.' });
  }
  if (!candidateName || candidateName.length < 2) {
    return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Please enter the candidate full name.' });
  }
  if (!candidateEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(candidateEmail)) {
    return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Please provide a valid email address for your Pass Code & receipt.' });
  }

  const orderId = newId('ocbt_ord');
  const passCode = generatePublicPassCode();
  const internalRef = `OCBT-${new Date().getFullYear()}-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
  const providerRef = `bch_ocbt_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  const expiresAt = new Date(Date.now() + pkg.validityDays * 24 * 60 * 60 * 1000).toISOString();

  const origin = getAppOrigin(req);
  const successReturnUrl = `${origin}/?open_cbt_status=success&open_cbt_ref=${encodeURIComponent(providerRef)}#open-cbt`;
  const cancelReturnUrl = `${origin}/?open_cbt_status=cancelled&open_cbt_ref=${encodeURIComponent(providerRef)}#open-cbt`;

  const bachsApiKey = (process.env.BACHS_API_KEY || process.env.BACHS_SECRET_KEY || '').trim();
  const allowSandbox = process.env.NODE_ENV !== 'production' || process.env.ALLOW_SANDBOX_PAYMENTS === 'true';

  let checkoutUrl = '';
  let finalProviderRef = providerRef;
  let isSandbox = false;
  let checkoutMessage = 'Redirecting to Bachs.io secure checkout...';

  if (bachsApiKey) {
    try {
      const apiBase = bachsApiKey.startsWith('sk_live_')
        ? (process.env.BACHS_API_URL || 'https://api.bachs.io').replace(/\/+$/, '')
        : 'https://sandbox-api.bachs.io';

      const response = await fetch(`${apiBase}/v1/checkouts`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${bachsApiKey}`,
        },
        body: JSON.stringify({
          amount: pkg.priceKobo,
          currency: 'NGN',
          customer: {
            email: candidateEmail,
            name: candidateName,
          },
          metadata: {
            order_type: 'OPEN_CBT_ORDER',
            open_cbt_order_id: orderId,
            pass_code: passCode,
            package_code: pkg.code,
            internal_reference: internalRef,
          },
          success_url: successReturnUrl,
          cancel_url: cancelReturnUrl,
        }),
      });
      const data = (await response.json()) as any;
      if (!response.ok) {
        throw new Error(data?.message || `Bachs.io checkout error (HTTP ${response.status})`);
      }
      finalProviderRef = data.id || data.reference || providerRef;
      checkoutUrl = data.checkout_url || data.hosted_url || data.url || '';
      if (!checkoutUrl) {
        throw new Error('Bachs.io did not return a hosted checkout URL.');
      }
    } catch (err: any) {
      if (!allowSandbox) {
        return res.status(502).json({
          error: 'BACHS_CHECKOUT_FAILED',
          message: err?.message || 'Unable to connect to Bachs.io checkout right now. Please retry.',
        });
      }
      isSandbox = true;
      checkoutUrl = `${origin}/api/v1/webhooks/bachs-demo-checkout?mode=open_cbt&ref=${encodeURIComponent(finalProviderRef)}&internal=${encodeURIComponent(internalRef)}&amount=${pkg.priceKobo}`;
      checkoutMessage = 'Bachs.io sandbox checkout initialized for verification.';
    }
  } else {
    if (!allowSandbox) {
      return res.status(503).json({
        error: 'PAYMENT_GATEWAY_NOT_CONFIGURED',
        message: 'Bachs.io live payment credentials (BACHS_API_KEY) are not configured on this server.',
      });
    }
    isSandbox = true;
    checkoutUrl = `${origin}/api/v1/webhooks/bachs-demo-checkout?mode=open_cbt&ref=${encodeURIComponent(finalProviderRef)}&internal=${encodeURIComponent(internalRef)}&amount=${pkg.priceKobo}`;
    checkoutMessage = 'Bachs.io Sandbox Checkout ready. Complete payment to receive your Exam Pass Code.';
  }

  await execWrite(
    `INSERT INTO public_cbt_orders (
      id, pass_code, package_code, package_name, candidate_name, candidate_email, candidate_phone,
      amount_kobo, currency, provider, provider_reference, internal_reference, payment_status,
      credits_total, credits_used, credits_remaining, max_questions_per_exam, checkout_url, expires_at, metadata_json
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'NGN', 'BACHS', $9, $10, 'PENDING', $11, 0, $12, $13, $14, $15, $16)`,
    `INSERT INTO public_cbt_orders (
      id, pass_code, package_code, package_name, candidate_name, candidate_email, candidate_phone,
      amount_kobo, currency, provider, provider_reference, internal_reference, payment_status,
      credits_total, credits_used, credits_remaining, max_questions_per_exam, checkout_url, expires_at, metadata_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'NGN', 'BACHS', ?, ?, 'PENDING', ?, 0, ?, ?, ?, ?, ?)`,
    [
      orderId,
      passCode,
      pkg.code,
      pkg.name,
      candidateName,
      candidateEmail,
      candidatePhone,
      pkg.priceKobo,
      finalProviderRef,
      internalRef,
      pkg.credits,
      pkg.credits,
      pkg.questionsPerExam,
      checkoutUrl,
      expiresAt,
      JSON.stringify({ isSandbox, stageHint: b.education_stage || null, subjectHint: b.subject_name || null }),
    ]
  );

  return res.status(201).json({
    success: true,
    order_id: orderId,
    provider: 'BACHS',
    provider_reference: finalProviderRef,
    internal_reference: internalRef,
    amount_naira: pkg.priceNaira,
    amount_kobo: pkg.priceKobo,
    package_name: pkg.name,
    credits: pkg.credits,
    checkout_url: checkoutUrl,
    authorization_url: checkoutUrl,
    is_sandbox: isSandbox,
    message: checkoutMessage,
  });
});

// Verify payment after returning from Bachs.io hosted checkout
openCbtRouter.post('/checkout/verify', async (req, res) => {
  const ref = String(req.body?.reference || req.body?.provider_reference || '').trim();
  const orderId = String(req.body?.order_id || '').trim();
  if (!ref && !orderId) {
    return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Provide a payment reference or order ID.' });
  }

  const order = await dbGet(
    `SELECT * FROM public_cbt_orders WHERE provider_reference = $1 OR internal_reference = $2 OR id = $3 LIMIT 1`,
    `SELECT * FROM public_cbt_orders WHERE provider_reference = ? OR internal_reference = ? OR id = ? LIMIT 1`,
    [ref || '__none__', ref || '__none__', orderId || '__none__']
  );

  if (!order) {
    return res.status(404).json({ error: 'ORDER_NOT_FOUND', message: 'No Open CBT checkout order found for this reference.' });
  }

  // If still PENDING and Bachs live API key is present, actively verify with Bachs.io API
  if (order.payment_status !== 'PAID' && (process.env.BACHS_API_KEY || process.env.BACHS_SECRET_KEY)) {
    const bachs = paymentService.getProvider('BACHS');
    const verification = await bachs.verifyPayment(order.provider_reference);
    if (verification.success && verification.status === 'SUCCESS') {
      const paidAt = verification.paidAt || new Date().toISOString();
      await execWrite(
        `UPDATE public_cbt_orders SET payment_status = 'PAID', paid_at = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2`,
        `UPDATE public_cbt_orders SET payment_status = 'PAID', paid_at = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
        [paidAt, order.id]
      );
      order.payment_status = 'PAID';
      order.paid_at = paidAt;
    }
  }

  if (order.payment_status !== 'PAID') {
    return res.json({
      success: false,
      paid: false,
      payment_status: order.payment_status,
      checkout_url: order.checkout_url,
      message: 'Payment has not been confirmed by Bachs.io yet. Complete checkout to unlock your Exam Pass Code.',
    });
  }

  const passPayload = {
    id: order.id,
    pass_code: order.pass_code,
    package_code: order.package_code,
    package_name: order.package_name,
    candidate_name: order.candidate_name,
    candidate_email: order.candidate_email,
    payment_status: order.payment_status,
    amount_naira: Math.round(Number(order.amount_kobo || 0) / 100),
    credits_total: Number(order.credits_total || 1),
    credits_used: Number(order.credits_used || 0),
    credits_remaining: Number(order.credits_remaining || 0),
    max_questions_per_exam: Number(order.max_questions_per_exam || 20),
    questions_per_exam: Number(order.max_questions_per_exam || 20),
    expires_at: order.expires_at,
    paid_at: order.paid_at,
  };

  return res.json({
    success: true,
    paid: true,
    payment_status: order.payment_status,
    order: passPayload,
    pass: passPayload,
  });
});

// Returning candidate Pass Code lookup (view remaining credits & past Open CBT results)
openCbtRouter.post('/pass/lookup', async (req, res) => {
  const passCode = String(req.body?.pass_code || '').trim().toUpperCase();
  if (!passCode || passCode.length < 6) {
    return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Enter a valid BursarIQ Open CBT Pass Code (e.g. BIQ-CBT-XXXXXX).' });
  }

  const order = await dbGet(
    `SELECT * FROM public_cbt_orders WHERE UPPER(pass_code) = $1 LIMIT 1`,
    `SELECT * FROM public_cbt_orders WHERE UPPER(pass_code) = ? LIMIT 1`,
    [passCode]
  );

  if (!order) {
    return res.status(404).json({ error: 'PASS_NOT_FOUND', message: 'Pass Code not found. Please check the code from your Bachs.io receipt.' });
  }
  if (order.payment_status !== 'PAID') {
    return res.status(402).json({
      error: 'PAYMENT_PENDING',
      message: 'This Pass Code has not been activated yet because Bachs.io payment is still pending.',
      checkout_url: order.checkout_url,
    });
  }

  const isExpired = order.expires_at ? new Date(order.expires_at).getTime() < Date.now() : false;

  const history = await dbAll(
    `SELECT id, title, subject_name, class_level, education_stage, curriculum_standard, status,
            score_obtained, max_score, percentage, grade, international_band, passed,
            xp_earned, reward_tier, reward_badge_label, reward_stars, certificate_code,
            submitted_at, time_spent_seconds
     FROM public_cbt_exams
     WHERE order_id = $1
     ORDER BY created_at DESC LIMIT 30`,
    `SELECT id, title, subject_name, class_level, education_stage, curriculum_standard, status,
            score_obtained, max_score, percentage, grade, international_band, passed,
            xp_earned, reward_tier, reward_badge_label, reward_stars, certificate_code,
            submitted_at, time_spent_seconds
     FROM public_cbt_exams
     WHERE order_id = ?
     ORDER BY created_at DESC LIMIT 30`,
    [order.id]
  );

  return res.json({
    success: true,
    pass: {
      id: order.id,
      pass_code: order.pass_code,
      package_code: order.package_code,
      package_name: order.package_name,
      candidate_name: order.candidate_name,
      candidate_email: order.candidate_email,
      payment_status: order.payment_status,
      credits_total: Number(order.credits_total || 1),
      credits_used: Number(order.credits_used || 0),
      credits_remaining: Number(order.credits_remaining || 0),
      max_questions_per_exam: Number(order.max_questions_per_exam || 20),
      questions_per_exam: Number(order.max_questions_per_exam || 20),
      expires_at: order.expires_at,
      is_expired: isExpired,
      paid_at: order.paid_at,
      recent_exams: history,
    },
    history: history.map((h: any) => ({
      ...h,
      score_obtained: Number(h.score_obtained || 0),
      max_score: Number(h.max_score || 0),
      percentage: Number(h.percentage || 0),
      passed: Number(h.passed) === 1,
      xp_earned: Number(h.xp_earned || 0),
      reward_stars: Number(h.reward_stars || 0),
    })),
  });
});

// ==============================================================================
// 3. START OPEN STANDARD CBT EXAM (AI-GENERATED ON DEMAND)
// ==============================================================================

openCbtRouter.post('/exams/start', async (req, res) => {
  const b = req.body || {};
  const isFreeSample = Boolean(b.is_free_sample === true || b.free_sample === true || b.mode === 'FREE_SAMPLE');
  const passCode = String(b.pass_code || '').trim().toUpperCase();
  const candidateName = String(b.candidate_name || '').trim().slice(0, 120);
  const candidateEmail = String(b.candidate_email || '').trim().toLowerCase().slice(0, 160) || null;
  const stageId = (String(b.education_stage || 'JUNIOR_SECONDARY').trim().toUpperCase() as EducationStageId);
  const stageSpec = getEducationStage(stageId);
  const classLevel = String(b.class_level || stageSpec.classLevels[0]?.label || stageSpec.label).trim().slice(0, 80);
  const subjectName = String(b.subject_name || '').trim().slice(0, 80);
  const curriculumStandard = (String(b.curriculum_standard || 'BLENDED_GLOBAL').trim().toUpperCase() as CurriculumStandardId);
  const stdSpec = getCurriculumStandard(curriculumStandard);
  const difficulty = (['FOUNDATIONAL', 'STANDARD', 'HONORS'].includes(String(b.difficulty_level || '').toUpperCase())
    ? String(b.difficulty_level).toUpperCase()
    : 'STANDARD') as DifficultyLevelId;
  const topicFocus = b.topic_focus ? String(b.topic_focus).trim().slice(0, 120) : null;

  if (!subjectName) {
    return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Please select a subject to write your CBT exam.' });
  }
  if (!candidateName || candidateName.length < 2) {
    return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Please enter the candidate name.' });
  }

  const clientIp = getClientIp(req);
  let activeOrder: any = null;
  let questionCount = 5;
  let durationMinutes = 8;

  if (isFreeSample) {
    // Rate-limit free diagnostic samples to prevent AI quota abuse (max 3 per IP per 24 hours)
    let recentFreeCount = 0;
    try {
      const recentRow = await dbGet(
        `SELECT COUNT(*) as c FROM public_cbt_exams WHERE client_ip = $1 AND is_free_sample = 1 AND created_at >= (CURRENT_TIMESTAMP - INTERVAL '24 hours')`,
        `SELECT COUNT(*) as c FROM public_cbt_exams WHERE client_ip = ? AND is_free_sample = 1 AND created_at >= datetime('now', '-24 hours')`,
        [clientIp]
      );
      recentFreeCount = Number(recentRow?.c || 0);
    } catch (rateErr: any) {
      console.warn('[Open CBT Rate Limit Check Notice]', rateErr?.message);
    }
    if (recentFreeCount >= 3) {
      return res.status(429).json({
        error: 'FREE_SAMPLE_LIMIT_REACHED',
        message: 'You have used your 3 free diagnostic samples for today. Purchase an Open CBT Pass via Bachs.io for full 20–30 question exams and certificates.',
      });
    }
    questionCount = 5;
    durationMinutes = 8;
  } else {
    if (!passCode) {
      return res.status(402).json({
        error: 'PASS_CODE_REQUIRED',
        message: 'A paid BursarIQ Open CBT Pass Code (via Bachs.io) is required for full standard exams.',
      });
    }

    activeOrder = await dbGet(
      `SELECT * FROM public_cbt_orders WHERE UPPER(pass_code) = $1 LIMIT 1`,
      `SELECT * FROM public_cbt_orders WHERE UPPER(pass_code) = ? LIMIT 1`,
      [passCode]
    );

    if (!activeOrder || activeOrder.payment_status !== 'PAID') {
      return res.status(402).json({
        error: 'INVALID_OR_UNPAID_PASS',
        message: 'This Pass Code is invalid or awaiting Bachs.io payment confirmation.',
      });
    }
    if (activeOrder.expires_at && new Date(activeOrder.expires_at).getTime() < Date.now()) {
      return res.status(403).json({
        error: 'PASS_EXPIRED',
        message: 'This Open CBT Pass Code has expired. Purchase a new pass via Bachs.io to continue.',
      });
    }
    if (Number(activeOrder.credits_remaining || 0) <= 0) {
      return res.status(403).json({
        error: 'NO_CREDITS_REMAINING',
        message: 'All exam credits on this Pass Code have been used. Purchase a new pass via Bachs.io.',
      });
    }

    const maxAllowedQ = Number(activeOrder.max_questions_per_exam || 20);
    const requestedQ = Number(b.question_count || maxAllowedQ) || maxAllowedQ;
    questionCount = Math.max(5, Math.min(maxAllowedQ, requestedQ));
    durationMinutes = Math.max(10, Math.min(60, Math.ceil(questionCount * 1.25)));
  }

  // Generate fresh, curriculum-standard AI questions on the server
  let generated;
  try {
    generated = await generateStandardCbtQuestions({
      subjectName,
      classLabel: classLevel,
      educationStage: stageSpec.id,
      ageRange: stageSpec.ageRange,
      curriculumStandard: stdSpec.id,
      difficulty,
      questionCount,
      topicFocus,
      marksPerQuestion: 1,
    });
  } catch (aiErr: any) {
    console.error('[Open CBT AI Error]', aiErr?.code || 'AI_ERROR', aiErr?.message || aiErr);
    const status =
      typeof aiErr?.status === 'number' && aiErr.status >= 400 && aiErr.status < 600
        ? aiErr.status
        : 502;
    return res.status(status).json({
      error: aiErr?.code || 'AI_GENERATION_FAILED',
      message: aiErr?.message || 'Unable to generate curriculum-standard CBT questions right now. Please try again.',
    });
  }

  if (generated.questions.length === 0) {
    return res.status(502).json({
      error: 'AI_GENERATION_EMPTY',
      message: 'Could not generate curriculum-standard questions right now. Please try again.',
    });
  }

  // Atomically consume 1 credit ONLY after AI generation succeeded so failed AI calls never waste a candidate's credit!
  if (activeOrder) {
    const pool = getPgPool();
    if (pool) {
      const upd = await queryPg(
        `UPDATE public_cbt_orders
         SET credits_used = credits_used + 1,
             credits_remaining = credits_remaining - 1,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $1 AND payment_status = 'PAID' AND credits_remaining > 0
         RETURNING credits_remaining`,
        [activeOrder.id]
      );
      if (!upd || upd.rows.length === 0) {
        return res.status(409).json({
          error: 'NO_CREDITS_REMAINING',
          message: 'No exam credits remaining on this Pass Code.',
        });
      }
      try {
        cacheDb
          .prepare(
            `UPDATE public_cbt_orders SET credits_used = credits_used + 1, credits_remaining = credits_remaining - 1, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND credits_remaining > 0`
          )
          .run(activeOrder.id);
      } catch {}
    } else {
      const info = cacheDb
        .prepare(
          `UPDATE public_cbt_orders SET credits_used = credits_used + 1, credits_remaining = credits_remaining - 1, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND payment_status = 'PAID' AND credits_remaining > 0`
        )
        .run(activeOrder.id);
      if (Number(info.changes || 0) === 0) {
        return res.status(409).json({
          error: 'NO_CREDITS_REMAINING',
          message: 'No exam credits remaining on this Pass Code.',
        });
      }
    }
  }

  const examId = newId('ocbt_ex');
  const sessionToken = crypto.randomBytes(24).toString('hex');
  const nowMs = Date.now();
  const startedAt = new Date(nowMs).toISOString();
  const expiresAt = new Date(nowMs + durationMinutes * 60 * 1000).toISOString();
  const title = `${classLevel} ${subjectName} — ${stdSpec.shortLabel} CBT${isFreeSample ? ' (Diagnostic Sample)' : ''}`;
  const maxScore = generated.questions.reduce((acc, q) => acc + Number(q.marks || 1), 0);

  await execWrite(
    `INSERT INTO public_cbt_exams (
      id, order_id, pass_code, is_free_sample, session_token, candidate_name, candidate_email,
      candidate_age_range, education_stage, class_level, subject_name, curriculum_standard,
      difficulty_level, topic_focus, title, duration_minutes, question_count, pass_mark_percent,
      status, started_at, expires_at, answers_json, total_questions, unanswered_count, max_score, client_ip
    ) VALUES (
      $1, $2, $3, $4, $5, $6, $7,
      $8, $9, $10, $11, $12,
      $13, $14, $15, $16, $17, 50,
      'IN_PROGRESS', $18, $19, '{}', $20, $21, $22, $23
    )`,
    `INSERT INTO public_cbt_exams (
      id, order_id, pass_code, is_free_sample, session_token, candidate_name, candidate_email,
      candidate_age_range, education_stage, class_level, subject_name, curriculum_standard,
      difficulty_level, topic_focus, title, duration_minutes, question_count, pass_mark_percent,
      status, started_at, expires_at, answers_json, total_questions, unanswered_count, max_score, client_ip
    ) VALUES (
      ?, ?, ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?,
      ?, ?, ?, ?, ?, 50,
      'IN_PROGRESS', ?, ?, '{}', ?, ?, ?, ?
    )`,
    [
      examId,
      activeOrder?.id || null,
      activeOrder?.pass_code || null,
      isFreeSample ? 1 : 0,
      sessionToken,
      candidateName || activeOrder?.candidate_name || 'Candidate',
      candidateEmail || activeOrder?.candidate_email || null,
      stageSpec.ageRange,
      stageSpec.id,
      classLevel,
      subjectName,
      stdSpec.id,
      difficulty,
      topicFocus,
      title,
      durationMinutes,
      generated.questions.length,
      startedAt,
      expiresAt,
      generated.questions.length,
      generated.questions.length,
      maxScore,
      clientIp,
    ]
  );

  // Batch insert generated questions on Neon PG & SQLite
  const preparedRows = generated.questions.map((q, idx) => ({
    id: newId('ocbt_q'),
    order: idx + 1,
    ...q,
  }));

  const pool = getPgPool();
  if (pool && preparedRows.length > 0) {
    const vals: string[] = [];
    const params: any[] = [];
    let p = 1;
    for (const row of preparedRows) {
      vals.push(
        `($${p++}, $${p++}, $${p++}, 'MCQ', $${p++}, $${p++}, $${p++}, $${p++}, $${p++}, $${p++}, $${p++}, $${p++}, $${p++}, $${p++})`
      );
      params.push(
        row.id,
        examId,
        row.order,
        row.question_text,
        row.option_a,
        row.option_b,
        row.option_c,
        row.option_d,
        row.correct_answer,
        row.explanation,
        row.topic_tag,
        row.cognitive_level,
        row.marks
      );
    }
    await queryPg(
      `INSERT INTO public_cbt_questions (
        id, public_exam_id, question_order, question_type, question_text,
        option_a, option_b, option_c, option_d, correct_answer, explanation,
        topic_tag, cognitive_level, marks
      ) VALUES ${vals.join(', ')}`,
      params
    );
  }

  try {
    const insertStmt = cacheDb.prepare(
      `INSERT INTO public_cbt_questions (
        id, public_exam_id, question_order, question_type, question_text,
        option_a, option_b, option_c, option_d, correct_answer, explanation,
        topic_tag, cognitive_level, marks
      ) VALUES (?, ?, ?, 'MCQ', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    cacheDb.exec('BEGIN IMMEDIATE;');
    try {
      for (const row of preparedRows) {
        insertStmt.run(
          row.id,
          examId,
          row.order,
          row.question_text,
          row.option_a,
          row.option_b,
          row.option_c,
          row.option_d,
          row.correct_answer,
          row.explanation,
          row.topic_tag,
          row.cognitive_level,
          row.marks
        );
      }
      cacheDb.exec('COMMIT;');
    } catch (sqErr) {
      try { cacheDb.exec('ROLLBACK;'); } catch {}
      throw sqErr;
    }
  } catch (err: any) {
    console.warn('[Open CBT SQLite Questions Sync Notice]', err?.message);
  }

  return res.status(201).json({
    success: true,
    session_token: sessionToken,
    remaining_seconds: durationMinutes * 60,
    credits_remaining: activeOrder ? Math.max(0, Number(activeOrder.credits_remaining) - 1) : null,
    exam: {
      id: examId,
      title,
      candidate_name: candidateName || activeOrder?.candidate_name || 'Candidate',
      class_level: classLevel,
      education_stage: stageSpec.id,
      education_stage_label: stageSpec.label,
      age_range: stageSpec.ageRange,
      subject_name: subjectName,
      curriculum_standard: stdSpec.id,
      curriculum_label: stdSpec.shortLabel,
      curriculum_standard_label: stdSpec.label,
      difficulty_level: difficulty,
      duration_minutes: durationMinutes,
      total_questions: preparedRows.length,
      total_marks: maxScore,
      is_free_sample: isFreeSample,
      started_at: startedAt,
      expires_at: expiresAt,
    },
    questions: preparedRows.map((r) =>
      sanitizePublicQuestion({ ...r, question_order: r.order })
    ),
  });
});

// ==============================================================================
// 4. AUTO-SAVE ANSWER & SUBMIT OPEN CBT EXAM
// ==============================================================================

openCbtRouter.put('/exams/:examId/answer', async (req, res) => {
  const examId = String(req.params.examId || '');
  const token = String(req.headers['x-open-cbt-token'] || req.body?.session_token || '').trim();
  if (!token) {
    return res.status(401).json({ error: 'SESSION_TOKEN_REQUIRED', message: 'Missing exam session token.' });
  }

  const exam = await dbGet(
    `SELECT * FROM public_cbt_exams WHERE id = $1 AND session_token = $2`,
    `SELECT * FROM public_cbt_exams WHERE id = ? AND session_token = ?`,
    [examId, token]
  );
  if (!exam) {
    return res.status(403).json({ error: 'INVALID_SESSION', message: 'Exam session not found or unauthorized.' });
  }
  if (exam.status !== 'IN_PROGRESS') {
    return res.status(409).json({ error: 'ALREADY_SUBMITTED', message: 'This exam has already been submitted.' });
  }

  const answersMap = safeParseJson<Record<string, StoredAnswerEntry>>(exam.answers_json, {});
  const nowMs = Date.now();
  const expiresMs = new Date(exam.expires_at).getTime();

  const qid = req.body?.question_id ? String(req.body.question_id).trim() : '';
  if (qid) {
    const prev = answersMap[qid] || {};
    answersMap[qid] = {
      selected: req.body.selected !== undefined ? String(req.body.selected ?? '').toUpperCase().slice(0, 4) : prev.selected,
      flagged: req.body.flagged !== undefined ? Boolean(req.body.flagged) : Boolean(prev.flagged),
      updated_at: new Date(nowMs).toISOString(),
    };
  }

  if (!Number.isNaN(expiresMs) && nowMs > expiresMs + 5000) {
    const { updated, reviewItems, reward, topicBreakdown } = await finalizePublicExam(exam, answersMap, 'AUTO_SUBMITTED');
    return res.json({
      success: true,
      auto_submitted: true,
      remaining_seconds: 0,
      result: updated,
      reward,
      topic_breakdown: topicBreakdown,
      review: reviewItems,
    });
  }

  const answeredCount = Object.values(answersMap).filter((e) => e?.selected && String(e.selected).trim().length > 0).length;
  await execWrite(
    `UPDATE public_cbt_exams SET answers_json = $1, answered_count = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $3`,
    `UPDATE public_cbt_exams SET answers_json = ?, answered_count = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
    [JSON.stringify(answersMap), answeredCount, exam.id]
  );

  return res.json({
    success: true,
    auto_submitted: false,
    answered_count: answeredCount,
    remaining_seconds: Math.max(0, Math.floor((expiresMs - nowMs) / 1000)),
  });
});

openCbtRouter.post('/exams/:examId/submit', async (req, res) => {
  const examId = String(req.params.examId || '');
  const token = String(req.headers['x-open-cbt-token'] || req.body?.session_token || '').trim();
  if (!token) {
    return res.status(401).json({ error: 'SESSION_TOKEN_REQUIRED', message: 'Missing exam session token.' });
  }

  const exam = await dbGet(
    `SELECT * FROM public_cbt_exams WHERE id = $1 AND session_token = $2`,
    `SELECT * FROM public_cbt_exams WHERE id = ? AND session_token = ?`,
    [examId, token]
  );
  if (!exam) {
    return res.status(403).json({ error: 'INVALID_SESSION', message: 'Exam session not found or unauthorized.' });
  }

  const answersMap = safeParseJson<Record<string, StoredAnswerEntry>>(exam.answers_json, {});
  if (req.body?.answers && typeof req.body.answers === 'object') {
    for (const [qid, entry] of Object.entries(req.body.answers as Record<string, any>)) {
      if (entry && typeof entry === 'object') {
        answersMap[qid] = {
          selected: entry.selected !== undefined ? String(entry.selected ?? '').toUpperCase().slice(0, 4) : answersMap[qid]?.selected,
          flagged: entry.flagged !== undefined ? Boolean(entry.flagged) : Boolean(answersMap[qid]?.flagged),
          updated_at: new Date().toISOString(),
        };
      }
    }
  }

  const isAuto = req.body?.auto_submitted === true;
  const { updated, reviewItems, reward, topicBreakdown } = await finalizePublicExam(
    exam,
    answersMap,
    isAuto ? 'AUTO_SUBMITTED' : 'SUBMITTED'
  );

  const stdSpec = getCurriculumStandard(updated.curriculum_standard);
  return res.json({
    success: true,
    result: {
      id: updated.id,
      exam_id: updated.id,
      title: updated.title,
      candidate_name: updated.candidate_name,
      class_level: updated.class_level,
      education_stage: updated.education_stage,
      age_range: updated.candidate_age_range,
      subject_name: updated.subject_name,
      curriculum_standard: updated.curriculum_standard,
      curriculum_standard_label: stdSpec.label,
      difficulty_level: updated.difficulty_level,
      is_free_sample: Number(updated.is_free_sample) === 1,
      status: updated.status,
      submitted_at: updated.submitted_at,
      time_spent_seconds: Number(updated.time_spent_seconds || 0),
      total_questions: Number(updated.total_questions || 0),
      answered_count: Number(updated.answered_count || 0),
      correct_count: Number(updated.correct_count || 0),
      wrong_count: Number(updated.wrong_count || 0),
      unanswered_count: Number(updated.unanswered_count || 0),
      score_obtained: Number(updated.score_obtained || 0),
      max_score: Number(updated.max_score || 0),
      percentage: Number(updated.percentage || 0),
      grade: updated.grade,
      international_band: updated.international_band,
      passed: Number(updated.passed) === 1,
      xp_earned: Number(updated.xp_earned || 0),
      reward_tier: updated.reward_tier,
      reward_badge_label: updated.reward_badge_label,
      reward_stars: Number(updated.reward_stars || 0),
      reward,
      certificate_code: updated.certificate_code || null,
      topic_breakdown: topicBreakdown,
    },
    reward,
    topic_breakdown: topicBreakdown,
    review: reviewItems,
  });
});

// ==============================================================================
// 5. PUBLIC CERTIFICATE VERIFICATION (ANYONE CAN VERIFY AN OPEN CBT CERTIFICATE)
// ==============================================================================

openCbtRouter.get('/verify/:certificateCode', async (req, res) => {
  const code = String(req.params.certificateCode || '').trim().toUpperCase();
  if (!code || code.length < 8) {
    return res.status(400).json({ error: 'INVALID_CODE', message: 'Enter a valid certificate verification code.' });
  }

  const publicExam = await dbGet(
    `SELECT id, candidate_name, class_level, education_stage, candidate_age_range, subject_name,
            curriculum_standard, difficulty_level, title, score_obtained, max_score, percentage,
            grade, international_band, passed, reward_tier, reward_badge_label, reward_stars,
            certificate_code, submitted_at
     FROM public_cbt_exams
     WHERE UPPER(certificate_code) = $1 AND status IN ('SUBMITTED', 'AUTO_SUBMITTED')
     LIMIT 1`,
    `SELECT id, candidate_name, class_level, education_stage, candidate_age_range, subject_name,
            curriculum_standard, difficulty_level, title, score_obtained, max_score, percentage,
            grade, international_band, passed, reward_tier, reward_badge_label, reward_stars,
            certificate_code, submitted_at
     FROM public_cbt_exams
     WHERE UPPER(certificate_code) = ? AND status IN ('SUBMITTED', 'AUTO_SUBMITTED')
     LIMIT 1`,
    [code]
  );

  if (!publicExam) {
    return res.status(404).json({
      verified: false,
      error: 'CERTIFICATE_NOT_FOUND',
      message: 'No verified BursarIQ Open CBT certificate matched this code.',
    });
  }

  return res.json({
    success: true,
    verified: true,
    certificate: {
      certificate_code: publicExam.certificate_code,
      candidate_name: publicExam.candidate_name,
      class_level: publicExam.class_level,
      education_stage: publicExam.education_stage,
      age_range: publicExam.candidate_age_range,
      subject_name: publicExam.subject_name,
      curriculum_standard: getCurriculumStandard(publicExam.curriculum_standard).label,
      difficulty_level: publicExam.difficulty_level,
      title: publicExam.title,
      score_obtained: Number(publicExam.score_obtained || 0),
      max_score: Number(publicExam.max_score || 0),
      percentage: Number(publicExam.percentage || 0),
      grade: publicExam.grade,
      international_band: publicExam.international_band,
      passed: Number(publicExam.passed) === 1,
      reward_tier: publicExam.reward_tier,
      reward_badge_label: publicExam.reward_badge_label,
      reward_stars: Number(publicExam.reward_stars || 0),
      submitted_at: publicExam.submitted_at,
      issued_at: publicExam.submitted_at,
      issuer: 'BursarIQ Open CBT Assessment Hub',
    },
  });
});
