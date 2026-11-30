/**
 * Universal Bulk Results Paste & CSV Parser
 * Works across Primary, Secondary, and Tertiary schools for BOTH:
 *  1. Wide Class Broadsheet Matrix format:
 *     (Optional S/N) | Admission/Matric No | (Optional Student Name) | Subject 1 | Subject 2 | ...
 *     Each cell can be a total score (e.g. "78", "78/100", "78 (A)") OR "CA/Exam" (e.g. "28/50" or "28+50").
 *     Subject headers can include code & credit units e.g. "FHC 111 (3u)", "FHC 111 Maternal Health",
 *     "MTH 101 - Mathematics (4u)", or plain titles like "Introduction to Anatomy".
 *  2. Long Row-by-Row Multi-Term / Multi-Year CSV/TSV format:
 *     Header-aware OR positional columns for Admission No, (Optional Student Name), Session,
 *     Term/Semester, Class, Subject Code, Subject Name, Units, CA, Exam, Total, Department.
 */

export interface ParsedBulkResultRow {
  admission_number: string;
  student_name?: string;
  session_name: string;
  term_name: string;
  class_name: string;
  department?: string;
  subject_code: string;
  subject_name: string;
  credit_units: string;
  ca_score: string;
  exam_score: string;
  total_score: string;
}

export interface BroadsheetParseResult {
  rows: ParsedBulkResultRow[];
  detectedSubjects: Array<{ code: string; name: string; credit_units: number }>;
  studentRowsCount: number;
  skippedSummaryCols: string[];
  skippedCellsCount?: number;
  error?: string;
}

/**
 * Normalizes a course code for comparison (e.g. "FHC 111", "FHC-111", "fhc111" -> "FHC111").
 */
export function normalizeCourseCodeKey(code?: string | null): string {
  return String(code || '')
    .trim()
    .toUpperCase()
    .replace(/[\s\-_/]+/g, '');
}

/**
 * Splits a CSV or TSV line respecting quoted strings (e.g. "Intro, Part 1").
 */
export function splitSpreadsheetLine(line: string): string[] {
  if (line.includes('\t')) {
    return line.split('\t').map((c) => c.trim().replace(/^"|"$/g, ''));
  }
  const cols: string[] = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      cols.push(cur.trim());
      cur = '';
    } else {
      cur += ch;
    }
  }
  cols.push(cur.trim());
  return cols;
}

const SUMMARY_COL_RE =
  /^(total|grand\s*total|sum|average|avg|mean|percentage|%|position|pos|rank|grade|gpa|cgpa|remark|remarks|comment|comments|status|standing|units|tcu|tcp|tgp)$/i;

const SERIAL_COL_RE = /^(s\/?n|sn|s\.n\.?|no\.?|#|serial)$/i;
const ID_COL_RE = /^(admission|adm|matric|reg|student[\s_]*id|pupil[\s_]*id|id[\s_]*no)/i;
const NAME_COL_RE = /^(student[\s_]*name|pupil[\s_]*name|learner[\s_]*name|full[\s_]*name|name)$/i;

/**
 * Parses a subject header like:
 * - "FHC 111 - Maternal Care (3u)"
 * - "FHC 111 Maternal Care (3u)"
 * - "CSC101 (3)"
 * - "Introduction to Anatomy" (plain title -> code stays empty so server matches strictly by full name and never collides!)
 */
export function parseSubjectColumnHeader(
  rawHeader: string,
  knownSubjects: Array<{ code?: string | null; name: string; credit_units?: number | null }> = []
): { code: string; name: string; credit_units: number } {
  let clean = rawHeader.trim().replace(/\s+/g, ' ');
  let explicitUnits: number | null = null;

  // Extract trailing credit unit annotations like "(3u)", "(2 units)", "[4u]", "(3)"
  const unitMatch = clean.match(/[\(\[]\s*(\d{1,2})\s*(?:u|cu|unit|units|cr|credits?)?\s*[\)\]]\s*$/i);
  if (unitMatch) {
    const parsedU = Number(unitMatch[1]);
    if (Number.isFinite(parsedU) && parsedU >= 0 && parsedU <= 12) {
      explicitUnits = parsedU;
      clean = clean.slice(0, unitMatch.index).trim();
    }
  }

  // 1. Try matching directly against school's known subjects catalog by exact full name or exact course code
  const lowerClean = clean.toLowerCase();
  const cleanCodeKey = normalizeCourseCodeKey(clean);
  const directKnown = knownSubjects.find(
    (s) =>
      s.name.trim().replace(/\s+/g, ' ').toLowerCase() === lowerClean ||
      (s.code &&
        /^[A-Za-z]{2,8}[\s\-/]?\d{2,4}[A-Za-z]?$/.test(clean) &&
        normalizeCourseCodeKey(s.code) === cleanCodeKey)
  );
  if (directKnown) {
    return {
      code: (directKnown.code || '').trim().toUpperCase(),
      name: directKnown.name.trim(),
      credit_units: explicitUnits ?? Number(directKnown.credit_units ?? 3),
    };
  }

  // 2. Explicit course code + separator + title, e.g. "FHC 111 - Maternal Care", "CHE-102: Anatomy"
  const sepMatch = clean.match(/^([A-Za-z]{2,8}\s*[-/]?\s*\d{2,4}[A-Za-z]?)\s*[-:|]\s*(.+)$/);
  if (sepMatch) {
    const code = sepMatch[1].trim().replace(/\s+/g, ' ').toUpperCase();
    const title = sepMatch[2].trim();
    const codeKey = normalizeCourseCodeKey(code);
    const byCode = knownSubjects.find((s) => s.code && normalizeCourseCodeKey(s.code) === codeKey);
    return {
      code,
      name: title || byCode?.name || code,
      credit_units: explicitUnits ?? Number(byCode?.credit_units ?? 3),
    };
  }

  // 3. Space-separated course code + title, e.g. "FHC 111 Maternal Health", "GST101 Use of English"
  const spaceCodeMatch = clean.match(/^([A-Za-z]{2,8}\s*[-/]?\s*\d{2,4}[A-Za-z]?)\s+([A-Za-z].+)$/);
  if (spaceCodeMatch) {
    const code = spaceCodeMatch[1].trim().replace(/\s+/g, ' ').toUpperCase();
    const title = spaceCodeMatch[2].trim();
    const codeKey = normalizeCourseCodeKey(code);
    const byCode = knownSubjects.find((s) => s.code && normalizeCourseCodeKey(s.code) === codeKey);
    return {
      code,
      name: title || byCode?.name || code,
      credit_units: explicitUnits ?? Number(byCode?.credit_units ?? 3),
    };
  }

  // 4. Pure course code e.g. "FHC 111", "CSC101", "CHE-204"
  if (/^[A-Za-z]{2,8}\s*[-/]?\s*\d{2,4}[A-Za-z]?$/.test(clean)) {
    const code = clean.replace(/\s+/g, ' ').toUpperCase();
    const codeKey = normalizeCourseCodeKey(code);
    const byCode = knownSubjects.find((s) => s.code && normalizeCourseCodeKey(s.code) === codeKey);
    return {
      code,
      name: byCode?.name || code,
      credit_units: explicitUnits ?? Number(byCode?.credit_units ?? 3),
    };
  }

  // 5. Plain subject/course title without an explicit course code (e.g. "Introduction to Anatomy",
  // "Community Health II", "Mathematics"). Leave `code` empty so distinct titles NEVER collide on
  // a truncated 5-letter auto-prefix (like INTTO or COMHE); the backend assigns a unique code safely.
  return {
    code: '',
    name: clean,
    credit_units: explicitUnits ?? 3,
  };
}

/**
 * Parses a single broadsheet score cell:
 * - "78" / "78.5" / "78%" / "78 (A)" / "78 A" -> total score
 * - "78/100" -> total score 78 (score out of 100)
 * - "28/50" or "28+50" -> CA 28, Exam 50, Total 78
 */
function parseBroadsheetScoreCell(rawCell: string): { ca: string; exam: string; total: string } | null {
  const cell = rawCell.trim();
  if (!cell || cell === '-' || cell === '—' || cell.toUpperCase() === 'N/A' || cell.toUpperCase() === 'ABS') {
    return null;
  }

  // Score out of 100 format e.g. "78/100" or "84.5 / 100"
  const outOfHundred = cell.match(/^(\d+(?:\.\d+)?)\s*\/\s*100(?:\.0+)?$/);
  if (outOfHundred) {
    const val = Number(outOfHundred[1]);
    if (Number.isFinite(val) && val >= 0 && val <= 100) {
      return { ca: '', exam: '', total: String(val) };
    }
  }

  // CA/Exam or CA+Exam format e.g. "28/50" or "28+50"
  const splitMatch = cell.match(/^(\d+(?:\.\d+)?)\s*[\/+]\s*(\d+(?:\.\d+)?)$/);
  if (splitMatch) {
    const caNum = Number(splitMatch[1]);
    const exNum = Number(splitMatch[2]);
    const sum = Math.round((caNum + exNum) * 100) / 100;
    if (Number.isFinite(sum) && sum >= 0 && sum <= 100) {
      return { ca: splitMatch[1], exam: splitMatch[2], total: String(sum) };
    }
  }

  // Plain numeric score with optional trailing %, grade letter "(A)", or "A"/"B+" suffix
  const cleanedNum = cell
    .replace(/%$/, '')
    .replace(/\s*\([A-Fa-f][+-]?\)\s*$/, '')
    .replace(/\s+[A-Fa-f][+-]?$/, '')
    .trim();
  if (/^\d+(?:\.\d+)?$/.test(cleanedNum)) {
    const val = Number(cleanedNum);
    if (Number.isFinite(val) && val >= 0 && val <= 100) {
      return { ca: '', exam: '', total: cleanedNum };
    }
  }

  return null;
}

/**
 * Parses a Class Broadsheet Matrix pasted from Excel / Google Sheets / CSV into normalized rows
 * ready for the bulk results preview/import API.
 */
export function parseClassBroadsheetMatrix(
  rawText: string,
  context: {
    sessionName: string;
    termName: string;
    className: string;
    department?: string;
    knownSubjects?: Array<{ code?: string | null; name: string; credit_units?: number | null }>;
  }
): BroadsheetParseResult {
  const lines = rawText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  if (lines.length < 2) {
    return {
      rows: [],
      detectedSubjects: [],
      studentRowsCount: 0,
      skippedSummaryCols: [],
      error: 'Paste a header row (with student ID & subject/course names) plus at least one student score row.',
    };
  }

  const headerCols = splitSpreadsheetLine(lines[0]);
  if (headerCols.length < 2) {
    return {
      rows: [],
      detectedSubjects: [],
      studentRowsCount: 0,
      skippedSummaryCols: [],
      error: 'Could not detect multiple columns. Separate columns with tabs (Excel) or commas (CSV).',
    };
  }

  let serialColIdx = -1;
  let idColIdx = -1;
  let nameColIdx = -1;

  headerCols.forEach((col, idx) => {
    const c = col.trim();
    if (serialColIdx === -1 && SERIAL_COL_RE.test(c)) {
      serialColIdx = idx;
    } else if (idColIdx === -1 && ID_COL_RE.test(c)) {
      idColIdx = idx;
    } else if (nameColIdx === -1 && NAME_COL_RE.test(c)) {
      nameColIdx = idx;
    }
  });

  // Fallback if user didn't label the ID column explicitly: first non-serial column is ID/Name
  if (idColIdx === -1 && nameColIdx === -1) {
    idColIdx = serialColIdx === 0 ? 1 : 0;
  }

  const subjectColumns: Array<{ colIdx: number; code: string; name: string; credit_units: number }> = [];
  const skippedSummaryCols: string[] = [];

  headerCols.forEach((col, idx) => {
    if (idx === serialColIdx || idx === idColIdx || idx === nameColIdx) return;
    const trimmed = col.trim();
    if (!trimmed) return;
    if (SUMMARY_COL_RE.test(trimmed)) {
      skippedSummaryCols.push(trimmed);
      return;
    }
    const parsedSub = parseSubjectColumnHeader(trimmed, context.knownSubjects || []);
    subjectColumns.push({ colIdx: idx, ...parsedSub });
  });

  if (subjectColumns.length === 0) {
    return {
      rows: [],
      detectedSubjects: [],
      studentRowsCount: 0,
      skippedSummaryCols,
      error: 'No subject/course score columns were found in the header row.',
    };
  }

  const rows: ParsedBulkResultRow[] = [];
  let studentRowsCount = 0;
  let skippedCellsCount = 0;

  for (let rIdx = 1; rIdx < lines.length; rIdx++) {
    const cols = splitSpreadsheetLine(lines[rIdx]);
    const rawId = idColIdx >= 0 ? (cols[idColIdx] || '').trim() : '';
    const rawName = nameColIdx >= 0 ? (cols[nameColIdx] || '').trim() : '';
    const identifier = rawId || rawName;
    if (!identifier) continue;

    let addedForStudent = false;
    for (const sub of subjectColumns) {
      const rawCell = (cols[sub.colIdx] || '').trim();
      if (!rawCell || rawCell === '-' || rawCell === '—' || rawCell.toUpperCase() === 'N/A' || rawCell.toUpperCase() === 'ABS') {
        continue;
      }

      const parsedCell = parseBroadsheetScoreCell(rawCell);
      if (!parsedCell) {
        skippedCellsCount += 1;
        continue;
      }

      rows.push({
        admission_number: rawId || rawName,
        student_name: rawName || undefined,
        session_name: context.sessionName.trim(),
        term_name: context.termName.trim(),
        class_name: context.className.trim(),
        department: context.department?.trim() || '',
        subject_code: sub.code,
        subject_name: sub.name,
        credit_units: String(sub.credit_units),
        ca_score: parsedCell.ca,
        exam_score: parsedCell.exam,
        total_score: parsedCell.total,
      });
      addedForStudent = true;
    }

    if (addedForStudent) studentRowsCount += 1;
  }

  if (rows.length === 0) {
    return {
      rows: [],
      detectedSubjects: subjectColumns.map(({ code, name, credit_units }) => ({ code, name, credit_units })),
      studentRowsCount: 0,
      skippedSummaryCols,
      skippedCellsCount,
      error: 'No numeric scores were found under the subject/course columns. Enter numbers like 78 or CA/Exam like 28/50.',
    };
  }

  return {
    rows,
    detectedSubjects: subjectColumns.map(({ code, name, credit_units }) => ({ code, name, credit_units })),
    studentRowsCount,
    skippedSummaryCols,
    skippedCellsCount,
  };
}

/**
 * Parses Long Multi-Term / Multi-Year CSV or Excel TSV rows.
 * Header-aware (supports flexible column ordering + optional student_name & department columns),
 * with automatic positional fallback when no header row is provided.
 */
export function parseLongBulkResultsCsv(rawText: string): {
  rows: ParsedBulkResultRow[];
  error?: string;
} {
  const lines = rawText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  if (lines.length === 0) {
    return { rows: [], error: 'Paste or upload at least one CSV/Excel row.' };
  }

  let hasLeadingSerial = false;
  let startIdx = 0;

  const firstCols = splitSpreadsheetLine(lines[0]);
  const firstRowJoined = firstCols.join(' ');
  const isHeaderRow =
    (/admission|matric|student|pupil|s\/?n|serial|reg/i.test(firstCols[0] || '') &&
      /session|term|semester|class|level|subject|course|score|total/i.test(firstRowJoined)) ||
    (SERIAL_COL_RE.test(firstCols[0] || '') && /admission|matric|student|reg/i.test(firstCols[1] || ''));

  // Build dynamic column map if header row is detected
  const headerIdx: Partial<Record<
    'adm' | 'name' | 'session' | 'term' | 'cls' | 'code' | 'subject' | 'units' | 'ca' | 'exam' | 'total' | 'dept',
    number
  >> = {};

  if (isHeaderRow) {
    startIdx = 1;
    firstCols.forEach((rawH, idx) => {
      const h = rawH.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
      if (headerIdx.adm === undefined && /^(admission|adm|matric|reg_?no|student_?id|pupil_?id|id_?no)/.test(h)) {
        headerIdx.adm = idx;
      } else if (headerIdx.name === undefined && /^(student_?name|pupil_?name|learner_?name|full_?name|name)$/.test(h)) {
        headerIdx.name = idx;
      } else if (headerIdx.session === undefined && /^(academic_?)?session(_?name)?$|^year$/.test(h)) {
        headerIdx.session = idx;
      } else if (headerIdx.term === undefined && /^(term|semester|cycle)(_?name)?$/.test(h)) {
        headerIdx.term = idx;
      } else if (headerIdx.cls === undefined && /^(class|level|grade|programme|program)(_?name)?$/.test(h)) {
        headerIdx.cls = idx;
      } else if (headerIdx.dept === undefined && /^(department|dept|arm|faculty|track)$/.test(h)) {
        headerIdx.dept = idx;
      } else if (headerIdx.code === undefined && /^(subject|course)_?code$|^code$/.test(h)) {
        headerIdx.code = idx;
      } else if (headerIdx.subject === undefined && /^(subject|course)(_?name|_?title)?$|^title$/.test(h)) {
        headerIdx.subject = idx;
      } else if (headerIdx.units === undefined && /^(credit_?units?|units?|cu|credit)$/.test(h)) {
        headerIdx.units = idx;
      } else if (headerIdx.ca === undefined && /^(ca|ca_?score|test|cont_?assess)/.test(h)) {
        headerIdx.ca = idx;
      } else if (headerIdx.exam === undefined && /^(exam|exam_?score)$/.test(h)) {
        headerIdx.exam = idx;
      } else if (headerIdx.total === undefined && /^(total|total_?score|score|mark|final_?score)$/.test(h)) {
        headerIdx.total = idx;
      }
    });
    hasLeadingSerial = SERIAL_COL_RE.test(firstCols[0] || '');
  } else if (
    firstCols.length >= 6 &&
    /^\d{1,4}$/.test(firstCols[0] || '') &&
    /(19|20)\d{2}\s*[\/-]\s*(19|20)\d{2}/.test(firstCols[2] || '')
  ) {
    hasLeadingSerial = true;
  }

  const useHeaderMap =
    isHeaderRow &&
    (headerIdx.adm !== undefined || headerIdx.name !== undefined) &&
    (headerIdx.subject !== undefined || headerIdx.code !== undefined);

  const parsed: ParsedBulkResultRow[] = [];
  for (let i = startIdx; i < lines.length; i++) {
    const rawCols = splitSpreadsheetLine(lines[i]);
    if (useHeaderMap) {
      const get = (k: keyof typeof headerIdx) => {
        const idx = headerIdx[k];
        return idx !== undefined ? (rawCols[idx] || '').trim() : '';
      };
      const adm = get('adm');
      const stuName = get('name');
      const rawCode = get('code').toUpperCase();
      const rawSub = get('subject');
      if ((!adm && !stuName) || (!rawCode && !rawSub)) continue;

      parsed.push({
        admission_number: adm || stuName,
        student_name: stuName || undefined,
        session_name: get('session'),
        term_name: get('term'),
        class_name: get('cls'),
        subject_code: rawCode,
        subject_name: rawSub || rawCode,
        credit_units: get('units') || '3',
        ca_score: get('ca'),
        exam_score: get('exam'),
        total_score: get('total'),
        department: get('dept'),
      });
    } else {
      let cols = rawCols;
      if (hasLeadingSerial) cols = cols.slice(1);
      if (cols.length < 5) continue;

      parsed.push({
        admission_number: cols[0] || '',
        session_name: cols[1] || '',
        term_name: cols[2] || '',
        class_name: cols[3] || '',
        subject_code: (cols[4] || '').toUpperCase(),
        subject_name: cols[5] || cols[4] || '',
        credit_units: cols[6] || '3',
        ca_score: cols[7] || '',
        exam_score: cols[8] || '',
        total_score: cols[9] || '',
        department: cols[10] || '',
      });
    }
  }

  if (parsed.length === 0) {
    return {
      rows: [],
      error:
        'No valid rows detected. Use columns: admission_number, session_name, term_name, class_name, subject_code, subject_name, credit_units, ca_score, exam_score, total_score.',
    };
  }

  return { rows: parsed };
}
