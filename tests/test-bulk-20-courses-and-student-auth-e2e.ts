import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  parseClassBroadsheetMatrix,
  parseLongBulkResultsCsv,
} from '../src/utils/bulkResultsPasteParser.ts';

const PORT = 3243;
const BASE = `http://127.0.0.1:${PORT}`;
const CHROME_BIN = '/ms-playwright/chrome-headless-shell-linux64/chrome-headless-shell';

function assertOk(cond: any, msg: string) {
  if (!cond) throw new Error(`ASSERTION FAILED: ${msg}`);
}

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
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error('Sandbox server did not become healthy in time');
}

// Lightweight CDP client using Node 22 native WebSocket
class CdpClient {
  private ws!: WebSocket;
  private id = 0;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: any) => void }>();
  public consoleErrors: string[] = [];
  public pageErrors: string[] = [];
  public server5xx: string[] = [];

  async connect(wsUrl: string) {
    await new Promise<void>((resolve, reject) => {
      this.ws = new WebSocket(wsUrl);
      this.ws.addEventListener('open', () => resolve());
      this.ws.addEventListener('error', (e) => reject(e));
      this.ws.addEventListener('message', (ev) => {
        const msg = JSON.parse(String(ev.data));
        if (msg.id && this.pending.has(msg.id)) {
          const p = this.pending.get(msg.id)!;
          this.pending.delete(msg.id);
          if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
          else p.resolve(msg.result);
        } else if (msg.method === 'Runtime.exceptionThrown') {
          this.pageErrors.push(JSON.stringify(msg.params?.exceptionDetails?.text || msg.params));
        } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
          const txt = (msg.params.args || []).map((a: any) => a.value || a.description || '').join(' ');
          if (!/401|Unauthorized|Failed to load resource/i.test(txt)) {
            this.consoleErrors.push(txt);
          }
        } else if (msg.method === 'Network.responseReceived') {
          const status = msg.params?.response?.status || 0;
          const url = msg.params?.response?.url || '';
          if (status >= 500) this.server5xx.push(`${status} ${url}`);
        }
      });
    });
    await this.send('Page.enable');
    await this.send('Runtime.enable');
    await this.send('Network.enable');
    await this.send('DOM.enable');
  }

  send(method: string, params: Record<string, any> = {}): Promise<any> {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval(expression: string): Promise<any> {
    const res = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(`Eval error: ${res.exceptionDetails.text || JSON.stringify(res.exceptionDetails)}`);
    }
    return res.result?.value;
  }

  close() {
    try {
      this.ws.close();
    } catch {}
  }
}

async function run() {
  console.log('=== 1. PARSER UNIT TESTS (COLLIDING PREFIXES & SCORE FORMATS) ===');
  const sem1Headers = [
    'Admission No',
    'Student Name',
    'FHC 111 Primary Health (3u)',
    'FHC 112 Maternal Care (3u)',
    'FHC 113 Child Health (2u)',
    'FHC 114 Nutrition (2u)',
    'Introduction to Anatomy (3u)',
    'Introduction to Physiology (3u)',
    'Community Health I (2u)',
    'Clinical Practice I (2u)',
  ];
  const sem1Broadsheet = [
    sem1Headers.join('\t'),
    ['FHC/2025/001', 'Abdulsalam Sofiat Eniola', '78/100', '28/50', '82', '74', '69', '88 (A)', '91%', '77'].join('\t'),
    ['FHC/2025/002', 'Okafor Chinedu Emeka', '65', '24+44', '71', '68', '75', '80', '73', '66'].join('\t'),
  ].join('\n');

  const parsed1 = parseClassBroadsheetMatrix(sem1Broadsheet, {
    sessionName: '2025/2026',
    termName: '1st Semester',
    className: 'Year 1 (100L)',
    department: 'Family Healthcare',
  });
  assertOk(!parsed1.error, `Sem 1 broadsheet error: ${parsed1.error}`);
  assert.equal(parsed1.detectedSubjects.length, 8, 'Expected 8 subjects in Sem 1');
  assert.equal(parsed1.rows.length, 16, 'Expected 16 rows (2 students x 8 courses)');
  const sofiatFhc111 = parsed1.rows.find((r) => r.admission_number === 'FHC/2025/001' && r.subject_code === 'FHC 111');
  assertOk(sofiatFhc111 && sofiatFhc111.total_score === '78', `Expected 78/100 -> 78, got ${JSON.stringify(sofiatFhc111)}`);
  const sofiatFhc112 = parsed1.rows.find((r) => r.admission_number === 'FHC/2025/001' && r.subject_code === 'FHC 112');
  assertOk(sofiatFhc112 && sofiatFhc112.ca_score === '28' && sofiatFhc112.exam_score === '50', `Expected 28/50 -> CA 28 Exam 50`);
  const introAnat = parsed1.rows.find((r) => r.subject_name === 'Introduction to Anatomy');
  const introPhys = parsed1.rows.find((r) => r.subject_name === 'Introduction to Physiology');
  assert.equal(introAnat?.subject_code, '', 'Plain title Introduction to Anatomy must not generate colliding 5-letter code');
  assert.equal(introPhys?.subject_code, '', 'Plain title Introduction to Physiology must not generate colliding 5-letter code');

  const sem2Headers = [
    'Admission No',
    'Student Name',
    'FHC 121 Reproductive Health (3u)',
    'FHC 122 Epidemiology (3u)',
    'FHC 123 Immunization (2u)',
    'FHC 124 Environmental Health (2u)',
    'FHC 125 Health Education (2u)',
    'FHC 126 Medical Ethics (2u)',
    'Introduction to Pharmacology (3u)',
    'Introduction to Microbiology (3u)',
    'Community Health II (2u)',
    'Community Health III (2u)',
    'Clinical Practice II (2u)',
    'Health Statistics (2u)',
    'Biochemistry (3u)',
  ];
  const sem2Broadsheet = [
    sem2Headers.join('\t'),
    ['FHC/2025/001', 'Abdulsalam Sofiat Eniola', '81', '76', '84', '79', '88', '90', '72', '75', '83', '86', '78', '80', '85'].join('\t'),
    ['FHC/2025/002', 'Okafor Chinedu Emeka', '70', '68', '74', '71', '76', '79', '66', '69', '72', '75', '73', '67', '71'].join('\t'),
  ].join('\n');

  const parsed2 = parseClassBroadsheetMatrix(sem2Broadsheet, {
    sessionName: '2025/2026',
    termName: '2nd Semester',
    className: 'Year 1 (100L)',
    department: 'Family Healthcare',
  });
  assertOk(!parsed2.error, `Sem 2 broadsheet error: ${parsed2.error}`);
  assert.equal(parsed2.detectedSubjects.length, 13, 'Expected 13 subjects in Sem 2');
  assert.equal(parsed2.rows.length, 26, 'Expected 26 rows (2 students x 13 courses)');

  // Header-aware CSV with student_name column
  const csvWithStudentName = [
    'admission_number,student_name,session_name,term_name,class_name,subject_code,subject_name,credit_units,ca_score,exam_score,total_score',
    'FHC/2025/001,Sofiat Abdulsalam,2025/2026,1st Semester,Year 1 (100L),FHC 115,First Aid Basics,2,25,55,80',
    'FHC/2025/001,Sofiat Abdulsalam,2025/2026,1st Semester,Year 1 (100L),,Introduction to Nursing,2,24,52,76',
  ].join('\n');
  const parsedCsv = parseLongBulkResultsCsv(csvWithStudentName);
  assertOk(!parsedCsv.error && parsedCsv.rows.length === 2, `CSV parse failed: ${parsedCsv.error}`);
  assert.equal(parsedCsv.rows[0].subject_code, 'FHC 115');
  assert.equal(parsedCsv.rows[1].subject_name, 'Introduction to Nursing');
  console.log('✓ Parser unit assertions passed (8 + 13 + 2 courses, 0 collisions)');

  // Prepare isolated tmpDir sandbox (NO .env, RENDER=1, fresh SQLite)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bursariq-e2e-20c-'));
  const root = process.cwd();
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
      JWT_SECRET: 'test-20courses-auth-e2e-secret-2026',
      NODE_ENV: 'development',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let serverLog = '';
  serverProc.stdout.on('data', (d) => (serverLog += d.toString()));
  serverProc.stderr.on('data', (d) => (serverLog += d.toString()));

  let chromeProc: ReturnType<typeof spawn> | null = null;
  let cdp: CdpClient | null = null;

  try {
    await waitForHealth();
    console.log(`✓ Isolated sandbox server running on ${BASE}`);

    console.log('=== 2. REGISTER SCHOOL & ENROLL 2 STUDENTS ===');
    const reg = await apiJson('/api/v1/auth/register-school', {
      method: 'POST',
      body: {
        schoolName: 'Family Healthcare College',
        schoolType: 'Polytechnic / College of Health',
        state: 'Lagos',
        lga: 'Ikeja',
        address: '10 Health Crescent, Ikeja',
        phone: '08030001122',
        email: 'info@fhc.edu.ng',
        ownerName: 'Dr. Tunde Balogun',
        ownerEmail: 'provost@fhc.edu.ng',
        password: 'Password123!',
        question1: 'What is your favorite city?',
        answer1: 'Lagos',
        question2: 'What is your school mascot?',
        answer2: 'Caduceus',
      },
    });
    assert.equal(reg.status, 201, `Register school failed: ${JSON.stringify(reg.data)}`);
    const adminToken = reg.data.token;
    const schoolId = reg.data.school.id;

    // Create Year 1 (100L) class
    const clsRes = await apiJson('/api/v1/school/classes', {
      method: 'POST',
      token: adminToken,
      schoolId,
      body: { name: 'Year 1 (100L)', level: '100L', department: 'Family Healthcare' },
    });
    assertOk(clsRes.status === 200 || clsRes.status === 201, `Create class failed: ${JSON.stringify(clsRes.data)}`);
    const classId = clsRes.data.class?.id || clsRes.data.id;

    // Enroll Sofiat & Chinedu
    const stu1Res = await apiJson('/api/v1/school/students', {
      method: 'POST',
      token: adminToken,
      schoolId,
      body: {
        admission_number: 'FHC/2025/001',
        first_name: 'Sofiat',
        middle_name: 'Eniola',
        last_name: 'Abdulsalam',
        gender: 'Female',
        class_id: classId,
      },
    });
    assertOk(stu1Res.status === 200 || stu1Res.status === 201, `Enroll stu1 failed: ${JSON.stringify(stu1Res.data)}`);
    const stu1Id = stu1Res.data.student?.id || stu1Res.data.id;

    const stu2Res = await apiJson('/api/v1/school/students', {
      method: 'POST',
      token: adminToken,
      schoolId,
      body: {
        admission_number: 'FHC/2025/002',
        first_name: 'Chinedu',
        last_name: 'Okafor',
        gender: 'Male',
        class_id: classId,
      },
    });
    assertOk(stu2Res.status === 200 || stu2Res.status === 201, `Enroll stu2 failed: ${JSON.stringify(stu2Res.data)}`);

    console.log('=== 3. BULK UPLOAD 8 COURSES (1ST SEM) + 13 COURSES (2ND SEM) + 2 MORE IN 1ST SEM = 23 COURSES ===');
    const toPayload = (rows: typeof parsed1.rows) =>
      rows.map((r) => ({
        admission_number: r.admission_number,
        student_name: r.student_name,
        session_name: r.session_name,
        term_name: r.term_name,
        class_name: r.class_name,
        department: r.department,
        subject_code: r.subject_code,
        subject_name: r.subject_name,
        credit_units: Number(r.credit_units) || 2,
        ca_score: r.ca_score ? Number(r.ca_score) : null,
        exam_score: r.exam_score ? Number(r.exam_score) : null,
        total_score: r.total_score ? Number(r.total_score) : null,
      }));

    // Preview + Import 1st Semester (8 courses)
    const prev1 = await apiJson('/api/v1/school/historical-backlog/preview', {
      method: 'POST',
      token: adminToken,
      schoolId,
      body: { rows: toPayload(parsed1.rows) },
    });
    assert.equal(prev1.status, 200, `Preview 1 failed: ${JSON.stringify(prev1.data)}`);
    assert.equal(prev1.data.summary.valid_rows, 16, 'Expected 16 valid rows in Sem 1');
    assert.equal(prev1.data.summary.unique_subjects, 8, 'Expected 8 unique subjects in Sem 1 preview');

    const imp1 = await apiJson('/api/v1/school/historical-backlog/import', {
      method: 'POST',
      token: adminToken,
      schoolId,
      body: { rows: toPayload(parsed1.rows), publish_scores: true, auto_generate_reports: true },
    });
    assertOk(imp1.status === 200 || imp1.status === 201, `Import 1 failed: ${JSON.stringify(imp1.data)}`);
    assert.equal(imp1.data.summary.scoresSaved, 16, 'Expected 16 imported scores for Sem 1');

    // Preview + Import 2nd Semester (13 courses)
    const prev2 = await apiJson('/api/v1/school/historical-backlog/preview', {
      method: 'POST',
      token: adminToken,
      schoolId,
      body: { rows: toPayload(parsed2.rows) },
    });
    assert.equal(prev2.status, 200, `Preview 2 failed: ${JSON.stringify(prev2.data)}`);
    assert.equal(prev2.data.summary.valid_rows, 26, 'Expected 26 valid rows in Sem 2');
    assert.equal(prev2.data.summary.unique_subjects, 13, 'Expected 13 unique subjects in Sem 2 preview');

    const imp2 = await apiJson('/api/v1/school/historical-backlog/import', {
      method: 'POST',
      token: adminToken,
      schoolId,
      body: { rows: toPayload(parsed2.rows), publish_scores: true, auto_generate_reports: true },
    });
    assertOk(imp2.status === 200 || imp2.status === 201, `Import 2 failed: ${JSON.stringify(imp2.data)}`);
    assert.equal(imp2.data.summary.scoresSaved, 26, 'Expected 26 imported scores for Sem 2');

    // Incremental batch: upload 2 MORE courses into 1st Semester AFTER 1st Semester report card already existed
    const imp1Extra = await apiJson('/api/v1/school/historical-backlog/import', {
      method: 'POST',
      token: adminToken,
      schoolId,
      body: { rows: toPayload(parsedCsv.rows), publish_scores: true, auto_generate_reports: false },
    });
    assertOk(imp1Extra.status === 200 || imp1Extra.status === 201, `Import extra failed: ${JSON.stringify(imp1Extra.data)}`);
    assert.equal(imp1Extra.data.summary.scoresSaved, 2, 'Expected 2 incremental scores in Sem 1');

    console.log('=== 4. TEST STUDENT & PARENT PORTAL LOGIN SECURITY ===');
    // 4a. Admission-number-only (missing name) -> 400
    const noNameRes = await apiJson('/api/v1/public/portal/admission-login', {
      method: 'POST',
      body: { admission_number: 'FHC/2025/001', portal_type: 'STUDENT' },
    });
    assert.equal(noNameRes.status, 400, `Expected 400 for missing name, got ${noNameRes.status}`);
    assert.equal(noNameRes.data.error, 'MISSING_STUDENT_NAME');

    // 4b. Impostor classmate (Sofiat's admission number + Chinedu's name) -> 401 generic
    const wrongPersonRes = await apiJson('/api/v1/public/portal/admission-login', {
      method: 'POST',
      body: { admission_number: 'FHC/2025/001', first_name: 'Chinedu', last_name: 'Okafor', portal_type: 'STUDENT' },
    });
    assert.equal(wrongPersonRes.status, 401, `Expected 401 for wrong person, got ${wrongPersonRes.status}`);
    assert.equal(wrongPersonRes.data.error, 'INVALID_STUDENT_CREDENTIALS');

    // 4c. Duplicate token trick ("Sofiat" + "Sofiat") -> 401 generic
    const dupTokenRes = await apiJson('/api/v1/public/portal/admission-login', {
      method: 'POST',
      body: { admission_number: 'FHC/2025/001', first_name: 'Sofiat', last_name: 'Sofiat', portal_type: 'STUDENT' },
    });
    assert.equal(dupTokenRes.status, 401, `Expected 401 for duplicate token, got ${dupTokenRes.status}`);

    // 4d. Non-existent admission number -> EXACT same generic error (anti-enumeration)
    const missingAdmRes = await apiJson('/api/v1/public/portal/admission-login', {
      method: 'POST',
      body: { admission_number: 'FHC/9999/999', first_name: 'Sofiat', last_name: 'Abdulsalam', portal_type: 'STUDENT' },
    });
    assert.equal(missingAdmRes.status, 401);
    assert.equal(missingAdmRes.data.error, wrongPersonRes.data.error);
    assert.equal(missingAdmRes.data.message, wrongPersonRes.data.message);

    // 4e. Reversed order ("Abdulsalam" + "Sofiat") -> 200 OK
    const reversedRes = await apiJson('/api/v1/public/portal/admission-login', {
      method: 'POST',
      body: { admission_number: 'FHC/2025/001', first_name: 'Abdulsalam', last_name: 'Sofiat', portal_type: 'STUDENT' },
    });
    assert.equal(reversedRes.status, 200, `Reversed name login failed: ${JSON.stringify(reversedRes.data)}`);

    // 4f. Normal login ("Sofiat" + "Abdulsalam") -> 200 OK
    const okLogin = await apiJson('/api/v1/public/portal/admission-login', {
      method: 'POST',
      body: { admission_number: 'FHC/2025/001', first_name: 'Sofiat', last_name: 'Abdulsalam', portal_type: 'STUDENT' },
    });
    assert.equal(okLogin.status, 200, `Valid login failed: ${JSON.stringify(okLogin.data)}`);
    const studentToken = okLogin.data.token;

    console.log('=== 5. VERIFY ALL 23 COURSES ON STUDENT DASHBOARD & REPORT CARDS ===');
    const dash = await apiJson('/api/v1/portal/student/dashboard', {
      token: studentToken,
      schoolId,
    });
    assert.equal(dash.status, 200, `Dashboard failed: ${JSON.stringify(dash.data)}`);
    assert.equal(dash.data.results.length, 23, `Expected 23 published courses on student portal, got ${dash.data.results.length}`);
    assertOk(!('portal_pin_hash' in dash.data.student), 'portal_pin_hash leaked in student dashboard!');
    assertOk(!('portal_pin_salt' in dash.data.student), 'portal_pin_salt leaked in student dashboard!');

    const rcSem1 = (dash.data.reportCards || []).find((r: any) => /1st/i.test(r.term_name || ''));
    const rcSem2 = (dash.data.reportCards || []).find((r: any) => /2nd/i.test(r.term_name || ''));
    assertOk(rcSem1, 'Expected 1st Semester report card');
    assertOk(rcSem2, 'Expected 2nd Semester report card');
    assert.equal(rcSem1.breakdown.subjects.length, 10, `Expected 10 courses in 1st Sem report card (auto-recompiled!), got ${rcSem1.breakdown.subjects.length}`);
    assert.equal(rcSem2.breakdown.subjects.length, 13, `Expected 13 courses in 2nd Sem report card, got ${rcSem2.breakdown.subjects.length}`);

    const src = (dash.data.sessionReportCards || [])[0];
    assertOk(src, 'Expected Full-Session Cumulative report card');
    assert.equal(src.breakdown.subjects.length, 23, `Expected 23 courses in Full-Session Cumulative report card, got ${src.breakdown.subjects.length}`);
    console.log('✓ Student dashboard (23/23), Sem 1 RC (10/10 auto-refreshed), Sem 2 RC (13/13), Session RC (23/23) all verified!');

    console.log('=== 6. VERIFY PERSONAL SECRET PORTAL PIN & ADMIN RESET ===');
    const setPinRes = await apiJson('/api/v1/portal/student/portal-pin', {
      method: 'POST',
      token: studentToken,
      schoolId,
      body: { pin: '258046' },
    });
    assert.equal(setPinRes.status, 200, `Set PIN failed: ${JSON.stringify(setPinRes.data)}`);
    assert.equal(setPinRes.data.has_portal_pin, true);

    // Verify PIN hash/salt NEVER leaked in admin student list or detail
    const adminStuList = await apiJson('/api/v1/school/students', { token: adminToken, schoolId });
    const sofiatRow = adminStuList.data.students.find((s: any) => s.id === stu1Id);
    assertOk(sofiatRow && sofiatRow.has_portal_pin === true, 'Admin student list must expose has_portal_pin: true');
    assertOk(!('portal_pin_hash' in sofiatRow) && !('portal_pin_salt' in sofiatRow), 'PIN hash/salt leaked in student list!');

    // Classmate knows AdmNo + First + Last Name, tries WITHOUT PIN (Student AND Parent tabs!)
    const noPinStu = await apiJson('/api/v1/public/portal/admission-login', {
      method: 'POST',
      body: { admission_number: 'FHC/2025/001', first_name: 'Sofiat', last_name: 'Abdulsalam', portal_type: 'STUDENT' },
    });
    assert.equal(noPinStu.status, 401);
    assert.equal(noPinStu.data.error, 'PORTAL_PIN_REQUIRED');
    assert.equal(noPinStu.data.pinRequired, true);

    const noPinParent = await apiJson('/api/v1/public/portal/admission-login', {
      method: 'POST',
      body: { admission_number: 'FHC/2025/001', first_name: 'Sofiat', last_name: 'Abdulsalam', portal_type: 'PARENT' },
    });
    assert.equal(noPinParent.status, 401, 'Parent tab must NOT bypass student PIN!');
    assert.equal(noPinParent.data.error, 'PORTAL_PIN_REQUIRED');

    // Wrong PIN -> 401 INVALID_PORTAL_PIN
    const wrongPinRes = await apiJson('/api/v1/public/portal/admission-login', {
      method: 'POST',
      body: { admission_number: 'FHC/2025/001', first_name: 'Sofiat', last_name: 'Abdulsalam', portal_pin: '111111', portal_type: 'STUDENT' },
    });
    assert.equal(wrongPinRes.status, 401);
    assert.equal(wrongPinRes.data.error, 'INVALID_PORTAL_PIN');

    // Correct PIN -> 200 OK
    const goodPinRes = await apiJson('/api/v1/public/portal/admission-login', {
      method: 'POST',
      body: { admission_number: 'FHC/2025/001', first_name: 'Sofiat', last_name: 'Abdulsalam', portal_pin: '258046', portal_type: 'STUDENT' },
    });
    assert.equal(goodPinRes.status, 200, `Login with valid PIN failed: ${JSON.stringify(goodPinRes.data)}`);

    // Admin resets PIN -> student can sign in without PIN again
    const resetPinRes = await apiJson(`/api/v1/school/students/${stu1Id}/reset-portal-pin`, {
      method: 'POST',
      token: adminToken,
      schoolId,
    });
    assert.equal(resetPinRes.status, 200, `Admin reset PIN failed: ${JSON.stringify(resetPinRes.data)}`);

    const postResetLogin = await apiJson('/api/v1/public/portal/admission-login', {
      method: 'POST',
      body: { admission_number: 'FHC/2025/001', first_name: 'Sofiat', last_name: 'Abdulsalam', portal_type: 'STUDENT' },
    });
    assert.equal(postResetLogin.status, 200, `Post-reset login failed: ${JSON.stringify(postResetLogin.data)}`);
    console.log('✓ Personal Portal PIN + Parent-tab protection + Admin Reset PIN all verified!');

    console.log('=== 7. HEADLESS CHROMIUM BROWSER E2E (DESKTOP 1440 & MOBILE 360) ===');
    const cdpPort = 9343;
    const chromeUserData = path.join(tmpDir, 'chrome-profile');
    chromeProc = spawn(
      CHROME_BIN,
      [
        '--headless=new',
        '--no-sandbox',
        '--disable-gpu',
        '--disable-dev-shm-usage',
        `--remote-debugging-port=${cdpPort}`,
        `--user-data-dir=${chromeUserData}`,
        '--window-size=1440,900',
        'about:blank',
      ],
      { stdio: 'ignore' }
    );
    let wsUrl = '';
    for (let i = 0; i < 40; i++) {
      try {
        const targets = (await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json()) as any[];
        const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
        if (page) {
          wsUrl = page.webSocketDebuggerUrl;
          break;
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 250));
    }
    assertOk(wsUrl, 'Failed to attach to headless Chromium');
    cdp = new CdpClient();
    await cdp.connect(wsUrl);
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await cdp.send('Page.navigate', { url: `${BASE}/` });
    await new Promise((r) => setTimeout(r, 1500));

    // Click "Student" button on LoginForm
    const clickedStudent = await cdp.eval(`(() => {
      const btn = Array.from(document.querySelectorAll('button')).find(b => b.textContent?.trim() === 'Student');
      if (!btn) return false;
      btn.click();
      return true;
    })()`);
    assertOk(clickedStudent, 'Could not click Student tab on LoginForm');
    await new Promise((r) => setTimeout(r, 400));

    // Verify First Name, Surname, and Personal Portal PIN inputs exist on LoginForm
    const formCheck = await cdp.eval(`(() => {
      const bodyText = document.body.innerText;
      return {
        hasFirst: bodyText.includes('First Name'),
        hasSurname: bodyText.includes('Surname'),
        hasPin: bodyText.includes('Personal Portal PIN'),
        overflow: document.documentElement.scrollWidth > window.innerWidth + 2,
      };
    })()`);
    assertOk(formCheck.hasFirst && formCheck.hasSurname && formCheck.hasPin, `Missing login fields: ${JSON.stringify(formCheck)}`);
    assertOk(!formCheck.overflow, 'Desktop LoginForm has horizontal overflow!');

    // Check Mobile 360x780 LoginForm layout
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 360, height: 780, deviceScaleFactor: 2, mobile: true });
    await new Promise((r) => setTimeout(r, 300));
    const mobileOverflow = await cdp.eval(`document.documentElement.scrollWidth > window.innerWidth + 2`);
    assertOk(!mobileOverflow, 'Mobile 360px LoginForm has horizontal overflow!');

    // Switch back to Desktop 1440x900 and sign in as Sofiat Abdulsalam
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await new Promise((r) => setTimeout(r, 200));

    await cdp.eval(`(() => {
      const setInput = (selector, val) => {
        const el = document.querySelector(selector);
        if (!el) throw new Error('Missing input: ' + selector);
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        setter.call(el, val);
        el.dispatchEvent(new Event('input', { bubbles: true }));
      };
      setInput('input[placeholder*="ADM-2025-001"]', 'FHC/2025/001');
      setInput('input[autocomplete="given-name"]', 'Sofiat');
      setInput('input[autocomplete="family-name"]', 'Abdulsalam');
      const submitBtn = Array.from(document.querySelectorAll('button[type="submit"]'))[0];
      submitBtn.click();
    })()`);

    await new Promise((r) => setTimeout(r, 2000));

    // Verify we landed in Student Portal & check My Results shows 23 published courses
    const portalLoaded = await cdp.eval(`(() => {
      const btn = Array.from(document.querySelectorAll('button')).find(b => /My Results/i.test(b.textContent || ''));
      if (btn) btn.click();
      return Boolean(btn);
    })()`);
    assertOk(portalLoaded, 'Student Portal did not load after verified login');
    await new Promise((r) => setTimeout(r, 700));

    const resultsUi = await cdp.eval(`(() => {
      const text = document.body.innerText;
      const rows = document.querySelectorAll('tbody tr').length;
      return { has23Count: /23 published/i.test(text), rows };
    })()`);
    assertOk(resultsUi.has23Count && resultsUi.rows === 23, `Expected 23 rows in Student Results UI, got ${JSON.stringify(resultsUi)}`);

    // Switch to My Profile and set Personal Portal PIN via UI
    await cdp.eval(`(() => {
      const btn = Array.from(document.querySelectorAll('button')).find(b => /My Profile/i.test(b.textContent || ''));
      if (btn) btn.click();
    })()`);
    await new Promise((r) => setTimeout(r, 400));

    await cdp.eval(`(() => {
      const setInput = (el, val) => {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        setter.call(el, val);
        el.dispatchEvent(new Event('input', { bubbles: true }));
      };
      const pinInputs = Array.from(document.querySelectorAll('input[inputmode="numeric"]'));
      if (pinInputs.length < 2) throw new Error('PIN inputs not found on Profile tab');
      setInput(pinInputs[0], '4829');
      setInput(pinInputs[1], '4829');
      const saveBtn = Array.from(document.querySelectorAll('button[type="submit"]')).find(b => /Enable Personal PIN/i.test(b.textContent || ''));
      if (!saveBtn) throw new Error('Enable Personal PIN button not found');
      saveBtn.click();
    })()`);
    await new Promise((r) => setTimeout(r, 900));

    const pinProtectedUi = await cdp.eval(`document.body.innerText.includes('PIN Protected')`);
    assertOk(pinProtectedUi, 'Profile UI did not update to PIN Protected after saving PIN');

    assert.equal(cdp.pageErrors.length, 0, `Browser pageErrors: ${cdp.pageErrors.join('; ')}`);
    assert.equal(cdp.consoleErrors.length, 0, `Browser consoleErrors: ${cdp.consoleErrors.join('; ')}`);
    assert.equal(cdp.server5xx.length, 0, `Browser 5xx responses: ${cdp.server5xx.join('; ')}`);

    console.log('✓ Headless Chromium Desktop & Mobile E2E passed with 0 page/console/5xx errors!');
    console.log('\nALL E2E TESTS PASSED SUCCESSFULLY!');
  } catch (err) {
    console.error('TEST FAILED:', err);
    if (serverLog) console.error('--- Server Logs Tail ---\n' + serverLog.slice(-1500));
    process.exitCode = 1;
  } finally {
    if (cdp) cdp.close();
    if (chromeProc) chromeProc.kill('SIGKILL');
    serverProc.kill('SIGKILL');
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {}
  }
}

run();
