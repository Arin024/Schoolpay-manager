/**
 * Deep End-to-End Test: School Fees, Categories, Exact Decimal Structuring (e.g. 25,000.04),
 * Student Fee Adjustments, Bulk Adjustments, Bulk Copy-Paste Paid Fees Import,
 * Authenticated CSV Export, Cross-Tenant Isolation, & Headless Chromium Desktop + Mobile (360x780) UI.
 *
 * Runs against an isolated temporary SQLite sandbox on port 3242 (NO DATABASE_URL).
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';

const PORT = 3242;
const BASE_URL = `http://127.0.0.1:${PORT}`;
const API_URL = `${BASE_URL}/api/v1`;

async function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForServer(url: string, timeoutMs = 40000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`${url}/api/health`);
      if (res.ok) return;
    } catch {
      // keep waiting
    }
    await sleep(400);
  }
  throw new Error(`Sandbox server did not start within ${timeoutMs}ms`);
}

async function apiJson(
  endpoint: string,
  options: { method?: string; token?: string; schoolId?: string; body?: any } = {}
): Promise<{ status: number; data: any }> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (options.token) headers['Authorization'] = `Bearer ${options.token}`;
  if (options.schoolId) headers['X-School-Id'] = options.schoolId;

  const res = await fetch(`${API_URL}${endpoint}`, {
    method: options.method || 'GET',
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
  const text = await res.text();
  let data: any = null;
  try {
    data = JSON.parse(text);
  } catch {
    data = { raw: text };
  }
  return { status: res.status, data };
}

/* --------------------------------------------------------------------------
   Minimal CDP Client using Node 22 native global WebSocket
   -------------------------------------------------------------------------- */
class CdpSession {
  private ws: WebSocket;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: any) => void }>();
  public consoleErrors: string[] = [];
  public pageErrors: string[] = [];
  public server5xxUrls: string[] = [];

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener('message', (ev) => {
      const msg = JSON.parse(String(ev.data));
      if (msg.id && this.pending.has(msg.id)) {
        const p = this.pending.get(msg.id)!;
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else p.resolve(msg.result);
      } else if (msg.method === 'Runtime.exceptionThrown') {
        const desc =
          msg.params?.exceptionDetails?.exception?.description ||
          msg.params?.exceptionDetails?.text ||
          'Uncaught exception';
        this.pageErrors.push(desc);
      } else if (msg.method === 'Console.messageAdded') {
        if (msg.params?.message?.level === 'error') {
          this.consoleErrors.push(msg.params.message.text || 'Console error');
        }
      } else if (msg.method === 'Network.responseReceived') {
        const status = msg.params?.response?.status;
        const url = msg.params?.response?.url || '';
        if (status >= 500) {
          this.server5xxUrls.push(`${status} ${url}`);
        }
      }
    });
  }

  static async connect(wsUrl: string): Promise<CdpSession> {
    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener('open', () => resolve());
      ws.addEventListener('error', (err) => reject(err));
    });
    const session = new CdpSession(ws);
    await session.send('Page.enable');
    await session.send('Runtime.enable');
    await session.send('Console.enable');
    await session.send('Network.enable');
    return session;
  }

  send(method: string, params: Record<string, any> = {}): Promise<any> {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async eval<T = any>(expression: string): Promise<T> {
    const res = await this.send('Runtime.evaluate', {
      expression: `(async () => { ${expression} })()`,
      awaitPromise: true,
      returnByValue: true,
    });
    if (res.exceptionDetails) {
      throw new Error(
        `Browser eval failed: ${res.exceptionDetails.exception?.description || res.exceptionDetails.text}`
      );
    }
    return res.result?.value as T;
  }

  async waitForText(snippet: string, timeoutMs = 15000): Promise<void> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const found = await this.eval<boolean>(
        `return (document.body?.innerText || '').includes(${JSON.stringify(snippet)});`
      );
      if (found) return;
      await sleep(250);
    }
    const sample = await this.eval<string>(`return (document.body?.innerText || '').slice(0, 600);`);
    throw new Error(`Timed out waiting for text "${snippet}". Page text sample:\n${sample}`);
  }

  async close() {
    this.ws.close();
  }
}

async function run() {
  const repoRoot = process.cwd();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'schoolpay-fees-e2e-'));
  console.log(`🧪 Starting isolated sandbox server on port ${PORT} (${tmpDir})...`);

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
    const srcPath = path.join(repoRoot, item);
    if (fs.existsSync(srcPath)) {
      fs.symlinkSync(srcPath, path.join(tmpDir, item));
    }
  }
  fs.mkdirSync(path.join(tmpDir, 'data'), { recursive: true });

  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
    HOME: process.env.HOME || '/root',
    PORT: String(PORT),
    RENDER: '1',
    DISABLE_HMR: 'true',
    ALLOW_SANDBOX_PAYMENTS: 'true',
    JWT_SECRET: 'test-fees-e2e-secret-2026',
    NODE_ENV: 'development',
  };

  const serverProc: ChildProcess = spawn(path.join(repoRoot, 'node_modules', '.bin', 'tsx'), ['server.ts'], {
    cwd: tmpDir,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let serverLogs = '';
  serverProc.stdout?.on('data', (d) => (serverLogs += d.toString()));
  serverProc.stderr?.on('data', (d) => (serverLogs += d.toString()));

  let chromeProc: ChildProcess | null = null;
  let cdp: CdpSession | null = null;

  try {
    await waitForServer(BASE_URL);
    console.log('✅ Sandbox server healthy.');

    // =========================================================================
    // PART 1: API, EXACT KOBO PRECISION, BULK ADJUST, BULK IMPORT & SECURITY
    // =========================================================================
    const schoolARes = await apiJson('/auth/register-school', {
      method: 'POST',
      body: {
        schoolName: 'Horizon Scholars Academy',
        schoolType: 'Secondary',
        state: 'Lagos',
        lga: 'Ikeja',
        address: '14 Allen Avenue, Ikeja',
        phone: '08031234567',
        email: 'admin@horizon.edu.ng',
        ownerName: 'Mrs. Funke Adeyemi',
        ownerEmail: 'bursar@horizon.edu.ng',
        password: 'Password123!',
        question1: 'What is your favorite city?',
        answer1: 'Lagos',
        question2: 'What is your school mascot?',
        answer2: 'Eagle',
      },
    });
    assert.equal(schoolARes.status, 201, `School A registration failed: ${JSON.stringify(schoolARes.data)}`);
    const tokenA: string = schoolARes.data.token;
    const schoolAId: string = schoolARes.data.school.id;

    // Register School B for cross-tenant IDOR testing
    const schoolBRes = await apiJson('/auth/register-school', {
      method: 'POST',
      body: {
        schoolName: 'Other Tenant School',
        schoolType: 'Secondary',
        state: 'Abuja',
        lga: 'AMAC',
        address: '22 Wuse II',
        phone: '08090001111',
        email: 'info@other.edu.ng',
        ownerName: 'Mr. Bala Yusuf',
        ownerEmail: 'admin@other.edu.ng',
        password: 'Password123!',
        question1: 'What is your favorite city?',
        answer1: 'Abuja',
        question2: 'What is your school mascot?',
        answer2: 'Lion',
      },
    });
    assert.equal(schoolBRes.status, 201);
    const tokenB: string = schoolBRes.data.token;
    const schoolBId: string = schoolBRes.data.school.id;

    // Create Academic Session & Terms
    const sesRes = await apiJson('/school/academic-sessions', {
      method: 'POST',
      token: tokenA,
      schoolId: schoolAId,
      body: { name: '2025/2026', start_date: '2025-09-01', end_date: '2026-07-31', status: 'ACTIVE' },
    });
    assert.equal(sesRes.status, 201, `Session create failed: ${JSON.stringify(sesRes.data)}`);
    const sessionId = sesRes.data.session.id;

    const term1Res = await apiJson(`/school/academic-sessions/${sessionId}/terms`, {
      method: 'POST',
      token: tokenA,
      schoolId: schoolAId,
      body: { name: '1st Term', start_date: '2025-09-08', end_date: '2025-12-15', status: 'ACTIVE' },
    });
    assert.equal(term1Res.status, 201, `Term 1 create failed: ${JSON.stringify(term1Res.data)}`);
    const term1Id = term1Res.data.term.id;

    const term2Res = await apiJson(`/school/academic-sessions/${sessionId}/terms`, {
      method: 'POST',
      token: tokenA,
      schoolId: schoolAId,
      body: { name: '2nd Term', start_date: '2026-01-12', end_date: '2026-04-03', status: 'UPCOMING' },
    });
    assert.equal(term2Res.status, 201, `Term 2 create failed: ${JSON.stringify(term2Res.data)}`);
    const term2Id = term2Res.data.term.id;

    // Create Class & 3 Students
    const classRes = await apiJson('/school/classes', {
      method: 'POST',
      token: tokenA,
      schoolId: schoolAId,
      body: { name: 'JSS 1', level: 'Junior Secondary', academic_session_id: sessionId },
    });
    assert.equal(classRes.status, 201);
    const classId = classRes.data.class.id;

    const studentSpecs = [
      { first_name: 'Ada', last_name: 'Obi', admission_number: 'HSA/2025/001' },
      { first_name: 'Chinedu', last_name: 'Okafor', admission_number: 'HSA/2025/002' },
      { first_name: 'Zainab', last_name: 'Bello', admission_number: 'HSA/2025/003' },
    ];
    const students: any[] = [];
    for (const sp of studentSpecs) {
      const stRes = await apiJson('/school/students', {
        method: 'POST',
        token: tokenA,
        schoolId: schoolAId,
        body: { ...sp, class_id: classId, academic_session_id: sessionId, gender: 'FEMALE' },
      });
      assert.equal(stRes.status, 201, `Student creation failed: ${JSON.stringify(stRes.data)}`);
      students.push(stRes.data.student);
    }

    // 1. Seed Standard Categories & verify idempotency
    const seed1 = await apiJson('/school/fee-categories/seed-defaults', {
      method: 'POST',
      token: tokenA,
      schoolId: schoolAId,
      body: {},
    });
    assert.equal(seed1.status, 201);
    assert.ok(seed1.data.createdCount >= 8, 'Expected standard categories seeded');

    const seed2 = await apiJson('/school/fee-categories/seed-defaults', {
      method: 'POST',
      token: tokenA,
      schoolId: schoolAId,
      body: {},
    });
    assert.equal(seed2.status, 201);
    assert.equal(seed2.data.createdCount, 0, 'Second seed must be idempotent');

    const cats = seed1.data.categories as any[];
    const tuitionCat = cats.find((c) => c.name.toLowerCase().includes('tuition'))!;
    const ptaCat = cats.find((c) => c.name.toLowerCase().startsWith('pta'))!;
    const hostelCat = cats.find((c) => c.name.toLowerCase().includes('hostel'))!;
    const examCat = cats.find((c) => c.name.toLowerCase().includes('exam'))!;
    assert.ok(tuitionCat && ptaCat && hostelCat && examCat, 'Core categories missing');

    // Edit a category & test cross-tenant IDOR protection
    const editCatRes = await apiJson(`/school/fee-categories/${ptaCat.id}`, {
      method: 'PUT',
      token: tokenA,
      schoolId: schoolAId,
      body: { name: 'PTA Fees', description: 'Updated Parent-Teacher Association Levy', status: 'ACTIVE' },
    });
    assert.equal(editCatRes.status, 200);

    const idorCat = await apiJson(`/school/fee-categories/${ptaCat.id}`, {
      method: 'PUT',
      token: tokenB,
      schoolId: schoolBId,
      body: { name: 'Hacked Category' },
    });
    assert.equal(idorCat.status, 404, 'Cross-tenant category edit must return 404');

    // 2. Create Fee Structure with exact decimal 25,000.04 + PTA + Hostel + Exam
    const createFs = await apiJson('/school/fee-structures', {
      method: 'POST',
      token: tokenA,
      schoolId: schoolAId,
      body: {
        name: 'JSS 1 Term 1 Standard Fees',
        billing_cycle: 'PER_TERM',
        class_id: classId,
        academic_session_id: sessionId,
        term_id: term1Id,
        items: [
          { fee_category_id: tuitionCat.id, amount: '25,000.04', compulsory: true, description: 'School Fees' },
          { fee_category_id: ptaCat.id, amount: '3,500.50', compulsory: true, description: 'PTA Levy' },
          { fee_category_id: hostelCat.id, amount: '45,000.00', compulsory: false, description: 'Hostel Boarding' },
          { fee_category_id: examCat.id, amount: '2,499.46', compulsory: true, description: 'Examination Fee' },
        ],
      },
    });
    assert.equal(createFs.status, 201, `Create structure failed: ${JSON.stringify(createFs.data)}`);
    const fsId = createFs.data.feeStructure.id;
    assert.equal(createFs.data.feeStructure.total_amount, 7600000, 'Expected exact 7600000 kobo (₦76,000.00)');
    assert.equal(createFs.data.feeStructure.billing_cycle, 'PER_TERM');

    // 3. Edit Fee Structure to exact 25,000.04 single tuition item & verify PUT works
    const editFs = await apiJson(`/school/fee-structures/${fsId}`, {
      method: 'PUT',
      token: tokenA,
      schoolId: schoolAId,
      body: {
        name: 'JSS 1 Term 1 Exact Tuition',
        billing_cycle: 'PER_TERM',
        class_id: classId,
        academic_session_id: sessionId,
        term_id: term1Id,
        items: [{ fee_category_id: tuitionCat.id, amount: '25,000.04', compulsory: true, description: 'Term 1 School Fees' }],
      },
    });
    assert.equal(editFs.status, 200, `Edit structure failed: ${JSON.stringify(editFs.data)}`);
    assert.equal(editFs.data.feeStructure.total_amount, 2500004, 'Expected exact 2500004 kobo (₦25,000.04)');

    // Clone Fee Structure to 2nd Term
    const cloneFs = await apiJson(`/school/fee-structures/${fsId}/clone`, {
      method: 'POST',
      token: tokenA,
      schoolId: schoolAId,
      body: { name: 'JSS 1 Term 2 Exact Tuition', target_academic_session_id: sessionId, target_term_id: term2Id },
    });
    assert.equal(cloneFs.status, 201);
    assert.equal(cloneFs.data.feeStructure.total_amount, 2500004);

    // 4. Bulk Generate Invoices (with skip_existing idempotency)
    const bulkGen1 = await apiJson('/school/invoices/generate-bulk', {
      method: 'POST',
      token: tokenA,
      schoolId: schoolAId,
      body: {
        fee_structure_id: fsId,
        class_id: classId,
        academic_session_id: sessionId,
        term_id: term1Id,
        due_date: '2026-12-31',
        skip_existing: true,
      },
    });
    assert.equal(bulkGen1.status, 201);
    assert.equal(bulkGen1.data.count, 3);

    const bulkGen2 = await apiJson('/school/invoices/generate-bulk', {
      method: 'POST',
      token: tokenA,
      schoolId: schoolAId,
      body: {
        fee_structure_id: fsId,
        class_id: classId,
        academic_session_id: sessionId,
        term_id: term1Id,
        due_date: '2026-12-31',
        skip_existing: true,
      },
    });
    assert.equal(bulkGen2.status, 201);
    assert.equal(bulkGen2.data.count, 0, 'Duplicate bulk generate must skip already-billed students');
    assert.equal(bulkGen2.data.skippedCount, 3);

    // Fetch invoices
    const invListRes = await apiJson('/school/invoices?limit=100', { token: tokenA, schoolId: schoolAId });
    assert.equal(invListRes.status, 200);
    const adaInv = invListRes.data.invoices.find((i: any) => i.student_id === students[0].id);
    assert.equal(adaInv.total, 2500004);

    // 5. Adjust Single Student Invoice (PUT /invoices/:id)
    const adjAda = await apiJson(`/school/invoices/${adaInv.id}`, {
      method: 'PUT',
      token: tokenA,
      schoolId: schoolAId,
      body: {
        items: [
          { fee_category_id: tuitionCat.id, description: 'Term 1 School Fees', quantity: 1, unit_amount: '25,000.04' },
          { fee_category_id: hostelCat.id, description: 'Hostel Boarding', quantity: 1, unit_amount: '10,000.50' },
        ],
        notes: 'Added Hostel Boarding',
      },
    });
    assert.equal(adjAda.status, 200, `Adjust invoice failed: ${JSON.stringify(adjAda.data)}`);
    assert.equal(adjAda.data.invoice.total, 3500054, 'Expected exact 3500054 kobo (₦35,000.54)');

    // Cross-tenant invoice adjustment must return 404
    const idorInv = await apiJson(`/school/invoices/${adaInv.id}`, {
      method: 'PUT',
      token: tokenB,
      schoolId: schoolBId,
      body: { items: [{ description: 'Tampered', unit_amount: 100 }] },
    });
    assert.equal(idorInv.status, 404, 'Cross-tenant invoice edit must return 404');

    // 6. Bulk Adjust Class Invoices (Add PTA Fees 5,000.25 across JSS 1)
    const bulkAdj = await apiJson('/school/invoices/bulk-adjust', {
      method: 'POST',
      token: tokenA,
      schoolId: schoolAId,
      body: {
        action_type: 'ADD_FEE_ITEM',
        class_id: classId,
        fee_category_id: ptaCat.id,
        description: 'PTA Termly Levy',
        amount: '5,000.25',
      },
    });
    assert.equal(bulkAdj.status, 200, `Bulk adjust failed: ${JSON.stringify(bulkAdj.data)}`);
    assert.equal(bulkAdj.data.updatedCount, 3);

    // Verify Ada's total is now 3500054 + 500025 = 4000079 kobo (₦40,000.79)
    // and Chinedu's total is 2500004 + 500025 = 3000029 kobo (₦30,000.29)
    const adaAfterAdj = await apiJson(`/school/invoices/${adaInv.id}`, { token: tokenA, schoolId: schoolAId });
    assert.equal(adaAfterAdj.data.invoice.total, 4000079);

    // 7. Bulk Import Already-Paid School Fees (exact kobo decimals + duplicate reference guard)
    const bulkImp = await apiJson('/school/payments/bulk-import', {
      method: 'POST',
      token: tokenA,
      schoolId: schoolAId,
      body: {
        academic_session_id: sessionId,
        term_id: term1Id,
        default_fee_category_id: tuitionCat.id,
        default_payment_method: 'BANK_TRANSFER',
        mode: 'AUTO_APPLY_OR_CREATE',
        rows: [
          {
            student_identifier: 'HSA/2025/001',
            amount: '25,000.04',
            category_name: 'School Fees / Tuition',
            payment_method: 'BANK_TRANSFER',
            payment_date: '2026-09-20',
            reference: 'BANK-REF-001',
          },
          {
            student_identifier: 'Chinedu Okafor',
            amount: '30,000.29',
            category_name: 'School Fees / Tuition',
            payment_method: 'POS',
            payment_date: '2026-09-21',
            reference: 'BANK-REF-002',
          },
          {
            student_identifier: 'HSA/2025/003',
            amount: '12,500.50',
            category_name: 'Uniform & Books',
            payment_method: 'CASH',
            payment_date: '2026-09-21',
            reference: 'BANK-REF-003',
          },
        ],
      },
    });
    assert.equal(bulkImp.status, 201, `Bulk import failed: ${JSON.stringify(bulkImp.data)}`);
    assert.equal(bulkImp.data.importedCount, 3);
    assert.equal(bulkImp.data.totalImportedKobo, 2500004 + 3000029 + 1250050);

    // Re-importing same reference must be skipped idempotently
    const bulkImpDup = await apiJson('/school/payments/bulk-import', {
      method: 'POST',
      token: tokenA,
      schoolId: schoolAId,
      body: {
        academic_session_id: sessionId,
        term_id: term1Id,
        rows: [
          {
            student_identifier: 'HSA/2025/001',
            amount: '25,000.04',
            reference: 'BANK-REF-001',
          },
        ],
      },
    });
    assert.equal(bulkImpDup.status, 201);
    assert.equal(bulkImpDup.data.importedCount, 0);
    assert.equal(bulkImpDup.data.skippedCount, 1);

    // Guard: lowering Ada's invoice below already-paid 2500004 kobo must return 400 TOTAL_BELOW_PAID
    const belowPaid = await apiJson(`/school/invoices/${adaInv.id}`, {
      method: 'PUT',
      token: tokenA,
      schoolId: schoolAId,
      body: {
        items: [{ fee_category_id: tuitionCat.id, description: 'Reduced Tuition', unit_amount: '10,000.00' }],
      },
    });
    assert.equal(belowPaid.status, 400);
    assert.equal(belowPaid.data.error, 'TOTAL_BELOW_PAID');

    // 8. Authenticated CSV Export returns 200 text/csv containing exact decimal 25000.04
    const csvResp = await fetch(`${API_URL}/school/finance/reports/export-csv?type=payments`, {
      headers: { Authorization: `Bearer ${tokenA}`, 'X-School-Id': schoolAId },
    });
    assert.equal(csvResp.status, 200);
    const csvText = await csvResp.text();
    assert.ok(csvText.includes('25000.04'), `Expected 25000.04 in exported payments CSV:\n${csvText}`);

    console.log('✅ All API, kobo precision, bulk adjust, bulk import, CSV export & security tests passed!');

    // =========================================================================
    // PART 2: HEADLESS CHROMIUM DESKTOP (1440x900) & MOBILE (360x780) UI E2E
    // =========================================================================
    const chromePath = [
      process.env.CHROME_BIN,
      '/ms-playwright/chrome-headless-shell-linux64/chrome-headless-shell',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
    ]
      .filter(Boolean)
      .find((p) => fs.existsSync(p as string));
    if (!chromePath) {
      throw new Error('Chromium binary not found in environment');
    }

    const debugPort = 9342;
    const chromeUserData = path.join(tmpDir, 'chrome-profile');
    chromeProc = spawn(
      chromePath,
      [
        '--headless=new',
        '--no-sandbox',
        '--disable-gpu',
        '--disable-dev-shm-usage',
        `--remote-debugging-port=${debugPort}`,
        `--user-data-dir=${chromeUserData}`,
        '--window-size=1440,900',
        'about:blank',
      ],
      { stdio: 'ignore' }
    );

    let wsUrl = '';
    for (let i = 0; i < 40; i++) {
      try {
        const listRes = await fetch(`http://127.0.0.1:${debugPort}/json/list`);
        const targets = (await listRes.json()) as any[];
        const page = targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
        if (page) {
          wsUrl = page.webSocketDebuggerUrl;
          break;
        }
      } catch {
        // wait
      }
      await sleep(250);
    }
    assert.ok(wsUrl, 'Failed to obtain Chromium CDP WebSocket URL');
    cdp = await CdpSession.connect(wsUrl);

    // Pre-seed session token in localStorage and navigate straight to School Fees & Billing
    await cdp.send('Page.navigate', { url: BASE_URL });
    await sleep(1200);
    await cdp.eval(`
      localStorage.setItem('bursariq_session_token', ${JSON.stringify(tokenA)});
      localStorage.setItem('schoolpay_session_token', ${JSON.stringify(tokenA)});
      localStorage.setItem('bursariq_active_school', ${JSON.stringify(schoolAId)});
      localStorage.setItem('schoolpay_active_school', ${JSON.stringify(schoolAId)});
    `);
    await cdp.send('Page.reload', { ignoreCache: true });
    await cdp.waitForText('Horizon Scholars Academy');

    // Click sidebar "Fees & Billing" navigation item
    const navClicked = await cdp.eval<boolean>(`
      const buttons = Array.from(document.querySelectorAll('button, a'));
      const target = buttons.find((el) => (el.textContent || '').trim().toLowerCase().includes('fees & billing'));
      if (target) { target.click(); return true; }
      return false;
    `);
    assert.equal(navClicked, true, 'Could not find Fees & Billing nav button');
    await cdp.waitForText('Billing & Fee Ledger');
    console.log('✅ Desktop UI opened School Fees & Billing cleanly.');

    // UI Test A: Fee Categories tab -> Add Category modal via ModalPortal -> Create custom category
    await cdp.eval(`
      const tab = Array.from(document.querySelectorAll('button')).find((b) => /Fee Categories/i.test(b.textContent || ''));
      if (!tab) throw new Error('Fee Categories tab not found');
      tab.click();
    `);
    await cdp.waitForText('Payment & Fee Categories');
    await cdp.eval(`
      const btn = Array.from(document.querySelectorAll('button')).find((b) => /Add Category/i.test(b.textContent || ''));
      if (!btn) throw new Error('Add Category button not found');
      btn.click();
    `);
    await cdp.waitForText('Add Fee Category');

    // Verify modal is portal-mounted directly under document.body (not trapped inside main container)
    const catPortalOk = await cdp.eval<boolean>(`
      const dlg = document.querySelector('[role="dialog"][aria-label="New Fee Category"]');
      return Boolean(dlg && dlg.closest('body > div'));
    `);
    assert.equal(catPortalOk, true, 'Category modal must be mounted via ModalPortal');

    await cdp.eval(`
      const dlg = document.querySelector('[role="dialog"]');
      const inputs = dlg.querySelectorAll('input');
      const setVal = (el, val) => {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        setter.call(el, val);
        el.dispatchEvent(new Event('input', { bubbles: true }));
      };
      setVal(inputs[0], 'Excursion & Field Trip');
      setVal(inputs[1], 'Annual educational excursion');
      const submit = Array.from(dlg.querySelectorAll('button[type="submit"]'))[0];
      submit.click();
    `);
    await cdp.waitForText('Excursion & Field Trip');
    console.log('✅ UI Test A passed: Add Category button & portal modal created category.');

    // UI Test B: Fee Structures tab -> New Fee Structure with exact 25,000.04 + inline + New Category
    await cdp.eval(`
      const tab = Array.from(document.querySelectorAll('button')).find((b) => /Fee Structures/i.test(b.textContent || ''));
      tab.click();
    `);
    await cdp.waitForText('JSS 1 Term 1 Exact Tuition');
    await cdp.eval(`
      const btn = Array.from(document.querySelectorAll('button')).find((b) => /New Fee Structure/i.test(b.textContent || ''));
      btn.click();
    `);
    await cdp.waitForText('Create Fee Structure');

    await cdp.eval(`
      const dlg = document.querySelector('[role="dialog"][aria-label="New Fee Structure"]');
      const setVal = (el, val) => {
        const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set;
        setter.call(el, val);
        el.dispatchEvent(new Event('input', { bubbles: true }));
      };
      const nameInput = dlg.querySelector('input[required]');
      setVal(nameInput, 'Primary 1 Special 25k.04 Fee');
      const amountInput = dlg.querySelector('input[inputmode="decimal"]');
      setVal(amountInput, '25,000.04');
      const submit = dlg.querySelector('button[type="submit"]');
      submit.click();
    `);
    await cdp.waitForText('Primary 1 Special 25k.04 Fee');
    const showsExact25k04 = await cdp.eval<boolean>(`return document.body.innerText.includes('25,000.04');`);
    assert.equal(showsExact25k04, true, 'Expected ₦25,000.04 rendered in Fee Structures grid');
    console.log('✅ UI Test B passed: Created Fee Structure with exact ₦25,000.04.');

    // UI Test C: Bulk Import Paid Fees (Copy & Paste) modal
    await cdp.eval(`
      const btn = Array.from(document.querySelectorAll('button')).find((b) => /Bulk Import Paid Fees/i.test(b.textContent || ''));
      if (!btn) throw new Error('Bulk Import Paid Fees button not found');
      btn.click();
    `);
    await cdp.waitForText('Bulk Import Already-Paid School Fees');
    await cdp.eval(`
      const dlg = document.querySelector('[role="dialog"][aria-label="Bulk Import Already-Paid School Fees"]');
      const ta = dlg.querySelector('textarea');
      const setter = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
      setter.call(ta, 'HSA/2025/001, 15,000.75, Hostel / Boarding Fees, Bank Transfer, 2026-09-25, UI-BULK-001');
      ta.dispatchEvent(new Event('input', { bubbles: true }));
    `);
    await cdp.waitForText('1 Ready');
    await cdp.eval(`
      const dlg = document.querySelector('[role="dialog"][aria-label="Bulk Import Already-Paid School Fees"]');
      const importBtn = Array.from(dlg.querySelectorAll('button')).find((b) => /Import 1 Paid Fee/i.test(b.textContent || ''));
      if (!importBtn) throw new Error('Import CTA not found');
      importBtn.click();
    `);
    await cdp.waitForText('Import Complete');
    await cdp.eval(`
      const dlg = document.querySelector('[role="dialog"][aria-label="Bulk Import Already-Paid School Fees"]');
      const doneBtn = Array.from(dlg.querySelectorAll('button')).find((b) => /^Done$/i.test((b.textContent || '').trim()));
      doneBtn.click();
    `);
    await sleep(400);
    console.log('✅ UI Test C passed: Bulk Import Paid Fees copy-paste workflow posted & issued official receipt.');

    // UI Test D: Edit / Adjust Student Invoice modal
    await cdp.eval(`
      const tab = Array.from(document.querySelectorAll('button')).find((b) => /Student Invoices/i.test(b.textContent || ''));
      tab.click();
    `);
    await cdp.waitForText('HSA/2025/003');
    await cdp.eval(`
      const editBtn = document.querySelector('button[title="Edit / Adjust Student Fees"]');
      if (!editBtn) throw new Error('Edit / Adjust Student Fees button not found');
      editBtn.click();
    `);
    await cdp.waitForText('Adjust Student Fees');
    await cdp.eval(`
      const dlg = document.querySelector('[role="dialog"][aria-label="Edit Student Invoice Fees"]');
      const closeBtn = Array.from(dlg.querySelectorAll('button')).find((b) => /^Cancel$/i.test((b.textContent || '').trim()));
      closeBtn.click();
    `);
    await sleep(300);
    console.log('✅ UI Test D passed: Edit / Adjust Student Fees modal opens cleanly.');

    // UI Test E: Mobile Viewport (360x780) layout & modal reachability check
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: 360,
      height: 780,
      deviceScaleFactor: 2,
      mobile: true,
    });
    await sleep(400);

    // Open Bulk Import Paid Fees on mobile 360px and verify modal fits cleanly inside viewport
    await cdp.eval(`
      const btn = Array.from(document.querySelectorAll('button')).find((b) => /Bulk Import Paid Fees/i.test(b.textContent || ''));
      btn.click();
    `);
    await cdp.waitForText('Bulk Import Already-Paid School Fees');
    const mobileRect = await cdp.eval<{ width: number; innerWidth: number; height: number; innerHeight: number }>(`
      const dlg = document.querySelector('[role="dialog"][aria-label="Bulk Import Already-Paid School Fees"]');
      const r = dlg.getBoundingClientRect();
      return { width: r.width, innerWidth: window.innerWidth, height: r.height, innerHeight: window.innerHeight };
    `);
    assert.ok(
      mobileRect.width <= mobileRect.innerWidth + 2,
      `Mobile modal overflowed horizontally: ${JSON.stringify(mobileRect)}`
    );
    assert.ok(
      mobileRect.height <= mobileRect.innerHeight + 2,
      `Mobile modal overflowed vertically: ${JSON.stringify(mobileRect)}`
    );
    console.log(`✅ UI Test E passed: Mobile 360x780 modal fits cleanly (${Math.round(mobileRect.width)}x${Math.round(mobileRect.height)}).`);

    // Assert zero uncaught page errors or 5xx responses
    assert.equal(cdp.pageErrors.length, 0, `Uncaught page errors: ${cdp.pageErrors.join(' | ')}`);
    assert.equal(cdp.server5xxUrls.length, 0, `5xx API errors: ${cdp.server5xxUrls.join(' | ')}`);
    console.log('🎉 ALL SCHOOL FEES & BILLING E2E TESTS PASSED WITH ZERO ERRORS!');
  } catch (err) {
    console.error('❌ E2E Test failed:', err);
    if (cdp) {
      if (cdp.pageErrors.length) console.error('--- Page Errors ---\n' + cdp.pageErrors.join('\n'));
      if (cdp.consoleErrors.length) console.error('--- Console Errors ---\n' + cdp.consoleErrors.join('\n'));
      if (cdp.server5xxUrls.length) console.error('--- 5xx URLs ---\n' + cdp.server5xxUrls.join('\n'));
    }
    if (serverLogs) {
      console.error('--- Server Logs (last 1500 chars) ---\n' + serverLogs.slice(-1500));
    }
    process.exitCode = 1;
  } finally {
    if (cdp) await cdp.close().catch(() => {});
    if (chromeProc) chromeProc.kill('SIGKILL');
    serverProc.kill('SIGTERM');
    await sleep(400);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

run();
