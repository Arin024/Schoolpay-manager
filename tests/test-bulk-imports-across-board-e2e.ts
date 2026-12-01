import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

const PORT = 3249;
const BASE = `http://127.0.0.1:${PORT}`;

async function apiJson(
  urlPath: string,
  opts: { method?: string; token?: string; schoolId?: string; body?: any } = {}
) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (opts.token) headers['Authorization'] = `Bearer ${opts.token}`;
  if (opts.schoolId) headers['X-School-Id'] = opts.schoolId;
  const res = await fetch(`${BASE}${urlPath}`, {
    method: opts.method || 'GET',
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let json: any = {};
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text };
  }
  return { status: res.status, data: json };
}

async function waitForHealth(timeoutMs = 25000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const r = await fetch(`${BASE}/api/health`);
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('Sandbox server did not become healthy in time');
}

async function main() {
  const root = process.cwd();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bursariq-bulk-all-'));

  for (const item of [
    'server.ts',
    'server',
    'src',
    'migrations',
    'dist',
    'package.json',
    'tsconfig.json',
    'vite.config.ts',
    'index.html',
    'public',
    'node_modules',
    'schema.sql',
    'schema.pg.sql',
  ]) {
    const src = path.join(root, item);
    if (fs.existsSync(src)) {
      fs.symlinkSync(src, path.join(tmpDir, item));
    }
  }
  fs.mkdirSync(path.join(tmpDir, 'data'), { recursive: true });

  const serverProc = spawn(path.join(root, 'node_modules', '.bin', 'tsx'), ['server.ts'], {
    cwd: tmpDir,
    env: {
      PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
      HOME: process.env.HOME || '/root',
      PORT: String(PORT),
      RENDER: '1',
      DISABLE_HMR: 'true',
      ALLOW_SANDBOX_PAYMENTS: 'true',
      JWT_SECRET: 'test-bulk-all-e2e-secret-2026',
      NODE_ENV: 'development',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let serverLog = '';
  serverProc.stdout.on('data', (d) => (serverLog += d.toString()));
  serverProc.stderr.on('data', (d) => (serverLog += d.toString()));

  try {
    await waitForHealth();
    console.log(`✓ Isolated sandbox server running on ${BASE}`);

    // 1. Register a fresh Tertiary school
    const reg = await apiJson('/api/v1/auth/register-school', {
      method: 'POST',
      body: {
        schoolName: 'St. Jude College of Health Technology',
        schoolType: 'Polytechnic / College of Health',
        state: 'Lagos',
        lga: 'Ikeja',
        address: '12 College Road, Ikeja',
        phone: '08035550101',
        email: 'admin@stjudehealth.edu.ng',
        ownerName: 'Dr. Amina Bello',
        ownerEmail: 'rector@stjudehealth.edu.ng',
        password: 'Password123!',
        question1: 'Favorite city?',
        answer1: 'Lagos',
        question2: 'School mascot?',
        answer2: 'Eagle',
      },
    });
    assert.equal(reg.status, 201, `Register school failed: ${JSON.stringify(reg.data)}`);
    const token = reg.data.token;
    const schoolId = reg.data.school?.id || reg.data.user?.activeSchoolId;
    assert.ok(token && schoolId, 'Missing auth token or schoolId');
    console.log('✓ 1. School registered');

    // 2. BULK STUDENTS IMPORT (20 students, auto-create class, duplicate skip, soft-delete collision guard)
    const studentPayload = Array.from({ length: 18 }, (_, i) => ({
      admission_number: `SJAC/2026/${String(i + 1).padStart(3, '0')}`,
      first_name: `Student${i + 1}`,
      last_name: `Learner${i + 1}`,
      gender: i % 2 === 0 ? 'Female' : 'Male',
      class_name: 'Year 1 (100L)',
      class_arm_name: 'Family Healthcare',
    }));
    // Add 2 students without admission numbers to test auto-allocation
    studentPayload.push(
      { admission_number: '', first_name: 'AutoOne', last_name: 'Okafor', gender: 'Male', class_name: 'Year 1 (100L)', class_arm_name: 'Family Healthcare' },
      { admission_number: '', first_name: 'AutoTwo', last_name: 'Yusuf', gender: 'Female', class_name: 'Year 1 (100L)', class_arm_name: 'Family Healthcare' }
    );

    const impStu = await apiJson('/api/v1/school/students/import', {
      method: 'POST',
      token,
      schoolId,
      body: { students: studentPayload, auto_create_classes: true },
    });
    assert.equal(impStu.status, 200, `Bulk student import failed: ${JSON.stringify(impStu.data)}`);
    assert.equal(impStu.data.importedCount, 20, `Expected 20 imported students, got ${impStu.data.importedCount}`);
    assert.equal(impStu.data.generatedAdmissionCount, 2, 'Expected 2 auto-generated admission numbers');

    // Re-import first student -> should cleanly skip as duplicate without crashing
    const dupStu = await apiJson('/api/v1/school/students/import', {
      method: 'POST',
      token,
      schoolId,
      body: { students: [studentPayload[0]], auto_create_classes: true },
    });
    assert.equal(dupStu.status, 200);
    assert.equal(dupStu.data.skippedCount, 1);

    // Soft-delete student #20 and try importing same admission_number -> should cleanly skip (no UNIQUE 500!)
    const stuListRes = await apiJson('/api/v1/school/students?limit=50', { token, schoolId });
    assert.equal(stuListRes.status, 200);
    const allStudents = stuListRes.data.students || [];
    assert.equal(allStudents.length, 20);
    const autoStudent = allStudents.find((s: any) => s.first_name === 'AutoTwo');
    assert.ok(autoStudent, 'AutoTwo student missing');
    const delRes = await apiJson(`/api/v1/school/students/${autoStudent.id}`, { method: 'DELETE', token, schoolId });
    assert.equal(delRes.status, 200, `Delete student failed: ${JSON.stringify(delRes.data)}`);
    const reimpDeleted = await apiJson('/api/v1/school/students/import', {
      method: 'POST',
      token,
      schoolId,
      body: {
        students: [{ admission_number: autoStudent.admission_number, first_name: 'Collision', last_name: 'Test', class_name: 'Year 1 (100L)' }],
      },
    });
    assert.equal(reimpDeleted.status, 200, `Soft-deleted admission collision crashed: ${JSON.stringify(reimpDeleted.data)}`);
    assert.equal(reimpDeleted.data.skippedCount, 1, 'Expected soft-deleted admission_number to be cleanly skipped');
    console.log('✓ 2. Bulk Students Import (20 rows, auto-alloc, duplicate & soft-delete collision guard) PASSED');

    // Resolve Year 1 (100L) class + active session/terms
    const classesRes = await apiJson('/api/v1/school/classes', { token, schoolId });
    const year1Class = (classesRes.data.classes || []).find((c: any) => /year 1/i.test(c.name));
    assert.ok(year1Class, 'Year 1 (100L) class not found');

    // Create 2025/2026 session with 1st & 2nd Semester
    const sesRes = await apiJson('/api/v1/school/academic-sessions', {
      method: 'POST',
      token,
      schoolId,
      body: { name: '2025/2026', set_active: true, auto_create_terms: true },
    });
    assert.ok(sesRes.status === 200 || sesRes.status === 201, `Create session failed: ${JSON.stringify(sesRes.data)}`);
    let sessionsList = await apiJson('/api/v1/school/academic-sessions', { token, schoolId });
    let ses2025 = (sessionsList.data.sessions || []).find((s: any) => s.name === '2025/2026');
    assert.ok(ses2025, '2025/2026 session not found');
    if (!ses2025.terms || ses2025.terms.length < 2) {
      await apiJson(`/api/v1/school/academic-sessions/${ses2025.id}/terms`, {
        method: 'POST',
        token,
        schoolId,
        body: { name: '1st Semester', status: 'COMPLETED' },
      });
      await apiJson(`/api/v1/school/academic-sessions/${ses2025.id}/terms`, {
        method: 'POST',
        token,
        schoolId,
        body: { name: '2nd Semester', status: 'ACTIVE' },
      });
      sessionsList = await apiJson('/api/v1/school/academic-sessions', { token, schoolId });
      ses2025 = (sessionsList.data.sessions || []).find((s: any) => s.name === '2025/2026');
    }
    const term1 = (ses2025.terms || []).find((t: any) => /1st|first/i.test(t.name));
    const term2 = (ses2025.terms || []).find((t: any) => /2nd|second/i.test(t.name));
    assert.ok(term1 && term2, `Expected 1st & 2nd Semester terms, got ${JSON.stringify(ses2025.terms)}`);

    // 3. BULK SUBJECTS / COURSES IMPORT (including courses sharing identical short titles "GNS" and "FHC"!)
    const bulkSubRes = await apiJson('/api/v1/school/subjects/bulk', {
      method: 'POST',
      token,
      schoolId,
      body: {
        default_semester_tag: '2nd Semester',
        default_department: 'Family Healthcare',
        courses: [
          { code: 'GNS201', name: 'GNS', credit_units: 2, class_id: year1Class.id },
          { code: 'GNS202', name: 'GNS', credit_units: 2, class_id: year1Class.id },
          { code: 'FHC121', name: 'FHC', credit_units: 3, class_id: year1Class.id },
          { code: 'FHC122', name: 'FHC', credit_units: 3, class_id: year1Class.id },
          { code: 'FHC123', name: 'FHC', credit_units: 2, class_id: year1Class.id },
          { code: 'FHC124', name: 'FHC', credit_units: 2, class_id: year1Class.id },
        ],
      },
    });
    assert.equal(bulkSubRes.status, 201, `Bulk subjects import failed: ${JSON.stringify(bulkSubRes.data)}`);
    assert.equal(bulkSubRes.data.createdCount, 6, `Expected 6 distinct courses created even with shared short titles, got ${JSON.stringify(bulkSubRes.data)}`);
    assert.equal(bulkSubRes.data.errors.length, 0, `Expected 0 errors, got ${JSON.stringify(bulkSubRes.data.errors)}`);
    const createdSubjectIds = (bulkSubRes.data.subjects || []).map((s: any) => s.id);
    assert.equal(createdSubjectIds.length, 6);
    console.log('✓ 3. Bulk Subjects Import (6 courses sharing identical short titles GNS/FHC with distinct codes) PASSED');

    // 4. BULK COURSE REGISTRATION (18 students x 6 courses = 108 registrations via batched UPSERT)
    const active18Students = allStudents.filter((s: any) => /^SJAC\/2026\//.test(s.admission_number || ''));
    assert.equal(active18Students.length, 18);
    const regCoursesRes = await apiJson('/api/v1/school/course-registrations/bulk', {
      method: 'POST',
      token,
      schoolId,
      body: {
        academic_session_id: ses2025.id,
        term_id: term2.id,
        class_id: year1Class.id,
        student_ids: active18Students.map((s: any) => s.id),
        subject_ids: createdSubjectIds,
      },
    });
    assert.equal(regCoursesRes.status, 201, `Bulk course registration failed: ${JSON.stringify(regCoursesRes.data)}`);
    assert.equal(regCoursesRes.data.registeredCount, 108, `Expected 108 registrations, got ${regCoursesRes.data.registeredCount}`);
    console.log('✓ 4. Bulk Course Registration (18 students x 6 courses = 108 batched rows) PASSED');

    // 5. EXACT SCREENSHOT SCENARIO — BULK RESULTS IMPORT
    //    18 students x 13 courses = 234 rows in 2025/2026 · 2nd Semester (Year 1 (100L))
    //    Including MULTIPLE courses sharing identical short titles ("GNS", "FHC", "CHE")!
    const sem2Courses = [
      { code: 'GNS201', name: 'GNS', units: 2 },
      { code: 'GNS202', name: 'GNS', units: 2 },
      { code: 'FHC121', name: 'FHC', units: 3 },
      { code: 'FHC122', name: 'FHC', units: 3 },
      { code: 'FHC123', name: 'FHC', units: 2 },
      { code: 'FHC124', name: 'FHC', units: 2 },
      { code: 'FHC125', name: 'FHC', units: 2 },
      { code: 'FHC126', name: 'FHC', units: 3 },
      { code: 'CHE121', name: 'CHE', units: 2 },
      { code: 'CHE122', name: 'CHE', units: 2 },
      { code: 'CHE123', name: 'CHE', units: 3 },
      { code: 'CHE124', name: 'CHE', units: 2 },
      { code: 'CHE125', name: 'CHE', units: 2 },
    ];
    const sem2Rows: any[] = [];
    for (let si = 0; si < active18Students.length; si++) {
      const st = active18Students[si];
      for (let ci = 0; ci < sem2Courses.length; ci++) {
        const c = sem2Courses[ci];
        sem2Rows.push({
          admission_number: st.admission_number,
          student_name: st.full_name,
          session_name: '2025/2026',
          term_name: '2nd Semester',
          class_name: 'Year 1 (100L)',
          department: 'Family Healthcare',
          subject_code: c.code,
          subject_name: c.name,
          credit_units: c.units,
          ca_score: 24 + ((si + ci) % 10),
          exam_score: 40 + ((si * 3 + ci) % 25),
        });
      }
    }
    assert.equal(sem2Rows.length, 234);

    const t0 = Date.now();
    const sem2Res = await apiJson('/api/v1/school/historical-backlog/import', {
      method: 'POST',
      token,
      schoolId,
      body: { rows: sem2Rows, publish_scores: true, auto_generate_reports: true },
    });
    const elapsedMs = Date.now() - t0;
    assert.equal(sem2Res.status, 201, `2nd Semester 234-row bulk import FAILED: ${JSON.stringify(sem2Res.data)}`);
    assert.equal(sem2Res.data.summary.scoresSaved, 234, `Expected 234 scores saved, got ${sem2Res.data.summary.scoresSaved}`);
    assert.equal(sem2Res.data.summary.registrationsSaved, 234);
    assert.ok(sem2Res.data.summary.termReportsGenerated >= 18, 'Expected >= 18 term reports generated');
    assert.ok(sem2Res.data.summary.sessionReportsGenerated >= 18, 'Expected >= 18 session reports generated');
    console.log(`✓ 5a. Bulk Results Import (234 rows = 18 students x 13 courses w/ shared titles) PASSED in ${elapsedMs}ms`);

    // Re-upload the exact same 234 rows to guarantee idempotency (zero duplicate crashes)
    const reupRes = await apiJson('/api/v1/school/historical-backlog/import', {
      method: 'POST',
      token,
      schoolId,
      body: { rows: sem2Rows, publish_scores: true, auto_generate_reports: true },
    });
    assert.equal(reupRes.status, 201, `Idempotent re-upload failed: ${JSON.stringify(reupRes.data)}`);
    assert.equal(reupRes.data.summary.scoresSaved, 234);

    // Also upload 1st Semester (8 courses x 18 students = 144 rows) -> total 21 distinct courses per student!
    const sem1Courses = [
      { code: 'GNS101', name: 'GNS', units: 2 },
      { code: 'GNS102', name: 'GNS', units: 2 },
      { code: 'FHC111', name: 'FHC', units: 3 },
      { code: 'FHC112', name: 'FHC', units: 3 },
      { code: 'FHC113', name: 'FHC', units: 2 },
      { code: 'FHC114', name: 'FHC', units: 2 },
      { code: 'CHE111', name: 'CHE', units: 3 },
      { code: 'CHE112', name: 'CHE', units: 2 },
    ];
    const sem1Rows: any[] = [];
    for (let si = 0; si < active18Students.length; si++) {
      const st = active18Students[si];
      for (let ci = 0; ci < sem1Courses.length; ci++) {
        const c = sem1Courses[ci];
        sem1Rows.push({
          admission_number: st.admission_number,
          session_name: '2025/2026',
          term_name: '1st Semester',
          class_name: 'Year 1 (100L)',
          department: 'Family Healthcare',
          subject_code: c.code,
          subject_name: c.name,
          credit_units: c.units,
          total_score: 65 + ((si + ci) % 30),
        });
      }
    }
    const sem1Res = await apiJson('/api/v1/school/historical-backlog/import', {
      method: 'POST',
      token,
      schoolId,
      body: { rows: sem1Rows, publish_scores: true, auto_generate_reports: true },
    });
    assert.equal(sem1Res.status, 201, `1st Semester bulk import failed: ${JSON.stringify(sem1Res.data)}`);
    assert.equal(sem1Res.data.summary.scoresSaved, 144);

    // Verify first student's compiled session report card contains ALL 21 distinct courses (8 + 13)!
    const firstStu = active18Students[0];
    const sessRcList = await apiJson(
      `/api/v1/school/session-report-cards?academic_session_id=${ses2025.id}&student_id=${firstStu.id}`,
      { token, schoolId }
    );
    assert.equal(sessRcList.status, 200, `Session report card list failed: ${JSON.stringify(sessRcList.data)}`);
    const rcRow = (sessRcList.data.reportCards || sessRcList.data.sessionReportCards || [])[0];
    assert.ok(rcRow?.id, `Session report card missing for student ${firstStu.id}: ${JSON.stringify(sessRcList.data)}`);
    const sessRc = await apiJson(`/api/v1/school/session-report-cards/${rcRow.id}`, { token, schoolId });
    assert.equal(sessRc.status, 200, `Session report card fetch failed: ${JSON.stringify(sessRc.data)}`);
    const rcSubjects = sessRc.data.sessionReportCard?.breakdown?.subjects || [];
    assert.equal(rcSubjects.length, 21, `Expected all 21 distinct courses on cumulative session report card, got ${rcSubjects.length}`);
    console.log('✓ 5b. Multi-Semester Bulk Results + Idempotent Re-Upload + All 21 Courses Preserved PASSED');

    // 6. BULK PAID FEES IMPORT (18 students with decimal Naira amounts + custom categories + duplicate guard)
    const feeRows = active18Students.map((s: any, idx: number) => ({
      student_identifier: s.admission_number,
      amount: idx % 2 === 0 ? 25000.04 : 18500.5,
      category_name: idx % 3 === 0 ? 'School Fees / Tuition' : idx % 3 === 1 ? 'PTA Fees' : 'Hostel Fees',
      payment_method: 'BANK_TRANSFER',
      reference: `BULK-FEE-REF-2026-${String(idx + 1).padStart(3, '0')}`,
      notes: 'Imported paid receipt',
    }));
    const feeImpRes = await apiJson('/api/v1/school/payments/bulk-import', {
      method: 'POST',
      token,
      schoolId,
      body: {
        academic_session_id: ses2025.id,
        term_id: term2.id,
        rows: feeRows,
      },
    });
    assert.equal(feeImpRes.status, 201, `Bulk paid fees import failed: ${JSON.stringify(feeImpRes.data)}`);
    assert.equal(feeImpRes.data.importedCount, 18, `Expected 18 paid fees imported, got ${feeImpRes.data.importedCount}`);
    assert.equal(feeImpRes.data.skippedCount, 0);
    assert.equal(feeImpRes.data.results.length, 18);
    assert.ok(feeImpRes.data.results.every((r: any) => Boolean(r.receiptNumber && r.invoiceNumber)), 'Missing receipt/invoice numbers');

    // Re-importing same references should skip all 18 idempotently
    const feeDupRes = await apiJson('/api/v1/school/payments/bulk-import', {
      method: 'POST',
      token,
      schoolId,
      body: {
        academic_session_id: ses2025.id,
        term_id: term2.id,
        rows: feeRows,
      },
    });
    assert.equal(feeDupRes.status, 201);
    assert.equal(feeDupRes.data.importedCount, 0);
    assert.equal(feeDupRes.data.skippedCount, 18);
    console.log('✓ 6. Bulk Paid Fees Import (18 decimal Naira rows + receipts + idempotent ref guard) PASSED');

    // 7. BULK CBT QUESTIONS IMPORT (25 questions via batched multi-row INSERT)
    const cbtCreate = await apiJson('/api/v1/cbt/exams', {
      method: 'POST',
      token,
      schoolId,
      body: {
        title: 'GNS 201 Mid-Semester CBT',
        academic_session_id: ses2025.id,
        term_id: term2.id,
        class_id: year1Class.id,
        subject_id: createdSubjectIds[0],
        duration_minutes: 30,
      },
    });
    assert.ok(cbtCreate.status === 200 || cbtCreate.status === 201, `CBT create failed: ${JSON.stringify(cbtCreate.data)}`);
    const cbtExamId = cbtCreate.data.exam?.id || cbtCreate.data.id;
    assert.ok(cbtExamId, 'CBT exam ID missing');

    const cbtQuestions = Array.from({ length: 25 }, (_, i) => ({
      question_type: i % 5 === 0 ? 'TRUE_FALSE' : 'MCQ',
      question_text: `Health Tech Question #${i + 1}: Which principle applies here?`,
      option_a: 'Primary prevention',
      option_b: 'Secondary screening',
      option_c: 'Tertiary care',
      option_d: 'Rehabilitation',
      correct_answer: i % 5 === 0 ? 'TRUE' : 'A',
      marks: 1,
    }));
    const cbtBulkRes = await apiJson(`/api/v1/cbt/exams/${cbtExamId}/questions/bulk`, {
      method: 'POST',
      token,
      schoolId,
      body: { questions: cbtQuestions },
    });
    assert.equal(cbtBulkRes.status, 201, `Bulk CBT questions import failed: ${JSON.stringify(cbtBulkRes.data)}`);
    assert.equal(cbtBulkRes.data.importedCount, 25);
    assert.equal(cbtBulkRes.data.total_marks, 25);
    console.log('✓ 7. Bulk CBT Questions Import (25 batched questions) PASSED');

    console.log('\n🎉 ALL BULK IMPORTS ACROSS THE BOARD PASSED WITH ZERO ERRORS!');
  } catch (err) {
    console.error('\n❌ TEST FAILED:', err);
    if (serverLog) {
      console.error('\n--- SANDBOX SERVER LOG (last 4000 chars) ---\n' + serverLog.slice(-4000));
    }
    process.exitCode = 1;
  } finally {
    try { serverProc.kill('SIGTERM'); } catch {}
    await new Promise((r) => setTimeout(r, 400));
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
}

main();
