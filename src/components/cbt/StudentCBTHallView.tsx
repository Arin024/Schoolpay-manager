import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  ArrowRight,
  Award,
  Calculator,
  CheckCircle2,
  Clock,
  Eraser,
  Eye,
  Flag,
  KeyRound,
  MonitorCheck,
  PlayCircle,
  Printer,
  Send,
  ShieldAlert,
  Sparkles,
  Strikethrough,
  Trophy,
  X,
} from 'lucide-react';
import { api } from '../../services/api.js';
import {
  CbtAnswerEntry,
  CbtQuestionItem,
  CbtReviewItem,
  CbtStudentExamItem,
  CbtStudentHistoryItem,
  CbtStudentRewardsResponse,
  CbtTopicMasteryEntry,
} from '../../types/index.js';
import { CbtCalculatorWidget } from './CbtCalculatorWidget.js';

function formatCountdown(totalSeconds: number): string {
  const sec = Math.max(0, Math.floor(totalSeconds));
  const hrs = Math.floor(sec / 3600);
  const mins = Math.floor((sec % 3600) / 60);
  const rem = sec % 60;
  if (hrs > 0) {
    return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
  }
  return `${String(mins).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
}

function formatDurationHuman(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds || 0));
  const m = Math.floor(s / 60);
  const r = s % 60;
  if (m === 0) return `${r}s`;
  return `${m}m ${String(r).padStart(2, '0')}s`;
}

type FontScale = 'normal' | 'large' | 'xlarge';
type NavFilter = 'all' | 'unanswered' | 'flagged';
type ReviewFilter = 'all' | 'wrong' | 'correct';

export const StudentCBTHallView: React.FC = () => {
  const [loading, setLoading] = useState(true);
  const [exams, setExams] = useState<CbtStudentExamItem[]>([]);
  const [history, setHistory] = useState<CbtStudentHistoryItem[]>([]);
  const [rewardsData, setRewardsData] = useState<CbtStudentRewardsResponse | null>(null);
  const [studentMeta, setStudentMeta] = useState<{
    full_name: string;
    class_name?: string | null;
    admission_number?: string;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showCertificate, setShowCertificate] = useState(false);

  // Pre-exam briefing & optional PIN modal
  const [briefingExam, setBriefingExam] = useState<CbtStudentExamItem | null>(null);
  const [pinInput, setPinInput] = useState('');
  const [startingExamId, setStartingExamId] = useState<string | null>(null);

  // Active CBT Session State
  const [activeSession, setActiveSession] = useState<{
    attemptId: string;
    exam: {
      id: string;
      title: string;
      subject_name: string;
      class_name: string;
      instructions?: string | null;
      duration_minutes: number;
      total_marks: number;
      show_result_immediately: boolean;
      show_correct_answers: boolean;
    };
    questions: CbtQuestionItem[];
    answers: Record<string, CbtAnswerEntry>;
    tabSwitchCount: number;
  } | null>(null);
  const [currentIdx, setCurrentIdx] = useState(0);
  const [remainingSeconds, setRemainingSeconds] = useState<number>(0);
  const [saveStatus, setSaveStatus] = useState<'saved' | 'saving' | 'error'>('saved');
  const [tabWarning, setTabWarning] = useState<string | null>(null);
  const [confirmSubmitOpen, setConfirmSubmitOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  // Best-practice exam hall study aids
  const [calculatorOpen, setCalculatorOpen] = useState(false);
  const [fontScale, setFontScale] = useState<FontScale>('normal');
  const [navFilter, setNavFilter] = useState<NavFilter>('all');
  const [eliminatedOptions, setEliminatedOptions] = useState<Record<string, string[]>>({});

  // Post-Submission Result / "Check My Result" Reveal View
  const [completedResult, setCompletedResult] = useState<{
    result_withheld: boolean;
    revealed: boolean;
    examTitle: string;
    subjectName: string;
    attempt: any;
    review: CbtReviewItem[] | null;
  } | null>(null);
  const [reviewFilter, setReviewFilter] = useState<ReviewFilter>('all');
  const [loadingReviewId, setLoadingReviewId] = useState<string | null>(null);

  const submittingRef = useRef(false);

  const loadLobby = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [res, rwRes] = await Promise.all([
        api.getStudentCbtExams(),
        api.getStudentCbtRewards().catch(() => null),
      ]);
      setExams(res.exams || []);
      setHistory(res.history || []);
      setStudentMeta(res.student || null);
      if (rwRes) setRewardsData(rwRes);
    } catch (err: any) {
      setError(err?.message || 'Unable to load CBT exams for your class.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadLobby();
  }, [loadLobby]);

  const handleFinalSubmit = useCallback(
    async (isAuto = false) => {
      if (!activeSession || submittingRef.current) return;
      submittingRef.current = true;
      setSubmitting(true);
      setConfirmSubmitOpen(false);
      setCalculatorOpen(false);
      try {
        const res = await api.submitStudentCbtAttempt(activeSession.attemptId, {
          answers: activeSession.answers,
          auto_submitted: isAuto,
        });
        setCompletedResult({
          result_withheld: Boolean(res.result_withheld),
          revealed: false, // Show the explicit "Test Submitted -> Check My Result & Score" confirmation step first!
          examTitle: activeSession.exam.title,
          subjectName: activeSession.exam.subject_name,
          attempt: res.attempt,
          review: res.review || null,
        });
        setReviewFilter('all');
        setShowCertificate(false);
        setActiveSession(null);
        window.scrollTo({ top: 0, behavior: 'smooth' });
        await loadLobby();
      } catch (err: any) {
        setError(err?.message || 'Could not submit CBT exam. Please retry immediately.');
      } finally {
        submittingRef.current = false;
        setSubmitting(false);
      }
    },
    [activeSession, loadLobby]
  );

  // Live countdown timer synced with server remaining_seconds
  useEffect(() => {
    if (!activeSession) return;
    if (remainingSeconds <= 0) {
      handleFinalSubmit(true);
      return;
    }
    const timer = window.setInterval(() => {
      setRemainingSeconds((prev) => {
        if (prev <= 1) {
          window.clearInterval(timer);
          handleFinalSubmit(true);
          return 0;
        }
        return prev - 1;
      });
    }, 1000);
    return () => window.clearInterval(timer);
  }, [activeSession?.attemptId, remainingSeconds <= 0, handleFinalSubmit]);

  // Tab-switch / focus proctoring listener during active exam
  useEffect(() => {
    if (!activeSession) return;
    const onVisibilityChange = () => {
      if (document.hidden) {
        setTabWarning('You switched away from the CBT Exam Hall. Focus switches are recorded for invigilator review.');
        api
          .saveStudentCbtAnswer(activeSession.attemptId, { tab_switch_delta: 1 })
          .then((res) => {
            if (typeof res.tab_switch_count === 'number') {
              setActiveSession((prev) =>
                prev ? { ...prev, tabSwitchCount: res.tab_switch_count! } : prev
              );
            }
          })
          .catch(() => {});
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => document.removeEventListener('visibilitychange', onVisibilityChange);
  }, [activeSession?.attemptId]);

  const startOrResumeExam = async (exam: CbtStudentExamItem, accessCode?: string) => {
    setStartingExamId(exam.id);
    setError(null);
    setTabWarning(null);
    try {
      const res = await api.startStudentCbtExam(exam.id, accessCode);
      setBriefingExam(null);
      setPinInput('');

      if (res.auto_submitted) {
        setError(res.message || 'Your previous timed attempt expired and was automatically submitted.');
        await loadLobby();
        return;
      }

      if (res.exam && res.attempt && res.questions) {
        setActiveSession({
          attemptId: res.attempt.id,
          exam: res.exam,
          questions: res.questions,
          answers: res.attempt.answers || {},
          tabSwitchCount: res.attempt.tab_switch_count || 0,
        });
        setCurrentIdx(0);
        setNavFilter('all');
        setEliminatedOptions({});
        setCalculatorOpen(false);
        setRemainingSeconds(res.remaining_seconds ?? res.exam.duration_minutes * 60);
        setSaveStatus('saved');
        window.scrollTo({ top: 0, behavior: 'smooth' });
      }
    } catch (err: any) {
      setError(err?.message || 'Unable to start this CBT exam.');
    } finally {
      setStartingExamId(null);
    }
  };

  const persistAnswer = useCallback(
    async (questionId: string, patch: { selected?: string; flagged?: boolean }) => {
      if (!activeSession) return;
      setActiveSession((prev) => {
        if (!prev) return prev;
        const current = prev.answers[questionId] || {};
        return {
          ...prev,
          answers: {
            ...prev.answers,
            [questionId]: {
              ...current,
              ...patch,
              updated_at: new Date().toISOString(),
            },
          },
        };
      });

      setSaveStatus('saving');
      try {
        const res = await api.saveStudentCbtAnswer(activeSession.attemptId, {
          question_id: questionId,
          ...patch,
        });
        if (res.auto_submitted) {
          setCompletedResult({
            result_withheld: !activeSession.exam.show_result_immediately,
            revealed: false,
            examTitle: activeSession.exam.title,
            subjectName: activeSession.exam.subject_name,
            attempt: res.attempt,
            review: null,
          });
          setActiveSession(null);
          await loadLobby();
          return;
        }
        if (typeof res.remaining_seconds === 'number') {
          setRemainingSeconds(res.remaining_seconds);
        }
        setSaveStatus('saved');
      } catch {
        setSaveStatus('error');
      }
    },
    [activeSession, loadLobby]
  );

  const toggleEliminateOption = (questionId: string, letter: string) => {
    setEliminatedOptions((prev) => {
      const current = prev[questionId] || [];
      const exists = current.includes(letter);
      return {
        ...prev,
        [questionId]: exists ? current.filter((l) => l !== letter) : [...current, letter],
      };
    });
  };

  // Keyboard shortcuts during active CBT session (A-E select, Left/Right navigate, F flag, C calculator)
  useEffect(() => {
    if (!activeSession || confirmSubmitOpen) return;
    const q = activeSession.questions[currentIdx];
    if (!q) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)) return;

      if (e.key === 'ArrowRight' && currentIdx < activeSession.questions.length - 1) {
        e.preventDefault();
        setCurrentIdx((i) => i + 1);
      } else if (e.key === 'ArrowLeft' && currentIdx > 0) {
        e.preventDefault();
        setCurrentIdx((i) => i - 1);
      } else if (e.key.toLowerCase() === 'f' && !e.ctrlKey && !e.metaKey) {
        e.preventDefault();
        const isFlagged = Boolean(activeSession.answers[q.id]?.flagged);
        persistAnswer(q.id, { flagged: !isFlagged });
      } else if (e.key.toLowerCase() === 'c' && !e.ctrlKey && !e.metaKey) {
        e.preventDefault();
        setCalculatorOpen((v) => !v);
      } else if (q.question_type === 'MCQ') {
        const k = e.key.toUpperCase();
        if (['A', 'B', 'C', 'D', 'E'].includes(k)) {
          const optVal = (q as any)[`option_${k.toLowerCase()}`];
          if (optVal) {
            e.preventDefault();
            persistAnswer(q.id, { selected: k });
          }
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeSession, currentIdx, confirmSubmitOpen, persistAnswer]);

  const handleOpenHistoryReview = async (attemptId: string) => {
    setError(null);
    setLoadingReviewId(attemptId);
    try {
      const res = await api.getStudentCbtAttemptReview(attemptId);
      setCompletedResult({
        result_withheld: false,
        revealed: true, // When opening from history "Check Result", jump straight into the full score slip
        examTitle: res.exam.title,
        subjectName: res.exam.subject_name,
        attempt: res.attempt,
        review: res.review,
      });
      setReviewFilter('all');
      setShowCertificate(false);
      window.scrollTo({ top: 0, behavior: 'smooth' });
    } catch (err: any) {
      setError(err?.message || 'Unable to load test result.');
    } finally {
      setLoadingReviewId(null);
    }
  };

  const sessionStats = useMemo(() => {
    if (!activeSession) {
      return { answered: 0, flagged: 0, unanswered: 0, unansweredIndices: [] as number[], flaggedIndices: [] as number[] };
    }
    let answered = 0;
    let flagged = 0;
    const unansweredIndices: number[] = [];
    const flaggedIndices: number[] = [];
    activeSession.questions.forEach((q, idx) => {
      const entry = activeSession.answers[q.id];
      if (entry?.selected && entry.selected.trim()) {
        answered++;
      } else {
        unansweredIndices.push(idx);
      }
      if (entry?.flagged) {
        flagged++;
        flaggedIndices.push(idx);
      }
    });
    return {
      answered,
      flagged,
      unanswered: activeSession.questions.length - answered,
      unansweredIndices,
      flaggedIndices,
    };
  }, [activeSession]);

  // ============================================================================
  // 1. ACTIVE TIMED CBT EXAM HALL (WORLD-CLASS DISTRACTION-FREE WORKSPACE)
  // ============================================================================
  if (activeSession) {
    const q = activeSession.questions[currentIdx];
    const currentEntry = q ? activeSession.answers[q.id] || {} : {};
    const isUrgent = remainingSeconds < 60;
    const isWarn = remainingSeconds < 300 && !isUrgent;
    const progressPct =
      activeSession.questions.length > 0
        ? Math.round((sessionStats.answered / activeSession.questions.length) * 100)
        : 0;

    const stemTextClass =
      fontScale === 'xlarge'
        ? 'text-xl sm:text-2xl leading-relaxed'
        : fontScale === 'large'
          ? 'text-lg sm:text-xl leading-relaxed'
          : 'text-base sm:text-lg leading-relaxed';
    const optionTextClass =
      fontScale === 'xlarge' ? 'text-base sm:text-lg' : fontScale === 'large' ? 'text-base' : 'text-sm sm:text-base';

    const filteredNavigatorItems = activeSession.questions
      .map((item, idx) => ({ item, idx }))
      .filter(({ item }) => {
        const ent = activeSession.answers[item.id];
        const isAns = Boolean(ent?.selected && ent.selected.trim());
        const isFlg = Boolean(ent?.flagged);
        if (navFilter === 'unanswered') return !isAns;
        if (navFilter === 'flagged') return isFlg;
        return true;
      });

    return (
      <div className="space-y-4">
        {/* Sticky CBT Top Control Strip with Live Progress Bar */}
        <div className="sticky top-2 z-30 bg-slate-900 text-white rounded-2xl border border-slate-800 shadow-lg overflow-hidden">
          <div className="px-4 sm:px-6 py-3 flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0">
              <p className="text-xs font-medium text-emerald-300 truncate">
                {activeSession.exam.subject_name} · {activeSession.exam.class_name}
              </p>
              <h2 className="text-sm sm:text-base font-bold text-white truncate">{activeSession.exam.title}</h2>
            </div>

            <div className="flex flex-wrap items-center gap-2 sm:gap-2.5">
              {/* Font Size Accessibility Switcher */}
              <div
                className="hidden sm:inline-flex items-center bg-slate-800 border border-slate-700 rounded-xl p-0.5 text-xs"
                aria-label="Text size"
              >
                {(
                  [
                    ['normal', 'A'],
                    ['large', 'A+'],
                    ['xlarge', 'A++'],
                  ] as const
                ).map(([scale, lbl]) => (
                  <button
                    key={scale}
                    type="button"
                    onClick={() => setFontScale(scale)}
                    className={`px-2 py-1 rounded-lg font-semibold cursor-pointer transition whitespace-nowrap ${
                      fontScale === scale ? 'bg-white text-slate-900' : 'text-slate-300 hover:text-white'
                    }`}
                  >
                    {lbl}
                  </button>
                ))}
              </div>

              {/* Built-in On-Screen CBT Calculator Toggle */}
              <button
                type="button"
                onClick={() => setCalculatorOpen((v) => !v)}
                className={`px-3 py-2 rounded-xl text-xs font-semibold inline-flex items-center gap-1.5 border transition cursor-pointer whitespace-nowrap shrink-0 ${
                  calculatorOpen
                    ? 'bg-emerald-600 border-emerald-500 text-white'
                    : 'bg-slate-800 hover:bg-slate-700 border-slate-700 text-slate-200'
                }`}
                title="Toggle on-screen calculator (Shortcut: C)"
              >
                <Calculator className="w-3.5 h-3.5" />
                <span className="hidden sm:inline">Calculator</span>
              </button>

              {/* Live Server-Synced Countdown Timer */}
              <div
                className={`px-3.5 py-1.5 rounded-xl font-mono text-sm sm:text-base font-bold tabular-nums flex items-center gap-1.5 border ${
                  isUrgent
                    ? 'bg-rose-600 border-rose-400 text-white'
                    : isWarn
                      ? 'bg-amber-500 border-amber-300 text-slate-950'
                      : 'bg-slate-800 border-slate-700 text-emerald-300'
                }`}
                data-testid="cbt-countdown-timer"
              >
                <Clock className="w-4 h-4 shrink-0" />
                <span>{formatCountdown(remainingSeconds)}</span>
              </div>

              <button
                type="button"
                onClick={() => setConfirmSubmitOpen(true)}
                disabled={submitting}
                className="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap shrink-0"
              >
                <Send className="w-3.5 h-3.5" />
                <span>Submit Test</span>
              </button>
            </div>
          </div>

          {/* Live Completion Progress Strip */}
          <div className="bg-slate-950/80 px-4 sm:px-6 py-2 border-t border-slate-800 flex items-center justify-between gap-4 text-xs">
            <div className="flex-1 flex items-center gap-3">
              <div className="flex-1 h-1.5 bg-slate-800 rounded-full overflow-hidden">
                <div
                  className="h-full bg-emerald-500 rounded-full transition-all duration-300"
                  style={{ width: `${progressPct}%` }}
                />
              </div>
              <span className="text-slate-300 tabular-nums whitespace-nowrap shrink-0">
                {sessionStats.answered} / {activeSession.questions.length} answered ({progressPct}%)
              </span>
            </div>
            <span
              className={`font-semibold whitespace-nowrap shrink-0 ${
                saveStatus === 'error' ? 'text-rose-300' : 'text-emerald-300'
              }`}
            >
              {saveStatus === 'saving' ? 'Saving...' : saveStatus === 'error' ? 'Connection retry needed' : 'Auto-saved'}
            </span>
          </div>
        </div>

        {tabWarning && (
          <div className="p-3.5 rounded-xl bg-amber-50 border border-amber-200 text-amber-900 text-xs font-semibold flex items-center justify-between gap-3">
            <span className="flex items-center gap-2">
              <ShieldAlert className="w-4 h-4 text-amber-600 shrink-0" />
              <span>{tabWarning}</span>
            </span>
            <button type="button" onClick={() => setTabWarning(null)} className="cursor-pointer">
              <X className="w-4 h-4" />
            </button>
          </div>
        )}

        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
          {/* Question Stem & Options */}
          {q && (
            <div className="lg:col-span-8 bg-white rounded-2xl border border-slate-200 p-5 sm:p-7 space-y-6">
              <div className="flex flex-wrap items-center justify-between gap-3 pb-4 border-b border-slate-100">
                <div className="text-xs font-medium text-slate-500 tabular-nums">
                  <span className="text-slate-900 font-bold text-sm">
                    Question {currentIdx + 1} of {activeSession.questions.length}
                  </span>
                  <span className="mx-1.5">·</span>
                  <span>
                    {q.marks} mark{q.marks === 1 ? '' : 's'}
                  </span>
                  {q.topic_tag && (
                    <>
                      <span className="mx-1.5">·</span>
                      <span className="text-emerald-700 font-semibold">{q.topic_tag}</span>
                    </>
                  )}
                </div>

                <div className="flex items-center gap-2">
                  {currentEntry.selected && (
                    <button
                      type="button"
                      onClick={() => persistAnswer(q.id, { selected: '' })}
                      className="px-3 py-1.5 rounded-lg text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer border border-slate-200 bg-white text-slate-600 hover:bg-slate-50 whitespace-nowrap"
                      title="Clear selected answer"
                    >
                      <Eraser className="w-3.5 h-3.5" />
                      <span>Clear</span>
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => persistAnswer(q.id, { flagged: !currentEntry.flagged })}
                    className={`px-3 py-1.5 rounded-lg text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer border transition whitespace-nowrap ${
                      currentEntry.flagged
                        ? 'bg-amber-50 border-amber-300 text-amber-800'
                        : 'bg-white border-slate-200 text-slate-600 hover:bg-slate-50'
                    }`}
                  >
                    <Flag className="w-3.5 h-3.5" />
                    <span>{currentEntry.flagged ? 'Flagged' : 'Flag for Review'}</span>
                  </button>
                </div>
              </div>

              <div className="space-y-4">
                <p className={`${stemTextClass} font-semibold text-slate-900 whitespace-pre-line`}>
                  {q.question_text}
                </p>

                {q.question_image_url && (
                  <img
                    src={q.question_image_url}
                    alt={`Question ${currentIdx + 1} diagram`}
                    className="max-h-72 rounded-xl border border-slate-200 object-contain bg-slate-50 p-2"
                  />
                )}
              </div>

              {/* MCQ Options with Strike-Through Elimination Tool */}
              {q.question_type === 'MCQ' && (
                <div className="space-y-2.5">
                  {(['A', 'B', 'C', 'D', 'E'] as const).map((ltr) => {
                    const text = (q as any)[`option_${ltr.toLowerCase()}`];
                    if (!text) return null;
                    const isSelected = currentEntry.selected === ltr;
                    const isEliminated = (eliminatedOptions[q.id] || []).includes(ltr);
                    return (
                      <div key={ltr} className="flex items-stretch gap-2">
                        <button
                          type="button"
                          onClick={() => persistAnswer(q.id, { selected: ltr })}
                          className={`flex-1 text-left p-4 rounded-xl border transition flex items-start gap-3.5 cursor-pointer min-h-[52px] ${
                            isSelected
                              ? 'bg-emerald-50 border-emerald-600 ring-1 ring-emerald-600 text-slate-900'
                              : isEliminated
                                ? 'bg-slate-50 border-slate-200 text-slate-400'
                                : 'bg-white border-slate-200 hover:border-slate-300 hover:bg-slate-50 text-slate-800'
                          }`}
                        >
                          <span
                            className={`w-7 h-7 rounded-lg font-bold text-xs flex items-center justify-center shrink-0 mt-0.5 ${
                              isSelected ? 'bg-emerald-600 text-white' : 'bg-slate-100 text-slate-700'
                            }`}
                          >
                            {ltr}
                          </span>
                          <span
                            className={`${optionTextClass} font-medium leading-snug pt-0.5 ${
                              isEliminated && !isSelected ? 'line-through opacity-60' : ''
                            }`}
                          >
                            {text}
                          </span>
                        </button>
                        <button
                          type="button"
                          onClick={() => toggleEliminateOption(q.id, ltr)}
                          className={`px-2.5 rounded-xl border text-xs transition cursor-pointer shrink-0 ${
                            isEliminated
                              ? 'bg-slate-800 border-slate-800 text-white'
                              : 'bg-white border-slate-200 text-slate-400 hover:text-slate-700 hover:bg-slate-50'
                          }`}
                          title={isEliminated ? 'Restore option' : 'Cross out unlikely option'}
                          aria-label={isEliminated ? `Restore option ${ltr}` : `Cross out option ${ltr}`}
                        >
                          <Strikethrough className="w-4 h-4" />
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}

              {/* True / False Options */}
              {q.question_type === 'TRUE_FALSE' && (
                <div className="grid grid-cols-2 gap-3">
                  {(['TRUE', 'FALSE'] as const).map((val) => {
                    const isSelected = currentEntry.selected === val;
                    return (
                      <button
                        key={val}
                        type="button"
                        onClick={() => persistAnswer(q.id, { selected: val })}
                        className={`p-4 rounded-xl border font-bold text-sm transition cursor-pointer min-h-[52px] ${
                          isSelected
                            ? 'bg-emerald-50 border-emerald-600 ring-1 ring-emerald-600 text-emerald-900'
                            : 'bg-white border-slate-200 hover:bg-slate-50 text-slate-800'
                        }`}
                      >
                        {val === 'TRUE' ? 'True' : 'False'}
                      </button>
                    );
                  })}
                </div>
              )}

              {/* Short Answer Input */}
              {q.question_type === 'SHORT_ANSWER' && (
                <div className="space-y-1.5">
                  <label className="block text-xs font-bold text-slate-700">Type Your Answer</label>
                  <input
                    type="text"
                    value={currentEntry.selected || ''}
                    onChange={(e) => persistAnswer(q.id, { selected: e.target.value })}
                    placeholder="Enter your short answer..."
                    className="w-full px-4 py-3 border border-slate-300 rounded-xl text-sm font-medium focus:outline-none focus:ring-2 focus:ring-emerald-500"
                  />
                </div>
              )}

              {/* Bottom Navigation Controls */}
              <div className="flex items-center justify-between gap-3 pt-4 border-t border-slate-100">
                <button
                  type="button"
                  disabled={currentIdx === 0}
                  onClick={() => setCurrentIdx((i) => Math.max(0, i - 1))}
                  className="px-4 py-2.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-40 whitespace-nowrap"
                >
                  <ArrowLeft className="w-4 h-4" />
                  <span>Previous</span>
                </button>

                <span className="text-[11px] text-slate-400 hidden sm:inline">
                  Keys: A–E answer · ←/→ move · F flag · C calculator
                </span>

                {currentIdx < activeSession.questions.length - 1 ? (
                  <button
                    type="button"
                    onClick={() => setCurrentIdx((i) => Math.min(activeSession.questions.length - 1, i + 1))}
                    className="px-5 py-2.5 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
                  >
                    <span>Next Question</span>
                    <ArrowRight className="w-4 h-4" />
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => setConfirmSubmitOpen(true)}
                    className="px-5 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
                  >
                    <Send className="w-4 h-4" />
                    <span>Finish &amp; Submit</span>
                  </button>
                )}
              </div>
            </div>
          )}

          {/* Question Navigator Sidebar with All / Unanswered / Flagged Filters */}
          <aside className="lg:col-span-4 bg-white rounded-2xl border border-slate-200 p-5 space-y-4">
            <div className="space-y-2.5">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-sm font-bold text-slate-900">Question Navigator</h3>
                <span className="text-xs font-semibold text-slate-500 tabular-nums">
                  {sessionStats.answered}/{activeSession.questions.length}
                </span>
              </div>

              <div className="grid grid-cols-3 gap-1 p-1 bg-slate-100 rounded-xl text-xs">
                {(
                  [
                    ['all', `All (${activeSession.questions.length})`],
                    ['unanswered', `Left (${sessionStats.unanswered})`],
                    ['flagged', `Flag (${sessionStats.flagged})`],
                  ] as const
                ).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    onClick={() => setNavFilter(key)}
                    className={`py-1.5 px-2 rounded-lg font-semibold transition cursor-pointer tabular-nums whitespace-nowrap ${
                      navFilter === key ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            {filteredNavigatorItems.length === 0 ? (
              <p className="py-6 text-center text-xs text-slate-500">
                {navFilter === 'unanswered'
                  ? 'Every question has been answered!'
                  : 'No questions flagged for review.'}
              </p>
            ) : (
              <div className="grid grid-cols-5 sm:grid-cols-6 lg:grid-cols-5 gap-2 tabular-nums">
                {filteredNavigatorItems.map(({ item, idx }) => {
                  const ent = activeSession.answers[item.id];
                  const isAnswered = Boolean(ent?.selected && ent.selected.trim());
                  const isFlagged = Boolean(ent?.flagged);
                  const isCurrent = idx === currentIdx;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => setCurrentIdx(idx)}
                      className={`h-10 rounded-xl text-xs font-bold transition cursor-pointer relative ${
                        isCurrent ? 'ring-2 ring-slate-900 ring-offset-1 ' : ''
                      }${
                        isFlagged
                          ? 'bg-amber-100 text-amber-900 border border-amber-300'
                          : isAnswered
                            ? 'bg-emerald-600 text-white border border-emerald-600'
                            : 'bg-slate-100 text-slate-700 border border-slate-200 hover:bg-slate-200'
                      }`}
                    >
                      {idx + 1}
                    </button>
                  );
                })}
              </div>
            )}

            <div className="pt-3 border-t border-slate-100 flex flex-wrap gap-3 text-[11px] text-slate-600">
              <span className="inline-flex items-center gap-1.5">
                <span className="w-3 h-3 rounded bg-emerald-600 inline-block" /> Answered
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="w-3 h-3 rounded bg-amber-200 border border-amber-400 inline-block" /> Flagged
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="w-3 h-3 rounded bg-slate-200 inline-block" /> Unanswered
              </span>
            </div>

            {activeSession.exam.instructions && (
              <div className="p-3 rounded-xl bg-slate-50 border border-slate-200 text-xs text-slate-600 leading-relaxed">
                <strong className="text-slate-800 block mb-0.5">Test Instructions</strong>
                {activeSession.exam.instructions}
              </div>
            )}
          </aside>
        </div>

        {/* Floating On-Screen Calculator */}
        <CbtCalculatorWidget open={calculatorOpen} onClose={() => setCalculatorOpen(false)} />

        {/* Smart Pre-Submit Review Checklist Modal */}
        {confirmSubmitOpen && (
          <div className="fixed inset-0 z-50 bg-slate-950/60 flex items-center justify-center p-4">
            <div className="bg-white rounded-2xl border border-slate-200 w-full max-w-md p-6 space-y-4">
              <div className="flex items-start justify-between gap-2">
                <div>
                  <h3 className="text-base font-bold text-slate-900">Ready to Submit Your Test?</h3>
                  <p className="text-xs text-slate-600 mt-1">
                    After submitting, your answers are locked and you can check your test result right away.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setConfirmSubmitOpen(false)}
                  className="text-slate-400 hover:text-slate-700 cursor-pointer"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              <div className="grid grid-cols-3 gap-2 text-center bg-slate-50 rounded-xl p-3.5 border border-slate-200 text-xs tabular-nums">
                <div>
                  <p className="text-slate-500">Answered</p>
                  <p className="text-lg font-black text-emerald-700">{sessionStats.answered}</p>
                </div>
                <div>
                  <p className="text-slate-500">Flagged</p>
                  <p className="text-lg font-black text-amber-700">{sessionStats.flagged}</p>
                </div>
                <div>
                  <p className="text-slate-500">Unanswered</p>
                  <p className="text-lg font-black text-rose-700">{sessionStats.unanswered}</p>
                </div>
              </div>

              {sessionStats.unansweredIndices.length > 0 && (
                <div className="p-3 rounded-xl bg-amber-50 border border-amber-200 space-y-2 text-xs">
                  <p className="font-semibold text-amber-900">
                    You have {sessionStats.unansweredIndices.length} unanswered question(s). Click any number to jump back:
                  </p>
                  <div className="flex flex-wrap gap-1.5">
                    {sessionStats.unansweredIndices.slice(0, 12).map((qIdx) => (
                      <button
                        key={qIdx}
                        type="button"
                        onClick={() => {
                          setCurrentIdx(qIdx);
                          setConfirmSubmitOpen(false);
                        }}
                        className="px-2.5 py-1 rounded-lg bg-white border border-amber-300 text-amber-900 font-bold hover:bg-amber-100 cursor-pointer tabular-nums"
                      >
                        Q{qIdx + 1}
                      </button>
                    ))}
                    {sessionStats.unansweredIndices.length > 12 && (
                      <span className="text-amber-800 self-center">+{sessionStats.unansweredIndices.length - 12} more</span>
                    )}
                  </div>
                </div>
              )}

              <div className="flex items-center justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setConfirmSubmitOpen(false)}
                  className="px-4 py-2.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs font-bold cursor-pointer whitespace-nowrap"
                >
                  Continue Test
                </button>
                <button
                  type="button"
                  disabled={submitting}
                  onClick={() => handleFinalSubmit(false)}
                  className="px-5 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold cursor-pointer disabled:opacity-50 whitespace-nowrap"
                >
                  {submitting ? 'Submitting & Grading...' : 'Submit Test Now'}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    );
  }

  // ============================================================================
  // 2. POST-SUBMISSION: STAGE A ("CHECK MY TEST RESULT") -> STAGE B (FULL SCORE SLIP)
  // ============================================================================
  if (completedResult) {
    const att = completedResult.attempt || {};
    const topicBreakdown: CbtTopicMasteryEntry[] = Array.isArray(att.topic_breakdown) ? att.topic_breakdown : [];
    const starsCount = Number(att.reward_stars || 0);
    const totalQ = Number(att.total_questions || (completedResult.review?.length ?? 0));
    const answeredQ = Number(att.answered_count ?? totalQ - Number(att.unanswered_count || 0));

    // STAGE A: Explicit "Test Submitted -> Check My Result & Score" Screen
    if (!completedResult.revealed) {
      return (
        <div className="max-w-2xl mx-auto py-4">
          <div className="bg-white rounded-2xl border border-slate-200 p-6 sm:p-10 text-center space-y-6">
            <div className="w-16 h-16 rounded-2xl bg-emerald-50 border border-emerald-200 text-emerald-600 flex items-center justify-center mx-auto">
              <CheckCircle2 className="w-9 h-9" />
            </div>

            <div className="space-y-2">
              <p className="text-xs font-semibold text-emerald-700">
                {completedResult.subjectName} · Submission Complete
              </p>
              <h2 className="text-2xl sm:text-3xl font-extrabold text-slate-900 tracking-tight">
                Your CBT Test Has Been Submitted!
              </h2>
              <p className="text-sm text-slate-600 max-w-lg mx-auto leading-relaxed">
                {completedResult.result_withheld
                  ? 'All your answers have been safely saved and graded. Your school will release your score once the examination window closes.'
                  : 'Your answers have been graded automatically. Click the button below to check your score, grade, merit reward, and full answer explanations.'}
              </p>
            </div>

            <div className="grid grid-cols-3 gap-3 bg-slate-50 rounded-xl border border-slate-200 p-4 text-xs tabular-nums">
              <div>
                <p className="text-slate-500">Test</p>
                <p className="font-bold text-slate-900 truncate mt-0.5">{completedResult.subjectName}</p>
              </div>
              <div>
                <p className="text-slate-500">Answered</p>
                <p className="font-bold text-slate-900 mt-0.5">
                  {answeredQ} / {totalQ}
                </p>
              </div>
              <div>
                <p className="text-slate-500">Time Spent</p>
                <p className="font-bold text-slate-900 mt-0.5">
                  {formatDurationHuman(Number(att.time_spent_seconds || 0))}
                </p>
              </div>
            </div>

            {att.synced_to_report_card && (
              <p className="text-xs font-semibold text-emerald-800 bg-emerald-50 border border-emerald-200 rounded-xl px-4 py-2.5">
                Your score has also been automatically recorded in your official school results.
              </p>
            )}

            <div className="flex flex-col sm:flex-row items-center justify-center gap-3 pt-2">
              {!completedResult.result_withheld && (
                <button
                  type="button"
                  onClick={() => setCompletedResult((prev) => (prev ? { ...prev, revealed: true } : prev))}
                  className="w-full sm:w-auto px-7 py-3.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-sm font-bold inline-flex items-center justify-center gap-2 cursor-pointer whitespace-nowrap shadow-sm"
                >
                  <Eye className="w-4 h-4" />
                  <span>Check My Result &amp; Score</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  setShowCertificate(false);
                  setCompletedResult(null);
                }}
                className="w-full sm:w-auto px-5 py-3.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 text-sm font-bold cursor-pointer whitespace-nowrap"
              >
                Back to CBT Exam Hall
              </button>
            </div>
          </div>
        </div>
      );
    }

    // STAGE B: Full Official CBT Score Slip, Merit Reward, Topic Mastery & Filterable Explanations
    const reviewItems = completedResult.review || [];
    const filteredReview = reviewItems.filter((item) => {
      if (reviewFilter === 'wrong') return !item.is_correct;
      if (reviewFilter === 'correct') return item.is_correct;
      return true;
    });
    const wrongCount = reviewItems.filter((i) => !i.is_correct).length;
    const correctReviewCount = reviewItems.filter((i) => i.is_correct).length;

    return (
      <div className="space-y-6">
        <div className="bg-white rounded-2xl border border-slate-200 p-6 sm:p-8 space-y-6">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <p className="text-xs font-semibold text-emerald-700">
                {completedResult.subjectName} · Official CBT Test Result
              </p>
              <h2 className="text-xl sm:text-2xl font-bold text-slate-900 mt-0.5">{completedResult.examTitle}</h2>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {!completedResult.result_withheld && (
                <button
                  type="button"
                  onClick={() => setShowCertificate((v) => !v)}
                  className="px-4 py-2 rounded-xl bg-emerald-50 hover:bg-emerald-100 text-emerald-800 border border-emerald-200 text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
                >
                  <Award className="w-4 h-4" />
                  <span>{showCertificate ? 'Hide Result Slip' : 'Print Result Slip / Certificate'}</span>
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  setShowCertificate(false);
                  setCompletedResult(null);
                }}
                className="px-4 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold cursor-pointer whitespace-nowrap"
              >
                Back to CBT Exam Hall
              </button>
            </div>
          </div>

          {/* Merit Reward & Headline Score Banner */}
          <div className="p-6 rounded-2xl bg-slate-900 text-white flex flex-col md:flex-row md:items-center justify-between gap-6">
            <div className="space-y-2">
              <div className="flex flex-wrap items-center gap-2 text-xs font-semibold text-emerald-300">
                <Trophy className="w-4 h-4 text-amber-400 shrink-0" />
                <span>{att.reward_badge_label || (att.passed ? 'Test Passed' : 'Keep Practicing')}</span>
                {att.xp_earned ? (
                  <>
                    <span>·</span>
                    <span className="tabular-nums">+{att.xp_earned} Merit XP</span>
                  </>
                ) : null}
              </div>
              <h3 className="text-xl sm:text-2xl font-extrabold text-white">
                {att.student_name || studentMeta?.full_name || 'Student'} — {att.passed ? 'Passed' : 'Needs Review'}
              </h3>
              {att.reward_encouragement && (
                <p className="text-xs sm:text-sm text-slate-300 max-w-xl leading-relaxed">
                  {att.reward_encouragement}
                </p>
              )}
              {starsCount > 0 && (
                <p className="text-amber-400 text-base tracking-widest pt-0.5" aria-label={`${starsCount} out of 5 stars`}>
                  {'★'.repeat(Math.max(1, Math.min(5, starsCount)))}
                  <span className="text-slate-600">{'★'.repeat(Math.max(0, 5 - Math.min(5, starsCount)))}</span>
                </p>
              )}
            </div>

            <div className="bg-slate-800 border border-slate-700 rounded-2xl px-6 py-4 text-center min-w-[190px] tabular-nums">
              <p className="text-xs text-slate-400">Your Score</p>
              <p className="text-4xl font-black text-emerald-400 mt-0.5">{att.percentage}%</p>
              <p className="text-xs font-semibold text-white mt-1">
                {att.score_obtained} / {att.max_score} Marks · Grade {att.grade || '—'}
              </p>
              {att.international_band && (
                <p className="text-[11px] text-slate-300 mt-0.5">{att.international_band}</p>
              )}
            </div>
          </div>

          {att.synced_to_report_card && (
            <div className="p-3.5 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-900 text-xs font-semibold flex items-center gap-2">
              <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
              <span>Your CBT score has been automatically reflected in your official school results.</span>
            </div>
          )}

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 tabular-nums">
            <div className="p-4 rounded-xl bg-slate-50 border border-slate-200">
              <p className="text-xs text-slate-500">Correct Answers</p>
              <p className="text-2xl font-black text-emerald-700 mt-1">
                {att.correct_count ?? correctReviewCount} / {totalQ}
              </p>
            </div>
            <div className="p-4 rounded-xl bg-slate-50 border border-slate-200">
              <p className="text-xs text-slate-500">Wrong / Missed</p>
              <p className="text-2xl font-black text-rose-700 mt-1">
                {(att.wrong_count ?? wrongCount) + Number(att.unanswered_count || 0)}
              </p>
            </div>
            <div className="p-4 rounded-xl bg-slate-50 border border-slate-200">
              <p className="text-xs text-slate-500">Time Completed</p>
              <p className="text-xl font-black text-slate-900 mt-1">
                {formatDurationHuman(Number(att.time_spent_seconds || 0))}
              </p>
            </div>
            <div className="p-4 rounded-xl bg-slate-50 border border-slate-200">
              <p className="text-xs text-slate-500">Status</p>
              <p className={`text-xl font-black mt-1 ${att.passed ? 'text-emerald-700' : 'text-rose-700'}`}>
                {att.passed ? 'PASSED' : 'NEEDS REVIEW'}
              </p>
            </div>
          </div>

          {/* Printable School CBT Result Slip & Certificate */}
          {showCertificate && (
            <div className="p-6 sm:p-8 rounded-2xl border-2 border-slate-900 bg-slate-50/70 space-y-5">
              <div className="flex items-start justify-between gap-4 border-b border-slate-300 pb-4">
                <div>
                  <p className="text-xs font-bold text-emerald-700">Official School CBT Result Slip &amp; Achievement</p>
                  <h3 className="text-2xl font-black text-slate-900 mt-1">
                    {att.student_name || studentMeta?.full_name || 'Scholar'}
                  </h3>
                  <p className="text-xs text-slate-600 mt-0.5">
                    {studentMeta?.class_name || att.class_name || 'Student'}
                    {studentMeta?.admission_number ? ` · Admission No: ${studentMeta.admission_number}` : ''}
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => window.print()}
                  className="px-3.5 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer print:hidden whitespace-nowrap"
                >
                  <Printer className="w-3.5 h-3.5" />
                  <span>Print / Save PDF</span>
                </button>
              </div>
              <p className="text-sm text-slate-700 leading-relaxed">
                Completed <strong>{completedResult.examTitle}</strong> ({completedResult.subjectName}) with a score of{' '}
                <strong className="text-slate-900">
                  {att.score_obtained}/{att.max_score} ({att.percentage}%)
                </strong>
                , Grade <strong>{att.grade || '—'}</strong>
                {att.international_band ? ` (${att.international_band})` : ''}, and earned{' '}
                <strong className="text-emerald-800">{att.reward_badge_label || 'CBT Completion'}</strong>.
              </p>
              <div className="flex flex-wrap items-center justify-between gap-2 pt-3 border-t border-slate-200 text-xs text-slate-500 font-mono">
                <span>{att.certificate_code ? `Certificate ID: ${att.certificate_code}` : `Attempt Ref: ${att.id}`}</span>
                <span>
                  Date: {att.submitted_at ? new Date(att.submitted_at).toLocaleDateString() : new Date().toLocaleDateString()}
                </span>
              </div>
            </div>
          )}

          {/* Topic Mastery Breakdown */}
          {topicBreakdown.length > 0 && (
            <div className="pt-4 border-t border-slate-100 space-y-3">
              <div>
                <h3 className="text-sm font-bold text-slate-900">Topic Mastery Breakdown</h3>
                <p className="text-xs text-slate-500">See which topics you mastered and where to revise next.</p>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                {topicBreakdown.map((t) => (
                  <div key={t.topic} className="p-3.5 rounded-xl bg-slate-50 border border-slate-200 space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="font-bold text-slate-900 truncate">{t.topic}</span>
                      <span className="font-bold tabular-nums text-slate-700 shrink-0">
                        {t.correct}/{t.total} ({t.accuracyPercent}%)
                      </span>
                    </div>
                    <div className="w-full h-2 rounded-full bg-slate-200 overflow-hidden">
                      <div
                        className={`h-full rounded-full ${
                          t.masteryLevel === 'MASTERED'
                            ? 'bg-emerald-600'
                            : t.masteryLevel === 'DEVELOPING'
                              ? 'bg-amber-500'
                              : 'bg-rose-500'
                        }`}
                        style={{ width: `${Math.min(100, Math.max(4, t.accuracyPercent))}%` }}
                      />
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>

        {/* Filterable Answer Sheet & Explanations */}
        {reviewItems.length > 0 && (
          <div className="bg-white rounded-2xl border border-slate-200 p-6 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h3 className="text-base font-bold text-slate-900">Answer Sheet &amp; Explanations</h3>
                <p className="text-xs text-slate-500">Review every question and see why each correct answer is right.</p>
              </div>
              <div className="flex items-center gap-1 p-1 bg-slate-100 rounded-xl text-xs">
                {(
                  [
                    ['all', `All (${reviewItems.length})`],
                    ['wrong', `Missed (${wrongCount})`],
                    ['correct', `Correct (${correctReviewCount})`],
                  ] as const
                ).map(([key, label]) => (
                  <button
                    key={key}
                    type="button"
                    onClick={() => setReviewFilter(key)}
                    className={`px-3 py-1.5 rounded-lg font-semibold transition cursor-pointer tabular-nums whitespace-nowrap ${
                      reviewFilter === key ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>

            {filteredReview.length === 0 ? (
              <p className="py-8 text-center text-xs text-slate-500">
                {reviewFilter === 'wrong' ? 'Great job — you did not miss any questions!' : 'No questions match this filter.'}
              </p>
            ) : (
              <div className="divide-y divide-slate-100 text-xs">
                {filteredReview.map((item) => {
                  const origIdx = reviewItems.findIndex((x) => x.question_id === item.question_id);
                  return (
                    <div key={item.question_id} className="py-4 space-y-2.5">
                      <div className="flex items-start justify-between gap-3">
                        <p className="text-sm font-semibold text-slate-900 leading-relaxed">
                          <span className="text-slate-500 mr-1.5 tabular-nums">Q{origIdx + 1}.</span>
                          {item.question_text}
                        </p>
                        <span
                          className={`font-bold shrink-0 tabular-nums ${
                            item.is_correct ? 'text-emerald-700' : 'text-rose-700'
                          }`}
                        >
                          {item.is_correct ? `Correct (+${item.earned_marks})` : `Incorrect (0/${item.marks})`}
                        </span>
                      </div>
                      <p className="text-slate-700">
                        Your Answer: <strong>{item.selected_answer || 'Unanswered'}</strong>
                        <span className="mx-1.5 text-slate-300">·</span>
                        Correct Answer: <strong className="text-emerald-800">{item.correct_answer}</strong>
                        {item.topic_tag ? (
                          <>
                            <span className="mx-1.5 text-slate-300">·</span>
                            <span className="text-slate-500">{item.topic_tag}</span>
                          </>
                        ) : null}
                      </p>
                      {item.explanation && (
                        <p className="text-slate-700 bg-slate-50 border border-slate-200/80 rounded-lg px-3.5 py-2.5 leading-relaxed">
                          <strong className="text-slate-900">Explanation:</strong> {item.explanation}
                        </p>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>
    );
  }

  // ============================================================================
  // 3. CBT EXAM HALL LOBBY (AVAILABLE TESTS + CHECK MY RESULTS)
  // ============================================================================
  return (
    <div className="space-y-6">
      <div className="bg-white rounded-2xl border border-slate-200 p-5 sm:p-6 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div>
            <h2 className="text-lg font-bold text-slate-900 flex items-center gap-2">
              <MonitorCheck className="w-5 h-5 text-emerald-600" />
              <span>Student CBT Examination Hall</span>
            </h2>
            <p className="text-xs text-slate-600 mt-0.5">
              {studentMeta
                ? `Published CBT tests for ${studentMeta.class_name || 'your class'}. Answer your test and check your score immediately after submitting.`
                : 'Select an available CBT examination below to begin.'}
            </p>
          </div>
          {rewardsData && (
            <div className="flex flex-wrap items-center gap-5 text-xs tabular-nums">
              <div>
                <p className="text-slate-500">Standing</p>
                <p className="font-bold text-emerald-700">{rewardsData.summary.scholar_title}</p>
              </div>
              <div>
                <p className="text-slate-500">Merit XP</p>
                <p className="font-black text-slate-900">{rewardsData.summary.total_xp} XP</p>
              </div>
              <div>
                <p className="text-slate-500">Stars</p>
                <p className="font-black text-amber-600">{rewardsData.summary.total_stars} ★</p>
              </div>
              {rewardsData.summary.school_rank && (
                <div>
                  <p className="text-slate-500">School Rank</p>
                  <p className="font-black text-slate-900">#{rewardsData.summary.school_rank}</p>
                </div>
              )}
            </div>
          )}
        </div>

        {rewardsData && rewardsData.rewards.length > 0 && (
          <div className="pt-3 border-t border-slate-100 flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs">
            <span className="font-bold text-slate-700 inline-flex items-center gap-1">
              <Trophy className="w-3.5 h-3.5 text-amber-500" />
              Recent Merit Badges:
            </span>
            {rewardsData.rewards.slice(0, 4).map((rw) => (
              <span key={rw.id} className="text-slate-600">
                <strong className="text-slate-900">{rw.badge_title}</strong> (+{rw.xp_points} XP)
              </span>
            ))}
          </div>
        )}
      </div>

      {error && (
        <div className="p-3.5 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 text-xs font-semibold flex items-center justify-between gap-3">
          <span className="flex items-center gap-2">
            <AlertCircle className="w-4 h-4 shrink-0" />
            <span>{error}</span>
          </span>
          <button type="button" onClick={() => setError(null)} className="cursor-pointer">
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {loading ? (
        <div className="bg-white rounded-2xl border border-slate-200 p-10 text-center text-xs text-slate-500">
          Loading available CBT examinations...
        </div>
      ) : exams.length === 0 ? (
        <div className="bg-white rounded-2xl border border-slate-200 p-10 text-center space-y-2">
          <MonitorCheck className="w-10 h-10 text-slate-300 mx-auto" />
          <p className="text-sm font-bold text-slate-900">No Live CBT Tests Assigned Right Now</p>
          <p className="text-xs text-slate-500 max-w-md mx-auto">
            As soon as your teacher or school administrator publishes a CBT test for your class, it will appear right here ready to answer.
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {exams.map((exam) => (
            <div
              key={exam.id}
              className="bg-white rounded-2xl border border-slate-200 p-5 flex flex-col justify-between gap-4"
            >
              <div className="space-y-2">
                <div className="flex items-center justify-between gap-2 text-xs">
                  <span className="font-semibold text-emerald-700">
                    {exam.subject_name} · {exam.class_name}
                  </span>
                  {exam.requires_access_code && (
                    <span className="font-semibold text-amber-700 inline-flex items-center gap-1">
                      <KeyRound className="w-3 h-3" /> PIN Required
                    </span>
                  )}
                </div>
                <h3 className="text-base font-bold text-slate-900">{exam.title}</h3>
                {exam.description && <p className="text-xs text-slate-600 leading-relaxed">{exam.description}</p>}

                <div className="grid grid-cols-3 gap-2 pt-3 border-t border-slate-100 text-xs tabular-nums">
                  <div>
                    <p className="text-slate-500">Questions</p>
                    <p className="font-bold text-slate-900">{exam.question_count}</p>
                  </div>
                  <div>
                    <p className="text-slate-500">Duration</p>
                    <p className="font-bold text-slate-900">{exam.duration_minutes} mins</p>
                  </div>
                  <div>
                    <p className="text-slate-500">Attempts</p>
                    <p className="font-bold text-slate-900">
                      {exam.attempts_used} / {exam.max_attempts}
                    </p>
                  </div>
                </div>
              </div>

              <div className="pt-3 border-t border-slate-100 flex items-center justify-between gap-2">
                {exam.active_attempt_id ? (
                  <button
                    type="button"
                    disabled={startingExamId === exam.id}
                    onClick={() => startOrResumeExam(exam)}
                    className="w-full py-2.5 px-4 rounded-xl bg-amber-600 hover:bg-amber-700 text-white text-xs font-bold inline-flex items-center justify-center gap-1.5 cursor-pointer whitespace-nowrap"
                  >
                    <PlayCircle className="w-4 h-4" />
                    <span>{startingExamId === exam.id ? 'Resuming...' : 'Resume In-Progress Test'}</span>
                  </button>
                ) : exam.can_start ? (
                  <button
                    type="button"
                    disabled={startingExamId === exam.id}
                    onClick={() => {
                      setBriefingExam(exam);
                      setPinInput('');
                    }}
                    className="w-full py-2.5 px-4 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold inline-flex items-center justify-center gap-1.5 cursor-pointer whitespace-nowrap"
                  >
                    <PlayCircle className="w-4 h-4" />
                    <span>Start CBT Test</span>
                  </button>
                ) : exam.latest_submitted_attempt ? (
                  <div className="w-full flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span className="font-bold text-emerald-700 inline-flex items-center gap-1.5 tabular-nums">
                      <CheckCircle2 className="w-4 h-4 shrink-0" />
                      <span>
                        Completed
                        {exam.latest_submitted_attempt.percentage !== null
                          ? ` · ${exam.latest_submitted_attempt.percentage}% (${exam.latest_submitted_attempt.grade})`
                          : ''}
                      </span>
                    </span>
                    {exam.show_result_immediately && (
                      <button
                        type="button"
                        disabled={loadingReviewId === exam.latest_submitted_attempt.id}
                        onClick={() => handleOpenHistoryReview(exam.latest_submitted_attempt!.id)}
                        className="px-3.5 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white font-bold inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
                      >
                        <Eye className="w-3.5 h-3.5" />
                        <span>
                          {loadingReviewId === exam.latest_submitted_attempt.id ? 'Loading...' : 'Check Result'}
                        </span>
                      </button>
                    )}
                  </div>
                ) : (
                  <span className="text-xs font-semibold text-slate-500">
                    {exam.not_yet_open ? 'Not yet open' : exam.window_closed ? 'Exam window closed' : 'Unavailable'}
                  </span>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Completed CBT Results History */}
      {history.length > 0 && (
        <div className="bg-white rounded-2xl border border-slate-200 overflow-hidden">
          <div className="px-5 py-4 border-b border-slate-100 flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Award className="w-4 h-4 text-emerald-600" />
              <h3 className="text-sm font-bold text-slate-900">My Completed CBT Test Results</h3>
            </div>
            <span className="text-xs text-slate-500 tabular-nums">{history.length} completed</span>
          </div>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs tabular-nums">
              <thead className="bg-slate-50 text-slate-500 text-xs border-b border-slate-200">
                <tr>
                  <th className="py-3 px-4 font-semibold">Test</th>
                  <th className="py-3 px-3 font-semibold">Subject</th>
                  <th className="py-3 px-3 text-right font-semibold">Score</th>
                  <th className="py-3 px-3 text-right font-semibold">Percentage</th>
                  <th className="py-3 px-3 font-semibold">Grade</th>
                  <th className="py-3 px-3 font-semibold">Merit Reward</th>
                  <th className="py-3 px-4 text-right font-semibold">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {history.map((h) => (
                  <tr key={h.id} className="hover:bg-slate-50/70">
                    <td className="py-3 px-4">
                      <p className="font-bold text-slate-900">{h.exam_title}</p>
                      {h.synced_to_report_card && (
                        <p className="text-[11px] font-semibold text-emerald-700">Reflected in term results</p>
                      )}
                    </td>
                    <td className="py-3 px-3 text-slate-600">{h.subject_name}</td>
                    <td className="py-3 px-3 text-right font-semibold text-slate-900">
                      {h.result_withheld ? 'Withheld' : `${h.score_obtained} / ${h.max_score}`}
                    </td>
                    <td className="py-3 px-3 text-right font-bold text-emerald-700">
                      {h.result_withheld ? '—' : `${h.percentage}%`}
                    </td>
                    <td className="py-3 px-3 font-bold text-slate-900">{h.result_withheld ? '—' : h.grade}</td>
                    <td className="py-3 px-3 text-slate-700">
                      {h.result_withheld
                        ? '—'
                        : h.reward_badge_label
                          ? `${h.reward_badge_label} (+${h.xp_earned || 0} XP)`
                          : '—'}
                    </td>
                    <td className="py-3 px-4 text-right">
                      {!h.result_withheld ? (
                        <button
                          type="button"
                          disabled={loadingReviewId === h.id}
                          onClick={() => handleOpenHistoryReview(h.id)}
                          className="px-3 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 text-white font-bold inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
                        >
                          <Eye className="w-3.5 h-3.5" />
                          <span>{loadingReviewId === h.id ? 'Loading...' : 'Check Result'}</span>
                        </button>
                      ) : (
                        <span className="text-slate-400">Pending release</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* Pre-Exam Readiness Briefing Modal (Best-Practice CBT Portal Entry) */}
      {briefingExam && (
        <div className="fixed inset-0 z-50 bg-slate-950/60 flex items-center justify-center p-4">
          <form
            onSubmit={(e) => {
              e.preventDefault();
              startOrResumeExam(briefingExam, briefingExam.requires_access_code ? pinInput.trim() : undefined);
            }}
            className="bg-white rounded-2xl border border-slate-200 w-full max-w-md p-6 space-y-5"
          >
            <div className="flex items-start justify-between gap-3">
              <div>
                <p className="text-xs font-semibold text-emerald-700">
                  {briefingExam.subject_name} · {briefingExam.class_name}
                </p>
                <h3 className="text-lg font-bold text-slate-900 mt-0.5">{briefingExam.title}</h3>
              </div>
              <button
                type="button"
                onClick={() => setBriefingExam(null)}
                className="text-slate-400 hover:text-slate-700 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="grid grid-cols-3 gap-2 text-center bg-slate-50 rounded-xl p-3.5 border border-slate-200 text-xs tabular-nums">
              <div>
                <p className="text-slate-500">Questions</p>
                <p className="text-base font-black text-slate-900">{briefingExam.question_count}</p>
              </div>
              <div>
                <p className="text-slate-500">Time Limit</p>
                <p className="text-base font-black text-slate-900">{briefingExam.duration_minutes} min</p>
              </div>
              <div>
                <p className="text-slate-500">Pass Mark</p>
                <p className="text-base font-black text-emerald-700">{briefingExam.pass_mark_percent}%</p>
              </div>
            </div>

            <div className="space-y-1.5 text-xs text-slate-600 leading-relaxed">
              <p className="font-bold text-slate-900">Before you start:</p>
              <p>· Every answer you select is auto-saved immediately.</p>
              <p>· Use the built-in Calculator, Flag button, and Question Navigator anytime.</p>
              <p>· Stay inside this tab until you submit — tab switches are logged.</p>
              {briefingExam.show_result_immediately && (
                <p className="text-emerald-800 font-semibold flex items-center gap-1.5 pt-0.5">
                  <Sparkles className="w-3.5 h-3.5 shrink-0" />
                  <span>You can check your score &amp; full explanations right after submitting.</span>
                </p>
              )}
            </div>

            {briefingExam.requires_access_code && (
              <div className="space-y-1.5">
                <label className="block text-xs font-bold text-slate-800">Enter Exam Access PIN *</label>
                <input
                  type="text"
                  required
                  autoFocus
                  value={pinInput}
                  onChange={(e) => setPinInput(e.target.value.toUpperCase())}
                  placeholder="e.g. MATH2026"
                  className="w-full px-3.5 py-2.5 border border-slate-300 rounded-xl font-mono text-sm uppercase tracking-wider"
                />
              </div>
            )}

            <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100">
              <button
                type="button"
                onClick={() => setBriefingExam(null)}
                className="px-4 py-2.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-bold cursor-pointer whitespace-nowrap"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={
                  startingExamId === briefingExam.id || (briefingExam.requires_access_code && !pinInput.trim())
                }
                className="px-5 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50 whitespace-nowrap"
              >
                <PlayCircle className="w-4 h-4" />
                <span>{startingExamId === briefingExam.id ? 'Opening Exam Hall...' : 'Start Timed Test Now'}</span>
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
};
