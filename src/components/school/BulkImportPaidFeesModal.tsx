import React, { useMemo, useState } from 'react';
import {
  X,
  Upload,
  FileSpreadsheet,
  CheckCircle2,
  AlertCircle,
  Trash2,
  Plus,
  Download,
  Sparkles,
  Receipt,
  ClipboardPaste,
  RefreshCw,
} from 'lucide-react';
import { ModalPortal } from '../common/ModalPortal.js';
import { api } from '../../services/api.js';
import {
  AcademicSessionItem,
  FeeCategoryItem,
  Student,
} from '../../types/index.js';
import {
  buildPaidFeesCsvTemplate,
  formatKoboToNaira,
  parseBulkPaidFeesText,
  parseNairaToKobo,
  ParsedPaidFeeRow,
  PaymentMethodCode,
} from '../../utils/bulkPaidFeesParser.js';

interface BulkImportPaidFeesModalProps {
  isOpen: boolean;
  onClose: () => void;
  students: Student[];
  categories: FeeCategoryItem[];
  sessions: AcademicSessionItem[];
  cycleLabel: string;
  idLabel: string;
  onCategoriesUpdated: () => Promise<void> | void;
  onImportComplete: () => Promise<void> | void;
}

export const BulkImportPaidFeesModal: React.FC<BulkImportPaidFeesModalProps> = ({
  isOpen,
  onClose,
  students,
  categories,
  sessions,
  cycleLabel,
  idLabel,
  onCategoriesUpdated,
  onImportComplete,
}) => {
  const activeSession = useMemo(
    () => sessions.find((s) => s.status === 'ACTIVE') || sessions[0] || null,
    [sessions]
  );

  const [selectedSessionId, setSelectedSessionId] = useState<string>(activeSession?.id || '');
  const [selectedTermId, setSelectedTermId] = useState<string>('');
  const [defaultCategoryId, setDefaultCategoryId] = useState<string>(categories[0]?.id || '');
  const [defaultPaymentMethod, setDefaultPaymentMethod] = useState<PaymentMethodCode>('BANK_TRANSFER');
  const [defaultPaymentDate, setDefaultPaymentDate] = useState<string>(new Date().toISOString().slice(0, 10));
  const [importMode, setImportMode] = useState<'AUTO_APPLY_OR_CREATE' | 'CREATE_NEW_PAID_INVOICE'>('AUTO_APPLY_OR_CREATE');

  // Inline quick category creation
  const [showQuickCat, setShowQuickCat] = useState(false);
  const [quickCatName, setQuickCatName] = useState('');
  const [quickCatSaving, setQuickCatSaving] = useState(false);

  // Paste & parsed state
  const [rawPaste, setRawPaste] = useState('');
  const [rows, setRows] = useState<ParsedPaidFeeRow[]>([]);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [importSummary, setImportSummary] = useState<{
    importedCount: number;
    appliedToExistingCount: number;
    createdPaidInvoicesCount: number;
    skippedCount: number;
    totalImportedNaira: number;
    results: Array<{
      rowNumber: number;
      studentName: string;
      admissionNumber: string;
      amountNaira: number;
      action: string;
      invoiceNumber: string;
      receiptNumber: string;
    }>;
    skipped: Array<{ rowNumber: number; identifier: string; reason: string }>;
  } | null>(null);

  const selectedSession = useMemo(
    () => sessions.find((s) => s.id === selectedSessionId) || null,
    [sessions, selectedSessionId]
  );
  const availableTerms = selectedSession?.terms || [];

  const defaultCategoryName = useMemo(() => {
    const found = categories.find((c) => c.id === defaultCategoryId);
    return found?.name || 'School Fees / Tuition';
  }, [categories, defaultCategoryId]);

  if (!isOpen) return null;

  const handleParseText = (textToParse: string) => {
    setError(null);
    setImportSummary(null);
    const parsed = parseBulkPaidFeesText(textToParse, students, {
      defaultCategoryName,
      defaultPaymentMethod,
      defaultPaymentDate,
    });
    setRows(parsed);
  };

  const handleFileUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const content = String(reader.result || '');
      setRawPaste(content);
      handleParseText(content);
    };
    reader.readAsText(file);
    e.target.value = '';
  };

  const handleLoadSample = () => {
    const sample = buildPaidFeesCsvTemplate(students, idLabel);
    setRawPaste(sample);
    handleParseText(sample);
  };

  const handleDownloadTemplate = () => {
    const csv = buildPaidFeesCsvTemplate(students, idLabel);
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `bulk_paid_fees_template.csv`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const handleQuickCreateCategory = async () => {
    const trimmed = quickCatName.trim();
    if (!trimmed) return;
    try {
      setQuickCatSaving(true);
      setError(null);
      const res = await api.createFeeCategory({ name: trimmed });
      await onCategoriesUpdated();
      if (res.category?.id) {
        setDefaultCategoryId(res.category.id);
      }
      setQuickCatName('');
      setShowQuickCat(false);
    } catch (err: any) {
      setError(err.message || 'Could not create fee category.');
    } finally {
      setQuickCatSaving(false);
    }
  };

  const updateRow = (id: string, patch: Partial<ParsedPaidFeeRow>) => {
    setRows((prev) =>
      prev.map((row) => {
        if (row.id !== id) return row;
        const next = { ...row, ...patch };
        if (patch.amountText !== undefined) {
          const parsedKobo = parseNairaToKobo(patch.amountText);
          next.amountKobo = Number.isFinite(parsedKobo) && parsedKobo > 0 ? parsedKobo : 0;
        }
        if (patch.matchedStudentId !== undefined) {
          const st = students.find((s) => s.id === patch.matchedStudentId);
          next.matchedStudentName = st?.full_name || '';
          next.matchedAdmissionNumber = st?.admission_number || '';
          next.matchConfidence = st ? 'MANUAL' : 'UNMATCHED';
        }
        if (!next.matchedStudentId) {
          next.error = 'Select student manually';
        } else if (!next.amountKobo || next.amountKobo <= 0) {
          next.error = 'Enter valid amount > 0';
        } else {
          next.error = undefined;
        }
        return next;
      })
    );
  };

  const addManualRow = () => {
    const firstStu = students[0];
    setRows((prev) => [
      ...prev,
      {
        id: `manual_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        rowNumber: prev.length + 1,
        rawIdentifier: firstStu?.admission_number || '',
        matchedStudentId: firstStu?.id || '',
        matchedStudentName: firstStu?.full_name || '',
        matchedAdmissionNumber: firstStu?.admission_number || '',
        matchConfidence: firstStu ? 'MANUAL' : 'UNMATCHED',
        amountText: '25000.04',
        amountKobo: 2500004,
        categoryName: defaultCategoryName,
        paymentMethod: defaultPaymentMethod,
        paymentDate: defaultPaymentDate,
        reference: '',
        notes: '',
        error: firstStu ? undefined : 'Select student manually',
      },
    ]);
  };

  const validRows = rows.filter((r) => r.matchedStudentId && r.amountKobo > 0);
  const invalidRows = rows.filter((r) => !r.matchedStudentId || r.amountKobo <= 0);
  const totalValidKobo = validRows.reduce((sum, r) => sum + r.amountKobo, 0);

  const handleCommitImport = async () => {
    if (validRows.length === 0) {
      setError('Add or paste at least one valid student payment row before importing.');
      return;
    }

    try {
      setSubmitting(true);
      setError(null);
      const res = await api.bulkImportPaidFees({
        academic_session_id: selectedSessionId || undefined,
        term_id: selectedTermId || undefined,
        default_fee_category_id: defaultCategoryId || undefined,
        default_category_name: defaultCategoryName,
        default_payment_method: defaultPaymentMethod,
        default_payment_date: defaultPaymentDate,
        mode: importMode,
        rows: validRows.map((r) => ({
          student_id: r.matchedStudentId,
          student_identifier: r.matchedAdmissionNumber || r.rawIdentifier,
          student_name: r.matchedStudentName,
          amount: r.amountText,
          category_name: r.categoryName || defaultCategoryName,
          payment_method: r.paymentMethod,
          payment_date: r.paymentDate,
          reference: r.reference || undefined,
          notes: r.notes || undefined,
        })),
      });

      setImportSummary({
        importedCount: res.importedCount,
        appliedToExistingCount: res.appliedToExistingCount,
        createdPaidInvoicesCount: res.createdPaidInvoicesCount,
        skippedCount: res.skippedCount,
        totalImportedNaira: res.totalImportedNaira,
        results: res.results || [],
        skipped: res.skipped || [],
      });
      await onImportComplete();
    } catch (err: any) {
      setError(err.message || 'Bulk payment import failed.');
    } finally {
      setSubmitting(false);
    }
  };

  const resetAll = () => {
    setRawPaste('');
    setRows([]);
    setImportSummary(null);
    setError(null);
  };

  return (
    <ModalPortal onEscape={onClose}>
      <div className="fixed inset-0 z-[9999] bg-slate-950/60 backdrop-blur-xs flex items-center justify-center p-2 sm:p-4 overflow-y-auto">
        <div
          className="bg-white rounded-2xl w-full max-w-5xl max-h-[92vh] flex flex-col shadow-2xl border border-slate-200 overflow-hidden my-auto"
          role="dialog"
          aria-modal="true"
          aria-label="Bulk Import Already-Paid School Fees"
        >
          {/* Header */}
          <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between gap-3 shrink-0">
            <div>
              <h3 className="text-base font-bold text-slate-900 flex items-center gap-2">
                <ClipboardPaste className="w-5 h-5 text-emerald-600 shrink-0" />
                Bulk Import Already-Paid School Fees
              </h3>
              <p className="text-xs text-slate-500 mt-0.5">
                Copy &amp; paste from Excel, Google Sheets, WhatsApp, or CSV. Supports exact kobo decimals (e.g. 25,000.04) and issues official receipts automatically.
              </p>
            </div>
            <button
              type="button"
              onClick={onClose}
              className="p-2 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 cursor-pointer shrink-0"
              aria-label="Close modal"
            >
              <X className="w-5 h-5" />
            </button>
          </div>

          {/* Scrollable Body */}
          <div className="flex-1 overflow-y-auto p-5 space-y-5">
            {error && (
              <div className="p-3.5 bg-rose-50 border border-rose-200 rounded-xl flex items-start gap-2 text-xs text-rose-800">
                <AlertCircle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
                <span className="flex-1">{error}</span>
                <button type="button" onClick={() => setError(null)} className="text-rose-500 hover:text-rose-700">
                  <X className="w-4 h-4" />
                </button>
              </div>
            )}

            {/* Completion Summary */}
            {importSummary ? (
              <div className="space-y-4">
                <div className="p-5 bg-emerald-50 border border-emerald-200 rounded-xl space-y-3">
                  <div className="flex items-center gap-2 text-emerald-900 font-bold text-sm">
                    <CheckCircle2 className="w-5 h-5 text-emerald-600" />
                    Import Complete — {importSummary.importedCount} Paid Fee Record(s) Posted
                  </div>
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 text-xs">
                    <div className="bg-white rounded-lg p-3 border border-emerald-100">
                      <div className="text-slate-500">Total Imported</div>
                      <div className="text-base font-bold text-emerald-700 tabular-nums mt-0.5">
                        ₦{importSummary.totalImportedNaira.toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                      </div>
                    </div>
                    <div className="bg-white rounded-lg p-3 border border-emerald-100">
                      <div className="text-slate-500">Applied to Open Bills</div>
                      <div className="text-base font-bold text-slate-900 tabular-nums mt-0.5">
                        {importSummary.appliedToExistingCount}
                      </div>
                    </div>
                    <div className="bg-white rounded-lg p-3 border border-emerald-100">
                      <div className="text-slate-500">New Paid Invoices</div>
                      <div className="text-base font-bold text-slate-900 tabular-nums mt-0.5">
                        {importSummary.createdPaidInvoicesCount}
                      </div>
                    </div>
                    <div className="bg-white rounded-lg p-3 border border-emerald-100">
                      <div className="text-slate-500">Skipped / Duplicates</div>
                      <div className="text-base font-bold text-amber-700 tabular-nums mt-0.5">
                        {importSummary.skippedCount}
                      </div>
                    </div>
                  </div>
                </div>

                {importSummary.results.length > 0 && (
                  <div className="border border-slate-200 rounded-xl overflow-hidden">
                    <div className="px-4 py-2.5 bg-slate-50 border-b border-slate-200 text-xs font-semibold text-slate-700">
                      Issued Official Receipts ({importSummary.results.length})
                    </div>
                    <div className="overflow-x-auto max-h-60 overflow-y-auto">
                      <table className="w-full text-left text-xs">
                        <thead className="bg-slate-50/70 text-slate-500 border-b border-slate-200">
                          <tr>
                            <th className="py-2 px-3">Student</th>
                            <th className="py-2 px-3">Invoice #</th>
                            <th className="py-2 px-3">Receipt #</th>
                            <th className="py-2 px-3">Posting Mode</th>
                            <th className="py-2 px-3 text-right">Amount Paid</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-slate-100">
                          {importSummary.results.map((item) => (
                            <tr key={`${item.rowNumber}-${item.receiptNumber}`}>
                              <td className="py-2 px-3 font-medium text-slate-900">
                                {item.studentName}{' '}
                                <span className="text-slate-400 font-mono text-[11px]">({item.admissionNumber})</span>
                              </td>
                              <td className="py-2 px-3 font-mono text-blue-700">{item.invoiceNumber}</td>
                              <td className="py-2 px-3 font-mono text-emerald-700 font-semibold">{item.receiptNumber}</td>
                              <td className="py-2 px-3 text-slate-600">
                                {item.action === 'APPLIED_TO_EXISTING' ? 'Settled Open Invoice' : 'New Paid Record'}
                              </td>
                              <td className="py-2 px-3 text-right font-mono tabular-nums font-semibold text-emerald-700">
                                ₦{item.amountNaira.toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}

                {importSummary.skipped.length > 0 && (
                  <div className="border border-amber-200 bg-amber-50/50 rounded-xl p-3 text-xs space-y-1">
                    <div className="font-semibold text-amber-900">Skipped Rows ({importSummary.skipped.length})</div>
                    {importSummary.skipped.map((sk) => (
                      <div key={`${sk.rowNumber}-${sk.identifier}`} className="text-amber-800">
                        Row {sk.rowNumber} ({sk.identifier || 'Blank'}): {sk.reason}
                      </div>
                    ))}
                  </div>
                )}

                <div className="flex justify-end gap-2 pt-2">
                  <button
                    type="button"
                    onClick={resetAll}
                    className="px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-lg text-xs font-semibold cursor-pointer"
                  >
                    Import Another Batch
                  </button>
                  <button
                    type="button"
                    onClick={onClose}
                    className="px-5 py-2 bg-slate-900 hover:bg-slate-800 text-white rounded-lg text-xs font-semibold cursor-pointer"
                  >
                    Done
                  </button>
                </div>
              </div>
            ) : (
              <>
                {/* Batch Defaults Row */}
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3 p-4 bg-slate-50 rounded-xl border border-slate-200 text-xs">
                  <div>
                    <label className="block font-semibold text-slate-700 mb-1">Academic Session</label>
                    <select
                      value={selectedSessionId}
                      onChange={(e) => {
                        setSelectedSessionId(e.target.value);
                        setSelectedTermId('');
                      }}
                      className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg text-slate-800"
                    >
                      <option value="">Default / Active Session</option>
                      {sessions.map((s) => (
                        <option key={s.id} value={s.id}>
                          {s.name} {s.status === 'ACTIVE' ? '(Active)' : ''}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label className="block font-semibold text-slate-700 mb-1">{cycleLabel} (Optional)</label>
                    <select
                      value={selectedTermId}
                      onChange={(e) => setSelectedTermId(e.target.value)}
                      className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg text-slate-800"
                    >
                      <option value="">Full Session / Any {cycleLabel}</option>
                      {availableTerms.map((t) => (
                        <option key={t.id} value={t.id}>
                          {t.name}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <div className="flex items-center justify-between mb-1">
                      <label className="font-semibold text-slate-700">Default Fee Category</label>
                      <button
                        type="button"
                        onClick={() => setShowQuickCat((v) => !v)}
                        className="text-[11px] font-semibold text-blue-600 hover:text-blue-800 cursor-pointer"
                      >
                        + New Category
                      </button>
                    </div>
                    {showQuickCat ? (
                      <div className="flex gap-1.5">
                        <input
                          type="text"
                          value={quickCatName}
                          onChange={(e) => setQuickCatName(e.target.value)}
                          placeholder="e.g. PTA Fees"
                          className="flex-1 px-2.5 py-1.5 bg-white border border-blue-400 rounded-lg text-xs"
                        />
                        <button
                          type="button"
                          disabled={quickCatSaving || !quickCatName.trim()}
                          onClick={handleQuickCreateCategory}
                          className="px-2.5 py-1.5 bg-blue-600 text-white rounded-lg font-semibold disabled:opacity-50 cursor-pointer"
                        >
                          {quickCatSaving ? '...' : 'Add'}
                        </button>
                      </div>
                    ) : (
                      <select
                        value={defaultCategoryId}
                        onChange={(e) => setDefaultCategoryId(e.target.value)}
                        className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg text-slate-800"
                      >
                        {categories.length === 0 && <option value="">School Fees / Tuition (Auto-Create)</option>}
                        {categories.map((c) => (
                          <option key={c.id} value={c.id}>
                            {c.name}
                          </option>
                        ))}
                      </select>
                    )}
                  </div>

                  <div>
                    <label className="block font-semibold text-slate-700 mb-1">Default Payment Method</label>
                    <select
                      value={defaultPaymentMethod}
                      onChange={(e) => setDefaultPaymentMethod(e.target.value as PaymentMethodCode)}
                      className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg text-slate-800"
                    >
                      <option value="BANK_TRANSFER">Bank Transfer</option>
                      <option value="CASH">Cash Deposit</option>
                      <option value="POS">POS Terminal</option>
                      <option value="ONLINE">Online Payment</option>
                      <option value="CHEQUE">Cheque / Draft</option>
                    </select>
                  </div>

                  <div>
                    <label className="block font-semibold text-slate-700 mb-1">Default Payment Date</label>
                    <input
                      type="date"
                      value={defaultPaymentDate}
                      onChange={(e) => setDefaultPaymentDate(e.target.value)}
                      className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg text-slate-800"
                    />
                  </div>

                  <div>
                    <label className="block font-semibold text-slate-700 mb-1">Reconciliation Mode</label>
                    <select
                      value={importMode}
                      onChange={(e) => setImportMode(e.target.value as any)}
                      className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg text-slate-800"
                    >
                      <option value="AUTO_APPLY_OR_CREATE">Match Open Invoice (or Auto-Create Paid Bill)</option>
                      <option value="CREATE_NEW_PAID_INVOICE">Always Create New Paid Invoice &amp; Receipt</option>
                    </select>
                  </div>
                </div>

                {/* Paste Box & Quick Controls */}
                <div className="space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label className="text-xs font-bold text-slate-800">
                      Paste Student Paid Fees (Columns: {idLabel} or Name, Amount Paid, optional Category, Method, Date, Reference)
                    </label>
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={handleLoadSample}
                        className="inline-flex items-center gap-1.5 px-2.5 py-1.5 bg-blue-50 hover:bg-blue-100 text-blue-700 rounded-lg text-xs font-semibold cursor-pointer"
                      >
                        <Sparkles className="w-3.5 h-3.5" /> Load Sample
                      </button>
                      <button
                        type="button"
                        onClick={handleDownloadTemplate}
                        className="inline-flex items-center gap-1.5 px-2.5 py-1.5 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-lg text-xs font-semibold cursor-pointer"
                      >
                        <Download className="w-3.5 h-3.5" /> CSV Template
                      </button>
                      <label className="inline-flex items-center gap-1.5 px-2.5 py-1.5 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-lg text-xs font-semibold cursor-pointer">
                        <Upload className="w-3.5 h-3.5" /> Upload CSV/TXT
                        <input type="file" accept=".csv,.txt,.tsv" onChange={handleFileUpload} className="hidden" />
                      </label>
                    </div>
                  </div>

                  <textarea
                    rows={5}
                    value={rawPaste}
                    onChange={(e) => {
                      setRawPaste(e.target.value);
                      handleParseText(e.target.value);
                    }}
                    placeholder={`Paste rows directly from Excel, Google Sheets, or WhatsApp, e.g.:\n${students[0]?.admission_number || 'ADM-2025-001'}, 25,000.04, School Fees / Tuition, Bank Transfer, ${defaultPaymentDate}, TRF-8841\n${students[1]?.full_name || 'Chinedu Okafor'} - 15,500.75 - PTA Fees`}
                    className="w-full p-3 bg-white border border-slate-300 rounded-xl text-xs font-mono text-slate-800 focus:outline-hidden focus:ring-2 focus:ring-emerald-500/25 focus:border-emerald-500"
                  />
                </div>

                {/* Live Matched Preview Table */}
                <div className="space-y-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-3 text-xs">
                      <span className="font-bold text-slate-900">
                        Preview &amp; Verify Rows ({rows.length})
                      </span>
                      <span className="text-emerald-700 font-semibold tabular-nums">
                        {validRows.length} Ready &bull; {formatKoboToNaira(totalValidKobo)}
                      </span>
                      {invalidRows.length > 0 && (
                        <span className="text-amber-700 font-semibold">
                          {invalidRows.length} Need Attention
                        </span>
                      )}
                    </div>
                    <button
                      type="button"
                      onClick={addManualRow}
                      className="inline-flex items-center gap-1 px-2.5 py-1.5 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-lg text-xs font-semibold cursor-pointer"
                    >
                      <Plus className="w-3.5 h-3.5" /> Add Row Manually
                    </button>
                  </div>

                  {rows.length > 0 ? (
                    <div className="border border-slate-200 rounded-xl overflow-hidden">
                      <div className="overflow-x-auto max-h-72 overflow-y-auto">
                        <table className="w-full text-left text-xs border-collapse">
                          <thead className="bg-slate-50 text-slate-600 border-b border-slate-200 sticky top-0 z-10">
                            <tr>
                              <th className="py-2 px-2.5">#</th>
                              <th className="py-2 px-2.5 min-w-[200px]">Student Match</th>
                              <th className="py-2 px-2.5 min-w-[125px]">Amount Paid (₦)</th>
                              <th className="py-2 px-2.5 min-w-[145px]">Fee Category</th>
                              <th className="py-2 px-2.5 min-w-[125px]">Method</th>
                              <th className="py-2 px-2.5 min-w-[125px]">Date</th>
                              <th className="py-2 px-2.5 min-w-[110px]">Reference</th>
                              <th className="py-2 px-2 text-center">Del</th>
                            </tr>
                          </thead>
                          <tbody className="divide-y divide-slate-100">
                            {rows.map((row, index) => (
                              <tr key={row.id} className={row.error ? 'bg-amber-50/60' : 'bg-white hover:bg-slate-50/70'}>
                                <td className="py-2 px-2.5 text-slate-400 font-mono">{index + 1}</td>
                                <td className="py-2 px-2.5">
                                  <select
                                    value={row.matchedStudentId}
                                    onChange={(e) => updateRow(row.id, { matchedStudentId: e.target.value })}
                                    className={`w-full px-2 py-1.5 rounded-lg border text-xs ${
                                      row.matchedStudentId
                                        ? 'border-slate-200 bg-white text-slate-900'
                                        : 'border-amber-400 bg-amber-50 text-amber-900 font-semibold'
                                    }`}
                                  >
                                    <option value="">
                                      -- Unmatched ({row.rawIdentifier || 'Pick Student'}) --
                                    </option>
                                    {students.map((st) => (
                                      <option key={st.id} value={st.id}>
                                        {st.full_name} ({st.admission_number})
                                      </option>
                                    ))}
                                  </select>
                                  {row.rawIdentifier && row.matchConfidence !== 'EXACT_ID' && (
                                    <div className="text-[10px] text-slate-500 mt-0.5 truncate max-w-[210px]">
                                      Pasted: &ldquo;{row.rawIdentifier}&rdquo;
                                    </div>
                                  )}
                                </td>
                                <td className="py-2 px-2.5">
                                  <input
                                    type="text"
                                    inputMode="decimal"
                                    value={row.amountText}
                                    onChange={(e) => updateRow(row.id, { amountText: e.target.value })}
                                    placeholder="25,000.04"
                                    className={`w-full px-2 py-1.5 rounded-lg border font-mono tabular-nums text-right font-semibold ${
                                      row.amountKobo > 0
                                        ? 'border-slate-200 bg-white text-slate-900'
                                        : 'border-rose-400 bg-rose-50 text-rose-900'
                                    }`}
                                  />
                                </td>
                                <td className="py-2 px-2.5">
                                  <input
                                    type="text"
                                    list="bulk-import-categories-list"
                                    value={row.categoryName}
                                    onChange={(e) => updateRow(row.id, { categoryName: e.target.value })}
                                    placeholder="School Fees"
                                    className="w-full px-2 py-1.5 rounded-lg border border-slate-200 bg-white text-slate-800"
                                  />
                                </td>
                                <td className="py-2 px-2.5">
                                  <select
                                    value={row.paymentMethod}
                                    onChange={(e) =>
                                      updateRow(row.id, { paymentMethod: e.target.value as PaymentMethodCode })
                                    }
                                    className="w-full px-2 py-1.5 rounded-lg border border-slate-200 bg-white text-slate-800"
                                  >
                                    <option value="BANK_TRANSFER">Bank Transfer</option>
                                    <option value="CASH">Cash</option>
                                    <option value="POS">POS</option>
                                    <option value="ONLINE">Online</option>
                                    <option value="CHEQUE">Cheque</option>
                                  </select>
                                </td>
                                <td className="py-2 px-2.5">
                                  <input
                                    type="date"
                                    value={row.paymentDate}
                                    onChange={(e) => updateRow(row.id, { paymentDate: e.target.value })}
                                    className="w-full px-2 py-1.5 rounded-lg border border-slate-200 bg-white text-slate-800"
                                  />
                                </td>
                                <td className="py-2 px-2.5">
                                  <input
                                    type="text"
                                    value={row.reference}
                                    onChange={(e) => updateRow(row.id, { reference: e.target.value })}
                                    placeholder="Optional Ref"
                                    className="w-full px-2 py-1.5 rounded-lg border border-slate-200 bg-white text-slate-800 font-mono"
                                  />
                                </td>
                                <td className="py-2 px-2 text-center">
                                  <button
                                    type="button"
                                    onClick={() => setRows((prev) => prev.filter((r) => r.id !== row.id))}
                                    className="p-1 text-slate-400 hover:text-rose-600 cursor-pointer"
                                    title="Remove row"
                                  >
                                    <Trash2 className="w-3.5 h-3.5" />
                                  </button>
                                </td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                      <datalist id="bulk-import-categories-list">
                        {categories.map((c) => (
                          <option key={c.id} value={c.name} />
                        ))}
                      </datalist>
                    </div>
                  ) : (
                    <div className="p-6 border border-dashed border-slate-300 rounded-xl text-center text-xs text-slate-500 space-y-1">
                      <FileSpreadsheet className="w-7 h-7 text-slate-300 mx-auto" />
                      <p className="font-medium text-slate-600">
                        Paste student payments above, upload a CSV file, or click &ldquo;Load Sample&rdquo; to preview.
                      </p>
                    </div>
                  )}
                </div>
              </>
            )}
          </div>

          {/* Sticky Footer */}
          {!importSummary && (
            <div className="px-5 py-3.5 border-t border-slate-200 bg-slate-50 flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3 shrink-0">
              <div className="text-xs text-slate-600 tabular-nums">
                Ready to post: <strong className="text-slate-900">{validRows.length}</strong> payment(s) &bull; Total:{' '}
                <strong className="text-emerald-700 font-mono">{formatKoboToNaira(totalValidKobo)}</strong>
              </div>
              <div className="flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={onClose}
                  className="px-4 py-2 bg-white border border-slate-300 hover:bg-slate-100 text-slate-700 rounded-lg text-xs font-semibold cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={submitting || validRows.length === 0}
                  onClick={handleCommitImport}
                  className="inline-flex items-center justify-center gap-1.5 px-5 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg text-xs font-semibold disabled:opacity-50 cursor-pointer"
                >
                  {submitting ? (
                    <>
                      <RefreshCw className="w-3.5 h-3.5 animate-spin" /> Importing &amp; Issuing Receipts...
                    </>
                  ) : (
                    <>
                      <Receipt className="w-3.5 h-3.5" /> Import {validRows.length} Paid Fee(s) &amp; Issue Receipts
                    </>
                  )}
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </ModalPortal>
  );
};
