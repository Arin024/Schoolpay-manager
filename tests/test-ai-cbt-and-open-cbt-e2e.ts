import assert from 'node:assert';
import { spawn, ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

const TEST_PORT = 3224;
const BASE_URL = `http://127.0.0.1:${TEST_PORT}`;

async function waitForHealth(timeoutMs = 25000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`${BASE_URL}/api/health`);
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 350));
  }
  throw new Error('Timed out waiting for test server /api/health');
}

async function apiJson(
  urlPath: string,
  options: { method?: string; token?: string; schoolId?: string; headers?: Record<string, string>; body?: any } = {}
): Promise<{ status: number; data: any }> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(options.headers || {}),
  };
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  if (options.schoolId) headers['X-School-Id'] = options.schoolId;

  const res = await fetch(`${BASE_URL}${urlPath}`, {
    method: options.method || 'GET',
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
  let data: any = null;
  try {
    data = await res.json();
  } catch {
    data = await res.text().catch(() => null);
  }
  return { status: res.status, data };
}

function createSandboxDir(): string {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bursariq-cbt-e2e-'));
  const appRoot = process.cwd();
  for (const item of [
    'server.ts',
    'server',
    'schema.sql',
    'migrations',
    'src',
    'public',
    'dist',
    'index.html',
    'vite.config.ts',
    'node_modules',
    'package.json',
    'tsconfig.json',
  ]) {
    const src = path.join(appRoot, item);
    if (fs.existsSync(src)) {
      fs.symlinkSync(src, path.join(tmpDir, item));
    }
  }
  return tmpDir;
}

async function main() {
  const tmpDir = createSandboxDir();
  const dbPath = path.join(tmpDir, 'data', 'schoolpay.db');
  let serverProc: ChildProcess | null = null;

  try {
    console.log('1. Booting isolated test server on port', TEST_PORT, 'in sandbox', tmpDir);
    const tsxBin = path.join(tmpDir, 'node_modules', '.bin', 'tsx');
    serverProc = spawn(tsxBin, ['server.ts'], {
      cwd: tmpDir,
      env: {
        PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
        HOME: process.env.HOME || '/root',
        NODE_ENV: 'development',
        RENDER: '1',
        PORT: String(TEST_PORT),
        JWT_SECRET: 'test-ai-cbt-secret-key-2026-isolated-sandbox-64-chars-long',
        ALLOW_SANDBOX_PAYMENTS: 'true',
        DISABLE_HMR: 'true',
        BACHS_WEBHOOK_SECRET: 'test_bachs_webhook_secret_123',
        ...(process.env.GEMINI_API_KEY ? { GEMINI_API_KEY: process.env.GEMINI_API_KEY } : {}),
      },
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    serverProc.stderr?.on('data', (chunk) => {
      const txt = chunk.toString();
      if (!txt.includes('DeprecationWarning') && !txt.includes('ExperimentalWarning')) {
        console.error('[server stderr]', txt.trim());
      }
    });

    await waitForHealth();
    console.log('   Server healthy.');

    // =========================================================================
    // PART A: STRICT SEPARATION CHECK
    // =========================================================================
    console.log('2. Verifying strict separation between School Portal CBT and Open Public CBT...');
    const unauthSchoolCbt = await apiJson('/api/v1/cbt/exams');
    assert.strictEqual(unauthSchoolCbt.status, 401, 'School CBT must reject unauthenticated callers');

    const publicCatalog = await apiJson('/api/v1/open-cbt/catalog');
    assert.strictEqual(publicCatalog.status, 200, 'Open Public CBT catalog must be accessible without login');
    assert.strictEqual(publicCatalog.data.stages.length, 4, 'Expected 4 education stages (Lower Primary to Senior Secondary)');
    assert.strictEqual(publicCatalog.data.standards.length, 4, 'Expected 4 national & international curriculum standards');
    assert.strictEqual(publicCatalog.data.packages.length, 3, 'Expected 3 Bachs.io monetized packages');
    console.log('   Strict separation & public catalog verified.');

    // =========================================================================
    // PART B: INSIDE SCHOOL PORTAL — STANDARD CBT, REWARDS & AUTO-SYNC RESULTS
    // =========================================================================
    console.log('3. Registering test school & setting up class, subject, session, exam, and student...');
    const regRes = await apiJson('/api/v1/auth/register-school', {
      method: 'POST',
      body: {
        schoolName: 'Horizon Global Scholars Academy',
        schoolType: 'COMBINED',
        state: 'Lagos',
        lga: 'Ikeja',
        address: '12 Excellence Way, Ikeja',
        phone: '08030001122',
        email: 'admin@horizonglobal.edu.ng',
        ownerName: 'Dr. Folake Adeyemi',
        ownerEmail: 'owner@horizonglobal.edu.ng',
        password: 'StrongPassword123!',
        question1: 'What city were you born in?',
        answer1: 'Lagos',
        question2: 'What is your favorite subject?',
        answer2: 'Mathematics',
      },
    });
    assert.strictEqual(regRes.status, 201, `School registration failed: ${JSON.stringify(regRes.data)}`);
    const adminToken = regRes.data.token;
    const schoolId = regRes.data.school.id;

    // Create class JSS 2
    const clsRes = await apiJson('/api/v1/school/classes', {
      method: 'POST',
      token: adminToken,
      schoolId,
      body: { name: 'JSS 2', level: 'JUNIOR_SECONDARY', arms: ['A'] },
    });
    assert.strictEqual(clsRes.status, 201);
    const classId = clsRes.data.class.id;

    // Create subject Mathematics
    const subjRes = await apiJson('/api/v1/school/subjects', {
      method: 'POST',
      token: adminToken,
      schoolId,
      body: { name: 'Mathematics', code: 'MTH201' },
    });
    assert.strictEqual(subjRes.status, 201);
    const subjectId = subjRes.data.subject.id;

    // Get or create default academic session & term
    let sessRes = await apiJson('/api/v1/school/academic-sessions', { token: adminToken, schoolId });
    assert.strictEqual(sessRes.status, 200);
    if (!sessRes.data.sessions?.length) {
      const createSess = await apiJson('/api/v1/school/academic-sessions', {
        method: 'POST',
        token: adminToken,
        schoolId,
        body: { name: '2025/2026', status: 'ACTIVE', auto_create_terms: true },
      });
      assert.strictEqual(createSess.status, 201, `Create session failed: ${JSON.stringify(createSess.data)}`);
      sessRes = await apiJson('/api/v1/school/academic-sessions', { token: adminToken, schoolId });
    }
    const session = sessRes.data.sessions[0];
    const term = session?.terms?.[0];
    assert.ok(session && term, 'Expected default session and term');

    // Create official Report Card Examination to verify automatic CBT score reflection
    const perfExamRes = await apiJson('/api/v1/school/examinations', {
      method: 'POST',
      token: adminToken,
      schoolId,
      body: {
        title: 'First Term 2025/2026 Assessment',
        exam_type: 'TERM_EXAM',
        academic_session_id: session.id,
        term_id: term.id,
        class_id: classId,
        ca_max_score: 40,
        exam_max_score: 60,
      },
    });
    assert.strictEqual(perfExamRes.status, 201);
    const linkedExamId = perfExamRes.data.examination.id;

    // Enroll student with portal login
    const studRes = await apiJson('/api/v1/school/students', {
      method: 'POST',
      token: adminToken,
      schoolId,
      body: {
        first_name: 'Tunde',
        last_name: 'Adebayo',
        gender: 'MALE',
        class_id: classId,
        admission_number: 'HGS/2025/001',
        create_portal_account: true,
        portal_password: 'StudentPass123!',
      },
    });
    assert.strictEqual(studRes.status, 201, `Student creation failed: ${JSON.stringify(studRes.data)}`);
    const studentId = studRes.data.student.id;

    // Check School CBT Curriculum Catalog & auto-inferred class stage hints
    console.log('4. Verifying School CBT curriculum catalog & class-to-stage auto-detection...');
    const cbtCatalog = await apiJson('/api/v1/cbt/curriculum-catalog', { token: adminToken, schoolId });
    assert.strictEqual(cbtCatalog.status, 200);
    assert.strictEqual(cbtCatalog.data.standards.length, 4);
    assert.strictEqual(cbtCatalog.data.stages.length, 4);
    const jss2Hint = cbtCatalog.data.classStageHints.find((h: any) => h.class_id === classId);
    assert.ok(jss2Hint, 'Expected stage hint for JSS 2');
    assert.strictEqual(jss2Hint.stage, 'JUNIOR_SECONDARY', 'JSS 2 must infer JUNIOR_SECONDARY');

    // Create School CBT Exam with Auto-Sync to Report Cards & Student Rewards enabled
    console.log('5. Creating School CBT exam with auto-sync to Report Cards & rewards enabled...');
    const createCbtRes = await apiJson('/api/v1/cbt/exams', {
      method: 'POST',
      token: adminToken,
      schoolId,
      body: {
        title: 'JSS 2 Blended Global Mathematics CBT',
        class_id: classId,
        subject_id: subjectId,
        subject_name: 'Mathematics',
        academic_session_id: session.id,
        term_id: term.id,
        linked_examination_id: linkedExamId,
        sync_score_target: 'CA',
        auto_sync_to_results: true,
        rewards_enabled: true,
        curriculum_standard: 'BLENDED_GLOBAL',
        education_stage: 'JUNIOR_SECONDARY',
        target_age_range: '11-14 years',
        difficulty_level: 'STANDARD',
        duration_minutes: 20,
        pass_mark_percent: 50,
        show_result_immediately: true,
        show_correct_answers: true,
      },
    });
    assert.strictEqual(createCbtRes.status, 201, `Create CBT failed: ${JSON.stringify(createCbtRes.data)}`);
    const cbtExamId = createCbtRes.data.exam.id;

    // Add 4 tagged curriculum questions
    const sampleQuestions = [
      {
        question_type: 'MCQ',
        question_text: 'Solve for x: 3x + 7 = 22',
        option_a: '3',
        option_b: '5',
        option_c: '7',
        option_d: '15',
        correct_answer: 'B',
        explanation: '3x = 22 - 7 = 15, so x = 5.',
        topic_tag: 'Linear Equations',
        cognitive_level: 'APPLY',
        marks: 2,
      },
      {
        question_type: 'MCQ',
        question_text: 'What is the area of a triangle with base 10 cm and height 6 cm?',
        option_a: '16 cm²',
        option_b: '30 cm²',
        option_c: '60 cm²',
        option_d: '20 cm²',
        correct_answer: 'B',
        explanation: 'Area = 1/2 × base × height = 1/2 × 10 × 6 = 30 cm².',
        topic_tag: 'Geometry & Mensuration',
        cognitive_level: 'APPLY',
        marks: 2,
      },
      {
        question_type: 'MCQ',
        question_text: 'Express 3/4 as a percentage.',
        option_a: '25%',
        option_b: '50%',
        option_c: '75%',
        option_d: '80%',
        correct_answer: 'C',
        explanation: '(3 ÷ 4) × 100 = 75%.',
        topic_tag: 'Fractions & Percentages',
        cognitive_level: 'RECALL',
        marks: 2,
      },
      {
        question_type: 'MCQ',
        question_text: 'What is the mean of 4, 8, 10, and 14?',
        option_a: '8',
        option_b: '9',
        option_c: '10',
        option_d: '12',
        correct_answer: 'B',
        explanation: '(4 + 8 + 10 + 14) / 4 = 36 / 4 = 9.',
        topic_tag: 'Statistics',
        cognitive_level: 'ANALYZE',
        marks: 2,
      },
    ];

    for (const q of sampleQuestions) {
      const qRes = await apiJson(`/api/v1/cbt/exams/${cbtExamId}/questions`, {
        method: 'POST',
        token: adminToken,
        schoolId,
        body: q,
      });
      assert.strictEqual(qRes.status, 201, `Add question failed: ${JSON.stringify(qRes.data)}`);
    }

    // Publish CBT exam
    const pubRes = await apiJson(`/api/v1/cbt/exams/${cbtExamId}`, {
      method: 'PUT',
      token: adminToken,
      schoolId,
      body: { status: 'PUBLISHED' },
    });
    assert.strictEqual(pubRes.status, 200, `Publish failed: ${JSON.stringify(pubRes.data)}`);

    // Student Login (name + admission number flow)
    console.log('6. Logging in as student, taking CBT, verifying grading, rewards, and auto-sync into Report Cards...');
    const studLoginRes = await apiJson('/api/v1/public/portal/admission-login', {
      method: 'POST',
      body: {
        portal_type: 'STUDENT',
        admission_number: studRes.data.student.admission_number,
        first_name: 'Tunde',
        last_name: 'Adebayo',
        school_slug: regRes.data.school.slug,
      },
    });
    assert.strictEqual(studLoginRes.status, 200, `Student login failed: ${JSON.stringify(studLoginRes.data)}`);
    const studentToken = studLoginRes.data.token;

    // Start exam
    const startRes = await apiJson(`/api/v1/cbt/student/exams/${cbtExamId}/start`, {
      method: 'POST',
      token: studentToken,
      schoolId,
      body: {},
    });
    assert.ok(startRes.status === 200 || startRes.status === 201, `Start CBT failed: ${JSON.stringify(startRes.data)}`);
    const attemptId = startRes.data.attempt.id;
    const examQuestions = startRes.data.questions as any[];
    assert.strictEqual(examQuestions.length, 4);
    for (const q of examQuestions) {
      assert.strictEqual(q.correct_answer, undefined, 'SECURITY: correct_answer must never leak during active CBT');
    }

    // Answer 3 out of 4 correctly (75% -> Grade A1, CA score = 75% of 40 = 30)
    const answerMap: Record<string, { selected: string }> = {};
    for (const q of examQuestions) {
      if (q.question_text.includes('3x + 7')) answerMap[q.id] = { selected: 'B' }; // right
      else if (q.question_text.includes('triangle')) answerMap[q.id] = { selected: 'B' }; // right
      else if (q.question_text.includes('3/4')) answerMap[q.id] = { selected: 'C' }; // right
      else answerMap[q.id] = { selected: 'A' }; // intentionally wrong
    }

    const submitRes = await apiJson(`/api/v1/cbt/student/attempts/${attemptId}/submit`, {
      method: 'POST',
      token: studentToken,
      schoolId,
      body: { answers: answerMap },
    });
    assert.strictEqual(submitRes.status, 200, `Submit CBT failed: ${JSON.stringify(submitRes.data)}`);
    assert.strictEqual(submitRes.data.attempt.percentage, 75, 'Expected 75% score');
    assert.strictEqual(submitRes.data.attempt.grade, 'A1', 'Expected WAEC A1 grade for 75%');
    assert.ok(Number(submitRes.data.attempt.xp_earned) > 0, `Expected XP reward, got ${JSON.stringify(submitRes.data.attempt)}`);
    assert.ok(Number(submitRes.data.attempt.reward_stars) >= 3, 'Expected at least 3 reward stars for 75% A1');
    assert.ok(submitRes.data.attempt.certificate_code?.startsWith('CERT-BIQ-SCH-'), 'Expected school CBT certificate code');
    assert.ok(Array.isArray(submitRes.data.attempt.topic_breakdown) && submitRes.data.attempt.topic_breakdown.length === 4);
    assert.strictEqual(submitRes.data.attempt.synced_to_report_card, true, 'Expected automatic sync into official results');

    // Verify official Report Card student_scores actually received CA = 30 (75% of 40)!
    const scoresRes = await apiJson(`/api/v1/school/examinations/${linkedExamId}/scores`, {
      token: adminToken,
      schoolId,
    });
    assert.strictEqual(scoresRes.status, 200);
    const syncedRow = (scoresRes.data.scores || []).find(
      (row: any) => row.student_id === studentId && row.subject_id === subjectId
    );
    assert.ok(syncedRow, 'CBT score must automatically appear in official school student_scores');
    assert.strictEqual(Number(syncedRow.ca_score), 30, 'Expected 75% of CA max 40 = 30 in official results');
    console.log('   Auto-sync verified: Official student_scores CA =', syncedRow.ca_score, '/ 40');

    // Verify student rewards + school leaderboard + admin custom merit badge
    const studRewards = await apiJson('/api/v1/cbt/student/rewards', { token: studentToken, schoolId });
    assert.strictEqual(studRewards.status, 200);
    assert.ok(studRewards.data.summary.total_xp > 0);
    assert.strictEqual(studRewards.data.summary.school_rank, 1);

    const bonusAward = await apiJson('/api/v1/cbt/rewards/award', {
      method: 'POST',
      token: adminToken,
      schoolId,
      body: {
        student_id: studentId,
        badge_title: "Principal's STEM Distinction",
        xp_points: 150,
        stars: 5,
        notes: 'Outstanding problem-solving accuracy',
      },
    });
    assert.strictEqual(bonusAward.status, 201);

    const leaderboard = await apiJson('/api/v1/cbt/rewards/leaderboard', { token: adminToken, schoolId });
    assert.strictEqual(leaderboard.status, 200);
    assert.strictEqual(leaderboard.data.leaderboard.length, 1);
    assert.strictEqual(
      leaderboard.data.leaderboard[0].total_xp,
      studRewards.data.summary.total_xp + 150,
      'Admin bonus XP must immediately reflect on school leaderboard'
    );
    console.log('   School CBT rewards, leaderboard & admin merit badge verified.');

    // =========================================================================
    // PART C: OUTSIDE SCHOOL PORTAL — OPEN PUBLIC CBT (MONETIZED WITH BACHS.IO)
    // =========================================================================
    console.log('7. Testing Open Public CBT Bachs.io checkout -> payment completion -> Pass Code unlock...');
    const initCheckout = await apiJson('/api/v1/open-cbt/checkout/initialize', {
      method: 'POST',
      body: {
        package_code: 'SCHOLAR_5_PACK',
        candidate_name: 'Chidinma Okafor',
        candidate_email: 'chidinma.parent@example.com',
        candidate_age: 13,
        education_stage: 'JUNIOR_SECONDARY',
        class_level: 'JSS 3 (Grade 9)',
        curriculum_standard: 'BLENDED_GLOBAL',
        preferred_subject: 'Basic Science',
      },
    });
    assert.ok(initCheckout.status === 200 || initCheckout.status === 201, `Checkout init failed: ${JSON.stringify(initCheckout.data)}`);
    assert.strictEqual(initCheckout.data.amount_naira, 2000, 'Server must enforce authoritative ₦2,000 package price');
    assert.strictEqual(initCheckout.data.credits, 5);
    assert.ok(initCheckout.data.authorization_url, 'Expected Bachs.io checkout URL');
    const providerRef = initCheckout.data.provider_reference;

    // Confirm unpaid order cannot be verified as PAID
    const prePayVerify = await apiJson('/api/v1/open-cbt/checkout/verify', {
      method: 'POST',
      body: { reference: providerRef },
    });
    assert.strictEqual(prePayVerify.status, 200);
    assert.strictEqual(prePayVerify.data.paid, false, 'Unpaid order must not unlock a Pass Code');

    // Simulate Bachs.io sandbox checkout completion
    const demoCompleteResp = await fetch(`${BASE_URL}/api/v1/webhooks/bachs-demo-checkout/complete`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ ref: providerRef, mode: 'open_cbt' }).toString(),
      redirect: 'manual',
    });
    assert.strictEqual(demoCompleteResp.status, 302, 'Bachs checkout completion must redirect back to Open CBT');
    const locationHeader = demoCompleteResp.headers.get('location') || '';
    assert.ok(
      locationHeader.includes('open_cbt_status=success') && locationHeader.includes('#open-cbt'),
      `Unexpected redirect URL: ${locationHeader}`
    );

    // Verify checkout now unlocks BIQ-CBT-... Pass Code
    const postPayVerify = await apiJson('/api/v1/open-cbt/checkout/verify', {
      method: 'POST',
      body: { reference: providerRef },
    });
    assert.strictEqual(postPayVerify.status, 200);
    assert.strictEqual(postPayVerify.data.paid, true, 'Paid order must unlock Pass Code');
    const passCode = postPayVerify.data.pass.pass_code;
    assert.ok(passCode.startsWith('BIQ-CBT-'), `Expected BIQ-CBT- pass code, got ${passCode}`);
    assert.strictEqual(postPayVerify.data.pass.credits_remaining, 5);

    // Lookup pass code
    const passLookup = await apiJson('/api/v1/open-cbt/pass/lookup', {
      method: 'POST',
      body: { pass_code: passCode },
    });
    assert.strictEqual(passLookup.status, 200);
    assert.strictEqual(passLookup.data.pass.candidate_name, 'Chidinma Okafor');
    assert.strictEqual(passLookup.data.pass.credits_remaining, 5);
    console.log('   Bachs.io checkout -> Pass Code', passCode, 'verified.');

    // =========================================================================
    // PART D: OPEN PUBLIC CBT EXAM GRADING, SECURITY & CERTIFICATE VERIFICATION
    // =========================================================================
    console.log('8. Testing Open Public CBT answer saving, token guard, grading & public certificate verification...');
    const db = new DatabaseSync(dbPath);
    const pubExamId = crypto.randomUUID();
    const sessionToken = crypto.randomBytes(24).toString('hex');
    const nowIso = new Date().toISOString();
    const expiresIso = new Date(Date.now() + 20 * 60 * 1000).toISOString();

    db.prepare(
      `INSERT INTO public_cbt_exams (
        id, order_id, pass_code, session_token, candidate_name, candidate_age_range, education_stage, class_level,
        subject_name, curriculum_standard, difficulty_level, title, is_free_sample, duration_minutes,
        question_count, total_questions, max_score, status, started_at, expires_at, answers_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      pubExamId,
      initCheckout.data.order_id,
      passCode,
      sessionToken,
      'Chidinma Okafor',
      '11-14 years',
      'JUNIOR_SECONDARY',
      'JSS 3 (Grade 9)',
      'Basic Science',
      'BLENDED_GLOBAL',
      'STANDARD',
      'JSS 3 Basic Science · Blended Global CBT',
      0,
      20,
      2,
      2,
      2,
      'IN_PROGRESS',
      nowIso,
      expiresIso,
      '{}'
    );

    const q1Id = crypto.randomUUID();
    const q2Id = crypto.randomUUID();
    const insertPubQ = db.prepare(
      `INSERT INTO public_cbt_questions (
        id, public_exam_id, question_order, question_text, option_a, option_b, option_c, option_d,
        correct_answer, explanation, topic_tag, cognitive_level, marks
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    insertPubQ.run(
      q1Id,
      pubExamId,
      1,
      'Which gas do green plants absorb during photosynthesis?',
      'Oxygen',
      'Carbon dioxide',
      'Nitrogen',
      'Argon',
      'B',
      'Plants absorb carbon dioxide and water using sunlight to produce glucose and oxygen.',
      'Photosynthesis',
      'RECALL',
      1
    );
    insertPubQ.run(
      q2Id,
      pubExamId,
      2,
      'What is the SI unit of electrical resistance?',
      'Volt',
      'Ampere',
      'Ohm',
      'Watt',
      'C',
      'Electrical resistance is measured in Ohms (Ω).',
      'Electricity & Circuits',
      'RECALL',
      1
    );
    db.close();

    // Security guard: wrong session token must be rejected
    const badTokenRes = await apiJson(`/api/v1/open-cbt/exams/${pubExamId}/answer`, {
      method: 'PUT',
      headers: { 'X-Open-Cbt-Token': 'forged_token' },
      body: { question_id: q1Id, selected: 'B' },
    });
    assert.strictEqual(badTokenRes.status, 403, 'Forged Open CBT session token must be rejected with 403');

    // Valid answer save
    const goodAnsRes = await apiJson(`/api/v1/open-cbt/exams/${pubExamId}/answer`, {
      method: 'PUT',
      headers: { 'X-Open-Cbt-Token': sessionToken },
      body: { question_id: q1Id, selected: 'B' },
    });
    assert.strictEqual(goodAnsRes.status, 200);
    assert.strictEqual(goodAnsRes.data.answered_count, 1);

    // Submit public exam with both correct answers (100%)
    const pubSubmitRes = await apiJson(`/api/v1/open-cbt/exams/${pubExamId}/submit`, {
      method: 'POST',
      headers: { 'X-Open-Cbt-Token': sessionToken },
      body: {
        answers: {
          [q1Id]: { selected: 'B' },
          [q2Id]: { selected: 'C' },
        },
      },
    });
    assert.strictEqual(pubSubmitRes.status, 200, `Public submit failed: ${JSON.stringify(pubSubmitRes.data)}`);
    assert.strictEqual(pubSubmitRes.data.result.percentage, 100);
    assert.strictEqual(pubSubmitRes.data.result.grade, 'A1');
    assert.ok(pubSubmitRes.data.result.certificate_code?.startsWith('CERT-BIQ-OPEN-'));
    assert.strictEqual(pubSubmitRes.data.review.length, 2);
    assert.ok(pubSubmitRes.data.review[0].explanation);

    // Public certificate verification
    const certCode = pubSubmitRes.data.result.certificate_code;
    const verifyCertRes = await apiJson(`/api/v1/open-cbt/verify/${encodeURIComponent(certCode)}`);
    assert.strictEqual(verifyCertRes.status, 200);
    assert.strictEqual(verifyCertRes.data.verified, true);
    assert.strictEqual(verifyCertRes.data.certificate.candidate_name, 'Chidinma Okafor');
    assert.strictEqual(verifyCertRes.data.certificate.percentage, 100);

    const fakeCertRes = await apiJson('/api/v1/open-cbt/verify/CERT-BIQ-OPEN-DOESNOTEXIST');
    assert.strictEqual(fakeCertRes.status, 404);
    console.log('   Public CBT grading, token guard & certificate verification', certCode, 'passed!');

    // =========================================================================
    // PART E: LIVE AI GENERATOR CHECK (if GEMINI_API_KEY configured)
    // =========================================================================
    console.log('9. Checking AI standard CBT generator endpoint behavior...');
    const aiCheck = await apiJson('/api/v1/open-cbt/exams/start', {
      method: 'POST',
      body: {
        candidate_name: 'Amara Eze',
        candidate_age: 7,
        education_stage: 'LOWER_PRIMARY',
        class_level: 'Primary 2 (Grade 2)',
        subject_name: 'Mathematics',
        curriculum_standard: 'BLENDED_GLOBAL',
        difficulty_level: 'FOUNDATIONAL',
        free_sample: true,
      },
    });
    if (process.env.GEMINI_API_KEY) {
      assert.strictEqual(aiCheck.status, 200, `Live AI free diagnostic failed: ${JSON.stringify(aiCheck.data)}`);
      assert.strictEqual(aiCheck.data.questions.length, 5, 'Free diagnostic must generate 5 standard questions');
      for (const q of aiCheck.data.questions) {
        assert.strictEqual(q.correct_answer, undefined, 'Active public exam must never expose correct_answer');
        assert.ok(q.question_text && q.option_a && q.option_b && q.option_c && q.option_d);
      }
      console.log('   LIVE GEMINI AI generation verified! Generated 5 age-calibrated Lower Primary questions.');
    } else {
      assert.strictEqual(aiCheck.status, 503, 'Without GEMINI_API_KEY, endpoint must fail cleanly with 503');
      console.log('   Clean 503 error verified when GEMINI_API_KEY is unset (no mock/fake fallback).');
    }

    console.log('\nALL E2E ASSERTIONS PASSED SUCCESSFULLY!');
  } finally {
    if (serverProc && serverProc.pid) {
      try {
        process.kill(-serverProc.pid, 'SIGTERM');
      } catch {
        try {
          serverProc.kill('SIGTERM');
        } catch {}
      }
    }
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  }
}

main().catch((err) => {
  console.error('\nE2E TEST FAILED:', err);
  process.exit(1);
});
