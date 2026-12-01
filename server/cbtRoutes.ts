import { Router } from 'express';
import { cacheDb, getPgPool, queryPg } from './db.ts';
import {
  requireAuth,
  requireTenant,
  requireRole,
  type AuthenticatedRequest,
} from './tenantMiddleware.ts';
import {
  ADMIN_ONLY_ROLES,
  canAccessStudent,
  computeGrade,
  dbAll,
  dbGet,
  getAuthorizedStudentIds,
  getEffectiveRoleName,
  getSchoolAcademicSettings,
  newId,
} from './accessControl.ts';
import { logAudit } from './audit.ts';
import { sanitizeCsvCell, wrapRouterAsync } from './securityUtils.ts';
import {
  CURRICULUM_STANDARDS,
  EDUCATION_STAGES,
  computeCbtReward,
  computeInternationalBand,
  computeTopicBreakdown,
  generateCertificateCode,
  getCurriculumStandard,
  getEducationStage,
  inferEducationStageFromClassName,
  type CurriculumStandardId,
  type DifficultyLevelId,
  type EducationStageId,
} from './cbtCurriculumEngine.ts';
import { generateStandardCbtQuestions } from './cbtAiGenerator.ts';

export const cbtRouter = wrapRouterAsync(Router());

const CBT_AUTHOR_ROLES = ['SUPER_ADMIN', 'SCHOOL_OWNER', 'SCHOOL_ADMIN', 'TEACHER', 'STAFF'];

async function execWrite(pgSql: string, sqliteSql: string, pgParams: any[], sqliteParams?: any[]) {
  const pool = getPgPool();
  if (pool) {
    await queryPg(pgSql, pgParams);
  }
  try {
    cacheDb.prepare(sqliteSql).run(...(sqliteParams ?? pgParams));
  } catch (err: any) {
    console.warn('[CBT SQLite Cache Sync Notice]', err?.message);
  }
}

function validateImageUrl(val: unknown): { ok: boolean; value: string | null; message?: string } {
  if (val === undefined || val === null || String(val).trim() === '') {
    return { ok: true, value: null };
  }
  const s = String(val).trim();
  if (s.startsWith('data:image/')) {
    if (s.length > 3_000_000) {
      return { ok: false, value: null, message: 'Diagram image is too large (max 2MB).' };
    }
    return { ok: true, value: s };
  }
  if (/^https?:\/\//i.test(s) || s.startsWith('/')) {
    if (s.length > 2048) return { ok: false, value: null, message: 'Image URL is too long.' };
    return { ok: true, value: s };
  }
  return { ok: false, value: null, message: 'Image must be an uploaded picture or valid http(s):// URL.' };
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

function normalizeAnswerString(val: unknown): string {
  return String(val ?? '')
    .trim()
    .replace(/\s+/g, ' ')
    .toUpperCase();
}

function evaluateQuestionCorrectness(question: any, selectedRaw: unknown): boolean {
  const selected = normalizeAnswerString(selectedRaw);
  if (!selected) return false;
  const qType = String(question.question_type || 'MCQ').toUpperCase();
  const correctRaw = String(question.correct_answer || '').trim();
  if (!correctRaw) return false;

  if (qType === 'SHORT_ANSWER') {
    const accepted = correctRaw
      .split('|')
      .map((item) => normalizeAnswerString(item))
      .filter(Boolean);
    return accepted.includes(selected);
  }

  return selected === normalizeAnswerString(correctRaw);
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

interface StoredAnswerEntry {
  selected?: string;
  flagged?: boolean;
  updated_at?: string;
}

function sanitizeQuestionForStudent(q: any) {
  return {
    id: q.id,
    cbt_exam_id: q.cbt_exam_id,
    question_order: Number(q.question_order || 1),
    question_type: q.question_type || 'MCQ',
    question_text: q.question_text,
    question_image_url: q.question_image_url || null,
    option_a: q.option_a || null,
    option_b: q.option_b || null,
    option_c: q.option_c || null,
    option_d: q.option_d || null,
    option_e: q.option_e || null,
    marks: Number(q.marks || 1),
  };
}

function shuffleArray<T>(items: T[]): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

async function recalculateExamTotalMarks(schoolId: string, examId: string): Promise<number> {
  const row = await dbGet(
    `SELECT COALESCE(SUM(marks), 0) as total
     FROM cbt_questions
     WHERE school_id = $1 AND cbt_exam_id = $2 AND (is_deleted = 0 OR is_deleted IS NULL)`,
    `SELECT COALESCE(SUM(marks), 0) as total
     FROM cbt_questions
     WHERE school_id = ? AND cbt_exam_id = ? AND (is_deleted = 0 OR is_deleted IS NULL)`,
    [schoolId, examId]
  );
  const total = Math.round(Number(row?.total || 0) * 100) / 100;
  await execWrite(
    `UPDATE cbt_exams SET total_marks = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 AND school_id = $3`,
    `UPDATE cbt_exams SET total_marks = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND school_id = ?`,
    [total, examId, schoolId]
  );
  return total;
}

async function getStudentForUser(schoolId: string, userId: string): Promise<any | null> {
  return dbGet(
    `SELECT s.*, c.name as resolved_class_name, ca.name as resolved_arm_name
     FROM students s
     LEFT JOIN classes c ON s.class_id = c.id
     LEFT JOIN class_arms ca ON s.class_arm_id = ca.id
     WHERE s.school_id = $1 AND s.user_id = $2 AND (s.is_deleted = 0 OR s.is_deleted IS NULL)
     LIMIT 1`,
    `SELECT s.*, c.name as resolved_class_name, ca.name as resolved_arm_name
     FROM students s
     LEFT JOIN classes c ON s.class_id = c.id
     LEFT JOIN class_arms ca ON s.class_arm_id = ca.id
     WHERE s.school_id = ? AND s.user_id = ? AND (s.is_deleted = 0 OR s.is_deleted IS NULL)
     LIMIT 1`,
    [schoolId, userId]
  );
}

function isStudentEligibleForExam(exam: any, student: any): boolean {
  if (!exam.class_id) return true; // School-wide "All Classes" exam
  if (!student.class_id) return false;
  if (String(exam.class_id) !== String(student.class_id)) return false;
  if (exam.class_arm_id && student.class_arm_id && String(exam.class_arm_id) !== String(student.class_arm_id)) {
    return false;
  }
  return true;
}

function gradeAndFinalizeStats(exam: any, questions: any[], answersMap: Record<string, StoredAnswerEntry>) {
  const totalQuestions = questions.length;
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
    const selected = entry?.selected ? String(entry.selected).trim() : '';
    const isAnswered = selected.length > 0;
    const isCorrect = isAnswered ? evaluateQuestionCorrectness(q, selected) : false;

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
      question_image_url: q.question_image_url || null,
      option_a: q.option_a || null,
      option_b: q.option_b || null,
      option_c: q.option_c || null,
      option_d: q.option_d || null,
      option_e: q.option_e || null,
      selected_answer: selected || null,
      correct_answer: q.correct_answer,
      explanation: q.explanation || null,
      topic_tag: q.topic_tag || null,
      cognitive_level: q.cognitive_level || null,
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
  const topicBreakdown = computeTopicBreakdown(reviewItems);
  const reward = computeCbtReward({
    percentage,
    passed: passed === 1,
    totalQuestions,
    unansweredCount,
    passMarkPercent: passMark,
  });

  return {
    totalQuestions,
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
    reward,
    topicBreakdown,
    reviewItems,
  };
}

/**
 * Reusable single-attempt sync into student_scores (School Report Card / Academic Results).
 * Automatically called on submission when exam.auto_sync_to_results = 1 and linked_examination_id is configured.
 */
async function syncSingleAttemptToReportCard(params: {
  schoolId: string;
  exam: any;
  attempt: any;
  percentage: number;
  actorUserId?: string | null;
}): Promise<{ synced: boolean; scaledScore?: number; target?: 'CA' | 'EXAM'; targetMax?: number; reason?: string }> {
  const { schoolId, exam, attempt, percentage, actorUserId = null } = params;
  const effectiveExamId = exam.linked_examination_id ? String(exam.linked_examination_id).trim() : '';
  const rawTarget = String(exam.sync_score_target || 'NONE').toUpperCase();
  if (!effectiveExamId || rawTarget === 'NONE') {
    return { synced: false, reason: 'No linked report card examination configured.' };
  }
  const target: 'CA' | 'EXAM' = rawTarget === 'CA' ? 'CA' : 'EXAM';

  const targetExam = await dbGet(
    `SELECT * FROM examinations WHERE id = $1 AND school_id = $2 AND (is_deleted = 0 OR is_deleted IS NULL)`,
    `SELECT * FROM examinations WHERE id = ? AND school_id = ? AND (is_deleted = 0 OR is_deleted IS NULL)`,
    [effectiveExamId, schoolId]
  );
  if (!targetExam) {
    return { synced: false, reason: 'Target examination not found.' };
  }

  let effectiveSubjectId = exam.subject_id ? String(exam.subject_id).trim() : '';
  if (!effectiveSubjectId && exam.subject_name) {
    const matchedSubject = await dbGet(
      `SELECT id FROM subjects WHERE school_id = $1 AND LOWER(name) = LOWER($2) AND (is_deleted = 0 OR is_deleted IS NULL) LIMIT 1`,
      `SELECT id FROM subjects WHERE school_id = ? AND LOWER(name) = LOWER(?) AND (is_deleted = 0 OR is_deleted IS NULL) LIMIT 1`,
      [schoolId, exam.subject_name]
    );
    if (matchedSubject?.id) effectiveSubjectId = String(matchedSubject.id);
  }
  if (!effectiveSubjectId) {
    return { synced: false, reason: 'Subject is not mapped to school Subject Catalog.' };
  }

  const academicSettings = await getSchoolAcademicSettings(schoolId);
  const caMax = Number(academicSettings.ca_max_score || 40);
  const examMax = Number(academicSettings.exam_max_score || 60);
  const targetMax = target === 'CA' ? caMax : examMax;

  const pct = Math.max(0, Math.min(100, Number(percentage || 0)));
  const scaledScore = Math.round((pct / 100) * targetMax * 100) / 100;

  const existingScore = await dbGet(
    `SELECT * FROM student_scores
     WHERE school_id = $1 AND examination_id = $2 AND student_id = $3 AND subject_id = $4 LIMIT 1`,
    `SELECT * FROM student_scores
     WHERE school_id = ? AND examination_id = ? AND student_id = ? AND subject_id = ? LIMIT 1`,
    [schoolId, targetExam.id, attempt.student_id, effectiveSubjectId]
  );

  const nextCa =
    target === 'CA'
      ? scaledScore
      : existingScore?.ca_score !== null && existingScore?.ca_score !== undefined
        ? Number(existingScore.ca_score)
        : 0;
  const nextExam =
    target === 'EXAM'
      ? scaledScore
      : existingScore?.exam_score !== null && existingScore?.exam_score !== undefined
        ? Number(existingScore.exam_score)
        : 0;
  const nextTotal = Math.round((nextCa + nextExam) * 100) / 100;
  const gradeBand = computeGrade(nextTotal, caMax + examMax, academicSettings.grading_scale);

  if (existingScore) {
    await execWrite(
      `UPDATE student_scores
       SET ca_score = $1, exam_score = $2, total_score = $3, grade = $4, grade_remark = $5,
           updated_by = $6, updated_at = CURRENT_TIMESTAMP
       WHERE id = $7 AND school_id = $8`,
      `UPDATE student_scores
       SET ca_score = ?, exam_score = ?, total_score = ?, grade = ?, grade_remark = ?,
           updated_by = ?, updated_at = CURRENT_TIMESTAMP
       WHERE id = ? AND school_id = ?`,
      [nextCa, nextExam, nextTotal, gradeBand.grade, gradeBand.remark, actorUserId, existingScore.id, schoolId]
    );
  } else {
    const scoreId = newId('scr');
    await execWrite(
      `INSERT INTO student_scores (
        id, school_id, examination_id, student_id, class_id, subject_id,
        academic_session_id, term_id, ca_score, exam_score, total_score,
        grade, grade_remark, status, entered_by, updated_by
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'APPROVED', $14, $15)`,
      `INSERT INTO student_scores (
        id, school_id, examination_id, student_id, class_id, subject_id,
        academic_session_id, term_id, ca_score, exam_score, total_score,
        grade, grade_remark, status, entered_by, updated_by
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'APPROVED', ?, ?)`,
      [
        scoreId,
        schoolId,
        targetExam.id,
        attempt.student_id,
        attempt.class_id || targetExam.class_id || null,
        effectiveSubjectId,
        targetExam.academic_session_id || null,
        targetExam.term_id || null,
        nextCa,
        nextExam,
        nextTotal,
        gradeBand.grade,
        gradeBand.remark,
        actorUserId,
        actorUserId,
      ]
    );
  }

  const syncedAt = new Date().toISOString();
  await execWrite(
    `UPDATE cbt_attempts SET synced_to_report_card = 1, synced_at = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 AND school_id = $3`,
    `UPDATE cbt_attempts SET synced_to_report_card = 1, synced_at = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND school_id = ?`,
    [syncedAt, attempt.id, schoolId]
  );

  return { synced: true, scaledScore, target, targetMax };
}

async function finalizeAttemptInDb(
  schoolId: string,
  exam: any,
  attempt: any,
  answersMap: Record<string, StoredAnswerEntry>,
  status: 'SUBMITTED' | 'AUTO_SUBMITTED'
) {
  const questions = await dbAll(
    `SELECT * FROM cbt_questions
     WHERE school_id = $1 AND cbt_exam_id = $2 AND (is_deleted = 0 OR is_deleted IS NULL)
     ORDER BY question_order ASC, created_at ASC`,
    `SELECT * FROM cbt_questions
     WHERE school_id = ? AND cbt_exam_id = ? AND (is_deleted = 0 OR is_deleted IS NULL)
     ORDER BY question_order ASC, created_at ASC`,
    [schoolId, exam.id]
  );

  const stats = gradeAndFinalizeStats(exam, questions, answersMap);
  const startedMs = attempt.started_at ? new Date(attempt.started_at).getTime() : Date.now();
  const nowMs = Date.now();
  const maxDurationSec = Number(exam.duration_minutes || 30) * 60;
  const elapsedSec = Math.max(1, Math.min(maxDurationSec, Math.floor((nowMs - startedMs) / 1000)));
  const submittedAt = new Date().toISOString();
  const rewardsEnabled = Number(exam.rewards_enabled ?? 1) === 1;
  const certificateCode = attempt.certificate_code || generateCertificateCode('SCH');
  const xpEarned = rewardsEnabled ? stats.reward.xpEarned : 0;
  const rewardTier = rewardsEnabled ? stats.reward.rewardTier : null;
  const rewardBadgeLabel = rewardsEnabled ? stats.reward.badgeLabel : null;
  const rewardStars = rewardsEnabled ? stats.reward.stars : 0;

  await execWrite(
    `UPDATE cbt_attempts
     SET status = $1,
         submitted_at = $2,
         time_spent_seconds = $3,
         answers_json = $4,
         total_questions = $5,
         answered_count = $6,
         correct_count = $7,
         wrong_count = $8,
         unanswered_count = $9,
         score_obtained = $10,
         max_score = $11,
         percentage = $12,
         grade = $13,
         passed = $14,
         xp_earned = $15,
         reward_tier = $16,
         reward_badge_label = $17,
         reward_stars = $18,
         certificate_code = $19,
         topic_breakdown_json = $20,
         updated_at = CURRENT_TIMESTAMP
     WHERE id = $21 AND school_id = $22`,
    `UPDATE cbt_attempts
     SET status = ?,
         submitted_at = ?,
         time_spent_seconds = ?,
         answers_json = ?,
         total_questions = ?,
         answered_count = ?,
         correct_count = ?,
         wrong_count = ?,
         unanswered_count = ?,
         score_obtained = ?,
         max_score = ?,
         percentage = ?,
         grade = ?,
         passed = ?,
         xp_earned = ?,
         reward_tier = ?,
         reward_badge_label = ?,
         reward_stars = ?,
         certificate_code = ?,
         topic_breakdown_json = ?,
         updated_at = CURRENT_TIMESTAMP
     WHERE id = ? AND school_id = ?`,
    [
      status,
      submittedAt,
      elapsedSec,
      JSON.stringify(answersMap),
      stats.totalQuestions,
      stats.answeredCount,
      stats.correctCount,
      stats.wrongCount,
      stats.unansweredCount,
      stats.scoreObtained,
      stats.maxScore,
      stats.percentage,
      stats.grade,
      stats.passed,
      xpEarned,
      rewardTier,
      rewardBadgeLabel,
      rewardStars,
      certificateCode,
      JSON.stringify(stats.topicBreakdown),
      attempt.id,
      schoolId,
    ]
  );

  // Record student reward in cbt_student_rewards ledger (idempotent per attempt)
  if (rewardsEnabled && xpEarned > 0) {
    try {
      const existingReward = await dbGet(
        `SELECT id FROM cbt_student_rewards WHERE school_id = $1 AND cbt_attempt_id = $2 LIMIT 1`,
        `SELECT id FROM cbt_student_rewards WHERE school_id = ? AND cbt_attempt_id = ? LIMIT 1`,
        [schoolId, attempt.id]
      );
      if (!existingReward) {
        const rewardId = newId('cbtr');
        await execWrite(
          `INSERT INTO cbt_student_rewards (
            id, school_id, student_id, student_name, class_id, class_name,
            cbt_exam_id, cbt_attempt_id, source_type, reward_tier, badge_title,
            xp_points, stars, percentage_achieved, subject_name, certificate_code,
            awarded_by_user_id, awarded_by_name, remarks
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'CBT_AUTO', $9, $10, $11, $12, $13, $14, $15, NULL, 'BursarIQ CBT Engine', $16)`,
          `INSERT INTO cbt_student_rewards (
            id, school_id, student_id, student_name, class_id, class_name,
            cbt_exam_id, cbt_attempt_id, source_type, reward_tier, badge_title,
            xp_points, stars, percentage_achieved, subject_name, certificate_code,
            awarded_by_user_id, awarded_by_name, remarks
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'CBT_AUTO', ?, ?, ?, ?, ?, ?, ?, NULL, 'BursarIQ CBT Engine', ?)`,
          [
            rewardId,
            schoolId,
            attempt.student_id,
            attempt.student_name || 'Student',
            attempt.class_id || exam.class_id || null,
            attempt.class_name || exam.class_name || null,
            exam.id,
            attempt.id,
            stats.reward.rewardTier,
            stats.reward.badgeLabel,
            xpEarned,
            rewardStars,
            stats.percentage,
            exam.subject_name || null,
            certificateCode,
            `${exam.subject_name}: ${stats.percentage}% (${stats.grade})`,
          ]
        );
      }
    } catch (rewardErr: any) {
      console.warn('[CBT Reward Ledger Warning]', rewardErr?.message);
    }
  }

  // Automatically reflect score into official school results (student_scores) if auto_sync_to_results is enabled
  let autoSyncResult: { synced: boolean; scaledScore?: number; target?: 'CA' | 'EXAM'; targetMax?: number; reason?: string } = { synced: false };
  if (Number(exam.auto_sync_to_results || 0) === 1 && exam.linked_examination_id) {
    try {
      autoSyncResult = await syncSingleAttemptToReportCard({
        schoolId,
        exam,
        attempt,
        percentage: stats.percentage,
        actorUserId: null,
      });
    } catch (syncErr: any) {
      console.warn('[CBT Auto-Sync Non-Fatal Warning]', syncErr?.message);
    }
  }

  const updated = await dbGet(
    `SELECT * FROM cbt_attempts WHERE id = $1 AND school_id = $2`,
    `SELECT * FROM cbt_attempts WHERE id = ? AND school_id = ?`,
    [attempt.id, schoolId]
  );

  return { updated, stats, autoSyncResult };
}

function parseCsvLine(line: string): string[] {
  const result: string[] = [];
  let current = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      result.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  result.push(current.trim());
  return result;
}

function parseBulkQuestionsText(rawText: string): { parsed: any[]; errors: string[] } {
  const text = String(rawText || '').replace(/\r\n/g, '\n').trim();
  if (!text) return { parsed: [], errors: ['Paste WAEC/JAMB formatted questions or CSV rows first.'] };

  const lines = text.split('\n').map((l) => l.trim());
  const firstNonEmpty = lines.find((l) => l.length > 0) || '';

  // Detect CSV mode when header starts with question_text or question,
  if (/^"?(question_text|question)\s*,/i.test(firstNonEmpty)) {
    const nonEmptyLines = lines.filter(Boolean);
    const headers = parseCsvLine(nonEmptyLines[0]).map((h) => h.toLowerCase().replace(/\s+/g, '_'));
    const parsed: any[] = [];
    const errors: string[] = [];

    for (let i = 1; i < nonEmptyLines.length; i++) {
      const cells = parseCsvLine(nonEmptyLines[i]);
      const row: Record<string, string> = {};
      headers.forEach((h, idx) => {
        row[h] = cells[idx] ?? '';
      });
      const qText = (row.question_text || row.question || '').trim();
      const correct = (row.correct_answer || row.answer || '').trim();
      if (!qText || !correct) {
        errors.push(`Row ${i + 1}: missing question text or correct answer.`);
        continue;
      }
      const qType = (row.question_type || row.type || (row.option_a ? 'MCQ' : 'SHORT_ANSWER')).toUpperCase();
      parsed.push({
        question_type: ['MCQ', 'TRUE_FALSE', 'SHORT_ANSWER'].includes(qType) ? qType : 'MCQ',
        question_text: qText,
        option_a: row.option_a || row.a || (qType === 'TRUE_FALSE' ? 'True' : null),
        option_b: row.option_b || row.b || (qType === 'TRUE_FALSE' ? 'False' : null),
        option_c: row.option_c || row.c || null,
        option_d: row.option_d || row.d || null,
        option_e: row.option_e || row.e || null,
        correct_answer: qType === 'MCQ' ? correct.toUpperCase().replace(/[^A-E]/g, '').slice(0, 1) || correct.toUpperCase() : correct,
        explanation: row.explanation || null,
        marks: Math.max(0.5, Number(row.marks || 1) || 1),
      });
    }
    return { parsed, errors };
  }

  // Plain text WAEC / JAMB / Teacher block parser
  // Supports numbered blocks ("1. Question...\nA. ...\nB. ...\nAnswer: B") separated by blank lines or numbered headers
  const parsed: any[] = [];
  const errors: string[] = [];
  let current: any = null;

  const flushCurrent = () => {
    if (!current) return;
    if (!current.question_text) {
      current = null;
      return;
    }
    if (!current.correct_answer) {
      errors.push(`Question "${current.question_text.slice(0, 45)}..." is missing an Answer line (e.g. Answer: B).`);
      current = null;
      return;
    }
    const hasOptions = Boolean(current.option_a || current.option_b);
    if (!current.question_type) {
      if (hasOptions) {
        current.question_type = 'MCQ';
      } else if (/^(TRUE|FALSE)$/i.test(current.correct_answer)) {
        current.question_type = 'TRUE_FALSE';
        current.option_a = 'True';
        current.option_b = 'False';
        current.correct_answer = current.correct_answer.toUpperCase();
      } else {
        current.question_type = 'SHORT_ANSWER';
      }
    }
    if (current.question_type === 'MCQ') {
      current.correct_answer = current.correct_answer.toUpperCase().replace(/^OPTION\s*/i, '').slice(0, 1);
    }
    parsed.push(current);
    current = null;
  };

  for (const line of lines) {
    if (!line) {
      flushCurrent();
      continue;
    }

    const optMatch = line.match(/^([A-Ea-e])[).:\-]\s+(.+)$/);
    const ansMatch = line.match(/^(?:Answer|Ans|Correct(?:\s+Answer)?)\s*[:=\-]\s*(.+)$/i);
    const expMatch = line.match(/^(?:Explanation|Hint|Note)\s*[:=\-]\s*(.+)$/i);
    const marksMatch = line.match(/^(?:Marks?|Points?|Score)\s*[:=\-]\s*([0-9.]+)$/i);
    const numQMatch = line.match(/^(?:Q(?:uestion)?\s*)?\d+[).:\-]\s+(.+)$/i);

    if (optMatch && current) {
      const key = `option_${optMatch[1].toLowerCase()}`;
      current[key] = optMatch[2].trim();
      continue;
    }
    if (ansMatch && current) {
      current.correct_answer = ansMatch[1].trim();
      continue;
    }
    if (expMatch && current) {
      current.explanation = expMatch[1].trim();
      continue;
    }
    if (marksMatch && current) {
      current.marks = Math.max(0.5, Number(marksMatch[1]) || 1);
      continue;
    }
    if (numQMatch) {
      flushCurrent();
      current = {
        question_text: numQMatch[1].trim(),
        option_a: null,
        option_b: null,
        option_c: null,
        option_d: null,
        option_e: null,
        correct_answer: '',
        explanation: null,
        marks: 1,
      };
      continue;
    }

    if (!current) {
      current = {
        question_text: line,
        option_a: null,
        option_b: null,
        option_c: null,
        option_d: null,
        option_e: null,
        correct_answer: '',
        explanation: null,
        marks: 1,
      };
    } else if (!current.option_a && !current.correct_answer) {
      current.question_text = `${current.question_text} ${line}`.trim();
    }
  }
  flushCurrent();

  return { parsed, errors };
}

// ==============================================================================
// 1. STAFF & ADMIN CBT EXAM MANAGEMENT
// ==============================================================================

// GET /api/v1/cbt/exams
cbtRouter.get(
  '/exams',
  requireAuth,
  requireTenant,
  requireRole(CBT_AUTHOR_ROLES),
  async (req: AuthenticatedRequest, res) => {
    const schoolId = req.targetSchoolId!;
    const classId = String(req.query.class_id || '').trim();
    const status = String(req.query.status || '').trim().toUpperCase();
    const search = String(req.query.search || '').trim().toLowerCase();

    const rows = await dbAll(
      `SELECT e.*,
              (SELECT COUNT(*) FROM cbt_questions q WHERE q.cbt_exam_id = e.id AND (q.is_deleted = 0 OR q.is_deleted IS NULL)) as question_count,
              (SELECT COUNT(*) FROM cbt_attempts a WHERE a.cbt_exam_id = e.id AND a.status != 'RESET') as attempts_count,
              (SELECT COUNT(*) FROM cbt_attempts a WHERE a.cbt_exam_id = e.id AND a.status IN ('SUBMITTED', 'AUTO_SUBMITTED')) as completed_count,
              (SELECT ROUND(AVG(a.percentage), 1) FROM cbt_attempts a WHERE a.cbt_exam_id = e.id AND a.status IN ('SUBMITTED', 'AUTO_SUBMITTED')) as avg_percentage
       FROM cbt_exams e
       WHERE e.school_id = $1 AND (e.is_deleted = 0 OR e.is_deleted IS NULL)
       ORDER BY e.created_at DESC`,
      `SELECT e.*,
              (SELECT COUNT(*) FROM cbt_questions q WHERE q.cbt_exam_id = e.id AND (q.is_deleted = 0 OR q.is_deleted IS NULL)) as question_count,
              (SELECT COUNT(*) FROM cbt_attempts a WHERE a.cbt_exam_id = e.id AND a.status != 'RESET') as attempts_count,
              (SELECT COUNT(*) FROM cbt_attempts a WHERE a.cbt_exam_id = e.id AND a.status IN ('SUBMITTED', 'AUTO_SUBMITTED')) as completed_count,
              (SELECT ROUND(AVG(a.percentage), 1) FROM cbt_attempts a WHERE a.cbt_exam_id = e.id AND a.status IN ('SUBMITTED', 'AUTO_SUBMITTED')) as avg_percentage
       FROM cbt_exams e
       WHERE e.school_id = ? AND (e.is_deleted = 0 OR e.is_deleted IS NULL)
       ORDER BY e.created_at DESC`,
      [schoolId]
    );

    const filtered = rows.filter((e: any) => {
      if (classId && classId !== 'ALL') {
        if (classId === 'SCHOOL_WIDE') {
          if (e.class_id) return false;
        } else if (String(e.class_id || '') !== classId) {
          return false;
        }
      }
      if (status && status !== 'ALL' && String(e.status).toUpperCase() !== status) {
        return false;
      }
      if (search) {
        const hay = `${e.title || ''} ${e.subject_name || ''} ${e.class_name || ''}`.toLowerCase();
        if (!hay.includes(search)) return false;
      }
      return true;
    });

    return res.json({
      success: true,
      exams: filtered.map((e: any) => ({
        ...e,
        question_count: Number(e.question_count || 0),
        attempts_count: Number(e.attempts_count || 0),
        completed_count: Number(e.completed_count || 0),
        avg_percentage: e.avg_percentage !== null && e.avg_percentage !== undefined ? Number(e.avg_percentage) : null,
        total_marks: Number(e.total_marks || 0),
        duration_minutes: Number(e.duration_minutes || 30),
        pass_mark_percent: Number(e.pass_mark_percent ?? 50),
        max_attempts: Number(e.max_attempts || 1),
      })),
    });
  }
);

// POST /api/v1/cbt/exams
cbtRouter.post(
  '/exams',
  requireAuth,
  requireTenant,
  requireRole(CBT_AUTHOR_ROLES),
  async (req: AuthenticatedRequest, res) => {
    const schoolId = req.targetSchoolId!;
    const b = req.body || {};

    const title = String(b.title || '').trim();
    if (!title) {
      return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'CBT exam title is required.' });
    }

    let classId: string | null = b.class_id ? String(b.class_id).trim() : null;
    let className: string | null = b.class_name ? String(b.class_name).trim() : null;
    if (classId === 'ALL' || classId === 'SCHOOL_WIDE' || classId === '') {
      classId = null;
      className = 'All Classes';
    } else if (classId) {
      const cls = await dbGet(
        `SELECT id, name FROM classes WHERE id = $1 AND school_id = $2`,
        `SELECT id, name FROM classes WHERE id = ? AND school_id = ?`,
        [classId, schoolId]
      );
      if (!cls) {
        return res.status(400).json({ error: 'INVALID_CLASS', message: 'Selected class does not belong to this school.' });
      }
      className = cls.name;
    } else {
      className = 'All Classes';
    }

    let classArmId: string | null = b.class_arm_id ? String(b.class_arm_id).trim() : null;
    let classArmName: string | null = null;
    if (classArmId && classId) {
      const arm = await dbGet(
        `SELECT id, name FROM class_arms WHERE id = $1 AND school_id = $2 AND class_id = $3`,
        `SELECT id, name FROM class_arms WHERE id = ? AND school_id = ? AND class_id = ?`,
        [classArmId, schoolId, classId]
      );
      if (arm) {
        classArmName = arm.name;
      } else {
        classArmId = null;
      }
    } else {
      classArmId = null;
    }

    let subjectId: string | null = b.subject_id ? String(b.subject_id).trim() : null;
    let subjectName = String(b.subject_name || '').trim();
    if (subjectId) {
      const subj = await dbGet(
        `SELECT id, name FROM subjects WHERE id = $1 AND school_id = $2`,
        `SELECT id, name FROM subjects WHERE id = ? AND school_id = ?`,
        [subjectId, schoolId]
      );
      if (subj) {
        subjectName = subj.name;
      } else {
        subjectId = null;
      }
    }
    if (!subjectName) {
      return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Subject name is required.' });
    }

    const durationMinutes = Math.max(1, Math.min(300, Number(b.duration_minutes || 30) || 30));
    const passMarkPercent = Math.max(0, Math.min(100, Number(b.pass_mark_percent ?? 50)));
    const maxAttempts = Math.max(1, Math.min(10, Number(b.max_attempts || 1) || 1));
    const examMode = ['CA_TEST', 'TERM_EXAM', 'MOCK', 'PRACTICE', 'ENTRANCE'].includes(String(b.exam_mode || '').toUpperCase())
      ? String(b.exam_mode).toUpperCase()
      : 'TERM_EXAM';
    const syncScoreTarget = ['NONE', 'CA', 'EXAM'].includes(String(b.sync_score_target || '').toUpperCase())
      ? String(b.sync_score_target).toUpperCase()
      : 'NONE';
    const status = ['DRAFT', 'PUBLISHED', 'CLOSED'].includes(String(b.status || '').toUpperCase())
      ? String(b.status).toUpperCase()
      : 'DRAFT';

    const id = newId('cbt');
    const createdByName = (req.user?.full_name || '').trim() || 'School Staff';
    const inferredStage = inferEducationStageFromClassName(className);
    const curriculumStandard = b.curriculum_standard ? getCurriculumStandard(b.curriculum_standard).id : 'NERDC_NATIONAL';
    const educationStage = b.education_stage ? getEducationStage(b.education_stage).id : inferredStage.stage;
    const targetAgeRange = b.target_age_range ? String(b.target_age_range).trim() : getEducationStage(educationStage).ageRange;
    const difficultyLevel = ['FOUNDATIONAL', 'STANDARD', 'HONORS'].includes(String(b.difficulty_level || '').toUpperCase())
      ? String(b.difficulty_level).toUpperCase()
      : 'STANDARD';
    const topicFocus = b.topic_focus ? String(b.topic_focus).trim() : null;
    const autoSyncToResults = b.auto_sync_to_results === true || b.auto_sync_to_results === 1 ? 1 : 0;
    const rewardsEnabled = b.rewards_enabled === false || b.rewards_enabled === 0 ? 0 : 1;

    await execWrite(
      `INSERT INTO cbt_exams (
        id, school_id, title, description, instructions,
        class_id, class_name, class_arm_id, class_arm_name,
        subject_id, subject_name, academic_session_id, term_id,
        linked_examination_id, sync_score_target, exam_mode,
        duration_minutes, total_marks, pass_mark_percent, max_attempts,
        shuffle_questions, shuffle_options, show_result_immediately, show_correct_answers,
        access_code, starts_at, ends_at, status, created_by, created_by_name,
        curriculum_standard, education_stage, target_age_range, difficulty_level,
        topic_focus, is_ai_generated, auto_sync_to_results, rewards_enabled
      ) VALUES (
        $1, $2, $3, $4, $5,
        $6, $7, $8, $9,
        $10, $11, $12, $13,
        $14, $15, $16,
        $17, 0, $18, $19,
        $20, $21, $22, $23,
        $24, $25, $26, $27, $28, $29,
        $30, $31, $32, $33,
        $34, 0, $35, $36
      )`,
      `INSERT INTO cbt_exams (
        id, school_id, title, description, instructions,
        class_id, class_name, class_arm_id, class_arm_name,
        subject_id, subject_name, academic_session_id, term_id,
        linked_examination_id, sync_score_target, exam_mode,
        duration_minutes, total_marks, pass_mark_percent, max_attempts,
        shuffle_questions, shuffle_options, show_result_immediately, show_correct_answers,
        access_code, starts_at, ends_at, status, created_by, created_by_name,
        curriculum_standard, education_stage, target_age_range, difficulty_level,
        topic_focus, is_ai_generated, auto_sync_to_results, rewards_enabled
      ) VALUES (
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?,
        ?, 0, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, 0, ?, ?
      )`,
      [
        id,
        schoolId,
        title,
        b.description ? String(b.description).trim() : null,
        b.instructions ? String(b.instructions).trim() : 'Answer all questions carefully. Your selections are auto-saved in real time.',
        classId,
        className,
        classArmId,
        classArmName,
        subjectId,
        subjectName,
        b.academic_session_id ? String(b.academic_session_id).trim() : null,
        b.term_id ? String(b.term_id).trim() : null,
        b.linked_examination_id ? String(b.linked_examination_id).trim() : null,
        syncScoreTarget,
        examMode,
        durationMinutes,
        passMarkPercent,
        maxAttempts,
        b.shuffle_questions === false || b.shuffle_questions === 0 ? 0 : 1,
        b.shuffle_options === true || b.shuffle_options === 1 ? 1 : 0,
        b.show_result_immediately === false || b.show_result_immediately === 0 ? 0 : 1,
        b.show_correct_answers === false || b.show_correct_answers === 0 ? 0 : 1,
        b.access_code ? String(b.access_code).trim().toUpperCase() : null,
        b.starts_at ? String(b.starts_at).trim() : null,
        b.ends_at ? String(b.ends_at).trim() : null,
        status,
        req.user?.id || null,
        createdByName,
        curriculumStandard,
        educationStage,
        targetAgeRange,
        difficultyLevel,
        topicFocus,
        autoSyncToResults,
        rewardsEnabled,
      ]
    );

    const created = await dbGet(
      `SELECT * FROM cbt_exams WHERE id = $1`,
      `SELECT * FROM cbt_exams WHERE id = ?`,
      [id]
    );

    logAudit({
      schoolId,
      actorId: req.user?.id || null,
      actorEmail: req.user?.email || null,
      action: 'CREATE_CBT_EXAM',
      entity: 'cbt_exams',
      entityId: id,
      metadata: { title, subjectName, className, durationMinutes },
      ipAddress: req.ip,
    });

    return res.status(201).json({ success: true, exam: created });
  }
);

// PUT /api/v1/cbt/exams/:id
cbtRouter.put(
  '/exams/:id',
  requireAuth,
  requireTenant,
  requireRole(CBT_AUTHOR_ROLES),
  async (req: AuthenticatedRequest, res) => {
    const schoolId = req.targetSchoolId!;
    const examId = String(req.params.id || '');
    const existing = await dbGet(
      `SELECT * FROM cbt_exams WHERE id = $1 AND school_id = $2 AND (is_deleted = 0 OR is_deleted IS NULL)`,
      `SELECT * FROM cbt_exams WHERE id = ? AND school_id = ? AND (is_deleted = 0 OR is_deleted IS NULL)`,
      [examId, schoolId]
    );
    if (!existing) {
      return res.status(404).json({ error: 'NOT_FOUND', message: 'CBT exam not found.' });
    }

    const b = req.body || {};
    const title = b.title !== undefined ? String(b.title).trim() : existing.title;
    if (!title) {
      return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Title cannot be empty.' });
    }

    let classId = existing.class_id;
    let className = existing.class_name;
    if (b.class_id !== undefined) {
      const rawCid = b.class_id ? String(b.class_id).trim() : '';
      if (!rawCid || rawCid === 'ALL' || rawCid === 'SCHOOL_WIDE') {
        classId = null;
        className = 'All Classes';
      } else {
        const cls = await dbGet(
          `SELECT id, name FROM classes WHERE id = $1 AND school_id = $2`,
          `SELECT id, name FROM classes WHERE id = ? AND school_id = ?`,
          [rawCid, schoolId]
        );
        if (!cls) {
          return res.status(400).json({ error: 'INVALID_CLASS', message: 'Invalid class selected.' });
        }
        classId = cls.id;
        className = cls.name;
      }
    }

    let classArmId = existing.class_arm_id;
    let classArmName = existing.class_arm_name;
    if (b.class_arm_id !== undefined) {
      const rawArm = b.class_arm_id ? String(b.class_arm_id).trim() : '';
      if (!rawArm || !classId) {
        classArmId = null;
        classArmName = null;
      } else {
        const arm = await dbGet(
          `SELECT id, name FROM class_arms WHERE id = $1 AND school_id = $2 AND class_id = $3`,
          `SELECT id, name FROM class_arms WHERE id = ? AND school_id = ? AND class_id = ?`,
          [rawArm, schoolId, classId]
        );
        classArmId = arm ? arm.id : null;
        classArmName = arm ? arm.name : null;
      }
    }

    let subjectId = existing.subject_id;
    let subjectName = b.subject_name !== undefined ? String(b.subject_name).trim() : existing.subject_name;
    if (b.subject_id !== undefined) {
      const rawSubj = b.subject_id ? String(b.subject_id).trim() : '';
      if (!rawSubj) {
        subjectId = null;
      } else {
        const subj = await dbGet(
          `SELECT id, name FROM subjects WHERE id = $1 AND school_id = $2`,
          `SELECT id, name FROM subjects WHERE id = ? AND school_id = ?`,
          [rawSubj, schoolId]
        );
        if (subj) {
          subjectId = subj.id;
          subjectName = subj.name;
        }
      }
    }

    const nextStatus =
      b.status !== undefined && ['DRAFT', 'PUBLISHED', 'CLOSED'].includes(String(b.status).toUpperCase())
        ? String(b.status).toUpperCase()
        : existing.status;

    if (nextStatus === 'PUBLISHED') {
      const qCountRow = await dbGet(
        `SELECT COUNT(*) as c FROM cbt_questions WHERE school_id = $1 AND cbt_exam_id = $2 AND (is_deleted = 0 OR is_deleted IS NULL)`,
        `SELECT COUNT(*) as c FROM cbt_questions WHERE school_id = ? AND cbt_exam_id = ? AND (is_deleted = 0 OR is_deleted IS NULL)`,
        [schoolId, examId]
      );
      if (Number(qCountRow?.c || 0) === 0) {
        return res.status(400).json({
          error: 'NO_QUESTIONS',
          message: 'Add at least one CBT question before publishing this exam to students.',
        });
      }
    }

    const durationMinutes =
      b.duration_minutes !== undefined
        ? Math.max(1, Math.min(300, Number(b.duration_minutes) || 30))
        : Number(existing.duration_minutes || 30);
    const passMarkPercent =
      b.pass_mark_percent !== undefined
        ? Math.max(0, Math.min(100, Number(b.pass_mark_percent)))
        : Number(existing.pass_mark_percent ?? 50);
    const maxAttempts =
      b.max_attempts !== undefined
        ? Math.max(1, Math.min(10, Number(b.max_attempts) || 1))
        : Number(existing.max_attempts || 1);

    await execWrite(
      `UPDATE cbt_exams
       SET title = $1,
           description = $2,
           instructions = $3,
           class_id = $4,
           class_name = $5,
           class_arm_id = $6,
           class_arm_name = $7,
           subject_id = $8,
           subject_name = $9,
           academic_session_id = $10,
           term_id = $11,
           linked_examination_id = $12,
           sync_score_target = $13,
           exam_mode = $14,
           duration_minutes = $15,
           pass_mark_percent = $16,
           max_attempts = $17,
           shuffle_questions = $18,
           shuffle_options = $19,
           show_result_immediately = $20,
           show_correct_answers = $21,
           access_code = $22,
           starts_at = $23,
           ends_at = $24,
           status = $25,
           curriculum_standard = $26,
           education_stage = $27,
           target_age_range = $28,
           difficulty_level = $29,
           topic_focus = $30,
           auto_sync_to_results = $31,
           rewards_enabled = $32,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $33 AND school_id = $34`,
      `UPDATE cbt_exams
       SET title = ?,
           description = ?,
           instructions = ?,
           class_id = ?,
           class_name = ?,
           class_arm_id = ?,
           class_arm_name = ?,
           subject_id = ?,
           subject_name = ?,
           academic_session_id = ?,
           term_id = ?,
           linked_examination_id = ?,
           sync_score_target = ?,
           exam_mode = ?,
           duration_minutes = ?,
           pass_mark_percent = ?,
           max_attempts = ?,
           shuffle_questions = ?,
           shuffle_options = ?,
           show_result_immediately = ?,
           show_correct_answers = ?,
           access_code = ?,
           starts_at = ?,
           ends_at = ?,
           status = ?,
           curriculum_standard = ?,
           education_stage = ?,
           target_age_range = ?,
           difficulty_level = ?,
           topic_focus = ?,
           auto_sync_to_results = ?,
           rewards_enabled = ?,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = ? AND school_id = ?`,
      [
        title,
        b.description !== undefined ? (b.description ? String(b.description).trim() : null) : existing.description,
        b.instructions !== undefined ? (b.instructions ? String(b.instructions).trim() : null) : existing.instructions,
        classId,
        className,
        classArmId,
        classArmName,
        subjectId,
        subjectName,
        b.academic_session_id !== undefined ? b.academic_session_id || null : existing.academic_session_id,
        b.term_id !== undefined ? b.term_id || null : existing.term_id,
        b.linked_examination_id !== undefined ? b.linked_examination_id || null : existing.linked_examination_id,
        b.sync_score_target !== undefined ? String(b.sync_score_target).toUpperCase() : existing.sync_score_target,
        b.exam_mode !== undefined ? String(b.exam_mode).toUpperCase() : existing.exam_mode,
        durationMinutes,
        passMarkPercent,
        maxAttempts,
        b.shuffle_questions !== undefined ? (b.shuffle_questions ? 1 : 0) : existing.shuffle_questions,
        b.shuffle_options !== undefined ? (b.shuffle_options ? 1 : 0) : existing.shuffle_options,
        b.show_result_immediately !== undefined ? (b.show_result_immediately ? 1 : 0) : existing.show_result_immediately,
        b.show_correct_answers !== undefined ? (b.show_correct_answers ? 1 : 0) : existing.show_correct_answers,
        b.access_code !== undefined ? (b.access_code ? String(b.access_code).trim().toUpperCase() : null) : existing.access_code,
        b.starts_at !== undefined ? b.starts_at || null : existing.starts_at,
        b.ends_at !== undefined ? b.ends_at || null : existing.ends_at,
        nextStatus,
        b.curriculum_standard !== undefined ? getCurriculumStandard(b.curriculum_standard).id : existing.curriculum_standard || 'NERDC_NATIONAL',
        b.education_stage !== undefined ? getEducationStage(b.education_stage).id : existing.education_stage || null,
        b.target_age_range !== undefined ? (b.target_age_range ? String(b.target_age_range).trim() : null) : existing.target_age_range || null,
        b.difficulty_level !== undefined ? String(b.difficulty_level).toUpperCase() : existing.difficulty_level || 'STANDARD',
        b.topic_focus !== undefined ? (b.topic_focus ? String(b.topic_focus).trim() : null) : existing.topic_focus || null,
        b.auto_sync_to_results !== undefined ? (b.auto_sync_to_results ? 1 : 0) : Number(existing.auto_sync_to_results || 0),
        b.rewards_enabled !== undefined ? (b.rewards_enabled ? 1 : 0) : Number(existing.rewards_enabled ?? 1),
        examId,
        schoolId,
      ]
    );

    const updated = await dbGet(
      `SELECT * FROM cbt_exams WHERE id = $1 AND school_id = $2`,
      `SELECT * FROM cbt_exams WHERE id = ? AND school_id = ?`,
      [examId, schoolId]
    );

    return res.json({ success: true, exam: updated });
  }
);

// DELETE /api/v1/cbt/exams/:id
cbtRouter.delete(
  '/exams/:id',
  requireAuth,
  requireTenant,
  requireRole(CBT_AUTHOR_ROLES),
  async (req: AuthenticatedRequest, res) => {
    const schoolId = req.targetSchoolId!;
    const examId = String(req.params.id || '');
    await execWrite(
      `UPDATE cbt_exams SET is_deleted = 1, updated_at = CURRENT_TIMESTAMP WHERE id = $1 AND school_id = $2`,
      `UPDATE cbt_exams SET is_deleted = 1, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND school_id = ?`,
      [examId, schoolId]
    );
    return res.json({ success: true });
  }
);

// ==============================================================================
// 2. QUESTION BANK AUTHORING & SMART BULK IMPORTER
// ==============================================================================

// GET /api/v1/cbt/exams/:id/questions
cbtRouter.get(
  '/exams/:id/questions',
  requireAuth,
  requireTenant,
  requireRole(CBT_AUTHOR_ROLES),
  async (req: AuthenticatedRequest, res) => {
    const schoolId = req.targetSchoolId!;
    const examId = String(req.params.id || '');
    const exam = await dbGet(
      `SELECT * FROM cbt_exams WHERE id = $1 AND school_id = $2 AND (is_deleted = 0 OR is_deleted IS NULL)`,
      `SELECT * FROM cbt_exams WHERE id = ? AND school_id = ? AND (is_deleted = 0 OR is_deleted IS NULL)`,
      [examId, schoolId]
    );
    if (!exam) {
      return res.status(404).json({ error: 'NOT_FOUND', message: 'CBT exam not found.' });
    }

    const questions = await dbAll(
      `SELECT * FROM cbt_questions
       WHERE school_id = $1 AND cbt_exam_id = $2 AND (is_deleted = 0 OR is_deleted IS NULL)
       ORDER BY question_order ASC, created_at ASC`,
      `SELECT * FROM cbt_questions
       WHERE school_id = ? AND cbt_exam_id = ? AND (is_deleted = 0 OR is_deleted IS NULL)
       ORDER BY question_order ASC, created_at ASC`,
      [schoolId, examId]
    );

    return res.json({
      success: true,
      exam,
      questions: questions.map((q: any) => ({
        ...q,
        question_order: Number(q.question_order || 1),
        marks: Number(q.marks || 1),
      })),
    });
  }
);

// POST /api/v1/cbt/exams/:id/questions
cbtRouter.post(
  '/exams/:id/questions',
  requireAuth,
  requireTenant,
  requireRole(CBT_AUTHOR_ROLES),
  async (req: AuthenticatedRequest, res) => {
    const schoolId = req.targetSchoolId!;
    const examId = String(req.params.id || '');
    const exam = await dbGet(
      `SELECT id FROM cbt_exams WHERE id = $1 AND school_id = $2 AND (is_deleted = 0 OR is_deleted IS NULL)`,
      `SELECT id FROM cbt_exams WHERE id = ? AND school_id = ? AND (is_deleted = 0 OR is_deleted IS NULL)`,
      [examId, schoolId]
    );
    if (!exam) {
      return res.status(404).json({ error: 'NOT_FOUND', message: 'CBT exam not found.' });
    }

    const b = req.body || {};
    const questionText = String(b.question_text || '').trim();
    const qType = ['MCQ', 'TRUE_FALSE', 'SHORT_ANSWER'].includes(String(b.question_type || 'MCQ').toUpperCase())
      ? String(b.question_type || 'MCQ').toUpperCase()
      : 'MCQ';
    const correctAnswer = String(b.correct_answer || '').trim();

    if (!questionText) {
      return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Question text is required.' });
    }
    if (!correctAnswer) {
      return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Correct answer is required.' });
    }

    const imgCheck = validateImageUrl(b.question_image_url);
    if (!imgCheck.ok) {
      return res.status(400).json({ error: 'VALIDATION_ERROR', message: imgCheck.message });
    }

    const maxOrderRow = await dbGet(
      `SELECT COALESCE(MAX(question_order), 0) as max_ord FROM cbt_questions WHERE school_id = $1 AND cbt_exam_id = $2 AND (is_deleted = 0 OR is_deleted IS NULL)`,
      `SELECT COALESCE(MAX(question_order), 0) as max_ord FROM cbt_questions WHERE school_id = ? AND cbt_exam_id = ? AND (is_deleted = 0 OR is_deleted IS NULL)`,
      [schoolId, examId]
    );
    const nextOrder = Number(maxOrderRow?.max_ord || 0) + 1;
    const marks = Math.max(0.5, Number(b.marks || 1) || 1);
    const id = newId('cbtq');

    const optA = qType === 'TRUE_FALSE' ? 'True' : b.option_a ? String(b.option_a).trim() : null;
    const optB = qType === 'TRUE_FALSE' ? 'False' : b.option_b ? String(b.option_b).trim() : null;
    const optC = qType === 'MCQ' && b.option_c ? String(b.option_c).trim() : null;
    const optD = qType === 'MCQ' && b.option_d ? String(b.option_d).trim() : null;
    const optE = qType === 'MCQ' && b.option_e ? String(b.option_e).trim() : null;
    const normCorrect = qType === 'SHORT_ANSWER' ? correctAnswer : correctAnswer.toUpperCase();

    const topicTag = b.topic_tag ? String(b.topic_tag).trim().slice(0, 120) : null;
    const cognitiveLevel = b.cognitive_level ? String(b.cognitive_level).trim().toUpperCase().slice(0, 32) : 'APPLICATION';

    await execWrite(
      `INSERT INTO cbt_questions (
        id, school_id, cbt_exam_id, question_order, question_type, question_text, question_image_url,
        option_a, option_b, option_c, option_d, option_e, correct_answer, explanation,
        topic_tag, cognitive_level, marks
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)`,
      `INSERT INTO cbt_questions (
        id, school_id, cbt_exam_id, question_order, question_type, question_text, question_image_url,
        option_a, option_b, option_c, option_d, option_e, correct_answer, explanation,
        topic_tag, cognitive_level, marks
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        schoolId,
        examId,
        nextOrder,
        qType,
        questionText,
        imgCheck.value,
        optA,
        optB,
        optC,
        optD,
        optE,
        normCorrect,
        b.explanation ? String(b.explanation).trim() : null,
        topicTag,
        cognitiveLevel,
        marks,
      ]
    );

    const totalMarks = await recalculateExamTotalMarks(schoolId, examId);
    const created = await dbGet(
      `SELECT * FROM cbt_questions WHERE id = $1`,
      `SELECT * FROM cbt_questions WHERE id = ?`,
      [id]
    );

    return res.status(201).json({ success: true, question: created, total_marks: totalMarks });
  }
);

// POST /api/v1/cbt/exams/:id/questions/bulk
cbtRouter.post(
  '/exams/:id/questions/bulk',
  requireAuth,
  requireTenant,
  requireRole(CBT_AUTHOR_ROLES),
  async (req: AuthenticatedRequest, res) => {
    const schoolId = req.targetSchoolId!;
    const examId = String(req.params.id || '');
    const exam = await dbGet(
      `SELECT id FROM cbt_exams WHERE id = $1 AND school_id = $2 AND (is_deleted = 0 OR is_deleted IS NULL)`,
      `SELECT id FROM cbt_exams WHERE id = ? AND school_id = ? AND (is_deleted = 0 OR is_deleted IS NULL)`,
      [examId, schoolId]
    );
    if (!exam) {
      return res.status(404).json({ error: 'NOT_FOUND', message: 'CBT exam not found.' });
    }

    let items: any[] = [];
    let parseErrors: string[] = [];

    if (Array.isArray(req.body?.questions) && req.body.questions.length > 0) {
      items = req.body.questions;
    } else if (typeof req.body?.raw_text === 'string' && req.body.raw_text.trim()) {
      const result = parseBulkQuestionsText(req.body.raw_text);
      items = result.parsed;
      parseErrors = result.errors;
    } else {
      return res.status(400).json({
        error: 'VALIDATION_ERROR',
        message: 'Provide raw_text (WAEC/JAMB format or CSV) or a questions array.',
      });
    }

    if (items.length === 0) {
      return res.status(400).json({
        error: 'PARSE_EMPTY',
        message: parseErrors[0] || 'No valid questions could be parsed. Ensure each question includes an Answer: line.',
        errors: parseErrors,
      });
    }

    const maxOrderRow = await dbGet(
      `SELECT COALESCE(MAX(question_order), 0) as max_ord FROM cbt_questions WHERE school_id = $1 AND cbt_exam_id = $2 AND (is_deleted = 0 OR is_deleted IS NULL)`,
      `SELECT COALESCE(MAX(question_order), 0) as max_ord FROM cbt_questions WHERE school_id = ? AND cbt_exam_id = ? AND (is_deleted = 0 OR is_deleted IS NULL)`,
      [schoolId, examId]
    );
    let nextOrder = Number(maxOrderRow?.max_ord || 0);
    let importedCount = 0;

    const preparedQuestions: Array<{
      id: string;
      order: number;
      qType: string;
      qText: string;
      optA: string | null;
      optB: string | null;
      optC: string | null;
      optD: string | null;
      optE: string | null;
      correct: string;
      explanation: string | null;
      marks: number;
    }> = [];

    for (const item of items) {
      const qText = String(item.question_text || '').trim();
      const correct = String(item.correct_answer || '').trim();
      if (!qText || !correct) {
        parseErrors.push('Skipped an entry missing question_text or correct_answer.');
        continue;
      }
      const qType = ['MCQ', 'TRUE_FALSE', 'SHORT_ANSWER'].includes(String(item.question_type || 'MCQ').toUpperCase())
        ? String(item.question_type || 'MCQ').toUpperCase()
        : 'MCQ';
      const marks = Math.max(0.5, Number(item.marks || 1) || 1);
      nextOrder++;
      preparedQuestions.push({
        id: newId('cbtq'),
        order: nextOrder,
        qType,
        qText,
        optA: qType === 'TRUE_FALSE' ? 'True' : item.option_a ? String(item.option_a).trim() : null,
        optB: qType === 'TRUE_FALSE' ? 'False' : item.option_b ? String(item.option_b).trim() : null,
        optC: qType === 'MCQ' && item.option_c ? String(item.option_c).trim() : null,
        optD: qType === 'MCQ' && item.option_d ? String(item.option_d).trim() : null,
        optE: qType === 'MCQ' && item.option_e ? String(item.option_e).trim() : null,
        correct: qType === 'SHORT_ANSWER' ? correct : correct.toUpperCase(),
        explanation: item.explanation ? String(item.explanation).trim() : null,
        marks,
      });
    }

    if (preparedQuestions.length > 0) {
      const pool = getPgPool();
      if (pool) {
        const CHUNK = 50;
        for (let i = 0; i < preparedQuestions.length; i += CHUNK) {
          const slice = preparedQuestions.slice(i, i + CHUNK);
          const valuesSql: string[] = [];
          const params: any[] = [];
          slice.forEach((q, idx) => {
            const base = idx * 14;
            valuesSql.push(
              `($${base + 1},$${base + 2},$${base + 3},$${base + 4},$${base + 5},$${base + 6},NULL,$${base + 7},$${base + 8},$${base + 9},$${base + 10},$${base + 11},$${base + 12},$${base + 13},$${base + 14})`
            );
            params.push(
              q.id, schoolId, examId, q.order, q.qType, q.qText,
              q.optA, q.optB, q.optC, q.optD, q.optE, q.correct, q.explanation, q.marks
            );
          });
          await queryPg(
            `INSERT INTO cbt_questions (
              id, school_id, cbt_exam_id, question_order, question_type, question_text, question_image_url,
              option_a, option_b, option_c, option_d, option_e, correct_answer, explanation, marks
            ) VALUES ${valuesSql.join(',')}`,
            params
          );
        }
      }

      try {
        const stmt = cacheDb.prepare(
          `INSERT INTO cbt_questions (
            id, school_id, cbt_exam_id, question_order, question_type, question_text, question_image_url,
            option_a, option_b, option_c, option_d, option_e, correct_answer, explanation, marks
          ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)`
        );
        cacheDb.exec('BEGIN TRANSACTION;');
        try {
          for (const q of preparedQuestions) {
            stmt.run(
              q.id, schoolId, examId, q.order, q.qType, q.qText,
              q.optA, q.optB, q.optC, q.optD, q.optE, q.correct, q.explanation, q.marks
            );
          }
          cacheDb.exec('COMMIT;');
        } catch (sqTxnErr) {
          try { cacheDb.exec('ROLLBACK;'); } catch {}
          throw sqTxnErr;
        }
      } catch (e) {
        if (!pool) throw e;
      }
      importedCount = preparedQuestions.length;
    }

    const totalMarks = await recalculateExamTotalMarks(schoolId, examId);
    const questions = await dbAll(
      `SELECT * FROM cbt_questions WHERE school_id = $1 AND cbt_exam_id = $2 AND (is_deleted = 0 OR is_deleted IS NULL) ORDER BY question_order ASC`,
      `SELECT * FROM cbt_questions WHERE school_id = ? AND cbt_exam_id = ? AND (is_deleted = 0 OR is_deleted IS NULL) ORDER BY question_order ASC`,
      [schoolId, examId]
    );

    return res.status(201).json({
      success: true,
      importedCount,
      skippedCount: parseErrors.length,
      errors: parseErrors,
      total_marks: totalMarks,
      questions,
    });
  }
);

// PUT /api/v1/cbt/exams/:id/questions/:qid
cbtRouter.put(
  '/exams/:id/questions/:qid',
  requireAuth,
  requireTenant,
  requireRole(CBT_AUTHOR_ROLES),
  async (req: AuthenticatedRequest, res) => {
    const schoolId = req.targetSchoolId!;
    const examId = String(req.params.id || '');
    const qid = String(req.params.qid || '');
    const existing = await dbGet(
      `SELECT * FROM cbt_questions WHERE id = $1 AND cbt_exam_id = $2 AND school_id = $3 AND (is_deleted = 0 OR is_deleted IS NULL)`,
      `SELECT * FROM cbt_questions WHERE id = ? AND cbt_exam_id = ? AND school_id = ? AND (is_deleted = 0 OR is_deleted IS NULL)`,
      [qid, examId, schoolId]
    );
    if (!existing) {
      return res.status(404).json({ error: 'NOT_FOUND', message: 'Question not found.' });
    }

    const b = req.body || {};
    const imgCheck: { ok: boolean; value: string | null; message?: string } =
      b.question_image_url !== undefined
        ? validateImageUrl(b.question_image_url)
        : { ok: true, value: existing.question_image_url };
    if (!imgCheck.ok) {
      return res.status(400).json({ error: 'VALIDATION_ERROR', message: imgCheck.message || 'Invalid image URL.' });
    }

    const qType =
      b.question_type !== undefined && ['MCQ', 'TRUE_FALSE', 'SHORT_ANSWER'].includes(String(b.question_type).toUpperCase())
        ? String(b.question_type).toUpperCase()
        : existing.question_type;
    const questionText = b.question_text !== undefined ? String(b.question_text).trim() : existing.question_text;
    const correctRaw = b.correct_answer !== undefined ? String(b.correct_answer).trim() : existing.correct_answer;
    const marks = b.marks !== undefined ? Math.max(0.5, Number(b.marks) || 1) : Number(existing.marks || 1);

    await execWrite(
      `UPDATE cbt_questions
       SET question_type = $1, question_text = $2, question_image_url = $3,
           option_a = $4, option_b = $5, option_c = $6, option_d = $7, option_e = $8,
           correct_answer = $9, explanation = $10, marks = $11, updated_at = CURRENT_TIMESTAMP
       WHERE id = $12 AND school_id = $13`,
      `UPDATE cbt_questions
       SET question_type = ?, question_text = ?, question_image_url = ?,
           option_a = ?, option_b = ?, option_c = ?, option_d = ?, option_e = ?,
           correct_answer = ?, explanation = ?, marks = ?, updated_at = CURRENT_TIMESTAMP
       WHERE id = ? AND school_id = ?`,
      [
        qType,
        questionText,
        imgCheck.value,
        qType === 'TRUE_FALSE' ? 'True' : b.option_a !== undefined ? (b.option_a ? String(b.option_a).trim() : null) : existing.option_a,
        qType === 'TRUE_FALSE' ? 'False' : b.option_b !== undefined ? (b.option_b ? String(b.option_b).trim() : null) : existing.option_b,
        qType === 'MCQ' ? (b.option_c !== undefined ? (b.option_c ? String(b.option_c).trim() : null) : existing.option_c) : null,
        qType === 'MCQ' ? (b.option_d !== undefined ? (b.option_d ? String(b.option_d).trim() : null) : existing.option_d) : null,
        qType === 'MCQ' ? (b.option_e !== undefined ? (b.option_e ? String(b.option_e).trim() : null) : existing.option_e) : null,
        qType === 'SHORT_ANSWER' ? correctRaw : correctRaw.toUpperCase(),
        b.explanation !== undefined ? (b.explanation ? String(b.explanation).trim() : null) : existing.explanation,
        marks,
        qid,
        schoolId,
      ]
    );

    const totalMarks = await recalculateExamTotalMarks(schoolId, examId);
    const updated = await dbGet(
      `SELECT * FROM cbt_questions WHERE id = $1`,
      `SELECT * FROM cbt_questions WHERE id = ?`,
      [qid]
    );
    return res.json({ success: true, question: updated, total_marks: totalMarks });
  }
);

// DELETE /api/v1/cbt/exams/:id/questions/:qid
cbtRouter.delete(
  '/exams/:id/questions/:qid',
  requireAuth,
  requireTenant,
  requireRole(CBT_AUTHOR_ROLES),
  async (req: AuthenticatedRequest, res) => {
    const schoolId = req.targetSchoolId!;
    const examId = String(req.params.id || '');
    const qid = String(req.params.qid || '');

    await execWrite(
      `UPDATE cbt_questions SET is_deleted = 1, updated_at = CURRENT_TIMESTAMP WHERE id = $1 AND cbt_exam_id = $2 AND school_id = $3`,
      `UPDATE cbt_questions SET is_deleted = 1, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND cbt_exam_id = ? AND school_id = ?`,
      [qid, examId, schoolId]
    );
    const totalMarks = await recalculateExamTotalMarks(schoolId, examId);
    return res.json({ success: true, total_marks: totalMarks });
  }
);

// ==============================================================================
// 3. LIVE RESULTS, QUESTION ANALYTICS, CSV EXPORT, RESET & REPORT CARD SYNC
// ==============================================================================

// GET /api/v1/cbt/exams/:id/results
cbtRouter.get(
  '/exams/:id/results',
  requireAuth,
  requireTenant,
  requireRole(CBT_AUTHOR_ROLES),
  async (req: AuthenticatedRequest, res) => {
    const schoolId = req.targetSchoolId!;
    const examId = String(req.params.id || '');

    const exam = await dbGet(
      `SELECT * FROM cbt_exams WHERE id = $1 AND school_id = $2 AND (is_deleted = 0 OR is_deleted IS NULL)`,
      `SELECT * FROM cbt_exams WHERE id = ? AND school_id = ? AND (is_deleted = 0 OR is_deleted IS NULL)`,
      [examId, schoolId]
    );
    if (!exam) {
      return res.status(404).json({ error: 'NOT_FOUND', message: 'CBT exam not found.' });
    }

    const attempts = await dbAll(
      `SELECT * FROM cbt_attempts
       WHERE school_id = $1 AND cbt_exam_id = $2 AND status != 'RESET'
       ORDER BY percentage DESC, time_spent_seconds ASC, created_at DESC`,
      `SELECT * FROM cbt_attempts
       WHERE school_id = ? AND cbt_exam_id = ? AND status != 'RESET'
       ORDER BY percentage DESC, time_spent_seconds ASC, created_at DESC`,
      [schoolId, examId]
    );

    const questions = await dbAll(
      `SELECT * FROM cbt_questions
       WHERE school_id = $1 AND cbt_exam_id = $2 AND (is_deleted = 0 OR is_deleted IS NULL)
       ORDER BY question_order ASC`,
      `SELECT * FROM cbt_questions
       WHERE school_id = ? AND cbt_exam_id = ? AND (is_deleted = 0 OR is_deleted IS NULL)
       ORDER BY question_order ASC`,
      [schoolId, examId]
    );

    const completed = attempts.filter((a: any) => a.status === 'SUBMITTED' || a.status === 'AUTO_SUBMITTED');
    const inProgress = attempts.filter((a: any) => a.status === 'IN_PROGRESS');
    const passedCount = completed.filter((a: any) => Number(a.passed) === 1).length;
    const avgPercentage =
      completed.length > 0
        ? Math.round((completed.reduce((s: number, a: any) => s + Number(a.percentage || 0), 0) / completed.length) * 10) / 10
        : 0;
    const highestPercentage = completed.length > 0 ? Math.max(...completed.map((a: any) => Number(a.percentage || 0))) : 0;
    const lowestPercentage = completed.length > 0 ? Math.min(...completed.map((a: any) => Number(a.percentage || 0))) : 0;

    // Question-level accuracy analytics across all submitted attempts
    const questionAnalytics = questions.map((q: any, idx: number) => {
      let totalAnswered = 0;
      let totalCorrect = 0;
      for (const att of completed) {
        const ansMap = safeParseJson<Record<string, StoredAnswerEntry>>(att.answers_json, {});
        const sel = ansMap[q.id]?.selected;
        if (sel && String(sel).trim()) {
          totalAnswered++;
          if (evaluateQuestionCorrectness(q, sel)) {
            totalCorrect++;
          }
        }
      }
      const accuracyPercent = completed.length > 0 ? Math.round((totalCorrect / completed.length) * 1000) / 10 : 0;
      return {
        question_id: q.id,
        question_number: idx + 1,
        question_text: q.question_text,
        question_type: q.question_type,
        correct_answer: q.correct_answer,
        marks: Number(q.marks || 1),
        answered_count: totalAnswered,
        correct_count: totalCorrect,
        accuracy_percent: accuracyPercent,
      };
    });

    return res.json({
      success: true,
      exam,
      summary: {
        total_attempts: attempts.length,
        completed_count: completed.length,
        in_progress_count: inProgress.length,
        passed_count: passedCount,
        pass_rate_percent: completed.length > 0 ? Math.round((passedCount / completed.length) * 1000) / 10 : 0,
        average_percentage: avgPercentage,
        highest_percentage: highestPercentage,
        lowest_percentage: lowestPercentage,
      },
      attempts: attempts.map((a: any) => ({
        id: a.id,
        student_id: a.student_id,
        student_name: a.student_name,
        admission_number: a.admission_number,
        class_name: a.class_name,
        attempt_number: Number(a.attempt_number || 1),
        status: a.status,
        started_at: a.started_at,
        submitted_at: a.submitted_at,
        time_spent_seconds: Number(a.time_spent_seconds || 0),
        total_questions: Number(a.total_questions || 0),
        answered_count: Number(a.answered_count || 0),
        correct_count: Number(a.correct_count || 0),
        wrong_count: Number(a.wrong_count || 0),
        score_obtained: Number(a.score_obtained || 0),
        max_score: Number(a.max_score || 0),
        percentage: Number(a.percentage || 0),
        grade: a.grade || null,
        passed: Number(a.passed || 0) === 1,
        tab_switch_count: Number(a.tab_switch_count || 0),
        synced_to_report_card: Number(a.synced_to_report_card || 0) === 1,
        synced_at: a.synced_at || null,
        xp_earned: Number(a.xp_earned || 0),
        reward_tier: a.reward_tier || null,
        reward_badge_label: a.reward_badge_label || null,
        reward_stars: Number(a.reward_stars || 0),
        certificate_code: a.certificate_code || null,
      })),
      questionAnalytics,
    });
  }
);

// GET /api/v1/cbt/exams/:id/results/export
cbtRouter.get(
  '/exams/:id/results/export',
  requireAuth,
  requireTenant,
  requireRole(CBT_AUTHOR_ROLES),
  async (req: AuthenticatedRequest, res) => {
    const schoolId = req.targetSchoolId!;
    const examId = String(req.params.id || '');
    const exam = await dbGet(
      `SELECT title, subject_name, class_name FROM cbt_exams WHERE id = $1 AND school_id = $2`,
      `SELECT title, subject_name, class_name FROM cbt_exams WHERE id = ? AND school_id = ?`,
      [examId, schoolId]
    );
    if (!exam) {
      return res.status(404).json({ error: 'NOT_FOUND', message: 'CBT exam not found.' });
    }

    const attempts = await dbAll(
      `SELECT * FROM cbt_attempts
       WHERE school_id = $1 AND cbt_exam_id = $2 AND status IN ('SUBMITTED', 'AUTO_SUBMITTED')
       ORDER BY percentage DESC, student_name ASC`,
      `SELECT * FROM cbt_attempts
       WHERE school_id = ? AND cbt_exam_id = ? AND status IN ('SUBMITTED', 'AUTO_SUBMITTED')
       ORDER BY percentage DESC, student_name ASC`,
      [schoolId, examId]
    );

    const headers = [
      'Student Name',
      'Admission Number',
      'Class',
      'Status',
      'Score Obtained',
      'Max Score',
      'Percentage (%)',
      'Grade',
      'Result',
      'Correct',
      'Wrong',
      'Time Spent (sec)',
      'Tab Switches',
      'Submitted At',
    ];
    const rows = [headers.join(',')];
    for (const a of attempts) {
      rows.push(
        [
          sanitizeCsvCell(a.student_name || ''),
          sanitizeCsvCell(a.admission_number || ''),
          sanitizeCsvCell(a.class_name || ''),
          sanitizeCsvCell(a.status || ''),
          sanitizeCsvCell(a.score_obtained ?? 0),
          sanitizeCsvCell(a.max_score ?? 0),
          sanitizeCsvCell(a.percentage ?? 0),
          sanitizeCsvCell(a.grade || ''),
          sanitizeCsvCell(Number(a.passed) === 1 ? 'PASSED' : 'FAILED'),
          sanitizeCsvCell(a.correct_count ?? 0),
          sanitizeCsvCell(a.wrong_count ?? 0),
          sanitizeCsvCell(a.time_spent_seconds ?? 0),
          sanitizeCsvCell(a.tab_switch_count ?? 0),
          sanitizeCsvCell(a.submitted_at || ''),
        ].join(',')
      );
    }

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="cbt_results_${examId}.csv"`);
    return res.send(rows.join('\n'));
  }
);

// POST /api/v1/cbt/exams/:id/sync-scores
// Maps each student's best submitted CBT attempt score into student_scores (CA or Exam column)
cbtRouter.post(
  '/exams/:id/sync-scores',
  requireAuth,
  requireTenant,
  requireRole(CBT_AUTHOR_ROLES),
  async (req: AuthenticatedRequest, res) => {
    const schoolId = req.targetSchoolId!;
    const examId = String(req.params.id || '');
    const examinationId = String(req.body?.examination_id || '').trim();
    const subjectIdInput = String(req.body?.subject_id || '').trim();
    const target = String(req.body?.target || 'EXAM').toUpperCase() === 'CA' ? 'CA' : 'EXAM';

    const cbtExam = await dbGet(
      `SELECT * FROM cbt_exams WHERE id = $1 AND school_id = $2 AND (is_deleted = 0 OR is_deleted IS NULL)`,
      `SELECT * FROM cbt_exams WHERE id = ? AND school_id = ? AND (is_deleted = 0 OR is_deleted IS NULL)`,
      [examId, schoolId]
    );
    if (!cbtExam) {
      return res.status(404).json({ error: 'NOT_FOUND', message: 'CBT exam not found.' });
    }

    const effectiveExamId = examinationId || cbtExam.linked_examination_id;
    if (!effectiveExamId) {
      return res.status(400).json({
        error: 'VALIDATION_ERROR',
        message: 'Select a target Report Card Examination to sync CBT scores into.',
      });
    }

    const targetExam = await dbGet(
      `SELECT * FROM examinations WHERE id = $1 AND school_id = $2 AND (is_deleted = 0 OR is_deleted IS NULL)`,
      `SELECT * FROM examinations WHERE id = ? AND school_id = ? AND (is_deleted = 0 OR is_deleted IS NULL)`,
      [effectiveExamId, schoolId]
    );
    if (!targetExam) {
      return res.status(404).json({ error: 'EXAM_NOT_FOUND', message: 'Target examination does not exist for this school.' });
    }

    // Resolve subject_id: explicit input > cbtExam.subject_id > match by subject_name
    let effectiveSubjectId = subjectIdInput || cbtExam.subject_id || null;
    if (!effectiveSubjectId) {
      const matchedSubject = await dbGet(
        `SELECT id FROM subjects WHERE school_id = $1 AND LOWER(name) = LOWER($2) AND (is_deleted = 0 OR is_deleted IS NULL) LIMIT 1`,
        `SELECT id FROM subjects WHERE school_id = ? AND LOWER(name) = LOWER(?) AND (is_deleted = 0 OR is_deleted IS NULL) LIMIT 1`,
        [schoolId, cbtExam.subject_name]
      );
      if (matchedSubject) effectiveSubjectId = matchedSubject.id;
    }
    if (!effectiveSubjectId) {
      return res.status(400).json({
        error: 'SUBJECT_REQUIRED',
        message: `Select a matching subject from your school's Subject Catalog for "${cbtExam.subject_name}".`,
      });
    }

    const academicSettings = await getSchoolAcademicSettings(schoolId);
    const caMax = Number(academicSettings.ca_max_score || 40);
    const examMax = Number(academicSettings.exam_max_score || 60);
    const targetMax = target === 'CA' ? caMax : examMax;

    const attempts = await dbAll(
      `SELECT * FROM cbt_attempts
       WHERE school_id = $1 AND cbt_exam_id = $2 AND status IN ('SUBMITTED', 'AUTO_SUBMITTED')
       ORDER BY percentage DESC, submitted_at DESC`,
      `SELECT * FROM cbt_attempts
       WHERE school_id = ? AND cbt_exam_id = ? AND status IN ('SUBMITTED', 'AUTO_SUBMITTED')
       ORDER BY percentage DESC, submitted_at DESC`,
      [schoolId, examId]
    );

    if (attempts.length === 0) {
      return res.status(400).json({
        error: 'NO_COMPLETED_ATTEMPTS',
        message: 'No completed student CBT submissions exist yet to sync.',
      });
    }

    // Pick best attempt per student
    const bestByStudent = new Map<string, any>();
    for (const att of attempts) {
      if (!bestByStudent.has(att.student_id)) {
        bestByStudent.set(att.student_id, att);
      }
    }

    let syncedCount = 0;
    const syncedAt = new Date().toISOString();

    for (const [studentId, att] of bestByStudent.entries()) {
      const pct = Math.max(0, Math.min(100, Number(att.percentage || 0)));
      const scaledScore = Math.round((pct / 100) * targetMax * 100) / 100;

      const existingScore = await dbGet(
        `SELECT * FROM student_scores
         WHERE school_id = $1 AND examination_id = $2 AND student_id = $3 AND subject_id = $4 LIMIT 1`,
        `SELECT * FROM student_scores
         WHERE school_id = ? AND examination_id = ? AND student_id = ? AND subject_id = ? LIMIT 1`,
        [schoolId, targetExam.id, studentId, effectiveSubjectId]
      );

      const nextCa = target === 'CA' ? scaledScore : existingScore?.ca_score !== null && existingScore?.ca_score !== undefined ? Number(existingScore.ca_score) : 0;
      const nextExam = target === 'EXAM' ? scaledScore : existingScore?.exam_score !== null && existingScore?.exam_score !== undefined ? Number(existingScore.exam_score) : 0;
      const nextTotal = Math.round((nextCa + nextExam) * 100) / 100;
      const gradeBand = computeGrade(nextTotal, caMax + examMax, academicSettings.grading_scale);

      if (existingScore) {
        await execWrite(
          `UPDATE student_scores
           SET ca_score = $1, exam_score = $2, total_score = $3, grade = $4, grade_remark = $5,
               updated_by = $6, updated_at = CURRENT_TIMESTAMP
           WHERE id = $7 AND school_id = $8`,
          `UPDATE student_scores
           SET ca_score = ?, exam_score = ?, total_score = ?, grade = ?, grade_remark = ?,
               updated_by = ?, updated_at = CURRENT_TIMESTAMP
           WHERE id = ? AND school_id = ?`,
          [nextCa, nextExam, nextTotal, gradeBand.grade, gradeBand.remark, req.user?.id || null, existingScore.id, schoolId]
        );
      } else {
        const scoreId = newId('scr');
        await execWrite(
          `INSERT INTO student_scores (
            id, school_id, examination_id, student_id, class_id, subject_id,
            academic_session_id, term_id, ca_score, exam_score, total_score,
            grade, grade_remark, status, entered_by, updated_by
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'APPROVED', $14, $15)`,
          `INSERT INTO student_scores (
            id, school_id, examination_id, student_id, class_id, subject_id,
            academic_session_id, term_id, ca_score, exam_score, total_score,
            grade, grade_remark, status, entered_by, updated_by
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'APPROVED', ?, ?)`,
          [
            scoreId,
            schoolId,
            targetExam.id,
            studentId,
            att.class_id || targetExam.class_id || null,
            effectiveSubjectId,
            targetExam.academic_session_id || null,
            targetExam.term_id || null,
            nextCa,
            nextExam,
            nextTotal,
            gradeBand.grade,
            gradeBand.remark,
            req.user?.id || null,
            req.user?.id || null,
          ]
        );
      }

      await execWrite(
        `UPDATE cbt_attempts SET synced_to_report_card = 1, synced_at = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 AND school_id = $3`,
        `UPDATE cbt_attempts SET synced_to_report_card = 1, synced_at = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND school_id = ?`,
        [syncedAt, att.id, schoolId]
      );
      syncedCount++;
    }

    // Persist linked examination metadata on the CBT exam for transparency
    await execWrite(
      `UPDATE cbt_exams SET linked_examination_id = $1, subject_id = $2, sync_score_target = $3, updated_at = CURRENT_TIMESTAMP WHERE id = $4 AND school_id = $5`,
      `UPDATE cbt_exams SET linked_examination_id = ?, subject_id = ?, sync_score_target = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND school_id = ?`,
      [targetExam.id, effectiveSubjectId, target, examId, schoolId]
    );

    logAudit({
      schoolId,
      actorId: req.user?.id || null,
      actorEmail: req.user?.email || null,
      action: 'SYNC_CBT_SCORES_TO_REPORT_CARD',
      entity: 'cbt_exams',
      entityId: examId,
      metadata: { examinationId: targetExam.id, subjectId: effectiveSubjectId, target, syncedCount, targetMax },
      ipAddress: req.ip,
    });

    return res.json({
      success: true,
      syncedCount,
      target,
      targetMax,
      examinationTitle: targetExam.title,
      message: `Synced ${syncedCount} student CBT score(s) into "${targetExam.title}" (${target} column, scaled to /${targetMax}).`,
    });
  }
);

// POST /api/v1/cbt/attempts/:attemptId/reset (Admin only)
cbtRouter.post(
  '/attempts/:attemptId/reset',
  requireAuth,
  requireTenant,
  requireRole(ADMIN_ONLY_ROLES),
  async (req: AuthenticatedRequest, res) => {
    const schoolId = req.targetSchoolId!;
    const attemptId = String(req.params.attemptId || '');
    const attempt = await dbGet(
      `SELECT id, cbt_exam_id, student_name FROM cbt_attempts WHERE id = $1 AND school_id = $2`,
      `SELECT id, cbt_exam_id, student_name FROM cbt_attempts WHERE id = ? AND school_id = ?`,
      [attemptId, schoolId]
    );
    if (!attempt) {
      return res.status(404).json({ error: 'NOT_FOUND', message: 'Attempt not found.' });
    }

    await execWrite(
      `UPDATE cbt_attempts SET status = 'RESET', updated_at = CURRENT_TIMESTAMP WHERE id = $1 AND school_id = $2`,
      `UPDATE cbt_attempts SET status = 'RESET', updated_at = CURRENT_TIMESTAMP WHERE id = ? AND school_id = ?`,
      [attemptId, schoolId]
    );

    logAudit({
      schoolId,
      actorId: req.user?.id || null,
      actorEmail: req.user?.email || null,
      action: 'RESET_CBT_ATTEMPT',
      entity: 'cbt_attempts',
      entityId: attemptId,
      metadata: { studentName: attempt.student_name, examId: attempt.cbt_exam_id },
      ipAddress: req.ip,
    });

    return res.json({ success: true, message: `Attempt reset for ${attempt.student_name}. They may now retake the CBT exam.` });
  }
);

// ==============================================================================
// 4. STUDENT CBT EXAM HALL (STRICT CLASS ISOLATION & ZERO ANSWER LEAKAGE)
// ==============================================================================

// GET /api/v1/cbt/student/exams
cbtRouter.get(
  '/student/exams',
  requireAuth,
  requireTenant,
  requireRole(['STUDENT', ...ADMIN_ONLY_ROLES]),
  async (req: AuthenticatedRequest, res) => {
    const schoolId = req.targetSchoolId!;
    const student = await getStudentForUser(schoolId, req.user!.id);
    if (!student) {
      return res.status(404).json({ error: 'STUDENT_PROFILE_NOT_FOUND', message: 'Student profile not linked.' });
    }

    const publishedExams = await dbAll(
      `SELECT e.*,
              (SELECT COUNT(*) FROM cbt_questions q WHERE q.cbt_exam_id = e.id AND (q.is_deleted = 0 OR q.is_deleted IS NULL)) as question_count
       FROM cbt_exams e
       WHERE e.school_id = $1 AND e.status = 'PUBLISHED' AND (e.is_deleted = 0 OR e.is_deleted IS NULL)
       ORDER BY e.created_at DESC`,
      `SELECT e.*,
              (SELECT COUNT(*) FROM cbt_questions q WHERE q.cbt_exam_id = e.id AND (q.is_deleted = 0 OR q.is_deleted IS NULL)) as question_count
       FROM cbt_exams e
       WHERE e.school_id = ? AND e.status = 'PUBLISHED' AND (e.is_deleted = 0 OR e.is_deleted IS NULL)
       ORDER BY e.created_at DESC`,
      [schoolId]
    );

    const eligibleExams = publishedExams.filter((e: any) => isStudentEligibleForExam(e, student));

    const studentAttempts = await dbAll(
      `SELECT * FROM cbt_attempts
       WHERE school_id = $1 AND student_id = $2 AND status != 'RESET'
       ORDER BY created_at DESC`,
      `SELECT * FROM cbt_attempts
       WHERE school_id = ? AND student_id = ? AND status != 'RESET'
       ORDER BY created_at DESC`,
      [schoolId, student.id]
    );

    const attemptsByExam = new Map<string, any[]>();
    for (const att of studentAttempts) {
      const list = attemptsByExam.get(att.cbt_exam_id) || [];
      list.push(att);
      attemptsByExam.set(att.cbt_exam_id, list);
    }

    const nowMs = Date.now();
    const examsPayload = eligibleExams.map((e: any) => {
      const myAttempts = attemptsByExam.get(e.id) || [];
      const activeAttempt = myAttempts.find((a) => a.status === 'IN_PROGRESS') || null;
      const submittedAttempts = myAttempts.filter((a) => a.status === 'SUBMITTED' || a.status === 'AUTO_SUBMITTED');
      const bestAttempt = submittedAttempts.length
        ? [...submittedAttempts].sort((a, b) => Number(b.percentage || 0) - Number(a.percentage || 0))[0]
        : null;

      const startsMs = e.starts_at ? new Date(e.starts_at).getTime() : null;
      const endsMs = e.ends_at ? new Date(e.ends_at).getTime() : null;
      const notYetOpen = startsMs !== null && !Number.isNaN(startsMs) && nowMs < startsMs;
      const windowClosed = endsMs !== null && !Number.isNaN(endsMs) && nowMs > endsMs;
      const attemptsUsed = myAttempts.length;
      const maxAttempts = Number(e.max_attempts || 1);
      const canStart = Boolean(activeAttempt) || (!notYetOpen && !windowClosed && attemptsUsed < maxAttempts && Number(e.question_count || 0) > 0);

      return {
        id: e.id,
        title: e.title,
        description: e.description || null,
        instructions: e.instructions || null,
        subject_name: e.subject_name,
        class_id: e.class_id || null,
        class_name: e.class_name || 'All Classes',
        exam_mode: e.exam_mode,
        duration_minutes: Number(e.duration_minutes || 30),
        total_marks: Number(e.total_marks || 0),
        pass_mark_percent: Number(e.pass_mark_percent ?? 50),
        question_count: Number(e.question_count || 0),
        max_attempts: maxAttempts,
        attempts_used: attemptsUsed,
        requires_access_code: Boolean(e.access_code && String(e.access_code).trim().length > 0),
        starts_at: e.starts_at || null,
        ends_at: e.ends_at || null,
        show_result_immediately: Number(e.show_result_immediately ?? 1) === 1,
        show_correct_answers: Number(e.show_correct_answers ?? 1) === 1,
        not_yet_open: notYetOpen,
        window_closed: windowClosed,
        can_start: canStart,
        active_attempt_id: activeAttempt?.id || null,
        curriculum_standard: e.curriculum_standard || 'NERDC_NATIONAL',
        education_stage: e.education_stage || null,
        target_age_range: e.target_age_range || null,
        difficulty_level: e.difficulty_level || 'STANDARD',
        is_ai_generated: Number(e.is_ai_generated || 0) === 1,
        auto_sync_to_results: Number(e.auto_sync_to_results || 0) === 1,
        rewards_enabled: Number(e.rewards_enabled ?? 1) === 1,
        latest_submitted_attempt: bestAttempt
          ? {
              id: bestAttempt.id,
              status: bestAttempt.status,
              submitted_at: bestAttempt.submitted_at,
              score_obtained: Number(e.show_result_immediately ?? 1) === 1 ? Number(bestAttempt.score_obtained || 0) : null,
              max_score: Number(e.show_result_immediately ?? 1) === 1 ? Number(bestAttempt.max_score || 0) : null,
              percentage: Number(e.show_result_immediately ?? 1) === 1 ? Number(bestAttempt.percentage || 0) : null,
              grade: Number(e.show_result_immediately ?? 1) === 1 ? bestAttempt.grade : null,
              passed: Number(e.show_result_immediately ?? 1) === 1 ? Number(bestAttempt.passed) === 1 : null,
              xp_earned: Number(e.show_result_immediately ?? 1) === 1 ? Number(bestAttempt.xp_earned || 0) : null,
              reward_badge_label: Number(e.show_result_immediately ?? 1) === 1 ? bestAttempt.reward_badge_label || null : null,
              reward_stars: Number(e.show_result_immediately ?? 1) === 1 ? Number(bestAttempt.reward_stars || 0) : null,
              certificate_code: Number(e.show_result_immediately ?? 1) === 1 ? bestAttempt.certificate_code || null : null,
              synced_to_report_card: Number(bestAttempt.synced_to_report_card || 0) === 1,
            }
          : null,
      };
    });

    // Completed history across all exams the student has taken
    const examTitleMap = new Map<string, any>();
    for (const e of publishedExams) examTitleMap.set(e.id, e);
    const allCompleted = await dbAll(
      `SELECT a.*, e.title as exam_title, e.subject_name, e.show_result_immediately, e.show_correct_answers,
              e.curriculum_standard, e.auto_sync_to_results
       FROM cbt_attempts a
       JOIN cbt_exams e ON a.cbt_exam_id = e.id
       WHERE a.school_id = $1 AND a.student_id = $2 AND a.status IN ('SUBMITTED', 'AUTO_SUBMITTED')
       ORDER BY a.submitted_at DESC, a.created_at DESC`,
      `SELECT a.*, e.title as exam_title, e.subject_name, e.show_result_immediately, e.show_correct_answers,
              e.curriculum_standard, e.auto_sync_to_results
       FROM cbt_attempts a
       JOIN cbt_exams e ON a.cbt_exam_id = e.id
       WHERE a.school_id = ? AND a.student_id = ? AND a.status IN ('SUBMITTED', 'AUTO_SUBMITTED')
       ORDER BY a.submitted_at DESC, a.created_at DESC`,
      [schoolId, student.id]
    );

    const history = allCompleted.map((a: any) => {
      const canSeeScore = Number(a.show_result_immediately ?? 1) === 1;
      return {
        id: a.id,
        cbt_exam_id: a.cbt_exam_id,
        exam_title: a.exam_title,
        subject_name: a.subject_name,
        curriculum_standard: a.curriculum_standard || 'NERDC_NATIONAL',
        status: a.status,
        submitted_at: a.submitted_at,
        time_spent_seconds: Number(a.time_spent_seconds || 0),
        total_questions: Number(a.total_questions || 0),
        answered_count: Number(a.answered_count || 0),
        score_obtained: canSeeScore ? Number(a.score_obtained || 0) : null,
        max_score: canSeeScore ? Number(a.max_score || 0) : null,
        percentage: canSeeScore ? Number(a.percentage || 0) : null,
        grade: canSeeScore ? a.grade : null,
        international_band: canSeeScore ? computeInternationalBand(Number(a.percentage || 0)) : null,
        passed: canSeeScore ? Number(a.passed) === 1 : null,
        xp_earned: canSeeScore ? Number(a.xp_earned || 0) : null,
        reward_tier: canSeeScore ? a.reward_tier || null : null,
        reward_badge_label: canSeeScore ? a.reward_badge_label || null : null,
        reward_stars: canSeeScore ? Number(a.reward_stars || 0) : null,
        certificate_code: canSeeScore ? a.certificate_code || null : null,
        synced_to_report_card: Number(a.synced_to_report_card || 0) === 1,
        can_review: canSeeScore && Number(a.show_correct_answers ?? 1) === 1,
        result_withheld: !canSeeScore,
      };
    });

    return res.json({
      success: true,
      student: {
        id: student.id,
        full_name: student.full_name,
        admission_number: student.admission_number,
        class_id: student.class_id,
        class_name: student.resolved_class_name || student.class_name || null,
      },
      exams: examsPayload,
      history,
    });
  }
);

// POST /api/v1/cbt/student/exams/:examId/start
cbtRouter.post(
  '/student/exams/:examId/start',
  requireAuth,
  requireTenant,
  requireRole(['STUDENT']),
  async (req: AuthenticatedRequest, res) => {
    const schoolId = req.targetSchoolId!;
    const examId = String(req.params.examId || '');
    const student = await getStudentForUser(schoolId, req.user!.id);
    if (!student) {
      return res.status(404).json({ error: 'STUDENT_PROFILE_NOT_FOUND', message: 'Student profile not found.' });
    }

    const exam = await dbGet(
      `SELECT * FROM cbt_exams WHERE id = $1 AND school_id = $2 AND (is_deleted = 0 OR is_deleted IS NULL)`,
      `SELECT * FROM cbt_exams WHERE id = ? AND school_id = ? AND (is_deleted = 0 OR is_deleted IS NULL)`,
      [examId, schoolId]
    );
    if (!exam || exam.status !== 'PUBLISHED') {
      return res.status(404).json({ error: 'EXAM_UNAVAILABLE', message: 'This CBT exam is not currently published.' });
    }

    if (!isStudentEligibleForExam(exam, student)) {
      return res.status(403).json({
        error: 'CLASS_NOT_ELIGIBLE',
        message: `This CBT exam is restricted to ${exam.class_name || 'another class'}.`,
      });
    }

    const questions = await dbAll(
      `SELECT * FROM cbt_questions
       WHERE school_id = $1 AND cbt_exam_id = $2 AND (is_deleted = 0 OR is_deleted IS NULL)
       ORDER BY question_order ASC, created_at ASC`,
      `SELECT * FROM cbt_questions
       WHERE school_id = ? AND cbt_exam_id = ? AND (is_deleted = 0 OR is_deleted IS NULL)
       ORDER BY question_order ASC, created_at ASC`,
      [schoolId, examId]
    );

    if (questions.length === 0) {
      return res.status(400).json({ error: 'EMPTY_EXAM', message: 'This exam has no questions configured yet.' });
    }

    // Check for an existing IN_PROGRESS attempt to seamlessly resume after refresh or power loss
    const activeAttempt = await dbGet(
      `SELECT * FROM cbt_attempts
       WHERE school_id = $1 AND cbt_exam_id = $2 AND student_id = $3 AND status = 'IN_PROGRESS'
       ORDER BY created_at DESC LIMIT 1`,
      `SELECT * FROM cbt_attempts
       WHERE school_id = ? AND cbt_exam_id = ? AND student_id = ? AND status = 'IN_PROGRESS'
       ORDER BY created_at DESC LIMIT 1`,
      [schoolId, examId, student.id]
    );

    const nowMs = Date.now();

    if (activeAttempt) {
      const expiresMs = new Date(activeAttempt.expires_at).getTime();
      if (!Number.isNaN(expiresMs) && nowMs >= expiresMs) {
        const answersMap = safeParseJson<Record<string, StoredAnswerEntry>>(activeAttempt.answers_json, {});
        const { updated } = await finalizeAttemptInDb(schoolId, exam, activeAttempt, answersMap, 'AUTO_SUBMITTED');
        return res.json({
          success: true,
          auto_submitted: true,
          message: 'Your previous exam timer expired and your saved answers were automatically submitted.',
          attempt: {
            id: updated.id,
            status: updated.status,
            score_obtained: Number(exam.show_result_immediately ?? 1) === 1 ? Number(updated.score_obtained) : null,
            max_score: Number(exam.show_result_immediately ?? 1) === 1 ? Number(updated.max_score) : null,
            percentage: Number(exam.show_result_immediately ?? 1) === 1 ? Number(updated.percentage) : null,
            grade: Number(exam.show_result_immediately ?? 1) === 1 ? updated.grade : null,
          },
        });
      }

      const storedOrder = safeParseJson<string[]>(activeAttempt.question_order_json, []);
      const qById = new Map(questions.map((q: any) => [q.id, q]));
      const orderedQuestions =
        storedOrder.length > 0
          ? storedOrder.map((id) => qById.get(id)).filter(Boolean)
          : questions;
      // Append any newly added questions not in storedOrder
      for (const q of questions) {
        if (!orderedQuestions.some((oq: any) => oq.id === q.id)) orderedQuestions.push(q);
      }

      const remainingSeconds = Math.max(1, Math.floor((expiresMs - nowMs) / 1000));
      return res.json({
        success: true,
        resumed: true,
        server_now: new Date(nowMs).toISOString(),
        remaining_seconds: remainingSeconds,
        exam: {
          id: exam.id,
          title: exam.title,
          subject_name: exam.subject_name,
          class_name: exam.class_name || 'All Classes',
          instructions: exam.instructions || null,
          duration_minutes: Number(exam.duration_minutes || 30),
          total_marks: Number(exam.total_marks || 0),
          show_result_immediately: Number(exam.show_result_immediately ?? 1) === 1,
          show_correct_answers: Number(exam.show_correct_answers ?? 1) === 1,
        },
        attempt: {
          id: activeAttempt.id,
          status: activeAttempt.status,
          started_at: activeAttempt.started_at,
          expires_at: activeAttempt.expires_at,
          tab_switch_count: Number(activeAttempt.tab_switch_count || 0),
          answers: safeParseJson<Record<string, StoredAnswerEntry>>(activeAttempt.answers_json, {}),
        },
        questions: orderedQuestions.map(sanitizeQuestionForStudent),
      });
    }

    // Starting a fresh attempt — check schedule window, PIN code, and max attempts
    if (exam.starts_at && nowMs < new Date(exam.starts_at).getTime()) {
      return res.status(403).json({ error: 'NOT_YET_OPEN', message: 'This CBT exam has not opened yet.' });
    }
    if (exam.ends_at && nowMs > new Date(exam.ends_at).getTime()) {
      return res.status(403).json({ error: 'WINDOW_CLOSED', message: 'The examination window for this CBT exam has closed.' });
    }

    if (exam.access_code && String(exam.access_code).trim()) {
      const providedCode = String(req.body?.access_code || '').trim().toUpperCase();
      if (!providedCode || providedCode !== String(exam.access_code).trim().toUpperCase()) {
        return res.status(403).json({
          error: 'INVALID_ACCESS_CODE',
          message: 'Invalid exam access PIN. Please ask your invigilator or teacher for the correct code.',
        });
      }
    }

    const priorCountRow = await dbGet(
      `SELECT COUNT(*) as c FROM cbt_attempts
       WHERE school_id = $1 AND cbt_exam_id = $2 AND student_id = $3 AND status != 'RESET'`,
      `SELECT COUNT(*) as c FROM cbt_attempts
       WHERE school_id = ? AND cbt_exam_id = ? AND student_id = ? AND status != 'RESET'`,
      [schoolId, examId, student.id]
    );
    const priorCount = Number(priorCountRow?.c || 0);
    if (priorCount >= Number(exam.max_attempts || 1)) {
      return res.status(403).json({
        error: 'MAX_ATTEMPTS_REACHED',
        message: 'You have already completed the maximum allowed attempt(s) for this CBT exam.',
      });
    }

    const orderedQuestions = Number(exam.shuffle_questions ?? 1) === 1 ? shuffleArray(questions) : questions;
    const questionOrderIds = orderedQuestions.map((q: any) => q.id);
    const durationSec = Math.max(60, Number(exam.duration_minutes || 30) * 60);
    const startedAt = new Date(nowMs).toISOString();
    const expiresAt = new Date(nowMs + durationSec * 1000).toISOString();
    const maxScore = Math.round(questions.reduce((acc: number, q: any) => acc + Number(q.marks || 1), 0) * 100) / 100;
    const attemptId = newId('cbta');

    await execWrite(
      `INSERT INTO cbt_attempts (
        id, school_id, cbt_exam_id, student_id, student_name, admission_number,
        class_id, class_name, attempt_number, status, started_at, expires_at,
        question_order_json, answers_json, total_questions, unanswered_count, max_score
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'IN_PROGRESS', $10, $11, $12, '{}', $13, $14, $15)`,
      `INSERT INTO cbt_attempts (
        id, school_id, cbt_exam_id, student_id, student_name, admission_number,
        class_id, class_name, attempt_number, status, started_at, expires_at,
        question_order_json, answers_json, total_questions, unanswered_count, max_score
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'IN_PROGRESS', ?, ?, ?, '{}', ?, ?, ?)`,
      [
        attemptId,
        schoolId,
        examId,
        student.id,
        student.full_name,
        student.admission_number || null,
        student.class_id || null,
        student.resolved_class_name || student.class_name || null,
        priorCount + 1,
        startedAt,
        expiresAt,
        JSON.stringify(questionOrderIds),
        orderedQuestions.length,
        orderedQuestions.length,
        maxScore,
      ]
    );

    return res.status(201).json({
      success: true,
      resumed: false,
      server_now: startedAt,
      remaining_seconds: durationSec,
      exam: {
        id: exam.id,
        title: exam.title,
        subject_name: exam.subject_name,
        class_name: exam.class_name || 'All Classes',
        instructions: exam.instructions || null,
        duration_minutes: Number(exam.duration_minutes || 30),
        total_marks: maxScore,
        show_result_immediately: Number(exam.show_result_immediately ?? 1) === 1,
        show_correct_answers: Number(exam.show_correct_answers ?? 1) === 1,
      },
      attempt: {
        id: attemptId,
        status: 'IN_PROGRESS',
        started_at: startedAt,
        expires_at: expiresAt,
        tab_switch_count: 0,
        answers: {},
      },
      questions: orderedQuestions.map(sanitizeQuestionForStudent),
    });
  }
);

// PUT /api/v1/cbt/student/attempts/:attemptId/answer
cbtRouter.put(
  '/student/attempts/:attemptId/answer',
  requireAuth,
  requireTenant,
  requireRole(['STUDENT']),
  async (req: AuthenticatedRequest, res) => {
    const schoolId = req.targetSchoolId!;
    const attemptId = String(req.params.attemptId || '');
    const student = await getStudentForUser(schoolId, req.user!.id);
    if (!student) {
      return res.status(404).json({ error: 'STUDENT_PROFILE_NOT_FOUND', message: 'Student profile not found.' });
    }

    const attempt = await dbGet(
      `SELECT * FROM cbt_attempts WHERE id = $1 AND school_id = $2`,
      `SELECT * FROM cbt_attempts WHERE id = ? AND school_id = ?`,
      [attemptId, schoolId]
    );
    if (!attempt || String(attempt.student_id) !== String(student.id)) {
      return res.status(403).json({ error: 'FORBIDDEN', message: 'You do not have access to this CBT attempt.' });
    }
    if (attempt.status !== 'IN_PROGRESS') {
      return res.status(409).json({ error: 'ALREADY_SUBMITTED', message: 'This CBT attempt has already been submitted.' });
    }

    const exam = await dbGet(
      `SELECT * FROM cbt_exams WHERE id = $1 AND school_id = $2`,
      `SELECT * FROM cbt_exams WHERE id = ? AND school_id = ?`,
      [attempt.cbt_exam_id, schoolId]
    );
    if (!exam) {
      return res.status(404).json({ error: 'NOT_FOUND', message: 'CBT exam not found.' });
    }

    const answersMap = safeParseJson<Record<string, StoredAnswerEntry>>(attempt.answers_json, {});
    const nowMs = Date.now();
    const expiresMs = new Date(attempt.expires_at).getTime();

    // Update answer entry if provided
    const qid = req.body?.question_id ? String(req.body.question_id).trim() : '';
    if (qid) {
      const prev = answersMap[qid] || {};
      answersMap[qid] = {
        selected: req.body.selected !== undefined ? String(req.body.selected ?? '') : prev.selected,
        flagged: req.body.flagged !== undefined ? Boolean(req.body.flagged) : Boolean(prev.flagged),
        updated_at: new Date(nowMs).toISOString(),
      };
    }

    const tabDelta = Math.max(0, Math.min(10, Number(req.body?.tab_switch_delta || 0) || 0));
    const nextTabSwitches = Number(attempt.tab_switch_count || 0) + tabDelta;

    // Server-authoritative timer expiration check (+5s grace for network latency)
    if (!Number.isNaN(expiresMs) && nowMs > expiresMs + 5000) {
      const { updated } = await finalizeAttemptInDb(schoolId, exam, attempt, answersMap, 'AUTO_SUBMITTED');
      return res.json({
        success: true,
        auto_submitted: true,
        remaining_seconds: 0,
        attempt: {
          id: updated.id,
          status: updated.status,
          score_obtained: Number(exam.show_result_immediately ?? 1) === 1 ? Number(updated.score_obtained) : null,
          max_score: Number(exam.show_result_immediately ?? 1) === 1 ? Number(updated.max_score) : null,
          percentage: Number(exam.show_result_immediately ?? 1) === 1 ? Number(updated.percentage) : null,
          grade: Number(exam.show_result_immediately ?? 1) === 1 ? updated.grade : null,
          passed: Number(exam.show_result_immediately ?? 1) === 1 ? Number(updated.passed) === 1 : null,
        },
      });
    }

    const answeredCount = Object.values(answersMap).filter((e) => e?.selected && String(e.selected).trim().length > 0).length;

    await execWrite(
      `UPDATE cbt_attempts
       SET answers_json = $1, answered_count = $2, tab_switch_count = $3, updated_at = CURRENT_TIMESTAMP
       WHERE id = $4 AND school_id = $5`,
      `UPDATE cbt_attempts
       SET answers_json = ?, answered_count = ?, tab_switch_count = ?, updated_at = CURRENT_TIMESTAMP
       WHERE id = ? AND school_id = ?`,
      [JSON.stringify(answersMap), answeredCount, nextTabSwitches, attempt.id, schoolId]
    );

    return res.json({
      success: true,
      auto_submitted: false,
      saved_at: new Date(nowMs).toISOString(),
      answered_count: answeredCount,
      tab_switch_count: nextTabSwitches,
      remaining_seconds: Math.max(0, Math.floor((expiresMs - nowMs) / 1000)),
    });
  }
);

// POST /api/v1/cbt/student/attempts/:attemptId/submit
cbtRouter.post(
  '/student/attempts/:attemptId/submit',
  requireAuth,
  requireTenant,
  requireRole(['STUDENT']),
  async (req: AuthenticatedRequest, res) => {
    const schoolId = req.targetSchoolId!;
    const attemptId = String(req.params.attemptId || '');
    const student = await getStudentForUser(schoolId, req.user!.id);
    if (!student) {
      return res.status(404).json({ error: 'STUDENT_PROFILE_NOT_FOUND', message: 'Student profile not found.' });
    }

    const attempt = await dbGet(
      `SELECT * FROM cbt_attempts WHERE id = $1 AND school_id = $2`,
      `SELECT * FROM cbt_attempts WHERE id = ? AND school_id = ?`,
      [attemptId, schoolId]
    );
    if (!attempt || String(attempt.student_id) !== String(student.id)) {
      return res.status(403).json({ error: 'FORBIDDEN', message: 'Access denied to this CBT attempt.' });
    }

    const exam = await dbGet(
      `SELECT * FROM cbt_exams WHERE id = $1 AND school_id = $2`,
      `SELECT * FROM cbt_exams WHERE id = ? AND school_id = ?`,
      [attempt.cbt_exam_id, schoolId]
    );
    if (!exam) {
      return res.status(404).json({ error: 'NOT_FOUND', message: 'CBT exam not found.' });
    }

    const answersMap = safeParseJson<Record<string, StoredAnswerEntry>>(attempt.answers_json, {});
    if (req.body?.answers && typeof req.body.answers === 'object') {
      for (const [qid, entry] of Object.entries(req.body.answers as Record<string, any>)) {
        if (entry && typeof entry === 'object') {
          answersMap[qid] = {
            selected: entry.selected !== undefined ? String(entry.selected ?? '') : answersMap[qid]?.selected,
            flagged: entry.flagged !== undefined ? Boolean(entry.flagged) : Boolean(answersMap[qid]?.flagged),
            updated_at: new Date().toISOString(),
          };
        }
      }
    }

    const isAuto = req.body?.auto_submitted === true;
    const finalResult =
      attempt.status === 'IN_PROGRESS'
        ? await finalizeAttemptInDb(schoolId, exam, attempt, answersMap, isAuto ? 'AUTO_SUBMITTED' : 'SUBMITTED')
        : {
            updated: attempt,
            stats: gradeAndFinalizeStats(
              exam,
              await dbAll(
                `SELECT * FROM cbt_questions WHERE school_id = $1 AND cbt_exam_id = $2 AND (is_deleted = 0 OR is_deleted IS NULL) ORDER BY question_order ASC`,
                `SELECT * FROM cbt_questions WHERE school_id = ? AND cbt_exam_id = ? AND (is_deleted = 0 OR is_deleted IS NULL) ORDER BY question_order ASC`,
                [schoolId, exam.id]
              ),
              answersMap
            ),
            autoSyncResult: { synced: Number(attempt.synced_to_report_card || 0) === 1 },
          };

    const { updated, stats, autoSyncResult } = finalResult;
    const showResult = Number(exam.show_result_immediately ?? 1) === 1;
    const showAnswers = showResult && Number(exam.show_correct_answers ?? 1) === 1;

    return res.json({
      success: true,
      result_withheld: !showResult,
      attempt: {
        id: updated.id,
        cbt_exam_id: exam.id,
        exam_title: exam.title,
        subject_name: exam.subject_name,
        class_name: exam.class_name || student.resolved_class_name || 'All Classes',
        curriculum_standard: exam.curriculum_standard || 'NERDC_NATIONAL',
        student_name: updated.student_name || student.full_name,
        admission_number: updated.admission_number || student.admission_number || null,
        status: updated.status,
        submitted_at: updated.submitted_at,
        time_spent_seconds: Number(updated.time_spent_seconds || 0),
        total_questions: Number(updated.total_questions || stats.totalQuestions),
        answered_count: Number(updated.answered_count || stats.answeredCount),
        correct_count: showResult ? Number(updated.correct_count || 0) : null,
        wrong_count: showResult ? Number(updated.wrong_count || 0) : null,
        unanswered_count: showResult ? Number(updated.unanswered_count || 0) : null,
        score_obtained: showResult ? Number(updated.score_obtained || 0) : null,
        max_score: showResult ? Number(updated.max_score || 0) : null,
        percentage: showResult ? Number(updated.percentage || 0) : null,
        grade: showResult ? updated.grade : null,
        international_band: showResult ? stats.internationalBand : null,
        passed: showResult ? Number(updated.passed) === 1 : null,
        xp_earned: showResult ? Number(updated.xp_earned || 0) : null,
        reward_tier: showResult ? updated.reward_tier || null : null,
        reward_badge_label: showResult ? updated.reward_badge_label || null : null,
        reward_stars: showResult ? Number(updated.reward_stars || 0) : null,
        reward_encouragement: showResult ? stats.reward.encouragement : null,
        certificate_code: showResult ? updated.certificate_code || null : null,
        topic_breakdown: showResult ? stats.topicBreakdown : null,
        synced_to_report_card: Number(updated.synced_to_report_card || 0) === 1 || Boolean(autoSyncResult?.synced),
      },
      review: showAnswers ? stats.reviewItems : null,
    });
  }
);

// GET /api/v1/cbt/student/attempts/:attemptId/review
cbtRouter.get(
  '/student/attempts/:attemptId/review',
  requireAuth,
  requireTenant,
  requireRole(['STUDENT', 'PARENT', ...CBT_AUTHOR_ROLES]),
  async (req: AuthenticatedRequest, res) => {
    const schoolId = req.targetSchoolId!;
    const attemptId = String(req.params.attemptId || '');
    const roleName = getEffectiveRoleName(req);

    const attempt = await dbGet(
      `SELECT * FROM cbt_attempts WHERE id = $1 AND school_id = $2`,
      `SELECT * FROM cbt_attempts WHERE id = ? AND school_id = ?`,
      [attemptId, schoolId]
    );
    if (!attempt) {
      return res.status(404).json({ error: 'NOT_FOUND', message: 'CBT attempt not found.' });
    }
    if (attempt.status === 'IN_PROGRESS') {
      return res.status(403).json({ error: 'EXAM_IN_PROGRESS', message: 'Answer review is unavailable while an exam is in progress.' });
    }

    const allowed = await canAccessStudent(req, attempt.student_id);
    if (!allowed) {
      return res.status(403).json({ error: 'FORBIDDEN', message: 'You are not authorized to view this CBT attempt.' });
    }

    const exam = await dbGet(
      `SELECT * FROM cbt_exams WHERE id = $1 AND school_id = $2`,
      `SELECT * FROM cbt_exams WHERE id = ? AND school_id = ?`,
      [attempt.cbt_exam_id, schoolId]
    );
    if (!exam) {
      return res.status(404).json({ error: 'NOT_FOUND', message: 'CBT exam not found.' });
    }

    const isStaff = Boolean(roleName && CBT_AUTHOR_ROLES.includes(roleName));
    const canSeeResult = isStaff || Number(exam.show_result_immediately ?? 1) === 1;
    const canSeeAnswers = isStaff || (canSeeResult && Number(exam.show_correct_answers ?? 1) === 1);

    if (!canSeeResult) {
      return res.status(403).json({
        error: 'RESULT_WITHHELD',
        message: 'Results for this CBT examination are currently withheld by the school.',
      });
    }

    const questions = await dbAll(
      `SELECT * FROM cbt_questions
       WHERE school_id = $1 AND cbt_exam_id = $2 AND (is_deleted = 0 OR is_deleted IS NULL)
       ORDER BY question_order ASC, created_at ASC`,
      `SELECT * FROM cbt_questions
       WHERE school_id = ? AND cbt_exam_id = ? AND (is_deleted = 0 OR is_deleted IS NULL)
       ORDER BY question_order ASC, created_at ASC`,
      [schoolId, exam.id]
    );

    const answersMap = safeParseJson<Record<string, StoredAnswerEntry>>(attempt.answers_json, {});
    const stats = gradeAndFinalizeStats(exam, questions, answersMap);

    return res.json({
      success: true,
      exam: {
        id: exam.id,
        title: exam.title,
        subject_name: exam.subject_name,
        class_name: exam.class_name || 'All Classes',
        pass_mark_percent: Number(exam.pass_mark_percent ?? 50),
      },
      attempt: {
        id: attempt.id,
        student_name: attempt.student_name,
        admission_number: attempt.admission_number,
        status: attempt.status,
        submitted_at: attempt.submitted_at,
        time_spent_seconds: Number(attempt.time_spent_seconds || 0),
        total_questions: Number(attempt.total_questions || stats.totalQuestions),
        answered_count: Number(attempt.answered_count || stats.answeredCount),
        correct_count: Number(attempt.correct_count || 0),
        wrong_count: Number(attempt.wrong_count || 0),
        unanswered_count: Number(attempt.unanswered_count || 0),
        score_obtained: Number(attempt.score_obtained || 0),
        max_score: Number(attempt.max_score || 0),
        percentage: Number(attempt.percentage || 0),
        grade: attempt.grade,
        international_band: stats.internationalBand,
        passed: Number(attempt.passed) === 1,
        tab_switch_count: Number(attempt.tab_switch_count || 0),
        xp_earned: Number(attempt.xp_earned || 0),
        reward_tier: attempt.reward_tier || stats.reward.rewardTier,
        reward_badge_label: attempt.reward_badge_label || stats.reward.badgeLabel,
        reward_stars: Number(attempt.reward_stars || stats.reward.stars || 0),
        reward_encouragement: stats.reward.encouragement,
        certificate_code: attempt.certificate_code || null,
        topic_breakdown: safeParseJson(attempt.topic_breakdown_json, stats.topicBreakdown),
        synced_to_report_card: Number(attempt.synced_to_report_card || 0) === 1,
        curriculum_standard: exam.curriculum_standard || 'NERDC_NATIONAL',
      },
      review: canSeeAnswers ? stats.reviewItems : null,
    });
  }
);

// ==============================================================================
// 5. PARENT READ-ONLY CHILD CBT RESULTS
// ==============================================================================

// GET /api/v1/cbt/parent/results?student_id=...
cbtRouter.get(
  '/parent/results',
  requireAuth,
  requireTenant,
  requireRole(['PARENT', ...ADMIN_ONLY_ROLES]),
  async (req: AuthenticatedRequest, res) => {
    const schoolId = req.targetSchoolId!;
    const roleName = getEffectiveRoleName(req);
    const requestedStudentId = String(req.query.student_id || '').trim();

    const authorizedIds = await getAuthorizedStudentIds(req.user!.id, schoolId, roleName);
    let targetIds: string[] = [];

    if (authorizedIds !== null) {
      if (requestedStudentId) {
        if (!authorizedIds.includes(requestedStudentId)) {
          return res.status(403).json({
            error: 'FORBIDDEN',
            message: 'You are not authorized to view CBT results for this student.',
          });
        }
        targetIds = [requestedStudentId];
      } else {
        targetIds = authorizedIds;
      }
    } else if (requestedStudentId) {
      targetIds = [requestedStudentId];
    }

    if (targetIds.length === 0) {
      return res.json({ success: true, results: [] });
    }

    const pgPlaceholders = targetIds.map((_, idx) => `$${idx + 2}`).join(', ');
    const sqPlaceholders = targetIds.map(() => '?').join(', ');

    const rows = await dbAll(
      `SELECT a.*, e.title as exam_title, e.subject_name, e.exam_mode, e.pass_mark_percent,
              e.show_result_immediately, e.show_correct_answers
       FROM cbt_attempts a
       JOIN cbt_exams e ON a.cbt_exam_id = e.id
       WHERE a.school_id = $1
         AND a.student_id IN (${pgPlaceholders})
         AND a.status IN ('SUBMITTED', 'AUTO_SUBMITTED')
         AND COALESCE(e.show_result_immediately, 1) = 1
       ORDER BY a.submitted_at DESC, a.created_at DESC`,
      `SELECT a.*, e.title as exam_title, e.subject_name, e.exam_mode, e.pass_mark_percent,
              e.show_result_immediately, e.show_correct_answers
       FROM cbt_attempts a
       JOIN cbt_exams e ON a.cbt_exam_id = e.id
       WHERE a.school_id = ?
         AND a.student_id IN (${sqPlaceholders})
         AND a.status IN ('SUBMITTED', 'AUTO_SUBMITTED')
         AND COALESCE(e.show_result_immediately, 1) = 1
       ORDER BY a.submitted_at DESC, a.created_at DESC`,
      [schoolId, ...targetIds]
    );

    return res.json({
      success: true,
      results: rows.map((r: any) => ({
        id: r.id,
        cbt_exam_id: r.cbt_exam_id,
        student_id: r.student_id,
        student_name: r.student_name,
        admission_number: r.admission_number,
        class_name: r.class_name,
        exam_title: r.exam_title,
        subject_name: r.subject_name,
        exam_mode: r.exam_mode,
        status: r.status,
        submitted_at: r.submitted_at,
        time_spent_seconds: Number(r.time_spent_seconds || 0),
        total_questions: Number(r.total_questions || 0),
        correct_count: Number(r.correct_count || 0),
        score_obtained: Number(r.score_obtained || 0),
        max_score: Number(r.max_score || 0),
        percentage: Number(r.percentage || 0),
        grade: r.grade,
        passed: Number(r.passed) === 1,
        xp_earned: Number(r.xp_earned || 0),
        reward_badge_label: r.reward_badge_label || null,
        reward_stars: Number(r.reward_stars || 0),
        certificate_code: r.certificate_code || null,
        synced_to_report_card: Number(r.synced_to_report_card || 0) === 1,
        can_review: Number(r.show_correct_answers ?? 1) === 1,
      })),
    });
  }
);

// ==============================================================================
// 6. AUTOMATED CURRICULUM-STANDARD AI CBT GENERATION (LOWER PRIMARY -> SSS 3)
// ==============================================================================

// GET /api/v1/cbt/curriculum-catalog
cbtRouter.get(
  '/curriculum-catalog',
  requireAuth,
  requireTenant,
  requireRole(['STUDENT', 'PARENT', ...CBT_AUTHOR_ROLES]),
  async (req: AuthenticatedRequest, res) => {
    const schoolId = req.targetSchoolId!;
    const classes = await dbAll(
      `SELECT id, name FROM classes WHERE school_id = $1 AND (is_deleted = 0 OR is_deleted IS NULL) ORDER BY name ASC`,
      `SELECT id, name FROM classes WHERE school_id = ? AND (is_deleted = 0 OR is_deleted IS NULL) ORDER BY name ASC`,
      [schoolId]
    );
    return res.json({
      success: true,
      standards: CURRICULUM_STANDARDS,
      stages: EDUCATION_STAGES,
      classStageHints: classes.map((c: any) => ({
        class_id: c.id,
        class_name: c.name,
        ...inferEducationStageFromClassName(c.name),
      })),
    });
  }
);

// Helper to batch-insert AI-generated questions into cbt_questions
async function insertGeneratedQuestionsForExam(params: {
  schoolId: string;
  examId: string;
  curriculumStandard: string;
  questions: Array<{
    question_type: string;
    question_text: string;
    option_a: string;
    option_b: string;
    option_c: string;
    option_d: string;
    correct_answer: string;
    explanation: string;
    topic_tag: string;
    cognitive_level: string;
    marks: number;
  }>;
  replaceExisting?: boolean;
}) {
  const { schoolId, examId, curriculumStandard, questions, replaceExisting = false } = params;

  if (replaceExisting) {
    await execWrite(
      `UPDATE cbt_questions SET is_deleted = 1, updated_at = CURRENT_TIMESTAMP WHERE school_id = $1 AND cbt_exam_id = $2`,
      `UPDATE cbt_questions SET is_deleted = 1, updated_at = CURRENT_TIMESTAMP WHERE school_id = ? AND cbt_exam_id = ?`,
      [schoolId, examId]
    );
  }

  const maxOrderRow = await dbGet(
    `SELECT COALESCE(MAX(question_order), 0) as max_ord FROM cbt_questions WHERE school_id = $1 AND cbt_exam_id = $2 AND (is_deleted = 0 OR is_deleted IS NULL)`,
    `SELECT COALESCE(MAX(question_order), 0) as max_ord FROM cbt_questions WHERE school_id = ? AND cbt_exam_id = ? AND (is_deleted = 0 OR is_deleted IS NULL)`,
    [schoolId, examId]
  );
  let nextOrder = Number(maxOrderRow?.max_ord || 0);

  const prepared = questions.map((q) => {
    nextOrder += 1;
    return {
      id: newId('cbtq'),
      order: nextOrder,
      ...q,
    };
  });

  if (prepared.length > 0) {
    const pool = getPgPool();
    if (pool) {
      const CHUNK = 40;
      for (let i = 0; i < prepared.length; i += CHUNK) {
        const slice = prepared.slice(i, i + CHUNK);
        const valuesSql: string[] = [];
        const pgParams: any[] = [];
        slice.forEach((q, idx) => {
          const base = idx * 17;
          valuesSql.push(
            `($${base + 1},$${base + 2},$${base + 3},$${base + 4},$${base + 5},$${base + 6},NULL,$${base + 7},$${base + 8},$${base + 9},$${base + 10},NULL,$${base + 11},$${base + 12},$${base + 13},$${base + 14},$${base + 15},$${base + 16},$${base + 17})`
          );
          pgParams.push(
            q.id,
            schoolId,
            examId,
            q.order,
            q.question_type || 'MCQ',
            q.question_text,
            q.option_a,
            q.option_b,
            q.option_c,
            q.option_d,
            q.correct_answer,
            q.explanation,
            q.marks,
            q.topic_tag,
            q.cognitive_level,
            curriculumStandard,
            1
          );
        });
        await queryPg(
          `INSERT INTO cbt_questions (
            id, school_id, cbt_exam_id, question_order, question_type, question_text, question_image_url,
            option_a, option_b, option_c, option_d, option_e, correct_answer, explanation, marks,
            topic_tag, cognitive_level, curriculum_standard, is_ai_generated
          ) VALUES ${valuesSql.join(',')}`,
          pgParams
        );
      }
    }

    try {
      const stmt = cacheDb.prepare(
        `INSERT INTO cbt_questions (
          id, school_id, cbt_exam_id, question_order, question_type, question_text, question_image_url,
          option_a, option_b, option_c, option_d, option_e, correct_answer, explanation, marks,
          topic_tag, cognitive_level, curriculum_standard, is_ai_generated
        ) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, 1)`
      );
      cacheDb.exec('BEGIN TRANSACTION;');
      try {
        for (const q of prepared) {
          stmt.run(
            q.id,
            schoolId,
            examId,
            q.order,
            q.question_type || 'MCQ',
            q.question_text,
            q.option_a,
            q.option_b,
            q.option_c,
            q.option_d,
            q.correct_answer,
            q.explanation,
            q.marks,
            q.topic_tag,
            q.cognitive_level,
            curriculumStandard
          );
        }
        cacheDb.exec('COMMIT;');
      } catch (sqErr) {
        try { cacheDb.exec('ROLLBACK;'); } catch {}
        throw sqErr;
      }
    } catch (e) {
      if (!pool) throw e;
    }
  }

  const totalMarks = await recalculateExamTotalMarks(schoolId, examId);
  return { insertedCount: prepared.length, totalMarks };
}

// POST /api/v1/cbt/auto-generate-exam
// 1-Click Automated Curriculum-Standard CBT Builder for Schools (Zero Manual Question Setting)
cbtRouter.post(
  '/auto-generate-exam',
  requireAuth,
  requireTenant,
  requireRole(CBT_AUTHOR_ROLES),
  async (req: AuthenticatedRequest, res) => {
    const schoolId = req.targetSchoolId!;
    const b = req.body || {};

    let classId: string | null = b.class_id ? String(b.class_id).trim() : null;
    let className: string = b.class_name ? String(b.class_name).trim() : 'All Classes';
    if (classId === 'ALL' || classId === 'SCHOOL_WIDE' || classId === '') {
      classId = null;
      if (!b.class_name) className = 'All Classes';
    } else if (classId) {
      const cls = await dbGet(
        `SELECT id, name FROM classes WHERE id = $1 AND school_id = $2`,
        `SELECT id, name FROM classes WHERE id = ? AND school_id = ?`,
        [classId, schoolId]
      );
      if (!cls) {
        return res.status(400).json({ error: 'INVALID_CLASS', message: 'Selected class does not belong to this school.' });
      }
      className = cls.name;
    }

    let classArmId: string | null = b.class_arm_id ? String(b.class_arm_id).trim() : null;
    let classArmName: string | null = null;
    if (classArmId && classId) {
      const arm = await dbGet(
        `SELECT id, name FROM class_arms WHERE id = $1 AND school_id = $2 AND class_id = $3`,
        `SELECT id, name FROM class_arms WHERE id = ? AND school_id = ? AND class_id = ?`,
        [classArmId, schoolId, classId]
      );
      if (arm) {
        classArmName = arm.name;
      } else {
        classArmId = null;
      }
    } else {
      classArmId = null;
    }

    let subjectId: string | null = b.subject_id ? String(b.subject_id).trim() : null;
    let subjectName = String(b.subject_name || '').trim();
    if (subjectId) {
      const subj = await dbGet(
        `SELECT id, name FROM subjects WHERE id = $1 AND school_id = $2`,
        `SELECT id, name FROM subjects WHERE id = ? AND school_id = ?`,
        [subjectId, schoolId]
      );
      if (subj) {
        subjectName = subj.name;
      } else {
        subjectId = null;
      }
    }
    if (!subjectName) {
      return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Subject name is required.' });
    }

    const inferred = inferEducationStageFromClassName(className);
    const stageSpec = getEducationStage((b.education_stage as EducationStageId) || inferred.stage);
    const stdSpec = getCurriculumStandard((b.curriculum_standard as CurriculumStandardId) || 'BLENDED_GLOBAL');
    const ageRange = String(b.target_age_range || stageSpec.ageRange).trim();
    const difficulty = (['FOUNDATIONAL', 'STANDARD', 'HONORS'].includes(String(b.difficulty_level || '').toUpperCase())
      ? String(b.difficulty_level).toUpperCase()
      : 'STANDARD') as DifficultyLevelId;
    const questionCount = Math.max(5, Math.min(40, Number(b.question_count || stageSpec.recommendedQuestions) || 15));
    const marksPerQuestion = Math.max(0.5, Math.min(10, Number(b.marks_per_question || 1) || 1));
    const durationMinutes = Math.max(
      5,
      Math.min(180, Number(b.duration_minutes || Math.max(10, Math.round(questionCount * 1.25))) || stageSpec.recommendedDurationMinutes)
    );
    const passMarkPercent = Math.max(0, Math.min(100, Number(b.pass_mark_percent ?? 50)));
    const maxAttempts = Math.max(1, Math.min(10, Number(b.max_attempts || 1) || 1));
    const examMode = ['CA_TEST', 'TERM_EXAM', 'MOCK', 'PRACTICE', 'ENTRANCE'].includes(String(b.exam_mode || '').toUpperCase())
      ? String(b.exam_mode).toUpperCase()
      : 'TERM_EXAM';
    const topicFocus = b.topic_focus ? String(b.topic_focus).trim() : null;
    const linkedExaminationId = b.linked_examination_id ? String(b.linked_examination_id).trim() : null;
    const syncScoreTarget = ['NONE', 'CA', 'EXAM'].includes(String(b.sync_score_target || '').toUpperCase())
      ? String(b.sync_score_target).toUpperCase()
      : linkedExaminationId
        ? 'EXAM'
        : 'NONE';
    const autoSyncToResults = linkedExaminationId && syncScoreTarget !== 'NONE' && (b.auto_sync_to_results === true || b.auto_sync_to_results === 1) ? 1 : 0;
    const rewardsEnabled = b.rewards_enabled === false || b.rewards_enabled === 0 ? 0 : 1;
    const publishImmediately = b.publish_immediately === true || b.status === 'PUBLISHED';

    const title =
      String(b.title || '').trim() ||
      `${className === 'All Classes' ? stageSpec.shortLabel : className} ${subjectName} · ${stdSpec.shortLabel} CBT`;

    // Generate high-quality curriculum-aligned questions first so we never create orphan empty exams on failure
    let generated;
    try {
      generated = await generateStandardCbtQuestions({
        subjectName,
        classLabel: className === 'All Classes' ? stageSpec.label : className,
        educationStage: stageSpec.id,
        ageRange,
        curriculumStandard: stdSpec.id,
        difficulty,
        questionCount,
        topicFocus,
        marksPerQuestion,
      });
    } catch (aiErr: any) {
      console.error('[School CBT AI Error]', aiErr?.code || 'AI_ERROR', aiErr?.message || aiErr);
      const status =
        typeof aiErr?.status === 'number' && aiErr.status >= 400 && aiErr.status < 600
          ? aiErr.status
          : 502;
      return res.status(status).json({
        error: aiErr?.code || 'AI_GENERATION_FAILED',
        message: aiErr?.message || 'Unable to generate curriculum-standard CBT questions.',
      });
    }

    const examId = newId('cbt');
    const createdByName = (req.user?.full_name || '').trim() || 'School Staff';
    const initialStatus = publishImmediately ? 'PUBLISHED' : 'DRAFT';

    await execWrite(
      `INSERT INTO cbt_exams (
        id, school_id, title, description, instructions,
        class_id, class_name, class_arm_id, class_arm_name,
        subject_id, subject_name, academic_session_id, term_id,
        linked_examination_id, sync_score_target, exam_mode,
        duration_minutes, total_marks, pass_mark_percent, max_attempts,
        shuffle_questions, shuffle_options, show_result_immediately, show_correct_answers,
        access_code, starts_at, ends_at, status, created_by, created_by_name,
        curriculum_standard, education_stage, target_age_range, difficulty_level,
        topic_focus, is_ai_generated, auto_sync_to_results, rewards_enabled
      ) VALUES (
        $1, $2, $3, $4, $5,
        $6, $7, $8, $9,
        $10, $11, $12, $13,
        $14, $15, $16,
        $17, 0, $18, $19,
        1, 0, $20, $21,
        $22, $23, $24, $25, $26, $27,
        $28, $29, $30, $31,
        $32, 1, $33, $34
      )`,
      `INSERT INTO cbt_exams (
        id, school_id, title, description, instructions,
        class_id, class_name, class_arm_id, class_arm_name,
        subject_id, subject_name, academic_session_id, term_id,
        linked_examination_id, sync_score_target, exam_mode,
        duration_minutes, total_marks, pass_mark_percent, max_attempts,
        shuffle_questions, shuffle_options, show_result_immediately, show_correct_answers,
        access_code, starts_at, ends_at, status, created_by, created_by_name,
        curriculum_standard, education_stage, target_age_range, difficulty_level,
        topic_focus, is_ai_generated, auto_sync_to_results, rewards_enabled
      ) VALUES (
        ?, ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, ?, ?,
        ?, 0, ?, ?,
        1, 0, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?,
        ?, 1, ?, ?
      )`,
      [
        examId,
        schoolId,
        title,
        b.description
          ? String(b.description).trim()
          : `${stdSpec.label} standard assessment tailored for ${className} (${ageRange}).`,
        b.instructions
          ? String(b.instructions).trim()
          : `Read each question carefully and choose the best answer. Your work is auto-saved every second and scored immediately upon submission.`,
        classId,
        className,
        classArmId,
        classArmName,
        subjectId,
        subjectName,
        b.academic_session_id ? String(b.academic_session_id).trim() : null,
        b.term_id ? String(b.term_id).trim() : null,
        linkedExaminationId,
        syncScoreTarget,
        examMode,
        durationMinutes,
        passMarkPercent,
        maxAttempts,
        b.show_result_immediately === false || b.show_result_immediately === 0 ? 0 : 1,
        b.show_correct_answers === false || b.show_correct_answers === 0 ? 0 : 1,
        b.access_code ? String(b.access_code).trim().toUpperCase() : null,
        b.starts_at ? String(b.starts_at).trim() : null,
        b.ends_at ? String(b.ends_at).trim() : null,
        initialStatus,
        req.user?.id || null,
        createdByName,
        stdSpec.id,
        stageSpec.id,
        ageRange,
        difficulty,
        topicFocus,
        autoSyncToResults,
        rewardsEnabled,
      ]
    );

    const { insertedCount, totalMarks } = await insertGeneratedQuestionsForExam({
      schoolId,
      examId,
      curriculumStandard: stdSpec.id,
      questions: generated.questions,
    });

    const createdExam = await dbGet(
      `SELECT * FROM cbt_exams WHERE id = $1 AND school_id = $2`,
      `SELECT * FROM cbt_exams WHERE id = ? AND school_id = ?`,
      [examId, schoolId]
    );
    const savedQuestions = await dbAll(
      `SELECT * FROM cbt_questions WHERE school_id = $1 AND cbt_exam_id = $2 AND (is_deleted = 0 OR is_deleted IS NULL) ORDER BY question_order ASC`,
      `SELECT * FROM cbt_questions WHERE school_id = ? AND cbt_exam_id = ? AND (is_deleted = 0 OR is_deleted IS NULL) ORDER BY question_order ASC`,
      [schoolId, examId]
    );

    logAudit({
      schoolId,
      actorId: req.user?.id || null,
      actorEmail: req.user?.email || null,
      action: 'AI_AUTO_GENERATE_CBT_EXAM',
      entity: 'cbt_exams',
      entityId: examId,
      metadata: {
        title,
        subjectName,
        className,
        curriculumStandard: stdSpec.id,
        educationStage: stageSpec.id,
        difficulty,
        generatedCount: insertedCount,
        autoSyncToResults: autoSyncToResults === 1,
        published: initialStatus === 'PUBLISHED',
      },
      ipAddress: req.ip,
    });

    return res.status(201).json({
      success: true,
      exam: { ...createdExam, question_count: insertedCount, total_marks: totalMarks },
      questions: savedQuestions,
      generatedCount: insertedCount,
      model: generated.model,
      message: `Generated ${insertedCount} ${stdSpec.shortLabel} standard question(s) for ${className} ${subjectName}.`,
    });
  }
);

// POST /api/v1/cbt/exams/:id/generate-questions
// Append or replace AI-generated curriculum questions in an existing school exam
cbtRouter.post(
  '/exams/:id/generate-questions',
  requireAuth,
  requireTenant,
  requireRole(CBT_AUTHOR_ROLES),
  async (req: AuthenticatedRequest, res) => {
    const schoolId = req.targetSchoolId!;
    const examId = String(req.params.id || '');
    const exam = await dbGet(
      `SELECT * FROM cbt_exams WHERE id = $1 AND school_id = $2 AND (is_deleted = 0 OR is_deleted IS NULL)`,
      `SELECT * FROM cbt_exams WHERE id = ? AND school_id = ? AND (is_deleted = 0 OR is_deleted IS NULL)`,
      [examId, schoolId]
    );
    if (!exam) {
      return res.status(404).json({ error: 'NOT_FOUND', message: 'CBT exam not found.' });
    }

    const b = req.body || {};
    const inferred = inferEducationStageFromClassName(exam.class_name);
    const stageSpec = getEducationStage((b.education_stage as EducationStageId) || exam.education_stage || inferred.stage);
    const stdSpec = getCurriculumStandard((b.curriculum_standard as CurriculumStandardId) || exam.curriculum_standard || 'BLENDED_GLOBAL');
    const difficulty = (['FOUNDATIONAL', 'STANDARD', 'HONORS'].includes(String(b.difficulty_level || exam.difficulty_level || '').toUpperCase())
      ? String(b.difficulty_level || exam.difficulty_level).toUpperCase()
      : 'STANDARD') as DifficultyLevelId;
    const count = Math.max(1, Math.min(35, Number(b.question_count || 10) || 10));
    const replaceExisting = b.replace_existing === true;
    const topicFocus = b.topic_focus !== undefined ? String(b.topic_focus || '').trim() || null : exam.topic_focus || null;

    const existingQuestions = replaceExisting
      ? []
      : await dbAll(
          `SELECT question_text FROM cbt_questions WHERE school_id = $1 AND cbt_exam_id = $2 AND (is_deleted = 0 OR is_deleted IS NULL)`,
          `SELECT question_text FROM cbt_questions WHERE school_id = ? AND cbt_exam_id = ? AND (is_deleted = 0 OR is_deleted IS NULL)`,
          [schoolId, examId]
        );

    let generated;
    try {
      generated = await generateStandardCbtQuestions({
        subjectName: exam.subject_name,
        classLabel: exam.class_name && exam.class_name !== 'All Classes' ? exam.class_name : stageSpec.label,
        educationStage: stageSpec.id,
        ageRange: exam.target_age_range || stageSpec.ageRange,
        curriculumStandard: stdSpec.id,
        difficulty,
        questionCount: count,
        topicFocus,
        marksPerQuestion: Number(b.marks_per_question || 1) || 1,
        excludeStems: existingQuestions.map((q: any) => String(q.question_text || '')),
      });
    } catch (aiErr: any) {
      console.error('[School CBT AI Error]', aiErr?.code || 'AI_ERROR', aiErr?.message || aiErr);
      const status =
        typeof aiErr?.status === 'number' && aiErr.status >= 400 && aiErr.status < 600
          ? aiErr.status
          : 502;
      return res.status(status).json({
        error: aiErr?.code || 'AI_GENERATION_FAILED',
        message: aiErr?.message || 'Unable to generate AI questions.',
      });
    }

    const { insertedCount, totalMarks } = await insertGeneratedQuestionsForExam({
      schoolId,
      examId,
      curriculumStandard: stdSpec.id,
      questions: generated.questions,
      replaceExisting,
    });

    await execWrite(
      `UPDATE cbt_exams SET is_ai_generated = 1, curriculum_standard = $1, education_stage = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $3 AND school_id = $4`,
      `UPDATE cbt_exams SET is_ai_generated = 1, curriculum_standard = ?, education_stage = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND school_id = ?`,
      [stdSpec.id, stageSpec.id, examId, schoolId]
    );

    const questions = await dbAll(
      `SELECT * FROM cbt_questions WHERE school_id = $1 AND cbt_exam_id = $2 AND (is_deleted = 0 OR is_deleted IS NULL) ORDER BY question_order ASC`,
      `SELECT * FROM cbt_questions WHERE school_id = ? AND cbt_exam_id = ? AND (is_deleted = 0 OR is_deleted IS NULL) ORDER BY question_order ASC`,
      [schoolId, examId]
    );

    return res.status(201).json({
      success: true,
      generatedCount: insertedCount,
      total_marks: totalMarks,
      questions,
      message: `${replaceExisting ? 'Replaced bank with' : 'Added'} ${insertedCount} curriculum-standard question(s).`,
    });
  }
);

// POST /api/v1/cbt/exams/:id/questions/:qid/regenerate
// Allows School Admins & Teachers to regenerate any single question with one click
cbtRouter.post(
  '/exams/:id/questions/:qid/regenerate',
  requireAuth,
  requireTenant,
  requireRole(CBT_AUTHOR_ROLES),
  async (req: AuthenticatedRequest, res) => {
    const schoolId = req.targetSchoolId!;
    const examId = String(req.params.id || '');
    const qid = String(req.params.qid || '');

    const exam = await dbGet(
      `SELECT * FROM cbt_exams WHERE id = $1 AND school_id = $2 AND (is_deleted = 0 OR is_deleted IS NULL)`,
      `SELECT * FROM cbt_exams WHERE id = ? AND school_id = ? AND (is_deleted = 0 OR is_deleted IS NULL)`,
      [examId, schoolId]
    );
    const existingQ = await dbGet(
      `SELECT * FROM cbt_questions WHERE id = $1 AND cbt_exam_id = $2 AND school_id = $3 AND (is_deleted = 0 OR is_deleted IS NULL)`,
      `SELECT * FROM cbt_questions WHERE id = ? AND cbt_exam_id = ? AND school_id = ? AND (is_deleted = 0 OR is_deleted IS NULL)`,
      [qid, examId, schoolId]
    );
    if (!exam || !existingQ) {
      return res.status(404).json({ error: 'NOT_FOUND', message: 'CBT exam or question not found.' });
    }

    const otherQs = await dbAll(
      `SELECT question_text FROM cbt_questions WHERE school_id = $1 AND cbt_exam_id = $2 AND (is_deleted = 0 OR is_deleted IS NULL)`,
      `SELECT question_text FROM cbt_questions WHERE school_id = ? AND cbt_exam_id = ? AND (is_deleted = 0 OR is_deleted IS NULL)`,
      [schoolId, examId]
    );

    const inferred = inferEducationStageFromClassName(exam.class_name);
    const stageSpec = getEducationStage(exam.education_stage || inferred.stage);
    const stdSpec = getCurriculumStandard(exam.curriculum_standard || 'BLENDED_GLOBAL');

    let generated;
    try {
      generated = await generateStandardCbtQuestions({
        subjectName: exam.subject_name,
        classLabel: exam.class_name && exam.class_name !== 'All Classes' ? exam.class_name : stageSpec.label,
        educationStage: stageSpec.id,
        ageRange: exam.target_age_range || stageSpec.ageRange,
        curriculumStandard: stdSpec.id,
        difficulty: (exam.difficulty_level || 'STANDARD') as DifficultyLevelId,
        questionCount: 1,
        topicFocus: req.body?.topic_focus || existingQ.topic_tag || exam.topic_focus || null,
        marksPerQuestion: Number(existingQ.marks || 1),
        excludeStems: otherQs.map((q: any) => String(q.question_text || '')),
      });
    } catch (aiErr: any) {
      console.error('[School CBT AI Error]', aiErr?.code || 'AI_ERROR', aiErr?.message || aiErr);
      const status =
        typeof aiErr?.status === 'number' && aiErr.status >= 400 && aiErr.status < 600
          ? aiErr.status
          : 502;
      return res.status(status).json({
        error: aiErr?.code || 'AI_GENERATION_FAILED',
        message: aiErr?.message || 'Unable to regenerate question.',
      });
    }

    const nextQ = generated.questions[0];
    if (!nextQ) {
      return res.status(502).json({ error: 'AI_GENERATION_FAILED', message: 'Could not generate a replacement question.' });
    }

    await execWrite(
      `UPDATE cbt_questions
       SET question_type = 'MCQ',
           question_text = $1,
           option_a = $2,
           option_b = $3,
           option_c = $4,
           option_d = $5,
           option_e = NULL,
           correct_answer = $6,
           explanation = $7,
           topic_tag = $8,
           cognitive_level = $9,
           curriculum_standard = $10,
           is_ai_generated = 1,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = $11 AND school_id = $12`,
      `UPDATE cbt_questions
       SET question_type = 'MCQ',
           question_text = ?,
           option_a = ?,
           option_b = ?,
           option_c = ?,
           option_d = ?,
           option_e = NULL,
           correct_answer = ?,
           explanation = ?,
           topic_tag = ?,
           cognitive_level = ?,
           curriculum_standard = ?,
           is_ai_generated = 1,
           updated_at = CURRENT_TIMESTAMP
       WHERE id = ? AND school_id = ?`,
      [
        nextQ.question_text,
        nextQ.option_a,
        nextQ.option_b,
        nextQ.option_c,
        nextQ.option_d,
        nextQ.correct_answer,
        nextQ.explanation,
        nextQ.topic_tag,
        nextQ.cognitive_level,
        stdSpec.id,
        qid,
        schoolId,
      ]
    );

    const updated = await dbGet(
      `SELECT * FROM cbt_questions WHERE id = $1`,
      `SELECT * FROM cbt_questions WHERE id = ?`,
      [qid]
    );

    return res.json({ success: true, question: updated, message: 'Question regenerated with fresh curriculum-standard item.' });
  }
);

// ==============================================================================
// 7. SCHOOL CBT REWARDS, MERIT BADGES, CERTIFICATES & HONOR ROLL LEADERBOARD
// ==============================================================================

// GET /api/v1/cbt/rewards/leaderboard?class_id=...
cbtRouter.get(
  '/rewards/leaderboard',
  requireAuth,
  requireTenant,
  requireRole(['STUDENT', 'PARENT', ...CBT_AUTHOR_ROLES]),
  async (req: AuthenticatedRequest, res) => {
    const schoolId = req.targetSchoolId!;
    const classIdFilter = String(req.query.class_id || '').trim();

    const rewardRows = await dbAll(
      `SELECT r.student_id, r.student_name, r.class_id, r.class_name,
              SUM(r.xp_points) as total_xp,
              SUM(r.stars) as total_stars,
              COUNT(*) as badges_count,
              MAX(r.created_at) as last_awarded_at
       FROM cbt_student_rewards r
       WHERE r.school_id = $1
       GROUP BY r.student_id, r.student_name, r.class_id, r.class_name
       ORDER BY total_xp DESC, total_stars DESC`,
      `SELECT r.student_id, r.student_name, r.class_id, r.class_name,
              SUM(r.xp_points) as total_xp,
              SUM(r.stars) as total_stars,
              COUNT(*) as badges_count,
              MAX(r.created_at) as last_awarded_at
       FROM cbt_student_rewards r
       WHERE r.school_id = ?
       GROUP BY r.student_id, r.student_name, r.class_id, r.class_name
       ORDER BY total_xp DESC, total_stars DESC`,
      [schoolId]
    );

    const attemptStats = await dbAll(
      `SELECT student_id,
              COUNT(*) as exams_completed,
              ROUND(AVG(percentage), 1) as avg_percentage,
              MAX(percentage) as best_percentage
       FROM cbt_attempts
       WHERE school_id = $1 AND status IN ('SUBMITTED', 'AUTO_SUBMITTED')
       GROUP BY student_id`,
      `SELECT student_id,
              COUNT(*) as exams_completed,
              ROUND(AVG(percentage), 1) as avg_percentage,
              MAX(percentage) as best_percentage
       FROM cbt_attempts
       WHERE school_id = ? AND status IN ('SUBMITTED', 'AUTO_SUBMITTED')
       GROUP BY student_id`,
      [schoolId]
    );
    const statsMap = new Map(attemptStats.map((s: any) => [String(s.student_id), s]));

    const filtered = rewardRows.filter((row: any) => {
      if (classIdFilter && classIdFilter !== 'ALL') {
        return String(row.class_id || '') === classIdFilter;
      }
      return true;
    });

    const leaderboard = filtered.slice(0, 50).map((row: any, index: number) => {
      const st = statsMap.get(String(row.student_id));
      const totalXp = Number(row.total_xp || 0);
      const scholarRankTitle =
        totalXp >= 1000
          ? 'Grand Distinction Fellow'
          : totalXp >= 500
            ? 'Platinum Honor Scholar'
            : totalXp >= 250
              ? 'Gold Merit Scholar'
              : totalXp >= 100
                ? 'Silver Achiever'
                : 'Rising Scholar';
      return {
        rank: index + 1,
        student_id: row.student_id,
        student_name: row.student_name,
        class_id: row.class_id || null,
        class_name: row.class_name || 'Student',
        total_xp: totalXp,
        total_stars: Number(row.total_stars || 0),
        badges_count: Number(row.badges_count || 0),
        exams_completed: Number(st?.exams_completed || 0),
        avg_percentage: st?.avg_percentage !== null && st?.avg_percentage !== undefined ? Number(st.avg_percentage) : null,
        best_percentage: st?.best_percentage !== null && st?.best_percentage !== undefined ? Number(st.best_percentage) : null,
        scholar_title: scholarRankTitle,
        last_awarded_at: row.last_awarded_at || null,
      };
    });

    return res.json({ success: true, leaderboard });
  }
);

// GET /api/v1/cbt/student/rewards
cbtRouter.get(
  '/student/rewards',
  requireAuth,
  requireTenant,
  requireRole(['STUDENT', ...ADMIN_ONLY_ROLES]),
  async (req: AuthenticatedRequest, res) => {
    const schoolId = req.targetSchoolId!;
    const student = await getStudentForUser(schoolId, req.user!.id);
    if (!student) {
      return res.status(404).json({ error: 'STUDENT_PROFILE_NOT_FOUND', message: 'Student profile not found.' });
    }

    const rewards = await dbAll(
      `SELECT r.*, e.title as exam_title, e.subject_name
       FROM cbt_student_rewards r
       LEFT JOIN cbt_exams e ON r.cbt_exam_id = e.id
       WHERE r.school_id = $1 AND r.student_id = $2
       ORDER BY r.created_at DESC`,
      `SELECT r.*, e.title as exam_title, e.subject_name
       FROM cbt_student_rewards r
       LEFT JOIN cbt_exams e ON r.cbt_exam_id = e.id
       WHERE r.school_id = ? AND r.student_id = ?
       ORDER BY r.created_at DESC`,
      [schoolId, student.id]
    );

    const totalXp = rewards.reduce((sum: number, r: any) => sum + Number(r.xp_points || 0), 0);
    const totalStars = rewards.reduce((sum: number, r: any) => sum + Number(r.stars || 0), 0);

    // Compute student's school-wide XP rank
    const allTotals = await dbAll(
      `SELECT student_id, SUM(xp_points) as total_xp
       FROM cbt_student_rewards
       WHERE school_id = $1
       GROUP BY student_id
       ORDER BY total_xp DESC`,
      `SELECT student_id, SUM(xp_points) as total_xp
       FROM cbt_student_rewards
       WHERE school_id = ?
       GROUP BY student_id
       ORDER BY total_xp DESC`,
      [schoolId]
    );
    const rankIdx = allTotals.findIndex((r: any) => String(r.student_id) === String(student.id));
    const schoolRank = rankIdx >= 0 ? rankIdx + 1 : null;

    const scholarTitle =
      totalXp >= 1000
        ? 'Grand Distinction Fellow'
        : totalXp >= 500
          ? 'Platinum Honor Scholar'
          : totalXp >= 250
            ? 'Gold Merit Scholar'
            : totalXp >= 100
              ? 'Silver Achiever'
              : 'Rising Scholar';

    return res.json({
      success: true,
      summary: {
        total_xp: totalXp,
        total_stars: totalStars,
        badges_count: rewards.length,
        school_rank: schoolRank,
        total_ranked_students: allTotals.length,
        scholar_title: scholarTitle,
      },
      rewards: rewards.map((r: any) => ({
        id: r.id,
        reward_type: r.source_type || 'CBT_AUTO',
        reward_tier: r.reward_tier,
        badge_title: r.badge_title,
        xp_points: Number(r.xp_points || 0),
        stars: Number(r.stars || 0),
        certificate_code: r.certificate_code || null,
        exam_title: r.exam_title || null,
        subject_name: r.subject_name || null,
        awarded_by_name: r.awarded_by_name || 'BursarIQ CBT Engine',
        notes: r.remarks || null,
        created_at: r.created_at,
      })),
    });
  }
);

// POST /api/v1/cbt/rewards/award
// Gives School Admins & Teachers authority to grant bonus merit badges & XP to students
cbtRouter.post(
  '/rewards/award',
  requireAuth,
  requireTenant,
  requireRole(CBT_AUTHOR_ROLES),
  async (req: AuthenticatedRequest, res) => {
    const schoolId = req.targetSchoolId!;
    const b = req.body || {};
    const studentId = String(b.student_id || '').trim();
    const badgeTitle = String(b.badge_title || '').trim();
    const xpPoints = Math.max(10, Math.min(500, Number(b.xp_points || 50) || 50));
    const stars = Math.max(1, Math.min(5, Number(b.stars || 3) || 3));
    const rewardTier = String(b.reward_tier || 'ADMIN_MERIT_AWARD').trim().toUpperCase();
    const notes = b.notes ? String(b.notes).trim() : null;

    if (!studentId || !badgeTitle) {
      return res.status(400).json({ error: 'VALIDATION_ERROR', message: 'Select a student and enter a merit badge title.' });
    }

    const student = await dbGet(
      `SELECT s.id, s.full_name, s.class_id, c.name as class_name
       FROM students s
       LEFT JOIN classes c ON s.class_id = c.id
       WHERE s.id = $1 AND s.school_id = $2 AND (s.is_deleted = 0 OR s.is_deleted IS NULL)`,
      `SELECT s.id, s.full_name, s.class_id, c.name as class_name
       FROM students s
       LEFT JOIN classes c ON s.class_id = c.id
       WHERE s.id = ? AND s.school_id = ? AND (s.is_deleted = 0 OR s.is_deleted IS NULL)`,
      [studentId, schoolId]
    );
    if (!student) {
      return res.status(404).json({ error: 'STUDENT_NOT_FOUND', message: 'Student not found in this school.' });
    }

    const rewardId = newId('cbtr');
    const certCode = generateCertificateCode('SCH');
    const awardedByName = (req.user?.full_name || '').trim() || 'School Administrator';

    await execWrite(
      `INSERT INTO cbt_student_rewards (
        id, school_id, student_id, student_name, class_id, class_name,
        cbt_exam_id, cbt_attempt_id, source_type, reward_tier, badge_title,
        xp_points, stars, certificate_code, awarded_by_user_id, awarded_by_name, remarks
      ) VALUES ($1, $2, $3, $4, $5, $6, NULL, NULL, 'ADMIN_BONUS', $7, $8, $9, $10, $11, $12, $13, $14)`,
      `INSERT INTO cbt_student_rewards (
        id, school_id, student_id, student_name, class_id, class_name,
        cbt_exam_id, cbt_attempt_id, source_type, reward_tier, badge_title,
        xp_points, stars, certificate_code, awarded_by_user_id, awarded_by_name, remarks
      ) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, 'ADMIN_BONUS', ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        rewardId,
        schoolId,
        student.id,
        student.full_name,
        student.class_id || null,
        student.class_name || null,
        rewardTier,
        badgeTitle,
        xpPoints,
        stars,
        certCode,
        req.user?.id || null,
        awardedByName,
        notes,
      ]
    );

    logAudit({
      schoolId,
      actorId: req.user?.id || null,
      actorEmail: req.user?.email || null,
      action: 'AWARD_CBT_BONUS_MERIT',
      entity: 'cbt_student_rewards',
      entityId: rewardId,
      metadata: { studentId: student.id, studentName: student.full_name, badgeTitle, xpPoints, stars },
      ipAddress: req.ip,
    });

    return res.status(201).json({
      success: true,
      reward: {
        id: rewardId,
        student_id: student.id,
        student_name: student.full_name,
        badge_title: badgeTitle,
        xp_points: xpPoints,
        stars,
        certificate_code: certCode,
        awarded_by_name: awardedByName,
      },
      message: `Awarded "${badgeTitle}" (+${xpPoints} XP) to ${student.full_name}.`,
    });
  }
);
