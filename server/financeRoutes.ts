import express from 'express';
import crypto from 'node:crypto';
import { cacheDb, db, getPgPool, isPgConnected, queryPg } from './db.ts';
import {
  requireAuth,
  requireTenant,
  requireRole,
  type AuthenticatedRequest,
} from './tenantMiddleware.ts';
import { logAudit } from './audit.ts';
import {
  toKobo,
  toNaira,
  calculateItemsSubtotalKobo,
  calculateDiscountKobo,
  determineInvoiceStatus,
  generateInvoiceNumber,
  generatePaymentReference,
} from './financeUtils.ts';
import {
  ACADEMIC_READ_ROLES,
  canAccessStudent,
  getAuthorizedStudentIds,
  getEffectiveRoleName,
  getSchoolAcademicSettings,
} from './accessControl.ts';
import { wrapRouterAsync, sanitizeCsvCell, safeClientError } from './securityUtils.ts';
import { generateInternalPaymentReference, generateReceiptNumber } from './paymentService.ts';

export const financeRouter = express.Router();
wrapRouterAsync(financeRouter);

// Allowed financial management roles
const FINANCIAL_ADMIN_ROLES = ['SUPER_ADMIN', 'SCHOOL_OWNER', 'SCHOOL_ADMIN', 'BURSAR'];

const VALID_BILLING_CYCLES = ['PER_TERM', 'PER_SEMESTER', 'PER_SESSION', 'ONE_TIME'] as const;

const DEFAULT_FEE_CATEGORIES: Array<{ name: string; description: string }> = [
  { name: 'School Fees / Tuition', description: 'Core academic tuition charge per term, semester, or session' },
  { name: 'PTA Fees', description: 'Parent-Teacher Association levy and welfare dues' },
  { name: 'Hostel / Boarding Fees', description: 'Student accommodation, boarding, and hostel maintenance' },
  { name: 'Examination Fees', description: 'Internal assessment, CBT, and external examination charges' },
  { name: 'Development Levy', description: 'Infrastructure, facilities upgrade, and capital development fee' },
  { name: 'Uniform & Books', description: 'School uniforms, sportswear, textbooks, and stationery pack' },
  { name: 'Transport / School Bus', description: 'Optional student shuttle and bus route service' },
  { name: 'Lab & ICT Practical', description: 'Science laboratory consumables and computer/ICT access' },
  { name: 'Medical & Health Fee', description: 'Clinic, first aid, and student health insurance levy' },
  { name: 'Sports & Extracurricular', description: 'Inter-house sports, clubs, and cultural activities' },
  { name: 'Acceptance / Registration Fee', description: 'New intake registration, ID card, and onboarding fee' },
];

function resolveOrCreateCategoryId(schoolId: string, categoryId?: string | null, categoryName?: string | null): string | null {
  if (categoryId && typeof categoryId === 'string' && categoryId.trim()) {
    const found = db.prepare(`SELECT id FROM fee_categories WHERE id = ? AND school_id = ?`).get(categoryId.trim(), schoolId) as any;
    if (found) return found.id;
  }
  if (categoryName && typeof categoryName === 'string' && categoryName.trim()) {
    const cleanName = categoryName.trim().slice(0, 120);
    const existing = db
      .prepare(`SELECT id FROM fee_categories WHERE school_id = ? AND LOWER(name) = LOWER(?)`)
      .get(schoolId, cleanName) as any;
    if (existing) return existing.id;

    const newId = `cat_${crypto.randomBytes(8).toString('hex')}`;
    db.prepare(`
      INSERT INTO fee_categories (id, school_id, name, description, status)
      VALUES (?, ?, ?, ?, 'ACTIVE')
    `).run(newId, schoolId, cleanName, 'Custom school payment category');
    return newId;
  }
  return null;
}

async function checkFeeReadPolicy(req: AuthenticatedRequest, res: any): Promise<boolean> {
  const role = getEffectiveRoleName(req);
  const schoolId = req.targetSchoolId!;
  if (role === 'TEACHER') {
    const settings = await getSchoolAcademicSettings(schoolId);
    if (!settings.teachers_can_view_fees) {
      res.status(403).json({
        error: 'FEE_VISIBILITY_DISABLED',
        message: 'School policy restricts teacher access to student fee records.',
      });
      return false;
    }
  } else if (role === 'STUDENT') {
    const settings = await getSchoolAcademicSettings(schoolId);
    if (!settings.students_can_view_fees) {
      res.status(403).json({
        error: 'FEE_VISIBILITY_DISABLED',
        message: 'School policy restricts student access to fee records.',
      });
      return false;
    }
  }
  return true;
}

// ==============================================================================
// 1. FEE CATEGORIES
// ==============================================================================

// GET /api/v1/school/fee-categories
financeRouter.get(
  '/fee-categories',
  requireAuth,
  requireTenant,
  requireRole(ACADEMIC_READ_ROLES),
  async (req: AuthenticatedRequest, res) => {
    if (!(await checkFeeReadPolicy(req, res))) return;
    const schoolId = req.targetSchoolId!;
    const categories = db
      .prepare(
        `SELECT * FROM fee_categories WHERE school_id = ? ORDER BY name ASC`
      )
      .all(schoolId);

    return res.json({ success: true, count: categories.length, categories });
  }
);

// POST /api/v1/school/fee-categories
financeRouter.post(
  '/fee-categories',
  requireAuth,
  requireTenant,
  requireRole(FINANCIAL_ADMIN_ROLES),
  (req: AuthenticatedRequest, res) => {
    const schoolId = req.targetSchoolId!;
    const { name, description, status = 'ACTIVE' } = req.body;

    if (!name || typeof name !== 'string' || !name.trim()) {
      return res.status(400).json({ error: 'MISSING_NAME', message: 'Category name is required.' });
    }

    const trimmedName = name.trim();

    // Check duplicate name within school
    const existing = db
      .prepare(`SELECT id FROM fee_categories WHERE school_id = ? AND LOWER(name) = LOWER(?)`)
      .get(schoolId, trimmedName);

    if (existing) {
      return res.status(409).json({
        error: 'DUPLICATE_CATEGORY',
        message: `A fee category with name "${trimmedName}" already exists for this school.`,
      });
    }

    const id = `cat_${crypto.randomBytes(8).toString('hex')}`;
    db.prepare(`
      INSERT INTO fee_categories (id, school_id, name, description, status)
      VALUES (?, ?, ?, ?, ?)
    `).run(id, schoolId, trimmedName, description || null, status);

    logAudit({
      actorId: req.user?.id,
      actorEmail: req.user?.email,
      schoolId,
      action: 'CREATE_FEE_CATEGORY',
      entity: 'FEE_CATEGORY',
      entityId: id,
      ipAddress: req.ip,
      metadata: { name: trimmedName, status },
    });

    const created = db.prepare(`SELECT * FROM fee_categories WHERE id = ? AND school_id = ?`).get(id, schoolId);
    return res.status(201).json({ success: true, category: created });
  }
);

// PUT /api/v1/school/fee-categories/:id
financeRouter.put(
  '/fee-categories/:id',
  requireAuth,
  requireTenant,
  requireRole(FINANCIAL_ADMIN_ROLES),
  (req: AuthenticatedRequest, res) => {
    const schoolId = req.targetSchoolId!;
    const { id } = req.params;
    const { name, description, status } = req.body;

    const cat = db.prepare(`SELECT * FROM fee_categories WHERE id = ? AND school_id = ?`).get(id, schoolId) as any;
    if (!cat) {
      return res.status(404).json({ error: 'NOT_FOUND', message: 'Fee category not found in your school.' });
    }

    if (name && name.trim()) {
      const trimmed = name.trim();
      const duplicate = db
        .prepare(`SELECT id FROM fee_categories WHERE school_id = ? AND LOWER(name) = LOWER(?) AND id != ?`)
        .get(schoolId, trimmed, id);
      if (duplicate) {
        return res.status(409).json({ error: 'DUPLICATE_CATEGORY', message: `Fee category "${trimmed}" already exists.` });
      }
    }

    db.prepare(`
      UPDATE fee_categories SET
        name = COALESCE(?, name),
        description = COALESCE(?, description),
        status = COALESCE(?, status),
        updated_at = CURRENT_TIMESTAMP
      WHERE id = ? AND school_id = ?
    `).run(name?.trim() || null, description !== undefined ? description : null, status || null, id, schoolId);

    logAudit({
      actorId: req.user?.id,
      actorEmail: req.user?.email,
      schoolId,
      action: 'UPDATE_FEE_CATEGORY',
      entity: 'FEE_CATEGORY',
      entityId: id,
      ipAddress: req.ip,
      metadata: { name, status },
    });

    const updated = db.prepare(`SELECT * FROM fee_categories WHERE id = ? AND school_id = ?`).get(id, schoolId);
    return res.json({ success: true, category: updated });
  }
);

// DELETE /api/v1/school/fee-categories/:id
financeRouter.delete(
  '/fee-categories/:id',
  requireAuth,
  requireTenant,
  requireRole(FINANCIAL_ADMIN_ROLES),
  (req: AuthenticatedRequest, res) => {
    const schoolId = req.targetSchoolId!;
    const { id } = req.params;

    const cat = db.prepare(`SELECT * FROM fee_categories WHERE id = ? AND school_id = ?`).get(id, schoolId);
    if (!cat) {
      return res.status(404).json({ error: 'NOT_FOUND', message: 'Fee category not found in your school.' });
    }

    // Check if category is used in active fee structures or invoices
    const usedInFs = db.prepare(`SELECT COUNT(*) as c FROM fee_structure_items WHERE fee_category_id = ? AND school_id = ?`).get(id, schoolId) as { c: number };
    const usedInInv = db.prepare(`SELECT COUNT(*) as c FROM invoice_items WHERE fee_category_id = ? AND school_id = ?`).get(id, schoolId) as { c: number };

    if (usedInFs.c > 0 || usedInInv.c > 0) {
      // Soft-delete / deactivate instead to protect historical financial integrity
      db.prepare(`UPDATE fee_categories SET status = 'INACTIVE', updated_at = CURRENT_TIMESTAMP WHERE id = ? AND school_id = ?`).run(id, schoolId);
      return res.json({
        success: true,
        message: 'Fee category is referenced in fee structures or invoices. Deactivated to preserve financial audit trail.',
      });
    }

    db.prepare(`DELETE FROM fee_categories WHERE id = ? AND school_id = ?`).run(id, schoolId);

    logAudit({
      actorId: req.user?.id,
      actorEmail: req.user?.email,
      schoolId,
      action: 'DELETE_FEE_CATEGORY',
      entity: 'FEE_CATEGORY',
      entityId: id,
      ipAddress: req.ip,
    });

    return res.json({ success: true, message: 'Fee category deleted.' });
  }
);

// POST /api/v1/school/fee-categories/seed-defaults (1-click starter payment categories for a school)
financeRouter.post(
  '/fee-categories/seed-defaults',
  requireAuth,
  requireTenant,
  requireRole(FINANCIAL_ADMIN_ROLES),
  (req: AuthenticatedRequest, res) => {
    const schoolId = req.targetSchoolId!;
    const requestedNames: string[] | undefined = Array.isArray(req.body?.names) ? req.body.names : undefined;

    const candidates = requestedNames && requestedNames.length > 0
      ? DEFAULT_FEE_CATEGORIES.filter((c) => requestedNames.some((n) => String(n).toLowerCase() === c.name.toLowerCase()))
      : DEFAULT_FEE_CATEGORIES;

    const created: any[] = [];
    for (const item of candidates) {
      const exists = db
        .prepare(`SELECT id FROM fee_categories WHERE school_id = ? AND LOWER(name) = LOWER(?)`)
        .get(schoolId, item.name);
      if (exists) continue;
      const id = `cat_${crypto.randomBytes(8).toString('hex')}`;
      db.prepare(`
        INSERT INTO fee_categories (id, school_id, name, description, status)
        VALUES (?, ?, ?, ?, 'ACTIVE')
      `).run(id, schoolId, item.name, item.description);
      created.push({ id, name: item.name, description: item.description, status: 'ACTIVE' });
    }

    logAudit({
      actorId: req.user?.id,
      actorEmail: req.user?.email,
      schoolId,
      action: 'SEED_DEFAULT_FEE_CATEGORIES',
      entity: 'FEE_CATEGORY',
      entityId: schoolId,
      ipAddress: req.ip,
      metadata: { createdCount: created.length },
    });

    const categories = db.prepare(`SELECT * FROM fee_categories WHERE school_id = ? ORDER BY name ASC`).all(schoolId);
    return res.status(201).json({
      success: true,
      createdCount: created.length,
      message: created.length > 0
        ? `Added ${created.length} standard payment ${created.length === 1 ? 'category' : 'categories'}.`
        : 'All standard payment categories are already set up.',
      categories,
    });
  }
);

// ==============================================================================
// 2. FEE STRUCTURES & TEMPLATES
// ==============================================================================

// GET /api/v1/school/fee-structures
financeRouter.get(
  '/fee-structures',
  requireAuth,
  requireTenant,
  requireRole(ACADEMIC_READ_ROLES),
  async (req: AuthenticatedRequest, res) => {
    if (!(await checkFeeReadPolicy(req, res))) return;
    const schoolId = req.targetSchoolId!;
    const { class_id, session_id, term_id } = req.query;

    let sql = `
      SELECT fs.*,
             c.name as class_name,
             s.name as session_name,
             t.name as term_name
      FROM fee_structures fs
      LEFT JOIN classes c ON fs.class_id = c.id
      LEFT JOIN academic_sessions s ON fs.academic_session_id = s.id
      LEFT JOIN terms t ON fs.term_id = t.id
      WHERE fs.school_id = ?
    `;
    const params: any[] = [schoolId];

    if (class_id) {
      sql += ` AND fs.class_id = ?`;
      params.push(class_id);
    }
    if (session_id) {
      sql += ` AND fs.academic_session_id = ?`;
      params.push(session_id);
    }
    if (term_id) {
      sql += ` AND fs.term_id = ?`;
      params.push(term_id);
    }

    sql += ` ORDER BY fs.created_at DESC`;

    const structures = db.prepare(sql).all(...params) as any[];

    // Fetch items for each structure
    const fullStructures = structures.map((fs) => {
      const items = db.prepare(`
        SELECT fsi.*, fc.name as category_name
        FROM fee_structure_items fsi
        LEFT JOIN fee_categories fc ON fsi.fee_category_id = fc.id
        WHERE fsi.fee_structure_id = ? AND fsi.school_id = ?
        ORDER BY fsi.compulsory DESC, fc.name ASC
      `).all(fs.id, schoolId) as any[];

      const totalKobo = items.reduce((sum, item) => sum + (Number(item.amount) || 0), 0);
      return {
        ...fs,
        items,
        total_amount: totalKobo,
        total_naira: toNaira(totalKobo),
      };
    });

    return res.json({ success: true, count: fullStructures.length, feeStructures: fullStructures });
  }
);

// POST /api/v1/school/fee-structures
financeRouter.post(
  '/fee-structures',
  requireAuth,
  requireTenant,
  requireRole(FINANCIAL_ADMIN_ROLES),
  (req: AuthenticatedRequest, res) => {
    const schoolId = req.targetSchoolId!;
    const {
      name,
      description,
      class_id,
      academic_session_id,
      term_id,
      billing_cycle = 'PER_TERM',
      items, // array of { fee_category_id?, category_name?, amount (naira string/number) or amount_kobo, compulsory, due_date, description }
    } = req.body;

    if (!name || typeof name !== 'string' || !name.trim()) {
      return res.status(400).json({ error: 'MISSING_NAME', message: 'Fee structure name is required.' });
    }

    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'MISSING_ITEMS', message: 'At least one fee line item is required.' });
    }

    const cycle = VALID_BILLING_CYCLES.includes(String(billing_cycle).toUpperCase() as any)
      ? String(billing_cycle).toUpperCase()
      : 'PER_TERM';

    // Verify class, session, term belong to this school if provided
    if (class_id) {
      const cls = db.prepare(`SELECT id FROM classes WHERE id = ? AND school_id = ?`).get(class_id, schoolId);
      if (!cls) return res.status(400).json({ error: 'INVALID_CLASS', message: 'Selected class/level does not exist in your school.' });
    }
    if (academic_session_id) {
      const ses = db.prepare(`SELECT id FROM academic_sessions WHERE id = ? AND school_id = ?`).get(academic_session_id, schoolId);
      if (!ses) return res.status(400).json({ error: 'INVALID_SESSION', message: 'Selected academic session does not exist in your school.' });
    }
    if (term_id) {
      const trm = db.prepare(`SELECT id FROM terms WHERE id = ? AND school_id = ?`).get(term_id, schoolId);
      if (!trm) return res.status(400).json({ error: 'INVALID_TERM', message: 'Selected term/semester does not exist in your school.' });
    }

    // Validate & resolve each line item's category and exact integer kobo amount
    const resolvedItems: Array<{
      fee_category_id: string;
      amount: number;
      compulsory: number;
      due_date: string | null;
      description: string | null;
    }> = [];

    for (const it of items) {
      const catId = resolveOrCreateCategoryId(schoolId, it.fee_category_id, it.category_name || it.description);
      if (!catId) {
        return res.status(400).json({
          error: 'MISSING_CATEGORY',
          message: 'Each fee line must select or name a valid payment category.',
        });
      }
      const koboVal = it.amount_kobo !== undefined ? Math.round(Number(it.amount_kobo)) : toKobo(it.amount ?? 0);
      if (!Number.isFinite(koboVal) || koboVal < 0) {
        return res.status(400).json({ error: 'INVALID_AMOUNT', message: 'Fee amount cannot be negative.' });
      }
      resolvedItems.push({
        fee_category_id: catId,
        amount: koboVal,
        compulsory: it.compulsory === false ? 0 : 1,
        due_date: it.due_date || null,
        description: it.description ? String(it.description).trim() : null,
      });
    }

    const structureId = `fs_${crypto.randomBytes(8).toString('hex')}`;

    db.exec('BEGIN TRANSACTION;');
    let totalKobo = 0;
    try {
      db.prepare(`
        INSERT INTO fee_structures (id, school_id, class_id, academic_session_id, term_id, name, description, billing_cycle, status)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE')
      `).run(
        structureId,
        schoolId,
        class_id || null,
        academic_session_id || null,
        term_id || null,
        name.trim(),
        description ? String(description).trim() : null,
        cycle
      );

      const insertItemStmt = db.prepare(`
        INSERT INTO fee_structure_items (id, school_id, fee_structure_id, fee_category_id, amount, compulsory, due_date, description)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);

      for (const it of resolvedItems) {
        const itemId = `fsi_${crypto.randomBytes(8).toString('hex')}`;
        insertItemStmt.run(
          itemId,
          schoolId,
          structureId,
          it.fee_category_id,
          it.amount,
          it.compulsory,
          it.due_date,
          it.description
        );
        totalKobo += it.amount;
      }

      db.exec('COMMIT;');
    } catch (err: any) {
      try { db.exec('ROLLBACK;'); } catch {}
      return res.status(500).json({ error: 'CREATE_STRUCTURE_FAILED', message: safeClientError(err) });
    }

    logAudit({
      actorId: req.user?.id,
      actorEmail: req.user?.email,
      schoolId,
      action: 'CREATE_FEE_STRUCTURE',
      entity: 'FEE_STRUCTURE',
      entityId: structureId,
      ipAddress: req.ip,
      metadata: { name: name.trim(), billing_cycle: cycle, totalKobo, itemCount: resolvedItems.length },
    });

    const createdItems = db.prepare(`
      SELECT fsi.*, fc.name as category_name
      FROM fee_structure_items fsi
      LEFT JOIN fee_categories fc ON fsi.fee_category_id = fc.id
      WHERE fsi.fee_structure_id = ? AND fsi.school_id = ?
    `).all(structureId, schoolId);

    const created = db.prepare(`
      SELECT fs.*, c.name as class_name, s.name as session_name, t.name as term_name
      FROM fee_structures fs
      LEFT JOIN classes c ON fs.class_id = c.id
      LEFT JOIN academic_sessions s ON fs.academic_session_id = s.id
      LEFT JOIN terms t ON fs.term_id = t.id
      WHERE fs.id = ? AND fs.school_id = ?
    `).get(structureId, schoolId) as any;

    return res.status(201).json({
      success: true,
      feeStructure: {
        ...created,
        items: createdItems,
        total_amount: totalKobo,
        total_naira: toNaira(totalKobo),
      },
    });
  }
);

// PUT /api/v1/school/fee-structures/:id (Edit existing fee structure & replace its itemized fees)
financeRouter.put(
  '/fee-structures/:id',
  requireAuth,
  requireTenant,
  requireRole(FINANCIAL_ADMIN_ROLES),
  (req: AuthenticatedRequest, res) => {
    const schoolId = req.targetSchoolId!;
    const { id } = req.params;
    const {
      name,
      description,
      class_id,
      academic_session_id,
      term_id,
      billing_cycle,
      status,
      items,
    } = req.body;

    const existing = db.prepare(`SELECT * FROM fee_structures WHERE id = ? AND school_id = ?`).get(id, schoolId) as any;
    if (!existing) {
      return res.status(404).json({ error: 'NOT_FOUND', message: 'Fee structure not found in your school.' });
    }

    if (name !== undefined && (!String(name).trim())) {
      return res.status(400).json({ error: 'MISSING_NAME', message: 'Fee structure name cannot be empty.' });
    }

    if (class_id) {
      const cls = db.prepare(`SELECT id FROM classes WHERE id = ? AND school_id = ?`).get(class_id, schoolId);
      if (!cls) return res.status(400).json({ error: 'INVALID_CLASS', message: 'Selected class/level does not exist in your school.' });
    }
    if (academic_session_id) {
      const ses = db.prepare(`SELECT id FROM academic_sessions WHERE id = ? AND school_id = ?`).get(academic_session_id, schoolId);
      if (!ses) return res.status(400).json({ error: 'INVALID_SESSION', message: 'Selected academic session does not exist in your school.' });
    }
    if (term_id) {
      const trm = db.prepare(`SELECT id FROM terms WHERE id = ? AND school_id = ?`).get(term_id, schoolId);
      if (!trm) return res.status(400).json({ error: 'INVALID_TERM', message: 'Selected term/semester does not exist in your school.' });
    }

    const nextCycle = billing_cycle && VALID_BILLING_CYCLES.includes(String(billing_cycle).toUpperCase() as any)
      ? String(billing_cycle).toUpperCase()
      : existing.billing_cycle || 'PER_TERM';
    const nextStatus = status === 'INACTIVE' || status === 'ACTIVE' ? status : existing.status || 'ACTIVE';

    let resolvedItems: Array<{
      fee_category_id: string;
      amount: number;
      compulsory: number;
      due_date: string | null;
      description: string | null;
    }> | null = null;

    if (Array.isArray(items)) {
      if (items.length === 0) {
        return res.status(400).json({ error: 'MISSING_ITEMS', message: 'Fee structure must have at least one fee item.' });
      }
      resolvedItems = [];
      for (const it of items) {
        const catId = resolveOrCreateCategoryId(schoolId, it.fee_category_id, it.category_name || it.description);
        if (!catId) {
          return res.status(400).json({ error: 'MISSING_CATEGORY', message: 'Each fee line must have a valid category.' });
        }
        const koboVal = it.amount_kobo !== undefined ? Math.round(Number(it.amount_kobo)) : toKobo(it.amount ?? 0);
        if (!Number.isFinite(koboVal) || koboVal < 0) {
          return res.status(400).json({ error: 'INVALID_AMOUNT', message: 'Fee amount cannot be negative.' });
        }
        resolvedItems.push({
          fee_category_id: catId,
          amount: koboVal,
          compulsory: it.compulsory === false ? 0 : 1,
          due_date: it.due_date || null,
          description: it.description ? String(it.description).trim() : null,
        });
      }
    }

    db.exec('BEGIN TRANSACTION;');
    try {
      db.prepare(`
        UPDATE fee_structures SET
          name = ?,
          description = ?,
          class_id = ?,
          academic_session_id = ?,
          term_id = ?,
          billing_cycle = ?,
          status = ?,
          updated_at = CURRENT_TIMESTAMP
        WHERE id = ? AND school_id = ?
      `).run(
        name !== undefined ? String(name).trim() : existing.name,
        description !== undefined ? (description ? String(description).trim() : null) : existing.description,
        class_id !== undefined ? (class_id || null) : existing.class_id,
        academic_session_id !== undefined ? (academic_session_id || null) : existing.academic_session_id,
        term_id !== undefined ? (term_id || null) : existing.term_id,
        nextCycle,
        nextStatus,
        id,
        schoolId
      );

      if (resolvedItems) {
        db.prepare(`DELETE FROM fee_structure_items WHERE fee_structure_id = ? AND school_id = ?`).run(id, schoolId);
        const insertItemStmt = db.prepare(`
          INSERT INTO fee_structure_items (id, school_id, fee_structure_id, fee_category_id, amount, compulsory, due_date, description)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `);
        for (const it of resolvedItems) {
          const itemId = `fsi_${crypto.randomBytes(8).toString('hex')}`;
          insertItemStmt.run(itemId, schoolId, id, it.fee_category_id, it.amount, it.compulsory, it.due_date, it.description);
        }
      }

      db.exec('COMMIT;');
    } catch (err: any) {
      try { db.exec('ROLLBACK;'); } catch {}
      return res.status(500).json({ error: 'UPDATE_STRUCTURE_FAILED', message: safeClientError(err) });
    }

    const updatedItems = db.prepare(`
      SELECT fsi.*, fc.name as category_name
      FROM fee_structure_items fsi
      LEFT JOIN fee_categories fc ON fsi.fee_category_id = fc.id
      WHERE fsi.fee_structure_id = ? AND fsi.school_id = ?
      ORDER BY fsi.compulsory DESC, fc.name ASC
    `).all(id, schoolId) as any[];
    const totalKobo = updatedItems.reduce((sum, item) => sum + (Number(item.amount) || 0), 0);

    const updated = db.prepare(`
      SELECT fs.*, c.name as class_name, s.name as session_name, t.name as term_name
      FROM fee_structures fs
      LEFT JOIN classes c ON fs.class_id = c.id
      LEFT JOIN academic_sessions s ON fs.academic_session_id = s.id
      LEFT JOIN terms t ON fs.term_id = t.id
      WHERE fs.id = ? AND fs.school_id = ?
    `).get(id, schoolId) as any;

    logAudit({
      actorId: req.user?.id,
      actorEmail: req.user?.email,
      schoolId,
      action: 'UPDATE_FEE_STRUCTURE',
      entity: 'FEE_STRUCTURE',
      entityId: id,
      ipAddress: req.ip,
      metadata: { name: updated.name, billing_cycle: nextCycle, totalKobo, itemCount: updatedItems.length },
    });

    return res.json({
      success: true,
      feeStructure: {
        ...updated,
        items: updatedItems,
        total_amount: totalKobo,
        total_naira: toNaira(totalKobo),
      },
    });
  }
);

// DELETE /api/v1/school/fee-structures/:id
financeRouter.delete(
  '/fee-structures/:id',
  requireAuth,
  requireTenant,
  requireRole(FINANCIAL_ADMIN_ROLES),
  (req: AuthenticatedRequest, res) => {
    const schoolId = req.targetSchoolId!;
    const { id } = req.params;

    const fs = db.prepare(`SELECT * FROM fee_structures WHERE id = ? AND school_id = ?`).get(id, schoolId);
    if (!fs) {
      return res.status(404).json({ error: 'NOT_FOUND', message: 'Fee structure not found.' });
    }

    // Requirement 5.E: Protected financial records - prevent deletion of fee structures tied to invoices
    const usedInInvoices = db.prepare(`SELECT COUNT(*) as c FROM invoices WHERE fee_structure_id = ? AND school_id = ?`).get(id, schoolId) as { c: number };
    if (usedInInvoices.c > 0) {
      db.prepare(`UPDATE fee_structures SET status = 'INACTIVE', updated_at = CURRENT_TIMESTAMP WHERE id = ? AND school_id = ?`).run(id, schoolId);
      logAudit({
        actorId: req.user?.id,
        actorEmail: req.user?.email,
        schoolId,
        action: 'DEACTIVATE_FEE_STRUCTURE',
        entity: 'FEE_STRUCTURE',
        entityId: id,
        ipAddress: req.ip,
        metadata: { reason: 'Deactivated due to linked invoices', linkedInvoices: usedInInvoices.c },
      });
      return res.json({
        success: true,
        message: `Fee structure is linked to ${usedInInvoices.c} student invoice(s). Status set to INACTIVE to preserve institutional financial ledger history.`,
      });
    }

    db.prepare(`DELETE FROM fee_structure_items WHERE fee_structure_id = ? AND school_id = ?`).run(id, schoolId);
    db.prepare(`DELETE FROM fee_structures WHERE id = ? AND school_id = ?`).run(id, schoolId);

    logAudit({
      actorId: req.user?.id,
      actorEmail: req.user?.email,
      schoolId,
      action: 'DELETE_FEE_STRUCTURE',
      entity: 'FEE_STRUCTURE',
      entityId: id,
      ipAddress: req.ip,
    });

    return res.json({ success: true, message: 'Fee structure deleted.' });
  }
);

// POST /api/v1/school/fee-structures/:id/clone (Copy existing fee structure into new term/session - Phase 2.11)
financeRouter.post(
  '/fee-structures/:id/clone',
  requireAuth,
  requireTenant,
  requireRole(FINANCIAL_ADMIN_ROLES),
  (req: AuthenticatedRequest, res) => {
    const schoolId = req.targetSchoolId!;
    const { id: sourceStructureId } = req.params;
    const {
      name,
      target_academic_session_id,
      target_term_id,
      target_class_id,
    } = req.body;

    const source = db.prepare(`SELECT * FROM fee_structures WHERE id = ? AND school_id = ?`).get(sourceStructureId, schoolId) as any;
    if (!source) {
      return res.status(404).json({ error: 'NOT_FOUND', message: 'Source fee structure not found in your school.' });
    }

    const sourceItems = db.prepare(`
      SELECT * FROM fee_structure_items WHERE fee_structure_id = ? AND school_id = ?
    `).all(sourceStructureId, schoolId) as any[];

    if (sourceItems.length === 0) {
      return res.status(400).json({ error: 'NO_ITEMS', message: 'Source fee structure has no line items to copy.' });
    }

    const newName = (name || `${source.name} (Copy)`).trim();
    const newStructureId = `fs_${crypto.randomBytes(8).toString('hex')}`;
    const newSessionId = target_academic_session_id || source.academic_session_id;
    const newTermId = target_term_id || source.term_id;
    const newClassId = target_class_id || source.class_id;

    db.exec('BEGIN TRANSACTION;');
    try {
      db.prepare(`
        INSERT INTO fee_structures (id, school_id, class_id, academic_session_id, term_id, name, description, status)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'ACTIVE')
      `).run(
        newStructureId,
        schoolId,
        newClassId,
        newSessionId,
        newTermId,
        newName,
        source.description ? `Copied from ${source.name}. ${source.description}` : `Copied from ${source.name}`
      );

      const insertItemStmt = db.prepare(`
        INSERT INTO fee_structure_items (id, school_id, fee_structure_id, fee_category_id, amount, compulsory, due_date, description)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);

      let totalKobo = 0;
      for (const it of sourceItems) {
        const newItemId = `fsi_${crypto.randomBytes(8).toString('hex')}`;
        insertItemStmt.run(
          newItemId,
          schoolId,
          newStructureId,
          it.fee_category_id,
          it.amount,
          it.compulsory,
          it.due_date || null,
          it.description || null
        );
        totalKobo += it.amount;
      }

      db.exec('COMMIT;');

      logAudit({
        actorId: req.user?.id,
        actorEmail: req.user?.email,
        schoolId,
        action: 'CLONE_FEE_STRUCTURE',
        entity: 'FEE_STRUCTURE',
        entityId: newStructureId,
        metadata: { sourceStructureId, newName, totalKobo, itemsCount: sourceItems.length },
      });

      const cloned = db.prepare(`SELECT * FROM fee_structures WHERE id = ? AND school_id = ?`).get(newStructureId, schoolId) as any;
      const clonedItems = db.prepare(`
        SELECT fsi.*, fc.name as category_name
        FROM fee_structure_items fsi
        LEFT JOIN fee_categories fc ON fsi.fee_category_id = fc.id
        WHERE fsi.fee_structure_id = ? AND fsi.school_id = ?
      `).all(newStructureId, schoolId);

      return res.status(201).json({
        success: true,
        message: `Fee structure "${newName}" copied successfully with ${sourceItems.length} itemized fee line items.`,
        feeStructure: {
          ...cloned,
          items: clonedItems,
          total_amount: totalKobo,
          total_naira: toNaira(totalKobo),
        },
      });
    } catch (err: any) {
      db.exec('ROLLBACK;');
      return res.status(500).json({ error: 'CLONE_FAILED', message: safeClientError(err) });
    }
  }
);

// ==============================================================================
// 3. STUDENT INVOICES
// ==============================================================================

// GET /api/v1/school/invoices
financeRouter.get(
  '/invoices',
  requireAuth,
  requireTenant,
  async (req: AuthenticatedRequest, res) => {
    if (!(await checkFeeReadPolicy(req, res))) return;
    const schoolId = req.targetSchoolId!;
    const roleName = getEffectiveRoleName(req);
    const allowedIds = await getAuthorizedStudentIds(req.user!.id, schoolId, roleName);
    const {
      student_id,
      class_id,
      academic_session_id,
      term_id,
      status,
      search,
      start_date,
      end_date,
      limit = '50',
      offset = '0',
    } = req.query;

    if (allowedIds !== null) {
      if (student_id && !allowedIds.includes(String(student_id))) {
        return res.status(403).json({
          error: 'UNAUTHORIZED_STUDENT_ACCESS',
          message: 'You are not authorized to view invoices for this student.',
        });
      }
      if (allowedIds.length === 0) {
        return res.json({ success: true, total: 0, count: 0, invoices: [] });
      }
    }

    let sql = `
      SELECT inv.*,
             s.full_name as student_name,
             s.first_name,
             s.last_name,
             s.admission_number,
             s.class_name,
             c.name as current_class_name,
             ses.name as session_name,
             t.name as term_name
      FROM invoices inv
      JOIN students s ON inv.student_id = s.id
      LEFT JOIN classes c ON inv.class_id = c.id
      LEFT JOIN academic_sessions ses ON inv.academic_session_id = ses.id
      LEFT JOIN terms t ON inv.term_id = t.id
      WHERE inv.school_id = ?
    `;
    const params: any[] = [schoolId];

    if (allowedIds !== null) {
      sql += ` AND inv.student_id IN (${allowedIds.map(() => '?').join(', ')})`;
      params.push(...allowedIds);
    }

    if (student_id) {
      sql += ` AND inv.student_id = ?`;
      params.push(student_id);
    }
    if (class_id) {
      sql += ` AND (inv.class_id = ? OR s.class_id = ?)`;
      params.push(class_id, class_id);
    }
    if (academic_session_id) {
      sql += ` AND inv.academic_session_id = ?`;
      params.push(academic_session_id);
    }
    if (term_id) {
      sql += ` AND inv.term_id = ?`;
      params.push(term_id);
    }
    if (status) {
      sql += ` AND inv.status = ?`;
      params.push(status);
    }
    if (search && typeof search === 'string' && search.trim()) {
      const term = `%${search.trim().toLowerCase()}%`;
      sql += ` AND (LOWER(inv.invoice_number) LIKE ? OR LOWER(s.full_name) LIKE ? OR LOWER(s.admission_number) LIKE ?)`;
      params.push(term, term, term);
    }
    if (start_date) {
      sql += ` AND inv.issue_date >= ?`;
      params.push(start_date);
    }
    if (end_date) {
      sql += ` AND inv.issue_date <= ?`;
      params.push(end_date);
    }

    // Get total count
    const countSql = sql.replace(/SELECT inv\.\*.*?FROM invoices inv/s, 'SELECT COUNT(*) as total FROM invoices inv');
    const totalRow = db.prepare(countSql).get(...params) as { total: number };

    sql += ` ORDER BY inv.created_at DESC LIMIT ? OFFSET ?`;
    params.push(parseInt(limit as string, 10) || 50, parseInt(offset as string, 10) || 0);

    const invoices = db.prepare(sql).all(...params) as any[];

    // Add naira helper representations and verify dynamic overdue status
    const mapped = invoices.map((inv) => {
      const dynamicStatus = determineInvoiceStatus(inv.total, inv.amount_paid, inv.due_date, inv.status);
      if (dynamicStatus !== inv.status && inv.status !== 'CANCELLED' && inv.status !== 'PAID') {
        db.prepare(`UPDATE invoices SET status = ? WHERE id = ? AND school_id = ?`).run(dynamicStatus, inv.id, schoolId);
        inv.status = dynamicStatus;
      }
      return {
        ...inv,
        subtotal_naira: toNaira(inv.subtotal),
        discount_naira: toNaira(inv.discount),
        total_naira: toNaira(inv.total),
        amount_paid_naira: toNaira(inv.amount_paid),
        balance_naira: toNaira(inv.balance),
      };
    });

    return res.json({
      success: true,
      total: totalRow?.total || 0,
      count: mapped.length,
      invoices: mapped,
    });
  }
);

// GET /api/v1/school/invoices/:id
financeRouter.get(
  '/invoices/:id',
  requireAuth,
  requireTenant,
  async (req: AuthenticatedRequest, res) => {
    if (!(await checkFeeReadPolicy(req, res))) return;
    const schoolId = req.targetSchoolId!;
    const { id } = req.params;

    const invoice = db.prepare(`
      SELECT inv.*,
             s.full_name as student_name,
             s.first_name,
             s.last_name,
             s.admission_number,
             s.class_name,
             s.gender as student_gender,
             c.name as class_official_name,
             ses.name as session_name,
             t.name as term_name,
             sch.name as school_name,
             sch.address as school_address,
             sch.phone as school_phone,
             sch.email as school_email,
             sch.website as school_website,
             sch.logo_url as school_logo_url
      FROM invoices inv
      JOIN students s ON inv.student_id = s.id
      JOIN schools sch ON inv.school_id = sch.id
      LEFT JOIN classes c ON inv.class_id = c.id
      LEFT JOIN academic_sessions ses ON inv.academic_session_id = ses.id
      LEFT JOIN terms t ON inv.term_id = t.id
      WHERE inv.id = ? AND inv.school_id = ?
    `).get(id, schoolId) as any;

    if (!invoice) {
      return res.status(404).json({ error: 'NOT_FOUND', message: 'Invoice not found in your school.' });
    }

    if (!(await canAccessStudent(req, invoice.student_id))) {
      return res.status(403).json({
        error: 'UNAUTHORIZED_STUDENT_ACCESS',
        message: 'You are not authorized to access this invoice.',
      });
    }

    // Line items
    const items = db.prepare(`
      SELECT ii.*, fc.name as category_name
      FROM invoice_items ii
      LEFT JOIN fee_categories fc ON ii.fee_category_id = fc.id
      WHERE ii.invoice_id = ? AND ii.school_id = ?
      ORDER BY ii.created_at ASC
    `).all(id, schoolId) as any[];

    // Discounts
    const discounts = db.prepare(`
      SELECT id.*, u.full_name as authorizer_name
      FROM invoice_discounts id
      LEFT JOIN users u ON id.authorized_by = u.id
      WHERE id.invoice_id = ? AND id.school_id = ?
      ORDER BY id.created_at ASC
    `).all(id, schoolId) as any[];

    // Payments
    const payments = db.prepare(`
      SELECT p.*, u.full_name as receiver_name
      FROM payments p
      LEFT JOIN users u ON p.received_by = u.id
      WHERE p.invoice_id = ? AND p.school_id = ?
      ORDER BY p.payment_date DESC, p.created_at DESC
    `).all(id, schoolId) as any[];

    return res.json({
      success: true,
      invoice: {
        ...invoice,
        subtotal_naira: toNaira(invoice.subtotal),
        discount_naira: toNaira(invoice.discount),
        total_naira: toNaira(invoice.total),
        amount_paid_naira: toNaira(invoice.amount_paid),
        balance_naira: toNaira(invoice.balance),
        items: items.map((it) => ({
          ...it,
          unit_amount_naira: toNaira(it.unit_amount),
          total_amount_naira: toNaira(it.total_amount),
        })),
        discounts: discounts.map((d) => ({
          ...d,
          amount_naira: toNaira(d.amount),
        })),
        payments: payments.map((p) => ({
          ...p,
          amount_naira: toNaira(p.amount),
        })),
      },
    });
  }
);

// POST /api/v1/school/invoices (Create single student invoice)
financeRouter.post(
  '/invoices',
  requireAuth,
  requireTenant,
  requireRole(FINANCIAL_ADMIN_ROLES),
  (req: AuthenticatedRequest, res) => {
    const schoolId = req.targetSchoolId!;
    const {
      student_id,
      academic_session_id,
      term_id,
      class_id,
      issue_date = new Date().toISOString().slice(0, 10),
      due_date,
      notes,
      items, // array of { fee_category_id, description, quantity, unit_amount (in kobo or naira) }
      discounts, // optional array of { type, amount, percentage, reason }
      status = 'ISSUED',
    } = req.body;

    if (!student_id) {
      return res.status(400).json({ error: 'MISSING_STUDENT', message: 'Student ID is required.' });
    }
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'MISSING_ITEMS', message: 'Invoice must contain at least one line item.' });
    }
    if (!due_date) {
      return res.status(400).json({ error: 'MISSING_DUE_DATE', message: 'Payment due date is required.' });
    }

    // Verify student belongs to this school
    const student = db.prepare(`SELECT * FROM students WHERE id = ? AND school_id = ?`).get(student_id, schoolId) as any;
    if (!student) {
      return res.status(404).json({ error: 'STUDENT_NOT_FOUND', message: 'Student not found in your school.' });
    }

    // Server-side deterministic calculation of subtotal in integer Kobo
    const calculatedItems = items.map((it) => {
      const qty = Math.max(1, Math.round(Number(it.quantity) || 1));
      const unitKobo = it.amount_kobo !== undefined ? Math.round(Number(it.amount_kobo)) : (it.unit_amount_kobo !== undefined ? Math.round(Number(it.unit_amount_kobo)) : toKobo(it.unit_amount !== undefined ? it.unit_amount : (it.amount || 0)));
      const totalKobo = unitKobo * qty;
      const resolvedCatId = resolveOrCreateCategoryId(schoolId, it.fee_category_id, it.category_name);
      return {
        id: `ii_${crypto.randomBytes(8).toString('hex')}`,
        fee_category_id: resolvedCatId,
        description: (it.description || it.category_name || 'Fee Item').trim(),
        quantity: qty,
        unit_amount: unitKobo,
        total_amount: totalKobo,
      };
    });

    const subtotalKobo = calculatedItems.reduce((acc, it) => acc + it.total_amount, 0);

    // Calculate discounts
    let totalDiscountKobo = 0;
    const discountRecords: any[] = [];
    if (Array.isArray(discounts)) {
      for (const d of discounts) {
        let discAmountKobo = 0;
        if (d.type === 'PERCENTAGE' && typeof d.percentage === 'number') {
          const clamped = Math.min(100, Math.max(0, d.percentage));
          discAmountKobo = Math.round((subtotalKobo * clamped) / 100);
        } else {
          discAmountKobo = d.amount_kobo !== undefined ? Math.round(Number(d.amount_kobo)) : toKobo(d.amount || 0);
        }
        if (discAmountKobo > 0) {
          totalDiscountKobo += discAmountKobo;
          discountRecords.push({
            id: `disc_${crypto.randomBytes(8).toString('hex')}`,
            type: d.type || 'FIXED',
            amount: discAmountKobo,
            percentage: d.percentage || null,
            reason: (d.reason || 'Fee discount').trim(),
          });
        }
      }
    }
    totalDiscountKobo = Math.min(subtotalKobo, totalDiscountKobo);

    const totalKobo = Math.max(0, subtotalKobo - totalDiscountKobo);
    const amountPaidKobo = 0;
    const balanceKobo = totalKobo;
    const computedStatus = determineInvoiceStatus(totalKobo, amountPaidKobo, due_date, status);

    // Generate unique school-scoped invoice number
    const countRow = db.prepare(`SELECT COUNT(*) as c FROM invoices WHERE school_id = ?`).get(schoolId) as { c: number };
    let seq = countRow.c + 1;
    let invoiceNumber = generateInvoiceNumber(student.admission_number || 'INV', seq);
    while (db.prepare(`SELECT id FROM invoices WHERE school_id = ? AND invoice_number = ?`).get(schoolId, invoiceNumber)) {
      seq++;
      invoiceNumber = generateInvoiceNumber(student.admission_number || 'INV', seq);
    }
    const invoiceId = `inv_${crypto.randomBytes(8).toString('hex')}`;

    db.prepare(`
      INSERT INTO invoices (
        id, school_id, student_id, invoice_number, academic_session_id, term_id, class_id,
        issue_date, due_date, subtotal, discount, total, amount_paid, balance, status, notes
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      invoiceId,
      schoolId,
      student_id,
      invoiceNumber,
      academic_session_id || student.academic_session_id || null,
      term_id || null,
      class_id || student.class_id || null,
      issue_date,
      due_date,
      subtotalKobo,
      totalDiscountKobo,
      totalKobo,
      amountPaidKobo,
      balanceKobo,
      computedStatus,
      notes || null
    );

    // Insert line items
    const insertItemStmt = db.prepare(`
      INSERT INTO invoice_items (id, school_id, invoice_id, fee_category_id, description, quantity, unit_amount, total_amount)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const it of calculatedItems) {
      insertItemStmt.run(it.id, schoolId, invoiceId, it.fee_category_id, it.description, it.quantity, it.unit_amount, it.total_amount);
    }

    // Insert discounts
    const insertDiscStmt = db.prepare(`
      INSERT INTO invoice_discounts (id, school_id, invoice_id, type, amount, percentage, reason, authorized_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (const d of discountRecords) {
      insertDiscStmt.run(d.id, schoolId, invoiceId, d.type, d.amount, d.percentage, d.reason, req.user?.id || null);
    }

    logAudit({
      actorId: req.user?.id,
      actorEmail: req.user?.email,
      schoolId,
      action: 'CREATE_INVOICE',
      entity: 'INVOICE',
      entityId: invoiceId,
      ipAddress: req.ip,
      metadata: { invoiceNumber, studentId: student_id, totalKobo, subtotalKobo, totalDiscountKobo },
    });

    const created = db.prepare(`SELECT * FROM invoices WHERE id = ? AND school_id = ?`).get(invoiceId, schoolId);

    return res.status(201).json({
      success: true,
      invoice: {
        ...created,
        subtotal_naira: toNaira(subtotalKobo),
        discount_naira: toNaira(totalDiscountKobo),
        total_naira: toNaira(totalKobo),
        amount_paid_naira: 0,
        balance_naira: toNaira(balanceKobo),
        items: calculatedItems,
        discounts: discountRecords,
      },
    });
  }
);

// POST /api/v1/school/invoices/generate-bulk (Generate invoices from fee structure for a class/level or ALL students)
financeRouter.post(
  '/invoices/generate-bulk',
  requireAuth,
  requireTenant,
  requireRole(FINANCIAL_ADMIN_ROLES),
  (req: AuthenticatedRequest, res) => {
    const schoolId = req.targetSchoolId!;
    const {
      fee_structure_id,
      class_id,
      academic_session_id,
      term_id,
      due_date,
      issue_date = new Date().toISOString().slice(0, 10),
      notes,
      skip_existing = true,
    } = req.body;

    if (!fee_structure_id) {
      return res.status(400).json({ error: 'MISSING_STRUCTURE', message: 'Fee structure ID is required.' });
    }
    if (!class_id) {
      return res.status(400).json({ error: 'MISSING_CLASS', message: 'Target class/level (or ALL) is required.' });
    }
    if (!due_date) {
      return res.status(400).json({ error: 'MISSING_DUE_DATE', message: 'Due date is required.' });
    }

    // Load fee structure and items
    const fs = db.prepare(`SELECT * FROM fee_structures WHERE id = ? AND school_id = ?`).get(fee_structure_id, schoolId) as any;
    if (!fs) {
      return res.status(404).json({ error: 'NOT_FOUND', message: 'Fee structure not found in your school.' });
    }

    const fsItems = db.prepare(`
      SELECT fsi.*, fc.name as category_name
      FROM fee_structure_items fsi
      LEFT JOIN fee_categories fc ON fsi.fee_category_id = fc.id
      WHERE fsi.fee_structure_id = ? AND fsi.school_id = ?
    `).all(fee_structure_id, schoolId) as any[];

    if (fsItems.length === 0) {
      return res.status(400).json({ error: 'NO_ITEMS', message: 'Fee structure has no line items.' });
    }

    // Find all active, non-deleted students in selected class OR entire school (ALL)
    const isAllClasses = String(class_id).toUpperCase() === 'ALL';
    const students = isAllClasses
      ? (db.prepare(`
          SELECT * FROM students
          WHERE school_id = ?
            AND UPPER(COALESCE(student_status, 'ACTIVE')) = 'ACTIVE'
            AND (is_deleted = 0 OR is_deleted IS NULL)
        `).all(schoolId) as any[])
      : (db.prepare(`
          SELECT * FROM students
          WHERE school_id = ? AND class_id = ?
            AND UPPER(COALESCE(student_status, 'ACTIVE')) = 'ACTIVE'
            AND (is_deleted = 0 OR is_deleted IS NULL)
        `).all(schoolId, class_id) as any[]);

    if (students.length === 0) {
      return res.status(400).json({ error: 'NO_STUDENTS', message: 'No active students found for the selected target.' });
    }

    const targetSessionId = academic_session_id || fs.academic_session_id || null;
    const targetTermId = term_id || fs.term_id || null;
    const subtotalKobo = fsItems.reduce((acc, it) => acc + (Number(it.amount) || 0), 0);
    const totalKobo = subtotalKobo;

    const countRow = db.prepare(`SELECT COUNT(*) as c FROM invoices WHERE school_id = ?`).get(schoolId) as { c: number };
    let currentSeq = countRow.c;

    const generatedInvoices: any[] = [];
    let skippedCount = 0;

    const insertInvStmt = db.prepare(`
      INSERT INTO invoices (
        id, school_id, student_id, invoice_number, fee_structure_id, academic_session_id, term_id, class_id,
        issue_date, due_date, subtotal, discount, total, amount_paid, balance, status, notes
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const insertItemStmt = db.prepare(`
      INSERT INTO invoice_items (id, school_id, invoice_id, fee_category_id, description, quantity, unit_amount, total_amount)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);

    for (const student of students) {
      if (skip_existing) {
        const dup = db.prepare(`
          SELECT id FROM invoices
          WHERE school_id = ? AND student_id = ? AND fee_structure_id = ? AND status != 'CANCELLED'
            AND COALESCE(academic_session_id, '') = COALESCE(?, '')
            AND COALESCE(term_id, '') = COALESCE(?, '')
          LIMIT 1
        `).get(schoolId, student.id, fee_structure_id, targetSessionId, targetTermId);
        if (dup) {
          skippedCount += 1;
          continue;
        }
      }

      currentSeq += 1;
      let invNum = generateInvoiceNumber(student.admission_number || 'INV', currentSeq);
      while (db.prepare(`SELECT id FROM invoices WHERE school_id = ? AND invoice_number = ?`).get(schoolId, invNum)) {
        currentSeq += 1;
        invNum = generateInvoiceNumber(student.admission_number || 'INV', currentSeq);
      }

      const invId = `inv_${crypto.randomBytes(8).toString('hex')}`;
      const status = determineInvoiceStatus(totalKobo, 0, due_date, 'ISSUED');

      insertInvStmt.run(
        invId,
        schoolId,
        student.id,
        invNum,
        fee_structure_id,
        targetSessionId,
        targetTermId,
        isAllClasses ? (student.class_id || null) : class_id,
        issue_date,
        due_date,
        subtotalKobo,
        0,
        totalKobo,
        0,
        totalKobo,
        status,
        notes || `Generated from ${fs.name}`
      );

      for (const it of fsItems) {
        const itemId = `ii_${crypto.randomBytes(8).toString('hex')}`;
        insertItemStmt.run(
          itemId,
          schoolId,
          invId,
          it.fee_category_id,
          it.description || it.category_name || 'Fee item',
          1,
          it.amount,
          it.amount
        );
      }

      generatedInvoices.push({ invoiceId: invId, invoiceNumber: invNum, studentName: student.full_name });
    }

    logAudit({
      actorId: req.user?.id,
      actorEmail: req.user?.email,
      schoolId,
      action: 'BULK_GENERATE_INVOICES',
      entity: 'INVOICE',
      entityId: fee_structure_id,
      ipAddress: req.ip,
      metadata: { classId: class_id, count: generatedInvoices.length, skippedCount, subtotalKobo },
    });

    return res.status(201).json({
      success: true,
      message: skippedCount > 0
        ? `Generated ${generatedInvoices.length} invoice(s); skipped ${skippedCount} student(s) already billed for this structure.`
        : `Successfully generated ${generatedInvoices.length} invoice(s).`,
      count: generatedInvoices.length,
      skippedCount,
      invoices: generatedInvoices,
    });
  }
);


// POST /api/v1/school/invoices/generate-from-structure (Generate invoices for specific student IDs)
financeRouter.post(
  '/invoices/generate-from-structure',
  requireAuth,
  requireTenant,
  requireRole(FINANCIAL_ADMIN_ROLES),
  (req: AuthenticatedRequest, res) => {
    try {
      const schoolId = req.targetSchoolId!;
      const {
        fee_structure_id,
        student_ids = [],
        academic_session_id,
        term_id,
        due_date,
        issue_date = new Date().toISOString().slice(0, 10),
        notes,
      } = req.body;

      if (!fee_structure_id) {
        return res.status(400).json({ error: 'MISSING_STRUCTURE', message: 'Fee structure ID is required.' });
      }
      if (!Array.isArray(student_ids) || student_ids.length === 0) {
        return res.status(400).json({ error: 'MISSING_STUDENTS', message: 'student_ids array is required.' });
      }

      const fs = db.prepare('SELECT * FROM fee_structures WHERE id = ? AND school_id = ?').get(fee_structure_id, schoolId) as any;
      if (!fs) {
        return res.status(404).json({ error: 'NOT_FOUND', message: 'Fee structure not found.' });
      }

      const fsItems = db.prepare(`
        SELECT fsi.*, fc.name as category_name
        FROM fee_structure_items fsi
        LEFT JOIN fee_categories fc ON fsi.fee_category_id = fc.id
        WHERE fsi.fee_structure_id = ? AND fsi.school_id = ?
      `).all(fee_structure_id, schoolId) as any[];
      const subtotalKobo = fsItems.reduce((acc, it) => acc + (Number(it.amount) || 0), 0);

      const countRow = db.prepare('SELECT COUNT(*) as c FROM invoices WHERE school_id = ?').get(schoolId) as { c: number };
      let currentSeq = countRow.c;

      const generatedInvoices: any[] = [];

      for (const studentId of student_ids) {
        const student = db.prepare('SELECT * FROM students WHERE id = ? AND school_id = ?').get(studentId, schoolId) as any;
        if (!student) continue;

        currentSeq++;
        const invId = 'inv_' + crypto.randomUUID().slice(0, 12);
        let invNum = generateInvoiceNumber(student.admission_number || 'INV', currentSeq);
        while (db.prepare(`SELECT id FROM invoices WHERE school_id = ? AND invoice_number = ?`).get(schoolId, invNum)) {
          currentSeq++;
          invNum = generateInvoiceNumber(student.admission_number || 'INV', currentSeq);
        }

        db.prepare(`
          INSERT INTO invoices (
            id, school_id, student_id, class_id, fee_structure_id,
            academic_session_id, term_id, invoice_number, issue_date, due_date,
            subtotal, discount, total, amount_paid, balance, status, notes
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 0, ?, 'ISSUED', ?)
        `).run(
          invId,
          schoolId,
          student.id,
          student.class_id || fs.class_id || null,
          fee_structure_id,
          academic_session_id || fs.academic_session_id || null,
          term_id || fs.term_id || null,
          invNum,
          issue_date,
          due_date || new Date().toISOString().slice(0, 10),
          subtotalKobo,
          subtotalKobo,
          subtotalKobo,
          notes || fs.name
        );

        for (const it of fsItems) {
          const itemId = 'ii_' + crypto.randomUUID().slice(0, 12);
          db.prepare(`
            INSERT INTO invoice_items (
              id, school_id, invoice_id, fee_category_id, description, quantity, unit_amount, total_amount
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
          `).run(
            itemId,
            schoolId,
            invId,
            it.fee_category_id || null,
            it.description || it.category_name || 'Fee Item',
            1,
            it.amount,
            it.amount
          );
        }

        generatedInvoices.push({
          id: invId,
          invoiceId: invId,
          invoice_number: invNum,
          student_id: student.id,
          student_name: student.full_name,
          total: subtotalKobo,
          balance: subtotalKobo,
          status: 'ISSUED',
        });
      }

      return res.status(201).json({
        success: true,
        message: `Successfully generated ${generatedInvoices.length} invoices.`,
        count: generatedInvoices.length,
        invoices: generatedInvoices,
      });
    } catch (err: any) {
      console.error('[GENERATE_ERROR_LOG]:', err);
      return res.status(500).json({ error: 'GENERATE_FAILED', message: safeClientError(err) });
    }
  }
);

// PUT /api/v1/school/invoices/:id (Edit / adjust student invoice line items, amounts, due date, notes)
financeRouter.put(
  '/invoices/:id',
  requireAuth,
  requireTenant,
  requireRole(FINANCIAL_ADMIN_ROLES),
  (req: AuthenticatedRequest, res) => {
    const schoolId = req.targetSchoolId!;
    const { id: invoiceId } = req.params;
    const {
      items,
      due_date,
      academic_session_id,
      term_id,
      notes,
    } = req.body;

    const invoice = db.prepare(`SELECT * FROM invoices WHERE id = ? AND school_id = ?`).get(invoiceId, schoolId) as any;
    if (!invoice) {
      return res.status(404).json({ error: 'NOT_FOUND', message: 'Invoice not found in your school.' });
    }
    if (invoice.status === 'CANCELLED') {
      return res.status(400).json({ error: 'INVOICE_CANCELLED', message: 'Cannot edit a cancelled invoice.' });
    }

    let nextSubtotalKobo = Number(invoice.subtotal) || 0;
    let newCalculatedItems: any[] | null = null;

    if (Array.isArray(items)) {
      if (items.length === 0) {
        return res.status(400).json({ error: 'MISSING_ITEMS', message: 'Invoice must contain at least one fee line item.' });
      }
      newCalculatedItems = [];
      for (const it of items) {
        const qty = Math.max(1, Math.round(Number(it.quantity) || 1));
        const unitKobo = it.unit_amount_kobo !== undefined
          ? Math.round(Number(it.unit_amount_kobo))
          : it.amount_kobo !== undefined
            ? Math.round(Number(it.amount_kobo))
            : toKobo(it.unit_amount !== undefined ? it.unit_amount : (it.amount ?? 0));
        if (!Number.isFinite(unitKobo) || unitKobo < 0) {
          return res.status(400).json({ error: 'INVALID_AMOUNT', message: 'Fee line amount cannot be negative.' });
        }
        const catId = resolveOrCreateCategoryId(schoolId, it.fee_category_id, it.category_name);
        newCalculatedItems.push({
          id: `ii_${crypto.randomBytes(8).toString('hex')}`,
          fee_category_id: catId,
          description: (it.description || it.category_name || 'Fee Item').trim(),
          quantity: qty,
          unit_amount: unitKobo,
          total_amount: unitKobo * qty,
        });
      }
      nextSubtotalKobo = newCalculatedItems.reduce((sum, it) => sum + it.total_amount, 0);
    }

    const currentDiscountKobo = Math.min(nextSubtotalKobo, Number(invoice.discount) || 0);
    const nextTotalKobo = Math.max(0, nextSubtotalKobo - currentDiscountKobo);
    const currentPaidKobo = Number(invoice.amount_paid) || 0;

    if (nextTotalKobo < currentPaidKobo) {
      return res.status(400).json({
        error: 'TOTAL_BELOW_PAID',
        message: `Adjusted total (₦${toNaira(nextTotalKobo).toLocaleString(undefined, { minimumFractionDigits: 2 })}) cannot be less than the amount already paid (₦${toNaira(currentPaidKobo).toLocaleString(undefined, { minimumFractionDigits: 2 })}).`,
      });
    }

    const nextBalanceKobo = Math.max(0, nextTotalKobo - currentPaidKobo);
    const nextDueDate = due_date || invoice.due_date;
    const nextStatus = determineInvoiceStatus(nextTotalKobo, currentPaidKobo, nextDueDate, 'ISSUED');

    db.exec('BEGIN TRANSACTION;');
    try {
      if (newCalculatedItems) {
        db.prepare(`DELETE FROM invoice_items WHERE invoice_id = ? AND school_id = ?`).run(invoiceId, schoolId);
        const insStmt = db.prepare(`
          INSERT INTO invoice_items (id, school_id, invoice_id, fee_category_id, description, quantity, unit_amount, total_amount)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `);
        for (const it of newCalculatedItems) {
          insStmt.run(it.id, schoolId, invoiceId, it.fee_category_id, it.description, it.quantity, it.unit_amount, it.total_amount);
        }
      }

      db.prepare(`
        UPDATE invoices SET
          subtotal = ?,
          discount = ?,
          total = ?,
          balance = ?,
          status = ?,
          due_date = ?,
          academic_session_id = ?,
          term_id = ?,
          notes = ?,
          updated_at = CURRENT_TIMESTAMP
        WHERE id = ? AND school_id = ?
      `).run(
        nextSubtotalKobo,
        currentDiscountKobo,
        nextTotalKobo,
        nextBalanceKobo,
        nextStatus,
        nextDueDate,
        academic_session_id !== undefined ? (academic_session_id || null) : invoice.academic_session_id,
        term_id !== undefined ? (term_id || null) : invoice.term_id,
        notes !== undefined ? (notes || null) : invoice.notes,
        invoiceId,
        schoolId
      );

      db.exec('COMMIT;');
    } catch (err: any) {
      try { db.exec('ROLLBACK;'); } catch {}
      return res.status(500).json({ error: 'INVOICE_UPDATE_FAILED', message: safeClientError(err) });
    }

    logAudit({
      actorId: req.user?.id,
      actorEmail: req.user?.email,
      schoolId,
      action: 'ADJUST_INVOICE_FEES',
      entity: 'INVOICE',
      entityId: invoiceId,
      ipAddress: req.ip,
      metadata: {
        previousTotalKobo: invoice.total,
        nextTotalKobo,
        nextBalanceKobo,
        nextStatus,
      },
    });

    const updated = db.prepare(`SELECT * FROM invoices WHERE id = ? AND school_id = ?`).get(invoiceId, schoolId) as any;
    const updatedItems = db.prepare(`
      SELECT ii.*, fc.name as category_name
      FROM invoice_items ii
      LEFT JOIN fee_categories fc ON ii.fee_category_id = fc.id
      WHERE ii.invoice_id = ? AND ii.school_id = ?
      ORDER BY ii.created_at ASC
    `).all(invoiceId, schoolId);

    return res.json({
      success: true,
      message: 'Student fee invoice adjusted successfully.',
      invoice: {
        ...updated,
        subtotal_naira: toNaira(updated.subtotal),
        discount_naira: toNaira(updated.discount),
        total_naira: toNaira(updated.total),
        amount_paid_naira: toNaira(updated.amount_paid),
        balance_naira: toNaira(updated.balance),
        items: updatedItems,
      },
    });
  }
);

// POST /api/v1/school/invoices/bulk-adjust (Add a fee levy OR discount across a class/level or selected invoices)
financeRouter.post(
  '/invoices/bulk-adjust',
  requireAuth,
  requireTenant,
  requireRole(FINANCIAL_ADMIN_ROLES),
  (req: AuthenticatedRequest, res) => {
    const schoolId = req.targetSchoolId!;
    const {
      action_type = 'ADD_FEE_ITEM', // 'ADD_FEE_ITEM' | 'APPLY_DISCOUNT'
      class_id,
      academic_session_id,
      term_id,
      invoice_ids,
      fee_category_id,
      category_name,
      description,
      amount,
      percentage,
      discount_type = 'FIXED',
      reason,
    } = req.body;

    // Locate target non-cancelled invoices
    let sql = `SELECT * FROM invoices WHERE school_id = ? AND status != 'CANCELLED'`;
    const params: any[] = [schoolId];

    if (Array.isArray(invoice_ids) && invoice_ids.length > 0) {
      sql += ` AND id IN (${invoice_ids.map(() => '?').join(', ')})`;
      params.push(...invoice_ids);
    } else {
      if (class_id && String(class_id).toUpperCase() !== 'ALL') {
        sql += ` AND class_id = ?`;
        params.push(class_id);
      }
      if (academic_session_id) {
        sql += ` AND academic_session_id = ?`;
        params.push(academic_session_id);
      }
      if (term_id) {
        sql += ` AND term_id = ?`;
        params.push(term_id);
      }
    }

    const targets = db.prepare(sql).all(...params) as any[];
    if (targets.length === 0) {
      return res.status(400).json({ error: 'NO_MATCHING_INVOICES', message: 'No matching active invoices found for bulk adjustment.' });
    }

    let updatedCount = 0;
    let skippedCount = 0;

    if (action_type === 'ADD_FEE_ITEM') {
      const addKobo = toKobo(amount ?? 0);
      if (addKobo <= 0) {
        return res.status(400).json({ error: 'INVALID_AMOUNT', message: 'Fee amount to add must be greater than zero.' });
      }
      const catId = resolveOrCreateCategoryId(schoolId, fee_category_id, category_name);
      const itemDesc = (description || category_name || 'Additional Fee Adjustment').trim();

      db.exec('BEGIN TRANSACTION;');
      try {
        const insItem = db.prepare(`
          INSERT INTO invoice_items (id, school_id, invoice_id, fee_category_id, description, quantity, unit_amount, total_amount)
          VALUES (?, ?, ?, ?, ?, 1, ?, ?)
        `);
        const updInv = db.prepare(`
          UPDATE invoices SET subtotal = ?, total = ?, balance = ?, status = ?, updated_at = CURRENT_TIMESTAMP
          WHERE id = ? AND school_id = ?
        `);

        for (const inv of targets) {
          const nextSubtotal = (Number(inv.subtotal) || 0) + addKobo;
          const nextTotal = Math.max(0, nextSubtotal - (Number(inv.discount) || 0));
          const nextBalance = Math.max(0, nextTotal - (Number(inv.amount_paid) || 0));
          const nextStatus = determineInvoiceStatus(nextTotal, Number(inv.amount_paid) || 0, inv.due_date, 'ISSUED');

          insItem.run(`ii_${crypto.randomBytes(8).toString('hex')}`, schoolId, inv.id, catId, itemDesc, addKobo, addKobo);
          updInv.run(nextSubtotal, nextTotal, nextBalance, nextStatus, inv.id, schoolId);
          updatedCount += 1;
        }
        db.exec('COMMIT;');
      } catch (err: any) {
        try { db.exec('ROLLBACK;'); } catch {}
        return res.status(500).json({ error: 'BULK_ADJUST_FAILED', message: safeClientError(err) });
      }
    } else if (action_type === 'APPLY_DISCOUNT') {
      if (!reason || !String(reason).trim()) {
        return res.status(400).json({ error: 'MISSING_REASON', message: 'Audit reason is required for bulk discounts.' });
      }
      const dtype = ['FIXED', 'PERCENTAGE', 'SCHOLARSHIP', 'WAIVER'].includes(discount_type) ? discount_type : 'FIXED';
      db.exec('BEGIN TRANSACTION;');
      try {
        const insDisc = db.prepare(`
          INSERT INTO invoice_discounts (id, school_id, invoice_id, type, amount, percentage, reason, authorized_by)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `);
        const updInv = db.prepare(`
          UPDATE invoices SET discount = ?, total = ?, balance = ?, status = ?, updated_at = CURRENT_TIMESTAMP
          WHERE id = ? AND school_id = ?
        `);

        for (const inv of targets) {
          if (inv.status === 'PAID' || Number(inv.balance) <= 0) {
            skippedCount += 1;
            continue;
          }
          const subtotal = Number(inv.subtotal) || 0;
          const curDisc = Number(inv.discount) || 0;
          let discKobo = dtype === 'PERCENTAGE'
            ? Math.round((subtotal * Math.min(100, Math.max(0, Number(percentage) || 0))) / 100)
            : toKobo(amount ?? 0);
          // Clamp discount so total never falls below amount_paid
          const maxAllowedExtra = Math.max(0, (Number(inv.total) || 0) - (Number(inv.amount_paid) || 0));
          discKobo = Math.min(discKobo, maxAllowedExtra);
          if (discKobo <= 0) {
            skippedCount += 1;
            continue;
          }
          const nextDisc = curDisc + discKobo;
          const nextTotal = Math.max(0, subtotal - nextDisc);
          const nextBalance = Math.max(0, nextTotal - (Number(inv.amount_paid) || 0));
          const nextStatus = determineInvoiceStatus(nextTotal, Number(inv.amount_paid) || 0, inv.due_date, inv.status);

          insDisc.run(`disc_${crypto.randomBytes(8).toString('hex')}`, schoolId, inv.id, dtype, discKobo, dtype === 'PERCENTAGE' ? Number(percentage) : null, String(reason).trim(), req.user?.id || null);
          updInv.run(nextDisc, nextTotal, nextBalance, nextStatus, inv.id, schoolId);
          updatedCount += 1;
        }
        db.exec('COMMIT;');
      } catch (err: any) {
        try { db.exec('ROLLBACK;'); } catch {}
        return res.status(500).json({ error: 'BULK_ADJUST_FAILED', message: safeClientError(err) });
      }
    } else {
      return res.status(400).json({ error: 'INVALID_ACTION', message: 'action_type must be ADD_FEE_ITEM or APPLY_DISCOUNT.' });
    }

    logAudit({
      actorId: req.user?.id,
      actorEmail: req.user?.email,
      schoolId,
      action: 'BULK_ADJUST_INVOICES',
      entity: 'INVOICE',
      entityId: class_id || 'SELECTED',
      ipAddress: req.ip,
      metadata: { action_type, updatedCount, skippedCount },
    });

    return res.json({
      success: true,
      updatedCount,
      skippedCount,
      message: `Updated ${updatedCount} student invoice(s)${skippedCount > 0 ? ` (${skippedCount} skipped)` : ''}.`,
    });
  }
);

// POST /api/v1/school/payments/bulk-import (Copy & Paste / CSV Bulk Import Already-Paid School Fees)
financeRouter.post(
  '/payments/bulk-import',
  requireAuth,
  requireTenant,
  requireRole(FINANCIAL_ADMIN_ROLES),
  async (req: AuthenticatedRequest, res) => {
    const schoolId = req.targetSchoolId!;
    const {
      rows,
      academic_session_id,
      term_id,
      default_fee_category_id,
      default_category_id,
      default_category_name = 'School Fees / Tuition',
      default_payment_method = 'BANK_TRANSFER',
      default_payment_date = new Date().toISOString().slice(0, 10),
      mode = 'AUTO_APPLY_OR_CREATE', // 'AUTO_APPLY_OR_CREATE' | 'CREATE_NEW_PAID_INVOICE'
      notes,
    } = req.body;

    const resolvedDefaultCategoryId = default_fee_category_id || default_category_id || null;

    if (!Array.isArray(rows) || rows.length === 0) {
      return res.status(400).json({ error: 'NO_ROWS', message: 'Please provide at least one student payment row to import.' });
    }
    if (rows.length > 1000) {
      return res.status(400).json({ error: 'TOO_MANY_ROWS', message: 'Maximum 1,000 payment rows per import batch.' });
    }

    const validMethods = ['BANK_TRANSFER', 'POS', 'CASH', 'ONLINE', 'CHEQUE', 'OTHER'];
    const fallbackMethod = validMethods.includes(String(default_payment_method).toUpperCase())
      ? String(default_payment_method).toUpperCase()
      : 'BANK_TRANSFER';

    const pool = getPgPool();
    const runRead = async (pgSql: string, sqSql: string, params: any[]) => {
      if (pool) {
        const r = await queryPg(pgSql, params);
        return r.rows;
      }
      return cacheDb.prepare(sqSql).all(...params) as any[];
    };
    const runDualWrite = async (pgSql: string, sqSql: string, params: any[]) => {
      if (pool) {
        await queryPg(pgSql, params);
      }
      try {
        cacheDb.prepare(sqSql).run(...params);
      } catch (sqErr) {
        if (!pool) throw sqErr;
      }
    };

    // Preload school metadata, active students, categories, open invoices, and existing refs in parallel
    const [schoolRows, allStudents, allCategories, existingPayRefs, existingInvNums, existingRcpNums, openInvoiceRows] =
      await Promise.all([
        runRead(`SELECT slug FROM schools WHERE id = $1 LIMIT 1`, `SELECT slug FROM schools WHERE id = ? LIMIT 1`, [schoolId]),
        runRead(
          `SELECT id, admission_number, full_name, class_id, academic_session_id
           FROM students WHERE school_id = $1 AND (is_deleted = 0 OR is_deleted IS NULL)`,
          `SELECT id, admission_number, full_name, class_id, academic_session_id
           FROM students WHERE school_id = ? AND (is_deleted = 0 OR is_deleted IS NULL)`,
          [schoolId]
        ),
        runRead(
          `SELECT id, name FROM fee_categories WHERE school_id = $1`,
          `SELECT id, name FROM fee_categories WHERE school_id = ?`,
          [schoolId]
        ),
        runRead(
          `SELECT payment_reference, internal_reference, provider_reference, status FROM payments WHERE school_id = $1`,
          `SELECT payment_reference, internal_reference, provider_reference, status FROM payments WHERE school_id = ?`,
          [schoolId]
        ),
        runRead(
          `SELECT invoice_number FROM invoices WHERE school_id = $1`,
          `SELECT invoice_number FROM invoices WHERE school_id = ?`,
          [schoolId]
        ),
        runRead(
          `SELECT receipt_number FROM receipts WHERE school_id = $1`,
          `SELECT receipt_number FROM receipts WHERE school_id = ?`,
          [schoolId]
        ),
        runRead(
          `SELECT id, student_id, invoice_number, academic_session_id, term_id, total, amount_paid, balance, due_date, status, created_at
           FROM invoices
           WHERE school_id = $1 AND status NOT IN ('PAID', 'CANCELLED') AND balance > 0
           ORDER BY created_at ASC`,
          `SELECT id, student_id, invoice_number, academic_session_id, term_id, total, amount_paid, balance, due_date, status, created_at
           FROM invoices
           WHERE school_id = ? AND status NOT IN ('PAID', 'CANCELLED') AND balance > 0
           ORDER BY created_at ASC`,
          [schoolId]
        ),
      ]);

    const slug = schoolRows[0]?.slug || 'SCH';

    const stuById = new Map<string, any>();
    const stuByAdm = new Map<string, any>();
    const stuByName = new Map<string, any>();
    for (const s of allStudents) {
      stuById.set(s.id, s);
      if (s.admission_number) stuByAdm.set(String(s.admission_number).trim().toLowerCase(), s);
      if (s.full_name) stuByName.set(String(s.full_name).trim().replace(/\s+/g, ' ').toLowerCase(), s);
    }

    const catById = new Map<string, { id: string; name: string }>();
    const catByName = new Map<string, { id: string; name: string }>();
    for (const c of allCategories) {
      catById.set(c.id, c);
      if (c.name) catByName.set(String(c.name).trim().toLowerCase(), c);
    }

    const activeExternalRefs = new Set<string>();
    const usedInternalRefs = new Set<string>();
    for (const p of existingPayRefs) {
      if (p.payment_reference) usedInternalRefs.add(String(p.payment_reference).trim());
      if (p.internal_reference) usedInternalRefs.add(String(p.internal_reference).trim());
      if (String(p.status || '').toUpperCase() !== 'CANCELLED') {
        if (p.payment_reference) activeExternalRefs.add(String(p.payment_reference).trim());
        if (p.provider_reference) activeExternalRefs.add(String(p.provider_reference).trim());
      }
    }

    const usedInvoiceNumbers = new Set<string>(existingInvNums.map((x: any) => String(x.invoice_number || '').trim()).filter(Boolean));
    const usedReceiptNumbers = new Set<string>(existingRcpNums.map((x: any) => String(x.receipt_number || '').trim()).filter(Boolean));

    const openInvoicesByStudent = new Map<string, any[]>();
    for (const inv of openInvoiceRows) {
      if (!openInvoicesByStudent.has(inv.student_id)) openInvoicesByStudent.set(inv.student_id, []);
      openInvoicesByStudent.get(inv.student_id)!.push({ ...inv });
    }

    let invSeq = usedInvoiceNumbers.size;
    let paySeq = existingPayRefs.length;
    let rcpSeq = usedReceiptNumbers.size;

    const resolveOrCreateCategoryAsync = async (catIdArg?: string | null, catNameArg?: string | null): Promise<{ id: string | null; name: string }> => {
      if (catIdArg && typeof catIdArg === 'string' && catById.has(catIdArg.trim())) {
        const c = catById.get(catIdArg.trim())!;
        return { id: c.id, name: c.name };
      }
      const cleanName = String(catNameArg || default_category_name || 'School Fees / Tuition').trim().slice(0, 120);
      if (cleanName) {
        const existing = catByName.get(cleanName.toLowerCase());
        if (existing) return { id: existing.id, name: existing.name };

        const newCatId = `cat_${crypto.randomBytes(8).toString('hex')}`;
        try {
          await runDualWrite(
            `INSERT INTO fee_categories (id, school_id, name, description, status)
             VALUES ($1, $2, $3, $4, 'ACTIVE')`,
            `INSERT INTO fee_categories (id, school_id, name, description, status)
             VALUES (?, ?, ?, ?, 'ACTIVE')`,
            [newCatId, schoolId, cleanName, 'Custom school payment category']
          );
          const created = { id: newCatId, name: cleanName };
          catById.set(newCatId, created);
          catByName.set(cleanName.toLowerCase(), created);
          return created;
        } catch {
          const fallback = await runRead(
            `SELECT id, name FROM fee_categories WHERE school_id = $1 AND LOWER(name) = LOWER($2) LIMIT 1`,
            `SELECT id, name FROM fee_categories WHERE school_id = ? AND LOWER(name) = LOWER(?) LIMIT 1`,
            [schoolId, cleanName]
          );
          if (fallback[0]) {
            catById.set(fallback[0].id, fallback[0]);
            catByName.set(cleanName.toLowerCase(), fallback[0]);
            return fallback[0];
          }
        }
      }
      return { id: null, name: cleanName || 'School Fees' };
    };

    const results: Array<{
      rowNumber: number;
      index: number;
      studentId: string;
      studentName: string;
      admissionNumber: string;
      amountKobo: number;
      amountNaira: number;
      action: 'APPLIED_TO_EXISTING' | 'CREATED_PAID_INVOICE';
      invoiceNumber: string;
      receiptNumber: string;
      paymentReference: string;
      status: 'IMPORTED';
    }> = [];
    const skipped: Array<{ rowNumber: number; identifier: string; reason: string }> = [];

    let importedCount = 0;
    let appliedToExistingCount = 0;
    let createdPaidInvoicesCount = 0;
    let skippedCount = 0;
    let totalImportedKobo = 0;

    for (let i = 0; i < rows.length; i++) {
      const r = rows[i] || {};
      const rowNumber = i + 1;
      const rawIdentifier = String(r.student_identifier || r.admission_number || r.student_name || r.student_id || '').trim();
      const amountKobo = r.amount_kobo !== undefined ? Math.round(Number(r.amount_kobo)) : toKobo(r.amount ?? 0);
      if (!Number.isFinite(amountKobo) || amountKobo <= 0) {
        skippedCount++;
        skipped.push({ rowNumber, identifier: rawIdentifier || `Row ${rowNumber}`, reason: 'Amount must be greater than zero' });
        continue;
      }

      // Resolve student strictly within school tenant from authoritative preload
      let student: any = null;
      if (r.student_id) student = stuById.get(String(r.student_id).trim()) || null;
      if (!student && (r.admission_number || r.student_identifier)) {
        const admKey = String(r.admission_number || r.student_identifier).trim().toLowerCase();
        student = stuByAdm.get(admKey) || null;
      }
      if (!student && (r.student_name || r.student_identifier)) {
        const nameKey = String(r.student_name || r.student_identifier).trim().replace(/\s+/g, ' ').toLowerCase();
        student = stuByName.get(nameKey) || null;
      }

      if (!student) {
        skippedCount++;
        skipped.push({ rowNumber, identifier: rawIdentifier || `Row ${rowNumber}`, reason: 'Student not found in school directory' });
        continue;
      }

      const rawMethod = String(r.payment_method || fallbackMethod).toUpperCase().replace(/\s+/g, '_');
      const method = validMethods.includes(rawMethod) ? rawMethod : fallbackMethod;
      const payDate =
        r.payment_date && /^\d{4}-\d{2}-\d{2}$/.test(String(r.payment_date).trim())
          ? String(r.payment_date).trim()
          : default_payment_date;
      const rowNotes = [r.notes, notes, 'Bulk imported paid fee'].filter(Boolean).join(' · ');

      const externalRef = r.reference ? String(r.reference).trim() : '';
      if (externalRef && activeExternalRefs.has(externalRef)) {
        skippedCount++;
        skipped.push({
          rowNumber,
          identifier: student.admission_number || student.full_name,
          reason: `Duplicate reference "${externalRef}" already imported`,
        });
        continue;
      }

      const resolvedCat = await resolveOrCreateCategoryAsync(
        r.fee_category_id || resolvedDefaultCategoryId,
        r.category_name || default_category_name
      );
      const catId = resolvedCat.id;
      const catLabel = r.category_name || resolvedCat.name || default_category_name || 'School Fees';

      try {
        let targetInvoice: any = null;
        let action: 'APPLIED_TO_EXISTING' | 'CREATED_PAID_INVOICE' = 'CREATED_PAID_INVOICE';

        if (mode === 'AUTO_APPLY_OR_CREATE') {
          const candidates = (openInvoicesByStudent.get(student.id) || []).filter(
            (inv) => inv.status !== 'PAID' && inv.status !== 'CANCELLED' && Number(inv.balance) >= amountKobo
          );
          if (candidates.length > 0) {
            candidates.sort((a, b) => {
              const aMatch = (a.academic_session_id || '') === (academic_session_id || '') && (a.term_id || '') === (term_id || '') ? 0 : 1;
              const bMatch = (b.academic_session_id || '') === (academic_session_id || '') && (b.term_id || '') === (term_id || '') ? 0 : 1;
              return aMatch - bMatch;
            });
            targetInvoice = candidates[0];
            action = 'APPLIED_TO_EXISTING';
          }
        }

        const paidAt = new Date().toISOString();
        paySeq += 1;
        let internalRef = generateInternalPaymentReference(slug, paySeq);
        while (usedInternalRefs.has(internalRef)) {
          paySeq += 1;
          internalRef = generateInternalPaymentReference(slug, paySeq);
        }
        const paymentRef = externalRef || internalRef;
        const paymentId = `pay_${crypto.randomBytes(8).toString('hex')}`;

        let previousBalanceKobo = amountKobo;
        let currentBalanceKobo = 0;
        let invoiceId = '';
        let invoiceNumber = '';

        // Write strictly in FK order: (1) invoice + invoice_items, (2) payment, (3) receipt
        if (targetInvoice) {
          invoiceId = targetInvoice.id;
          invoiceNumber = targetInvoice.invoice_number;
          previousBalanceKobo = Number(targetInvoice.balance) || 0;
          const nextPaid = (Number(targetInvoice.amount_paid) || 0) + amountKobo;
          currentBalanceKobo = Math.max(0, (Number(targetInvoice.total) || 0) - nextPaid);
          const nextStatus = determineInvoiceStatus(Number(targetInvoice.total) || 0, nextPaid, targetInvoice.due_date, targetInvoice.status);

          await runDualWrite(
            `UPDATE invoices SET amount_paid = $1, balance = $2, status = $3, updated_at = CURRENT_TIMESTAMP
             WHERE id = $4 AND school_id = $5`,
            `UPDATE invoices SET amount_paid = ?, balance = ?, status = ?, updated_at = CURRENT_TIMESTAMP
             WHERE id = ? AND school_id = ?`,
            [nextPaid, currentBalanceKobo, nextStatus, invoiceId, schoolId]
          );
          targetInvoice.amount_paid = nextPaid;
          targetInvoice.balance = currentBalanceKobo;
          targetInvoice.status = nextStatus;
        } else {
          invSeq += 1;
          invoiceNumber = generateInvoiceNumber(student.admission_number || 'INV', invSeq);
          while (usedInvoiceNumbers.has(invoiceNumber)) {
            invSeq += 1;
            invoiceNumber = generateInvoiceNumber(student.admission_number || 'INV', invSeq);
          }
          usedInvoiceNumbers.add(invoiceNumber);
          invoiceId = `inv_${crypto.randomBytes(8).toString('hex')}`;
          previousBalanceKobo = amountKobo;
          currentBalanceKobo = 0;

          await runDualWrite(
            `INSERT INTO invoices (
               id, school_id, student_id, invoice_number, academic_session_id, term_id, class_id,
               issue_date, due_date, subtotal, discount, total, amount_paid, balance, status, notes
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 0, $11, $12, 0, 'PAID', $13)`,
            `INSERT INTO invoices (
               id, school_id, student_id, invoice_number, academic_session_id, term_id, class_id,
               issue_date, due_date, subtotal, discount, total, amount_paid, balance, status, notes
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 0, 'PAID', ?)`,
            [
              invoiceId,
              schoolId,
              student.id,
              invoiceNumber,
              academic_session_id || student.academic_session_id || null,
              term_id || null,
              student.class_id || null,
              payDate,
              payDate,
              amountKobo,
              amountKobo,
              amountKobo,
              rowNotes,
            ]
          );

          await runDualWrite(
            `INSERT INTO invoice_items (id, school_id, invoice_id, fee_category_id, description, quantity, unit_amount, total_amount)
             VALUES ($1, $2, $3, $4, $5, 1, $6, $7)`,
            `INSERT INTO invoice_items (id, school_id, invoice_id, fee_category_id, description, quantity, unit_amount, total_amount)
             VALUES (?, ?, ?, ?, ?, 1, ?, ?)`,
            [`ii_${crypto.randomBytes(8).toString('hex')}`, schoolId, invoiceId, catId, catLabel, amountKobo, amountKobo]
          );
        }

        await runDualWrite(
          `INSERT INTO payments (
             id, school_id, invoice_id, student_id, payment_reference, internal_reference,
             amount, currency, payment_method, provider, provider_reference, status,
             payment_date, paid_at, verified_at, verified_by, notes, received_by, created_at, updated_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'NGN', $8, 'MANUAL', $9, 'SUCCESS', $10, $11, $12, $13, $14, $15, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
          `INSERT INTO payments (
             id, school_id, invoice_id, student_id, payment_reference, internal_reference,
             amount, currency, payment_method, provider, provider_reference, status,
             payment_date, paid_at, verified_at, verified_by, notes, received_by, created_at, updated_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, 'NGN', ?, 'MANUAL', ?, 'SUCCESS', ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP, CURRENT_TIMESTAMP)`,
          [
            paymentId,
            schoolId,
            invoiceId,
            student.id,
            paymentRef,
            internalRef,
            amountKobo,
            method,
            externalRef || null,
            payDate,
            paidAt,
            paidAt,
            req.user?.id || null,
            rowNotes,
            req.user?.id || null,
          ]
        );
        usedInternalRefs.add(internalRef);
        usedInternalRefs.add(paymentRef);
        if (externalRef) activeExternalRefs.add(externalRef);

        // Issue official receipt awaited after payment is committed
        rcpSeq += 1;
        let receiptNumber = generateReceiptNumber(slug, rcpSeq);
        while (usedReceiptNumbers.has(receiptNumber)) {
          rcpSeq += 1;
          receiptNumber = generateReceiptNumber(slug, rcpSeq);
        }
        usedReceiptNumbers.add(receiptNumber);
        const receiptId = `rcp_${crypto.randomBytes(8).toString('hex')}`;
        const issueDate = new Date().toISOString().slice(0, 10);

        await runDualWrite(
          `INSERT INTO receipts (
             id, school_id, receipt_number, payment_id, invoice_id, student_id,
             amount, previous_balance, current_balance, issue_date, issued_by, notes, created_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, CURRENT_TIMESTAMP)
           ON CONFLICT (id) DO NOTHING`,
          `INSERT INTO receipts (
             id, school_id, receipt_number, payment_id, invoice_id, student_id,
             amount, previous_balance, current_balance, issue_date, issued_by, notes, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)`,
          [
            receiptId,
            schoolId,
            receiptNumber,
            paymentId,
            invoiceId,
            student.id,
            amountKobo,
            previousBalanceKobo,
            currentBalanceKobo,
            issueDate,
            req.user?.id || null,
            rowNotes,
          ]
        );

        importedCount++;
        totalImportedKobo += amountKobo;
        if (action === 'APPLIED_TO_EXISTING') appliedToExistingCount++;
        else createdPaidInvoicesCount++;

        results.push({
          rowNumber,
          index: i,
          studentId: student.id,
          studentName: student.full_name,
          admissionNumber: student.admission_number || '',
          amountKobo,
          amountNaira: toNaira(amountKobo),
          action,
          invoiceNumber,
          receiptNumber,
          paymentReference: paymentRef,
          status: 'IMPORTED',
        });
      } catch (rowErr: any) {
        skippedCount++;
        skipped.push({
          rowNumber,
          identifier: student.admission_number || student.full_name,
          reason: safeClientError(rowErr, 'Could not import row'),
        });
      }
    }

    logAudit({
      actorId: req.user?.id,
      actorEmail: req.user?.email,
      schoolId,
      action: 'BULK_IMPORT_PAID_FEES',
      entity: 'PAYMENT',
      entityId: schoolId,
      ipAddress: req.ip,
      metadata: {
        totalRows: rows.length,
        importedCount,
        appliedToExistingCount,
        createdPaidInvoicesCount,
        skippedCount,
        totalImportedKobo,
      },
    });

    const totalImportedNaira = toNaira(totalImportedKobo);

    return res.status(201).json({
      success: true,
      importedCount,
      appliedToExistingCount,
      createdPaidInvoicesCount,
      newPaidInvoicesCreated: createdPaidInvoicesCount,
      skippedCount,
      totalImportedKobo,
      totalImportedNaira,
      totalAmountKobo: totalImportedKobo,
      totalAmountNaira: totalImportedNaira,
      message: `Imported ${importedCount} paid fee record(s) totaling ₦${totalImportedNaira.toLocaleString(undefined, { minimumFractionDigits: 2 })}${skippedCount > 0 ? ` (${skippedCount} skipped)` : ''}.`,
      results,
      skipped,
    });
  }
);

// POST /api/v1/school/invoices/:id/cancel
financeRouter.post(
  '/invoices/:id/cancel',
  requireAuth,
  requireTenant,
  requireRole(FINANCIAL_ADMIN_ROLES),
  async (req: AuthenticatedRequest, res) => {
    const schoolId = req.targetSchoolId!;
    const { id } = req.params;
    const { reason } = req.body;

    let invoice: any = null;
    const pool = getPgPool();
    let pgClient: any = null;

    if (pool && isPgConnected()) {
      try {
        pgClient = await pool.connect();
        const pgRes = await pgClient.query('SELECT * FROM invoices WHERE id = $1 AND school_id = $2', [id, schoolId]);
        if (pgRes.rows.length > 0) {
          invoice = pgRes.rows[0];
        }
      } catch (err: any) {
        console.warn('[Cancel Invoice PG Read Warning]', err.message);
      }
    }

    if (!invoice) {
      invoice = db.prepare(`SELECT * FROM invoices WHERE id = ? AND school_id = ?`).get(id, schoolId) as any;
    }

    if (!invoice) {
      if (pgClient) pgClient.release();
      return res.status(404).json({ error: 'NOT_FOUND', message: 'Invoice not found.' });
    }

    if (invoice.status === 'CANCELLED') {
      if (pgClient) pgClient.release();
      return res.json({ success: true, message: 'Invoice is already marked as CANCELLED.', invoice_id: id });
    }

    if (parseInt(invoice.amount_paid, 10) > 0) {
      if (pgClient) pgClient.release();
      return res.status(400).json({
        error: 'CANNOT_CANCEL_PAID',
        message: 'Cannot cancel invoice with confirmed payments. Reverse or refund payments first.',
      });
    }

    // 1. Authoritative Neon PostgreSQL Update via Transaction
    if (pgClient) {
      try {
        await pgClient.query('BEGIN');
        await pgClient.query(
          `UPDATE invoices SET status = 'CANCELLED', updated_at = CURRENT_TIMESTAMP WHERE id = $1 AND school_id = $2`,
          [id, schoolId]
        );
        await pgClient.query('COMMIT');
      } catch (pgErr: any) {
        await pgClient.query('ROLLBACK');
        pgClient.release();
        console.error('[Cancel Invoice PG Transaction Failed]', pgErr.message);
        return res.status(500).json({
          error: 'CANCELLATION_FAILED',
          message: 'Failed to record invoice cancellation in authoritative PostgreSQL database.',
        });
      } finally {
        pgClient.release();
      }
    }

    // 2. Local cache sync
    try {
      db.prepare(`UPDATE invoices SET status = 'CANCELLED', updated_at = CURRENT_TIMESTAMP WHERE id = ? AND school_id = ?`).run(id, schoolId);
    } catch {}

    logAudit({
      actorId: req.user?.id,
      actorEmail: req.user?.email,
      schoolId,
      action: 'CANCEL_INVOICE',
      entity: 'INVOICE',
      entityId: id,
      ipAddress: req.ip,
      metadata: { reason },
    });

    return res.json({ success: true, message: 'Invoice marked as CANCELLED in authoritative PostgreSQL database.' });
  }
);

// ==============================================================================
// 4. DISCOUNTS / SCHOLARSHIPS / WAIVERS
// ==============================================================================

// POST /api/v1/school/invoices/:id/discounts
financeRouter.post(
  '/invoices/:id/discounts',
  requireAuth,
  requireTenant,
  requireRole(FINANCIAL_ADMIN_ROLES),
  (req: AuthenticatedRequest, res) => {
    const schoolId = req.targetSchoolId!;
    const { id: invoiceId } = req.params;
    const { type, amount, percentage, reason } = req.body;

    if (!type || !['FIXED', 'PERCENTAGE', 'SCHOLARSHIP', 'WAIVER'].includes(type)) {
      return res.status(400).json({ error: 'INVALID_TYPE', message: 'Type must be FIXED, PERCENTAGE, SCHOLARSHIP, or WAIVER.' });
    }
    if (!reason || !reason.trim()) {
      return res.status(400).json({ error: 'MISSING_REASON', message: 'Audit reason is required for fee adjustments.' });
    }

    const invoice = db.prepare(`SELECT * FROM invoices WHERE id = ? AND school_id = ?`).get(invoiceId, schoolId) as any;
    if (!invoice) {
      return res.status(404).json({ error: 'NOT_FOUND', message: 'Invoice not found.' });
    }
    if (invoice.status === 'CANCELLED' || invoice.status === 'PAID') {
      return res.status(400).json({ error: 'INVALID_STATE', message: 'Cannot add discounts to a PAID or CANCELLED invoice.' });
    }

    // Deterministic calculation in Kobo
    let discountAmountKobo = 0;
    if (type === 'PERCENTAGE') {
      const pct = Math.min(100, Math.max(0, Number(percentage) || 0));
      discountAmountKobo = Math.round((invoice.subtotal * pct) / 100);
    } else {
      discountAmountKobo = toKobo(amount || 0);
    }

    if (discountAmountKobo <= 0) {
      return res.status(400).json({ error: 'INVALID_AMOUNT', message: 'Discount amount must be greater than zero.' });
    }

    // Check if new discount exceeds remaining un-discounted subtotal
    const newTotalDiscountKobo = invoice.discount + discountAmountKobo;
    if (newTotalDiscountKobo > invoice.subtotal) {
      return res.status(400).json({
        error: 'EXCEEDS_SUBTOTAL',
        message: 'Cumulative discount cannot exceed invoice subtotal.',
      });
    }

    const newTotalKobo = Math.max(0, invoice.subtotal - newTotalDiscountKobo);
    const newBalanceKobo = Math.max(0, newTotalKobo - invoice.amount_paid);
    const newStatus = determineInvoiceStatus(newTotalKobo, invoice.amount_paid, invoice.due_date, invoice.status);

    const discountId = `disc_${crypto.randomBytes(8).toString('hex')}`;
    db.prepare(`
      INSERT INTO invoice_discounts (id, school_id, invoice_id, type, amount, percentage, reason, authorized_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      discountId,
      schoolId,
      invoiceId,
      type,
      discountAmountKobo,
      percentage || null,
      reason.trim(),
      req.user?.id || null
    );

    db.prepare(`
      UPDATE invoices SET
        discount = ?,
        total = ?,
        balance = ?,
        status = ?,
        updated_at = CURRENT_TIMESTAMP
      WHERE id = ? AND school_id = ?
    `).run(newTotalDiscountKobo, newTotalKobo, newBalanceKobo, newStatus, invoiceId, schoolId);

    logAudit({
      actorId: req.user?.id,
      actorEmail: req.user?.email,
      schoolId,
      action: 'APPLY_INVOICE_DISCOUNT',
      entity: 'INVOICE_DISCOUNT',
      entityId: discountId,
      ipAddress: req.ip,
      metadata: { invoiceId, type, discountAmountKobo, reason: reason.trim() },
    });

    return res.status(201).json({
      success: true,
      message: `${type} discount applied successfully.`,
      discount: {
        id: discountId,
        type,
        amount: discountAmountKobo,
        amount_naira: toNaira(discountAmountKobo),
        reason,
      },
      invoice: {
        id: invoiceId,
        subtotal: invoice.subtotal,
        discount: newTotalDiscountKobo,
        total: newTotalKobo,
        amount_paid: invoice.amount_paid,
        balance: newBalanceKobo,
        status: newStatus,
        total_naira: toNaira(newTotalKobo),
        balance_naira: toNaira(newBalanceKobo),
      },
    });
  }
);

// ==============================================================================
// 5. PAYMENTS & RECEIPTING
// ==============================================================================

// GET /api/v1/school/payments
financeRouter.get(
  '/payments',
  requireAuth,
  requireTenant,
  async (req: AuthenticatedRequest, res) => {
    if (!(await checkFeeReadPolicy(req, res))) return;
    const schoolId = req.targetSchoolId!;
    const roleName = getEffectiveRoleName(req);
    const allowedIds = await getAuthorizedStudentIds(req.user!.id, schoolId, roleName);
    const { student_id, payment_method, start_date, end_date, limit = '50', offset = '0' } = req.query;

    if (allowedIds !== null) {
      if (student_id && !allowedIds.includes(String(student_id))) {
        return res.status(403).json({
          error: 'UNAUTHORIZED_STUDENT_ACCESS',
          message: 'You are not authorized to view payments for this student.',
        });
      }
      if (allowedIds.length === 0) {
        return res.json({ success: true, count: 0, payments: [] });
      }
    }

    let sql = `
      SELECT p.*,
             inv.invoice_number,
             s.full_name as student_name,
             s.admission_number,
             s.class_name,
             u.full_name as receiver_name
      FROM payments p
      JOIN invoices inv ON p.invoice_id = inv.id
      JOIN students s ON p.student_id = s.id
      LEFT JOIN users u ON p.received_by = u.id
      WHERE p.school_id = ?
    `;
    const params: any[] = [schoolId];

    if (allowedIds !== null) {
      sql += ` AND p.student_id IN (${allowedIds.map(() => '?').join(', ')})`;
      params.push(...allowedIds);
    }

    if (student_id) {
      sql += ` AND p.student_id = ?`;
      params.push(student_id);
    }
    if (payment_method) {
      sql += ` AND p.payment_method = ?`;
      params.push(payment_method);
    }
    if (start_date) {
      sql += ` AND p.payment_date >= ?`;
      params.push(start_date);
    }
    if (end_date) {
      sql += ` AND p.payment_date <= ?`;
      params.push(end_date);
    }

    sql += ` ORDER BY p.payment_date DESC, p.created_at DESC LIMIT ? OFFSET ?`;
    params.push(parseInt(limit as string, 10) || 50, parseInt(offset as string, 10) || 0);

    const payments = db.prepare(sql).all(...params) as any[];

    return res.json({
      success: true,
      count: payments.length,
      payments: payments.map((p) => ({
        ...p,
        amount_naira: toNaira(p.amount),
      })),
    });
  }
);

// POST /api/v1/school/invoices/:id/payments (Record payment against invoice)
financeRouter.post(
  '/invoices/:id/payments',
  requireAuth,
  requireTenant,
  requireRole(FINANCIAL_ADMIN_ROLES),
  (req: AuthenticatedRequest, res) => {
    const schoolId = req.targetSchoolId!;
    const { id: invoiceId } = req.params;
    const {
      amount, // in naira or kobo
      payment_method, // BANK_TRANSFER, POS, CASH, ONLINE, CHEQUE
      payment_date = new Date().toISOString().slice(0, 10),
      notes,
    } = req.body;

    const validMethods = ['BANK_TRANSFER', 'POS', 'CASH', 'ONLINE', 'CHEQUE'];
    if (!payment_method || !validMethods.includes(payment_method)) {
      return res.status(400).json({ error: 'INVALID_PAYMENT_METHOD', message: `Payment method must be one of: ${validMethods.join(', ')}` });
    }

    const invoice = db.prepare(`SELECT * FROM invoices WHERE id = ? AND school_id = ?`).get(invoiceId, schoolId) as any;
    if (!invoice) {
      return res.status(404).json({ error: 'NOT_FOUND', message: 'Invoice not found in your school.' });
    }

    if (invoice.status === 'CANCELLED') {
      return res.status(400).json({ error: 'INVOICE_CANCELLED', message: 'Cannot record payment for a CANCELLED invoice.' });
    }
    if (invoice.status === 'PAID' && invoice.balance <= 0) {
      return res.status(400).json({ error: 'ALREADY_PAID', message: 'Invoice is already fully settled.' });
    }

    // Convert amount deterministically to integer kobo
    const payKobo = req.body.amount_kobo !== undefined ? Math.round(Number(req.body.amount_kobo)) : toKobo(amount || 0);

    if (payKobo <= 0) {
      return res.status(400).json({ error: 'INVALID_AMOUNT', message: 'Payment amount must be greater than zero.' });
    }

    // Prevent overpayment
    if (payKobo > invoice.balance) {
      return res.status(400).json({
        error: 'OVERPAYMENT_NOT_ALLOWED',
        message: `Payment amount (₦${toNaira(payKobo).toLocaleString()}) exceeds outstanding balance (₦${toNaira(invoice.balance).toLocaleString()}).`,
      });
    }

    const newAmountPaidKobo = invoice.amount_paid + payKobo;
    const newBalanceKobo = Math.max(0, invoice.total - newAmountPaidKobo);
    const newStatus = determineInvoiceStatus(invoice.total, newAmountPaidKobo, invoice.due_date, invoice.status);

    const countRow = db.prepare(`SELECT COUNT(*) as c FROM payments WHERE school_id = ?`).get(schoolId) as { c: number };
    const paymentRef = generatePaymentReference('PAY', countRow.c + 1);
    const paymentId = `pay_${crypto.randomBytes(8).toString('hex')}`;

    db.prepare(`
      INSERT INTO payments (id, school_id, invoice_id, student_id, payment_reference, amount, payment_method, payment_date, notes, received_by)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      paymentId,
      schoolId,
      invoiceId,
      invoice.student_id,
      paymentRef,
      payKobo,
      payment_method,
      payment_date,
      notes || null,
      req.user?.id || null
    );

    db.prepare(`
      UPDATE invoices SET
        amount_paid = ?,
        balance = ?,
        status = ?,
        updated_at = CURRENT_TIMESTAMP
      WHERE id = ? AND school_id = ?
    `).run(newAmountPaidKobo, newBalanceKobo, newStatus, invoiceId, schoolId);

    logAudit({
      actorId: req.user?.id,
      actorEmail: req.user?.email,
      schoolId,
      action: 'RECORD_PAYMENT',
      entity: 'PAYMENT',
      entityId: paymentId,
      ipAddress: req.ip,
      metadata: { invoiceId, paymentRef, amountKobo: payKobo, newBalanceKobo, newStatus },
    });

    return res.status(201).json({
      success: true,
      message: 'Payment recorded successfully.',
      invoice_balance: newBalanceKobo,
      invoice_status: newStatus,
      payment: {
        id: paymentId,
        payment_reference: paymentRef,
        amount: payKobo,
        amount_naira: toNaira(payKobo),
        payment_method,
        payment_date,
      },
      invoice: {
        id: invoiceId,
        total: invoice.total,
        amount_paid: newAmountPaidKobo,
        balance: newBalanceKobo,
        status: newStatus,
        total_naira: toNaira(invoice.total),
        amount_paid_naira: toNaira(newAmountPaidKobo),
        balance_naira: toNaira(newBalanceKobo),
      },
    });
  }
);

// ==============================================================================
// 6. FINANCIAL DASHBOARD & METRICS
// ==============================================================================

// GET /api/v1/school/finance/dashboard
financeRouter.get(
  '/finance/dashboard',
  requireAuth,
  requireTenant,
  requireRole(FINANCIAL_ADMIN_ROLES),
  (req: AuthenticatedRequest, res) => {
    const schoolId = req.targetSchoolId!;

    // Total Invoiced (sum of active/issued invoices)
    const totals = db.prepare(`
      SELECT
        COALESCE(SUM(total), 0) as total_invoiced,
        COALESCE(SUM(amount_paid), 0) as total_collected,
        COALESCE(SUM(balance), 0) as outstanding_fees,
        COUNT(*) as total_invoices,
        SUM(CASE WHEN status = 'PAID' THEN 1 ELSE 0 END) as paid_count,
        SUM(CASE WHEN status = 'PARTIALLY_PAID' THEN 1 ELSE 0 END) as partially_paid_count,
        SUM(CASE WHEN status = 'ISSUED' THEN 1 ELSE 0 END) as unpaid_count,
        SUM(CASE WHEN status = 'OVERDUE' THEN 1 ELSE 0 END) as overdue_count,
        SUM(CASE WHEN status = 'OVERDUE' THEN balance ELSE 0 END) as overdue_amount
      FROM invoices
      WHERE school_id = ? AND status != 'CANCELLED'
    `).get(schoolId) as any;

    const totalInvoicedKobo = Number(totals.total_invoiced) || 0;
    const totalCollectedKobo = Number(totals.total_collected) || 0;
    const outstandingKobo = Number(totals.outstanding_fees) || 0;
    const overdueKobo = Number(totals.overdue_amount) || 0;

    const collectionRate = totalInvoicedKobo > 0
      ? Math.round((totalCollectedKobo / totalInvoicedKobo) * 1000) / 10
      : 0;

    // Recent Invoices
    const recentInvoices = db.prepare(`
      SELECT inv.*, s.full_name as student_name, s.admission_number, s.class_name
      FROM invoices inv
      JOIN students s ON inv.student_id = s.id
      WHERE inv.school_id = ?
      ORDER BY inv.created_at DESC
      LIMIT 5
    `).all(schoolId) as any[];

    // Recent Payments
    const recentPayments = db.prepare(`
      SELECT p.*, inv.invoice_number, s.full_name as student_name, s.admission_number
      FROM payments p
      JOIN invoices inv ON p.invoice_id = inv.id
      JOIN students s ON p.student_id = s.id
      WHERE p.school_id = ?
      ORDER BY p.payment_date DESC, p.created_at DESC
      LIMIT 5
    `).all(schoolId) as any[];

    return res.json({
      success: true,
      stats: {
        totalInvoicedKobo,
        totalInvoicedNaira: toNaira(totalInvoicedKobo),
        totalCollectedKobo,
        totalCollectedNaira: toNaira(totalCollectedKobo),
        outstandingKobo,
        outstandingNaira: toNaira(outstandingKobo),
        overdueKobo,
        overdueNaira: toNaira(overdueKobo),
        paidCount: Number(totals.paid_count) || 0,
        partiallyPaidCount: Number(totals.partially_paid_count) || 0,
        unpaidCount: Number(totals.unpaid_count) || 0,
        overdueCount: Number(totals.overdue_count) || 0,
        totalInvoices: Number(totals.total_invoices) || 0,
        collectionRate,
        recentInvoices: recentInvoices.map((inv) => ({
          ...inv,
          total_naira: toNaira(inv.total),
          balance_naira: toNaira(inv.balance),
          amount_paid_naira: toNaira(inv.amount_paid),
        })),
        recentPayments: recentPayments.map((p) => ({
          ...p,
          amount_naira: toNaira(p.amount),
        })),
      },
    });
  }
);

// ==============================================================================
// 7. FINANCIAL REPORTS & CSV EXPORT
// ==============================================================================


// GET /api/v1/school/finance/reports (Overview report with overview totals)
financeRouter.get(
  '/finance/reports',
  requireAuth,
  requireTenant,
  requireRole(FINANCIAL_ADMIN_ROLES),
  (req: AuthenticatedRequest, res) => {
    const schoolId = req.targetSchoolId!;
    const { academic_session_id, term_id } = req.query;

    const totals = db.prepare(`
      SELECT 
        COALESCE(SUM(total), 0) as total_invoiced,
        COALESCE(SUM(amount_paid), 0) as total_collected,
        COALESCE(SUM(balance), 0) as outstanding_fees,
        COUNT(*) as total_invoices
      FROM invoices
      WHERE school_id = ? AND status != 'CANCELLED'
    `).get(schoolId) as any;

    const totalInvoicedKobo = Number(totals.total_invoiced) || 0;
    const totalCollectedKobo = Number(totals.total_collected) || 0;
    const outstandingKobo = Number(totals.outstanding_fees) || 0;

    return res.json({
      success: true,
      overview: {
        total_invoiced_kobo: totalInvoicedKobo,
        total_invoiced_naira: toNaira(totalInvoicedKobo),
        total_collected_kobo: totalCollectedKobo,
        total_collected_naira: toNaira(totalCollectedKobo),
        outstanding_kobo: outstandingKobo,
        outstanding_naira: toNaira(outstandingKobo),
        total_invoices: Number(totals.total_invoices) || 0,
      },
    });
  }
);

// GET /api/v1/school/finance/reports/summary
financeRouter.get(
  '/finance/reports/summary',
  requireAuth,
  requireTenant,
  requireRole(FINANCIAL_ADMIN_ROLES),
  (req: AuthenticatedRequest, res) => {
    const schoolId = req.targetSchoolId!;
    const { academic_session_id, term_id } = req.query;

    let sqlWhere = `WHERE inv.school_id = ? AND inv.status != 'CANCELLED'`;
    const params: any[] = [schoolId];

    if (academic_session_id) {
      sqlWhere += ` AND inv.academic_session_id = ?`;
      params.push(academic_session_id);
    }
    if (term_id) {
      sqlWhere += ` AND inv.term_id = ?`;
      params.push(term_id);
    }

    // Revenue by class
    const classRevenue = db.prepare(`
      SELECT COALESCE(c.name, 'Unassigned') as class_name,
             COUNT(inv.id) as invoice_count,
             COALESCE(SUM(inv.total), 0) as total_billed,
             COALESCE(SUM(inv.amount_paid), 0) as total_paid,
             COALESCE(SUM(inv.balance), 0) as total_balance
      FROM invoices inv
      LEFT JOIN classes c ON inv.class_id = c.id
      ${sqlWhere}
      GROUP BY c.name
      ORDER BY total_billed DESC
    `).all(...params) as any[];

    // Revenue by category (from invoice line items)
    const categoryRevenue = db.prepare(`
      SELECT COALESCE(fc.name, 'Other') as category_name,
             COUNT(ii.id) as item_count,
             COALESCE(SUM(ii.total_amount), 0) as total_billed
      FROM invoice_items ii
      JOIN invoices inv ON ii.invoice_id = inv.id
      LEFT JOIN fee_categories fc ON ii.fee_category_id = fc.id
      ${sqlWhere}
      GROUP BY fc.name
      ORDER BY total_billed DESC
    `).all(...params) as any[];

    // Payment methods breakdown
    const paymentMethods = db.prepare(`
      SELECT p.payment_method,
             COUNT(p.id) as payment_count,
             COALESCE(SUM(p.amount), 0) as total_amount
      FROM payments p
      WHERE p.school_id = ?
      GROUP BY p.payment_method
      ORDER BY total_amount DESC
    `).all(schoolId) as any[];

    return res.json({
      success: true,
      classRevenue: classRevenue.map((c) => ({
        ...c,
        total_billed_naira: toNaira(c.total_billed),
        total_paid_naira: toNaira(c.total_paid),
        total_balance_naira: toNaira(c.total_balance),
      })),
      categoryRevenue: categoryRevenue.map((cat) => ({
        ...cat,
        total_billed_naira: toNaira(cat.total_billed),
      })),
      paymentMethods: paymentMethods.map((pm) => ({
        ...pm,
        total_amount_naira: toNaira(pm.total_amount),
      })),
    });
  }
);

// GET /api/v1/school/finance/reports/export-csv
financeRouter.get(
  '/finance/reports/export-csv',
  requireAuth,
  requireTenant,
  requireRole(FINANCIAL_ADMIN_ROLES),
  (req: AuthenticatedRequest, res) => {
    const schoolId = req.targetSchoolId!;
    const { type = 'invoices', status, academic_session_id } = req.query;

    if (type === 'payments') {
      const payments = db.prepare(`
        SELECT p.payment_reference,
               p.payment_date,
               s.admission_number,
               s.full_name as student_name,
               inv.invoice_number,
               p.amount as amount_kobo,
               p.payment_method,
               p.notes
        FROM payments p
        JOIN invoices inv ON p.invoice_id = inv.id
        JOIN students s ON p.student_id = s.id
        WHERE p.school_id = ?
        ORDER BY p.payment_date DESC
      `).all(schoolId) as any[];

      const header = 'Payment Reference,Date,Admission Number,Student Name,Invoice Number,Amount (NGN),Payment Method,Notes\n';
      const rows = payments
        .map((p) => {
          const naira = (p.amount_kobo / 100).toFixed(2);
          return [
            sanitizeCsvCell(p.payment_reference),
            sanitizeCsvCell(p.payment_date),
            sanitizeCsvCell(p.admission_number),
            sanitizeCsvCell(p.student_name || ''),
            sanitizeCsvCell(p.invoice_number),
            naira,
            sanitizeCsvCell(p.payment_method),
            sanitizeCsvCell(p.notes || ''),
          ].join(',');
        })
        .join('\n');

      res.setHeader('Content-Type', 'text/csv');
      res.setHeader('Content-Disposition', `attachment; filename="school_payments_${Date.now()}.csv"`);
      return res.send(header + rows);
    }

    // Default: Export Invoices
    let sql = `
      SELECT inv.invoice_number,
             s.admission_number,
             s.full_name as student_name,
             c.name as class_name,
             inv.issue_date,
             inv.due_date,
             inv.subtotal,
             inv.discount,
             inv.total,
             inv.amount_paid,
             inv.balance,
             inv.status,
             inv.notes
      FROM invoices inv
      JOIN students s ON inv.student_id = s.id
      LEFT JOIN classes c ON inv.class_id = c.id
      WHERE inv.school_id = ?
    `;
    const params: any[] = [schoolId];

    if (status) {
      sql += ` AND inv.status = ?`;
      params.push(status);
    }
    if (academic_session_id) {
      sql += ` AND inv.academic_session_id = ?`;
      params.push(academic_session_id);
    }

    sql += ` ORDER BY inv.created_at DESC`;
    const invoices = db.prepare(sql).all(...params) as any[];

    const header = 'Invoice Number,Admission Number,Student Name,Class,Issue Date,Due Date,Subtotal (NGN),Discount (NGN),Total (NGN),Amount Paid (NGN),Balance (NGN),Status,Notes\n';
    const rows = invoices
      .map((inv) => {
        const subtotal = (inv.subtotal / 100).toFixed(2);
        const discount = (inv.discount / 100).toFixed(2);
        const total = (inv.total / 100).toFixed(2);
        const paid = (inv.amount_paid / 100).toFixed(2);
        const balance = (inv.balance / 100).toFixed(2);
        return [
          sanitizeCsvCell(inv.invoice_number),
          sanitizeCsvCell(inv.admission_number),
          sanitizeCsvCell(inv.student_name || ''),
          sanitizeCsvCell(inv.class_name || ''),
          sanitizeCsvCell(inv.issue_date),
          sanitizeCsvCell(inv.due_date),
          subtotal,
          discount,
          total,
          paid,
          balance,
          sanitizeCsvCell(inv.status),
          sanitizeCsvCell(inv.notes || ''),
        ].join(',');
      })
      .join('\n');

    res.setHeader('Content-Type', 'text/csv');
    res.setHeader('Content-Disposition', `attachment; filename="school_invoices_${Date.now()}.csv"`);
    return res.send(header + rows);
  }
);

// GET /api/v1/school/students/:id/finance (Student financial profile: balances, invoices, payments)
financeRouter.get(
  '/students/:id/finance',
  requireAuth,
  requireTenant,
  async (req: AuthenticatedRequest, res) => {
    if (!(await checkFeeReadPolicy(req, res))) return;
    const schoolId = req.targetSchoolId!;
    const { id: studentId } = req.params;

    if (!(await canAccessStudent(req, studentId))) {
      return res.status(403).json({
        error: 'UNAUTHORIZED_STUDENT_ACCESS',
        message: 'You are not authorized to view financial records for this student.',
      });
    }

    const student = db.prepare(`SELECT * FROM students WHERE id = ? AND school_id = ?`).get(studentId, schoolId) as any;
    if (!student) {
      return res.status(404).json({ error: 'STUDENT_NOT_FOUND', message: 'Student not found in your school.' });
    }

    // Deterministic student balance calculation
    const balanceRow = db.prepare(`
      SELECT
        COALESCE(SUM(total), 0) as total_billed,
        COALESCE(SUM(discount), 0) as total_discount,
        COALESCE(SUM(amount_paid), 0) as total_paid,
        COALESCE(SUM(balance), 0) as outstanding_balance,
        COUNT(*) as total_invoices
      FROM invoices
      WHERE student_id = ? AND school_id = ? AND status != 'CANCELLED'
    `).get(studentId, schoolId) as any;

    const invoices = db.prepare(`
      SELECT * FROM invoices
      WHERE student_id = ? AND school_id = ?
      ORDER BY created_at DESC
    `).all(studentId, schoolId) as any[];

    const payments = db.prepare(`
      SELECT p.*, inv.invoice_number
      FROM payments p
      JOIN invoices inv ON p.invoice_id = inv.id
      WHERE p.student_id = ? AND p.school_id = ?
      ORDER BY p.payment_date DESC, p.created_at DESC
    `).all(studentId, schoolId) as any[];

    return res.json({
      success: true,
      student: {
        id: student.id,
        fullName: student.full_name,
        admissionNumber: student.admission_number,
        className: student.class_name,
      },
      summary: {
        totalBilledKobo: Number(balanceRow.total_billed) || 0,
        totalBilledNaira: toNaira(Number(balanceRow.total_billed) || 0),
        totalDiscountKobo: Number(balanceRow.total_discount) || 0,
        totalDiscountNaira: toNaira(Number(balanceRow.total_discount) || 0),
        totalPaidKobo: Number(balanceRow.total_paid) || 0,
        totalPaidNaira: toNaira(Number(balanceRow.total_paid) || 0),
        outstandingBalanceKobo: Number(balanceRow.outstanding_balance) || 0,
        outstandingBalanceNaira: toNaira(Number(balanceRow.outstanding_balance) || 0),
        invoiceCount: Number(balanceRow.total_invoices) || 0,
      },
      invoices: invoices.map((inv) => ({
        ...inv,
        total_naira: toNaira(inv.total),
        amount_paid_naira: toNaira(inv.amount_paid),
        balance_naira: toNaira(inv.balance),
      })),
      payments: payments.map((p) => ({
        ...p,
        amount_naira: toNaira(p.amount),
      })),
    });
  }
);
