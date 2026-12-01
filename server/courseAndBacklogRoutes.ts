import crypto from 'crypto';
import express from 'express';
import { cacheDb, getPgPool, queryPg } from './db.ts';
import {
  requireAuth,
  requireTenant,
  requireRole,
  type AuthenticatedRequest,
} from './tenantMiddleware.ts';
import {
  ACADEMIC_READ_ROLES,
  ADMIN_ONLY_ROLES,
  computeGrade,
  dbAll,
  dbGet,
  getSchoolAcademicSettings,
  newId,
} from './accessControl.ts';
import { logAudit } from './audit.ts';
import { wrapRouterAsync, safeClientError } from './securityUtils.ts';
import {
  computeGpaGradeBand,
  resolveInstitutionProfile,
} from '../src/utils/institutionMode.ts';
import { normalizeSemesterTag } from '../src/utils/semesterTag.ts';
import { compileSessionReportCard, compileTermReportCard } from './reportCardService.ts';
import { resolveHistoricalStudentClass } from './progressionService.ts';

export const courseAndBacklogRouter = wrapRouterAsync(express.Router());

async function dualWrite(sqlPg: string, sqlSq: string, params: any[]) {
  const pool = getPgPool();
  if (pool) {
    await queryPg(sqlPg, params);
  }
  try {
    cacheDb.prepare(sqlSq).run(...params);
  } catch (e: any) {
    if (!pool) throw e;
  }
}

interface CourseRegBatchRow {
  id: string;
  school_id: string;
  student_id: string;
  academic_session_id: string;
  term_id: string;
  class_id: string | null;
  subject_id: string;
  credit_units_snapshot: number;
  registration_type: string;
  status: string;
  registered_by: string | null;
}

async function batchUpsertCourseRegistrations(rows: CourseRegBatchRow[]): Promise<number> {
  if (rows.length === 0) return 0;
  // Deduplicate by unique conflict key (last entry wins) to prevent PG 21000 errors
  const dedup = new Map<string, CourseRegBatchRow>();
  for (const r of rows) {
    dedup.set(`${r.school_id}::${r.student_id}::${r.academic_session_id}::${r.term_id}::${r.subject_id}`, r);
  }
  const uniqueRows = Array.from(dedup.values());
  const pool = getPgPool();

  if (pool) {
    const CHUNK = 100;
    for (let i = 0; i < uniqueRows.length; i += CHUNK) {
      const slice = uniqueRows.slice(i, i + CHUNK);
      const valuesSql: string[] = [];
      const params: any[] = [];
      slice.forEach((r, idx) => {
        const base = idx * 11;
        valuesSql.push(
          `($${base + 1},$${base + 2},$${base + 3},$${base + 4},$${base + 5},$${base + 6},$${base + 7},$${base + 8},$${base + 9},$${base + 10},$${base + 11},CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`
        );
        params.push(
          r.id,
          r.school_id,
          r.student_id,
          r.academic_session_id,
          r.term_id,
          r.class_id,
          r.subject_id,
          r.credit_units_snapshot,
          r.registration_type,
          r.status,
          r.registered_by
        );
      });
      await queryPg(
        `INSERT INTO student_course_registrations (
           id, school_id, student_id, academic_session_id, term_id, class_id, subject_id,
           credit_units_snapshot, registration_type, status, registered_by, created_at, updated_at
         ) VALUES ${valuesSql.join(',')}
         ON CONFLICT (school_id, student_id, academic_session_id, term_id, subject_id) DO UPDATE SET
           class_id = COALESCE(EXCLUDED.class_id, student_course_registrations.class_id),
           credit_units_snapshot = EXCLUDED.credit_units_snapshot,
           registration_type = EXCLUDED.registration_type,
           status = EXCLUDED.status,
           updated_at = CURRENT_TIMESTAMP`,
        params
      );
    }
  }

  try {
    const stmt = cacheDb.prepare(
      `INSERT INTO student_course_registrations (
         id, school_id, student_id, academic_session_id, term_id, class_id, subject_id,
         credit_units_snapshot, registration_type, status, registered_by, created_at, updated_at
       ) VALUES (?,?,?,?,?,?,?,?,?,?,?,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
       ON CONFLICT(school_id, student_id, academic_session_id, term_id, subject_id) DO UPDATE SET
         class_id = COALESCE(excluded.class_id, student_course_registrations.class_id),
         credit_units_snapshot = excluded.credit_units_snapshot,
         registration_type = excluded.registration_type,
         status = excluded.status,
         updated_at = CURRENT_TIMESTAMP`
    );
    cacheDb.exec('BEGIN TRANSACTION;');
    try {
      for (const r of uniqueRows) {
        stmt.run(
          r.id,
          r.school_id,
          r.student_id,
          r.academic_session_id,
          r.term_id,
          r.class_id,
          r.subject_id,
          r.credit_units_snapshot,
          r.registration_type,
          r.status,
          r.registered_by
        );
      }
      cacheDb.exec('COMMIT;');
    } catch (sqTxnErr) {
      try { cacheDb.exec('ROLLBACK;'); } catch {}
      throw sqTxnErr;
    }
  } catch (e: any) {
    if (!pool) throw e;
  }

  return uniqueRows.length;
}

interface ScoreBatchRow {
  id: string;
  school_id: string;
  examination_id: string;
  student_id: string;
  class_id: string;
  subject_id: string;
  academic_session_id: string;
  term_id: string;
  ca_score: number;
  exam_score: number;
  total_score: number;
  grade: string | null;
  grade_remark: string | null;
  status: string;
  entered_by: string | null;
}

async function batchUpsertStudentScores(rows: ScoreBatchRow[]): Promise<number> {
  if (rows.length === 0) return 0;
  // Deduplicate by unique conflict key (examination_id, student_id, subject_id)
  const dedup = new Map<string, ScoreBatchRow>();
  for (const r of rows) {
    dedup.set(`${r.examination_id}::${r.student_id}::${r.subject_id}`, r);
  }
  const uniqueRows = Array.from(dedup.values());
  const pool = getPgPool();

  if (pool) {
    const CHUNK = 100;
    for (let i = 0; i < uniqueRows.length; i += CHUNK) {
      const slice = uniqueRows.slice(i, i + CHUNK);
      const valuesSql: string[] = [];
      const params: any[] = [];
      slice.forEach((r, idx) => {
        const base = idx * 15;
        valuesSql.push(
          `($${base + 1},$${base + 2},$${base + 3},$${base + 4},$${base + 5},$${base + 6},$${base + 7},$${base + 8},$${base + 9},$${base + 10},$${base + 11},$${base + 12},$${base + 13},$${base + 14},$${base + 15},CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`
        );
        params.push(
          r.id,
          r.school_id,
          r.examination_id,
          r.student_id,
          r.class_id,
          r.subject_id,
          r.academic_session_id,
          r.term_id,
          r.ca_score,
          r.exam_score,
          r.total_score,
          r.grade,
          r.grade_remark,
          r.status,
          r.entered_by
        );
      });
      await queryPg(
        `INSERT INTO student_scores (
           id, school_id, examination_id, student_id, class_id, subject_id, academic_session_id, term_id,
           ca_score, exam_score, total_score, grade, grade_remark, status, entered_by, created_at, updated_at
         ) VALUES ${valuesSql.join(',')}
         ON CONFLICT (examination_id, student_id, subject_id) DO UPDATE SET
           class_id = EXCLUDED.class_id,
           ca_score = EXCLUDED.ca_score,
           exam_score = EXCLUDED.exam_score,
           total_score = EXCLUDED.total_score,
           grade = EXCLUDED.grade,
           grade_remark = EXCLUDED.grade_remark,
           status = EXCLUDED.status,
           updated_at = CURRENT_TIMESTAMP`,
        params
      );
    }
  }

  try {
    const stmt = cacheDb.prepare(
      `INSERT INTO student_scores (
         id, school_id, examination_id, student_id, class_id, subject_id, academic_session_id, term_id,
         ca_score, exam_score, total_score, grade, grade_remark, status, entered_by, created_at, updated_at
       ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
       ON CONFLICT(examination_id, student_id, subject_id) DO UPDATE SET
         class_id = excluded.class_id,
         ca_score = excluded.ca_score,
         exam_score = excluded.exam_score,
         total_score = excluded.total_score,
         grade = excluded.grade,
         grade_remark = excluded.grade_remark,
         status = excluded.status,
         updated_at = CURRENT_TIMESTAMP`
    );
    cacheDb.exec('BEGIN TRANSACTION;');
    try {
      for (const r of uniqueRows) {
        stmt.run(
          r.id,
          r.school_id,
          r.examination_id,
          r.student_id,
          r.class_id,
          r.subject_id,
          r.academic_session_id,
          r.term_id,
          r.ca_score,
          r.exam_score,
          r.total_score,
          r.grade,
          r.grade_remark,
          r.status,
          r.entered_by
        );
      }
      cacheDb.exec('COMMIT;');
    } catch (sqTxnErr) {
      try { cacheDb.exec('ROLLBACK;'); } catch {}
      throw sqTxnErr;
    }
  } catch (e: any) {
    if (!pool) throw e;
  }

  return uniqueRows.length;
}

interface ReportCardSummaryBatchRow {
  id: string;
  school_id: string;
  student_id: string;
  class_id: string | null;
  academic_session_id: string;
  term_id: string;
  examination_id: string | null;
  status: string;
  total_score: number;
  average_score: number;
  subjects_count: number;
  class_position: number;
  class_size: number;
  verification_code: string;
  created_by: string | null;
  published_by: string | null;
}

async function batchUpsertReportCardSummaries(rows: ReportCardSummaryBatchRow[], publishScores: boolean): Promise<void> {
  if (rows.length === 0) return;
  const dedup = new Map<string, ReportCardSummaryBatchRow>();
  for (const r of rows) {
    dedup.set(`${r.school_id}::${r.student_id}::${r.academic_session_id}::${r.term_id}`, r);
  }
  const uniqueRows = Array.from(dedup.values());
  const pool = getPgPool();
  const pubAtSql = publishScores ? 'CURRENT_TIMESTAMP' : 'NULL';

  if (pool) {
    const CHUNK = 50;
    for (let i = 0; i < uniqueRows.length; i += CHUNK) {
      const slice = uniqueRows.slice(i, i + CHUNK);
      const valuesSql: string[] = [];
      const params: any[] = [];
      slice.forEach((r, idx) => {
        const base = idx * 16;
        valuesSql.push(
          `($${base + 1},$${base + 2},$${base + 3},$${base + 4},$${base + 5},$${base + 6},$${base + 7},$${base + 8},$${base + 9},$${base + 10},$${base + 11},$${base + 12},$${base + 13},$${base + 14},$${base + 15},$${base + 16},${pubAtSql},CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`
        );
        params.push(
          r.id,
          r.school_id,
          r.student_id,
          r.class_id,
          r.academic_session_id,
          r.term_id,
          r.examination_id,
          r.status,
          r.total_score,
          r.average_score,
          r.subjects_count,
          r.class_position,
          r.class_size,
          r.verification_code,
          r.created_by,
          r.published_by
        );
      });
      await queryPg(
        `INSERT INTO report_cards (
           id, school_id, student_id, class_id, academic_session_id, term_id, examination_id,
           status, total_score, average_score, subjects_count, class_position, class_size,
           verification_code, created_by, published_by, published_at, created_at, updated_at
         ) VALUES ${valuesSql.join(',')}
         ON CONFLICT (school_id, student_id, academic_session_id, term_id) DO UPDATE SET
           class_id = EXCLUDED.class_id,
           examination_id = COALESCE(EXCLUDED.examination_id, report_cards.examination_id),
           status = CASE WHEN EXCLUDED.status = 'PUBLISHED' THEN 'PUBLISHED' ELSE report_cards.status END,
           total_score = EXCLUDED.total_score,
           average_score = EXCLUDED.average_score,
           subjects_count = EXCLUDED.subjects_count,
           class_position = EXCLUDED.class_position,
           class_size = EXCLUDED.class_size,
           published_by = COALESCE(report_cards.published_by, EXCLUDED.published_by),
           published_at = COALESCE(report_cards.published_at, EXCLUDED.published_at),
           updated_at = CURRENT_TIMESTAMP`,
        params
      );
    }
  }

  try {
    const stmt = cacheDb.prepare(
      `INSERT INTO report_cards (
         id, school_id, student_id, class_id, academic_session_id, term_id, examination_id,
         status, total_score, average_score, subjects_count, class_position, class_size,
         verification_code, created_by, published_by, published_at, created_at, updated_at
       ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,${pubAtSql},CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
       ON CONFLICT(school_id, student_id, academic_session_id, term_id) DO UPDATE SET
         class_id = excluded.class_id,
         examination_id = COALESCE(excluded.examination_id, report_cards.examination_id),
         status = CASE WHEN excluded.status = 'PUBLISHED' THEN 'PUBLISHED' ELSE report_cards.status END,
         total_score = excluded.total_score,
         average_score = excluded.average_score,
         subjects_count = excluded.subjects_count,
         class_position = excluded.class_position,
         class_size = excluded.class_size,
         published_by = COALESCE(report_cards.published_by, excluded.published_by),
         published_at = COALESCE(report_cards.published_at, excluded.published_at),
         updated_at = CURRENT_TIMESTAMP`
    );
    cacheDb.exec('BEGIN TRANSACTION;');
    try {
      for (const r of uniqueRows) {
        stmt.run(
          r.id,
          r.school_id,
          r.student_id,
          r.class_id,
          r.academic_session_id,
          r.term_id,
          r.examination_id,
          r.status,
          r.total_score,
          r.average_score,
          r.subjects_count,
          r.class_position,
          r.class_size,
          r.verification_code,
          r.created_by,
          r.published_by
        );
      }
      cacheDb.exec('COMMIT;');
    } catch (sqTxnErr) {
      try { cacheDb.exec('ROLLBACK;'); } catch {}
      throw sqTxnErr;
    }
  } catch (e: any) {
    if (!pool) throw e;
  }
}

function sanitizeCreditUnits(val: unknown, fallback = 3): number {
  if (val === undefined || val === null || String(val).trim() === '') return fallback;
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.min(12, Math.round(n)));
}

function sanitizeCourseType(val: unknown): 'CORE' | 'ELECTIVE' | 'GENERAL' {
  const up = String(val || 'CORE').trim().toUpperCase();
  if (up === 'ELECTIVE' || up === 'E') return 'ELECTIVE';
  if (up === 'GENERAL' || up === 'GST' || up === 'GNS' || up === 'G') return 'GENERAL';
  return 'CORE';
}

function normalizeSubjectCodeKey(code?: string | null): string {
  return String(code || '')
    .trim()
    .toUpperCase()
    .replace(/[\s\-_/]+/g, '');
}

function normalizeSubjectNameKey(name?: string | null): string {
  return String(name || '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

/**
 * True when a user-supplied code is a genuine structured course code (e.g. "FHC 111", "CSC101", "MTH-204A"),
 * rather than a truncated 5-letter auto-prefix like "INTTO" or "COMHE".
 */
function isStructuredCourseCode(code?: string | null): boolean {
  const clean = String(code || '').trim();
  return /^[A-Za-z]{2,8}[\s\-/]?\d{2,4}[A-Za-z]?$/.test(clean);
}

function generateDefaultCode(name: string): string {
  const clean = name.trim().replace(/\s+/g, ' ');
  const words = clean.split(' ').filter(Boolean);
  const stopWords = new Set(['to', 'of', 'and', 'in', 'for', 'the', 'on', 'with', 'a', 'an']);
  const meaningful = words.filter((w) => !stopWords.has(w.toLowerCase()));
  const baseWords = meaningful.length > 0 ? meaningful : words;

  let prefix = '';
  if (baseWords.length >= 2) {
    prefix = (baseWords[0].replace(/[^A-Za-z0-9]/g, '').slice(0, 3) + baseWords[1].replace(/[^A-Za-z0-9]/g, '').slice(0, 3)).toUpperCase();
  } else {
    prefix = clean.replace(/[^A-Za-z0-9]/g, '').slice(0, 6).toUpperCase() || 'SUB';
  }
  const hash = crypto.createHash('sha1').update(normalizeSubjectNameKey(clean)).digest('hex').slice(0, 3).toUpperCase();
  return `${prefix.slice(0, 6)}${hash}`;
}

function generateUniqueSubjectCode(
  name: string,
  existingSubjects: Array<{ code?: string | null }>
): string {
  const used = new Set(existingSubjects.map((s) => normalizeSubjectCodeKey(s.code)).filter(Boolean));
  const candidate = generateDefaultCode(name).slice(0, 32);
  if (!used.has(normalizeSubjectCodeKey(candidate))) {
    return candidate;
  }
  const base = candidate.slice(0, 6) || 'SUB';
  for (let n = 1; n <= 999; n++) {
    const next = `${base}${n}`;
    if (!used.has(normalizeSubjectCodeKey(next))) {
      return next;
    }
  }
  return `${base}${crypto.randomBytes(2).toString('hex').toUpperCase()}`;
}

/**
 * Strictly matches an uploaded course/subject against existing subjects in scope
 * WITHOUT ever colliding two distinct courses onto the same subject_id:
 * 1. Exact normalized course name match within scope (unless both have conflicting structured course codes like FHC111 vs FHC112).
 * 2. Exact structured course code match (e.g. "FHC 111" == "FHC111") within scope when user explicitly supplied a structured code.
 * 3. Exact explicit non-structured code match ONLY when the uploaded row has no distinct different name (code-only row).
 */
function findMatchingSubjectStrict(
  subjects: any[],
  opts: {
    explicitCode: string;
    subjectName: string;
    classId?: string | null;
    department?: string | null;
  }
): any | null {
  const nameKey = normalizeSubjectNameKey(opts.subjectName);
  const explicitCode = String(opts.explicitCode || '').trim().toUpperCase();
  const explicitCodeKey = normalizeSubjectCodeKey(explicitCode);
  const hasStructuredCode = isStructuredCourseCode(explicitCode);
  const cleanDept = String(opts.department || '').trim().toLowerCase();

  const inScope = subjects.filter((s) => {
    if (Number(s.is_deleted || 0) === 1) return false;
    const classOk = !opts.classId || !s.class_id || s.class_id === opts.classId;
    const deptOk = !cleanDept || !s.department || String(s.department).trim().toLowerCase() === cleanDept;
    return classOk && deptOk;
  });

  // Priority 1: Exact structured course code match (e.g. FHC 111 === FHC111)
  if (hasStructuredCode && explicitCodeKey) {
    const byStructuredCode = inScope.find((s) => normalizeSubjectCodeKey(s.code) === explicitCodeKey);
    if (byStructuredCode) return byStructuredCode;
  }

  // Priority 2: Exact normalized subject name match (guard against conflicting structured course codes like FHC111 vs FHC112)
  if (nameKey) {
    const byName = inScope.find((s) => {
      if (normalizeSubjectNameKey(s.name) !== nameKey) return false;
      if (hasStructuredCode && isStructuredCourseCode(s.code)) {
        return normalizeSubjectCodeKey(s.code) === explicitCodeKey;
      }
      return true;
    });
    if (byName) return byName;
  }

  // Priority 3: Explicit non-structured code match ONLY when row is code-only (name absent or equals code)
  if (explicitCodeKey && (!nameKey || normalizeSubjectCodeKey(opts.subjectName) === explicitCodeKey)) {
    const byRawCode = inScope.find((s) => normalizeSubjectCodeKey(s.code) === explicitCodeKey);
    if (byRawCode) return byRawCode;
  }

  return null;
}

// ==============================================================================
// 1. BULK COURSE / SUBJECT REGISTRATION (Curriculum Import & Multi-Row Add)
// POST /api/v1/school/subjects/bulk
// Supports adding up to 300 courses/subjects at once with exact credit units (0-12),
// course codes, departments, course_type (CORE/ELECTIVE/GENERAL), and target class/level.
// ==============================================================================
courseAndBacklogRouter.post(
  '/subjects/bulk',
  requireAuth,
  requireTenant,
  requireRole(ADMIN_ONLY_ROLES),
  async (req: AuthenticatedRequest, res) => {
    try {
      const schoolId = req.targetSchoolId!;
      const actorId = req.user?.id || null;
      const body = req.body || {};
      const courses = Array.isArray(body.courses) ? body.courses : Array.isArray(body.subjects) ? body.subjects : null;
      const update_existing = body.update_existing !== false;

      if (!Array.isArray(courses) || courses.length === 0) {
        return res.status(400).json({
          error: 'EMPTY_BATCH',
          message: 'Provide at least one course or subject row to register.',
        });
      }
      if (courses.length > 300) {
        return res.status(400).json({
          error: 'BATCH_TOO_LARGE',
          message: 'Maximum 300 courses/subjects can be uploaded per batch.',
        });
      }

      const schoolClasses = await dbAll(
        `SELECT id, name FROM classes WHERE school_id = $1 AND (is_deleted = 0 OR is_deleted IS NULL)`,
        `SELECT id, name FROM classes WHERE school_id = ? AND (is_deleted = 0 OR is_deleted IS NULL)`,
        [schoolId]
      );
      const classById = new Map(schoolClasses.map((c) => [c.id, c]));
      const classByName = new Map(schoolClasses.map((c) => [String(c.name || '').trim().toLowerCase(), c]));

      const existingSubjects = await dbAll(
        `SELECT id, name, code, class_id, credit_units, department, course_type, semester_tag, status, is_deleted
         FROM subjects WHERE school_id = $1`,
        `SELECT id, name, code, class_id, credit_units, department, course_type, semester_tag, status, is_deleted
         FROM subjects WHERE school_id = ?`,
        [schoolId]
      );

      let createdCount = 0;
      let updatedCount = 0;
      let skippedCount = 0;
      const errors: Array<{ row: number; message: string }> = [];
      const savedSubjects: any[] = [];

      for (let i = 0; i < courses.length; i++) {
        const raw = courses[i] || {};
        const cleanName = String(raw.name || raw.title || '').trim().slice(0, 200);
        if (!cleanName) {
          errors.push({ row: i + 1, message: 'Missing course/subject title.' });
          continue;
        }

        const rawCode = String(raw.code || '').trim().toUpperCase().slice(0, 32);
        const rawCodeKey = normalizeSubjectCodeKey(rawCode);
        const cleanUnits = sanitizeCreditUnits(raw.credit_units, 3);
        const cleanType = sanitizeCourseType(raw.course_type);
        const rawDept =
          raw.department !== undefined
            ? String(raw.department || '').trim()
            : cleanType === 'GENERAL'
            ? ''
            : body.default_department !== undefined
            ? String(body.default_department || '').trim()
            : '';
        const cleanDept = rawDept ? rawDept.slice(0, 120) : null;
        const canonicalSem = normalizeSemesterTag(raw.semester_tag ?? body.default_semester_tag ?? '');
        const cleanSemTag: string | null = canonicalSem || null;
        const validStatus = String(raw.status || 'ACTIVE').toUpperCase() === 'INACTIVE' ? 'INACTIVE' : 'ACTIVE';

        // Resolve optional class/level by ID or Name
        let resolvedClassId: string | null = null;
        if (raw.class_id && classById.has(String(raw.class_id))) {
          resolvedClassId = String(raw.class_id);
        } else if (raw.class_name && String(raw.class_name).trim()) {
          const match = classByName.get(String(raw.class_name).trim().toLowerCase());
          if (match) resolvedClassId = match.id;
        }

        // 1. Match active subject within same tenant + same class + same semester + same department scope
        //    NEVER collide two distinct structured course codes (e.g. FHC121 vs FHC122 both titled "FHC")!
        const normDept = (cleanDept || '').toLowerCase();
        const normNameKey = normalizeSubjectNameKey(cleanName);
        const hasStructuredRawCode = isStructuredCourseCode(rawCode);
        let existing = existingSubjects.find((s) => {
          if (Number(s.is_deleted || 0) === 1) return false;
          const sameClass = (s.class_id || null) === resolvedClassId;
          const sameSem = (normalizeSemesterTag(s.semester_tag) || null) === cleanSemTag;
          const sameDept = String(s.department || '').trim().toLowerCase() === normDept;
          if (!sameClass || !sameSem || !sameDept) return false;
          const existingCodeKey = normalizeSubjectCodeKey(s.code);
          const sameExplicitCode = Boolean(rawCodeKey) && existingCodeKey === rawCodeKey;
          if (sameExplicitCode) return true;
          const sameName = normalizeSubjectNameKey(s.name) === normNameKey;
          if (sameName) {
            // If both carry distinct structured course codes (e.g. GNS201 vs GNS202), keep them separate!
            if (hasStructuredRawCode && isStructuredCourseCode(s.code) && existingCodeKey !== rawCodeKey) {
              return false;
            }
            return true;
          }
          return false;
        });

        // 2. If not active in this scope, check for a soft-deleted subject with the same name+department or explicit code
        if (!existing) {
          existing = existingSubjects.find((s) => {
            if (Number(s.is_deleted || 0) !== 1) return false;
            const sameDept = String(s.department || '').trim().toLowerCase() === normDept;
            const existingCodeKey = normalizeSubjectCodeKey(s.code);
            const sameExplicitCode =
              Boolean(rawCodeKey) &&
              existingCodeKey === rawCodeKey &&
              (s.class_id || null) === resolvedClassId &&
              sameDept;
            const sameName =
              normalizeSubjectNameKey(s.name) === normNameKey &&
              sameDept &&
              !(hasStructuredRawCode && isStructuredCourseCode(s.code) && existingCodeKey !== rawCodeKey);
            return sameName || sameExplicitCode;
          });
        }

        const cleanCode = rawCode || existing?.code || generateUniqueSubjectCode(cleanName, existingSubjects);

        try {
          if (existing) {
            const wasDeleted = Number(existing.is_deleted || 0) === 1;
            if (!wasDeleted && !update_existing) {
              skippedCount += 1;
              continue;
            }
            const nextSemTag = cleanSemTag !== null ? cleanSemTag : (existing.semester_tag || null);
            await dualWrite(
              `UPDATE subjects
               SET name = $1, code = $2, department = $3, class_id = $4, credit_units = $5,
                   course_type = $6, semester_tag = $7, status = $8, is_deleted = 0, updated_at = CURRENT_TIMESTAMP
               WHERE id = $9 AND school_id = $10`,
              `UPDATE subjects
               SET name = ?, code = ?, department = ?, class_id = ?, credit_units = ?,
                   course_type = ?, semester_tag = ?, status = ?, is_deleted = 0, updated_at = CURRENT_TIMESTAMP
               WHERE id = ? AND school_id = ?`,
              [
                cleanName,
                cleanCode,
                cleanDept ?? existing.department ?? null,
                resolvedClassId,
                cleanUnits,
                cleanType,
                nextSemTag,
                validStatus,
                existing.id,
                schoolId,
              ]
            );
            existing.name = cleanName;
            existing.code = cleanCode;
            existing.class_id = resolvedClassId;
            existing.credit_units = cleanUnits;
            existing.course_type = cleanType;
            existing.semester_tag = nextSemTag;
            existing.status = validStatus;
            existing.is_deleted = 0;
            if (wasDeleted) createdCount += 1;
            else updatedCount += 1;
            savedSubjects.push({ ...existing });
          } else {
            const id = newId('sub');
            await dualWrite(
              `INSERT INTO subjects (
                id, school_id, name, code, department, class_id, credit_units, course_type, semester_tag, status, is_deleted, created_at, updated_at
              ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,0,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
              `INSERT INTO subjects (
                id, school_id, name, code, department, class_id, credit_units, course_type, semester_tag, status, is_deleted, created_at, updated_at
              ) VALUES (?,?,?,?,?,?,?,?,?,?,0,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
              [
                id,
                schoolId,
                cleanName,
                cleanCode,
                cleanDept,
                resolvedClassId,
                cleanUnits,
                cleanType,
                cleanSemTag,
                validStatus,
              ]
            );
            const created = {
              id,
              school_id: schoolId,
              name: cleanName,
              code: cleanCode,
              department: cleanDept,
              class_id: resolvedClassId,
              credit_units: cleanUnits,
              course_type: cleanType,
              semester_tag: cleanSemTag,
              status: validStatus,
              is_deleted: 0,
            };
            existingSubjects.push(created);
            savedSubjects.push(created);
            createdCount += 1;
          }
        } catch (rowErr: any) {
          const msg = String(rowErr?.message || '');
          const isDup = rowErr?.code === '23505' || /unique|duplicate/i.test(msg);
          if (isDup) {
            // If this is a distinct structured course code sharing a short title (e.g. GNS201 vs GNS202 titled "GNS"),
            // insert with a disambiguated title so neither course overwrites the other.
            const exactSameCodeRow = existingSubjects.find(
              (s) =>
                Boolean(rawCodeKey) &&
                normalizeSubjectCodeKey(s.code) === rawCodeKey &&
                (s.class_id || null) === resolvedClassId &&
                String(s.department || '').trim().toLowerCase() === normDept
            );
            if (!exactSameCodeRow && hasStructuredRawCode) {
              const disambiguatedName = `${cleanName} (${cleanCode})`.slice(0, 200);
              const retryId = newId('sub');
              try {
                await dualWrite(
                  `INSERT INTO subjects (
                    id, school_id, name, code, department, class_id, credit_units, course_type, semester_tag, status, is_deleted, created_at, updated_at
                  ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,0,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
                  `INSERT INTO subjects (
                    id, school_id, name, code, department, class_id, credit_units, course_type, semester_tag, status, is_deleted, created_at, updated_at
                  ) VALUES (?,?,?,?,?,?,?,?,?,?,0,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
                  [
                    retryId,
                    schoolId,
                    disambiguatedName,
                    cleanCode,
                    cleanDept,
                    resolvedClassId,
                    cleanUnits,
                    cleanType,
                    cleanSemTag,
                    validStatus,
                  ]
                );
                const created = {
                  id: retryId,
                  school_id: schoolId,
                  name: disambiguatedName,
                  code: cleanCode,
                  department: cleanDept,
                  class_id: resolvedClassId,
                  credit_units: cleanUnits,
                  course_type: cleanType,
                  semester_tag: cleanSemTag,
                  status: validStatus,
                  is_deleted: 0,
                };
                existingSubjects.push(created);
                savedSubjects.push(created);
                createdCount += 1;
                continue;
              } catch {}
            }

            // Fallback: find matching row in this school and update if allowed
            const fallbackRow =
              exactSameCodeRow ||
              existingSubjects.find(
                (s) =>
                  String(s.name || '').trim().toLowerCase() === cleanName.toLowerCase() &&
                  String(s.department || '').trim().toLowerCase() === normDept
              );
            if (fallbackRow && update_existing) {
              try {
                await dualWrite(
                  `UPDATE subjects
                   SET code = $1, department = $2, class_id = $3, credit_units = $4,
                       course_type = $5, semester_tag = $6, status = $7, is_deleted = 0, updated_at = CURRENT_TIMESTAMP
                   WHERE id = $8 AND school_id = $9`,
                  `UPDATE subjects
                   SET code = ?, department = ?, class_id = ?, credit_units = ?,
                       course_type = ?, semester_tag = ?, status = ?, is_deleted = 0, updated_at = CURRENT_TIMESTAMP
                   WHERE id = ? AND school_id = ?`,
                  [
                    cleanCode,
                    cleanDept ?? fallbackRow.department ?? null,
                    resolvedClassId ?? fallbackRow.class_id ?? null,
                    cleanUnits,
                    cleanType,
                    cleanSemTag ?? fallbackRow.semester_tag ?? null,
                    validStatus,
                    fallbackRow.id,
                    schoolId,
                  ]
                );
                fallbackRow.code = cleanCode;
                fallbackRow.credit_units = cleanUnits;
                fallbackRow.semester_tag = cleanSemTag ?? fallbackRow.semester_tag ?? null;
                fallbackRow.is_deleted = 0;
                updatedCount += 1;
                savedSubjects.push({ ...fallbackRow });
                continue;
              } catch {}
            }
            errors.push({
              row: i + 1,
              message: `"${cleanName}" (${cleanCode}) already exists in this scope.`,
            });
          } else {
            console.error(`[Bulk Subjects Row ${i + 1} Error]`, rowErr);
            errors.push({
              row: i + 1,
              message: `Could not save "${cleanName}": check title/code formatting and try again.`,
            });
          }
        }
      }

      if (createdCount === 0 && updatedCount === 0 && skippedCount === 0 && errors.length > 0) {
        return res.status(400).json({
          error: 'BULK_SUBJECTS_VALIDATION_FAILED',
          message: errors[0].message,
          errors,
        });
      }

      logAudit({
        actorId,
        actorEmail: req.user?.email,
        schoolId,
        action: 'BULK_UPSERT_SUBJECTS',
        entity: 'SUBJECT',
        metadata: { createdCount, updatedCount, skippedCount, errorCount: errors.length },
      });

      return res.status(201).json({
        success: true,
        message: `Processed ${createdCount + updatedCount} course(s)/subject(s) (${createdCount} created, ${updatedCount} updated${skippedCount ? `, ${skippedCount} skipped` : ''}${errors.length ? `, ${errors.length} issue(s)` : ''}).`,
        createdCount,
        updatedCount,
        skippedCount,
        errors,
        subjects: savedSubjects,
      });
    } catch (err: any) {
      console.error('[Bulk Subjects Error]', err);
      return res.status(500).json({
        error: 'BULK_SUBJECTS_FAILED',
        message: safeClientError(err, 'Failed to bulk register courses/subjects.'),
      });
    }
  }
);

// ==============================================================================
// 2. FAST INLINE CREDIT UNIT MODIFICATION
// PATCH /api/v1/school/subjects/:id/credit-units
// Lets admins change any course/subject credit unit (0..12, e.g. 1, 2, 3, 4, 6) in 1 click.
// ==============================================================================
courseAndBacklogRouter.patch(
  '/subjects/:id/credit-units',
  requireAuth,
  requireTenant,
  requireRole(ADMIN_ONLY_ROLES),
  async (req: AuthenticatedRequest, res) => {
    try {
      const schoolId = req.targetSchoolId!;
      const subjectId = req.params.id;
      const rawUnits = req.body?.credit_units;

      if (rawUnits === undefined || rawUnits === null || String(rawUnits).trim() === '') {
        return res.status(400).json({ error: 'MISSING_UNITS', message: 'credit_units is required (0 to 12).' });
      }
      const n = Number(rawUnits);
      if (!Number.isFinite(n) || n < 0 || n > 12) {
        return res.status(400).json({ error: 'INVALID_UNITS', message: 'Credit units must be an integer between 0 and 12.' });
      }
      const cleanUnits = Math.round(n);

      const existing = await dbGet(
        `SELECT id, name, code, credit_units FROM subjects WHERE id = $1 AND school_id = $2 AND (is_deleted = 0 OR is_deleted IS NULL) LIMIT 1`,
        `SELECT id, name, code, credit_units FROM subjects WHERE id = ? AND school_id = ? AND (is_deleted = 0 OR is_deleted IS NULL) LIMIT 1`,
        [subjectId, schoolId]
      );
      if (!existing) {
        return res.status(404).json({ error: 'NOT_FOUND', message: 'Course/Subject not found.' });
      }

      await dualWrite(
        `UPDATE subjects SET credit_units = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 AND school_id = $3`,
        `UPDATE subjects SET credit_units = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND school_id = ?`,
        [cleanUnits, subjectId, schoolId]
      );

      // Sync active non-dropped course registration snapshots if requested (default true)
      if (req.body?.sync_registrations !== false) {
        try {
          await dualWrite(
            `UPDATE student_course_registrations
             SET credit_units_snapshot = $1, updated_at = CURRENT_TIMESTAMP
             WHERE school_id = $2 AND subject_id = $3 AND status != 'DROPPED'`,
            `UPDATE student_course_registrations
             SET credit_units_snapshot = ?, updated_at = CURRENT_TIMESTAMP
             WHERE school_id = ? AND subject_id = ? AND status != 'DROPPED'`,
            [cleanUnits, schoolId, subjectId]
          );
        } catch {}
      }

      logAudit({
        actorId: req.user?.id || null,
        actorEmail: req.user?.email,
        schoolId,
        action: 'UPDATE_COURSE_CREDIT_UNITS',
        entity: 'SUBJECT',
        entityId: subjectId,
        metadata: { code: existing.code, name: existing.name, oldUnits: existing.credit_units, newUnits: cleanUnits },
      });

      const updated = await dbGet(
        `SELECT sub.*, c.name as class_name FROM subjects sub LEFT JOIN classes c ON sub.class_id = c.id WHERE sub.id = $1`,
        `SELECT sub.*, c.name as class_name FROM subjects sub LEFT JOIN classes c ON sub.class_id = c.id WHERE sub.id = ?`,
        [subjectId]
      );
      return res.json({ success: true, subject: updated });
    } catch (err: any) {
      console.error('[Credit Units Patch Error]', err);
      return res.status(500).json({
        error: 'UPDATE_UNITS_FAILED',
        message: safeClientError(err, 'Failed to update credit units.'),
      });
    }
  }
);

// ==============================================================================
// 2b. DISCOVER SCHOOL DEPARTMENTS / PROGRAMMES & BULK-ASSIGN EXISTING COURSES
// GET   /api/v1/school/departments
// PATCH /api/v1/school/subjects/bulk-assign
// ==============================================================================
courseAndBacklogRouter.get(
  '/departments',
  requireAuth,
  requireTenant,
  requireRole(ACADEMIC_READ_ROLES),
  async (req: AuthenticatedRequest, res) => {
    try {
      const schoolId = req.targetSchoolId!;
      const [arms, subjectDepts, studentDepts] = await Promise.all([
        dbAll(
          `SELECT ca.id, ca.name, ca.class_id, c.name as class_name
           FROM class_arms ca
           JOIN classes c ON ca.class_id = c.id
           WHERE ca.school_id = $1 AND (c.is_deleted = 0 OR c.is_deleted IS NULL)
           ORDER BY ca.name ASC`,
          `SELECT ca.id, ca.name, ca.class_id, c.name as class_name
           FROM class_arms ca
           JOIN classes c ON ca.class_id = c.id
           WHERE ca.school_id = ? AND (c.is_deleted = 0 OR c.is_deleted IS NULL)
           ORDER BY ca.name ASC`,
          [schoolId]
        ),
        dbAll(
          `SELECT department, COUNT(*) as course_count
           FROM subjects
           WHERE school_id = $1 AND (is_deleted = 0 OR is_deleted IS NULL)
             AND department IS NOT NULL AND TRIM(department) != ''
           GROUP BY department`,
          `SELECT department, COUNT(*) as course_count
           FROM subjects
           WHERE school_id = ? AND (is_deleted = 0 OR is_deleted IS NULL)
             AND department IS NOT NULL AND TRIM(department) != ''
           GROUP BY department`,
          [schoolId]
        ),
        dbAll(
          `SELECT COALESCE(NULLIF(TRIM(s.class_arm_name), ''), ca.name) as department, COUNT(*) as student_count
           FROM students s
           LEFT JOIN class_arms ca ON s.class_arm_id = ca.id
           WHERE s.school_id = $1 AND (s.is_deleted = 0 OR s.is_deleted IS NULL)
             AND UPPER(COALESCE(s.student_status, 'ACTIVE')) = 'ACTIVE'
             AND COALESCE(NULLIF(TRIM(s.class_arm_name), ''), ca.name) IS NOT NULL
             AND TRIM(COALESCE(NULLIF(TRIM(s.class_arm_name), ''), ca.name)) != ''
           GROUP BY COALESCE(NULLIF(TRIM(s.class_arm_name), ''), ca.name)`,
          `SELECT COALESCE(NULLIF(TRIM(s.class_arm_name), ''), ca.name) as department, COUNT(*) as student_count
           FROM students s
           LEFT JOIN class_arms ca ON s.class_arm_id = ca.id
           WHERE s.school_id = ? AND (s.is_deleted = 0 OR s.is_deleted IS NULL)
             AND UPPER(COALESCE(s.student_status, 'ACTIVE')) = 'ACTIVE'
             AND COALESCE(NULLIF(TRIM(s.class_arm_name), ''), ca.name) IS NOT NULL
             AND TRIM(COALESCE(NULLIF(TRIM(s.class_arm_name), ''), ca.name)) != ''
           GROUP BY COALESCE(NULLIF(TRIM(s.class_arm_name), ''), ca.name)`,
          [schoolId]
        ),
      ]);

      const deptMap = new Map<string, {
        name: string;
        student_count: number;
        course_count: number;
        class_arms: Array<{ id: string; class_id: string; class_name: string }>;
      }>();

      const ensureDept = (rawName: string) => {
        const clean = String(rawName || '').trim();
        if (!clean) return null;
        const key = clean.toLowerCase();
        if (!deptMap.has(key)) {
          deptMap.set(key, { name: clean, student_count: 0, course_count: 0, class_arms: [] });
        }
        return deptMap.get(key)!;
      };

      for (const a of arms) {
        const d = ensureDept(a.name);
        if (d) d.class_arms.push({ id: a.id, class_id: a.class_id, class_name: a.class_name });
      }
      for (const s of subjectDepts) {
        const d = ensureDept(s.department);
        if (d) d.course_count += Number(s.course_count || 0);
      }
      for (const st of studentDepts) {
        const d = ensureDept(st.department);
        if (d) d.student_count += Number(st.student_count || 0);
      }

      const departments = Array.from(deptMap.values()).sort((a, b) => a.name.localeCompare(b.name));
      return res.json({ success: true, departments });
    } catch (err: any) {
      console.error('[Departments Discovery Error]', err);
      return res.status(500).json({
        error: 'DEPARTMENTS_FETCH_FAILED',
        message: safeClientError(err, 'Failed to load departments.'),
      });
    }
  }
);

courseAndBacklogRouter.patch(
  '/subjects/bulk-assign',
  requireAuth,
  requireTenant,
  requireRole(ADMIN_ONLY_ROLES),
  async (req: AuthenticatedRequest, res) => {
    try {
      const schoolId = req.targetSchoolId!;
      const body = req.body || {};
      const subjectIds: string[] = Array.isArray(body.subject_ids)
        ? Array.from(new Set(body.subject_ids.map((x: any) => String(x || '').trim()).filter(Boolean)))
        : [];

      if (subjectIds.length === 0) {
        return res.status(400).json({ error: 'MISSING_SUBJECT_IDS', message: 'Select at least one course/subject to update.' });
      }
      if (subjectIds.length > 300) {
        return res.status(400).json({ error: 'BATCH_TOO_LARGE', message: 'Maximum 300 courses can be updated at once.' });
      }

      const hasDept = Object.prototype.hasOwnProperty.call(body, 'department');
      const hasClass = Object.prototype.hasOwnProperty.call(body, 'class_id');
      const hasSem = Object.prototype.hasOwnProperty.call(body, 'semester_tag');
      const hasType = Object.prototype.hasOwnProperty.call(body, 'course_type');
      const hasUnits = Object.prototype.hasOwnProperty.call(body, 'credit_units');

      if (!hasDept && !hasClass && !hasSem && !hasType && !hasUnits) {
        return res.status(400).json({
          error: 'NO_CHANGES',
          message: 'Specify at least one field to update (department, class_id, semester_tag, course_type, or credit_units).',
        });
      }

      const cleanDept = hasDept
        ? (body.department && String(body.department).trim() ? String(body.department).trim().slice(0, 120) : null)
        : undefined;
      const cleanClassId = hasClass
        ? (body.class_id && String(body.class_id).trim() ? String(body.class_id).trim() : null)
        : undefined;
      const cleanSem = hasSem ? (normalizeSemesterTag(body.semester_tag) || null) : undefined;
      const cleanType = hasType ? sanitizeCourseType(body.course_type) : undefined;
      const cleanUnits = hasUnits ? sanitizeCreditUnits(body.credit_units, 3) : undefined;

      let updatedCount = 0;
      const skipped: Array<{ id: string; reason: string }> = [];

      for (const sid of subjectIds) {
        const existing = await dbGet(
          `SELECT * FROM subjects WHERE id = $1 AND school_id = $2 AND (is_deleted = 0 OR is_deleted IS NULL) LIMIT 1`,
          `SELECT * FROM subjects WHERE id = ? AND school_id = ? AND (is_deleted = 0 OR is_deleted IS NULL) LIMIT 1`,
          [sid, schoolId]
        );
        if (!existing) continue;

        const nextDept = hasDept ? cleanDept! : existing.department;
        const nextClass = hasClass ? cleanClassId! : existing.class_id;
        const nextSem = hasSem ? cleanSem! : existing.semester_tag;
        const nextType = hasType ? cleanType! : (existing.course_type || 'CORE');
        const nextUnits = hasUnits ? cleanUnits! : (existing.credit_units ?? 3);

        try {
          await dualWrite(
            `UPDATE subjects
             SET department = $1, class_id = $2, semester_tag = $3, course_type = $4, credit_units = $5, updated_at = CURRENT_TIMESTAMP
             WHERE id = $6 AND school_id = $7`,
            `UPDATE subjects
             SET department = ?, class_id = ?, semester_tag = ?, course_type = ?, credit_units = ?, updated_at = CURRENT_TIMESTAMP
             WHERE id = ? AND school_id = ?`,
            [nextDept, nextClass, nextSem, nextType, nextUnits, sid, schoolId]
          );
          if (hasUnits) {
            try {
              await dualWrite(
                `UPDATE student_course_registrations SET credit_units_snapshot = $1, updated_at = CURRENT_TIMESTAMP
                 WHERE school_id = $2 AND subject_id = $3 AND status != 'DROPPED'`,
                `UPDATE student_course_registrations SET credit_units_snapshot = ?, updated_at = CURRENT_TIMESTAMP
                 WHERE school_id = ? AND subject_id = ? AND status != 'DROPPED'`,
                [nextUnits, schoolId, sid]
              );
            } catch {}
          }
          updatedCount += 1;
        } catch (err: any) {
          skipped.push({ id: sid, reason: `"${existing.name}" already exists in the target department/level/semester scope.` });
        }
      }

      logAudit({
        actorId: req.user?.id || null,
        actorEmail: req.user?.email,
        schoolId,
        action: 'BULK_ASSIGN_SUBJECTS',
        entity: 'SUBJECT',
        metadata: { updatedCount, skippedCount: skipped.length, department: cleanDept, class_id: cleanClassId, semester_tag: cleanSem },
      });

      return res.json({
        success: true,
        updatedCount,
        skipped,
        message: `Updated ${updatedCount} course(s)/subject(s)${skipped.length ? ` (${skipped.length} skipped due to scope conflict)` : ''}.`,
      });
    } catch (err: any) {
      console.error('[Bulk Assign Subjects Error]', err);
      return res.status(500).json({
        error: 'BULK_ASSIGN_FAILED',
        message: safeClientError(err, 'Failed to bulk update courses.'),
      });
    }
  }
);

// ==============================================================================
// 3. STUDENT COURSE / SUBJECT REGISTRATIONS (Bulk & Individual, Current or Historical)
// GET    /api/v1/school/course-registrations
// POST   /api/v1/school/course-registrations/bulk
// DELETE /api/v1/school/course-registrations/:id
// ==============================================================================
// Ensure standard semesters/terms exist for any academic session (e.g. 2024/2025 -> 1st & 2nd Semester)
courseAndBacklogRouter.post(
  '/academic-sessions/:id/ensure-terms',
  requireAuth,
  requireTenant,
  requireRole(ADMIN_ONLY_ROLES),
  async (req: AuthenticatedRequest, res) => {
    try {
      const schoolId = req.targetSchoolId!;
      const sessionId = req.params.id;
      const { term_names } = req.body || {};

      const session = await dbGet(
        `SELECT * FROM academic_sessions WHERE id = $1 AND school_id = $2 LIMIT 1`,
        `SELECT * FROM academic_sessions WHERE id = ? AND school_id = ? LIMIT 1`,
        [sessionId, schoolId]
      );
      if (!session) {
        return res.status(404).json({ error: 'SESSION_NOT_FOUND', message: 'Academic session not found.' });
      }

      let desiredLabels: string[] = [];
      if (Array.isArray(term_names) && term_names.length > 0) {
        desiredLabels = term_names.map((t: any) => String(t || '').trim()).filter(Boolean).slice(0, 6);
      } else {
        const [school, tenantSettings] = await Promise.all([
          dbGet(`SELECT id, name, type FROM schools WHERE id = $1 LIMIT 1`, `SELECT id, name, type FROM schools WHERE id = ? LIMIT 1`, [schoolId]),
          dbGet(
            `SELECT institution_category, academic_cycle_type, cycle_labels_json, grading_mode, terminology_json FROM school_settings WHERE school_id = $1 LIMIT 1`,
            `SELECT institution_category, academic_cycle_type, cycle_labels_json, grading_mode, terminology_json FROM school_settings WHERE school_id = ? LIMIT 1`,
            [schoolId]
          ),
        ]);
        const profile = resolveInstitutionProfile(school, tenantSettings);
        desiredLabels =
          Array.isArray(profile.cycleLabels) && profile.cycleLabels.length > 0
            ? profile.cycleLabels
            : profile.cycleType === 'SEMESTER'
            ? ['1st Semester', '2nd Semester']
            : ['1st Term', '2nd Term', '3rd Term'];
      }

      const existingTerms = await dbAll(
        `SELECT * FROM terms WHERE school_id = $1 AND academic_session_id = $2 ORDER BY name ASC, created_at ASC`,
        `SELECT * FROM terms WHERE school_id = ? AND academic_session_id = ? ORDER BY name ASC, created_at ASC`,
        [schoolId, sessionId]
      );

      const normTermKey = (v: string) =>
        v
          .toLowerCase()
          .replace(/\bfirst\b/g, '1st')
          .replace(/\bsecond\b/g, '2nd')
          .replace(/\bthird\b/g, '3rd')
          .replace(/\s+/g, ' ')
          .trim();
      const existingKeys = new Set(existingTerms.map((t: any) => normTermKey(String(t.name || ''))));

      let createdCount = 0;
      for (const label of desiredLabels) {
        if (existingKeys.has(normTermKey(label))) continue;
        const termId = newId('trm');
        const termStatus =
          String(session.status || '').toUpperCase() === 'COMPLETED' || String(session.status || '').toUpperCase() === 'ARCHIVED'
            ? 'COMPLETED'
            : 'UPCOMING';
        await dualWrite(
          `INSERT INTO terms (id, school_id, academic_session_id, name, start_date, end_date, status, created_at, updated_at)
           VALUES ($1, $2, $3, $4, NULL, NULL, $5, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
          `INSERT INTO terms (id, school_id, academic_session_id, name, start_date, end_date, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, NULL, NULL, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
          [termId, schoolId, sessionId, label, termStatus]
        );
        existingKeys.add(normTermKey(label));
        createdCount += 1;
      }

      const terms = await dbAll(
        `SELECT * FROM terms WHERE school_id = $1 AND academic_session_id = $2 ORDER BY name ASC, created_at ASC`,
        `SELECT * FROM terms WHERE school_id = ? AND academic_session_id = ? ORDER BY name ASC, created_at ASC`,
        [schoolId, sessionId]
      );

      return res.json({
        success: true,
        session_id: sessionId,
        createdCount,
        terms,
        message:
          createdCount > 0
            ? `Added ${createdCount} missing cycle(s) (${desiredLabels.join(' & ')}) to ${session.name}.`
            : `${session.name} already has all ${terms.length} cycle(s) configured.`,
      });
    } catch (err: any) {
      console.error('[Ensure Session Terms Error]', err);
      return res.status(500).json({ error: 'ENSURE_TERMS_FAILED', message: safeClientError(err) });
    }
  }
);

// Session x Department Course Registration Matrix (Overview of every configured session + department + semesters)
courseAndBacklogRouter.get(
  '/course-registrations/matrix',
  requireAuth,
  requireTenant,
  requireRole(ACADEMIC_READ_ROLES),
  async (req: AuthenticatedRequest, res) => {
    try {
      const schoolId = req.targetSchoolId!;
      const rows = await dbAll(
        `SELECT r.academic_session_id, ses.name as session_name, ses.status as session_status,
                r.term_id, t.name as term_name,
                COALESCE(r.class_id, s.class_id) as class_id,
                COALESCE(c.name, s.class_name) as class_name,
                COALESCE(NULLIF(TRIM(s.class_arm_name), ''), ca.name, 'General / Unassigned') as department,
                r.student_id, r.subject_id
         FROM student_course_registrations r
         JOIN students s ON r.student_id = s.id AND (s.is_deleted = 0 OR s.is_deleted IS NULL)
         LEFT JOIN class_arms ca ON s.class_arm_id = ca.id
         LEFT JOIN classes c ON COALESCE(r.class_id, s.class_id) = c.id
         LEFT JOIN academic_sessions ses ON r.academic_session_id = ses.id
         LEFT JOIN terms t ON r.term_id = t.id
         WHERE r.school_id = $1 AND r.status != 'DROPPED'`,
        `SELECT r.academic_session_id, ses.name as session_name, ses.status as session_status,
                r.term_id, t.name as term_name,
                COALESCE(r.class_id, s.class_id) as class_id,
                COALESCE(c.name, s.class_name) as class_name,
                COALESCE(NULLIF(TRIM(s.class_arm_name), ''), ca.name, 'General / Unassigned') as department,
                r.student_id, r.subject_id
         FROM student_course_registrations r
         JOIN students s ON r.student_id = s.id AND (s.is_deleted = 0 OR s.is_deleted IS NULL)
         LEFT JOIN class_arms ca ON s.class_arm_id = ca.id
         LEFT JOIN classes c ON COALESCE(r.class_id, s.class_id) = c.id
         LEFT JOIN academic_sessions ses ON r.academic_session_id = ses.id
         LEFT JOIN terms t ON r.term_id = t.id
         WHERE r.school_id = ? AND r.status != 'DROPPED'`,
        [schoolId]
      );

      const map = new Map<
        string,
        {
          academic_session_id: string;
          session_name: string;
          session_status: string;
          department: string;
          class_ids: Set<string>;
          class_names: Set<string>;
          students: Set<string>;
          subjects: Set<string>;
          terms: Map<string, { term_id: string; term_name: string; registrations_count: number }>;
          registrations_count: number;
        }
      >();

      for (const r of rows) {
        if (!r.academic_session_id) continue;
        const dept = String(r.department || 'General / Unassigned').trim() || 'General / Unassigned';
        const key = `${r.academic_session_id}::${dept.toLowerCase()}`;
        if (!map.has(key)) {
          map.set(key, {
            academic_session_id: r.academic_session_id,
            session_name: r.session_name || 'Session',
            session_status: r.session_status || 'COMPLETED',
            department: dept,
            class_ids: new Set(),
            class_names: new Set(),
            students: new Set(),
            subjects: new Set(),
            terms: new Map(),
            registrations_count: 0,
          });
        }
        const entry = map.get(key)!;
        if (r.class_id) entry.class_ids.add(r.class_id);
        if (r.class_name) entry.class_names.add(r.class_name);
        if (r.student_id) entry.students.add(r.student_id);
        if (r.subject_id) entry.subjects.add(r.subject_id);
        entry.registrations_count += 1;
        if (r.term_id) {
          const existingTerm = entry.terms.get(r.term_id) || {
            term_id: r.term_id,
            term_name: r.term_name || 'Cycle',
            registrations_count: 0,
          };
          existingTerm.registrations_count += 1;
          entry.terms.set(r.term_id, existingTerm);
        }
      }

      const matrix = Array.from(map.values())
        .map((m) => ({
          academic_session_id: m.academic_session_id,
          session_name: m.session_name,
          session_status: m.session_status,
          department: m.department,
          class_names: Array.from(m.class_names).sort((a, b) => a.localeCompare(b)),
          students_count: m.students.size,
          courses_count: m.subjects.size,
          registrations_count: m.registrations_count,
          terms: Array.from(m.terms.values()).sort((a, b) => a.term_name.localeCompare(b.term_name)),
        }))
        .sort((a, b) => b.session_name.localeCompare(a.session_name) || a.department.localeCompare(b.department));

      return res.json({ success: true, matrix });
    } catch (err: any) {
      console.error('[Course Registrations Matrix Error]', err);
      return res.status(500).json({ error: 'MATRIX_FAILED', message: safeClientError(err) });
    }
  }
);

courseAndBacklogRouter.get(
  '/course-registrations',
  requireAuth,
  requireTenant,
  requireRole(ACADEMIC_READ_ROLES),
  async (req: AuthenticatedRequest, res) => {
    const schoolId = req.targetSchoolId!;
    const { academic_session_id, term_id, class_id, student_id, subject_id, department, class_arm_id } = req.query as Record<string, string>;

    const params: any[] = [schoolId];
    let pgSql = `
      SELECT r.*,
             s.full_name as student_name, s.admission_number,
             s.class_arm_id as student_class_arm_id,
             COALESCE(NULLIF(TRIM(s.class_arm_name), ''), ca.name) as student_department,
             COALESCE(c.name, s.class_name) as class_name,
             sub.name as subject_name, sub.code as subject_code,
             sub.department as subject_department,
             COALESCE(r.credit_units_snapshot, sub.credit_units, 3) as credit_units,
             sub.course_type,
             sub.semester_tag,
             ses.name as session_name,
             t.name as term_name
      FROM student_course_registrations r
      JOIN students s ON r.student_id = s.id
      LEFT JOIN class_arms ca ON s.class_arm_id = ca.id
      JOIN subjects sub ON r.subject_id = sub.id
      LEFT JOIN classes c ON COALESCE(r.class_id, s.class_id) = c.id
      LEFT JOIN academic_sessions ses ON r.academic_session_id = ses.id
      LEFT JOIN terms t ON r.term_id = t.id
      WHERE r.school_id = $1 AND r.status != 'DROPPED' AND (s.is_deleted = 0 OR s.is_deleted IS NULL)
    `;
    let sqSql = `
      SELECT r.*,
             s.full_name as student_name, s.admission_number,
             s.class_arm_id as student_class_arm_id,
             COALESCE(NULLIF(TRIM(s.class_arm_name), ''), ca.name) as student_department,
             COALESCE(c.name, s.class_name) as class_name,
             sub.name as subject_name, sub.code as subject_code,
             sub.department as subject_department,
             COALESCE(r.credit_units_snapshot, sub.credit_units, 3) as credit_units,
             sub.course_type,
             sub.semester_tag,
             ses.name as session_name,
             t.name as term_name
      FROM student_course_registrations r
      JOIN students s ON r.student_id = s.id
      LEFT JOIN class_arms ca ON s.class_arm_id = ca.id
      JOIN subjects sub ON r.subject_id = sub.id
      LEFT JOIN classes c ON COALESCE(r.class_id, s.class_id) = c.id
      LEFT JOIN academic_sessions ses ON r.academic_session_id = ses.id
      LEFT JOIN terms t ON r.term_id = t.id
      WHERE r.school_id = ? AND r.status != 'DROPPED' AND (s.is_deleted = 0 OR s.is_deleted IS NULL)
    `;

    let pIdx = 2;
    if (academic_session_id) {
      pgSql += ` AND r.academic_session_id = $${pIdx++}`;
      sqSql += ` AND r.academic_session_id = ?`;
      params.push(academic_session_id);
    }
    if (term_id) {
      pgSql += ` AND r.term_id = $${pIdx++}`;
      sqSql += ` AND r.term_id = ?`;
      params.push(term_id);
    }
    if (class_id) {
      pgSql += ` AND COALESCE(r.class_id, s.class_id) = $${pIdx++}`;
      sqSql += ` AND COALESCE(r.class_id, s.class_id) = ?`;
      params.push(class_id);
    }
    if (class_arm_id) {
      pgSql += ` AND s.class_arm_id = $${pIdx++}`;
      sqSql += ` AND s.class_arm_id = ?`;
      params.push(class_arm_id);
    }
    if (department && department.trim()) {
      pgSql += ` AND LOWER(TRIM(COALESCE(NULLIF(TRIM(s.class_arm_name), ''), ca.name, ''))) = LOWER(TRIM($${pIdx++}))`;
      sqSql += ` AND LOWER(TRIM(COALESCE(NULLIF(TRIM(s.class_arm_name), ''), ca.name, ''))) = LOWER(TRIM(?))`;
      params.push(department.trim());
    }
    if (student_id) {
      pgSql += ` AND r.student_id = $${pIdx++}`;
      sqSql += ` AND r.student_id = ?`;
      params.push(student_id);
    }
    if (subject_id) {
      pgSql += ` AND r.subject_id = $${pIdx++}`;
      sqSql += ` AND r.subject_id = ?`;
      params.push(subject_id);
    }

    pgSql += ` ORDER BY s.full_name ASC, t.name ASC, sub.code ASC`;
    sqSql += ` ORDER BY s.full_name ASC, t.name ASC, sub.code ASC`;

    const registrations = await dbAll(pgSql, sqSql, params);

    const acadSettings: any = await getSchoolAcademicSettings(schoolId);
    const maxUnits = Number(acadSettings.max_credit_units_per_cycle ?? 24);
    const minUnits = Number(acadSettings.min_credit_units_per_cycle ?? 12);

    // Aggregate per-student load summary (including per-semester/term breakdown for full-session views)
    const byStudent = new Map<string, {
      student_id: string;
      student_name: string;
      admission_number: string | null;
      class_name: string | null;
      department: string | null;
      courses_count: number;
      total_credit_units: number;
      exceeds_max_units: boolean;
      term_breakdown: Array<{
        term_id: string;
        term_name: string;
        courses_count: number;
        total_credit_units: number;
        exceeds_max_units: boolean;
      }>;
      courses: any[];
    }>();

    const byDept = new Map<string, { department: string; students: Set<string>; registrations_count: number }>();

    for (const r of registrations) {
      if (!byStudent.has(r.student_id)) {
        byStudent.set(r.student_id, {
          student_id: r.student_id,
          student_name: r.student_name,
          admission_number: r.admission_number,
          class_name: r.class_name,
          department: r.student_department || null,
          courses_count: 0,
          total_credit_units: 0,
          exceeds_max_units: false,
          term_breakdown: [],
          courses: [],
        });
      }
      const entry = byStudent.get(r.student_id)!;
      const units = Number(r.credit_units ?? 3);
      entry.courses_count += 1;
      entry.total_credit_units += units;
      entry.courses.push(r);

      const deptKey = String(r.student_department || 'Unassigned').trim() || 'Unassigned';
      if (!byDept.has(deptKey)) {
        byDept.set(deptKey, { department: deptKey, students: new Set(), registrations_count: 0 });
      }
      const deptAgg = byDept.get(deptKey)!;
      deptAgg.students.add(r.student_id);
      deptAgg.registrations_count += 1;

      const tId = r.term_id || 'unknown';
      const tName = r.term_name || 'Cycle';
      let tb = entry.term_breakdown.find((x) => x.term_id === tId);
      if (!tb) {
        tb = { term_id: tId, term_name: tName, courses_count: 0, total_credit_units: 0, exceeds_max_units: false };
        entry.term_breakdown.push(tb);
      }
      tb.courses_count += 1;
      tb.total_credit_units += units;
      tb.exceeds_max_units = tb.total_credit_units > maxUnits;
      // In full-session combined view (no term_id filter), flag overload only if any single semester exceeds maxUnits
      entry.exceeds_max_units = term_id
        ? entry.total_credit_units > maxUnits
        : entry.term_breakdown.some((x) => x.exceeds_max_units);
    }

    const departmentSummaries = Array.from(byDept.values())
      .map((d) => ({
        department: d.department,
        registered_students_count: d.students.size,
        registrations_count: d.registrations_count,
      }))
      .sort((a, b) => a.department.localeCompare(b.department));

    return res.json({
      success: true,
      count: registrations.length,
      registrations,
      studentSummaries: Array.from(byStudent.values()),
      departmentSummaries,
      policy: { min_credit_units_per_cycle: minUnits, max_credit_units_per_cycle: maxUnits },
    });
  }
);

courseAndBacklogRouter.post(
  '/course-registrations/bulk',
  requireAuth,
  requireTenant,
  requireRole(ADMIN_ONLY_ROLES),
  async (req: AuthenticatedRequest, res) => {
    try {
      const schoolId = req.targetSchoolId!;
      const actorId = req.user?.id || null;
      const {
        academic_session_id,
        term_id,
        term_ids,
        auto_match_semester_tag = true,
        class_id,
        class_arm_id,
        department,
        student_ids,
        subject_ids,
        registration_type = 'REGULAR',
      } = req.body || {};

      const requestedTermIds: string[] = Array.from(
        new Set(
          [
            ...(Array.isArray(term_ids) ? term_ids : []),
            ...(term_id ? [term_id] : []),
          ]
            .map((id: any) => String(id || '').trim())
            .filter(Boolean)
        )
      );

      if (!academic_session_id || requestedTermIds.length === 0) {
        return res.status(400).json({
          error: 'MISSING_CYCLE',
          message: 'Select both Academic Session and at least one Term / Semester for course registration.',
        });
      }
      if (!Array.isArray(subject_ids) || subject_ids.length === 0) {
        return res.status(400).json({
          error: 'MISSING_SUBJECTS',
          message: 'Select at least one course or subject to register.',
        });
      }

      // Verify session & all requested terms belong to tenant & session
      const ses = await dbGet(
        `SELECT id, name FROM academic_sessions WHERE id = $1 AND school_id = $2 LIMIT 1`,
        `SELECT id, name FROM academic_sessions WHERE id = ? AND school_id = ? LIMIT 1`,
        [academic_session_id, schoolId]
      );
      if (!ses) {
        return res.status(404).json({ error: 'CYCLE_NOT_FOUND', message: 'Academic session not found.' });
      }

      const targetTerms: Array<{ id: string; name: string; canonicalTag: string }> = [];
      for (const tid of requestedTermIds) {
        const t = await dbGet(
          `SELECT id, name, academic_session_id FROM terms WHERE id = $1 AND school_id = $2 LIMIT 1`,
          `SELECT id, name, academic_session_id FROM terms WHERE id = ? AND school_id = ? LIMIT 1`,
          [tid, schoolId]
        );
        if (t && (!t.academic_session_id || t.academic_session_id === academic_session_id)) {
          targetTerms.push({
            id: t.id,
            name: t.name,
            canonicalTag: normalizeSemesterTag(t.name),
          });
        }
      }
      if (targetTerms.length === 0) {
        return res.status(404).json({
          error: 'CYCLE_NOT_FOUND',
          message: 'Selected term/semester was not found for this academic session.',
        });
      }
      const targetTermIdSet = new Set(targetTerms.map((t) => t.id));

      // Resolve target students: explicit student_ids[] OR all active students in (class_id + optional department/class_arm_id)
      const cleanDeptFilter = department && String(department).trim() ? String(department).trim() : null;
      const cleanArmIdFilter = class_arm_id && String(class_arm_id).trim() ? String(class_arm_id).trim() : null;

      let targetStudents: any[] = [];
      if (Array.isArray(student_ids) && student_ids.length > 0) {
        const cleanIds = Array.from(new Set(student_ids.map((id: any) => String(id).trim()).filter(Boolean)));
        for (const sid of cleanIds) {
          const st = await dbGet(
            `SELECT s.id, s.full_name, s.class_id, s.class_arm_id,
                    COALESCE(NULLIF(TRIM(s.class_arm_name), ''), ca.name) as class_arm_name
             FROM students s
             LEFT JOIN class_arms ca ON s.class_arm_id = ca.id
             WHERE s.id = $1 AND s.school_id = $2 AND (s.is_deleted = 0 OR s.is_deleted IS NULL) LIMIT 1`,
            `SELECT s.id, s.full_name, s.class_id, s.class_arm_id,
                    COALESCE(NULLIF(TRIM(s.class_arm_name), ''), ca.name) as class_arm_name
             FROM students s
             LEFT JOIN class_arms ca ON s.class_arm_id = ca.id
             WHERE s.id = ? AND s.school_id = ? AND (s.is_deleted = 0 OR s.is_deleted IS NULL) LIMIT 1`,
            [sid, schoolId]
          );
          if (st) targetStudents.push(st);
        }
      } else if (class_id || cleanArmIdFilter || cleanDeptFilter) {
        const sParams: any[] = [schoolId];
        let sPg = `SELECT s.id, s.full_name, s.class_id, s.class_arm_id,
                          COALESCE(NULLIF(TRIM(s.class_arm_name), ''), ca.name) as class_arm_name
                   FROM students s
                   LEFT JOIN class_arms ca ON s.class_arm_id = ca.id
                   WHERE s.school_id = $1
                     AND UPPER(COALESCE(s.student_status, 'ACTIVE')) = 'ACTIVE'
                     AND (s.is_deleted = 0 OR s.is_deleted IS NULL)`;
        let sSq = `SELECT s.id, s.full_name, s.class_id, s.class_arm_id,
                          COALESCE(NULLIF(TRIM(s.class_arm_name), ''), ca.name) as class_arm_name
                   FROM students s
                   LEFT JOIN class_arms ca ON s.class_arm_id = ca.id
                   WHERE s.school_id = ?
                     AND UPPER(COALESCE(s.student_status, 'ACTIVE')) = 'ACTIVE'
                     AND (s.is_deleted = 0 OR s.is_deleted IS NULL)`;
        let idx = 2;
        if (class_id) {
          sPg += ` AND s.class_id = $${idx++}`;
          sSq += ` AND s.class_id = ?`;
          sParams.push(class_id);
        }
        if (cleanArmIdFilter) {
          sPg += ` AND s.class_arm_id = $${idx++}`;
          sSq += ` AND s.class_arm_id = ?`;
          sParams.push(cleanArmIdFilter);
        } else if (cleanDeptFilter) {
          sPg += ` AND LOWER(TRIM(COALESCE(NULLIF(TRIM(s.class_arm_name), ''), ca.name, ''))) = LOWER(TRIM($${idx++}))`;
          sSq += ` AND LOWER(TRIM(COALESCE(NULLIF(TRIM(s.class_arm_name), ''), ca.name, ''))) = LOWER(TRIM(?))`;
          sParams.push(cleanDeptFilter);
        }
        targetStudents = await dbAll(sPg, sSq, sParams);
      }

      if (targetStudents.length === 0) {
        return res.status(400).json({
          error: 'NO_TARGET_STUDENTS',
          message: cleanDeptFilter
            ? `No active students found in the selected level & "${cleanDeptFilter}" department. Assign students to this department or pick specific learners.`
            : 'No matching students selected for course registration.',
        });
      }

      // Validate subjects belong to tenant and resolve target term(s) per subject
      const validSubjects: Array<{
        id: string;
        credit_units: number;
        registration_type: string;
        targetTermIds: string[];
      }> = [];
      const cleanRegType = ['REGULAR', 'CARRYOVER', 'ELECTIVE', 'HISTORICAL'].includes(String(registration_type).toUpperCase())
        ? String(registration_type).toUpperCase()
        : 'REGULAR';

      for (const item of subject_ids) {
        const subId = typeof item === 'string' ? item : item?.subject_id || item?.id;
        if (!subId) continue;
        const sub = await dbGet(
          `SELECT id, credit_units, semester_tag FROM subjects WHERE id = $1 AND school_id = $2 AND (is_deleted = 0 OR is_deleted IS NULL) LIMIT 1`,
          `SELECT id, credit_units, semester_tag FROM subjects WHERE id = ? AND school_id = ? AND (is_deleted = 0 OR is_deleted IS NULL) LIMIT 1`,
          [subId, schoolId]
        );
        if (!sub) continue;
        const customUnits = typeof item === 'object' && item?.credit_units !== undefined
          ? sanitizeCreditUnits(item.credit_units, Number(sub.credit_units ?? 3))
          : Number(sub.credit_units ?? 3);
        const itemType = typeof item === 'object' && item?.registration_type
          ? String(item.registration_type).toUpperCase()
          : cleanRegType;

        // Route each course to either explicit item.term_id, matching semester_tag term, or all targetTerms
        let resolvedTermIds: string[] = [];
        const explicitItemTermId = typeof item === 'object' && item?.term_id ? String(item.term_id).trim() : '';
        if (explicitItemTermId && targetTermIdSet.has(explicitItemTermId)) {
          resolvedTermIds = [explicitItemTermId];
        } else if (targetTerms.length === 1) {
          resolvedTermIds = [targetTerms[0].id];
        } else if (auto_match_semester_tag !== false) {
          const subSemTag = normalizeSemesterTag(sub.semester_tag);
          if (subSemTag) {
            const matched = targetTerms.filter((t) => t.canonicalTag === subSemTag).map((t) => t.id);
            resolvedTermIds = matched.length > 0 ? matched : targetTerms.map((t) => t.id);
          } else {
            // Applies across all semesters -> register into every selected target term
            resolvedTermIds = targetTerms.map((t) => t.id);
          }
        } else {
          resolvedTermIds = targetTerms.map((t) => t.id);
        }

        validSubjects.push({
          id: sub.id,
          credit_units: customUnits,
          registration_type: itemType,
          targetTermIds: resolvedTermIds,
        });
      }

      if (validSubjects.length === 0) {
        return res.status(400).json({ error: 'NO_VALID_SUBJECTS', message: 'None of the selected courses were found.' });
      }

      const touchedTermIds = new Set<string>();
      const pendingRegRows: CourseRegBatchRow[] = [];
      for (const stu of targetStudents) {
        const regClassId = class_id || stu.class_id || null;
        for (const sub of validSubjects) {
          for (const resolvedTermId of sub.targetTermIds) {
            touchedTermIds.add(resolvedTermId);
            pendingRegRows.push({
              id: newId('creg'),
              school_id: schoolId,
              student_id: stu.id,
              academic_session_id,
              term_id: resolvedTermId,
              class_id: regClassId,
              subject_id: sub.id,
              credit_units_snapshot: sub.credit_units,
              registration_type: sub.registration_type,
              status: 'REGISTERED',
              registered_by: actorId,
            });
          }
        }
      }
      const registeredCount = await batchUpsertCourseRegistrations(pendingRegRows);

      const affectedTerms = targetTerms.filter((t) => touchedTermIds.has(t.id));
      const termsSummary = affectedTerms.map((t) => t.name).join(' & ');

      logAudit({
        actorId,
        actorEmail: req.user?.email,
        schoolId,
        action: 'BULK_REGISTER_STUDENT_COURSES',
        entity: 'COURSE_REGISTRATION',
        metadata: {
          session: ses.name,
          terms: affectedTerms.map((t) => t.name),
          department: cleanDeptFilter,
          studentsCount: targetStudents.length,
          coursesCount: validSubjects.length,
          registeredCount,
          registrationType: cleanRegType,
        },
      });

      return res.status(201).json({
        success: true,
        message: `Registered ${validSubjects.length} course(s)/subject(s) for ${targetStudents.length} learner(s) in ${ses.name} (${termsSummary})${cleanDeptFilter ? ` · ${cleanDeptFilter}` : ''}.`,
        registeredCount,
        studentsAffected: targetStudents.length,
        coursesPerStudent: validSubjects.length,
        termsAffected: affectedTerms.map((t) => ({ id: t.id, name: t.name })),
      });
    } catch (err: any) {
      console.error('[Bulk Course Registration Error]', err);
      return res.status(500).json({
        error: 'COURSE_REG_FAILED',
        message: safeClientError(err, 'Failed to bulk register student courses.'),
      });
    }
  }
);

courseAndBacklogRouter.delete(
  '/course-registrations/:id',
  requireAuth,
  requireTenant,
  requireRole(ADMIN_ONLY_ROLES),
  async (req: AuthenticatedRequest, res) => {
    const schoolId = req.targetSchoolId!;
    const regId = req.params.id;
    const existing = await dbGet(
      `SELECT id FROM student_course_registrations WHERE id = $1 AND school_id = $2 LIMIT 1`,
      `SELECT id FROM student_course_registrations WHERE id = ? AND school_id = ? LIMIT 1`,
      [regId, schoolId]
    );
    if (!existing) {
      return res.status(404).json({ error: 'NOT_FOUND', message: 'Course registration entry not found.' });
    }
    await dualWrite(
      `UPDATE student_course_registrations SET status = 'DROPPED', updated_at = CURRENT_TIMESTAMP WHERE id = $1 AND school_id = $2`,
      `UPDATE student_course_registrations SET status = 'DROPPED', updated_at = CURRENT_TIMESTAMP WHERE id = ? AND school_id = ?`,
      [regId, schoolId]
    );
    return res.json({ success: true, message: 'Course registration dropped.' });
  }
);

// ==============================================================================
// 4. BULK RESULTS & HISTORICAL / CURRENT-YEAR UPLOAD ENGINE
// POST /api/v1/school/historical-backlog/preview
// POST /api/v1/school/historical-backlog/import
// Supports ALL school types (Primary, Secondary, and Tertiary) for uploading
// semester, term, or full-session results for EITHER previous academic years OR
// the current active academic year — with canonical cycle matching, optional
// automatic Term/Semester & Full-Session Report Card generation, and zero-distortion
// protection so past-year uploads never move learners out of their current class!
// ==============================================================================
interface BacklogRowInput {
  admission_number?: string;
  student_id?: string;
  student_name?: string;
  session_name?: string;
  term_name?: string;
  class_name?: string;
  department?: string;
  subject_code?: string;
  subject_name?: string;
  credit_units?: number | string;
  ca_score?: number | string | null;
  exam_score?: number | string | null;
  total_score?: number | string | null;
}

function normalizeCanonicalCycleRank(name?: string | null): number | null {
  const lower = String(name || '').trim().toLowerCase();
  if (!lower) return null;
  if (/(^|\b)(1st|first|one|i|harmattan|sem\s*1|term\s*1|t1|s1)(\b|$)/i.test(lower)) return 1;
  if (/(^|\b)(2nd|second|two|ii|rain|sem\s*2|term\s*2|t2|s2)(\b|$)/i.test(lower)) return 2;
  if (/(^|\b)(3rd|third|three|iii|summer|sem\s*3|term\s*3|t3|s3)(\b|$)/i.test(lower)) return 3;
  return null;
}

function findMatchingTermInSession(terms: any[], sessionId: string, termName: string): any | null {
  const lowerTarget = termName.trim().toLowerCase();
  const sessionTerms = terms.filter((t) => t.academic_session_id === sessionId);
  const exact = sessionTerms.find((t) => String(t.name || '').trim().toLowerCase() === lowerTarget);
  if (exact) return exact;
  const targetRank = normalizeCanonicalCycleRank(termName);
  if (targetRank !== null) {
    const byRank = sessionTerms.find((t) => normalizeCanonicalCycleRank(t.name) === targetRank);
    if (byRank) return byRank;
  }
  return null;
}

async function analyzeBacklogRows(schoolId: string, rows: BacklogRowInput[]) {
  const students = await dbAll(
    `SELECT s.id, s.admission_number, s.full_name, s.class_id, s.class_name,
            s.class_arm_id, COALESCE(NULLIF(TRIM(s.class_arm_name), ''), ca.name, '') as class_arm_name
     FROM students s
     LEFT JOIN class_arms ca ON s.class_arm_id = ca.id
     WHERE s.school_id = $1 AND (s.is_deleted = 0 OR s.is_deleted IS NULL)`,
    `SELECT s.id, s.admission_number, s.full_name, s.class_id, s.class_name,
            s.class_arm_id, COALESCE(NULLIF(TRIM(s.class_arm_name), ''), ca.name, '') as class_arm_name
     FROM students s
     LEFT JOIN class_arms ca ON s.class_arm_id = ca.id
     WHERE s.school_id = ? AND (s.is_deleted = 0 OR s.is_deleted IS NULL)`,
    [schoolId]
  );
  const stuById = new Map(students.map((s) => [s.id, s]));
  const stuByAdm = new Map(
    students
      .filter((s) => s.admission_number)
      .map((s) => [String(s.admission_number).trim().toLowerCase(), s])
  );
  const stuByNameBuckets = new Map<string, any[]>();
  for (const s of students) {
    const key = String(s.full_name || '').trim().replace(/\s+/g, ' ').toLowerCase();
    if (!key) continue;
    if (!stuByNameBuckets.has(key)) stuByNameBuckets.set(key, []);
    stuByNameBuckets.get(key)!.push(s);
  }
  const resolveUniqueByName = (rawName?: string | null) => {
    const key = String(rawName || '').trim().replace(/\s+/g, ' ').toLowerCase();
    if (!key) return null;
    const list = stuByNameBuckets.get(key);
    return list && list.length === 1 ? list[0] : null;
  };

  const sessions = await dbAll(
    `SELECT id, name, status FROM academic_sessions WHERE school_id = $1`,
    `SELECT id, name, status FROM academic_sessions WHERE school_id = ?`,
    [schoolId]
  );
  const sesByName = new Map(sessions.map((s) => [String(s.name || '').trim().toLowerCase(), s]));

  const terms = await dbAll(
    `SELECT id, name, academic_session_id, status FROM terms WHERE school_id = $1`,
    `SELECT id, name, academic_session_id, status FROM terms WHERE school_id = ?`,
    [schoolId]
  );

  const classes = await dbAll(
    `SELECT id, name FROM classes WHERE school_id = $1 AND (is_deleted = 0 OR is_deleted IS NULL)`,
    `SELECT id, name FROM classes WHERE school_id = ? AND (is_deleted = 0 OR is_deleted IS NULL)`,
    [schoolId]
  );
  const clsByName = new Map(classes.map((c) => [String(c.name || '').trim().toLowerCase(), c]));

  const subjects = await dbAll(
    `SELECT id, name, code, class_id, department, credit_units, semester_tag
     FROM subjects WHERE school_id = $1 AND (is_deleted = 0 OR is_deleted IS NULL)`,
    `SELECT id, name, code, class_id, department, credit_units, semester_tag
     FROM subjects WHERE school_id = ? AND (is_deleted = 0 OR is_deleted IS NULL)`,
    [schoolId]
  );

  const newSessions = new Set<string>();
  const newClasses = new Set<string>();
  const newSubjects = new Set<string>();
  const targetSessionsSummary = new Set<string>();
  let currentYearRows = 0;
  let previousYearRows = 0;
  const validRows: any[] = [];
  const invalidRows: Array<{ row: number; reason: string; raw: BacklogRowInput }> = [];

  for (let i = 0; i < rows.length; i++) {
    const r = rows[i] || {};
    const stu =
      (r.student_id && stuById.get(String(r.student_id).trim())) ||
      (r.admission_number && stuByAdm.get(String(r.admission_number).trim().toLowerCase())) ||
      (r.student_name && resolveUniqueByName(r.student_name)) ||
      (r.admission_number && resolveUniqueByName(r.admission_number)) ||
      null;

    if (!stu) {
      invalidRows.push({
        row: i + 1,
        reason: `Learner "${r.admission_number || r.student_name || r.student_id || '(blank)'}" not found in your school directory.`,
        raw: r,
      });
      continue;
    }

    const sessionName = String(r.session_name || '').trim();
    const termName = String(r.term_name || '').trim();
    const className = String(r.class_name || stu.class_name || '').trim();
    const deptName = String(r.department || '').trim();
    const subjectName = String(r.subject_name || '').trim().replace(/\s+/g, ' ');
    // Keep explicit course code distinct from auto-generated code so plain subject titles NEVER collide!
    const explicitSubjectCode = String(r.subject_code || '').trim().replace(/\s+/g, ' ').toUpperCase();

    if (!sessionName || !termName || !className || (!subjectName && !explicitSubjectCode)) {
      invalidRows.push({
        row: i + 1,
        reason: 'Each row requires Session, Term/Semester, Class/Level, and Course/Subject Name or Code.',
        raw: r,
      });
      continue;
    }

    const units = sanitizeCreditUnits(r.credit_units, 3);
    const hasCa = r.ca_score !== undefined && r.ca_score !== null && String(r.ca_score).trim() !== '';
    const hasExam = r.exam_score !== undefined && r.exam_score !== null && String(r.exam_score).trim() !== '';
    const hasTotal = r.total_score !== undefined && r.total_score !== null && String(r.total_score).trim() !== '';

    let caScore: number | null = hasCa ? Number(r.ca_score) : null;
    let examScore: number | null = hasExam ? Number(r.exam_score) : null;
    let totalScore: number | null = hasTotal ? Number(r.total_score) : null;

    if (hasCa || hasExam || hasTotal) {
      if (caScore !== null && (!Number.isFinite(caScore) || caScore < 0 || caScore > 100)) {
        invalidRows.push({ row: i + 1, reason: `CA score (${r.ca_score}) must be between 0 and 100.`, raw: r });
        continue;
      }
      if (examScore !== null && (!Number.isFinite(examScore) || examScore < 0 || examScore > 100)) {
        invalidRows.push({ row: i + 1, reason: `Exam score (${r.exam_score}) must be between 0 and 100.`, raw: r });
        continue;
      }
      if (totalScore === null) {
        totalScore = Number(caScore || 0) + Number(examScore || 0);
      } else if (caScore === null && examScore === null) {
        caScore = 0;
        examScore = totalScore;
      }
      if (!Number.isFinite(totalScore) || totalScore < 0 || totalScore > 100) {
        invalidRows.push({
          row: i + 1,
          reason: `Score (${totalScore}) must be between 0 and 100.`,
          raw: r,
        });
        continue;
      }
    }

    const existingSes = sesByName.get(sessionName.toLowerCase()) || null;
    const isCurrentActiveSession = Boolean(existingSes && String(existingSes.status || '').toUpperCase() === 'ACTIVE');
    if (isCurrentActiveSession) currentYearRows += 1;
    else previousYearRows += 1;
    targetSessionsSummary.add(`${sessionName}${isCurrentActiveSession ? ' (Active)' : ''}`);

    if (!existingSes) newSessions.add(sessionName);
    if (!clsByName.has(className.toLowerCase())) newClasses.add(className);

    const matchedCls = clsByName.get(className.toLowerCase()) || null;
    const matchedSub = findMatchingSubjectStrict(subjects, {
      explicitCode: explicitSubjectCode,
      subjectName: subjectName || explicitSubjectCode,
      classId: matchedCls?.id || null,
      department: deptName || stu.class_arm_name || null,
    });
    if (!matchedSub) {
      const displayCode = explicitSubjectCode || generateDefaultCode(subjectName || explicitSubjectCode);
      newSubjects.add(`${displayCode} — ${subjectName || explicitSubjectCode} (${units}u)`);
    }

    validRows.push({
      row: i + 1,
      student_id: stu.id,
      student_name: stu.full_name,
      admission_number: stu.admission_number,
      student_current_class_id: stu.class_id || null,
      student_current_arm_id: stu.class_arm_id || null,
      student_current_arm_name: stu.class_arm_name || null,
      session_name: sessionName,
      is_current_session: isCurrentActiveSession,
      term_name: termName,
      class_name: className,
      department: deptName || stu.class_arm_name || '',
      subject_code: explicitSubjectCode,
      subject_name: subjectName || matchedSub?.name || explicitSubjectCode,
      credit_units: units,
      ca_score: caScore,
      exam_score: examScore,
      total_score: totalScore,
      has_score: totalScore !== null,
    });
  }

  const uniqueSubjectKeys = new Set(
    validRows.map((r) =>
      isStructuredCourseCode(r.subject_code)
        ? normalizeSubjectCodeKey(r.subject_code)
        : normalizeSubjectNameKey(r.subject_name)
    )
  );

  return {
    validRows,
    invalidRows,
    currentYearRows,
    previousYearRows,
    uniqueSubjectsCount: uniqueSubjectKeys.size,
    targetSessions: Array.from(targetSessionsSummary),
    willAutoCreate: {
      sessions: Array.from(newSessions),
      classes: Array.from(newClasses),
      subjects: Array.from(newSubjects),
    },
    existingMaps: { sesByName, terms, clsByName, subjects },
  };
}

courseAndBacklogRouter.post(
  '/historical-backlog/preview',
  requireAuth,
  requireTenant,
  requireRole(ADMIN_ONLY_ROLES),
  async (req: AuthenticatedRequest, res) => {
    try {
      const schoolId = req.targetSchoolId!;
      const rows = Array.isArray(req.body?.rows) ? req.body.rows : [];
      if (rows.length === 0) {
        return res.status(400).json({ error: 'EMPTY_ROWS', message: 'Provide at least one result or record row to preview.' });
      }
      if (rows.length > 10000) {
        return res.status(400).json({ error: 'BATCH_TOO_LARGE', message: 'Maximum 10,000 rows per bulk results upload batch.' });
      }

      const analysis = await analyzeBacklogRows(schoolId, rows);
      return res.json({
        success: true,
        summary: {
          total_rows: rows.length,
          valid_rows: analysis.validRows.length,
          invalid_rows: analysis.invalidRows.length,
          rows_with_scores: analysis.validRows.filter((r) => r.has_score).length,
          rows_registration_only: analysis.validRows.filter((r) => !r.has_score).length,
          unique_students: new Set(analysis.validRows.map((r) => r.student_id)).size,
          unique_subjects: analysis.uniqueSubjectsCount,
          current_year_rows: analysis.currentYearRows,
          previous_year_rows: analysis.previousYearRows,
          target_sessions: analysis.targetSessions,
          will_auto_create: analysis.willAutoCreate,
        },
        validRows: analysis.validRows.slice(0, 120),
        invalidRows: analysis.invalidRows.slice(0, 50),
      });
    } catch (err: any) {
      console.error('[Bulk Results Preview Error]', err);
      return res.status(500).json({
        error: 'BACKLOG_PREVIEW_FAILED',
        message: safeClientError(err, 'Failed to validate bulk result rows.'),
      });
    }
  }
);

courseAndBacklogRouter.post(
  '/historical-backlog/import',
  requireAuth,
  requireTenant,
  requireRole(ADMIN_ONLY_ROLES),
  async (req: AuthenticatedRequest, res) => {
    try {
      const schoolId = req.targetSchoolId!;
      const actorId = req.user?.id || null;
      const rows = Array.isArray(req.body?.rows) ? req.body.rows : [];
      const publishScores = req.body?.publish_scores !== false;
      const autoGenerateReports = req.body?.auto_generate_reports !== false;

      if (rows.length === 0) {
        return res.status(400).json({ error: 'EMPTY_ROWS', message: 'Provide at least one result or record row to import.' });
      }
      if (rows.length > 10000) {
        return res.status(400).json({ error: 'BATCH_TOO_LARGE', message: 'Maximum 10,000 rows per bulk results upload batch.' });
      }

      const analysis = await analyzeBacklogRows(schoolId, rows);
      if (analysis.validRows.length === 0) {
        return res.status(400).json({
          error: 'NO_VALID_ROWS',
          message: analysis.invalidRows[0]?.reason || 'No valid rows found to import.',
          invalidRows: analysis.invalidRows.slice(0, 20),
        });
      }

      const school = await dbGet(
        `SELECT id, name, type FROM schools WHERE id = $1`,
        `SELECT id, name, type FROM schools WHERE id = ?`,
        [schoolId]
      );
      const tenantSettings = await dbGet(
        `SELECT institution_category, academic_cycle_type, cycle_labels_json, grading_mode, terminology_json
         FROM school_settings WHERE school_id = $1 LIMIT 1`,
        `SELECT institution_category, academic_cycle_type, cycle_labels_json, grading_mode, terminology_json
         FROM school_settings WHERE school_id = ? LIMIT 1`,
        [schoolId]
      );
      const acadSettings = await getSchoolAcademicSettings(schoolId);
      const caMax = Number(acadSettings.ca_max_score ?? 40);
      const examMax = Number(acadSettings.exam_max_score ?? 60);
      const totalMax = caMax + examMax || 100;
      const instProfile = resolveInstitutionProfile(school, tenantSettings);
      const isGpaMode = instProfile.gradingMode === 'GPA_5' || instProfile.gradingMode === 'GPA_4';

      const { sesByName, terms, clsByName, subjects } = analysis.existingMaps;

      // Cache exams per (session_id, term_id, class_id)
      const examCache = new Map<string, string>();
      const historyCandidates = new Map<
        string,
        {
          student_id: string;
          session_id: string;
          session_name: string;
          class_id: string;
          class_name: string;
          class_arm_id: string | null;
          class_arm_name: string | null;
          is_current_session: boolean;
        }
      >();
      const touchedSessionTerms = new Map<string, { sessionId: string; termId: string; studentIds: Set<string>; examId: string | null }>();
      const touchedSessions = new Map<string, Set<string>>();

      let sessionsCreated = 0;
      let termsCreated = 0;
      let classesCreated = 0;
      let subjectsCreated = 0;

      const pendingRegistrations: CourseRegBatchRow[] = [];
      const pendingScores: ScoreBatchRow[] = [];

      // Conflict-proof subject creator: guarantees distinct course codes sharing short titles
      // (e.g. GNS201 & GNS202 both titled "GNS", or FHC121 & FHC122 titled "FHC") NEVER fail with 23505!
      const resolveOrCreateSubjectSafe = async (params: {
        explicitCode: string;
        subjectName: string;
        classId: string;
        department: string | null;
        creditUnits: number;
        semesterTag: string | null;
      }) => {
        const matched = findMatchingSubjectStrict(subjects, {
          explicitCode: params.explicitCode,
          subjectName: params.subjectName,
          classId: params.classId,
          department: params.department,
        });
        if (matched) return matched;

        const subId = newId('sub');
        const safeSubName = (params.subjectName || params.explicitCode).slice(0, 200);
        const safeSubCode = (
          params.explicitCode || generateUniqueSubjectCode(safeSubName, subjects)
        ).slice(0, 32);

        const tryInsertSubject = async (nameToInsert: string, codeToInsert: string) => {
          await dualWrite(
            `INSERT INTO subjects (
               id, school_id, name, code, class_id, department, credit_units, course_type, semester_tag, status, is_deleted, created_at, updated_at
             ) VALUES ($1,$2,$3,$4,$5,$6,$7,'CORE',$8,'ACTIVE',0,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
            `INSERT INTO subjects (
               id, school_id, name, code, class_id, department, credit_units, course_type, semester_tag, status, is_deleted, created_at, updated_at
             ) VALUES (?,?,?,?,?,?,?,'CORE',?,'ACTIVE',0,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
            [subId, schoolId, nameToInsert, codeToInsert, params.classId, params.department, params.creditUnits, params.semesterTag]
          );
          const created = {
            id: subId,
            name: nameToInsert,
            code: codeToInsert,
            class_id: params.classId,
            department: params.department,
            credit_units: params.creditUnits,
            semester_tag: params.semesterTag,
            is_deleted: 0,
          };
          subjects.push(created);
          subjectsCreated += 1;
          return created;
        };

        try {
          return await tryInsertSubject(safeSubName, safeSubCode);
        } catch (subErr: any) {
          const isDup = subErr?.code === '23505' || /unique|duplicate/i.test(String(subErr?.message || ''));
          if (!isDup) throw subErr;

          // 1. Check DB for an existing subject (including soft-deleted) matching exact code or exact name+scope
          const dbMatches = await dbAll(
            `SELECT id, name, code, class_id, department, credit_units, semester_tag, is_deleted
             FROM subjects
             WHERE school_id = $1
               AND (LOWER(name) = LOWER($2) OR UPPER(COALESCE(code, '')) = UPPER($3))`,
            `SELECT id, name, code, class_id, department, credit_units, semester_tag, is_deleted
             FROM subjects
             WHERE school_id = ?
               AND (LOWER(name) = LOWER(?) OR UPPER(COALESCE(code, '')) = UPPER(?))`,
            [schoolId, safeSubName, safeSubCode]
          );

          const targetCodeKey = normalizeSubjectCodeKey(safeSubCode);
          const hasStructured = isStructuredCourseCode(params.explicitCode);

          const exactCodeExisting = dbMatches.find(
            (m) =>
              normalizeSubjectCodeKey(m.code) === targetCodeKey &&
              (!m.class_id || m.class_id === params.classId)
          );
          if (exactCodeExisting) {
            if (Number(exactCodeExisting.is_deleted || 0) === 1) {
              await dualWrite(
                `UPDATE subjects SET is_deleted = 0, status = 'ACTIVE', credit_units = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 AND school_id = $3`,
                `UPDATE subjects SET is_deleted = 0, status = 'ACTIVE', credit_units = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND school_id = ?`,
                [params.creditUnits, exactCodeExisting.id, schoolId]
              );
              exactCodeExisting.is_deleted = 0;
            }
            if (!subjects.some((s) => s.id === exactCodeExisting.id)) subjects.push(exactCodeExisting);
            return exactCodeExisting;
          }

          // 2. If a distinct structured course code collided on an older name-only constraint, disambiguate title with code
          if (hasStructured) {
            const disambiguated = `${safeSubName} (${safeSubCode})`.slice(0, 200);
            try {
              return await tryInsertSubject(disambiguated, safeSubCode);
            } catch (retryErr: any) {
              const disambigExisting = await dbGet(
                `SELECT id, name, code, class_id, department, credit_units, semester_tag, is_deleted
                 FROM subjects WHERE school_id = $1 AND LOWER(name) = LOWER($2) LIMIT 1`,
                `SELECT id, name, code, class_id, department, credit_units, semester_tag, is_deleted
                 FROM subjects WHERE school_id = ? AND LOWER(name) = LOWER(?) LIMIT 1`,
                [schoolId, disambiguated]
              );
              if (disambigExisting) {
                if (!subjects.some((s) => s.id === disambigExisting.id)) subjects.push(disambigExisting);
                return disambigExisting;
              }
              throw retryErr;
            }
          }

          // 3. Otherwise reuse the matching name row cleanly
          const sameNameExisting = dbMatches.find(
            (m) => normalizeSubjectNameKey(m.name) === normalizeSubjectNameKey(safeSubName)
          );
          if (sameNameExisting) {
            if (Number(sameNameExisting.is_deleted || 0) === 1) {
              await dualWrite(
                `UPDATE subjects SET is_deleted = 0, status = 'ACTIVE', updated_at = CURRENT_TIMESTAMP WHERE id = $1 AND school_id = $2`,
                `UPDATE subjects SET is_deleted = 0, status = 'ACTIVE', updated_at = CURRENT_TIMESTAMP WHERE id = ? AND school_id = ?`,
                [sameNameExisting.id, schoolId]
              );
              sameNameExisting.is_deleted = 0;
            }
            if (!subjects.some((s) => s.id === sameNameExisting.id)) subjects.push(sameNameExisting);
            return sameNameExisting;
          }

          throw subErr;
        }
      };

      // Phase A: Resolve/create dimension entities (sessions, terms, classes, subjects, examinations)
      // and stage all course registrations + scores for batched multi-row UPSERT
      for (const row of analysis.validRows) {
        // 1. Resolve or create academic session (NEVER disturb an existing active session when adding past years!)
        const yearMatch = row.session_name.match(/(19\d{2}|20\d{2})/);
        const startYear = yearMatch ? Number(yearMatch[1]) : 2020;
        const derivedStartDate = `${startYear}-09-01`;
        const derivedEndDate = `${startYear + 1}-07-31`;

        let ses = sesByName.get(row.session_name.toLowerCase());
        if (!ses) {
          const sesId = newId('ses');
          try {
            await dualWrite(
              `INSERT INTO academic_sessions (id, school_id, name, start_date, end_date, status, created_at, updated_at)
               VALUES ($1, $2, $3, $4, $5, 'COMPLETED', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
              `INSERT INTO academic_sessions (id, school_id, name, start_date, end_date, status, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, 'COMPLETED', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
              [sesId, schoolId, row.session_name, derivedStartDate, derivedEndDate]
            );
            ses = { id: sesId, name: row.session_name, status: 'COMPLETED' };
            sessionsCreated += 1;
          } catch (sesErr: any) {
            const existingDbSes = await dbGet(
              `SELECT id, name, status FROM academic_sessions WHERE school_id = $1 AND LOWER(name) = LOWER($2) LIMIT 1`,
              `SELECT id, name, status FROM academic_sessions WHERE school_id = ? AND LOWER(name) = LOWER(?) LIMIT 1`,
              [schoolId, row.session_name]
            );
            if (!existingDbSes) throw sesErr;
            ses = existingDbSes;
          }
          sesByName.set(row.session_name.toLowerCase(), ses);
        }
        const isCurrentSession = String(ses.status || '').toUpperCase() === 'ACTIVE';

        // 2. Resolve or create term/semester using canonical cycle matching
        let term = findMatchingTermInSession(terms, ses.id, row.term_name);
        if (!term) {
          const tId = newId('trm');
          const termStatus = isCurrentSession ? 'UPCOMING' : 'COMPLETED';
          try {
            await dualWrite(
              `INSERT INTO terms (id, school_id, academic_session_id, name, start_date, end_date, status, created_at, updated_at)
               VALUES ($1, $2, $3, $4, $5, $6, $7, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
              `INSERT INTO terms (id, school_id, academic_session_id, name, start_date, end_date, status, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
              [tId, schoolId, ses.id, row.term_name, derivedStartDate, derivedEndDate, termStatus]
            );
            term = { id: tId, name: row.term_name, academic_session_id: ses.id, status: termStatus };
            termsCreated += 1;
          } catch (termErr: any) {
            const existingDbTerm = await dbGet(
              `SELECT id, name, academic_session_id, status FROM terms WHERE school_id = $1 AND academic_session_id = $2 AND LOWER(name) = LOWER($3) LIMIT 1`,
              `SELECT id, name, academic_session_id, status FROM terms WHERE school_id = ? AND academic_session_id = ? AND LOWER(name) = LOWER(?) LIMIT 1`,
              [schoolId, ses.id, row.term_name]
            );
            if (!existingDbTerm) throw termErr;
            term = existingDbTerm;
          }
          terms.push(term);
        }

        // 3. Resolve or create class/level
        let cls = clsByName.get(row.class_name.toLowerCase());
        if (!cls) {
          const cId = newId('cls');
          try {
            await dualWrite(
              `INSERT INTO classes (id, school_id, name, level, created_at, updated_at)
               VALUES ($1, $2, $3, $4, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
              `INSERT INTO classes (id, school_id, name, level, created_at, updated_at)
               VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
              [cId, schoolId, row.class_name, row.class_name]
            );
            cls = { id: cId, name: row.class_name };
            classesCreated += 1;
          } catch (clsErr: any) {
            const existingDbCls = await dbGet(
              `SELECT id, name FROM classes WHERE school_id = $1 AND LOWER(name) = LOWER($2) LIMIT 1`,
              `SELECT id, name FROM classes WHERE school_id = ? AND LOWER(name) = LOWER(?) LIMIT 1`,
              [schoolId, row.class_name]
            );
            if (!existingDbCls) throw clsErr;
            cls = existingDbCls;
          }
          clsByName.set(row.class_name.toLowerCase(), cls);
        }

        // 4. Resolve or create course/subject safely without unique constraint crashes
        const inferredSemTag: string | null = normalizeSemesterTag(term.name || row.term_name) || null;
        const cleanDept = row.department ? String(row.department).trim().slice(0, 120) : null;
        const sub = await resolveOrCreateSubjectSafe({
          explicitCode: row.subject_code,
          subjectName: row.subject_name,
          classId: cls.id,
          department: cleanDept,
          creditUnits: row.credit_units,
          semesterTag: inferredSemTag,
        });

        // 5. Stage course/subject registration for batched UPSERT
        pendingRegistrations.push({
          id: newId('creg'),
          school_id: schoolId,
          student_id: row.student_id,
          academic_session_id: ses.id,
          term_id: term.id,
          class_id: cls.id,
          subject_id: sub.id,
          credit_units_snapshot: row.credit_units,
          registration_type: isCurrentSession ? 'REGULAR' : 'HISTORICAL',
          status: 'APPROVED',
          registered_by: actorId,
        });

        // 6. Stage immutable enrollment class mapping for historical sessions (NEVER mutating students.class_id!)
        const histKey = `${row.student_id}::${ses.id}`;
        if (!historyCandidates.has(histKey) && (!isCurrentSession || row.student_current_class_id !== cls.id)) {
          historyCandidates.set(histKey, {
            student_id: row.student_id,
            session_id: ses.id,
            session_name: ses.name,
            class_id: cls.id,
            class_name: cls.name,
            class_arm_id: row.student_current_arm_id || null,
            class_arm_name: cleanDept || row.student_current_arm_name || null,
            is_current_session: isCurrentSession,
          });
        }

        // 7. If scores are provided, resolve examination + stage student_scores for batched UPSERT
        if (row.has_score && row.total_score !== null) {
          const exKey = `${ses.id}::${term.id}::${cls.id}`;
          let examId = examCache.get(exKey);
          if (!examId) {
            const existingExam = await dbGet(
              `SELECT id, status FROM examinations
               WHERE school_id = $1 AND academic_session_id = $2 AND term_id = $3 AND class_id = $4
                 AND (is_deleted = 0 OR is_deleted IS NULL)
               ORDER BY created_at DESC LIMIT 1`,
              `SELECT id, status FROM examinations
               WHERE school_id = ? AND academic_session_id = ? AND term_id = ? AND class_id = ?
                 AND (is_deleted = 0 OR is_deleted IS NULL)
               ORDER BY created_at DESC LIMIT 1`,
              [schoolId, ses.id, term.id, cls.id]
            );
            if (existingExam) {
              examId = existingExam.id;
              if (publishScores && existingExam.status !== 'PUBLISHED') {
                await dualWrite(
                  `UPDATE examinations
                   SET status = 'PUBLISHED', published_by = COALESCE(published_by, $1),
                       published_at = COALESCE(published_at, CURRENT_TIMESTAMP), updated_at = CURRENT_TIMESTAMP
                   WHERE id = $2 AND school_id = $3`,
                  `UPDATE examinations
                   SET status = 'PUBLISHED', published_by = COALESCE(published_by, ?),
                       published_at = COALESCE(published_at, CURRENT_TIMESTAMP), updated_at = CURRENT_TIMESTAMP
                   WHERE id = ? AND school_id = ?`,
                  [actorId, examId, schoolId]
                );
              }
            } else {
              examId = newId('exm');
              const exTitle = isCurrentSession
                ? `${ses.name} ${term.name} (${cls.name}) — Bulk Results`
                : `${ses.name} ${term.name} (${cls.name}) — Historical Record`;
              const exType = isCurrentSession ? 'END_OF_TERM' : 'HISTORICAL';
              const exStatus = publishScores ? 'PUBLISHED' : 'DRAFT';
              await dualWrite(
                `INSERT INTO examinations (
                   id, school_id, academic_session_id, term_id, class_id, title, exam_type,
                   ca_max_score, exam_max_score, total_max_score, status, created_by,
                   published_by, published_at, is_deleted, created_at, updated_at
                 ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,${publishScores ? 'CURRENT_TIMESTAMP' : 'NULL'},0,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
                `INSERT INTO examinations (
                   id, school_id, academic_session_id, term_id, class_id, title, exam_type,
                   ca_max_score, exam_max_score, total_max_score, status, created_by,
                   published_by, published_at, is_deleted, created_at, updated_at
                 ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,${publishScores ? 'CURRENT_TIMESTAMP' : 'NULL'},0,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
                [examId, schoolId, ses.id, term.id, cls.id, exTitle, exType, caMax, examMax, totalMax, exStatus, actorId, publishScores ? actorId : null]
              );
            }
            if (examId) examCache.set(exKey, examId);
          }

          const gradeBand = isGpaMode
            ? computeGpaGradeBand(row.total_score, instProfile.gradingMode)
            : computeGrade(row.total_score, 100, acadSettings.grading_scale);

          pendingScores.push({
            id: newId('scr'),
            school_id: schoolId,
            examination_id: examId!,
            student_id: row.student_id,
            class_id: cls.id,
            subject_id: sub.id,
            academic_session_id: ses.id,
            term_id: term.id,
            ca_score: row.ca_score ?? 0,
            exam_score: row.exam_score ?? row.total_score,
            total_score: row.total_score,
            grade: gradeBand.grade,
            grade_remark: gradeBand.remark,
            status: publishScores ? 'PUBLISHED' : 'DRAFT',
            entered_by: actorId,
          });

          // Track touched (session, term) and session for automatic report card generation
          const stKey = `${ses.id}::${term.id}`;
          if (!touchedSessionTerms.has(stKey)) {
            touchedSessionTerms.set(stKey, { sessionId: ses.id, termId: term.id, studentIds: new Set(), examId: examId || null });
          }
          touchedSessionTerms.get(stKey)!.studentIds.add(row.student_id);

          if (!touchedSessions.has(ses.id)) touchedSessions.set(ses.id, new Set());
          touchedSessions.get(ses.id)!.add(row.student_id);
        }
      }

      // Phase B: Execute high-speed batched multi-row UPSERTs (cuts hundreds of sequential PG roundtrips to 2-5 queries!)
      const registrationsSaved = await batchUpsertCourseRegistrations(pendingRegistrations);
      const scoresSaved = await batchUpsertStudentScores(pendingScores);

      // Phase C: Batch-record missing enrollment history entries (non-fatal)
      if (historyCandidates.size > 0) {
        try {
          const histSessions = Array.from(new Set(Array.from(historyCandidates.values()).map((h) => h.session_id)));
          const existingHistKeys = new Set<string>();
          for (const hSesId of histSessions) {
            const existingRows = await dbAll(
              `SELECT student_id FROM student_enrollment_history
               WHERE school_id = $1 AND academic_session_id = $2 AND outcome != 'ROLLED_BACK'`,
              `SELECT student_id FROM student_enrollment_history
               WHERE school_id = ? AND academic_session_id = ? AND outcome != 'ROLLED_BACK'`,
              [schoolId, hSesId]
            );
            for (const er of existingRows) {
              existingHistKeys.add(`${er.student_id}::${hSesId}`);
            }
          }
          const toInsertHist = Array.from(historyCandidates.entries())
            .filter(([k]) => !existingHistKeys.has(k))
            .map(([, v]) => v);
          if (toInsertHist.length > 0) {
            const pool = getPgPool();
            const preparedHist = toInsertHist.map((h) => ({
              id: newId('enrh'),
              school_id: schoolId,
              student_id: h.student_id,
              academic_session_id: h.session_id,
              session_name: h.session_name,
              class_id: h.class_id,
              class_name: h.class_name,
              class_arm_id: h.class_arm_id,
              class_arm_name: h.class_arm_name,
              outcome: h.is_current_session ? 'ENROLLED' : 'HISTORICAL_IMPORT',
              remarks: h.is_current_session ? 'Current session bulk result upload' : 'Historical backlog onboarding import',
              recorded_by: actorId,
            }));
            if (pool) {
              const CHUNK = 50;
              for (let i = 0; i < preparedHist.length; i += CHUNK) {
                const slice = preparedHist.slice(i, i + CHUNK);
                const valuesSql: string[] = [];
                const params: any[] = [];
                slice.forEach((h, idx) => {
                  const base = idx * 12;
                  valuesSql.push(
                    `($${base + 1},$${base + 2},$${base + 3},$${base + 4},$${base + 5},$${base + 6},$${base + 7},$${base + 8},$${base + 9},'ACTIVE','ACTIVE',$${base + 10},$${base + 11},$${base + 12},CURRENT_TIMESTAMP)`
                  );
                  params.push(
                    h.id, h.school_id, h.student_id, h.academic_session_id, h.session_name,
                    h.class_id, h.class_name, h.class_arm_id, h.class_arm_name,
                    h.outcome, h.remarks, h.recorded_by
                  );
                });
                await queryPg(
                  `INSERT INTO student_enrollment_history (
                     id, school_id, student_id, academic_session_id, session_name, class_id, class_name,
                     class_arm_id, class_arm_name, previous_status, new_status, outcome, remarks, recorded_by, created_at
                   ) VALUES ${valuesSql.join(',')}`,
                  params
                );
              }
            }
            try {
              const stmt = cacheDb.prepare(
                `INSERT INTO student_enrollment_history (
                   id, school_id, student_id, academic_session_id, session_name, class_id, class_name,
                   class_arm_id, class_arm_name, previous_status, new_status, outcome, remarks, recorded_by, created_at
                 ) VALUES (?,?,?,?,?,?,?,?,?,'ACTIVE','ACTIVE',?,?,?,CURRENT_TIMESTAMP)`
              );
              cacheDb.exec('BEGIN TRANSACTION;');
              try {
                for (const h of preparedHist) {
                  stmt.run(
                    h.id, h.school_id, h.student_id, h.academic_session_id, h.session_name,
                    h.class_id, h.class_name, h.class_arm_id, h.class_arm_name,
                    h.outcome, h.remarks, h.recorded_by
                  );
                }
                cacheDb.exec('COMMIT;');
              } catch {
                try { cacheDb.exec('ROLLBACK;'); } catch {}
              }
            } catch {}
          }
        } catch (histErr: any) {
          console.warn('[Bulk Results Enrollment History Notice]', histErr?.message);
        }
      }

      // 8. Auto-compile Term/Semester Report Cards & Full-Session Cumulative Report Cards when enabled
      //    Optimized with bulk reads + batched upserts + parallel isolated snapshot compilation so
      //    scores are ALWAYS saved cleanly even on large multi-student uploads!
      let termReportsGenerated = 0;
      let sessionReportsGenerated = 0;

      if (autoGenerateReports && scoresSaved > 0) {
        const rcStatus = publishScores ? 'PUBLISHED' : 'DRAFT';

        // 8a. Generate/update Term/Semester Report Cards for every touched (session, term)
        for (const [, entry] of touchedSessionTerms) {
          try {
            const { sessionId, termId, examId } = entry;
            // Single query fetches all scores + student base class info for this (session, term)
            const [allTermScores, sessionHistRows] = await Promise.all([
              dbAll(
                `SELECT ss.student_id, ss.class_id as score_class_id, ss.total_score,
                        COALESCE(ex.total_max_score, 100) as total_max_score,
                        s.class_id as student_class_id
                 FROM student_scores ss
                 JOIN students s ON ss.student_id = s.id
                 LEFT JOIN examinations ex ON ss.examination_id = ex.id
                 WHERE ss.school_id = $1 AND ss.academic_session_id = $2 AND ss.term_id = $3
                   AND (s.is_deleted = 0 OR s.is_deleted IS NULL)`,
                `SELECT ss.student_id, ss.class_id as score_class_id, ss.total_score,
                        COALESCE(ex.total_max_score, 100) as total_max_score,
                        s.class_id as student_class_id
                 FROM student_scores ss
                 JOIN students s ON ss.student_id = s.id
                 LEFT JOIN examinations ex ON ss.examination_id = ex.id
                 WHERE ss.school_id = ? AND ss.academic_session_id = ? AND ss.term_id = ?
                   AND (s.is_deleted = 0 OR s.is_deleted IS NULL)`,
                [schoolId, sessionId, termId]
              ),
              dbAll(
                `SELECT student_id, class_id FROM student_enrollment_history
                 WHERE school_id = $1 AND academic_session_id = $2 AND outcome != 'ROLLED_BACK'
                 ORDER BY created_at DESC`,
                `SELECT student_id, class_id FROM student_enrollment_history
                 WHERE school_id = ? AND academic_session_id = ? AND outcome != 'ROLLED_BACK'
                 ORDER BY created_at DESC`,
                [schoolId, sessionId]
              ),
            ]);

            const histClassByStudent = new Map<string, string>();
            for (const h of sessionHistRows) {
              if (h.class_id && !histClassByStudent.has(h.student_id)) {
                histClassByStudent.set(h.student_id, h.class_id);
              }
            }

            const scoresByStudent = new Map<string, { classId: string | null; rows: Array<{ total_score: number; total_max_score: number }> }>();
            for (const sc of allTermScores) {
              if (sc.total_score === null || sc.total_score === undefined) continue;
              if (!scoresByStudent.has(sc.student_id)) {
                const resolvedClsId = histClassByStudent.get(sc.student_id) || sc.score_class_id || sc.student_class_id || null;
                scoresByStudent.set(sc.student_id, { classId: resolvedClsId, rows: [] });
              }
              scoresByStudent.get(sc.student_id)!.rows.push({
                total_score: Number(sc.total_score || 0),
                total_max_score: Number(sc.total_max_score) > 0 ? Number(sc.total_max_score) : 100,
              });
            }

            const computed: Array<{
              studentId: string;
              histClassId: string | null;
              totalScore: number;
              averageScore: number;
              subjectsCount: number;
            }> = [];

            for (const [studentId, bundle] of scoresByStudent) {
              if (bundle.rows.length === 0) continue;
              const totalScore = Math.round(bundle.rows.reduce((acc, s) => acc + s.total_score, 0) * 100) / 100;
              const pctSum = bundle.rows.reduce((acc, s) => acc + (s.total_score / s.total_max_score) * 100, 0);
              const averageScore = Math.round((pctSum / bundle.rows.length) * 100) / 100;
              computed.push({
                studentId,
                histClassId: bundle.classId,
                totalScore,
                averageScore,
                subjectsCount: bundle.rows.length,
              });
            }

            const byClass = new Map<string, typeof computed>();
            for (const item of computed) {
              const key = item.histClassId || 'UNASSIGNED';
              if (!byClass.has(key)) byClass.set(key, []);
              byClass.get(key)!.push(item);
            }

            const rcSummaries: ReportCardSummaryBatchRow[] = [];
            for (const [, group] of byClass) {
              const sorted = [...group].sort((a, b) => b.averageScore - a.averageScore);
              const classSize = sorted.length;
              for (let idx = 0; idx < sorted.length; idx++) {
                const item = sorted[idx];
                const position = idx > 0 && item.averageScore === sorted[idx - 1].averageScore ? idx : idx + 1;
                rcSummaries.push({
                  id: newId('rc'),
                  school_id: schoolId,
                  student_id: item.studentId,
                  class_id: item.histClassId,
                  academic_session_id: sessionId,
                  term_id: termId,
                  examination_id: examId,
                  status: rcStatus,
                  total_score: item.totalScore,
                  average_score: item.averageScore,
                  subjects_count: item.subjectsCount,
                  class_position: position,
                  class_size: classSize,
                  verification_code: `RC-${crypto.randomBytes(3).toString('hex').toUpperCase()}`,
                  created_by: actorId,
                  published_by: publishScores ? actorId : null,
                });
              }
            }

            await batchUpsertReportCardSummaries(rcSummaries, publishScores);
            termReportsGenerated += rcSummaries.length;

            // Compile & store term snapshot JSON in parallel batches of 6 (only for students touched in this upload)
            if (publishScores) {
              const snapshotTargets = rcSummaries.filter((r) => entry.studentIds.has(r.student_id));
              const CONCURRENCY = 6;
              for (let i = 0; i < snapshotTargets.length; i += CONCURRENCY) {
                const slice = snapshotTargets.slice(i, i + CONCURRENCY);
                await Promise.allSettled(
                  slice.map(async (item) => {
                    const compiledTerm = await compileTermReportCard(schoolId, item.student_id, sessionId, termId, {
                      onlyPublished: false,
                      visibilityRole: 'ADMIN',
                      forceLive: true,
                    });
                    if (compiledTerm?.reportCard?.breakdown) {
                      const bd = compiledTerm.reportCard.breakdown;
                      await dualWrite(
                        `UPDATE report_cards
                         SET snapshot_json = $1, attendance_summary_json = $2, behaviour_summary_json = $3, updated_at = CURRENT_TIMESTAMP
                         WHERE school_id = $4 AND student_id = $5 AND academic_session_id = $6 AND term_id = $7`,
                        `UPDATE report_cards
                         SET snapshot_json = ?, attendance_summary_json = ?, behaviour_summary_json = ?, updated_at = CURRENT_TIMESTAMP
                         WHERE school_id = ? AND student_id = ? AND academic_session_id = ? AND term_id = ?`,
                        [
                          JSON.stringify(bd),
                          JSON.stringify(bd.attendance_summary || {}),
                          JSON.stringify(bd.behaviour_summary || {}),
                          schoolId,
                          item.student_id,
                          sessionId,
                          termId,
                        ]
                      );
                    }
                  })
                );
              }
            }
          } catch (termRcErr: any) {
            console.warn('[Bulk Results Term Report Auto-Compile Notice]', termRcErr?.message);
          }
        }

        // 8b. Generate/update Full-Session Cumulative Report Cards in parallel batches of 6 (error-isolated)
        for (const [sessionId, studentIdSet] of touchedSessions) {
          const studentList = Array.from(studentIdSet);
          const CONCURRENCY = 6;
          for (let i = 0; i < studentList.length; i += CONCURRENCY) {
            const slice = studentList.slice(i, i + CONCURRENCY);
            const settled = await Promise.allSettled(
              slice.map(async (studentId) => {
                const compiled = await compileSessionReportCard(schoolId, studentId, sessionId, {
                  onlyPublished: false,
                  visibilityRole: 'ADMIN',
                  forceLive: true,
                });
                if (!compiled?.reportCard?.breakdown) return false;
                const bd = compiled.reportCard.breakdown;
                const srcId = newId('src');
                const verCode = `SRC-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
                const histClassId = compiled.reportCard.class_id || null;

                await dualWrite(
                  `INSERT INTO session_report_cards (
                     id, school_id, student_id, class_id, academic_session_id,
                     status, total_score, average_score, subjects_count, terms_count,
                     class_position, class_size, promotion_status, term_averages_json,
                     attendance_summary_json, behaviour_summary_json, teacher_remark, verification_code,
                     snapshot_json, created_by, published_by, published_at, created_at, updated_at
                   ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,${publishScores ? 'CURRENT_TIMESTAMP' : 'NULL'},CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
                   ON CONFLICT (school_id, student_id, academic_session_id) DO UPDATE SET
                     class_id = EXCLUDED.class_id,
                     status = CASE WHEN $6 = 'PUBLISHED' THEN 'PUBLISHED' ELSE session_report_cards.status END,
                     total_score = EXCLUDED.total_score,
                     average_score = EXCLUDED.average_score,
                     subjects_count = EXCLUDED.subjects_count,
                     terms_count = EXCLUDED.terms_count,
                     class_position = EXCLUDED.class_position,
                     class_size = EXCLUDED.class_size,
                     term_averages_json = EXCLUDED.term_averages_json,
                     snapshot_json = CASE WHEN $6 = 'PUBLISHED' THEN EXCLUDED.snapshot_json ELSE session_report_cards.snapshot_json END,
                     published_by = COALESCE(session_report_cards.published_by, EXCLUDED.published_by),
                     published_at = COALESCE(session_report_cards.published_at, EXCLUDED.published_at),
                     updated_at = CURRENT_TIMESTAMP`,
                  `INSERT INTO session_report_cards (
                     id, school_id, student_id, class_id, academic_session_id,
                     status, total_score, average_score, subjects_count, terms_count,
                     class_position, class_size, promotion_status, term_averages_json,
                     attendance_summary_json, behaviour_summary_json, teacher_remark, verification_code,
                     snapshot_json, created_by, published_by, published_at, created_at, updated_at
                   ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,${publishScores ? 'CURRENT_TIMESTAMP' : 'NULL'},CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
                   ON CONFLICT(school_id, student_id, academic_session_id) DO UPDATE SET
                     class_id = excluded.class_id,
                     status = CASE WHEN excluded.status = 'PUBLISHED' THEN 'PUBLISHED' ELSE session_report_cards.status END,
                     total_score = excluded.total_score,
                     average_score = excluded.average_score,
                     subjects_count = excluded.subjects_count,
                     terms_count = excluded.terms_count,
                     class_position = excluded.class_position,
                     class_size = excluded.class_size,
                     term_averages_json = excluded.term_averages_json,
                     snapshot_json = CASE WHEN excluded.status = 'PUBLISHED' THEN excluded.snapshot_json ELSE session_report_cards.snapshot_json END,
                     published_by = COALESCE(session_report_cards.published_by, excluded.published_by),
                     published_at = COALESCE(session_report_cards.published_at, excluded.published_at),
                     updated_at = CURRENT_TIMESTAMP`,
                  [
                    srcId,
                    schoolId,
                    studentId,
                    histClassId,
                    sessionId,
                    rcStatus,
                    bd.total_score,
                    bd.average_score,
                    bd.subjects_count,
                    bd.terms_count,
                    bd.class_position,
                    bd.class_size,
                    bd.promotion_status || 'PENDING',
                    JSON.stringify(bd.term_averages || []),
                    JSON.stringify(bd.attendance_summary || {}),
                    JSON.stringify(bd.behaviour_summary || {}),
                    bd.teacher_remark || null,
                    verCode,
                    publishScores ? JSON.stringify(bd) : null,
                    actorId,
                    publishScores ? actorId : null,
                  ]
                );
                return true;
              })
            );
            for (const s of settled) {
              if (s.status === 'fulfilled' && s.value) sessionReportsGenerated += 1;
            }
          }
        }
      }

      logAudit({
        actorId,
        actorEmail: req.user?.email,
        schoolId,
        action: 'IMPORT_BULK_RESULTS',
        entity: 'HISTORICAL_BACKLOG',
        metadata: {
          rowsImported: analysis.validRows.length,
          invalidRows: analysis.invalidRows.length,
          sessionsCreated,
          termsCreated,
          classesCreated,
          subjectsCreated,
          registrationsSaved,
          scoresSaved,
          termReportsGenerated,
          sessionReportsGenerated,
          publishScores,
          autoGenerateReports,
        },
      });

      const learnerCount = new Set(analysis.validRows.map((r) => r.student_id)).size;
      const reportSummaryText =
        autoGenerateReports && scoresSaved > 0
          ? ` Compiled ${termReportsGenerated} ${instProfile.labels.cycle.toLowerCase()} report(s) and ${sessionReportsGenerated} session cumulative report(s).`
          : '';

      return res.status(201).json({
        success: true,
        message: `Imported ${registrationsSaved} registration(s) and ${scoresSaved} result score(s) across ${learnerCount} learner(s).${reportSummaryText} Current class placements remain untouched.`,
        summary: {
          rowsImported: analysis.validRows.length,
          invalidRows: analysis.invalidRows.length,
          sessionsCreated,
          termsCreated,
          classesCreated,
          subjectsCreated,
          registrationsSaved,
          scoresSaved,
          termReportsGenerated,
          sessionReportsGenerated,
        },
        invalidRows: analysis.invalidRows.slice(0, 20),
      });
    } catch (err: any) {
      console.error('[Bulk Results Import Error]', err);
      return res.status(500).json({
        error: 'BACKLOG_IMPORT_FAILED',
        message: safeClientError(err, 'Failed to import bulk results.'),
      });
    }
  }
);

// ==============================================================================
// 4b. ONE-CLICK REUSE REGISTERED COURSES FOR GRADING AT SCALE
// POST /api/v1/school/examinations/from-registrations
// Finds or creates an examination for (session, term, class_id, optional department)
// and returns all registered courses + student counts + grading completion progress.
// ==============================================================================
courseAndBacklogRouter.post(
  '/examinations/from-registrations',
  requireAuth,
  requireTenant,
  requireRole(ADMIN_ONLY_ROLES),
  async (req: AuthenticatedRequest, res) => {
    try {
      const schoolId = req.targetSchoolId!;
      const actorId = req.user?.id || null;
      const { academic_session_id, term_id, class_id, department, class_arm_id, title } = req.body || {};

      if (!academic_session_id || !term_id) {
        return res.status(400).json({
          error: 'MISSING_CYCLE',
          message: 'Select both Academic Session and Term / Semester to launch grading.',
        });
      }

      const [ses, term, cls, settings] = await Promise.all([
        dbGet(
          `SELECT id, name FROM academic_sessions WHERE id = $1 AND school_id = $2 LIMIT 1`,
          `SELECT id, name FROM academic_sessions WHERE id = ? AND school_id = ? LIMIT 1`,
          [academic_session_id, schoolId]
        ),
        dbGet(
          `SELECT id, name FROM terms WHERE id = $1 AND school_id = $2 LIMIT 1`,
          `SELECT id, name FROM terms WHERE id = ? AND school_id = ? LIMIT 1`,
          [term_id, schoolId]
        ),
        class_id
          ? dbGet(
              `SELECT id, name FROM classes WHERE id = $1 AND school_id = $2 LIMIT 1`,
              `SELECT id, name FROM classes WHERE id = ? AND school_id = ? LIMIT 1`,
              [class_id, schoolId]
            )
          : Promise.resolve(null),
        getSchoolAcademicSettings(schoolId),
      ]);

      if (!ses || !term) {
        return res.status(404).json({ error: 'CYCLE_NOT_FOUND', message: 'Academic session or term/semester not found.' });
      }

      const cleanDept = department && String(department).trim() ? String(department).trim().slice(0, 120) : null;
      const cleanArmId = class_arm_id && String(class_arm_id).trim() ? String(class_arm_id).trim() : null;

      // Look for an existing active examination matching this exact scope
      const lookupParams: any[] = [schoolId, academic_session_id, term_id];
      let exPg = `SELECT ex.*, ses.name as session_name, t.name as term_name, c.name as class_name
                  FROM examinations ex
                  LEFT JOIN academic_sessions ses ON ex.academic_session_id = ses.id
                  LEFT JOIN terms t ON ex.term_id = t.id
                  LEFT JOIN classes c ON ex.class_id = c.id
                  WHERE ex.school_id = $1 AND ex.academic_session_id = $2 AND ex.term_id = $3
                    AND (ex.is_deleted = 0 OR ex.is_deleted IS NULL)`;
      let exSq = `SELECT ex.*, ses.name as session_name, t.name as term_name, c.name as class_name
                  FROM examinations ex
                  LEFT JOIN academic_sessions ses ON ex.academic_session_id = ses.id
                  LEFT JOIN terms t ON ex.term_id = t.id
                  LEFT JOIN classes c ON ex.class_id = c.id
                  WHERE ex.school_id = ? AND ex.academic_session_id = ? AND ex.term_id = ?
                    AND (ex.is_deleted = 0 OR ex.is_deleted IS NULL)`;
      let idx = 4;
      if (class_id) {
        exPg += ` AND ex.class_id = $${idx++}`;
        exSq += ` AND ex.class_id = ?`;
        lookupParams.push(class_id);
      } else {
        exPg += ` AND ex.class_id IS NULL`;
        exSq += ` AND ex.class_id IS NULL`;
      }
      if (cleanDept) {
        exPg += ` AND LOWER(TRIM(COALESCE(ex.department, ''))) = LOWER(TRIM($${idx++}))`;
        exSq += ` AND LOWER(TRIM(COALESCE(ex.department, ''))) = LOWER(TRIM(?))`;
        lookupParams.push(cleanDept);
      } else {
        exPg += ` AND (ex.department IS NULL OR TRIM(ex.department) = '')`;
        exSq += ` AND (ex.department IS NULL OR TRIM(ex.department) = '')`;
      }
      exPg += ` ORDER BY ex.created_at DESC LIMIT 1`;
      exSq += ` ORDER BY ex.created_at DESC LIMIT 1`;

      let exam = await dbGet(exPg, exSq, lookupParams);
      let created = false;

      if (!exam) {
        const examId = newId('exm');
        const caMax = Number(settings.ca_max_score ?? 40);
        const examMax = Number(settings.exam_max_score ?? 60);
        const totalMax = caMax + examMax;
        const autoTitle =
          (title && String(title).trim()) ||
          [cls?.name || 'All Levels', cleanDept ? `(${cleanDept})` : null, term.name, 'Examination']
            .filter(Boolean)
            .join(' ');

        await dualWrite(
          `INSERT INTO examinations (
             id, school_id, academic_session_id, term_id, class_id, class_arm_id, department, title, exam_type,
             ca_max_score, exam_max_score, total_max_score, status, created_by, is_deleted, created_at, updated_at
           ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'TERMLY',$9,$10,$11,'DRAFT',$12,0,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
          `INSERT INTO examinations (
             id, school_id, academic_session_id, term_id, class_id, class_arm_id, department, title, exam_type,
             ca_max_score, exam_max_score, total_max_score, status, created_by, is_deleted, created_at, updated_at
           ) VALUES (?,?,?,?,?,?,?,?,'TERMLY',?,?,?,'DRAFT',?,0,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
          [examId, schoolId, academic_session_id, term_id, class_id || null, cleanArmId, cleanDept, autoTitle, caMax, examMax, totalMax, actorId]
        );
        exam = await dbGet(
          `SELECT ex.*, ses.name as session_name, t.name as term_name, c.name as class_name
           FROM examinations ex
           LEFT JOIN academic_sessions ses ON ex.academic_session_id = ses.id
           LEFT JOIN terms t ON ex.term_id = t.id
           LEFT JOIN classes c ON ex.class_id = c.id
           WHERE ex.id = $1`,
          `SELECT ex.*, ses.name as session_name, t.name as term_name, c.name as class_name
           FROM examinations ex
           LEFT JOIN academic_sessions ses ON ex.academic_session_id = ses.id
           LEFT JOIN terms t ON ex.term_id = t.id
           LEFT JOIN classes c ON ex.class_id = c.id
           WHERE ex.id = ?`,
          [examId]
        );
        created = true;
        logAudit({
          actorId,
          actorEmail: req.user?.email,
          schoolId,
          action: 'CREATE_EXAM_FROM_REGISTRATIONS',
          entity: 'EXAMINATION',
          entityId: examId,
          metadata: { title: autoTitle, class_id: class_id || null, department: cleanDept, term: term.name },
        });
      }

      // Query all registered courses in this scope with student count & graded count
      const regParams: any[] = [exam.id, schoolId, academic_session_id, term_id];
      let rPg = `
        SELECT sub.id as subject_id, sub.code, sub.name, sub.department, sub.semester_tag, sub.course_type,
               MAX(COALESCE(r.credit_units_snapshot, sub.credit_units, 3)) as credit_units,
               COUNT(DISTINCT r.student_id) as registered_count,
               COUNT(DISTINCT ss.student_id) as scored_count
        FROM student_course_registrations r
        JOIN students s ON r.student_id = s.id AND (s.is_deleted = 0 OR s.is_deleted IS NULL)
        JOIN subjects sub ON r.subject_id = sub.id AND (sub.is_deleted = 0 OR sub.is_deleted IS NULL)
        LEFT JOIN student_scores ss
          ON ss.school_id = r.school_id
         AND ss.examination_id = $1
         AND ss.student_id = r.student_id
         AND ss.subject_id = r.subject_id
        WHERE r.school_id = $2 AND r.academic_session_id = $3 AND r.term_id = $4 AND r.status != 'DROPPED'
      `;
      let rSq = `
        SELECT sub.id as subject_id, sub.code, sub.name, sub.department, sub.semester_tag, sub.course_type,
               MAX(COALESCE(r.credit_units_snapshot, sub.credit_units, 3)) as credit_units,
               COUNT(DISTINCT r.student_id) as registered_count,
               COUNT(DISTINCT ss.student_id) as scored_count
        FROM student_course_registrations r
        JOIN students s ON r.student_id = s.id AND (s.is_deleted = 0 OR s.is_deleted IS NULL)
        JOIN subjects sub ON r.subject_id = sub.id AND (sub.is_deleted = 0 OR sub.is_deleted IS NULL)
        LEFT JOIN student_scores ss
          ON ss.school_id = r.school_id
         AND ss.examination_id = ?
         AND ss.student_id = r.student_id
         AND ss.subject_id = r.subject_id
        WHERE r.school_id = ? AND r.academic_session_id = ? AND r.term_id = ? AND r.status != 'DROPPED'
      `;
      let rIdx = 5;
      if (class_id) {
        const c1 = rIdx++;
        const c2 = rIdx++;
        rPg += ` AND (COALESCE(r.class_id, s.class_id) = $${c1} OR sub.class_id = $${c2})`;
        rSq += ` AND (COALESCE(r.class_id, s.class_id) = ? OR sub.class_id = ?)`;
        regParams.push(class_id, class_id);
      }
      if (cleanDept) {
        rPg += ` AND LOWER(TRIM(COALESCE(s.class_arm_name, ''))) = LOWER(TRIM($${rIdx++}))`;
        rSq += ` AND LOWER(TRIM(COALESCE(s.class_arm_name, ''))) = LOWER(TRIM(?))`;
        regParams.push(cleanDept);
      }
      rPg += ` GROUP BY sub.id, sub.code, sub.name, sub.department, sub.semester_tag, sub.course_type ORDER BY sub.code ASC, sub.name ASC`;
      rSq += ` GROUP BY sub.id, sub.code, sub.name, sub.department, sub.semester_tag, sub.course_type ORDER BY sub.code ASC, sub.name ASC`;

      const registeredSubjects = (await dbAll(rPg, rSq, regParams)).map((row: any) => ({
        subject_id: row.subject_id,
        code: row.code,
        name: row.name,
        department: row.department || null,
        semester_tag: row.semester_tag || null,
        course_type: row.course_type || 'CORE',
        credit_units: Number(row.credit_units ?? 3),
        registered_count: Number(row.registered_count || 0),
        scored_count: Number(row.scored_count || 0),
      }));

      return res.status(created ? 201 : 200).json({
        success: true,
        created,
        examination: exam,
        registered_subjects: registeredSubjects,
        message: created
          ? `Created "${exam.title}" linked to ${registeredSubjects.length} registered course(s).`
          : `Opened "${exam.title}" with ${registeredSubjects.length} registered course(s).`,
      });
    } catch (err: any) {
      console.error('[Create Exam From Registrations Error]', err);
      return res.status(500).json({
        error: 'EXAM_FROM_REGISTRATIONS_FAILED',
        message: safeClientError(err, 'Failed to launch grading examination from registered courses.'),
      });
    }
  }
);

// ==============================================================================
// 5. CLASS / LEVEL / DEPARTMENT MASTER BROADSHEET (Students x Subjects + GPA + Rank)
// GET /api/v1/school/examinations/:id/broadsheet?department=...
// ==============================================================================
courseAndBacklogRouter.get(
  '/examinations/:id/broadsheet',
  requireAuth,
  requireTenant,
  requireRole(ACADEMIC_READ_ROLES),
  async (req: AuthenticatedRequest, res) => {
    try {
      const schoolId = req.targetSchoolId!;
      const examId = req.params.id;
      const departmentFilter = String((req.query as Record<string, string>)?.department || '').trim();

      const exam = await dbGet(
        `SELECT ex.*, ses.name as session_name, t.name as term_name, c.name as class_name
         FROM examinations ex
         LEFT JOIN academic_sessions ses ON ex.academic_session_id = ses.id
         LEFT JOIN terms t ON ex.term_id = t.id
         LEFT JOIN classes c ON ex.class_id = c.id
         WHERE ex.id = $1 AND ex.school_id = $2 AND (ex.is_deleted = 0 OR ex.is_deleted IS NULL)
         LIMIT 1`,
        `SELECT ex.*, ses.name as session_name, t.name as term_name, c.name as class_name
         FROM examinations ex
         LEFT JOIN academic_sessions ses ON ex.academic_session_id = ses.id
         LEFT JOIN terms t ON ex.term_id = t.id
         LEFT JOIN classes c ON ex.class_id = c.id
         WHERE ex.id = ? AND ex.school_id = ? AND (ex.is_deleted = 0 OR ex.is_deleted IS NULL)
         LIMIT 1`,
        [examId, schoolId]
      );
      if (!exam) {
        return res.status(404).json({ error: 'EXAM_NOT_FOUND', message: 'Examination not found.' });
      }

      const school = await dbGet(
        `SELECT id, name, type FROM schools WHERE id = $1`,
        `SELECT id, name, type FROM schools WHERE id = ?`,
        [schoolId]
      );
      const tenantSettings = await dbGet(
        `SELECT institution_category, academic_cycle_type, cycle_labels_json, grading_mode, terminology_json
         FROM school_settings WHERE school_id = $1 LIMIT 1`,
        `SELECT institution_category, academic_cycle_type, cycle_labels_json, grading_mode, terminology_json
         FROM school_settings WHERE school_id = ? LIMIT 1`,
        [schoolId]
      );
      const instProfile = resolveInstitutionProfile(school, tenantSettings);
      const isGpaMode = instProfile.gradingMode === 'GPA_5' || instProfile.gradingMode === 'GPA_4';

      const allScores = await dbAll(
        `SELECT ss.*, s.full_name as student_name, s.admission_number,
                s.class_arm_name as student_department,
                sub.name as subject_name, sub.code as subject_code, sub.department as subject_department,
                COALESCE(scr.credit_units_snapshot, sub.credit_units, 3) as credit_units
         FROM student_scores ss
         JOIN students s ON ss.student_id = s.id
         JOIN subjects sub ON ss.subject_id = sub.id
         LEFT JOIN student_course_registrations scr
           ON scr.school_id = ss.school_id
          AND scr.student_id = ss.student_id
          AND scr.academic_session_id = ss.academic_session_id
          AND scr.term_id = ss.term_id
          AND scr.subject_id = ss.subject_id
          AND scr.status != 'DROPPED'
         WHERE ss.school_id = $1 AND ss.examination_id = $2 AND (s.is_deleted = 0 OR s.is_deleted IS NULL)
         ORDER BY s.full_name ASC, sub.code ASC`,
        `SELECT ss.*, s.full_name as student_name, s.admission_number,
                s.class_arm_name as student_department,
                sub.name as subject_name, sub.code as subject_code, sub.department as subject_department,
                COALESCE(scr.credit_units_snapshot, sub.credit_units, 3) as credit_units
         FROM student_scores ss
         JOIN students s ON ss.student_id = s.id
         JOIN subjects sub ON ss.subject_id = sub.id
         LEFT JOIN student_course_registrations scr
           ON scr.school_id = ss.school_id
          AND scr.student_id = ss.student_id
          AND scr.academic_session_id = ss.academic_session_id
          AND scr.term_id = ss.term_id
          AND scr.subject_id = ss.subject_id
          AND scr.status != 'DROPPED'
         WHERE ss.school_id = ? AND ss.examination_id = ? AND (s.is_deleted = 0 OR s.is_deleted IS NULL)
         ORDER BY s.full_name ASC, sub.code ASC`,
        [schoolId, examId]
      );

      const availableDepartments = Array.from(
        new Set(
          allScores
            .map((sc: any) => String(sc.student_department || '').trim())
            .filter(Boolean)
        )
      ).sort((a, b) => a.localeCompare(b));

      const scores = departmentFilter
        ? allScores.filter(
            (sc: any) => String(sc.student_department || '').trim().toLowerCase() === departmentFilter.toLowerCase()
          )
        : allScores;

      const subjectColsMap = new Map<string, { id: string; code: string; name: string; credit_units: number; department: string | null }>();
      const studentMap = new Map<string, {
        student_id: string;
        admission_number: string | null;
        student_name: string;
        department: string | null;
        scores: Record<string, { total: number; grade: string; percentage: number }>;
        total_score: number;
        subjects_count: number;
        pct_sum: number;
        units_sum: number;
        qp_sum: number;
      }>();

      const maxScore = Number(exam.total_max_score) > 0 ? Number(exam.total_max_score) : 100;

      for (const sc of scores) {
        const units = sc.credit_units !== null && sc.credit_units !== undefined ? Number(sc.credit_units) : 3;
        if (!subjectColsMap.has(sc.subject_id)) {
          subjectColsMap.set(sc.subject_id, {
            id: sc.subject_id,
            code: sc.subject_code || sc.subject_name.slice(0, 5).toUpperCase(),
            name: sc.subject_name,
            credit_units: units,
            department: sc.subject_department || null,
          });
        }
        if (!studentMap.has(sc.student_id)) {
          studentMap.set(sc.student_id, {
            student_id: sc.student_id,
            admission_number: sc.admission_number || null,
            student_name: sc.student_name,
            department: sc.student_department || null,
            scores: {},
            total_score: 0,
            subjects_count: 0,
            pct_sum: 0,
            units_sum: 0,
            qp_sum: 0,
          });
        }
        const entry = studentMap.get(sc.student_id)!;
        const total = Number(sc.total_score ?? 0);
        const pct = Math.round(((total / maxScore) * 100) * 100) / 100;
        entry.scores[sc.subject_id] = { total, grade: sc.grade || '', percentage: pct };
        entry.total_score += total;
        entry.subjects_count += 1;
        entry.pct_sum += pct;
        if (isGpaMode) {
          const band = computeGpaGradeBand(pct, instProfile.gradingMode);
          entry.units_sum += units;
          entry.qp_sum += units * band.points;
        }
      }

      const subjectColumns = Array.from(subjectColsMap.values()).sort((a, b) => a.code.localeCompare(b.code));
      const rows = Array.from(studentMap.values())
        .map((st) => ({
          student_id: st.student_id,
          admission_number: st.admission_number,
          student_name: st.student_name,
          department: st.department,
          scores: st.scores,
          subjects_count: st.subjects_count,
          total_score: Math.round(st.total_score * 100) / 100,
          average_score: st.subjects_count > 0 ? Math.round((st.pct_sum / st.subjects_count) * 100) / 100 : 0,
          gpa: isGpaMode && st.units_sum > 0 ? Math.round((st.qp_sum / st.units_sum) * 100) / 100 : null,
          credit_units: isGpaMode ? st.units_sum : null,
          position: 0,
        }))
        .sort((a, b) => (isGpaMode ? (b.gpa ?? 0) - (a.gpa ?? 0) : b.average_score - a.average_score));

      for (let i = 0; i < rows.length; i++) {
        if (i > 0) {
          const prevMetric = isGpaMode ? rows[i - 1].gpa : rows[i - 1].average_score;
          const currMetric = isGpaMode ? rows[i].gpa : rows[i].average_score;
          rows[i].position = prevMetric === currMetric ? rows[i - 1].position : i + 1;
        } else {
          rows[i].position = 1;
        }
      }

      return res.json({
        success: true,
        exam: {
          id: exam.id,
          title: exam.title,
          session_name: exam.session_name,
          term_name: exam.term_name,
          class_name: exam.class_name,
          department: exam.department || null,
          status: exam.status,
          total_max_score: maxScore,
        },
        gradingMode: instProfile.gradingMode,
        isGpaMode,
        available_departments: availableDepartments,
        active_department: departmentFilter || null,
        subjects: subjectColumns,
        rows,
      });
    } catch (err: any) {
      console.error('[Broadsheet Error]', err);
      return res.status(500).json({
        error: 'BROADSHEET_FAILED',
        message: safeClientError(err, 'Failed to compile examination broadsheet.'),
      });
    }
  }
);

// ==============================================================================
// 6. BULK RESULTS CORRECTION, REASSIGNMENT (FIX WRONG CLASS/LEVEL/SESSION/TERM)
//    & BULK DELETE WITH CASCADING REPORT CARD SYNC
// ==============================================================================

async function syncAffectedReportCards(
  schoolId: string,
  actorId: string | null,
  touchedTerms: Map<string, { sessionId: string; termId: string; studentIds: Set<string> }>,
  touchedSessions: Map<string, Set<string>>
): Promise<{ termReportsUpdated: number; termReportsDeleted: number; sessionReportsUpdated: number; sessionReportsDeleted: number }> {
  let termReportsUpdated = 0;
  let termReportsDeleted = 0;
  let sessionReportsUpdated = 0;
  let sessionReportsDeleted = 0;

  // 1. Sync Term / Semester Report Cards
  for (const [, meta] of touchedTerms) {
    const { sessionId, termId, studentIds } = meta;
    if (!sessionId || !termId) continue;

    // Fetch ALL students with active scores in this (sessionId, termId) so class positions stay exact
    const activeStudents = await dbAll(
      `SELECT DISTINCT ss.student_id, s.class_id as current_class_id
       FROM student_scores ss
       JOIN examinations ex ON ss.examination_id = ex.id
       JOIN students s ON ss.student_id = s.id
       WHERE ss.school_id = $1 AND ss.academic_session_id = $2 AND ss.term_id = $3
         AND (ex.is_deleted = 0 OR ex.is_deleted IS NULL)
         AND (s.is_deleted = 0 OR s.is_deleted IS NULL)`,
      `SELECT DISTINCT ss.student_id, s.class_id as current_class_id
       FROM student_scores ss
       JOIN examinations ex ON ss.examination_id = ex.id
       JOIN students s ON ss.student_id = s.id
       WHERE ss.school_id = ? AND ss.academic_session_id = ? AND ss.term_id = ?
         AND (ex.is_deleted = 0 OR ex.is_deleted IS NULL)
         AND (s.is_deleted = 0 OR s.is_deleted IS NULL)`,
      [schoolId, sessionId, termId]
    );
    const activeStudentIdSet = new Set(activeStudents.map((r: any) => r.student_id));

    // Delete stale report_cards for affected students who now have 0 scores in this (sessionId, termId)
    for (const sid of studentIds) {
      if (!activeStudentIdSet.has(sid)) {
        const existingRc = await dbGet(
          `SELECT id FROM report_cards WHERE school_id = $1 AND student_id = $2 AND academic_session_id = $3 AND term_id = $4 LIMIT 1`,
          `SELECT id FROM report_cards WHERE school_id = ? AND student_id = ? AND academic_session_id = ? AND term_id = ? LIMIT 1`,
          [schoolId, sid, sessionId, termId]
        );
        if (existingRc) {
          await dualWrite(
            `DELETE FROM report_cards WHERE id = $1 AND school_id = $2`,
            `DELETE FROM report_cards WHERE id = ? AND school_id = ?`,
            [existingRc.id, schoolId]
          );
          termReportsDeleted += 1;
        }
      }
    }

    if (activeStudents.length === 0) continue;

    const computed: Array<{
      studentId: string;
      resolvedClassId: string | null;
      examId: string | null;
      anyPublished: boolean;
      totalScore: number;
      averageScore: number;
      subjectsCount: number;
    }> = [];

    for (const row of activeStudents) {
      const stuScores = await dbAll(
        `SELECT ss.total_score, ss.class_id, ss.examination_id, ss.status, ex.total_max_score, ex.status as exam_status
         FROM student_scores ss
         JOIN examinations ex ON ss.examination_id = ex.id
         WHERE ss.school_id = $1 AND ss.student_id = $2 AND ss.academic_session_id = $3 AND ss.term_id = $4
           AND (ex.is_deleted = 0 OR ex.is_deleted IS NULL)`,
        `SELECT ss.total_score, ss.class_id, ss.examination_id, ss.status, ex.total_max_score, ex.status as exam_status
         FROM student_scores ss
         JOIN examinations ex ON ss.examination_id = ex.id
         WHERE ss.school_id = ? AND ss.student_id = ? AND ss.academic_session_id = ? AND ss.term_id = ?
           AND (ex.is_deleted = 0 OR ex.is_deleted IS NULL)`,
        [schoolId, row.student_id, sessionId, termId]
      );
      const valid = stuScores.filter((s: any) => s.total_score !== null && s.total_score !== undefined);
      if (valid.length === 0) continue;

      const scoreClassId = valid.find((s: any) => s.class_id)?.class_id || null;
      const histCls = scoreClassId
        ? { class_id: scoreClassId }
        : await resolveHistoricalStudentClass(schoolId, row.student_id, sessionId, {
            class_id: row.current_class_id || null,
          });
      const resolvedClassId = histCls.class_id || row.current_class_id || null;
      const totalScore = Math.round(valid.reduce((acc: number, s: any) => acc + Number(s.total_score || 0), 0) * 100) / 100;
      const pctSum = valid.reduce((acc: number, s: any) => {
        const max = Number(s.total_max_score) > 0 ? Number(s.total_max_score) : 100;
        return acc + (Number(s.total_score) / max) * 100;
      }, 0);
      const averageScore = Math.round((pctSum / valid.length) * 100) / 100;
      const anyPublished = valid.some((s: any) => s.status === 'PUBLISHED' || s.exam_status === 'PUBLISHED');

      computed.push({
        studentId: row.student_id,
        resolvedClassId,
        examId: valid[0]?.examination_id || null,
        anyPublished,
        totalScore,
        averageScore,
        subjectsCount: valid.length,
      });
    }

    const byClass = new Map<string, typeof computed>();
    for (const item of computed) {
      const key = item.resolvedClassId || 'UNASSIGNED';
      if (!byClass.has(key)) byClass.set(key, []);
      byClass.get(key)!.push(item);
    }

    for (const [, group] of byClass) {
      const sorted = [...group].sort((a, b) => b.averageScore - a.averageScore);
      const classSize = sorted.length;
      for (let idx = 0; idx < sorted.length; idx++) {
        const item = sorted[idx];
        const position = idx > 0 && item.averageScore === sorted[idx - 1].averageScore ? idx : idx + 1;
        const existingRc = await dbGet(
          `SELECT id, status FROM report_cards WHERE school_id = $1 AND student_id = $2 AND academic_session_id = $3 AND term_id = $4 LIMIT 1`,
          `SELECT id, status FROM report_cards WHERE school_id = ? AND student_id = ? AND academic_session_id = ? AND term_id = ? LIMIT 1`,
          [schoolId, item.studentId, sessionId, termId]
        );
        // Only update/create if this student was touched OR already had a report card in this class (to keep positions accurate)
        if (!existingRc && !studentIds.has(item.studentId)) continue;

        const targetStatus = existingRc?.status === 'PUBLISHED' || item.anyPublished ? 'PUBLISHED' : existingRc?.status || 'DRAFT';
        if (existingRc) {
          await dualWrite(
            `UPDATE report_cards
             SET class_id = $1, examination_id = COALESCE($2, examination_id),
                 total_score = $3, average_score = $4, subjects_count = $5,
                 class_position = $6, class_size = $7, updated_at = CURRENT_TIMESTAMP
             WHERE id = $8 AND school_id = $9`,
            `UPDATE report_cards
             SET class_id = ?, examination_id = COALESCE(?, examination_id),
                 total_score = ?, average_score = ?, subjects_count = ?,
                 class_position = ?, class_size = ?, updated_at = CURRENT_TIMESTAMP
             WHERE id = ? AND school_id = ?`,
            [
              item.resolvedClassId,
              item.examId,
              item.totalScore,
              item.averageScore,
              item.subjectsCount,
              position,
              classSize,
              existingRc.id,
              schoolId,
            ]
          );
        } else {
          const rcId = newId('rc');
          const verCode = `RC-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
          await dualWrite(
            `INSERT INTO report_cards (
               id, school_id, student_id, class_id, academic_session_id, term_id, examination_id,
               status, total_score, average_score, subjects_count, class_position, class_size,
               verification_code, created_by, published_by, published_at, created_at, updated_at
             ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,${targetStatus === 'PUBLISHED' ? 'CURRENT_TIMESTAMP' : 'NULL'},CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
            `INSERT INTO report_cards (
               id, school_id, student_id, class_id, academic_session_id, term_id, examination_id,
               status, total_score, average_score, subjects_count, class_position, class_size,
               verification_code, created_by, published_by, published_at, created_at, updated_at
             ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,${targetStatus === 'PUBLISHED' ? 'CURRENT_TIMESTAMP' : 'NULL'},CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
            [
              rcId,
              schoolId,
              item.studentId,
              item.resolvedClassId,
              sessionId,
              termId,
              item.examId,
              targetStatus,
              item.totalScore,
              item.averageScore,
              item.subjectsCount,
              position,
              classSize,
              verCode,
              actorId,
              targetStatus === 'PUBLISHED' ? actorId : null,
            ]
          );
        }

        if (targetStatus === 'PUBLISHED') {
          const compiledTerm = await compileTermReportCard(schoolId, item.studentId, sessionId, termId, {
            onlyPublished: false,
            visibilityRole: 'ADMIN',
            forceLive: true,
          });
          if (compiledTerm?.reportCard?.breakdown) {
            const bd = compiledTerm.reportCard.breakdown;
            await dualWrite(
              `UPDATE report_cards
               SET snapshot_json = $1, attendance_summary_json = $2, behaviour_summary_json = $3, updated_at = CURRENT_TIMESTAMP
               WHERE school_id = $4 AND student_id = $5 AND academic_session_id = $6 AND term_id = $7`,
              `UPDATE report_cards
               SET snapshot_json = ?, attendance_summary_json = ?, behaviour_summary_json = ?, updated_at = CURRENT_TIMESTAMP
               WHERE school_id = ? AND student_id = ? AND academic_session_id = ? AND term_id = ?`,
              [
                JSON.stringify(bd),
                JSON.stringify(bd.attendance_summary || {}),
                JSON.stringify(bd.behaviour_summary || {}),
                schoolId,
                item.studentId,
                sessionId,
                termId,
              ]
            );
          }
        }
        termReportsUpdated += 1;
      }
    }
  }

  // 2. Sync Full-Session Cumulative Report Cards
  for (const [sessionId, studentIdSet] of touchedSessions) {
    if (!sessionId) continue;
    for (const studentId of studentIdSet) {
      const rem = await dbGet(
        `SELECT COUNT(*) as cnt, MAX(ss.class_id) as sample_class_id
         FROM student_scores ss
         JOIN examinations ex ON ss.examination_id = ex.id
         WHERE ss.school_id = $1 AND ss.student_id = $2 AND ss.academic_session_id = $3
           AND (ex.is_deleted = 0 OR ex.is_deleted IS NULL)`,
        `SELECT COUNT(*) as cnt, MAX(ss.class_id) as sample_class_id
         FROM student_scores ss
         JOIN examinations ex ON ss.examination_id = ex.id
         WHERE ss.school_id = ? AND ss.student_id = ? AND ss.academic_session_id = ?
           AND (ex.is_deleted = 0 OR ex.is_deleted IS NULL)`,
        [schoolId, studentId, sessionId]
      );
      const count = Number(rem?.cnt || 0);
      const existingSrc = await dbGet(
        `SELECT id, status FROM session_report_cards WHERE school_id = $1 AND student_id = $2 AND academic_session_id = $3 LIMIT 1`,
        `SELECT id, status FROM session_report_cards WHERE school_id = ? AND student_id = ? AND academic_session_id = ? LIMIT 1`,
        [schoolId, studentId, sessionId]
      );

      if (count === 0) {
        if (existingSrc) {
          await dualWrite(
            `DELETE FROM session_report_cards WHERE id = $1 AND school_id = $2`,
            `DELETE FROM session_report_cards WHERE id = ? AND school_id = ?`,
            [existingSrc.id, schoolId]
          );
          sessionReportsDeleted += 1;
        }
        continue;
      }

      const compiled = await compileSessionReportCard(schoolId, studentId, sessionId, {
        onlyPublished: false,
        visibilityRole: 'ADMIN',
        forceLive: true,
      });
      if (!compiled?.reportCard?.breakdown) continue;
      const bd = compiled.reportCard.breakdown;
      const resolvedClassId = rem?.sample_class_id || compiled.reportCard.class_id || null;
      const isPub = existingSrc?.status === 'PUBLISHED' || Boolean(bd.terms_count > 0);

      if (existingSrc) {
        await dualWrite(
          `UPDATE session_report_cards
           SET class_id = $1, total_score = $2, average_score = $3, subjects_count = $4,
               terms_count = $5, class_position = $6, class_size = $7, term_averages_json = $8,
               snapshot_json = CASE WHEN status = 'PUBLISHED' THEN $9 ELSE snapshot_json END,
               updated_at = CURRENT_TIMESTAMP
           WHERE id = $10 AND school_id = $11`,
          `UPDATE session_report_cards
           SET class_id = ?, total_score = ?, average_score = ?, subjects_count = ?,
               terms_count = ?, class_position = ?, class_size = ?, term_averages_json = ?,
               snapshot_json = CASE WHEN status = 'PUBLISHED' THEN ? ELSE snapshot_json END,
               updated_at = CURRENT_TIMESTAMP
           WHERE id = ? AND school_id = ?`,
          [
            resolvedClassId,
            bd.total_score,
            bd.average_score,
            bd.subjects_count,
            bd.terms_count,
            bd.class_position,
            bd.class_size,
            JSON.stringify(bd.term_averages || []),
            JSON.stringify(bd),
            existingSrc.id,
            schoolId,
          ]
        );
        sessionReportsUpdated += 1;
      } else if (isPub) {
        const srcId = newId('src');
        const verCode = `SRC-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
        await dualWrite(
          `INSERT INTO session_report_cards (
             id, school_id, student_id, class_id, academic_session_id,
             status, total_score, average_score, subjects_count, terms_count,
             class_position, class_size, promotion_status, term_averages_json,
             attendance_summary_json, behaviour_summary_json, teacher_remark, verification_code,
             snapshot_json, created_by, published_by, published_at, created_at, updated_at
           ) VALUES ($1,$2,$3,$4,$5,'PUBLISHED',$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
          `INSERT INTO session_report_cards (
             id, school_id, student_id, class_id, academic_session_id,
             status, total_score, average_score, subjects_count, terms_count,
             class_position, class_size, promotion_status, term_averages_json,
             attendance_summary_json, behaviour_summary_json, teacher_remark, verification_code,
             snapshot_json, created_by, published_by, published_at, created_at, updated_at
           ) VALUES (?,?,?,?,?,'PUBLISHED',?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
          [
            srcId,
            schoolId,
            studentId,
            resolvedClassId,
            sessionId,
            bd.total_score,
            bd.average_score,
            bd.subjects_count,
            bd.terms_count,
            bd.class_position,
            bd.class_size,
            bd.promotion_status || 'PENDING',
            JSON.stringify(bd.term_averages || []),
            JSON.stringify(bd.attendance_summary || {}),
            JSON.stringify(bd.behaviour_summary || {}),
            bd.teacher_remark || null,
            verCode,
            JSON.stringify(bd),
            actorId,
            actorId,
          ]
        );
        sessionReportsUpdated += 1;
      }
    }
  }

  return { termReportsUpdated, termReportsDeleted, sessionReportsUpdated, sessionReportsDeleted };
}

// 6a. GET /api/v1/school/results/manage — Filterable Score Ledger & Uploaded Exam Batches
courseAndBacklogRouter.get(
  '/results/manage',
  requireAuth,
  requireTenant,
  requireRole(ACADEMIC_READ_ROLES),
  async (req: AuthenticatedRequest, res) => {
    try {
      const schoolId = req.targetSchoolId!;
      const {
        academic_session_id,
        term_id,
        class_id,
        subject_id,
        examination_id,
        department,
        search,
        limit: limitParam,
      } = req.query as Record<string, string>;

      const limit = Math.max(1, Math.min(2000, Number(limitParam) || 500));

      const params: any[] = [schoolId];
      let pgWhere = `WHERE ss.school_id = $1 AND (ex.is_deleted = 0 OR ex.is_deleted IS NULL) AND (s.is_deleted = 0 OR s.is_deleted IS NULL)`;
      let sqWhere = `WHERE ss.school_id = ? AND (ex.is_deleted = 0 OR ex.is_deleted IS NULL) AND (s.is_deleted = 0 OR s.is_deleted IS NULL)`;
      let idx = 2;

      if (academic_session_id) {
        pgWhere += ` AND ss.academic_session_id = $${idx++}`;
        sqWhere += ` AND ss.academic_session_id = ?`;
        params.push(academic_session_id);
      }
      if (term_id) {
        pgWhere += ` AND ss.term_id = $${idx++}`;
        sqWhere += ` AND ss.term_id = ?`;
        params.push(term_id);
      }
      if (class_id) {
        const c1 = idx++;
        const c2 = idx++;
        pgWhere += ` AND (ss.class_id = $${c1} OR ex.class_id = $${c2})`;
        sqWhere += ` AND (ss.class_id = ? OR ex.class_id = ?)`;
        params.push(class_id, class_id);
      }
      if (subject_id) {
        pgWhere += ` AND ss.subject_id = $${idx++}`;
        sqWhere += ` AND ss.subject_id = ?`;
        params.push(subject_id);
      }
      if (examination_id) {
        pgWhere += ` AND ss.examination_id = $${idx++}`;
        sqWhere += ` AND ss.examination_id = ?`;
        params.push(examination_id);
      }
      if (department && department.trim()) {
        const d1 = idx++;
        const d2 = idx++;
        pgWhere += ` AND (LOWER(TRIM(COALESCE(ex.department, ''))) = LOWER(TRIM($${d1})) OR LOWER(TRIM(COALESCE(s.class_arm_name, ''))) = LOWER(TRIM($${d2})))`;
        sqWhere += ` AND (LOWER(TRIM(COALESCE(ex.department, ''))) = LOWER(TRIM(?)) OR LOWER(TRIM(COALESCE(s.class_arm_name, ''))) = LOWER(TRIM(?)))`;
        params.push(department.trim(), department.trim());
      }
      if (search && search.trim()) {
        const q = `%${search.trim().toLowerCase()}%`;
        const s1 = idx++;
        const s2 = idx++;
        const s3 = idx++;
        const s4 = idx++;
        pgWhere += ` AND (LOWER(s.full_name) LIKE $${s1} OR LOWER(COALESCE(s.admission_number, '')) LIKE $${s2} OR LOWER(sub.name) LIKE $${s3} OR LOWER(COALESCE(sub.code, '')) LIKE $${s4})`;
        sqWhere += ` AND (LOWER(s.full_name) LIKE ? OR LOWER(COALESCE(s.admission_number, '')) LIKE ? OR LOWER(sub.name) LIKE ? OR LOWER(COALESCE(sub.code, '')) LIKE ?)`;
        params.push(q, q, q, q);
      }

      const limitIdx = idx++;
      const scoreParams = [...params, limit];

      const scores = await dbAll(
        `SELECT ss.id, ss.examination_id, ss.student_id, ss.class_id, ss.subject_id,
                ss.academic_session_id, ss.term_id, ss.ca_score, ss.exam_score, ss.total_score,
                ss.grade, ss.grade_remark, ss.subject_remark, ss.status, ss.updated_at,
                ex.title as exam_title, ex.exam_type, ex.status as exam_status, ex.department as exam_department,
                ex.ca_max_score, ex.exam_max_score, ex.total_max_score,
                s.full_name as student_name, s.admission_number, s.class_arm_name as student_department,
                COALESCE(c.name, ec.name, s.class_name) as class_name,
                sub.code as subject_code, sub.name as subject_name,
                ses.name as session_name, t.name as term_name
         FROM student_scores ss
         JOIN examinations ex ON ss.examination_id = ex.id
         JOIN students s ON ss.student_id = s.id
         JOIN subjects sub ON ss.subject_id = sub.id
         LEFT JOIN classes c ON ss.class_id = c.id
         LEFT JOIN classes ec ON ex.class_id = ec.id
         LEFT JOIN academic_sessions ses ON ss.academic_session_id = ses.id
         LEFT JOIN terms t ON ss.term_id = t.id
         ${pgWhere}
         ORDER BY ses.name DESC, t.name ASC, c.name ASC, s.full_name ASC, sub.name ASC
         LIMIT $${limitIdx}`,
        `SELECT ss.id, ss.examination_id, ss.student_id, ss.class_id, ss.subject_id,
                ss.academic_session_id, ss.term_id, ss.ca_score, ss.exam_score, ss.total_score,
                ss.grade, ss.grade_remark, ss.subject_remark, ss.status, ss.updated_at,
                ex.title as exam_title, ex.exam_type, ex.status as exam_status, ex.department as exam_department,
                ex.ca_max_score, ex.exam_max_score, ex.total_max_score,
                s.full_name as student_name, s.admission_number, s.class_arm_name as student_department,
                COALESCE(c.name, ec.name, s.class_name) as class_name,
                sub.code as subject_code, sub.name as subject_name,
                ses.name as session_name, t.name as term_name
         FROM student_scores ss
         JOIN examinations ex ON ss.examination_id = ex.id
         JOIN students s ON ss.student_id = s.id
         JOIN subjects sub ON ss.subject_id = sub.id
         LEFT JOIN classes c ON ss.class_id = c.id
         LEFT JOIN classes ec ON ex.class_id = ec.id
         LEFT JOIN academic_sessions ses ON ss.academic_session_id = ses.id
         LEFT JOIN terms t ON ss.term_id = t.id
         ${sqWhere}
         ORDER BY ses.name DESC, t.name ASC, c.name ASC, s.full_name ASC, sub.name ASC
         LIMIT ?`,
        scoreParams
      );

      // Also return all non-deleted examinations as manageable upload batches (including counts)
      const batchParams: any[] = [schoolId];
      let bPg = `WHERE ex.school_id = $1 AND (ex.is_deleted = 0 OR ex.is_deleted IS NULL)`;
      let bSq = `WHERE ex.school_id = ? AND (ex.is_deleted = 0 OR ex.is_deleted IS NULL)`;
      let bIdx = 2;
      if (academic_session_id) {
        bPg += ` AND ex.academic_session_id = $${bIdx++}`;
        bSq += ` AND ex.academic_session_id = ?`;
        batchParams.push(academic_session_id);
      }
      if (term_id) {
        bPg += ` AND ex.term_id = $${bIdx++}`;
        bSq += ` AND ex.term_id = ?`;
        batchParams.push(term_id);
      }
      if (class_id) {
        const c1 = bIdx++;
        const c2 = bIdx++;
        bPg += ` AND (ex.class_id = $${c1} OR EXISTS (SELECT 1 FROM student_scores ss2 WHERE ss2.examination_id = ex.id AND ss2.school_id = ex.school_id AND ss2.class_id = $${c2}))`;
        bSq += ` AND (ex.class_id = ? OR EXISTS (SELECT 1 FROM student_scores ss2 WHERE ss2.examination_id = ex.id AND ss2.school_id = ex.school_id AND ss2.class_id = ?))`;
        batchParams.push(class_id, class_id);
      }
      if (examination_id) {
        bPg += ` AND ex.id = $${bIdx++}`;
        bSq += ` AND ex.id = ?`;
        batchParams.push(examination_id);
      }

      const batches = await dbAll(
        `SELECT ex.id as examination_id, ex.title, ex.exam_type, ex.status,
                ex.academic_session_id, ses.name as session_name,
                ex.term_id, t.name as term_name,
                ex.class_id, c.name as class_name,
                ex.department, ex.created_at, ex.updated_at,
                COUNT(ss.id) as scores_count,
                COUNT(DISTINCT ss.student_id) as students_count,
                COUNT(DISTINCT ss.subject_id) as subjects_count
         FROM examinations ex
         LEFT JOIN student_scores ss ON ss.examination_id = ex.id AND ss.school_id = ex.school_id
         LEFT JOIN academic_sessions ses ON ex.academic_session_id = ses.id
         LEFT JOIN terms t ON ex.term_id = t.id
         LEFT JOIN classes c ON ex.class_id = c.id
         ${bPg}
         GROUP BY ex.id, ex.title, ex.exam_type, ex.status, ex.academic_session_id, ses.name,
                  ex.term_id, t.name, ex.class_id, c.name, ex.department, ex.created_at, ex.updated_at
         ORDER BY ex.created_at DESC`,
        `SELECT ex.id as examination_id, ex.title, ex.exam_type, ex.status,
                ex.academic_session_id, ses.name as session_name,
                ex.term_id, t.name as term_name,
                ex.class_id, c.name as class_name,
                ex.department, ex.created_at, ex.updated_at,
                COUNT(ss.id) as scores_count,
                COUNT(DISTINCT ss.student_id) as students_count,
                COUNT(DISTINCT ss.subject_id) as subjects_count
         FROM examinations ex
         LEFT JOIN student_scores ss ON ss.examination_id = ex.id AND ss.school_id = ex.school_id
         LEFT JOIN academic_sessions ses ON ex.academic_session_id = ses.id
         LEFT JOIN terms t ON ex.term_id = t.id
         LEFT JOIN classes c ON ex.class_id = c.id
         ${bSq}
         GROUP BY ex.id, ex.title, ex.exam_type, ex.status, ex.academic_session_id, ses.name,
                  ex.term_id, t.name, ex.class_id, c.name, ex.department, ex.created_at, ex.updated_at
         ORDER BY ex.created_at DESC`,
        batchParams
      );

      return res.json({
        success: true,
        scores,
        batches: batches.map((b: any) => ({
          ...b,
          scores_count: Number(b.scores_count || 0),
          students_count: Number(b.students_count || 0),
          subjects_count: Number(b.subjects_count || 0),
        })),
      });
    } catch (err: any) {
      console.error('[Results Manage Fetch Error]', err);
      return res.status(500).json({ error: 'MANAGE_RESULTS_FAILED', message: safeClientError(err) });
    }
  }
);

// 6b. POST /api/v1/school/results/bulk-reassign
// Atomically moves mistakenly uploaded results/exams from wrong Class/Level/Session/Term/Department
// (e.g. HND 1 -> Year 1 (100L), or JSS 3 -> Primary 1) and syncs registrations, enrollment history & report cards.
courseAndBacklogRouter.post(
  '/results/bulk-reassign',
  requireAuth,
  requireTenant,
  requireRole(ADMIN_ONLY_ROLES),
  async (req: AuthenticatedRequest, res) => {
    try {
      const schoolId = req.targetSchoolId!;
      const actorId = req.user?.id || null;
      const {
        score_ids,
        examination_ids,
        target_class_id,
        target_academic_session_id,
        target_term_id,
        target_department,
        new_exam_title,
        reason,
      } = req.body || {};

      const cleanScoreIds: string[] = Array.isArray(score_ids)
        ? Array.from(new Set(score_ids.map((id: any) => String(id || '').trim()).filter(Boolean)))
        : [];
      const cleanExamIds: string[] = Array.isArray(examination_ids)
        ? Array.from(new Set(examination_ids.map((id: any) => String(id || '').trim()).filter(Boolean)))
        : [];

      if (cleanScoreIds.length === 0 && cleanExamIds.length === 0) {
        return res.status(400).json({
          error: 'NOTHING_SELECTED',
          message: 'Select at least one examination batch or score row to reassign.',
        });
      }

      const hasTargetClass = Boolean(target_class_id && String(target_class_id).trim());
      const hasTargetSession = Boolean(target_academic_session_id && String(target_academic_session_id).trim());
      const hasTargetTerm = Boolean(target_term_id && String(target_term_id).trim());
      const hasTargetDept = target_department !== undefined && target_department !== null && String(target_department).trim() !== '';
      const hasNewTitle = Boolean(new_exam_title && String(new_exam_title).trim());

      if (!hasTargetClass && !hasTargetSession && !hasTargetTerm && !hasTargetDept && !hasNewTitle) {
        return res.status(400).json({
          error: 'NO_CHANGES_SPECIFIED',
          message: 'Select at least one new Class/Level, Session, Term/Semester, Department, or Title to apply.',
        });
      }

      // Verify tenant ownership of every target entity
      let targetClass: any = null;
      if (hasTargetClass) {
        targetClass = await dbGet(
          `SELECT id, name FROM classes WHERE id = $1 AND school_id = $2 LIMIT 1`,
          `SELECT id, name FROM classes WHERE id = ? AND school_id = ? LIMIT 1`,
          [String(target_class_id).trim(), schoolId]
        );
        if (!targetClass) {
          return res.status(404).json({ error: 'CLASS_NOT_FOUND', message: 'Selected target class/level was not found.' });
        }
      }

      let targetSession: any = null;
      if (hasTargetSession) {
        targetSession = await dbGet(
          `SELECT id, name FROM academic_sessions WHERE id = $1 AND school_id = $2 LIMIT 1`,
          `SELECT id, name FROM academic_sessions WHERE id = ? AND school_id = ? LIMIT 1`,
          [String(target_academic_session_id).trim(), schoolId]
        );
        if (!targetSession) {
          return res.status(404).json({ error: 'SESSION_NOT_FOUND', message: 'Selected target academic session was not found.' });
        }
      }

      let targetTerm: any = null;
      if (hasTargetTerm) {
        targetTerm = await dbGet(
          `SELECT id, name, academic_session_id FROM terms WHERE id = $1 AND school_id = $2 LIMIT 1`,
          `SELECT id, name, academic_session_id FROM terms WHERE id = ? AND school_id = ? LIMIT 1`,
          [String(target_term_id).trim(), schoolId]
        );
        if (!targetTerm) {
          return res.status(404).json({ error: 'TERM_NOT_FOUND', message: 'Selected target term/semester was not found.' });
        }
        if (targetSession && targetTerm.academic_session_id && targetTerm.academic_session_id !== targetSession.id) {
          return res.status(400).json({
            error: 'TERM_SESSION_MISMATCH',
            message: 'The selected term/semester does not belong to the selected target academic session.',
          });
        }
        if (!targetSession && targetTerm.academic_session_id) {
          targetSession = await dbGet(
            `SELECT id, name FROM academic_sessions WHERE id = $1 AND school_id = $2 LIMIT 1`,
            `SELECT id, name FROM academic_sessions WHERE id = ? AND school_id = ? LIMIT 1`,
            [targetTerm.academic_session_id, schoolId]
          );
        }
      }

      const cleanDept = hasTargetDept ? String(target_department).trim().slice(0, 120) : null;
      const cleanTitle = hasNewTitle ? String(new_exam_title).trim().slice(0, 200) : null;
      const cleanReason = String(reason || 'Corrected mistakenly assigned class/level/session/term').trim().slice(0, 500);

      // Load all targeted examinations belonging to this tenant
      const examMap = new Map<string, any>();
      for (const exId of cleanExamIds) {
        const ex = await dbGet(
          `SELECT ex.*, c.name as old_class_name, ses.name as old_session_name, t.name as old_term_name
           FROM examinations ex
           LEFT JOIN classes c ON ex.class_id = c.id
           LEFT JOIN academic_sessions ses ON ex.academic_session_id = ses.id
           LEFT JOIN terms t ON ex.term_id = t.id
           WHERE ex.id = $1 AND ex.school_id = $2 AND (ex.is_deleted = 0 OR ex.is_deleted IS NULL) LIMIT 1`,
          `SELECT ex.*, c.name as old_class_name, ses.name as old_session_name, t.name as old_term_name
           FROM examinations ex
           LEFT JOIN classes c ON ex.class_id = c.id
           LEFT JOIN academic_sessions ses ON ex.academic_session_id = ses.id
           LEFT JOIN terms t ON ex.term_id = t.id
           WHERE ex.id = ? AND ex.school_id = ? AND (ex.is_deleted = 0 OR ex.is_deleted IS NULL) LIMIT 1`,
          [exId, schoolId]
        );
        if (ex) examMap.set(ex.id, ex);
      }

      // Collect all targeted student_scores (from examination_ids + explicit score_ids)
      const scoreById = new Map<string, any>();
      for (const exId of examMap.keys()) {
        const rows = await dbAll(
          `SELECT * FROM student_scores WHERE school_id = $1 AND examination_id = $2`,
          `SELECT * FROM student_scores WHERE school_id = ? AND examination_id = ?`,
          [schoolId, exId]
        );
        for (const r of rows) scoreById.set(r.id, r);
      }
      for (const scId of cleanScoreIds) {
        if (scoreById.has(scId)) continue;
        const sc = await dbGet(
          `SELECT ss.* FROM student_scores ss
           JOIN examinations ex ON ss.examination_id = ex.id
           WHERE ss.id = $1 AND ss.school_id = $2 AND (ex.is_deleted = 0 OR ex.is_deleted IS NULL) LIMIT 1`,
          `SELECT ss.* FROM student_scores ss
           JOIN examinations ex ON ss.examination_id = ex.id
           WHERE ss.id = ? AND ss.school_id = ? AND (ex.is_deleted = 0 OR ex.is_deleted IS NULL) LIMIT 1`,
          [scId, schoolId]
        );
        if (sc) scoreById.set(sc.id, sc);
      }

      const targetedScores = Array.from(scoreById.values());
      if (targetedScores.length === 0 && examMap.size === 0) {
        return res.status(404).json({
          error: 'NO_MATCHING_RECORDS',
          message: 'No matching examinations or score records were found for your school.',
        });
      }

      // Group targeted scores by examination_id
      const scoresByExam = new Map<string, any[]>();
      for (const sc of targetedScores) {
        if (!scoresByExam.has(sc.examination_id)) scoresByExam.set(sc.examination_id, []);
        scoresByExam.get(sc.examination_id)!.push(sc);
        if (!examMap.has(sc.examination_id)) {
          const ex = await dbGet(
            `SELECT ex.*, c.name as old_class_name, ses.name as old_session_name, t.name as old_term_name
             FROM examinations ex
             LEFT JOIN classes c ON ex.class_id = c.id
             LEFT JOIN academic_sessions ses ON ex.academic_session_id = ses.id
             LEFT JOIN terms t ON ex.term_id = t.id
             WHERE ex.id = $1 AND ex.school_id = $2 LIMIT 1`,
            `SELECT ex.*, c.name as old_class_name, ses.name as old_session_name, t.name as old_term_name
             FROM examinations ex
             LEFT JOIN classes c ON ex.class_id = c.id
             LEFT JOIN academic_sessions ses ON ex.academic_session_id = ses.id
             LEFT JOIN terms t ON ex.term_id = t.id
             WHERE ex.id = ? AND ex.school_id = ? LIMIT 1`,
            [sc.examination_id, schoolId]
          );
          if (ex) examMap.set(ex.id, ex);
        }
      }

      const touchedTerms = new Map<string, { sessionId: string; termId: string; studentIds: Set<string> }>();
      const touchedSessions = new Map<string, Set<string>>();
      const markTouched = (studentId: string, sesId: string | null, tId: string | null) => {
        if (sesId && tId) {
          const k = `${sesId}::${tId}`;
          if (!touchedTerms.has(k)) touchedTerms.set(k, { sessionId: sesId, termId: tId, studentIds: new Set() });
          touchedTerms.get(k)!.studentIds.add(studentId);
        }
        if (sesId) {
          if (!touchedSessions.has(sesId)) touchedSessions.set(sesId, new Set());
          touchedSessions.get(sesId)!.add(studentId);
        }
      };

      let examsUpdated = 0;
      let scoresMoved = 0;
      let registrationsUpdated = 0;
      let enrollmentHistoryUpdated = 0;

      for (const [examId, ex] of examMap) {
        const subsetScores = scoresByExam.get(examId) || [];
        const totalInExamRow = await dbGet(
          `SELECT COUNT(*) as cnt FROM student_scores WHERE school_id = $1 AND examination_id = $2`,
          `SELECT COUNT(*) as cnt FROM student_scores WHERE school_id = ? AND examination_id = ?`,
          [schoolId, examId]
        );
        const totalInExam = Number(totalInExamRow?.cnt || 0);
        const isWholeExam = cleanExamIds.includes(examId) || subsetScores.length >= totalInExam;

        const nextSessionId = targetSession?.id || ex.academic_session_id;
        // If session changed without explicit targetTerm, pick first matching term in new session (by canonical rank or first term)
        let nextTermId = targetTerm?.id || ex.term_id;
        let nextTermName = targetTerm?.name || ex.old_term_name || '';
        if (targetSession && !targetTerm && nextSessionId !== ex.academic_session_id) {
          const sesTerms = await dbAll(
            `SELECT id, name, academic_session_id FROM terms WHERE school_id = $1 AND academic_session_id = $2 ORDER BY name ASC`,
            `SELECT id, name, academic_session_id FROM terms WHERE school_id = ? AND academic_session_id = ? ORDER BY name ASC`,
            [schoolId, nextSessionId]
          );
          const matchedTerm = findMatchingTermInSession(sesTerms, nextSessionId, ex.old_term_name || '') || sesTerms[0] || null;
          if (matchedTerm) {
            nextTermId = matchedTerm.id;
            nextTermName = matchedTerm.name;
          }
        }
        const nextClassId = targetClass?.id || ex.class_id;
        const nextDept = cleanDept !== null ? cleanDept : ex.department || null;

        // Build clean updated title (swap old class/session/term labels automatically if present)
        let computedTitle = cleanTitle || ex.title || 'Examination';
        if (!cleanTitle) {
          if (targetClass && ex.old_class_name && ex.old_class_name !== targetClass.name) {
            computedTitle = computedTitle.split(ex.old_class_name).join(targetClass.name);
          }
          if (targetSession && ex.old_session_name && ex.old_session_name !== targetSession.name) {
            computedTitle = computedTitle.split(ex.old_session_name).join(targetSession.name);
          }
          if (nextTermName && ex.old_term_name && ex.old_term_name !== nextTermName) {
            computedTitle = computedTitle.split(ex.old_term_name).join(nextTermName);
          }
        }

        if (isWholeExam) {
          // Update the examination record directly
          await dualWrite(
            `UPDATE examinations
             SET class_id = $1, academic_session_id = $2, term_id = $3, department = $4, title = $5, updated_at = CURRENT_TIMESTAMP
             WHERE id = $6 AND school_id = $7`,
            `UPDATE examinations
             SET class_id = ?, academic_session_id = ?, term_id = ?, department = ?, title = ?, updated_at = CURRENT_TIMESTAMP
             WHERE id = ? AND school_id = ?`,
            [nextClassId || null, nextSessionId || null, nextTermId || null, nextDept, computedTitle, examId, schoolId]
          );
          examsUpdated += 1;

          for (const sc of subsetScores) {
            markTouched(sc.student_id, sc.academic_session_id, sc.term_id);
            markTouched(sc.student_id, nextSessionId, nextTermId);

            await dualWrite(
              `UPDATE student_scores
               SET class_id = $1, academic_session_id = $2, term_id = $3, updated_by = $4, updated_at = CURRENT_TIMESTAMP
               WHERE id = $5 AND school_id = $6`,
              `UPDATE student_scores
               SET class_id = ?, academic_session_id = ?, term_id = ?, updated_by = ?, updated_at = CURRENT_TIMESTAMP
               WHERE id = ? AND school_id = ?`,
              [nextClassId || null, nextSessionId || null, nextTermId || null, actorId, sc.id, schoolId]
            );
            scoresMoved += 1;
          }
        } else {
          // Partial subset of scores from this exam: move them into a matching destination examination
          const existingDestExam = await dbGet(
            `SELECT id FROM examinations
             WHERE school_id = $1 AND academic_session_id = $2 AND term_id = $3
               AND COALESCE(class_id, '') = COALESCE($4, '')
               AND LOWER(TRIM(COALESCE(department, ''))) = LOWER(TRIM(COALESCE($5, '')))
               AND (is_deleted = 0 OR is_deleted IS NULL) AND id != $6
             ORDER BY created_at DESC LIMIT 1`,
            `SELECT id FROM examinations
             WHERE school_id = ? AND academic_session_id = ? AND term_id = ?
               AND COALESCE(class_id, '') = COALESCE(?, '')
               AND LOWER(TRIM(COALESCE(department, ''))) = LOWER(TRIM(COALESCE(?, '')))
               AND (is_deleted = 0 OR is_deleted IS NULL) AND id != ?
             ORDER BY created_at DESC LIMIT 1`,
            [schoolId, nextSessionId || '', nextTermId || '', nextClassId || '', nextDept || '', examId]
          );

          let destExamId = existingDestExam?.id || null;
          if (!destExamId) {
            destExamId = newId('exm');
            const autoDestTitle =
              cleanTitle ||
              [targetSession?.name || ex.old_session_name, nextTermName, targetClass?.name || ex.old_class_name, nextDept ? `(${nextDept})` : null, 'Results']
                .filter(Boolean)
                .join(' ');
            await dualWrite(
              `INSERT INTO examinations (
                 id, school_id, academic_session_id, term_id, class_id, department, title, exam_type,
                 ca_max_score, exam_max_score, total_max_score, status, created_by, published_by, published_at,
                 is_deleted, created_at, updated_at
               ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,${ex.status === 'PUBLISHED' ? 'CURRENT_TIMESTAMP' : 'NULL'},0,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
              `INSERT INTO examinations (
                 id, school_id, academic_session_id, term_id, class_id, department, title, exam_type,
                 ca_max_score, exam_max_score, total_max_score, status, created_by, published_by, published_at,
                 is_deleted, created_at, updated_at
               ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,${ex.status === 'PUBLISHED' ? 'CURRENT_TIMESTAMP' : 'NULL'},0,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`,
              [
                destExamId,
                schoolId,
                nextSessionId || null,
                nextTermId || null,
                nextClassId || null,
                nextDept,
                autoDestTitle,
                ex.exam_type || 'END_OF_TERM',
                ex.ca_max_score ?? 40,
                ex.exam_max_score ?? 60,
                ex.total_max_score ?? 100,
                ex.status || 'DRAFT',
                actorId,
                ex.status === 'PUBLISHED' ? actorId : null,
              ]
            );
            examsUpdated += 1;
          }

          for (const sc of subsetScores) {
            markTouched(sc.student_id, sc.academic_session_id, sc.term_id);
            markTouched(sc.student_id, nextSessionId, nextTermId);

            // Prevent UNIQUE (examination_id, student_id, subject_id) conflict in destination exam
            await dualWrite(
              `DELETE FROM student_scores WHERE school_id = $1 AND examination_id = $2 AND student_id = $3 AND subject_id = $4 AND id != $5`,
              `DELETE FROM student_scores WHERE school_id = ? AND examination_id = ? AND student_id = ? AND subject_id = ? AND id != ?`,
              [schoolId, destExamId, sc.student_id, sc.subject_id, sc.id]
            );
            await dualWrite(
              `UPDATE student_scores
               SET examination_id = $1, class_id = $2, academic_session_id = $3, term_id = $4, updated_by = $5, updated_at = CURRENT_TIMESTAMP
               WHERE id = $6 AND school_id = $7`,
              `UPDATE student_scores
               SET examination_id = ?, class_id = ?, academic_session_id = ?, term_id = ?, updated_by = ?, updated_at = CURRENT_TIMESTAMP
               WHERE id = ? AND school_id = ?`,
              [destExamId, nextClassId || null, nextSessionId || null, nextTermId || null, actorId, sc.id, schoolId]
            );
            scoresMoved += 1;
          }

          // If source exam now has 0 scores left, soft-delete it
          const remSrc = await dbGet(
            `SELECT COUNT(*) as cnt FROM student_scores WHERE school_id = $1 AND examination_id = $2`,
            `SELECT COUNT(*) as cnt FROM student_scores WHERE school_id = ? AND examination_id = ?`,
            [schoolId, examId]
          );
          if (Number(remSrc?.cnt || 0) === 0) {
            await dualWrite(
              `UPDATE examinations SET is_deleted = 1, updated_at = CURRENT_TIMESTAMP WHERE id = $1 AND school_id = $2`,
              `UPDATE examinations SET is_deleted = 1, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND school_id = ?`,
              [examId, schoolId]
            );
          }
        }

        // Update matching student_course_registrations & student_enrollment_history for moved scores
        const seenEnrKeys = new Set<string>();
        for (const sc of subsetScores) {
          const oldSesId = sc.academic_session_id;
          const oldTermId = sc.term_id;
          const oldClassId = sc.class_id || ex.class_id;

          if (oldSesId && oldTermId && nextSessionId && nextTermId) {
            const oldReg = await dbGet(
              `SELECT id FROM student_course_registrations
               WHERE school_id = $1 AND student_id = $2 AND academic_session_id = $3 AND term_id = $4 AND subject_id = $5 LIMIT 1`,
              `SELECT id FROM student_course_registrations
               WHERE school_id = ? AND student_id = ? AND academic_session_id = ? AND term_id = ? AND subject_id = ? LIMIT 1`,
              [schoolId, sc.student_id, oldSesId, oldTermId, sc.subject_id]
            );
            if (oldReg) {
              if (oldSesId === nextSessionId && oldTermId === nextTermId) {
                await dualWrite(
                  `UPDATE student_course_registrations SET class_id = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 AND school_id = $3`,
                  `UPDATE student_course_registrations SET class_id = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND school_id = ?`,
                  [nextClassId || null, oldReg.id, schoolId]
                );
              } else {
                const dupDestReg = await dbGet(
                  `SELECT id FROM student_course_registrations
                   WHERE school_id = $1 AND student_id = $2 AND academic_session_id = $3 AND term_id = $4 AND subject_id = $5 AND id != $6 LIMIT 1`,
                  `SELECT id FROM student_course_registrations
                   WHERE school_id = ? AND student_id = ? AND academic_session_id = ? AND term_id = ? AND subject_id = ? AND id != ? LIMIT 1`,
                  [schoolId, sc.student_id, nextSessionId, nextTermId, sc.subject_id, oldReg.id]
                );
                if (dupDestReg) {
                  await dualWrite(
                    `UPDATE student_course_registrations SET class_id = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2 AND school_id = $3`,
                    `UPDATE student_course_registrations SET class_id = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND school_id = ?`,
                    [nextClassId || null, dupDestReg.id, schoolId]
                  );
                  await dualWrite(
                    `DELETE FROM student_course_registrations WHERE id = $1 AND school_id = $2`,
                    `DELETE FROM student_course_registrations WHERE id = ? AND school_id = ?`,
                    [oldReg.id, schoolId]
                  );
                } else {
                  await dualWrite(
                    `UPDATE student_course_registrations
                     SET academic_session_id = $1, term_id = $2, class_id = $3, updated_at = CURRENT_TIMESTAMP
                     WHERE id = $4 AND school_id = $5`,
                    `UPDATE student_course_registrations
                     SET academic_session_id = ?, term_id = ?, class_id = ?, updated_at = CURRENT_TIMESTAMP
                     WHERE id = ? AND school_id = ?`,
                    [nextSessionId, nextTermId, nextClassId || null, oldReg.id, schoolId]
                  );
                }
              }
              registrationsUpdated += 1;
            }
          }

          const enrKey = `${sc.student_id}::${oldSesId || ''}::${oldClassId || ''}`;
          if (!seenEnrKeys.has(enrKey) && oldSesId && oldClassId) {
            seenEnrKeys.add(enrKey);
            const enrRow = await dbGet(
              `SELECT id, session_name, class_name FROM student_enrollment_history
               WHERE school_id = $1 AND student_id = $2 AND academic_session_id = $3 AND class_id = $4 LIMIT 1`,
              `SELECT id, session_name, class_name FROM student_enrollment_history
               WHERE school_id = ? AND student_id = ? AND academic_session_id = ? AND class_id = ? LIMIT 1`,
              [schoolId, sc.student_id, oldSesId, oldClassId]
            );
            if (enrRow) {
              const newSesName = targetSession?.name || enrRow.session_name;
              const newClsName = targetClass?.name || enrRow.class_name;
              await dualWrite(
                `UPDATE student_enrollment_history
                 SET academic_session_id = $1, session_name = $2, class_id = $3, class_name = $4,
                     class_arm_name = COALESCE($5, class_arm_name)
                 WHERE id = $6 AND school_id = $7`,
                `UPDATE student_enrollment_history
                 SET academic_session_id = ?, session_name = ?, class_id = ?, class_name = ?,
                     class_arm_name = COALESCE(?, class_arm_name)
                 WHERE id = ? AND school_id = ?`,
                [nextSessionId || oldSesId, newSesName, nextClassId || oldClassId, newClsName, cleanDept, enrRow.id, schoolId]
              );
              enrollmentHistoryUpdated += 1;
            }
          }
        }
      }

      const reportSync = await syncAffectedReportCards(schoolId, actorId, touchedTerms, touchedSessions);

      logAudit({
        actorId,
        actorEmail: req.user?.email,
        schoolId,
        action: 'BULK_REASSIGN_RESULTS',
        entity: 'STUDENT_SCORES',
        metadata: {
          examsUpdated,
          scoresMoved,
          registrationsUpdated,
          enrollmentHistoryUpdated,
          targetClass: targetClass?.name || null,
          targetSession: targetSession?.name || null,
          targetTerm: targetTerm?.name || null,
          targetDepartment: cleanDept,
          reason: cleanReason,
          ...reportSync,
        },
      });

      const destSummary = [targetClass?.name, targetSession?.name, targetTerm?.name, cleanDept].filter(Boolean).join(' · ');
      return res.json({
        success: true,
        message: `Reassigned ${scoresMoved} score(s) across ${examsUpdated} examination batch(es)${destSummary ? ` to ${destSummary}` : ''}. Report cards and records have been synchronized.`,
        summary: {
          examsUpdated,
          scoresMoved,
          registrationsUpdated,
          enrollmentHistoryUpdated,
          ...reportSync,
        },
      });
    } catch (err: any) {
      console.error('[Bulk Reassign Results Error]', err);
      return res.status(500).json({
        error: 'BULK_REASSIGN_FAILED',
        message: safeClientError(err, 'Failed to reassign results.'),
      });
    }
  }
);

// 6c. POST /api/v1/school/results/bulk-edit
// Bulk inline edit of CA/Exam/Total scores & remarks (supports both Draft and Published with audit logs + report card refresh).
courseAndBacklogRouter.post(
  '/results/bulk-edit',
  requireAuth,
  requireTenant,
  requireRole(ADMIN_ONLY_ROLES),
  async (req: AuthenticatedRequest, res) => {
    try {
      const schoolId = req.targetSchoolId!;
      const actorId = req.user?.id || null;
      const actorEmail = req.user?.email || null;
      const { edits, reason } = req.body || {};

      if (!Array.isArray(edits) || edits.length === 0) {
        return res.status(400).json({ error: 'EMPTY_EDITS', message: 'Provide at least one score edit to save.' });
      }
      if (edits.length > 500) {
        return res.status(400).json({ error: 'TOO_MANY_EDITS', message: 'Maximum 500 score edits per batch.' });
      }

      const cleanReason = String(reason || 'Admin score correction').trim().slice(0, 500) || 'Admin score correction';
      const settings: any = await getSchoolAcademicSettings(schoolId);
      let gradingScale: any[] = [];
      try {
        gradingScale = Array.isArray(settings.grading_scale)
          ? settings.grading_scale
          : JSON.parse(settings.grading_scale_json || '[]');
      } catch {
        gradingScale = [];
      }

      const touchedTerms = new Map<string, { sessionId: string; termId: string; studentIds: Set<string> }>();
      const touchedSessions = new Map<string, Set<string>>();

      let updatedCount = 0;
      let correctionLogsCreated = 0;

      for (const item of edits) {
        const scoreId = String(item?.score_id || item?.id || '').trim();
        if (!scoreId) continue;

        const existing = await dbGet(
          `SELECT ss.*, ex.status as exam_status, ex.total_max_score, ex.ca_max_score, ex.exam_max_score
           FROM student_scores ss
           JOIN examinations ex ON ss.examination_id = ex.id
           WHERE ss.id = $1 AND ss.school_id = $2 AND (ex.is_deleted = 0 OR ex.is_deleted IS NULL) LIMIT 1`,
          `SELECT ss.*, ex.status as exam_status, ex.total_max_score, ex.ca_max_score, ex.exam_max_score
           FROM student_scores ss
           JOIN examinations ex ON ss.examination_id = ex.id
           WHERE ss.id = ? AND ss.school_id = ? AND (ex.is_deleted = 0 OR ex.is_deleted IS NULL) LIMIT 1`,
          [scoreId, schoolId]
        );
        if (!existing) continue;

        const parseOpt = (v: any, fallback: number | null) => {
          if (v === undefined) return fallback;
          if (v === null || String(v).trim() === '') return null;
          const n = Number(v);
          return Number.isFinite(n) ? n : NaN;
        };

        const newCa = parseOpt(item.ca_score, existing.ca_score !== null && existing.ca_score !== undefined ? Number(existing.ca_score) : null);
        const newExam = parseOpt(item.exam_score, existing.exam_score !== null && existing.exam_score !== undefined ? Number(existing.exam_score) : null);
        const explicitTotal = item.total_score !== undefined ? parseOpt(item.total_score, null) : undefined;

        if (Number.isNaN(newCa) || Number.isNaN(newExam) || Number.isNaN(explicitTotal)) {
          return res.status(400).json({ error: 'INVALID_SCORE', message: 'All edited scores must be valid numbers.' });
        }

        const maxTotal = Number(existing.total_max_score) > 0 ? Number(existing.total_max_score) : 100;
        if ((newCa !== null && (newCa < 0 || newCa > maxTotal)) || (newExam !== null && (newExam < 0 || newExam > maxTotal))) {
          return res.status(400).json({ error: 'SCORE_OUT_OF_RANGE', message: `Scores must be between 0 and ${maxTotal}.` });
        }

        const newTotal =
          explicitTotal !== undefined && explicitTotal !== null
            ? Math.round(explicitTotal * 100) / 100
            : Math.round((Number(newCa || 0) + Number(newExam || 0)) * 100) / 100;

        if (newTotal < 0 || newTotal > maxTotal) {
          return res.status(400).json({
            error: 'TOTAL_OUT_OF_RANGE',
            message: `Total score (${newTotal}) must be between 0 and ${maxTotal}.`,
          });
        }

        const { grade: newGrade, remark: newGradeRemark } = computeGrade(newTotal, maxTotal, gradingScale);
        const newSubjectRemark =
          item.subject_remark !== undefined
            ? String(item.subject_remark || '').trim().slice(0, 300) || null
            : existing.subject_remark;

        // If published, write immutable score_correction_logs entry
        if ((existing.status === 'PUBLISHED' || existing.exam_status === 'PUBLISHED') && actorId) {
          await dualWrite(
            `INSERT INTO score_correction_logs (
               id, school_id, score_id, examination_id, student_id, subject_id,
               previous_ca_score, new_ca_score, previous_exam_score, new_exam_score,
               previous_total, new_total, previous_grade, new_grade,
               reason, corrected_by, corrected_by_email, created_at
             ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,CURRENT_TIMESTAMP)`,
            `INSERT INTO score_correction_logs (
               id, school_id, score_id, examination_id, student_id, subject_id,
               previous_ca_score, new_ca_score, previous_exam_score, new_exam_score,
               previous_total, new_total, previous_grade, new_grade,
               reason, corrected_by, corrected_by_email, created_at
             ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,CURRENT_TIMESTAMP)`,
            [
              newId('scl'),
              schoolId,
              existing.id,
              existing.examination_id,
              existing.student_id,
              existing.subject_id,
              existing.ca_score ?? null,
              newCa,
              existing.exam_score ?? null,
              newExam,
              existing.total_score ?? null,
              newTotal,
              existing.grade ?? null,
              newGrade,
              cleanReason,
              actorId,
              actorEmail,
            ]
          );
          correctionLogsCreated += 1;
        }

        await dualWrite(
          `UPDATE student_scores
           SET ca_score = $1, exam_score = $2, total_score = $3, grade = $4, grade_remark = $5,
               subject_remark = $6, updated_by = $7, updated_at = CURRENT_TIMESTAMP
           WHERE id = $8 AND school_id = $9`,
          `UPDATE student_scores
           SET ca_score = ?, exam_score = ?, total_score = ?, grade = ?, grade_remark = ?,
               subject_remark = ?, updated_by = ?, updated_at = CURRENT_TIMESTAMP
           WHERE id = ? AND school_id = ?`,
          [newCa, newExam, newTotal, newGrade, newGradeRemark, newSubjectRemark, actorId, existing.id, schoolId]
        );
        updatedCount += 1;

        if (existing.academic_session_id && existing.term_id) {
          const k = `${existing.academic_session_id}::${existing.term_id}`;
          if (!touchedTerms.has(k)) {
            touchedTerms.set(k, { sessionId: existing.academic_session_id, termId: existing.term_id, studentIds: new Set() });
          }
          touchedTerms.get(k)!.studentIds.add(existing.student_id);
        }
        if (existing.academic_session_id) {
          if (!touchedSessions.has(existing.academic_session_id)) {
            touchedSessions.set(existing.academic_session_id, new Set());
          }
          touchedSessions.get(existing.academic_session_id)!.add(existing.student_id);
        }
      }

      const reportSync = await syncAffectedReportCards(schoolId, actorId, touchedTerms, touchedSessions);

      logAudit({
        actorId,
        actorEmail,
        schoolId,
        action: 'BULK_EDIT_RESULTS',
        entity: 'STUDENT_SCORES',
        metadata: { updatedCount, correctionLogsCreated, reason: cleanReason, ...reportSync },
      });

      return res.json({
        success: true,
        message: `Updated ${updatedCount} result score(s) and refreshed affected report cards.`,
        summary: { updatedCount, correctionLogsCreated, ...reportSync },
      });
    } catch (err: any) {
      console.error('[Bulk Edit Results Error]', err);
      return res.status(500).json({
        error: 'BULK_EDIT_FAILED',
        message: safeClientError(err, 'Failed to save edited scores.'),
      });
    }
  }
);

// 6d. POST /api/v1/school/results/bulk-delete
// Audited bulk deletion of mistakenly uploaded scores and/or whole examination batches (Draft OR Published)
// with optional cleanup of linked registrations & automatic deletion/recompilation of affected report cards.
courseAndBacklogRouter.post(
  '/results/bulk-delete',
  requireAuth,
  requireTenant,
  requireRole(ADMIN_ONLY_ROLES),
  async (req: AuthenticatedRequest, res) => {
    try {
      const schoolId = req.targetSchoolId!;
      const actorId = req.user?.id || null;
      const actorEmail = req.user?.email || null;
      const {
        score_ids,
        examination_ids,
        also_delete_registrations = true,
        reason,
      } = req.body || {};

      const cleanScoreIds: string[] = Array.isArray(score_ids)
        ? Array.from(new Set(score_ids.map((id: any) => String(id || '').trim()).filter(Boolean)))
        : [];
      const cleanExamIds: string[] = Array.isArray(examination_ids)
        ? Array.from(new Set(examination_ids.map((id: any) => String(id || '').trim()).filter(Boolean)))
        : [];

      if (cleanScoreIds.length === 0 && cleanExamIds.length === 0) {
        return res.status(400).json({
          error: 'NOTHING_SELECTED',
          message: 'Select at least one examination batch or score row to delete.',
        });
      }

      const cleanReason = String(reason || '').trim().slice(0, 500);

      // Verify all targeted exams belong to this school
      const validExamIds: string[] = [];
      let includesPublished = false;
      for (const exId of cleanExamIds) {
        const ex = await dbGet(
          `SELECT id, status FROM examinations WHERE id = $1 AND school_id = $2 AND (is_deleted = 0 OR is_deleted IS NULL) LIMIT 1`,
          `SELECT id, status FROM examinations WHERE id = ? AND school_id = ? AND (is_deleted = 0 OR is_deleted IS NULL) LIMIT 1`,
          [exId, schoolId]
        );
        if (ex) {
          validExamIds.push(ex.id);
          if (ex.status === 'PUBLISHED') includesPublished = true;
        }
      }

      // Collect all targeted student_scores
      const scoreMap = new Map<string, any>();
      for (const exId of validExamIds) {
        const rows = await dbAll(
          `SELECT * FROM student_scores WHERE school_id = $1 AND examination_id = $2`,
          `SELECT * FROM student_scores WHERE school_id = ? AND examination_id = ?`,
          [schoolId, exId]
        );
        for (const r of rows) {
          scoreMap.set(r.id, r);
          if (r.status === 'PUBLISHED') includesPublished = true;
        }
      }
      for (const scId of cleanScoreIds) {
        if (scoreMap.has(scId)) continue;
        const sc = await dbGet(
          `SELECT * FROM student_scores WHERE id = $1 AND school_id = $2 LIMIT 1`,
          `SELECT * FROM student_scores WHERE id = ? AND school_id = ? LIMIT 1`,
          [scId, schoolId]
        );
        if (sc) {
          scoreMap.set(sc.id, sc);
          if (sc.status === 'PUBLISHED') includesPublished = true;
        }
      }

      if (scoreMap.size === 0 && validExamIds.length === 0) {
        return res.status(404).json({
          error: 'NO_MATCHING_RECORDS',
          message: 'No matching examinations or score rows were found to delete.',
        });
      }

      if (includesPublished && cleanReason.length < 3) {
        return res.status(400).json({
          error: 'REASON_REQUIRED',
          message: 'Provide a short audit reason (at least 3 characters) when deleting published results.',
        });
      }

      const touchedTerms = new Map<string, { sessionId: string; termId: string; studentIds: Set<string> }>();
      const touchedSessions = new Map<string, Set<string>>();
      const touchedExamIds = new Set<string>(validExamIds);
      const enrollmentCleanupCandidates = new Map<string, { studentId: string; sessionId: string; classId: string }>();

      let scoresDeleted = 0;
      let registrationsDeleted = 0;
      let examsDeleted = 0;

      for (const sc of scoreMap.values()) {
        touchedExamIds.add(sc.examination_id);
        if (sc.academic_session_id && sc.term_id) {
          const k = `${sc.academic_session_id}::${sc.term_id}`;
          if (!touchedTerms.has(k)) {
            touchedTerms.set(k, { sessionId: sc.academic_session_id, termId: sc.term_id, studentIds: new Set() });
          }
          touchedTerms.get(k)!.studentIds.add(sc.student_id);
        }
        if (sc.academic_session_id) {
          if (!touchedSessions.has(sc.academic_session_id)) {
            touchedSessions.set(sc.academic_session_id, new Set());
          }
          touchedSessions.get(sc.academic_session_id)!.add(sc.student_id);
          if (sc.class_id) {
            enrollmentCleanupCandidates.set(`${sc.student_id}::${sc.academic_session_id}::${sc.class_id}`, {
              studentId: sc.student_id,
              sessionId: sc.academic_session_id,
              classId: sc.class_id,
            });
          }
        }

        await dualWrite(
          `DELETE FROM student_scores WHERE id = $1 AND school_id = $2`,
          `DELETE FROM student_scores WHERE id = ? AND school_id = ?`,
          [sc.id, schoolId]
        );
        scoresDeleted += 1;

        if (also_delete_registrations && sc.academic_session_id && sc.term_id) {
          // Only delete registration if no other remaining score uses this (student, session, term, subject)
          const otherSc = await dbGet(
            `SELECT id FROM student_scores
             WHERE school_id = $1 AND student_id = $2 AND academic_session_id = $3 AND term_id = $4 AND subject_id = $5 LIMIT 1`,
            `SELECT id FROM student_scores
             WHERE school_id = ? AND student_id = ? AND academic_session_id = ? AND term_id = ? AND subject_id = ? LIMIT 1`,
            [schoolId, sc.student_id, sc.academic_session_id, sc.term_id, sc.subject_id]
          );
          if (!otherSc) {
            const existingReg = await dbGet(
              `SELECT id FROM student_course_registrations
               WHERE school_id = $1 AND student_id = $2 AND academic_session_id = $3 AND term_id = $4 AND subject_id = $5 LIMIT 1`,
              `SELECT id FROM student_course_registrations
               WHERE school_id = ? AND student_id = ? AND academic_session_id = ? AND term_id = ? AND subject_id = ? LIMIT 1`,
              [schoolId, sc.student_id, sc.academic_session_id, sc.term_id, sc.subject_id]
            );
            if (existingReg) {
              await dualWrite(
                `DELETE FROM student_course_registrations WHERE id = $1 AND school_id = $2`,
                `DELETE FROM student_course_registrations WHERE id = ? AND school_id = ?`,
                [existingReg.id, schoolId]
              );
              registrationsDeleted += 1;
            }
          }
        }
      }

      // Clean up orphaned HISTORICAL_BACKLOG enrollment history markers where student now has 0 scores & 0 registrations for that (session, class)
      for (const cand of enrollmentCleanupCandidates.values()) {
        const remSc = await dbGet(
          `SELECT COUNT(*) as cnt FROM student_scores WHERE school_id = $1 AND student_id = $2 AND academic_session_id = $3 AND class_id = $4`,
          `SELECT COUNT(*) as cnt FROM student_scores WHERE school_id = ? AND student_id = ? AND academic_session_id = ? AND class_id = ?`,
          [schoolId, cand.studentId, cand.sessionId, cand.classId]
        );
        const remReg = await dbGet(
          `SELECT COUNT(*) as cnt FROM student_course_registrations WHERE school_id = $1 AND student_id = $2 AND academic_session_id = $3 AND class_id = $4 AND status != 'DROPPED'`,
          `SELECT COUNT(*) as cnt FROM student_course_registrations WHERE school_id = ? AND student_id = ? AND academic_session_id = ? AND class_id = ? AND status != 'DROPPED'`,
          [schoolId, cand.studentId, cand.sessionId, cand.classId]
        );
        if (Number(remSc?.cnt || 0) === 0 && Number(remReg?.cnt || 0) === 0) {
          await dualWrite(
            `DELETE FROM student_enrollment_history
             WHERE school_id = $1 AND student_id = $2 AND academic_session_id = $3 AND class_id = $4 AND outcome = 'HISTORICAL_BACKLOG'`,
            `DELETE FROM student_enrollment_history
             WHERE school_id = ? AND student_id = ? AND academic_session_id = ? AND class_id = ? AND outcome = 'HISTORICAL_BACKLOG'`,
            [schoolId, cand.studentId, cand.sessionId, cand.classId]
          );
        }
      }

      // Soft-delete explicitly selected examinations AND any touched exam that now has 0 remaining scores
      for (const exId of touchedExamIds) {
        const explicitlySelected = validExamIds.includes(exId);
        let shouldDeleteExam = explicitlySelected;
        if (!shouldDeleteExam) {
          const rem = await dbGet(
            `SELECT COUNT(*) as cnt FROM student_scores WHERE school_id = $1 AND examination_id = $2`,
            `SELECT COUNT(*) as cnt FROM student_scores WHERE school_id = ? AND examination_id = ?`,
            [schoolId, exId]
          );
          shouldDeleteExam = Number(rem?.cnt || 0) === 0;
        }
        if (shouldDeleteExam) {
          await dualWrite(
            `UPDATE examinations SET is_deleted = 1, updated_at = CURRENT_TIMESTAMP WHERE id = $1 AND school_id = $2`,
            `UPDATE examinations SET is_deleted = 1, updated_at = CURRENT_TIMESTAMP WHERE id = ? AND school_id = ?`,
            [exId, schoolId]
          );
          examsDeleted += 1;
        }
      }

      const reportSync = await syncAffectedReportCards(schoolId, actorId, touchedTerms, touchedSessions);

      logAudit({
        actorId,
        actorEmail,
        schoolId,
        action: 'BULK_DELETE_RESULTS',
        entity: 'STUDENT_SCORES',
        metadata: {
          scoresDeleted,
          examsDeleted,
          registrationsDeleted,
          includesPublished,
          reason: cleanReason || 'Removed wrongly uploaded results',
          ...reportSync,
        },
      });

      return res.json({
        success: true,
        message: `Deleted ${scoresDeleted} score(s) and ${examsDeleted} examination batch(es). Affected report cards have been cleaned up and recalculated.`,
        summary: {
          scoresDeleted,
          examsDeleted,
          registrationsDeleted,
          ...reportSync,
        },
      });
    } catch (err: any) {
      console.error('[Bulk Delete Results Error]', err);
      return res.status(500).json({
        error: 'BULK_DELETE_FAILED',
        message: safeClientError(err, 'Failed to bulk delete results.'),
      });
    }
  }
);

