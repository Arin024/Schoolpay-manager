import type { Request, Response } from 'express';
import crypto from 'node:crypto';
import { db, isPgConnected, queryPg } from './db.ts';
import { toKobo, toNaira, determineInvoiceStatus } from './financeUtils.ts';
import { paymentService, generateInternalPaymentReference, type GatewayProvider } from './paymentService.ts';
import { issueOfficialReceipt, syncPgFinancialStateToCache } from './paymentRoutes.ts';
import { notificationService } from './notificationService.ts';
import { logAudit } from './audit.ts';
import { recordPaymentPg } from './postgresFinancialService.ts';
import { escapeHtml, safeClientError } from './securityUtils.ts';

export async function handlePaymentWebhook(req: Request, res: Response) {
  const provider = (req.params.provider || 'BACHS').toUpperCase() as GatewayProvider;
  const rawBody = (req as any).rawBody || (typeof req.body === 'string' ? req.body : JSON.stringify(req.body));
  const signature = (
    req.headers['x-bachs-signature'] ||
    req.headers['x-webhook-signature'] ||
    req.headers['x-signature'] ||
    req.headers['x-hub-signature-256'] ||
    req.headers['x-paystack-signature'] ||
    req.headers['verif-hash']
  ) as string | undefined;
  const timestamp = (
    req.headers['x-bachs-timestamp'] ||
    req.headers['x-webhook-timestamp'] ||
    req.headers['x-timestamp']
  ) as string | undefined;

  const eventId = `wh_${crypto.randomBytes(8).toString('hex')}`;
  let payload: any = {};
  if (typeof req.body === 'object' && req.body !== null) {
    payload = req.body;
  } else {
    try {
      payload = JSON.parse(rawBody || '{}');
    } catch {
      payload = {};
    }
  }

  let providerReference = '';
  let internalReference = '';
  let eventType = 'unknown';
  let amountKobo = 0;
  let currency = 'NGN';
  let schoolId = '';
  let invoiceId = '';
  let studentId = '';
  let platformPaymentId = '';
  let openCbtOrderId = '';
  let orderType = '';

  // Extract metadata and fields depending on provider
  if (provider === 'PAYSTACK') {
    eventType = payload.event || 'charge.success';
    const data = payload.data || {};
    providerReference = data.reference || '';
    amountKobo = Math.round(Number(data.amount) || 0);
    currency = data.currency || 'NGN';
    const meta = data.metadata || {};
    schoolId = meta.school_id || '';
    invoiceId = meta.invoice_id || '';
    studentId = meta.student_id || '';
    internalReference = meta.internal_reference || '';
    platformPaymentId = meta.platform_payment_id || '';
    openCbtOrderId = meta.open_cbt_order_id || '';
    orderType = meta.order_type || '';
  } else if (provider === 'FLUTTERWAVE') {
    eventType = payload.event || payload['event.type'] || 'charge.completed';
    const data = payload.data || {};
    providerReference = data.tx_ref || data.flw_ref || '';
    amountKobo = toKobo(Number(data.amount) || 0);
    currency = data.currency || 'NGN';
    const meta = data.meta || {};
    schoolId = meta.school_id || '';
    invoiceId = meta.invoice_id || '';
    studentId = meta.student_id || '';
    internalReference = meta.internal_reference || '';
    platformPaymentId = meta.platform_payment_id || '';
    openCbtOrderId = meta.open_cbt_order_id || '';
    orderType = meta.order_type || '';
  } else if (provider === 'BACHS') {
    eventType = payload.event || 'payment.success';
    const data = payload.data || payload;
    providerReference = data.reference || data.id || payload.reference || '';
    amountKobo = Number(data.amount) || Number(payload.amount_kobo) || toKobo(Number(payload.amount) || 0);
    currency = data.currency || payload.currency || 'NGN';
    const meta = data.metadata || payload.metadata || {};
    schoolId = meta.school_id || '';
    invoiceId = meta.invoice_id || '';
    studentId = meta.student_id || '';
    internalReference = meta.internal_reference || '';
    platformPaymentId = meta.platform_payment_id || '';
    openCbtOrderId = meta.open_cbt_order_id || '';
    orderType = meta.order_type || '';
  } else {
    // Generic / Sandbox webhook
    eventType = payload.event || 'payment.success';
    providerReference = payload.reference || payload.provider_reference || '';
    amountKobo = Number(payload.amount_kobo) || toKobo(Number(payload.amount) || 0);
    currency = payload.currency || 'NGN';
    const meta = payload.metadata || {};
    schoolId = payload.school_id || meta.school_id || '';
    invoiceId = payload.invoice_id || meta.invoice_id || '';
    studentId = payload.student_id || meta.student_id || '';
    internalReference = payload.internal_reference || meta.internal_reference || '';
    platformPaymentId = payload.platform_payment_id || meta.platform_payment_id || '';
    openCbtOrderId = payload.open_cbt_order_id || meta.open_cbt_order_id || '';
    orderType = payload.order_type || meta.order_type || '';
  }

  const idempotencyKey = `${provider}:${providerReference}:${eventType}`;

  // 1. Idempotency Check: prevent duplicate processing
  const existingEvent = db.prepare('SELECT id, status FROM webhook_events WHERE idempotency_key = ?').get(idempotencyKey) as any;
  if (existingEvent && existingEvent.status === 'PROCESSED') {
    return res.status(200).json({ status: 'ignored', message: 'Webhook event has already been processed.' });
  }

  // 2. Check if this is a Platform SaaS Subscription Payment OR Open Public CBT Order
  let openCbtOrderRow: any = null;
  if (openCbtOrderId) {
    openCbtOrderRow = db.prepare('SELECT * FROM public_cbt_orders WHERE id = ?').get(openCbtOrderId) as any;
    if (!openCbtOrderRow && isPgConnected()) {
      const pgRes = await queryPg('SELECT * FROM public_cbt_orders WHERE id = $1 LIMIT 1', [openCbtOrderId]);
      if (pgRes && pgRes.rows.length > 0) openCbtOrderRow = pgRes.rows[0];
    }
  }
  if (!openCbtOrderRow && (providerReference || internalReference)) {
    openCbtOrderRow = db.prepare(`
      SELECT * FROM public_cbt_orders
      WHERE provider_reference = ? OR internal_reference = ?
      LIMIT 1
    `).get(providerReference || '__none__', internalReference || '__none__') as any;
    if (!openCbtOrderRow && isPgConnected()) {
      const pgRes = await queryPg(`
        SELECT * FROM public_cbt_orders
        WHERE provider_reference = $1 OR internal_reference = $2
        LIMIT 1
      `, [providerReference || '__none__', internalReference || '__none__']);
      if (pgRes && pgRes.rows.length > 0) openCbtOrderRow = pgRes.rows[0];
    }
  }

  const isOpenCbtOrder = Boolean(
    openCbtOrderRow ||
    openCbtOrderId ||
    orderType === 'OPEN_CBT_ORDER' ||
    (internalReference && internalReference.startsWith('OCBT-'))
  );

  let platPaymentRow = null;
  if (!isOpenCbtOrder) {
    if (platformPaymentId) {
      platPaymentRow = db.prepare('SELECT * FROM platform_payments WHERE id = ?').get(platformPaymentId) as any;
    }
    if (!platPaymentRow && (providerReference || internalReference)) {
      platPaymentRow = db.prepare(`
        SELECT * FROM platform_payments
        WHERE provider_reference = ? OR internal_reference = ?
      `).get(providerReference, internalReference) as any;
    }
  }

  const isPlatformSaaSPayment = !isOpenCbtOrder && Boolean(
    platPaymentRow ||
    platformPaymentId ||
    (internalReference && internalReference.startsWith('PLT-')) ||
    (payload.metadata && (payload.metadata.subscription_id || payload.metadata.plan_id))
  );

  // 3. Log webhook event as PENDING
  db.prepare(`
    INSERT OR REPLACE INTO webhook_events (id, school_id, provider, event_type, idempotency_key, provider_reference, payload, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, 'PENDING')
  `).run(
    eventId,
    schoolId || platPaymentRow?.school_id || null,
    provider,
    eventType,
    idempotencyKey,
    providerReference,
    rawBody
  );

  // 4. Signature validation (FAIL-CLOSED)
  try {
    if (provider === 'MANUAL') {
      db.prepare('UPDATE webhook_events SET status = ?, error_message = ? WHERE id = ?').run('FAILED', 'Manual provider does not accept webhooks', eventId);
      return res.status(401).json({ error: 'INVALID_SIGNATURE', message: 'Webhook endpoint not enabled for manual provider.' });
    }
    const gateway = paymentService.getProvider(provider);
    const hasGlobalSecret = provider === 'BACHS' ? Boolean(process.env.BACHS_WEBHOOK_SECRET) : false;
    if (
      process.env.NODE_ENV === 'production' &&
      process.env.ALLOW_SANDBOX_PAYMENTS !== 'true' &&
      (!gateway.isConfigured(schoolId || undefined) && !hasGlobalSecret)
    ) {
      db.prepare('UPDATE webhook_events SET status = ?, error_message = ? WHERE id = ?').run('FAILED', 'Gateway webhook secret not configured', eventId);
      return res.status(401).json({ error: 'WEBHOOK_SECRET_NOT_CONFIGURED', message: 'Webhook verification secret is not configured.' });
    }
    const isValid = gateway.verifyWebhookSignature(rawBody, signature, schoolId || undefined, timestamp);
    if (!isValid) {
      db.prepare('UPDATE webhook_events SET status = ?, error_message = ? WHERE id = ?').run('FAILED', 'Invalid signature', eventId);
      return res.status(401).json({ error: 'INVALID_SIGNATURE', message: 'Webhook signature verification failed.' });
    }
  } catch (err: any) {
    db.prepare('UPDATE webhook_events SET status = ?, error_message = ? WHERE id = ?').run('FAILED', err.message, eventId);
    return res.status(400).json({ error: 'PROVIDER_ERROR', message: 'Unsupported or invalid webhook provider.' });
  }

  // ============================================================================
  // BRANCH C: OPEN PUBLIC CBT PASS ORDER (Independent Candidate pays via Bachs.io)
  // ============================================================================
  if (isOpenCbtOrder) {
    return processOpenCbtOrderWebhook({
      res,
      eventId,
      provider,
      providerReference,
      amountKobo,
      openCbtOrderRow,
      eventType,
      payload,
    });
  }

  // ============================================================================
  // BRANCH A: PLATFORM SAAS SUBSCRIPTION PAYMENT (School pays SaaS platform)
  // ============================================================================
  if (isPlatformSaaSPayment) {
    return processPlatformSubscriptionWebhook({
      res,
      eventId,
      provider,
      providerReference,
      internalReference,
      amountKobo,
      currency,
      platPaymentRow,
      schoolId: schoolId || platPaymentRow?.school_id,
      metadata: payload.metadata || {},
      eventType,
      payload,
    });
  }

  // ============================================================================
  // BRANCH B: SCHOOL STUDENT FEE PAYMENT (Parent pays School)
  // ============================================================================
  // Check if payment already recorded with this provider reference
  const existingPayment = db.prepare('SELECT id, status FROM payments WHERE provider_reference = ?').get(providerReference) as any;
  if (existingPayment && existingPayment.status === 'SUCCESS') {
    return res.status(200).json({ status: 'ignored', message: 'Payment record already exists and confirmed.' });
  }

  // Check if fee payment event indicates failure
  const isFailedFeeEvent =
    eventType.includes('failed') ||
    eventType.includes('declined') ||
    eventType.includes('cancelled') ||
    payload?.status === 'failed' ||
    payload?.data?.status === 'failed';

  if (isFailedFeeEvent) {
    db.prepare('UPDATE webhook_events SET status = ?, error_message = ? WHERE id = ?').run('FAILED', `Payment ${eventType}`, eventId);
    return res.status(200).json({ status: 'failed', message: `Recorded fee payment failure: ${eventType}` });
  }

  // Verify invoice, student, and school ownership
  if (!invoiceId) {
    db.prepare('UPDATE webhook_events SET status = ?, error_message = ? WHERE id = ?').run('IGNORED', 'No invoice_id associated', eventId);
    return res.status(200).json({ status: 'ignored', message: 'No invoice specified in webhook payload.' });
  }

  const invoice = db.prepare('SELECT * FROM invoices WHERE id = ?').get(invoiceId) as any;
  if (!invoice) {
    db.prepare('UPDATE webhook_events SET status = ?, error_message = ? WHERE id = ?').run('FAILED', 'Invoice not found', eventId);
    return res.status(404).json({ error: 'NOT_FOUND', message: 'Invoice not found.' });
  }

  // Verify school ownership matches invoice
  if (schoolId && invoice.school_id !== schoolId) {
    db.prepare('UPDATE webhook_events SET status = ?, error_message = ? WHERE id = ?').run('FAILED', 'School ID mismatch with invoice', eventId);
    return res.status(403).json({ error: 'FORBIDDEN', message: 'School ownership mismatch.' });
  }

  schoolId = invoice.school_id;
  studentId = invoice.student_id;

  // Currency verification
  if (currency.toUpperCase() !== 'NGN') {
    db.prepare('UPDATE webhook_events SET status = ?, error_message = ? WHERE id = ?').run('FAILED', 'Invalid currency', eventId);
    return res.status(400).json({ error: 'INVALID_CURRENCY', message: 'Currency must be NGN.' });
  }

  // Overpayment check
  if (amountKobo <= 0 || amountKobo > invoice.balance) {
    db.prepare('UPDATE webhook_events SET status = ?, error_message = ? WHERE id = ?').run('FAILED', 'Amount exceeds invoice balance', eventId);
    return res.status(400).json({ error: 'OVERPAYMENT', message: 'Webhook amount exceeds invoice balance.' });
  }

  const schoolRow = db.prepare('SELECT slug FROM schools WHERE id = ?').get(schoolId) as { slug: string } | undefined;
  const slug = schoolRow?.slug || 'SCH';
  const countRow = db.prepare('SELECT COUNT(*) as c FROM payments WHERE school_id = ?').get(schoolId) as { c: number };
  if (!internalReference) {
    internalReference = generateInternalPaymentReference(slug, countRow.c + 1);
  }
  let paymentId = `pay_${crypto.randomBytes(8).toString('hex')}`;
  let newBalance = Math.max(0, invoice.balance - amountKobo);
  let receiptData: { receiptId: string; receiptNumber: string } | null = null;
  const now = new Date().toISOString();

  try {
    if (isPgConnected()) {
      const pgResult = await recordPaymentPg({
        schoolId,
        invoiceId: invoice.id,
        amountKobo,
        paymentMethod: 'ONLINE',
        paymentReference: internalReference,
        internalReference,
        provider,
        providerReference,
        notes: `Automated Webhook from ${provider}`,
        receivedByUserId: 'SYSTEM_WEBHOOK',
        isPending: false,
      });

      if (pgResult.success && pgResult.data) {
        syncPgFinancialStateToCache(pgResult.data);
        paymentId = pgResult.data.payment.id;
        newBalance = Number(pgResult.data.invoice.balance);
        if (pgResult.data.receipt) {
          receiptData = {
            receiptId: pgResult.data.receipt.id,
            receiptNumber: pgResult.data.receipt.receipt_number,
          };
        }
      } else if (pgResult.code === 'DUPLICATE_PAYMENT_REFERENCE' || pgResult.code === 'ALREADY_PAID') {
        db.prepare('UPDATE webhook_events SET status = ?, processed_at = CURRENT_TIMESTAMP WHERE id = ?').run('PROCESSED', eventId);
        return res.status(200).json({ status: 'ignored', message: 'Payment record already exists or invoice already settled.' });
      } else if (pgResult.code === 'OVERPAYMENT_NOT_ALLOWED') {
        db.prepare('UPDATE webhook_events SET status = ?, error_message = ? WHERE id = ?').run('FAILED', 'Amount exceeds invoice balance', eventId);
        return res.status(400).json({ error: 'OVERPAYMENT', message: 'Webhook amount exceeds invoice balance.' });
      }
    }

    if (!receiptData) {
      db.exec('BEGIN IMMEDIATE;');
      try {
        const freshInv = db.prepare('SELECT * FROM invoices WHERE id = ? AND school_id = ?').get(invoice.id, schoolId) as any;
        if (!freshInv || amountKobo > freshInv.balance) {
          db.exec('ROLLBACK;');
          db.prepare('UPDATE webhook_events SET status = ?, error_message = ? WHERE id = ?').run('FAILED', 'Amount exceeds invoice balance', eventId);
          return res.status(400).json({ error: 'OVERPAYMENT', message: 'Webhook amount exceeds invoice balance.' });
        }

        db.prepare(`
          INSERT INTO payments (
            id, school_id, invoice_id, student_id, payment_reference, internal_reference,
            amount, currency, payment_method, provider, provider_reference, status,
            payment_date, paid_at, verified_at, notes, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'NGN', 'ONLINE', ?, ?, 'SUCCESS', ?, ?, ?, 'Automated webhook verified payment', CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)
        `).run(
          paymentId,
          schoolId,
          freshInv.id,
          freshInv.student_id,
          internalReference,
          internalReference,
          amountKobo,
          provider,
          providerReference,
          now.slice(0, 10),
          now,
          now
        );

        const newAmountPaid = freshInv.amount_paid + amountKobo;
        newBalance = Math.max(0, freshInv.total - newAmountPaid);
        const newStatus = determineInvoiceStatus(freshInv.total, newAmountPaid, freshInv.due_date, freshInv.status);

        db.prepare(`
          UPDATE invoices SET
            amount_paid = ?,
            balance = ?,
            status = ?,
            updated_at = CURRENT_TIMESTAMP
          WHERE id = ? AND school_id = ?
        `).run(newAmountPaid, newBalance, newStatus, freshInv.id, schoolId);

        receiptData = issueOfficialReceipt({
          schoolId,
          paymentId,
          invoiceId: freshInv.id,
          studentId: freshInv.student_id,
          amountKobo,
          previousBalanceKobo: freshInv.balance,
          currentBalanceKobo: newBalance,
          notes: `Automated Webhook from ${provider}`,
        });
        db.exec('COMMIT;');
      } catch (txnErr) {
        try { db.exec('ROLLBACK;'); } catch {}
        throw txnErr;
      }
    }

    // Mark webhook event as PROCESSED
    db.prepare('UPDATE webhook_events SET status = ?, processed_at = CURRENT_TIMESTAMP WHERE id = ?').run('PROCESSED', eventId);

    // Dispatch notifications
    notificationService.notifySchoolAdmins(
      schoolId,
      'PAYMENT_VERIFIED',
      `Webhook Payment Verified: ₦${toNaira(amountKobo).toLocaleString()}`,
      `Webhook received from ${provider}. Receipt #${receiptData.receiptNumber} generated for Invoice #${invoice.invoice_number}.`,
      { invoiceId: invoice.id, paymentId, receiptId: receiptData.receiptId, amountKobo }
    );

    notificationService.notifyParentsOfStudent(
      schoolId,
      invoice.student_id,
      'RECEIPT_AVAILABLE',
      `Payment Confirmed: ₦${toNaira(amountKobo).toLocaleString()}`,
      `Your payment via ${provider} has been confirmed. Receipt #${receiptData.receiptNumber} is ready.`,
      { invoiceId: invoice.id, paymentId, receiptId: receiptData.receiptId, amountKobo }
    );

    logAudit({
      actorId: null,
      actorEmail: `webhook@${provider.toLowerCase()}.com`,
      schoolId,
      action: 'PROCESS_WEBHOOK_PAYMENT',
      entity: 'PAYMENT',
      entityId: paymentId,
      ipAddress: req.ip,
      metadata: { provider, providerReference, internalReference, amountKobo, receiptNumber: receiptData.receiptNumber },
    });

    return res.status(200).json({
      status: 'success',
      message: 'Webhook processed successfully.',
      paymentId,
      receiptNumber: receiptData.receiptNumber,
    });
  } catch (err: any) {
    db.prepare('UPDATE webhook_events SET status = ?, error_message = ? WHERE id = ?').run('FAILED', err.message, eventId);
    console.error('[Webhook Processing Error]', err);
    return res.status(500).json({ error: 'WEBHOOK_PROCESSING_FAILED', message: safeClientError(err) });
  }
}

/**
 * Handle Platform SaaS Subscription Payment Webhook
 * Updates school_subscriptions, platform_payments, schools, platform_invoices
 */
async function processPlatformSubscriptionWebhook(params: {
  res: Response;
  eventId: string;
  provider: GatewayProvider;
  providerReference: string;
  internalReference: string;
  amountKobo: number;
  currency: string;
  platPaymentRow: any;
  schoolId: string;
  metadata: any;
  eventType?: string;
  payload?: any;
}) {
  const { res, eventId, provider, providerReference, internalReference, currency, metadata, eventType = 'payment.success', payload = {} } = params;
  let { platPaymentRow, schoolId, amountKobo } = params;

  // Check if platform subscription payment event indicates failure
  const isFailedEvent =
    eventType.includes('failed') ||
    eventType.includes('declined') ||
    eventType.includes('cancelled') ||
    payload?.status === 'failed' ||
    payload?.data?.status === 'failed';

  if (isFailedEvent) {
    if (platPaymentRow) {
      db.prepare(`
        UPDATE platform_payments SET
          status = 'FAILED',
          updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(platPaymentRow.id);
    }
    db.prepare('UPDATE webhook_events SET status = ?, error_message = ? WHERE id = ?').run('FAILED', `Payment ${eventType}`, eventId);
    return res.status(200).json({ status: 'failed', message: `Recorded subscription payment failure: ${eventType}` });
  }

  if (!platPaymentRow && schoolId) {
    platPaymentRow = db.prepare(`
      SELECT * FROM platform_payments
      WHERE school_id = ? AND status = 'PENDING'
      ORDER BY created_at DESC LIMIT 1
    `).get(schoolId) as any;
  }

  if (platPaymentRow && platPaymentRow.status === 'SUCCESS') {
    db.prepare('UPDATE webhook_events SET status = ? WHERE id = ?').run('PROCESSED', eventId);
    return res.status(200).json({ status: 'ignored', message: 'Platform subscription payment already confirmed.' });
  }

  // Underpayment verification against existing invoice/payment record
  if (platPaymentRow && platPaymentRow.amount > 0 && amountKobo > 0 && amountKobo < platPaymentRow.amount) {
    db.prepare('UPDATE webhook_events SET status = ?, error_message = ? WHERE id = ?').run('FAILED', 'Payment amount is less than expected subscription amount', eventId);
    return res.status(400).json({ error: 'AMOUNT_MISMATCH', message: 'Paid amount is less than required subscription amount.' });
  }

  // Determine authoritative school and plan
  if (!schoolId && platPaymentRow) {
    schoolId = platPaymentRow.school_id;
  }

  const school = db.prepare('SELECT * FROM schools WHERE id = ?').get(schoolId) as any;
  if (!school) {
    db.prepare('UPDATE webhook_events SET status = ?, error_message = ? WHERE id = ?').run('FAILED', 'School tenant not found', eventId);
    return res.status(404).json({ error: 'SCHOOL_NOT_FOUND', message: 'School not found for SaaS subscription payment' });
  }

  const planId = platPaymentRow?.plan_id || metadata?.plan_id || school.current_plan_id || 'plan_standard';
  const plan = db.prepare('SELECT * FROM subscription_plans WHERE id = ?').get(planId) as any;
  if (!plan) {
    db.prepare('UPDATE webhook_events SET status = ?, error_message = ? WHERE id = ?').run('FAILED', 'Plan not found', eventId);
    return res.status(404).json({ error: 'PLAN_NOT_FOUND', message: 'Subscription plan not found' });
  }

  if (amountKobo <= 0 && platPaymentRow) {
    amountKobo = platPaymentRow.amount;
  }

  const nowIso = new Date().toISOString();
  const todayStr = nowIso.slice(0, 10);

  // Calculate new subscription end date based on plan's billing interval
  const interval = (plan.billing_interval || 'ANNUAL').toUpperCase();
  const count = plan.billing_interval_count || 1;
  const endDateObj = new Date();

  if (interval === 'MONTHLY') {
    endDateObj.setMonth(endDateObj.getMonth() + (1 * count));
  } else if (interval === 'QUARTERLY') {
    endDateObj.setMonth(endDateObj.getMonth() + (3 * count));
  } else if (interval === 'SEMI_ANNUAL') {
    endDateObj.setMonth(endDateObj.getMonth() + (6 * count));
  } else if (interval === 'ANNUAL') {
    endDateObj.setFullYear(endDateObj.getFullYear() + (1 * count));
  } else if (interval === 'ONE_TIME') {
    endDateObj.setFullYear(endDateObj.getFullYear() + 10); // 10 years for one-time perpetual
  } else {
    // Default / TERM
    endDateObj.setMonth(endDateObj.getMonth() + (4 * count));
  }
  const newEndDateStr = endDateObj.toISOString().slice(0, 10);

  try {
    // 1. Update or Insert Platform Payment Record
    let paymentId = platPaymentRow?.id;
    if (paymentId) {
      db.prepare(`
        UPDATE platform_payments SET
          status = 'SUCCESS',
          provider_reference = COALESCE(?, provider_reference),
          paid_at = ?,
          updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(providerReference, nowIso, paymentId);
    } else {
      paymentId = `ppay_${crypto.randomBytes(6).toString('hex')}`;
      const intRef = internalReference || `PLT-${school.slug.slice(0, 4).toUpperCase()}-${Date.now().toString().slice(-6)}`;
      db.prepare(`
        INSERT INTO platform_payments (
          id, school_id, plan_id, amount, currency, payment_method, provider,
          provider_reference, internal_reference, status, paid_at, notes
        ) VALUES (?, ?, ?, ?, 'NGN', 'ONLINE', ?, ?, ?, 'SUCCESS', ?, ?)
      `).run(
        paymentId, schoolId, plan.id, amountKobo, provider, providerReference, intRef,
        nowIso, `Automated SaaS payment via ${provider}`
      );
    }

    // 2. Update or Create School Subscription
    const activeSub = db.prepare(`
      SELECT * FROM school_subscriptions WHERE school_id = ? ORDER BY created_at DESC LIMIT 1
    `).get(schoolId) as any;

    let subId = activeSub?.id;
    if (activeSub && activeSub.plan_id === plan.id) {
      db.prepare(`
        UPDATE school_subscriptions SET
          status = 'ACTIVE',
          amount_paid = ?,
          final_amount = ?,
          start_date = ?,
          end_date = ?,
          expiry_date = ?,
          renewal_date = ?,
          updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(amountKobo, amountKobo, todayStr, newEndDateStr, newEndDateStr, newEndDateStr, activeSub.id);
    } else {
      subId = `sub_${crypto.randomBytes(6).toString('hex')}`;
      // Deactivate older subscriptions
      db.prepare("UPDATE school_subscriptions SET status = 'EXPIRED' WHERE school_id = ? AND status = 'ACTIVE'").run(schoolId);
      db.prepare(`
        INSERT INTO school_subscriptions (
          id, school_id, plan_id, status, start_date, end_date, amount_paid,
          standard_plan_price, final_amount, currency, expiry_date, renewal_date, provider, notes
        ) VALUES (?, ?, ?, 'ACTIVE', ?, ?, ?, ?, ?, 'NGN', ?, ?, ?, ?)
      `).run(
        subId, schoolId, plan.id, todayStr, newEndDateStr, amountKobo,
        plan.price, amountKobo, newEndDateStr, newEndDateStr, provider,
        `Activated via ${provider} online checkout`
      );
    }

    // 3. Update School Status to ACTIVE
    db.prepare(`
      UPDATE schools SET
        status = 'ACTIVE',
        current_plan_id = ?,
        subscription_end_date = ?,
        updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(plan.id, newEndDateStr, schoolId);

    // 4. Update or Generate Platform Invoice
    const existingInvoice = db.prepare(`
      SELECT * FROM platform_invoices WHERE school_id = ? AND payment_status = 'PENDING' ORDER BY created_at DESC LIMIT 1
    `).get(schoolId) as any;

    if (existingInvoice) {
      db.prepare(`
        UPDATE platform_invoices SET
          payment_status = 'PAID',
          paid_at = ?,
          payment_method = ?,
          updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(nowIso, provider, existingInvoice.id);
    } else {
      const invNumber = `INV-PLT-${new Date().getFullYear()}-${Date.now().toString().slice(-4)}`;
      db.prepare(`
        INSERT INTO platform_invoices (
          id, invoice_number, school_id, subscription_id, plan_id, billing_period,
          standard_price, discount, final_amount, currency, payment_status,
          issue_date, due_date, paid_at, payment_method, notes
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, 'NGN', 'PAID', ?, ?, ?, ?, 'Automated platform subscription receipt')
      `).run(
        `pinv_${crypto.randomBytes(6).toString('hex')}`,
        invNumber,
        schoolId,
        subId,
        plan.id,
        `${todayStr} to ${newEndDateStr}`,
        plan.price,
        amountKobo,
        todayStr,
        todayStr,
        nowIso,
        provider
      );
    }

    // 5. Mark webhook event as PROCESSED
    db.prepare('UPDATE webhook_events SET status = ?, processed_at = CURRENT_TIMESTAMP WHERE id = ?').run('PROCESSED', eventId);

    // 6. Log Audit Event
    logAudit({
      actorId: null,
      actorEmail: `billing@${provider.toLowerCase()}.com`,
      schoolId,
      action: 'SAAS_SUBSCRIPTION_ACTIVATED_WEBHOOK',
      entity: 'PLATFORM_PAYMENT',
      entityId: paymentId,
      metadata: {
        provider,
        providerReference,
        amountKobo,
        planId: plan.id,
        newEndDate: newEndDateStr,
      },
    });

    // 7. Dispatch notification
    notificationService.notifySchoolAdmins(
      schoolId,
      'SYSTEM',
      `SaaS Subscription Activated: ${plan.display_name}`,
      `Your subscription to ${plan.display_name} has been confirmed. Expiry date extended to ${newEndDateStr}.`,
      { planId: plan.id, expiryDate: newEndDateStr, paymentId, event: 'SUBSCRIPTION_RENEWED' }
    );

    return res.status(200).json({
      status: 'success',
      message: `SaaS subscription activated successfully for ${school.name}.`,
      paymentId,
      planId: plan.id,
      expiryDate: newEndDateStr,
    });
  } catch (err: any) {
    db.prepare('UPDATE webhook_events SET status = ?, error_message = ? WHERE id = ?').run('FAILED', err.message, eventId);
    console.error('[Subscription Webhook Error]', err);
    return res.status(500).json({ error: 'SUBSCRIPTION_WEBHOOK_FAILED', message: safeClientError(err) });
  }
}

/**
 * Handle Open Public CBT Pass Order Payment Webhook (Standalone, No School Tenant)
 */
async function processOpenCbtOrderWebhook(params: {
  res: Response;
  eventId: string;
  provider: GatewayProvider;
  providerReference: string;
  amountKobo: number;
  openCbtOrderRow: any;
  eventType?: string;
  payload?: any;
}) {
  const { res, eventId, provider, providerReference, amountKobo, openCbtOrderRow, eventType = 'payment.success', payload = {} } = params;

  const isFailedEvent =
    eventType.includes('failed') ||
    eventType.includes('declined') ||
    eventType.includes('cancelled') ||
    payload?.status === 'failed' ||
    payload?.data?.status === 'failed';

  if (isFailedEvent) {
    if (openCbtOrderRow) {
      try {
        db.prepare(`UPDATE public_cbt_orders SET payment_status = 'FAILED', updated_at = CURRENT_TIMESTAMP WHERE id = ?`).run(openCbtOrderRow.id);
      } catch {}
      if (isPgConnected()) {
        await queryPg(`UPDATE public_cbt_orders SET payment_status = 'FAILED', updated_at = CURRENT_TIMESTAMP WHERE id = $1`, [openCbtOrderRow.id]);
      }
    }
    db.prepare('UPDATE webhook_events SET status = ?, error_message = ? WHERE id = ?').run('FAILED', `Open CBT payment ${eventType}`, eventId);
    return res.status(200).json({ status: 'failed', message: `Recorded Open CBT payment failure: ${eventType}` });
  }

  if (!openCbtOrderRow) {
    db.prepare('UPDATE webhook_events SET status = ?, error_message = ? WHERE id = ?').run('FAILED', 'Open CBT order not found', eventId);
    return res.status(404).json({ error: 'ORDER_NOT_FOUND', message: 'Open CBT order not found.' });
  }

  if (openCbtOrderRow.payment_status === 'PAID') {
    db.prepare('UPDATE webhook_events SET status = ?, processed_at = CURRENT_TIMESTAMP WHERE id = ?').run('PROCESSED', eventId);
    return res.status(200).json({ status: 'ignored', message: 'Open CBT order already settled.' });
  }

  const expectedKobo = Number(openCbtOrderRow.amount_kobo || 0);
  if (expectedKobo > 0 && amountKobo > 0 && amountKobo < expectedKobo) {
    db.prepare('UPDATE webhook_events SET status = ?, error_message = ? WHERE id = ?').run('FAILED', 'Underpayment for Open CBT order', eventId);
    return res.status(400).json({ error: 'AMOUNT_MISMATCH', message: 'Paid amount is less than required Open CBT package price.' });
  }

  const nowIso = new Date().toISOString();
  const resolvedRef = providerReference || openCbtOrderRow.provider_reference || null;

  try {
    if (isPgConnected()) {
      await queryPg(
        `UPDATE public_cbt_orders
         SET payment_status = 'PAID',
             provider_reference = COALESCE($1, provider_reference),
             paid_at = $2,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = $3`,
        [resolvedRef, nowIso, openCbtOrderRow.id]
      );
    }
    try {
      db.prepare(
        `UPDATE public_cbt_orders
         SET payment_status = 'PAID',
             provider_reference = COALESCE(?, provider_reference),
             paid_at = ?,
             updated_at = CURRENT_TIMESTAMP
         WHERE id = ?`
      ).run(resolvedRef, nowIso, openCbtOrderRow.id);
    } catch {}

    db.prepare('UPDATE webhook_events SET status = ?, processed_at = CURRENT_TIMESTAMP WHERE id = ?').run('PROCESSED', eventId);

    logAudit({
      actorId: null,
      actorEmail: `opencbt@${provider.toLowerCase()}.com`,
      schoolId: null,
      action: 'OPEN_CBT_ORDER_PAID_WEBHOOK',
      entity: 'public_cbt_orders',
      entityId: openCbtOrderRow.id,
      metadata: {
        provider,
        providerReference: resolvedRef,
        amountKobo: amountKobo || expectedKobo,
        packageCode: openCbtOrderRow.package_code,
        passCode: openCbtOrderRow.pass_code,
      },
    });

    return res.status(200).json({
      status: 'success',
      message: 'Open CBT pass activated.',
      orderId: openCbtOrderRow.id,
      passCode: openCbtOrderRow.pass_code,
    });
  } catch (err: any) {
    db.prepare('UPDATE webhook_events SET status = ?, error_message = ? WHERE id = ?').run('FAILED', err.message, eventId);
    console.error('[Open CBT Webhook Error]', err);
    return res.status(500).json({ error: 'OPEN_CBT_WEBHOOK_FAILED', message: safeClientError(err) });
  }
}

/**
 * Bachs Demo Checkout UI & Simulator
 * Handles GET /api/v1/webhooks/bachs-demo-checkout
 */
export function handleBachsDemoCheckout(req: Request, res: Response) {
  if (process.env.NODE_ENV === 'production' && process.env.ALLOW_SANDBOX_PAYMENTS !== 'true') {
    return res.status(403).json({ error: 'SANDBOX_DISABLED', message: 'Demo checkout simulator is disabled in production.' });
  }

  const refStr = typeof req.query.ref === 'string' ? req.query.ref : '';
  const internalStr = typeof req.query.internal === 'string' ? req.query.internal : '';
  const schoolIdStr = typeof req.query.school === 'string' ? req.query.school : '';
  const modeStr = typeof req.query.mode === 'string' ? req.query.mode : '';
  const amountKobo = Math.max(0, Number(req.query.amount) || 0);

  let isOpenCbt = modeStr === 'open_cbt' || internalStr.startsWith('OCBT-');
  let openCbtOrder: any = null;
  if (isOpenCbt || (!schoolIdStr && (refStr || internalStr))) {
    try {
      openCbtOrder = db.prepare(
        `SELECT * FROM public_cbt_orders WHERE provider_reference = ? OR internal_reference = ? LIMIT 1`
      ).get(refStr || '__none__', internalStr || '__none__') as any;
      if (openCbtOrder) isOpenCbt = true;
    } catch {}
  }

  const school = !isOpenCbt && schoolIdStr ? (db.prepare('SELECT name, email, slug FROM schools WHERE id = ?').get(schoolIdStr) as any) : null;
  const amountNaira = toNaira(openCbtOrder ? Number(openCbtOrder.amount_kobo || amountKobo) : amountKobo);

  const safePayerLabel = isOpenCbt ? 'Open CBT Candidate & Package' : 'Subscribing Organization';
  const safeSchoolName = isOpenCbt
    ? escapeHtml(openCbtOrder ? `${openCbtOrder.candidate_name} · ${openCbtOrder.package_name}` : 'BursarIQ Open Standard CBT Pass')
    : escapeHtml(school ? school.name : 'Nigerian School Tenant');
  const safeRefDisplay = escapeHtml(internalStr || refStr || (isOpenCbt ? 'OCBT-PASS' : 'PLT-SUBSCRIPTION'));
  const safeRefAttr = escapeHtml(refStr);
  const safeInternalAttr = escapeHtml(internalStr);
  const safeSchoolAttr = escapeHtml(schoolIdStr);
  const safeCancelHref = isOpenCbt
    ? `/?open_cbt_status=cancelled&open_cbt_ref=${encodeURIComponent(refStr || internalStr)}#open-cbt`
    : `/?status=cancelled&ref=${encodeURIComponent(refStr)}`;

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Bachs.io Secure Hosted Checkout</title>
  <script src="https://cdn.tailwindcss.com"></script>
</head>
<body class="bg-slate-900 text-slate-100 min-h-screen flex items-center justify-center p-4">
  <div class="max-w-md w-full bg-slate-800 border border-slate-700 rounded-3xl p-6 sm:p-8 shadow-2xl space-y-6">
    <div class="flex items-center justify-between pb-4 border-b border-slate-700">
      <div class="flex items-center gap-2">
        <div class="w-8 h-8 rounded-xl bg-emerald-500 flex items-center justify-center text-slate-950 font-black">
          B
        </div>
        <span class="font-bold text-lg text-white tracking-tight">bachs<span class="text-emerald-400">.io</span></span>
      </div>
      <span class="text-[10px] uppercase font-bold tracking-wider px-2 py-0.5 rounded-full bg-emerald-950 text-emerald-400 border border-emerald-800">
        Demo Sandbox
      </span>
    </div>

    <div>
      <p class="text-xs text-slate-400">${safePayerLabel}</p>
      <h2 class="text-xl font-black text-white">${safeSchoolName}</h2>
      <p class="text-xs text-slate-400 mt-1 font-mono">${safeRefDisplay}</p>
    </div>

    <div class="p-4 rounded-2xl bg-slate-950/70 border border-slate-700/80 flex items-center justify-between">
      <div>
        <p class="text-[11px] font-semibold text-slate-400">Total Payable Amount</p>
        <p class="text-xs text-slate-500">Includes secure checkout fees</p>
      </div>
      <div class="text-right">
        <span class="text-2xl font-black text-emerald-400">₦${amountNaira.toLocaleString()}</span>
        <span class="block text-[10px] text-slate-500 font-mono">NGN</span>
      </div>
    </div>

    <div class="space-y-3">
      <p class="text-xs font-bold text-slate-300">Select Test Payment Channel:</p>
      <div class="grid grid-cols-2 gap-2 text-xs">
        <div class="p-3 rounded-xl bg-slate-700/50 border border-emerald-500/50 text-emerald-300 font-semibold flex items-center gap-2">
          <span class="w-2 h-2 rounded-full bg-emerald-400"></span>
          Card / Debit
        </div>
        <div class="p-3 rounded-xl bg-slate-700/30 border border-slate-600/50 text-slate-300 flex items-center gap-2">
          <span class="w-2 h-2 rounded-full bg-slate-500"></span>
          Bank Transfer
        </div>
        <div class="p-3 rounded-xl bg-slate-700/30 border border-slate-600/50 text-slate-300 flex items-center gap-2">
          <span class="w-2 h-2 rounded-full bg-slate-500"></span>
          USSD
        </div>
        <div class="p-3 rounded-xl bg-slate-700/30 border border-slate-600/50 text-slate-300 flex items-center gap-2">
          <span class="w-2 h-2 rounded-full bg-slate-500"></span>
          USDC / Crypto
        </div>
      </div>
    </div>

    <form method="POST" action="/api/v1/webhooks/bachs-demo-checkout/complete" class="space-y-3 pt-2">
      <input type="hidden" name="ref" value="${safeRefAttr}" />
      <input type="hidden" name="internal" value="${safeInternalAttr}" />
      <input type="hidden" name="amount" value="${amountKobo}" />
      <input type="hidden" name="school" value="${safeSchoolAttr}" />

      <button type="submit" class="w-full py-3.5 px-4 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-extrabold text-sm transition shadow-lg shadow-emerald-500/20 cursor-pointer">
        Simulate Successful Payment (Instant Webhook)
      </button>

      <a href="${safeCancelHref}" class="block text-center text-xs text-slate-400 hover:text-white py-2">
        Cancel and return to BursarIQ
      </a>
    </form>
  </div>
</body>
</html>`;

  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  return res.send(html);
}

/**
 * Handle completion of Bachs Demo Checkout
 * Strictly binds to an existing PENDING platform_payments record (never trusts client-supplied amount/school).
 */
export async function handleBachsDemoCheckoutComplete(req: Request, res: Response) {
  if (process.env.NODE_ENV === 'production' && process.env.ALLOW_SANDBOX_PAYMENTS !== 'true') {
    return res.status(403).json({ error: 'SANDBOX_DISABLED', message: 'Demo checkout simulator is disabled in production.' });
  }

  const ref = typeof req.body?.ref === 'string' ? req.body.ref.trim() : '';
  const internal = typeof req.body?.internal === 'string' ? req.body.internal.trim() : '';

  if (!ref && !internal) {
    return res.status(400).json({ error: 'MISSING_REFERENCE', message: 'Checkout payment reference is required.' });
  }

  let platPayment = db.prepare(`
    SELECT * FROM platform_payments
    WHERE (provider_reference = ? OR internal_reference = ?) AND status = 'PENDING'
    LIMIT 1
  `).get(ref || '__none__', internal || '__none__') as any;

  if (!platPayment && isPgConnected()) {
    const pgRow = await queryPg(`
      SELECT * FROM platform_payments
      WHERE (provider_reference = $1 OR internal_reference = $2) AND status = 'PENDING'
      LIMIT 1
    `, [ref || '__none__', internal || '__none__']);
    if (pgRow && pgRow.rows.length > 0) platPayment = pgRow.rows[0];
  }

  if (!platPayment) {
    // Check Open Public CBT Order (Independent Candidate Bachs.io Checkout)
    let openCbtOrder: any = null;
    try {
      openCbtOrder = db.prepare(`
        SELECT * FROM public_cbt_orders
        WHERE (provider_reference = ? OR internal_reference = ?) AND payment_status = 'PENDING'
        LIMIT 1
      `).get(ref || '__none__', internal || '__none__') as any;
    } catch {}
    if (!openCbtOrder && isPgConnected()) {
      const pgOrder = await queryPg(`
        SELECT * FROM public_cbt_orders
        WHERE (provider_reference = $1 OR internal_reference = $2) AND payment_status = 'PENDING'
        LIMIT 1
      `, [ref || '__none__', internal || '__none__']);
      if (pgOrder && pgOrder.rows.length > 0) openCbtOrder = pgOrder.rows[0];
    }

    if (openCbtOrder) {
      const nowIso = new Date().toISOString();
      const resolvedRef = ref || openCbtOrder.provider_reference || internal || 'bch_ocbt_sim';
      try {
        db.prepare(`
          UPDATE public_cbt_orders
          SET payment_status = 'PAID',
              provider_reference = COALESCE(?, provider_reference),
              paid_at = ?,
              updated_at = CURRENT_TIMESTAMP
          WHERE id = ?
        `).run(resolvedRef, nowIso, openCbtOrder.id);
      } catch {}
      if (isPgConnected()) {
        await queryPg(`
          UPDATE public_cbt_orders
          SET payment_status = 'PAID',
              provider_reference = COALESCE($1, provider_reference),
              paid_at = $2,
              updated_at = CURRENT_TIMESTAMP
          WHERE id = $3
        `, [resolvedRef, nowIso, openCbtOrder.id]);
      }

      logAudit({
        actorId: null,
        actorEmail: 'bachs_demo_checkout@system.local',
        schoolId: null,
        action: 'OPEN_CBT_ORDER_PAID_SANDBOX',
        entity: 'public_cbt_orders',
        entityId: openCbtOrder.id,
        metadata: { simulated: true, provider: 'BACHS', packageCode: openCbtOrder.package_code },
      });

      return res.redirect(`/?open_cbt_status=success&open_cbt_ref=${encodeURIComponent(resolvedRef)}#open-cbt`);
    }

    return res.status(404).json({
      error: 'PENDING_CHECKOUT_NOT_FOUND',
      message: 'No matching pending checkout session found for this reference.',
    });
  }

  const schoolId = platPayment.school_id;
  const authoritativeAmount = Number(platPayment.amount) || 0;
  const targetSchool = db.prepare('SELECT * FROM schools WHERE id = ?').get(schoolId) as any;

  if (targetSchool) {
    const planId = platPayment.plan_id || targetSchool.current_plan_id || 'plan_standard';
    const plan = db.prepare('SELECT * FROM subscription_plans WHERE id = ?').get(planId) as any;

    const endDateObj = new Date();
    endDateObj.setFullYear(endDateObj.getFullYear() + 1);
    const newEndDateStr = endDateObj.toISOString().slice(0, 10);
    const nowIso = new Date().toISOString();

    db.prepare(`
      UPDATE platform_payments SET
        status = 'SUCCESS',
        paid_at = ?,
        provider_reference = COALESCE(?, provider_reference),
        updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(nowIso, ref || platPayment.provider_reference || 'bch_simulated_success', platPayment.id);

    await queryPg(`
      UPDATE platform_payments SET
        status = 'SUCCESS',
        paid_at = $1,
        provider_reference = COALESCE($2, provider_reference),
        updated_at = CURRENT_TIMESTAMP
      WHERE id = $3
    `, [nowIso, ref || platPayment.provider_reference || 'bch_simulated_success', platPayment.id]);

    const finalPaid = authoritativeAmount || plan?.price || 0;
    db.prepare(`
      UPDATE school_subscriptions SET
        status = 'ACTIVE',
        end_date = ?,
        expiry_date = ?,
        renewal_date = ?,
        amount_paid = ?,
        updated_at = CURRENT_TIMESTAMP
      WHERE school_id = ? AND (status = 'ACTIVE' OR status = 'TRIAL' OR status = 'EXPIRED')
    `).run(newEndDateStr, newEndDateStr, newEndDateStr, finalPaid, schoolId);

    await queryPg(`
      UPDATE school_subscriptions SET
        status = 'ACTIVE',
        end_date = $1,
        expiry_date = $1,
        renewal_date = $1,
        amount_paid = $2,
        updated_at = CURRENT_TIMESTAMP
      WHERE school_id = $3 AND (status = 'ACTIVE' OR status = 'TRIAL' OR status = 'EXPIRED')
    `, [newEndDateStr, finalPaid, schoolId]);

    db.prepare(`
      UPDATE schools SET
        status = 'ACTIVE',
        subscription_end_date = ?,
        updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(newEndDateStr, schoolId);

    await queryPg(`
      UPDATE schools SET
        status = 'ACTIVE',
        subscription_end_date = $1,
        updated_at = CURRENT_TIMESTAMP
      WHERE id = $2
    `, [newEndDateStr, schoolId]);

    logAudit({
      actorId: null,
      actorEmail: 'bachs_demo_checkout@system.local',
      schoolId,
      action: 'SAAS_SUBSCRIPTION_ACTIVATED_WEBHOOK',
      entity: 'PLATFORM_PAYMENT',
      entityId: platPayment.id,
      metadata: { simulated: true, provider: 'BACHS', newEndDate: newEndDateStr },
    });
  }

  return res.redirect(`/?status=success&ref=${encodeURIComponent(ref || internal || 'demo')}`);
}

/**
 * Dedicated Bachs.io Webhook Handler for POST /api/webhooks/bachs
 */
export async function handleBachsWebhook(req: Request, res: Response) {
  req.params = req.params || {};
  req.params.provider = 'BACHS';
  return handlePaymentWebhook(req, res);
}
