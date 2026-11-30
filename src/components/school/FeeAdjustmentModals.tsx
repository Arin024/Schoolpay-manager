import React, { useEffect, useMemo, useState } from 'react';
import {
  X,
  Plus,
  Layers,
  Edit3,
  Copy,
  SlidersHorizontal,
  Trash2,
  AlertCircle,
  CheckCircle2,
  Percent,
  Tag,
} from 'lucide-react';
import { ModalPortal } from '../common/ModalPortal.js';
import { api } from '../../services/api.js';
import {
  AcademicSessionItem,
  ClassItem,
  FeeCategoryItem,
  FeeStructureDef,
  InvoiceDef,
} from '../../types/index.js';
import {
  formatKoboToNaira,
  koboToInputValue,
  parseNairaToKobo,
} from '../../utils/bulkPaidFeesParser.js';

interface InlineCategoryCreatorProps {
  onCreated: (cat: FeeCategoryItem) => void;
  onCancel: () => void;
}

export const InlineCategoryCreator: React.FC<InlineCategoryCreatorProps> = ({
  onCreated,
  onCancel,
}) => {
  const [name, setName] = useState('');
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const handleSave = async () => {
    const trimmed = name.trim();
    if (!trimmed) return;
    try {
      setSaving(true);
      setErr(null);
      const res = await api.createFeeCategory({ name: trimmed });
      if (res.category) {
        onCreated(res.category);
      }
    } catch (e: any) {
      setErr(e.message || 'Could not add category');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="p-2.5 bg-blue-50/80 border border-blue-200 rounded-xl space-y-1.5">
      <div className="flex items-center gap-2">
        <Tag className="w-3.5 h-3.5 text-blue-600 shrink-0" />
        <input
          type="text"
          value={name}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              handleSave();
            }
          }}
          placeholder="New category name (e.g. PTA Fees, Hostel Fees)"
          className="flex-1 px-2.5 py-1.5 bg-white border border-blue-300 rounded-lg text-xs text-slate-900 focus:outline-hidden focus:ring-2 focus:ring-blue-500/20"
          autoFocus
        />
        <button
          type="button"
          disabled={saving || !name.trim()}
          onClick={handleSave}
          className="px-3 py-1.5 bg-blue-600 hover:bg-blue-700 text-white rounded-lg text-xs font-semibold disabled:opacity-50 cursor-pointer"
        >
          {saving ? 'Adding...' : 'Save'}
        </button>
        <button
          type="button"
          onClick={onCancel}
          className="p-1.5 text-slate-400 hover:text-slate-700 cursor-pointer"
          aria-label="Cancel new category"
        >
          <X className="w-3.5 h-3.5" />
        </button>
      </div>
      {err && <div className="text-[11px] text-rose-700 font-medium">{err}</div>}
    </div>
  );
};

/* ============================================================================
   1. CREATE / EDIT FEE STRUCTURE MODAL
   ============================================================================ */
interface FeeStructureEditorModalProps {
  isOpen: boolean;
  editingStructure: FeeStructureDef | null;
  onClose: () => void;
  classes: ClassItem[];
  categories: FeeCategoryItem[];
  sessions: AcademicSessionItem[];
  classLabel: string;
  classPlural: string;
  cycleLabel: string;
  isTertiary: boolean;
  onCategoriesUpdated: () => Promise<void> | void;
  onSaved: (message: string) => Promise<void> | void;
}

export const FeeStructureEditorModal: React.FC<FeeStructureEditorModalProps> = ({
  isOpen,
  editingStructure,
  onClose,
  classes,
  categories,
  sessions,
  classLabel,
  classPlural,
  cycleLabel,
  isTertiary,
  onCategoriesUpdated,
  onSaved,
}) => {
  const activeSession = useMemo(
    () => sessions.find((s) => s.status === 'ACTIVE') || sessions[0] || null,
    [sessions]
  );

  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [classId, setClassId] = useState('');
  const [sessionId, setSessionId] = useState('');
  const [termId, setTermId] = useState('');
  const [billingCycle, setBillingCycle] = useState<'PER_TERM' | 'PER_SEMESTER' | 'PER_SESSION' | 'ONE_TIME'>(
    isTertiary ? 'PER_SEMESTER' : 'PER_TERM'
  );
  const [items, setItems] = useState<
    Array<{ categoryId: string; amount: string; compulsory: boolean; desc: string }>
  >([{ categoryId: '', amount: '25000.00', compulsory: true, desc: '' }]);
  const [showInlineCat, setShowInlineCat] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!isOpen) return;
    setError(null);
    setShowInlineCat(false);
    if (editingStructure) {
      setName(editingStructure.name || '');
      setDescription(editingStructure.description || '');
      setClassId(editingStructure.class_id || '');
      setSessionId(editingStructure.academic_session_id || '');
      setTermId(editingStructure.term_id || '');
      setBillingCycle(
        editingStructure.billing_cycle || (isTertiary ? 'PER_SEMESTER' : 'PER_TERM')
      );
      if (editingStructure.items && editingStructure.items.length > 0) {
        setItems(
          editingStructure.items.map((it) => ({
            categoryId: it.fee_category_id || '',
            amount: koboToInputValue(it.amount),
            compulsory: Boolean(it.compulsory),
            desc: it.description || it.category_name || '',
          }))
        );
      } else {
        setItems([
          {
            categoryId: categories[0]?.id || '',
            amount: '25000.00',
            compulsory: true,
            desc: categories[0]?.name || 'Tuition Fee',
          },
        ]);
      }
    } else {
      setName('');
      setDescription('');
      setClassId('');
      setSessionId(activeSession?.id || '');
      setTermId('');
      setBillingCycle(isTertiary ? 'PER_SEMESTER' : 'PER_TERM');
      setItems([
        {
          categoryId: categories[0]?.id || '',
          amount: '25000.00',
          compulsory: true,
          desc: categories[0]?.name || 'School Fees',
        },
      ]);
    }
  }, [isOpen, editingStructure, activeSession?.id, isTertiary, categories]);

  const selectedSession = useMemo(
    () => sessions.find((s) => s.id === sessionId) || null,
    [sessions, sessionId]
  );
  const availableTerms = selectedSession?.terms || [];

  const totalKobo = useMemo(() => {
    return items.reduce((sum, it) => {
      const k = parseNairaToKobo(it.amount);
      return sum + (Number.isFinite(k) && k > 0 ? k : 0);
    }, 0);
  }, [items]);

  if (!isOpen) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (!name.trim()) {
      setError('Please enter a fee structure name.');
      return;
    }

    const payloadItems: Array<{
      fee_category_id?: string;
      category_name?: string;
      amount: string;
      compulsory: boolean;
      description: string;
    }> = [];

    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      const kobo = parseNairaToKobo(it.amount);
      if (!Number.isFinite(kobo) || kobo < 0) {
        setError(`Row ${i + 1}: Please enter a valid fee amount (e.g. 25,000.04).`);
        return;
      }
      if (!it.categoryId && !it.desc.trim()) {
        setError(`Row ${i + 1}: Please select a fee category or enter a fee name.`);
        return;
      }
      payloadItems.push({
        fee_category_id: it.categoryId || undefined,
        category_name: !it.categoryId ? it.desc.trim() : undefined,
        amount: it.amount,
        compulsory: it.compulsory,
        description: it.desc.trim() || categories.find((c) => c.id === it.categoryId)?.name || 'Fee Item',
      });
    }

    try {
      setSaving(true);
      const body = {
        name: name.trim(),
        description: description.trim() || undefined,
        class_id: classId || undefined,
        academic_session_id: sessionId || undefined,
        term_id: termId || undefined,
        billing_cycle: billingCycle,
        items: payloadItems,
      };
      if (editingStructure) {
        await api.updateFeeStructure(editingStructure.id, {
          ...body,
          class_id: classId || null,
          academic_session_id: sessionId || null,
          term_id: termId || null,
        });
        await onSaved(`Fee structure "${name.trim()}" updated successfully.`);
      } else {
        await api.createFeeStructure(body);
        await onSaved(`Fee structure "${name.trim()}" created successfully.`);
      }
      onClose();
    } catch (err: any) {
      setError(err.message || 'Could not save fee structure.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <ModalPortal onEscape={onClose}>
      <div className="fixed inset-0 z-[9999] bg-slate-950/60 backdrop-blur-xs flex items-center justify-center p-2 sm:p-4 overflow-y-auto">
        <div
          className="bg-white rounded-2xl w-full max-w-2xl max-h-[92vh] flex flex-col shadow-2xl border border-slate-200 overflow-hidden my-auto"
          role="dialog"
          aria-modal="true"
          aria-label={editingStructure ? 'Edit Fee Structure' : 'New Fee Structure'}
        >
          <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between shrink-0">
            <div>
              <h3 className="font-bold text-slate-900 text-base flex items-center gap-2">
                <Layers className="w-5 h-5 text-blue-600" />
                {editingStructure ? 'Edit Fee Structure' : 'Create Fee Structure'}
              </h3>
              <p className="text-xs text-slate-500 mt-0.5">
                Set exact fees with decimals (e.g. 25,000.04) per {cycleLabel.toLowerCase()}, session, or one-time levy.
              </p>
            </div>
            <button
              type="button"
              onClick={onClose}
              className="p-2 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 cursor-pointer"
              aria-label="Close modal"
            >
              <X className="w-5 h-5" />
            </button>
          </div>

          <form onSubmit={handleSubmit} className="flex flex-col flex-1 overflow-hidden">
            <div className="flex-1 overflow-y-auto p-5 space-y-4 text-xs">
              {error && (
                <div className="p-3 bg-rose-50 border border-rose-200 rounded-xl text-rose-800 flex items-start gap-2">
                  <AlertCircle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
                  <span>{error}</span>
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="sm:col-span-2">
                  <label className="block font-semibold text-slate-700 mb-1">Structure Name *</label>
                  <input
                    type="text"
                    required
                    placeholder={`e.g. ${isTertiary ? '100 Level 1st Semester Standard Fees' : 'JSS 1 First Term Standard Fees'}`}
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                    className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg text-slate-900 focus:outline-hidden focus:ring-2 focus:ring-blue-500/20"
                  />
                </div>

                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Billing Frequency *</label>
                  <select
                    value={billingCycle}
                    onChange={(e) => setBillingCycle(e.target.value as any)}
                    className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg text-slate-800"
                  >
                    <option value="PER_TERM">Per Term</option>
                    <option value="PER_SEMESTER">Per Semester</option>
                    <option value="PER_SESSION">Per Academic Session (Annual)</option>
                    <option value="ONE_TIME">One-Time / Special Levy</option>
                  </select>
                </div>

                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Target {classLabel}</label>
                  <select
                    value={classId}
                    onChange={(e) => setClassId(e.target.value)}
                    className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg text-slate-800"
                  >
                    <option value="">All {classPlural}</option>
                    {classes.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Academic Session</label>
                  <select
                    value={sessionId}
                    onChange={(e) => {
                      setSessionId(e.target.value);
                      setTermId('');
                    }}
                    className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg text-slate-800"
                  >
                    <option value="">Any / General Session</option>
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
                    value={termId}
                    onChange={(e) => setTermId(e.target.value)}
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

                <div className="sm:col-span-2">
                  <label className="block font-semibold text-slate-700 mb-1">Notes / Description (Optional)</label>
                  <input
                    type="text"
                    placeholder="e.g. Includes Tuition, PTA, Examination & Lab fees"
                    value={description}
                    onChange={(e) => setDescription(e.target.value)}
                    className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg text-slate-800"
                  />
                </div>
              </div>

              {/* Line Items */}
              <div className="space-y-2.5 pt-2 border-t border-slate-200">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label className="font-bold text-slate-900">Fee Line Items</label>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setShowInlineCat((v) => !v)}
                      className="inline-flex items-center gap-1 px-2.5 py-1 bg-blue-50 hover:bg-blue-100 text-blue-700 rounded-lg font-semibold cursor-pointer"
                    >
                      <Tag className="w-3 h-3" /> + New Category
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        setItems([
                          ...items,
                          {
                            categoryId: categories[0]?.id || '',
                            amount: '0.00',
                            compulsory: true,
                            desc: '',
                          },
                        ])
                      }
                      className="inline-flex items-center gap-1 px-2.5 py-1 bg-slate-100 hover:bg-slate-200 text-slate-800 rounded-lg font-semibold cursor-pointer"
                    >
                      <Plus className="w-3.5 h-3.5" /> Add Fee Line
                    </button>
                  </div>
                </div>

                {showInlineCat && (
                  <InlineCategoryCreator
                    onCreated={async (cat) => {
                      await onCategoriesUpdated();
                      setItems((prev) => {
                        const next = [...prev];
                        const emptyIdx = next.findIndex((x) => !x.categoryId);
                        if (emptyIdx >= 0) {
                          next[emptyIdx] = {
                            ...next[emptyIdx],
                            categoryId: cat.id,
                            desc: next[emptyIdx].desc || cat.name,
                          };
                        } else {
                          next.push({
                            categoryId: cat.id,
                            amount: '0.00',
                            compulsory: true,
                            desc: cat.name,
                          });
                        }
                        return next;
                      });
                      setShowInlineCat(false);
                    }}
                    onCancel={() => setShowInlineCat(false)}
                  />
                )}

                <div className="space-y-2">
                  {items.map((it, idx) => (
                    <div
                      key={idx}
                      className="grid grid-cols-1 sm:grid-cols-12 gap-2 items-center p-2.5 bg-slate-50 border border-slate-200 rounded-xl"
                    >
                      <div className="sm:col-span-4">
                        <select
                          value={it.categoryId}
                          onChange={(e) => {
                            const nextId = e.target.value;
                            const found = categories.find((c) => c.id === nextId);
                            setItems((prev) =>
                              prev.map((row, i) =>
                                i === idx
                                  ? {
                                      ...row,
                                      categoryId: nextId,
                                      desc:
                                        !row.desc || categories.some((c) => c.name === row.desc)
                                          ? found?.name || row.desc
                                          : row.desc,
                                    }
                                  : row
                              )
                            );
                          }}
                          className="w-full px-2.5 py-1.5 bg-white border border-slate-300 rounded-lg text-slate-800"
                        >
                          <option value="">-- Category --</option>
                          {categories.map((c) => (
                            <option key={c.id} value={c.id}>
                              {c.name}
                            </option>
                          ))}
                        </select>
                      </div>
                      <div className="sm:col-span-4">
                        <input
                          type="text"
                          placeholder="Line label (e.g. Tuition Fee)"
                          value={it.desc}
                          onChange={(e) =>
                            setItems((prev) =>
                              prev.map((row, i) => (i === idx ? { ...row, desc: e.target.value } : row))
                            )
                          }
                          className="w-full px-2.5 py-1.5 bg-white border border-slate-300 rounded-lg text-slate-800"
                        />
                      </div>
                      <div className="sm:col-span-3 flex items-center gap-1.5">
                        <div className="relative flex-1">
                          <span className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400 font-mono">₦</span>
                          <input
                            type="text"
                            inputMode="decimal"
                            required
                            placeholder="25,000.04"
                            value={it.amount}
                            onChange={(e) =>
                              setItems((prev) =>
                                prev.map((row, i) => (i === idx ? { ...row, amount: e.target.value } : row))
                              )
                            }
                            className="w-full pl-6 pr-2 py-1.5 bg-white border border-slate-300 rounded-lg font-mono tabular-nums text-right font-semibold text-slate-900"
                          />
                        </div>
                      </div>
                      <div className="sm:col-span-1 flex items-center justify-between sm:justify-end gap-1.5">
                        <label
                          className="inline-flex items-center gap-1 text-[11px] text-slate-600 cursor-pointer"
                          title="Compulsory fee"
                        >
                          <input
                            type="checkbox"
                            checked={it.compulsory}
                            onChange={(e) =>
                              setItems((prev) =>
                                prev.map((row, i) =>
                                  i === idx ? { ...row, compulsory: e.target.checked } : row
                                )
                              )
                            }
                          />
                          <span className="sm:hidden">Required</span>
                        </label>
                        {items.length > 1 && (
                          <button
                            type="button"
                            onClick={() => setItems((prev) => prev.filter((_, i) => i !== idx))}
                            className="p-1 text-slate-400 hover:text-rose-600 cursor-pointer"
                            title="Remove line"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </div>

            <div className="px-5 py-3.5 border-t border-slate-200 bg-slate-50 flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3 shrink-0">
              <div className="text-xs text-slate-600">
                Structure Total:{' '}
                <strong className="text-sm text-emerald-700 font-mono tabular-nums">
                  {formatKoboToNaira(totalKobo)}
                </strong>
              </div>
              <div className="flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={onClose}
                  className="px-4 py-2 bg-white border border-slate-300 hover:bg-slate-100 text-slate-700 font-semibold rounded-lg text-xs cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="px-5 py-2 bg-blue-600 hover:bg-blue-700 text-white font-semibold rounded-lg text-xs disabled:opacity-50 cursor-pointer"
                >
                  {saving ? 'Saving...' : editingStructure ? 'Save Changes' : 'Create Structure'}
                </button>
              </div>
            </div>
          </form>
        </div>
      </div>
    </ModalPortal>
  );
};

/* ============================================================================
   2. CLONE FEE STRUCTURE MODAL
   ============================================================================ */
interface CloneFeeStructureModalProps {
  structure: FeeStructureDef | null;
  onClose: () => void;
  classes: ClassItem[];
  sessions: AcademicSessionItem[];
  classLabel: string;
  classPlural: string;
  cycleLabel: string;
  onCloned: (message: string) => Promise<void> | void;
}

export const CloneFeeStructureModal: React.FC<CloneFeeStructureModalProps> = ({
  structure,
  onClose,
  classes,
  sessions,
  classLabel,
  classPlural,
  cycleLabel,
  onCloned,
}) => {
  const [name, setName] = useState('');
  const [targetSessionId, setTargetSessionId] = useState('');
  const [targetTermId, setTargetTermId] = useState('');
  const [targetClassId, setTargetClassId] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!structure) return;
    setName(`${structure.name} (Copy)`);
    setTargetSessionId(structure.academic_session_id || '');
    setTargetTermId(structure.term_id || '');
    setTargetClassId(structure.class_id || '');
    setError(null);
  }, [structure]);

  const selectedSession = useMemo(
    () => sessions.find((s) => s.id === targetSessionId) || null,
    [sessions, targetSessionId]
  );

  if (!structure) return null;

  const handleClone = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      setSaving(true);
      setError(null);
      await api.cloneFeeStructure(structure.id, {
        name: name.trim() || `${structure.name} (Copy)`,
        target_academic_session_id: targetSessionId || undefined,
        target_term_id: targetTermId || undefined,
        target_class_id: targetClassId || undefined,
      });
      await onCloned(`Cloned "${structure.name}" into "${name.trim()}".`);
      onClose();
    } catch (err: any) {
      setError(err.message || 'Could not clone fee structure.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <ModalPortal onEscape={onClose}>
      <div className="fixed inset-0 z-[9999] bg-slate-950/60 backdrop-blur-xs flex items-center justify-center p-3 overflow-y-auto">
        <div
          className="bg-white rounded-2xl max-w-md w-full p-5 shadow-2xl border border-slate-200 space-y-4 my-auto"
          role="dialog"
          aria-modal="true"
          aria-label="Clone Fee Structure"
        >
          <div className="flex items-center justify-between border-b border-slate-200 pb-3">
            <h3 className="font-bold text-slate-900 text-base flex items-center gap-2">
              <Copy className="w-4 h-4 text-blue-600" /> Clone Fee Structure
            </h3>
            <button type="button" onClick={onClose} className="text-slate-400 hover:text-slate-700 cursor-pointer">
              <X className="w-5 h-5" />
            </button>
          </div>

          {error && (
            <div className="p-3 bg-rose-50 border border-rose-200 rounded-xl text-xs text-rose-800">{error}</div>
          )}

          <form onSubmit={handleClone} className="space-y-3 text-xs">
            <div>
              <label className="block font-semibold text-slate-700 mb-1">New Structure Name *</label>
              <input
                type="text"
                required
                value={name}
                onChange={(e) => setName(e.target.value)}
                className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg"
              />
            </div>

            <div>
              <label className="block font-semibold text-slate-700 mb-1">Target {classLabel}</label>
              <select
                value={targetClassId}
                onChange={(e) => setTargetClassId(e.target.value)}
                className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg"
              >
                <option value="">All {classPlural}</option>
                {classes.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block font-semibold text-slate-700 mb-1">Target Academic Session</label>
              <select
                value={targetSessionId}
                onChange={(e) => {
                  setTargetSessionId(e.target.value);
                  setTargetTermId('');
                }}
                className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg"
              >
                <option value="">Keep / Unassigned</option>
                {sessions.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block font-semibold text-slate-700 mb-1">Target {cycleLabel}</label>
              <select
                value={targetTermId}
                onChange={(e) => setTargetTermId(e.target.value)}
                className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg"
              >
                <option value="">Any / Full Session</option>
                {(selectedSession?.terms || []).map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                  </option>
                ))}
              </select>
            </div>

            <div className="pt-2 flex justify-end gap-2">
              <button
                type="button"
                onClick={onClose}
                className="px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 font-semibold rounded-lg cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={saving}
                className="px-5 py-2 bg-blue-600 hover:bg-blue-700 text-white font-semibold rounded-lg disabled:opacity-50 cursor-pointer"
              >
                {saving ? 'Cloning...' : 'Clone Structure'}
              </button>
            </div>
          </form>
        </div>
      </div>
    </ModalPortal>
  );
};

/* ============================================================================
   3. EDIT / ADJUST STUDENT INVOICE FEES MODAL
   ============================================================================ */
interface EditInvoiceModalProps {
  invoice: InvoiceDef | null;
  onClose: () => void;
  categories: FeeCategoryItem[];
  sessions: AcademicSessionItem[];
  cycleLabel: string;
  onCategoriesUpdated: () => Promise<void> | void;
  onSaved: (message: string) => Promise<void> | void;
}

export const EditInvoiceModal: React.FC<EditInvoiceModalProps> = ({
  invoice,
  onClose,
  categories,
  sessions,
  cycleLabel,
  onCategoriesUpdated,
  onSaved,
}) => {
  const [dueDate, setDueDate] = useState('');
  const [sessionId, setSessionId] = useState('');
  const [termId, setTermId] = useState('');
  const [notes, setNotes] = useState('');
  const [items, setItems] = useState<
    Array<{ categoryId: string; desc: string; qty: number; unit: string }>
  >([]);
  const [showInlineCat, setShowInlineCat] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!invoice) return;
    setDueDate(invoice.due_date || new Date().toISOString().slice(0, 10));
    setSessionId(invoice.academic_session_id || '');
    setTermId(invoice.term_id || '');
    setNotes(invoice.notes || '');
    setError(null);
    setShowInlineCat(false);
    if (invoice.items && invoice.items.length > 0) {
      setItems(
        invoice.items.map((it) => ({
          categoryId: it.fee_category_id || '',
          desc: it.description || it.category_name || 'Fee Item',
          qty: Number(it.quantity) || 1,
          unit: koboToInputValue(it.unit_amount),
        }))
      );
    } else {
      setItems([
        {
          categoryId: categories[0]?.id || '',
          desc: 'Tuition Fee',
          qty: 1,
          unit: koboToInputValue(invoice.subtotal || invoice.total),
        },
      ]);
    }
  }, [invoice, categories]);

  const selectedSession = useMemo(
    () => sessions.find((s) => s.id === sessionId) || null,
    [sessions, sessionId]
  );

  const computedSubtotalKobo = useMemo(() => {
    return items.reduce((sum, it) => {
      const u = parseNairaToKobo(it.unit);
      const q = Math.max(1, Number(it.qty) || 1);
      return sum + (Number.isFinite(u) && u >= 0 ? u * q : 0);
    }, 0);
  }, [items]);

  if (!invoice) return null;

  const existingDiscountKobo = Math.min(computedSubtotalKobo, Number(invoice.discount) || 0);
  const computedTotalKobo = Math.max(0, computedSubtotalKobo - existingDiscountKobo);
  const paidKobo = Number(invoice.amount_paid) || 0;
  const computedBalanceKobo = computedTotalKobo - paidKobo;
  const isBelowPaid = computedTotalKobo < paidKobo;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    if (isBelowPaid) {
      setError(
        `Adjusted total (${formatKoboToNaira(computedTotalKobo)}) cannot be lower than amount already paid (${formatKoboToNaira(paidKobo)}).`
      );
      return;
    }

    const payloadItems: Array<{
      fee_category_id?: string;
      category_name?: string;
      description: string;
      quantity: number;
      unit_amount: string;
    }> = [];

    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      const u = parseNairaToKobo(it.unit);
      if (!Number.isFinite(u) || u < 0) {
        setError(`Row ${i + 1}: Enter a valid fee amount (e.g. 25,000.04).`);
        return;
      }
      payloadItems.push({
        fee_category_id: it.categoryId || undefined,
        category_name: !it.categoryId && it.desc.trim() ? it.desc.trim() : undefined,
        description: it.desc.trim() || categories.find((c) => c.id === it.categoryId)?.name || 'Fee Item',
        quantity: Math.max(1, Math.round(Number(it.qty) || 1)),
        unit_amount: it.unit,
      });
    }

    try {
      setSaving(true);
      await api.updateInvoice(invoice.id, {
        due_date: dueDate,
        academic_session_id: sessionId || null,
        term_id: termId || null,
        notes,
        items: payloadItems,
      });
      await onSaved(`Updated fees for ${invoice.student_name || invoice.invoice_number}.`);
      onClose();
    } catch (err: any) {
      setError(err.message || 'Could not update student invoice.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <ModalPortal onEscape={onClose}>
      <div className="fixed inset-0 z-[9999] bg-slate-950/60 backdrop-blur-xs flex items-center justify-center p-2 sm:p-4 overflow-y-auto">
        <div
          className="bg-white rounded-2xl w-full max-w-2xl max-h-[92vh] flex flex-col shadow-2xl border border-slate-200 overflow-hidden my-auto"
          role="dialog"
          aria-modal="true"
          aria-label="Edit Student Invoice Fees"
        >
          <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between shrink-0">
            <div>
              <h3 className="font-bold text-slate-900 text-base flex items-center gap-2">
                <Edit3 className="w-4 h-4 text-blue-600" />
                Adjust Student Fees &mdash; {invoice.invoice_number}
              </h3>
              <p className="text-xs text-slate-500 mt-0.5">
                {invoice.student_name} ({invoice.admission_number}) &bull; Already Paid:{' '}
                <strong className="text-emerald-700 font-mono tabular-nums">{formatKoboToNaira(paidKobo)}</strong>
              </p>
            </div>
            <button type="button" onClick={onClose} className="p-2 text-slate-400 hover:text-slate-700 cursor-pointer">
              <X className="w-5 h-5" />
            </button>
          </div>

          <form onSubmit={handleSubmit} className="flex flex-col flex-1 overflow-hidden">
            <div className="flex-1 overflow-y-auto p-5 space-y-4 text-xs">
              {error && (
                <div className="p-3 bg-rose-50 border border-rose-200 rounded-xl text-rose-800 flex items-start gap-2">
                  <AlertCircle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
                  <span>{error}</span>
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Due Date *</label>
                  <input
                    type="date"
                    required
                    value={dueDate}
                    onChange={(e) => setDueDate(e.target.value)}
                    className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg"
                  />
                </div>
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Academic Session</label>
                  <select
                    value={sessionId}
                    onChange={(e) => {
                      setSessionId(e.target.value);
                      setTermId('');
                    }}
                    className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg"
                  >
                    <option value="">Unassigned</option>
                    {sessions.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">{cycleLabel}</label>
                  <select
                    value={termId}
                    onChange={(e) => setTermId(e.target.value)}
                    className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg"
                  >
                    <option value="">Full Session / Any</option>
                    {(selectedSession?.terms || []).map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.name}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="space-y-2.5 pt-2 border-t border-slate-200">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label className="font-bold text-slate-900">Billed Fee Items</label>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => setShowInlineCat((v) => !v)}
                      className="inline-flex items-center gap-1 px-2.5 py-1 bg-blue-50 hover:bg-blue-100 text-blue-700 rounded-lg font-semibold cursor-pointer"
                    >
                      <Tag className="w-3 h-3" /> + New Category
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        setItems([
                          ...items,
                          { categoryId: categories[0]?.id || '', desc: '', qty: 1, unit: '0.00' },
                        ])
                      }
                      className="inline-flex items-center gap-1 px-2.5 py-1 bg-slate-100 hover:bg-slate-200 text-slate-800 rounded-lg font-semibold cursor-pointer"
                    >
                      <Plus className="w-3.5 h-3.5" /> Add Fee Line
                    </button>
                  </div>
                </div>

                {showInlineCat && (
                  <InlineCategoryCreator
                    onCreated={async (cat) => {
                      await onCategoriesUpdated();
                      setItems((prev) => [
                        ...prev,
                        { categoryId: cat.id, desc: cat.name, qty: 1, unit: '0.00' },
                      ]);
                      setShowInlineCat(false);
                    }}
                    onCancel={() => setShowInlineCat(false)}
                  />
                )}

                <div className="space-y-2">
                  {items.map((it, idx) => (
                    <div
                      key={idx}
                      className="grid grid-cols-1 sm:grid-cols-12 gap-2 items-center p-2.5 bg-slate-50 border border-slate-200 rounded-xl"
                    >
                      <div className="sm:col-span-4">
                        <select
                          value={it.categoryId}
                          onChange={(e) => {
                            const cid = e.target.value;
                            const found = categories.find((c) => c.id === cid);
                            setItems((prev) =>
                              prev.map((row, i) =>
                                i === idx
                                  ? {
                                      ...row,
                                      categoryId: cid,
                                      desc:
                                        !row.desc || categories.some((c) => c.name === row.desc)
                                          ? found?.name || row.desc
                                          : row.desc,
                                    }
                                  : row
                              )
                            );
                          }}
                          className="w-full px-2 py-1.5 bg-white border border-slate-300 rounded-lg"
                        >
                          <option value="">Category</option>
                          {categories.map((c) => (
                            <option key={c.id} value={c.id}>
                              {c.name}
                            </option>
                          ))}
                        </select>
                      </div>
                      <div className="sm:col-span-4">
                        <input
                          type="text"
                          placeholder="Fee description"
                          value={it.desc}
                          onChange={(e) =>
                            setItems((prev) =>
                              prev.map((row, i) => (i === idx ? { ...row, desc: e.target.value } : row))
                            )
                          }
                          className="w-full px-2 py-1.5 bg-white border border-slate-300 rounded-lg"
                        />
                      </div>
                      <div className="sm:col-span-3">
                        <div className="relative">
                          <span className="absolute left-2.5 top-1/2 -translate-y-1/2 text-slate-400 font-mono">₦</span>
                          <input
                            type="text"
                            inputMode="decimal"
                            value={it.unit}
                            onChange={(e) =>
                              setItems((prev) =>
                                prev.map((row, i) => (i === idx ? { ...row, unit: e.target.value } : row))
                              )
                            }
                            placeholder="25,000.04"
                            className="w-full pl-6 pr-2 py-1.5 bg-white border border-slate-300 rounded-lg font-mono tabular-nums text-right font-semibold"
                          />
                        </div>
                      </div>
                      <div className="sm:col-span-1 flex justify-end">
                        {items.length > 1 && (
                          <button
                            type="button"
                            onClick={() => setItems((prev) => prev.filter((_, i) => i !== idx))}
                            className="p-1 text-slate-400 hover:text-rose-600 cursor-pointer"
                            title="Remove fee line"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              <div>
                <label className="block font-semibold text-slate-700 mb-1">Adjustment Notes</label>
                <input
                  type="text"
                  value={notes}
                  onChange={(e) => setNotes(e.target.value)}
                  placeholder="e.g. Added Boarding Hostel Fee / Adjusted PTA Levy"
                  className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg"
                />
              </div>
            </div>

            <div className="px-5 py-3.5 border-t border-slate-200 bg-slate-50 flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3 shrink-0">
              <div className="flex flex-wrap gap-3 text-xs tabular-nums">
                <span>
                  New Total:{' '}
                  <strong className="font-mono text-slate-900">{formatKoboToNaira(computedTotalKobo)}</strong>
                </span>
                <span>
                  New Balance:{' '}
                  <strong className={`font-mono ${isBelowPaid ? 'text-rose-600' : 'text-blue-700'}`}>
                    {formatKoboToNaira(Math.max(0, computedBalanceKobo))}
                  </strong>
                </span>
              </div>
              <div className="flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={onClose}
                  className="px-4 py-2 bg-white border border-slate-300 hover:bg-slate-100 text-slate-700 font-semibold rounded-lg text-xs cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={saving || isBelowPaid}
                  className="px-5 py-2 bg-blue-600 hover:bg-blue-700 text-white font-semibold rounded-lg text-xs disabled:opacity-50 cursor-pointer"
                >
                  {saving ? 'Updating...' : 'Save Adjusted Fees'}
                </button>
              </div>
            </div>
          </form>
        </div>
      </div>
    </ModalPortal>
  );
};

/* ============================================================================
   4. BULK ADJUST STUDENT FEES MODAL (ADD LEVY OR BULK DISCOUNT)
   ============================================================================ */
interface BulkAdjustFeesModalProps {
  isOpen: boolean;
  onClose: () => void;
  classes: ClassItem[];
  categories: FeeCategoryItem[];
  sessions: AcademicSessionItem[];
  classLabel: string;
  classPlural: string;
  cycleLabel: string;
  onCategoriesUpdated: () => Promise<void> | void;
  onAdjusted: (message: string) => Promise<void> | void;
}

export const BulkAdjustFeesModal: React.FC<BulkAdjustFeesModalProps> = ({
  isOpen,
  onClose,
  classes,
  categories,
  sessions,
  classLabel,
  classPlural,
  cycleLabel,
  onCategoriesUpdated,
  onAdjusted,
}) => {
  const [actionType, setActionType] = useState<'ADD_FEE_ITEM' | 'APPLY_DISCOUNT'>('ADD_FEE_ITEM');
  const [classId, setClassId] = useState('ALL');
  const [sessionId, setSessionId] = useState('');
  const [termId, setTermId] = useState('');
  const [categoryId, setCategoryId] = useState(categories[0]?.id || '');
  const [description, setDescription] = useState('');
  const [amount, setAmount] = useState('5000.00');
  const [discountType, setDiscountType] = useState<'FIXED' | 'PERCENTAGE' | 'SCHOLARSHIP' | 'WAIVER'>('FIXED');
  const [percentage, setPercentage] = useState('10');
  const [reason, setReason] = useState('');
  const [showInlineCat, setShowInlineCat] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const selectedSession = useMemo(
    () => sessions.find((s) => s.id === sessionId) || null,
    [sessions, sessionId]
  );

  if (!isOpen) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    try {
      setSaving(true);
      if (actionType === 'ADD_FEE_ITEM') {
        const k = parseNairaToKobo(amount);
        if (!Number.isFinite(k) || k <= 0) {
          setError('Enter a valid fee amount greater than zero (e.g. 5,000.00).');
          return;
        }
        const catName = categories.find((c) => c.id === categoryId)?.name;
        const res = await api.bulkAdjustInvoices({
          action_type: 'ADD_FEE_ITEM',
          class_id: classId,
          academic_session_id: sessionId || undefined,
          term_id: termId || undefined,
          fee_category_id: categoryId || undefined,
          category_name: !categoryId ? (description.trim() || 'Additional Fee') : catName,
          description: description.trim() || catName || 'Additional Fee Levy',
          amount,
        });
        await onAdjusted(res.message);
      } else {
        const res = await api.bulkAdjustInvoices({
          action_type: 'APPLY_DISCOUNT',
          class_id: classId,
          academic_session_id: sessionId || undefined,
          term_id: termId || undefined,
          discount_type: discountType,
          amount: discountType !== 'PERCENTAGE' ? amount : undefined,
          percentage: discountType === 'PERCENTAGE' ? Number(percentage) : undefined,
          reason: reason.trim() || 'Bulk administrative fee adjustment',
        });
        await onAdjusted(res.message);
      }
      onClose();
    } catch (err: any) {
      setError(err.message || 'Bulk adjustment failed.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <ModalPortal onEscape={onClose}>
      <div className="fixed inset-0 z-[9999] bg-slate-950/60 backdrop-blur-xs flex items-center justify-center p-3 overflow-y-auto">
        <div
          className="bg-white rounded-2xl max-w-lg w-full p-5 shadow-2xl border border-slate-200 space-y-4 my-auto"
          role="dialog"
          aria-modal="true"
          aria-label="Bulk Adjust Student Fees"
        >
          <div className="flex items-center justify-between border-b border-slate-200 pb-3">
            <div>
              <h3 className="font-bold text-slate-900 text-base flex items-center gap-2">
                <SlidersHorizontal className="w-4 h-4 text-blue-600" /> Bulk Adjust Student Fees
              </h3>
              <p className="text-xs text-slate-500 mt-0.5">
                Add a fee item (e.g. PTA, Exam, Hostel) or apply a discount across an entire {classLabel.toLowerCase()} in one step.
              </p>
            </div>
            <button type="button" onClick={onClose} className="text-slate-400 hover:text-slate-700 cursor-pointer">
              <X className="w-5 h-5" />
            </button>
          </div>

          {error && (
            <div className="p-3 bg-rose-50 border border-rose-200 rounded-xl text-xs text-rose-800">{error}</div>
          )}

          {/* Mode Toggle */}
          <div className="grid grid-cols-2 gap-1.5 p-1 bg-slate-100 rounded-xl text-xs">
            <button
              type="button"
              onClick={() => setActionType('ADD_FEE_ITEM')}
              className={`py-2 px-3 rounded-lg font-semibold flex items-center justify-center gap-1.5 cursor-pointer transition-colors ${
                actionType === 'ADD_FEE_ITEM'
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <Plus className="w-3.5 h-3.5 text-blue-600" /> Add Fee Levy
            </button>
            <button
              type="button"
              onClick={() => setActionType('APPLY_DISCOUNT')}
              className={`py-2 px-3 rounded-lg font-semibold flex items-center justify-center gap-1.5 cursor-pointer transition-colors ${
                actionType === 'APPLY_DISCOUNT'
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900'
              }`}
            >
              <Percent className="w-3.5 h-3.5 text-amber-600" /> Bulk Discount / Waiver
            </button>
          </div>

          <form onSubmit={handleSubmit} className="space-y-3 text-xs">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="sm:col-span-2">
                <label className="block font-semibold text-slate-700 mb-1">Target {classLabel} *</label>
                <select
                  value={classId}
                  onChange={(e) => setClassId(e.target.value)}
                  className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg"
                >
                  <option value="ALL">All {classPlural} (All Non-Cancelled Invoices)</option>
                  {classes.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block font-semibold text-slate-700 mb-1">Filter Session (Optional)</label>
                <select
                  value={sessionId}
                  onChange={(e) => {
                    setSessionId(e.target.value);
                    setTermId('');
                  }}
                  className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg"
                >
                  <option value="">All Sessions</option>
                  {sessions.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block font-semibold text-slate-700 mb-1">Filter {cycleLabel} (Optional)</label>
                <select
                  value={termId}
                  onChange={(e) => setTermId(e.target.value)}
                  className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg"
                >
                  <option value="">All {cycleLabel}s</option>
                  {(selectedSession?.terms || []).map((t) => (
                    <option key={t.id} value={t.id}>
                      {t.name}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {actionType === 'ADD_FEE_ITEM' ? (
              <>
                <div>
                  <div className="flex items-center justify-between mb-1">
                    <label className="font-semibold text-slate-700">Fee Category</label>
                    <button
                      type="button"
                      onClick={() => setShowInlineCat((v) => !v)}
                      className="text-[11px] font-semibold text-blue-600 hover:text-blue-800 cursor-pointer"
                    >
                      + New Category
                    </button>
                  </div>
                  {showInlineCat ? (
                    <InlineCategoryCreator
                      onCreated={async (cat) => {
                        await onCategoriesUpdated();
                        setCategoryId(cat.id);
                        if (!description) setDescription(cat.name);
                        setShowInlineCat(false);
                      }}
                      onCancel={() => setShowInlineCat(false)}
                    />
                  ) : (
                    <select
                      value={categoryId}
                      onChange={(e) => {
                        setCategoryId(e.target.value);
                        const found = categories.find((c) => c.id === e.target.value);
                        if (found && (!description || categories.some((c) => c.name === description))) {
                          setDescription(found.name);
                        }
                      }}
                      className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg"
                    >
                      <option value="">-- Choose or auto-create from description --</option>
                      {categories.map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.name}
                        </option>
                      ))}
                    </select>
                  )}
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block font-semibold text-slate-700 mb-1">Fee Description *</label>
                    <input
                      type="text"
                      required
                      placeholder="e.g. PTA Development Levy"
                      value={description}
                      onChange={(e) => setDescription(e.target.value)}
                      className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg"
                    />
                  </div>
                  <div>
                    <label className="block font-semibold text-slate-700 mb-1">Amount to Add (₦) *</label>
                    <input
                      type="text"
                      inputMode="decimal"
                      required
                      placeholder="5,000.00"
                      value={amount}
                      onChange={(e) => setAmount(e.target.value)}
                      className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg font-mono tabular-nums text-right font-semibold"
                    />
                  </div>
                </div>
              </>
            ) : (
              <>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block font-semibold text-slate-700 mb-1">Discount Type</label>
                    <select
                      value={discountType}
                      onChange={(e) => setDiscountType(e.target.value as any)}
                      className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg"
                    >
                      <option value="FIXED">Fixed Amount (₦)</option>
                      <option value="PERCENTAGE">Percentage (%)</option>
                      <option value="SCHOLARSHIP">Scholarship Grant (₦)</option>
                      <option value="WAIVER">Administrative Waiver (₦)</option>
                    </select>
                  </div>
                  <div>
                    <label className="block font-semibold text-slate-700 mb-1">
                      {discountType === 'PERCENTAGE' ? 'Percentage (%) *' : 'Discount Amount (₦) *'}
                    </label>
                    {discountType === 'PERCENTAGE' ? (
                      <input
                        type="number"
                        step="0.01"
                        min="0.01"
                        max="100"
                        required
                        value={percentage}
                        onChange={(e) => setPercentage(e.target.value)}
                        className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg font-mono tabular-nums text-right font-semibold"
                      />
                    ) : (
                      <input
                        type="text"
                        inputMode="decimal"
                        required
                        placeholder="2,500.00"
                        value={amount}
                        onChange={(e) => setAmount(e.target.value)}
                        className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg font-mono tabular-nums text-right font-semibold"
                      />
                    )}
                  </div>
                </div>
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Reason for Audit Log *</label>
                  <input
                    type="text"
                    required
                    placeholder="e.g. Early-bird prompt payment rebate"
                    value={reason}
                    onChange={(e) => setReason(e.target.value)}
                    className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg"
                  />
                </div>
              </>
            )}

            <div className="pt-2 flex justify-end gap-2 border-t border-slate-100">
              <button
                type="button"
                onClick={onClose}
                className="px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 font-semibold rounded-lg cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={saving}
                className="inline-flex items-center gap-1.5 px-5 py-2 bg-blue-600 hover:bg-blue-700 text-white font-semibold rounded-lg disabled:opacity-50 cursor-pointer"
              >
                <CheckCircle2 className="w-3.5 h-3.5" />
                {saving ? 'Applying...' : 'Apply Bulk Adjustment'}
              </button>
            </div>
          </form>
        </div>
      </div>
    </ModalPortal>
  );
};
