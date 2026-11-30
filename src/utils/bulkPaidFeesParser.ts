import type { Student } from '../types/index.js';

export type PaymentMethodCode = 'BANK_TRANSFER' | 'POS' | 'CASH' | 'ONLINE' | 'CHEQUE';

export interface ParsedPaidFeeRow {
  id: string;
  rowNumber: number;
  rawIdentifier: string;
  matchedStudentId: string;
  matchedStudentName: string;
  matchedAdmissionNumber: string;
  matchConfidence: 'EXACT_ID' | 'EXACT_NAME' | 'FUZZY_NAME' | 'MANUAL' | 'UNMATCHED';
  amountText: string;
  amountKobo: number;
  categoryName: string;
  paymentMethod: PaymentMethodCode;
  paymentDate: string;
  reference: string;
  notes: string;
  error?: string;
}

/**
 * Exact string-based decimal parser (Naira -> integer Kobo) with zero IEEE-754 drift.
 * Handles: "25,000.04", "₦25,000.04", "NGN 25000.04", "25000", "25000.5"
 */
export function parseNairaToKobo(input: string | number | null | undefined): number {
  if (input === null || input === undefined) return 0;
  const cleaned = String(input)
    .replace(/[₦,$\s]/g, '')
    .replace(/^(NGN|N)/i, '')
    .trim();

  if (!cleaned || !/^-?\d+(?:\.\d+)?$/.test(cleaned)) {
    return NaN;
  }

  const isNeg = cleaned.startsWith('-');
  const unsigned = isNeg ? cleaned.slice(1) : cleaned;
  const [wholeStr, fracStr = ''] = unsigned.split('.');
  const whole = Number.parseInt(wholeStr || '0', 10);
  if (!Number.isSafeInteger(whole)) return NaN;

  const paddedFrac = (fracStr + '000').slice(0, 3);
  let koboFrac = Number.parseInt(paddedFrac.slice(0, 2), 10);
  const thirdDigit = Number.parseInt(paddedFrac[2] || '0', 10);
  let carry = 0;
  if (thirdDigit >= 5) {
    koboFrac += 1;
    if (koboFrac >= 100) {
      koboFrac = 0;
      carry = 1;
    }
  }

  const totalKobo = (whole + carry) * 100 + koboFrac;
  return isNeg ? -totalKobo : totalKobo;
}

export function formatKoboToNaira(kobo: number | null | undefined): string {
  const naira = (Number(kobo) || 0) / 100;
  return `₦${naira.toLocaleString('en-NG', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

export function koboToInputValue(kobo: number | null | undefined): string {
  const n = (Number(kobo) || 0) / 100;
  return n.toFixed(2);
}

export function normalizePaymentMethod(raw?: string, fallback: PaymentMethodCode = 'BANK_TRANSFER'): PaymentMethodCode {
  if (!raw || !raw.trim()) return fallback;
  const v = raw.trim().toUpperCase().replace(/[\s-]+/g, '_');
  if (v.includes('CASH') || v === 'TELLER') return 'CASH';
  if (v.includes('POS') || v.includes('CARD') || v.includes('TERMINAL')) return 'POS';
  if (v.includes('CHEQUE') || v.includes('CHECK') || v.includes('DRAFT')) return 'CHEQUE';
  if (v.includes('ONLINE') || v.includes('PAYSTACK') || v.includes('FLUTTERWAVE') || v.includes('WEB') || v.includes('PORTAL')) {
    return 'ONLINE';
  }
  if (v.includes('TRANSFER') || v.includes('BANK') || v.includes('NIP') || v.includes('GTB') || v.includes('ACCESS') || v.includes('UBA') || v.includes('ZENITH') || v.includes('OPAY') || v.includes('PALMPAY')) {
    return 'BANK_TRANSFER';
  }
  return fallback;
}

export function normalizePaymentDate(raw?: string, fallback?: string): string {
  const defaultDate = fallback || new Date().toISOString().slice(0, 10);
  if (!raw || !raw.trim()) return defaultDate;
  const cleaned = raw.trim();

  // YYYY-MM-DD
  if (/^\d{4}-\d{1,2}-\d{1,2}$/.test(cleaned)) {
    const [y, m, d] = cleaned.split('-');
    return `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`;
  }
  // DD/MM/YYYY or DD-MM-YYYY
  const dmy = cleaned.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/);
  if (dmy) {
    const [, d, m, y] = dmy;
    const dayNum = Number(d);
    const monNum = Number(m);
    if (monNum <= 12 && dayNum <= 31) {
      return `${y}-${m.padStart(2, '0')}-${d.padStart(2, '0')}`;
    }
    if (dayNum <= 12 && monNum <= 31) {
      return `${y}-${d.padStart(2, '0')}-${m.padStart(2, '0')}`;
    }
  }

  const parsed = Date.parse(cleaned);
  if (!Number.isNaN(parsed)) {
    return new Date(parsed).toISOString().slice(0, 10);
  }
  return defaultDate;
}

function splitDelimitedLine(line: string, delimiter: string): string[] {
  const out: string[] = [];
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
    } else if (!inQuotes && ch === delimiter) {
      out.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  out.push(current.trim());
  return out;
}

/**
 * Rejoin comma-separated thousand chunks when a user pasted unquoted amounts like:
 * "ADM-001, 25,000.04, PTA Fees" -> ["ADM-001", "25,000.04", "PTA Fees"]
 */
function repairUnquotedCommaAmounts(cells: string[]): string[] {
  const result: string[] = [];
  let i = 0;
  while (i < cells.length) {
    let curr = cells[i];
    // Matches start of a number like "₦25" or "25" followed by ",000" or ",000.04"
    while (
      i + 1 < cells.length &&
      /^(?:(?:NGN|N|₦)\s*)?\d{1,3}(?:,\d{3})*$/i.test(curr) &&
      /^\d{3}(?:\.\d{1,2})?$/.test(cells[i + 1])
    ) {
      curr = `${curr},${cells[i + 1]}`;
      i++;
    }
    result.push(curr);
    i++;
  }
  return result;
}

function detectDelimiter(lines: string[]): string {
  const sample = lines.slice(0, 5);
  const tabCount = sample.reduce((sum, l) => sum + (l.match(/\t/g)?.length || 0), 0);
  if (tabCount >= sample.length) return '\t';
  const semiCount = sample.reduce((sum, l) => sum + (l.match(/;/g)?.length || 0), 0);
  if (semiCount >= sample.length) return ';';
  const pipeCount = sample.reduce((sum, l) => sum + (l.match(/\|/g)?.length || 0), 0);
  if (pipeCount >= sample.length) return '|';
  return ',';
}

function normalizeToken(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function matchStudentFromIdentifier(
  rawIdentifier: string,
  students: Student[]
): {
  student: Student | null;
  confidence: 'EXACT_ID' | 'EXACT_NAME' | 'FUZZY_NAME' | 'UNMATCHED';
} {
  const trimmed = rawIdentifier.trim();
  if (!trimmed) return { student: null, confidence: 'UNMATCHED' };
  const lower = trimmed.toLowerCase();

  // 1. Exact admission / matric number match
  const byAdm = students.find(
    (s) => s.admission_number && s.admission_number.trim().toLowerCase() === lower
  );
  if (byAdm) return { student: byAdm, confidence: 'EXACT_ID' };

  // 2. Admission number embedded in string e.g. "Ada Obi (SCH/2025/001)"
  const byEmbeddedAdm = students.find(
    (s) => s.admission_number && lower.includes(s.admission_number.trim().toLowerCase())
  );
  if (byEmbeddedAdm) return { student: byEmbeddedAdm, confidence: 'EXACT_ID' };

  const norm = normalizeToken(trimmed);
  if (!norm) return { student: null, confidence: 'UNMATCHED' };

  // 3. Exact full name match (or reversed "Last First")
  for (const s of students) {
    const full = normalizeToken(s.full_name || `${s.first_name || ''} ${s.last_name || ''}`);
    const reversed = normalizeToken(`${s.last_name || ''} ${s.first_name || ''}`);
    if (full && (full === norm || reversed === norm)) {
      return { student: s, confidence: 'EXACT_NAME' };
    }
  }

  // 4. Fuzzy token overlap match (all query tokens present or strong overlap)
  const queryTokens = norm.split(' ').filter((t) => t.length >= 2);
  if (queryTokens.length >= 1) {
    let bestStudent: Student | null = null;
    let bestScore = 0;

    for (const s of students) {
      const target = normalizeToken(
        `${s.full_name || ''} ${s.first_name || ''} ${s.last_name || ''} ${s.admission_number || ''}`
      );
      const targetTokens = new Set(target.split(' '));
      let matches = 0;
      for (const qt of queryTokens) {
        if (targetTokens.has(qt) || target.includes(qt)) matches++;
      }
      const score = matches / Math.max(queryTokens.length, 1);
      if (score >= 0.75 && matches >= Math.min(2, queryTokens.length) && score > bestScore) {
        bestScore = score;
        bestStudent = s;
      }
    }

    if (bestStudent) {
      return { student: bestStudent, confidence: 'FUZZY_NAME' };
    }
  }

  return { student: null, confidence: 'UNMATCHED' };
}

function isAmountCell(cell: string): boolean {
  const k = parseNairaToKobo(cell);
  return Number.isFinite(k) && k > 0;
}

function looksLikeHeaderRow(cells: string[]): boolean {
  const joined = cells.join(' ').toLowerCase();
  return (
    (joined.includes('student') || joined.includes('admission') || joined.includes('matric') || joined.includes('name')) &&
    (joined.includes('amount') || joined.includes('paid') || joined.includes('fee') || joined.includes('total'))
  );
}

export function parseBulkPaidFeesText(
  rawText: string,
  students: Student[],
  defaults: {
    defaultCategoryName: string;
    defaultPaymentMethod: PaymentMethodCode;
    defaultPaymentDate: string;
  }
): ParsedPaidFeeRow[] {
  const lines = rawText
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  if (lines.length === 0) return [];

  const delimiter = detectDelimiter(lines);
  const rows: ParsedPaidFeeRow[] = [];

  let startIndex = 0;
  const firstCells = splitDelimitedLine(lines[0], delimiter);
  if (looksLikeHeaderRow(firstCells)) {
    startIndex = 1;
  }

  for (let i = startIndex; i < lines.length; i++) {
    const line = lines[i];
    let cells = splitDelimitedLine(line, delimiter);

    if (delimiter === ',') {
      cells = repairUnquotedCommaAmounts(cells);
    }

    // Fallback for WhatsApp / dash / colon style: "Ada Obi - 25,000.04 - Bank Transfer" or "SCH/001 25,000.04"
    if (cells.length === 1) {
      const dashParts = line.split(/\s+[-–—:]\s+/).map((p) => p.trim()).filter(Boolean);
      if (dashParts.length >= 2) {
        cells = dashParts;
      } else {
        const trailingAmount = line.match(/^(.+?)\s+((?:₦|NGN\s*)?\d[\d,]*(?:\.\d{1,2})?)(?:\s+(.*))?$/i);
        if (trailingAmount) {
          cells = [trailingAmount[1].trim(), trailingAmount[2].trim(), ...(trailingAmount[3] ? [trailingAmount[3].trim()] : [])];
        }
      }
    }

    // Handle 2-column student identity: [AdmissionNo, StudentName, Amount, ...]
    let identifierCell = cells[0] || '';
    let amountIndex = 1;

    if (cells.length >= 3 && !isAmountCell(cells[1]) && isAmountCell(cells[2])) {
      // Combine admission number & name for matching, preferring exact admission number first
      const firstMatch = matchStudentFromIdentifier(cells[0], students);
      identifierCell = firstMatch.student ? cells[0] : `${cells[0]} ${cells[1]}`.trim();
      amountIndex = 2;
    }

    const amountRaw = cells[amountIndex] || '';
    const amountKobo = parseNairaToKobo(amountRaw);

    const remaining = cells.slice(amountIndex + 1);
    let categoryName = defaults.defaultCategoryName;
    let paymentMethod: PaymentMethodCode = defaults.defaultPaymentMethod;
    let paymentDate = defaults.defaultPaymentDate;
    let reference = '';
    let notes = '';

    // Smartly inspect optional trailing columns: [Category, Method, Date, Reference, Notes]
    if (remaining.length > 0 && remaining[0]) {
      // Check if remaining[0] is actually a payment method or date instead of category
      const firstOpt = remaining[0];
      if (/^\d{4}-\d{1,2}-\d{1,2}$|^\d{1,2}[/-]\d{1,2}[/-]\d{4}$/.test(firstOpt)) {
        paymentDate = normalizePaymentDate(firstOpt, defaults.defaultPaymentDate);
      } else if (/^(bank[\s_-]?transfer|transfer|pos|cash|online|cheque|paystack|flutterwave)$/i.test(firstOpt)) {
        paymentMethod = normalizePaymentMethod(firstOpt, defaults.defaultPaymentMethod);
      } else {
        categoryName = firstOpt;
      }
    }
    if (remaining.length > 1 && remaining[1]) {
      if (/^\d{4}-\d{1,2}-\d{1,2}$|^\d{1,2}[/-]\d{1,2}[/-]\d{4}$/.test(remaining[1])) {
        paymentDate = normalizePaymentDate(remaining[1], defaults.defaultPaymentDate);
      } else {
        paymentMethod = normalizePaymentMethod(remaining[1], defaults.defaultPaymentMethod);
      }
    }
    if (remaining.length > 2 && remaining[2]) {
      paymentDate = normalizePaymentDate(remaining[2], defaults.defaultPaymentDate);
    }
    if (remaining.length > 3 && remaining[3]) {
      reference = remaining[3];
    }
    if (remaining.length > 4 && remaining[4]) {
      notes = remaining.slice(4).join(' ');
    }

    const { student, confidence } = matchStudentFromIdentifier(identifierCell, students);

    let error: string | undefined;
    if (!student) {
      error = 'Select student manually';
    } else if (!Number.isFinite(amountKobo) || amountKobo <= 0) {
      error = 'Enter valid amount > 0';
    }

    rows.push({
      id: `row_${i}_${Math.random().toString(36).slice(2, 7)}`,
      rowNumber: rows.length + 1,
      rawIdentifier: identifierCell,
      matchedStudentId: student?.id || '',
      matchedStudentName: student?.full_name || '',
      matchedAdmissionNumber: student?.admission_number || '',
      matchConfidence: confidence,
      amountText: Number.isFinite(amountKobo) && amountKobo > 0 ? koboToInputValue(amountKobo) : amountRaw,
      amountKobo: Number.isFinite(amountKobo) && amountKobo > 0 ? amountKobo : 0,
      categoryName,
      paymentMethod,
      paymentDate,
      reference,
      notes,
      error,
    });
  }

  return rows;
}

export function buildPaidFeesCsvTemplate(students: Student[], idLabel: string): string {
  const today = new Date().toISOString().slice(0, 10);
  const header = `${idLabel} or Student Name,Amount Paid (NGN),Fee Category,Payment Method,Payment Date,Reference`;
  const sampleStudents = students.slice(0, 3);
  if (sampleStudents.length === 0) {
    return [
      header,
      `ADM-2025-001,"25,000.04",School Fees / Tuition,BANK_TRANSFER,${today},REF-1001`,
      `ADM-2025-002,"30,500.50",Hostel / Boarding Fees,POS,${today},REF-1002`,
    ].join('\n');
  }
  const sampleRows = sampleStudents.map((s, idx) => {
    const amt = idx === 0 ? '"25,000.04"' : idx === 1 ? '"15,500.75"' : '"40,000.00"';
    const cat = idx === 0 ? 'School Fees / Tuition' : idx === 1 ? 'PTA Fees' : 'Hostel / Boarding Fees';
    const method = idx === 0 ? 'BANK_TRANSFER' : idx === 1 ? 'POS' : 'CASH';
    return `${s.admission_number || s.full_name},${amt},${cat},${method},${today},IMP-${today.replace(/-/g, '')}-${idx + 1}`;
  });
  return [header, ...sampleRows].join('\n');
}
