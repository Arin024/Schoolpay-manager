import React, { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import {
  Award,
  BookOpen,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Clock,
  Copy,
  CreditCard,
  Flag,
  Globe,
  GraduationCap,
  KeyRound,
  Loader2,
  Printer,
  RefreshCw,
  Search,
  ShieldCheck,
  Sparkles,
  Star,
  Ticket,
  Trophy,
  X,
  AlertCircle,
  ArrowRight,
  Calculator,
  Check,
  Eye,
  Strikethrough,
  Type,
} from 'lucide-react';
import { api } from '../../services/api.js';
import type {
  OpenCbtCatalogResponse,
  OpenCbtPassInfo,
  OpenCbtActiveSession,
  OpenCbtResultPayload,
  OpenCbtVerifiedCertificate,
  OpenCbtPackageSpec,
} from '../../types/index.js';
import openCbtHeroImg from '../../assets/images/open_cbt_assessment_hero_1796155833289.jpg';
import { CbtCalculatorWidget } from './CbtCalculatorWidget.js';

interface OpenPublicCBTHubProps {
  onBackToSchoolPortal: () => void;
}

type HubViewMode = 'hub' | 'exam' | 'result';

function formatTimer(seconds: number): string {
  const safe = Math.max(0, Math.floor(seconds));
  const mins = Math.floor(safe / 60);
  const secs = safe % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

function formatNaira(amount: number): string {
  return `₦${Number(amount || 0).toLocaleString('en-NG')}`;
}

export const OpenPublicCBTHub: React.FC<OpenPublicCBTHubProps> = ({ onBackToSchoolPortal }) => {
  const [catalog, setCatalog] = useState<OpenCbtCatalogResponse | null>(null);
  const [loadingCatalog, setLoadingCatalog] = useState(true);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [heroImgFailed, setHeroImgFailed] = useState(false);

  // Navigation mode inside Open CBT Hub
  const [mode, setMode] = useState<HubViewMode>('hub');

  // Exam Configurator State
  const [candidateName, setCandidateName] = useState('');
  const [candidateAge, setCandidateAge] = useState('');
  const [stageId, setStageId] = useState<string>('JUNIOR_SECONDARY');
  const [classLevel, setClassLevel] = useState<string>('JSS 2 (Grade 8)');
  const [subjectName, setSubjectName] = useState<string>('Mathematics');
  const [customSubject, setCustomSubject] = useState<string>('');
  const [standardId, setStandardId] = useState<string>('BLENDED_GLOBAL');
  const [difficulty, setDifficulty] = useState<'FOUNDATIONAL' | 'STANDARD' | 'HONORS'>('STANDARD');
  const [topicFocus, setTopicFocus] = useState<string>('');

  // Pass Code & Bachs.io Checkout State
  const [passCodeInput, setPassCodeInput] = useState<string>('');
  const [activePass, setActivePass] = useState<OpenCbtPassInfo | null>(null);
  const [passLookupLoading, setPassLookupLoading] = useState(false);
  const [passFeedback, setPassFeedback] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [copiedPassCode, setCopiedPassCode] = useState(false);

  const [checkoutPackage, setCheckoutPackage] = useState<OpenCbtPackageSpec | null>(null);
  const [checkoutEmail, setCheckoutEmail] = useState('');
  const [checkoutPhone, setCheckoutPhone] = useState('');
  const [checkoutName, setCheckoutName] = useState('');
  const [checkoutBusy, setCheckoutBusy] = useState(false);
  const [checkoutError, setCheckoutError] = useState<string | null>(null);
  const [verifyingOrderNotice, setVerifyingOrderNotice] = useState<string | null>(null);

  // Exam Generation & Active Exam Hall State
  const [startingExamMode, setStartingExamMode] = useState<'free' | 'paid' | null>(null);
  const [launchError, setLaunchError] = useState<string | null>(null);
  const [activeSession, setActiveSession] = useState<OpenCbtActiveSession | null>(null);
  const [answers, setAnswers] = useState<Record<string, { selected?: string; flagged?: boolean }>>({});
  const [currentIdx, setCurrentIdx] = useState(0);
  const [remainingSeconds, setRemainingSeconds] = useState(0);
  const [showSubmitConfirm, setShowSubmitConfirm] = useState(false);
  const [submittingExam, setSubmittingExam] = useState(false);
  const [examError, setExamError] = useState<string | null>(null);
  const [calculatorOpen, setCalculatorOpen] = useState(false);
  const [fontScale, setFontScale] = useState<'normal' | 'large' | 'xlarge'>('normal');
  const [navFilter, setNavFilter] = useState<'all' | 'unanswered' | 'flagged'>('all');
  const [eliminatedOptions, setEliminatedOptions] = useState<Record<string, string[]>>({});

  // Result & Certificate State
  const [resultPayload, setResultPayload] = useState<OpenCbtResultPayload | null>(null);
  const [resultRevealed, setResultRevealed] = useState(false);
  const [reviewFilter, setReviewFilter] = useState<'all' | 'wrong' | 'correct'>('all');
  const [showAllExplanations, setShowAllExplanations] = useState(true);
  const [showCertificateModal, setShowCertificateModal] = useState(false);

  // Public Certificate Verifier Modal State
  const [verifierOpen, setVerifierOpen] = useState(false);
  const [verifyCodeInput, setVerifyCodeInput] = useState('');
  const [verifyBusy, setVerifyBusy] = useState(false);
  const [verifyError, setVerifyError] = useState<string | null>(null);
  const [verifiedCert, setVerifiedCert] = useState<OpenCbtVerifiedCertificate | null>(null);

  const builderSectionRef = useRef<HTMLDivElement | null>(null);
  const pricingSectionRef = useRef<HTMLDivElement | null>(null);
  const autoSubmittedRef = useRef(false);

  // Load Open CBT Catalog
  useEffect(() => {
    let active = true;
    setLoadingCatalog(true);
    api
      .getOpenCbtCatalog()
      .then((res) => {
        if (!active) return;
        setCatalog(res);
        setCatalogError(null);
      })
      .catch((err) => {
        if (!active) return;
        setCatalogError(err?.message || 'Unable to load the Open CBT catalog.');
      })
      .finally(() => {
        if (active) setLoadingCatalog(false);
      });
    return () => {
      active = false;
    };
  }, []);

  // Auto-detect Bachs.io redirect return (?open_cbt_status=success&open_cbt_ref=...)
  useEffect(() => {
    try {
      const params = new URLSearchParams(window.location.search);
      const status = params.get('open_cbt_status');
      const ref = params.get('open_cbt_ref');
      if (!status && !ref) return;

      // Clean query params from URL while preserving #open-cbt
      window.history.replaceState({ view: 'open-cbt' }, '', '/#open-cbt');

      if (status === 'cancelled') {
        setPassFeedback({
          type: 'error',
          text: 'Checkout was cancelled before payment completed. You can retry anytime or try a free 5-question diagnostic first.',
        });
        return;
      }

      if (ref) {
        setVerifyingOrderNotice('Verifying your Bachs.io payment and unlocking your CBT Pass Code...');
        api
          .verifyOpenCbtCheckout(ref)
          .then((res) => {
            if (res.paid && res.pass) {
              setActivePass(res.pass);
              setPassCodeInput(res.pass.pass_code);
              if (res.pass.candidate_name && !candidateName) {
                setCandidateName(res.pass.candidate_name);
              }
              setPassFeedback({
                type: 'success',
                text: `Payment confirmed! Your CBT Pass Code ${res.pass.pass_code} is active with ${res.pass.credits_remaining} exam credit(s).`,
              });
            } else {
              setPassFeedback({
                type: 'error',
                text: res.message || 'Payment is still pending confirmation from Bachs.io. Please check again in a few seconds.',
              });
            }
          })
          .catch((err) => {
            setPassFeedback({
              type: 'error',
              text: err?.message || 'Could not verify Bachs.io payment reference.',
            });
          })
          .finally(() => {
            setVerifyingOrderNotice(null);
          });
      }
    } catch {
      // ignore malformed URL params
    }
  }, []);

  // Derive selected stage spec
  const selectedStage = useMemo(() => {
    if (!catalog?.stages?.length) return null;
    return catalog.stages.find((s) => s.id === stageId) || catalog.stages[0];
  }, [catalog, stageId]);

  const selectedStandard = useMemo(() => {
    if (!catalog?.standards?.length) return null;
    return catalog.standards.find((s) => s.id === standardId) || catalog.standards[0];
  }, [catalog, standardId]);

  // Synchronize classLevel & subjectName when stage changes
  useEffect(() => {
    if (!selectedStage) return;
    if (!selectedStage.classLevels.some((c) => c.label === classLevel)) {
      setClassLevel(selectedStage.classLevels[0]?.label || '');
    }
    if (!selectedStage.subjects.includes(subjectName)) {
      setSubjectName(selectedStage.subjects[0] || 'Mathematics');
    }
  }, [selectedStage]);

  const effectiveSubject = customSubject.trim() || subjectName;

  // Submit Active Exam
  const handleSubmitExam = useCallback(
    async (isAutoSubmitted = false) => {
      if (!activeSession || submittingExam) return;
      setSubmittingExam(true);
      setExamError(null);
      try {
        const res = await api.submitOpenCbtExam(activeSession.exam.id, activeSession.session_token, {
          answers,
          auto_submitted: isAutoSubmitted,
        });
        setResultPayload(res);
        setResultRevealed(false);
        setReviewFilter('all');
        setCalculatorOpen(false);
        setShowSubmitConfirm(false);
        setMode('result');
        window.scrollTo({ top: 0, behavior: 'smooth' });

        // Refresh pass credits if a paid pass was used
        if (!activeSession.exam.is_free_sample && passCodeInput.trim()) {
          api
            .lookupOpenCbtPass(passCodeInput.trim())
            .then((r) => {
              if (r?.pass) setActivePass(r.pass);
            })
            .catch(() => {
              // non-fatal
            });
        }
      } catch (err: any) {
        setExamError(err?.message || 'Failed to submit exam. Please retry.');
      } finally {
        setSubmittingExam(false);
      }
    },
    [activeSession, answers, submittingExam, passCodeInput]
  );

  // Countdown timer in Exam Hall
  useEffect(() => {
    if (mode !== 'exam' || !activeSession) return;
    autoSubmittedRef.current = false;
    const interval = window.setInterval(() => {
      setRemainingSeconds((prev) => {
        if (prev <= 1) {
          if (!autoSubmittedRef.current) {
            autoSubmittedRef.current = true;
            void handleSubmitExam(true);
          }
          return 0;
        }
        return prev - 1;
      });
    }, 1000);
    return () => window.clearInterval(interval);
  }, [mode, activeSession?.exam.id, handleSubmitExam]);

  // Select Option / Flag Answer
  const handleSelectAnswer = useCallback(
    (questionId: string, optionKey: string) => {
      if (!activeSession) return;
      setAnswers((prev) => ({
        ...prev,
        [questionId]: { ...prev[questionId], selected: optionKey },
      }));
      api
        .saveOpenCbtAnswer(activeSession.exam.id, activeSession.session_token, {
          question_id: questionId,
          selected: optionKey,
        })
        .then((res) => {
          if (typeof res?.remaining_seconds === 'number') {
            setRemainingSeconds(res.remaining_seconds);
          }
          if (res?.auto_submitted && !autoSubmittedRef.current) {
            autoSubmittedRef.current = true;
            void handleSubmitExam(true);
          }
        })
        .catch(() => {
          // Answer stays preserved in local state and gets sent in full on final submit
        });
    },
    [activeSession, handleSubmitExam]
  );

  const handleToggleFlag = useCallback(
    (questionId: string) => {
      if (!activeSession) return;
      setAnswers((prev) => {
        const nextFlag = !prev[questionId]?.flagged;
        api
          .saveOpenCbtAnswer(activeSession.exam.id, activeSession.session_token, {
            question_id: questionId,
            flagged: nextFlag,
          })
          .catch(() => {
            // non-fatal
          });
        return {
          ...prev,
          [questionId]: { ...prev[questionId], flagged: nextFlag },
        };
      });
    },
    [activeSession]
  );

  const handleClearAnswer = useCallback(
    (questionId: string) => {
      if (!activeSession) return;
      setAnswers((prev) => ({
        ...prev,
        [questionId]: { ...prev[questionId], selected: undefined },
      }));
      api
        .saveOpenCbtAnswer(activeSession.exam.id, activeSession.session_token, {
          question_id: questionId,
          selected: '',
        })
        .catch(() => {});
    },
    [activeSession]
  );

  const handleToggleEliminate = useCallback((questionId: string, optionKey: string) => {
    setEliminatedOptions((prev) => {
      const list = prev[questionId] || [];
      const next = list.includes(optionKey) ? list.filter((k) => k !== optionKey) : [...list, optionKey];
      return { ...prev, [questionId]: next };
    });
  }, []);

  // Keyboard shortcuts during active exam
  useEffect(() => {
    if (mode !== 'exam' || !activeSession || showSubmitConfirm) return;
    const currentQ = activeSession.questions[currentIdx];
    if (!currentQ) return;

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
      const key = e.key.toUpperCase();
      if (['A', 'B', 'C', 'D'].includes(key)) {
        e.preventDefault();
        handleSelectAnswer(currentQ.id, key);
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        setCurrentIdx((idx) => Math.min(activeSession.questions.length - 1, idx + 1));
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault();
        setCurrentIdx((idx) => Math.max(0, idx - 1));
      } else if (key === 'F') {
        e.preventDefault();
        handleToggleFlag(currentQ.id);
      } else if (key === 'C') {
        e.preventDefault();
        setCalculatorOpen((v) => !v);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [mode, activeSession, currentIdx, showSubmitConfirm, handleSelectAnswer, handleToggleFlag]);

  // Pass Code Lookup
  const handleLookupPass = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    const cleaned = passCodeInput.trim().toUpperCase();
    if (!cleaned) {
      setPassFeedback({ type: 'error', text: 'Enter your CBT Pass Code (for example BIQ-CBT-XXXXXX).' });
      return;
    }
    setPassLookupLoading(true);
    setPassFeedback(null);
    try {
      const res = await api.lookupOpenCbtPass(cleaned);
      setActivePass(res.pass);
      setPassCodeInput(res.pass.pass_code);
      if (res.pass.candidate_name && !candidateName.trim()) {
        setCandidateName(res.pass.candidate_name);
      }
      if (res.pass.is_expired) {
        setPassFeedback({ type: 'error', text: 'This CBT Pass has expired. Purchase a fresh pass below to sit new exams.' });
      } else if (res.pass.credits_remaining <= 0) {
        setPassFeedback({ type: 'error', text: 'All exam credits on this pass have been used. Purchase another pass to continue.' });
      } else {
        setPassFeedback({
          type: 'success',
          text: `Pass verified for ${res.pass.candidate_name} · ${res.pass.credits_remaining} exam credit(s) ready (${res.pass.questions_per_exam} questions/exam).`,
        });
      }
    } catch (err: any) {
      setActivePass(null);
      setPassFeedback({ type: 'error', text: err?.message || 'Pass code not found or payment is not yet confirmed.' });
    } finally {
      setPassLookupLoading(false);
    }
  };

  // Start Open CBT Exam (Free Diagnostic OR Paid Pass)
  const handleStartExam = async (useFreeSample: boolean) => {
    setLaunchError(null);
    const trimmedName = candidateName.trim() || activePass?.candidate_name || '';
    if (!trimmedName) {
      setLaunchError('Please enter the student / candidate full name before starting the exam.');
      builderSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      return;
    }
    if (!effectiveSubject) {
      setLaunchError('Please select or type a subject.');
      return;
    }
    if (!useFreeSample) {
      const code = (passCodeInput.trim() || activePass?.pass_code || '').toUpperCase();
      if (!code) {
        setLaunchError('Enter a valid CBT Pass Code or purchase a pass via Bachs.io below.');
        pricingSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        return;
      }
    }

    setStartingExamMode(useFreeSample ? 'free' : 'paid');
    try {
      const parsedAge = candidateAge.trim() ? Number(candidateAge.trim()) : undefined;
      const session = await api.startOpenCbtExam({
        candidate_name: trimmedName,
        candidate_age: parsedAge && Number.isFinite(parsedAge) ? parsedAge : undefined,
        education_stage: stageId,
        class_level: classLevel,
        subject_name: effectiveSubject,
        curriculum_standard: standardId,
        difficulty_level: difficulty,
        topic_focus: topicFocus.trim() || undefined,
        pass_code: useFreeSample ? undefined : (passCodeInput.trim() || activePass?.pass_code || '').toUpperCase(),
        free_sample: useFreeSample,
      });

      setActiveSession(session);
      setAnswers({});
      setEliminatedOptions({});
      setNavFilter('all');
      setCalculatorOpen(false);
      setCurrentIdx(0);
      setRemainingSeconds(session.remaining_seconds || session.exam.duration_minutes * 60);
      setExamError(null);
      setResultPayload(null);
      setResultRevealed(false);
      setMode('exam');
      window.scrollTo({ top: 0, behavior: 'smooth' });
    } catch (err: any) {
      setLaunchError(err?.message || 'Could not generate the CBT exam right now. Please try again.');
    } finally {
      setStartingExamMode(null);
    }
  };

  // Initialize Bachs.io Checkout
  const handleInitializeCheckout = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!checkoutPackage) return;
    const name = (checkoutName.trim() || candidateName.trim());
    const email = checkoutEmail.trim();
    if (!name || !email) {
      setCheckoutError('Please enter both the candidate name and email address for your pass receipt.');
      return;
    }
    setCheckoutBusy(true);
    setCheckoutError(null);
    try {
      const parsedAge = candidateAge.trim() ? Number(candidateAge.trim()) : undefined;
      const res = await api.initializeOpenCbtCheckout({
        package_code: checkoutPackage.code,
        candidate_name: name,
        candidate_email: email,
        candidate_phone: checkoutPhone.trim() || undefined,
        candidate_age: parsedAge && Number.isFinite(parsedAge) ? parsedAge : undefined,
        education_stage: stageId,
        class_level: classLevel,
        curriculum_standard: standardId,
        preferred_subject: effectiveSubject,
      });

      const targetUrl = (res as any).checkout_url || res.authorization_url;
      if (targetUrl) {
        window.location.href = targetUrl;
      } else {
        setCheckoutError('Bachs.io did not return a checkout redirect URL. Please try again.');
      }
    } catch (err: any) {
      setCheckoutError(err?.message || 'Unable to start Bachs.io checkout right now.');
    } finally {
      setCheckoutBusy(false);
    }
  };

  // Verify Public Certificate
  const handleVerifyCertificate = async (e: React.FormEvent) => {
    e.preventDefault();
    const code = verifyCodeInput.trim().toUpperCase();
    if (!code) {
      setVerifyError('Enter a certificate code such as CERT-BIQ-OPEN-...');
      return;
    }
    setVerifyBusy(true);
    setVerifyError(null);
    setVerifiedCert(null);
    try {
      const res = await api.verifyOpenCbtCertificate(code);
      if (res.verified && res.certificate) {
        setVerifiedCert(res.certificate);
      } else {
        setVerifyError('Certificate code could not be verified.');
      }
    } catch (err: any) {
      setVerifyError(err?.message || 'Certificate code not found.');
    } finally {
      setVerifyBusy(false);
    }
  };

  const handleCopyPassCode = (code: string) => {
    navigator.clipboard?.writeText(code).catch(() => {});
    setCopiedPassCode(true);
    setTimeout(() => setCopiedPassCode(false), 2000);
  };

  // ============================================================================
  // VIEW 2: DISTRACTION-FREE TIMED EXAM HALL
  // ============================================================================
  if (mode === 'exam' && activeSession) {
    const questions = activeSession.questions;
    const currentQ = questions[currentIdx];
    const answeredCount = questions.filter((q) => Boolean(answers[q.id]?.selected)).length;
    const flaggedCount = questions.filter((q) => Boolean(answers[q.id]?.flagged)).length;
    const unansweredIndices = questions
      .map((q, idx) => (!answers[q.id]?.selected ? idx : -1))
      .filter((i) => i >= 0);
    const progressPct = questions.length > 0 ? Math.round((answeredCount / questions.length) * 100) : 0;
    const isLowTime = remainingSeconds <= 120;
    const questionTextClass =
      fontScale === 'xlarge'
        ? 'text-xl sm:text-2xl'
        : fontScale === 'large'
          ? 'text-lg sm:text-xl'
          : 'text-base sm:text-lg';
    const optionTextClass =
      fontScale === 'xlarge'
        ? 'text-base sm:text-lg'
        : fontScale === 'large'
          ? 'text-base'
          : 'text-sm sm:text-base';

    const filteredNavItems = questions
      .map((q, idx) => ({ q, idx }))
      .filter(({ q }) => {
        if (navFilter === 'unanswered') return !answers[q.id]?.selected;
        if (navFilter === 'flagged') return Boolean(answers[q.id]?.flagged);
        return true;
      });

    return (
      <div className="space-y-5 pb-12">
        {/* Sticky Exam Control Bar */}
        <div className="sticky top-16 z-30 bg-slate-900 text-white rounded-2xl px-4 sm:px-6 py-3.5 shadow-lg border border-slate-800 space-y-2.5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0">
              <p className="text-[11px] font-semibold uppercase tracking-wider text-emerald-400">
                BursarIQ Open CBT · {activeSession.exam.is_free_sample ? 'Free Diagnostic' : 'Official Standard Exam'}
              </p>
              <h1 className="text-sm sm:text-base font-bold text-white truncate">
                {activeSession.exam.subject_name} · {activeSession.exam.class_level}
              </h1>
              <p className="text-xs text-slate-400 truncate">
                {activeSession.exam.candidate_name} · {activeSession.exam.curriculum_standard_label}
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2 sm:gap-2.5 shrink-0">
              {/* Font Size Switcher */}
              <div
                className="hidden md:flex items-center bg-slate-800 border border-slate-700 rounded-xl p-0.5"
                title="Adjust reading size"
              >
                <Type className="w-3.5 h-3.5 text-slate-400 mx-1.5" />
                {(
                  [
                    { id: 'normal', label: 'A' },
                    { id: 'large', label: 'A+' },
                    { id: 'xlarge', label: 'A++' },
                  ] as const
                ).map((sz) => (
                  <button
                    key={sz.id}
                    type="button"
                    onClick={() => setFontScale(sz.id)}
                    className={`px-2 py-1 rounded-lg text-[11px] font-bold cursor-pointer transition ${
                      fontScale === sz.id ? 'bg-slate-700 text-white' : 'text-slate-400 hover:text-white'
                    }`}
                  >
                    {sz.label}
                  </button>
                ))}
              </div>

              {/* On-Screen CBT Calculator Toggle */}
              <button
                type="button"
                onClick={() => setCalculatorOpen((v) => !v)}
                className={`inline-flex items-center gap-1.5 px-3 py-2 rounded-xl text-xs font-bold border transition cursor-pointer whitespace-nowrap shrink-0 ${
                  calculatorOpen
                    ? 'bg-emerald-600 text-white border-emerald-500'
                    : 'bg-slate-800 hover:bg-slate-700 text-slate-200 border-slate-700'
                }`}
                title="Toggle On-Screen Calculator (Shortcut: C)"
              >
                <Calculator className="w-4 h-4" />
                <span className="hidden sm:inline">Calculator</span>
              </button>

              <div
                className={`flex items-center gap-2 px-3.5 py-2 rounded-xl font-mono text-sm sm:text-base font-extrabold tabular-nums border ${
                  isLowTime
                    ? 'bg-rose-950/90 text-rose-300 border-rose-500/60'
                    : 'bg-slate-800 text-emerald-300 border-slate-700'
                }`}
              >
                <Clock className="w-4 h-4" />
                <span>{formatTimer(remainingSeconds)}</span>
              </div>

              <button
                type="button"
                onClick={() => setShowSubmitConfirm(true)}
                className="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs sm:text-sm font-bold transition cursor-pointer whitespace-nowrap shrink-0"
              >
                Submit Test
              </button>
            </div>
          </div>

          {/* Live Completion Progress Bar */}
          <div className="flex items-center gap-3">
            <div className="flex-1 h-1.5 bg-slate-800 rounded-full overflow-hidden">
              <div
                className="h-full bg-emerald-500 rounded-full transition-all duration-300"
                style={{ width: `${progressPct}%` }}
              />
            </div>
            <span className="text-[11px] font-semibold text-slate-300 tabular-nums shrink-0">
              {answeredCount} of {questions.length} answered ({progressPct}%)
            </span>
          </div>
        </div>

        {examError && (
          <div className="bg-rose-50 border border-rose-200 text-rose-800 rounded-xl px-4 py-3 text-sm flex items-center gap-2">
            <AlertCircle className="w-4 h-4 shrink-0" />
            <span>{examError}</span>
          </div>
        )}

        {/* Exam Body: Question Stage + Navigator */}
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
          {/* Active Question Card */}
          <div className="lg:col-span-8 bg-white rounded-2xl border border-slate-200/90 shadow-xs p-5 sm:p-8 space-y-6">
            {currentQ && (
              <>
                <div className="flex flex-wrap items-center justify-between gap-2 pb-4 border-b border-slate-100">
                  <div className="text-xs font-semibold text-slate-500">
                    <span className="text-slate-900 font-bold tabular-nums">
                      Question {currentIdx + 1} of {questions.length}
                    </span>
                    {currentQ.topic_tag ? <span> · {currentQ.topic_tag}</span> : null}
                    {currentQ.cognitive_level ? <span> · {currentQ.cognitive_level}</span> : null}
                  </div>
                  <div className="flex items-center gap-2">
                    {answers[currentQ.id]?.selected && (
                      <button
                        type="button"
                        onClick={() => handleClearAnswer(currentQ.id)}
                        className="px-2.5 py-1.5 rounded-lg text-xs font-semibold text-slate-500 hover:text-slate-900 hover:bg-slate-100 cursor-pointer whitespace-nowrap"
                      >
                        Clear
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => handleToggleFlag(currentQ.id)}
                      className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold border transition cursor-pointer whitespace-nowrap shrink-0 ${
                        answers[currentQ.id]?.flagged
                          ? 'bg-amber-50 text-amber-800 border-amber-300'
                          : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50'
                      }`}
                    >
                      <Flag className="w-3.5 h-3.5" />
                      <span>{answers[currentQ.id]?.flagged ? 'Flagged' : 'Flag for Review'}</span>
                    </button>
                  </div>
                </div>

                <div className={`${questionTextClass} font-semibold text-slate-900 leading-relaxed whitespace-pre-wrap`}>
                  {currentQ.question_text}
                </div>

                {/* Options A–D with Strike-Through Elimination */}
                <div className="space-y-3">
                  {(
                    [
                      { key: 'A', text: currentQ.option_a },
                      { key: 'B', text: currentQ.option_b },
                      { key: 'C', text: currentQ.option_c },
                      { key: 'D', text: currentQ.option_d },
                    ] as const
                  ).map((opt) => {
                    const isSelected = answers[currentQ.id]?.selected === opt.key;
                    const isEliminated = (eliminatedOptions[currentQ.id] || []).includes(opt.key);
                    return (
                      <div key={opt.key} className="flex items-stretch gap-2">
                        <button
                          type="button"
                          onClick={() => handleSelectAnswer(currentQ.id, opt.key)}
                          className={`flex-1 text-left p-4 rounded-xl border transition flex items-start gap-3.5 cursor-pointer ${
                            isSelected
                              ? 'bg-emerald-50/90 border-emerald-600 ring-1 ring-emerald-600'
                              : isEliminated
                                ? 'bg-slate-50 border-slate-200 opacity-55'
                                : 'bg-white border-slate-200 hover:border-slate-300 hover:bg-slate-50/80'
                          }`}
                        >
                          <span
                            className={`w-7 h-7 rounded-lg flex items-center justify-center text-xs font-bold shrink-0 mt-0.5 ${
                              isSelected ? 'bg-emerald-600 text-white' : 'bg-slate-100 text-slate-700'
                            }`}
                          >
                            {opt.key}
                          </span>
                          <span
                            className={`${optionTextClass} leading-relaxed ${
                              isEliminated ? 'line-through text-slate-400' : 'text-slate-800'
                            }`}
                          >
                            {opt.text}
                          </span>
                        </button>
                        <button
                          type="button"
                          onClick={() => handleToggleEliminate(currentQ.id, opt.key)}
                          title={isEliminated ? 'Restore option' : 'Eliminate wrong option'}
                          className={`px-3 rounded-xl border transition cursor-pointer shrink-0 flex items-center justify-center ${
                            isEliminated
                              ? 'bg-slate-900 text-white border-slate-900'
                              : 'bg-white text-slate-400 border-slate-200 hover:text-slate-700 hover:bg-slate-50'
                          }`}
                        >
                          <Strikethrough className="w-4 h-4" />
                        </button>
                      </div>
                    );
                  })}
                </div>

                {/* Previous / Next Controls */}
                <div className="pt-4 border-t border-slate-100 flex items-center justify-between gap-3">
                  <button
                    type="button"
                    disabled={currentIdx === 0}
                    onClick={() => setCurrentIdx((i) => Math.max(0, i - 1))}
                    className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-slate-700 text-xs sm:text-sm font-semibold disabled:opacity-40 cursor-pointer whitespace-nowrap shrink-0"
                  >
                    <ChevronLeft className="w-4 h-4" />
                    <span>Previous</span>
                  </button>

                  <span className="hidden sm:inline text-xs text-slate-400">
                    Shortcuts: A–D select · ← → navigate · F flag · C calculator
                  </span>

                  {currentIdx < questions.length - 1 ? (
                    <button
                      type="button"
                      onClick={() => setCurrentIdx((i) => Math.min(questions.length - 1, i + 1))}
                      className="inline-flex items-center gap-1.5 px-5 py-2.5 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs sm:text-sm font-semibold cursor-pointer whitespace-nowrap shrink-0"
                    >
                      <span>Next Question</span>
                      <ChevronRight className="w-4 h-4" />
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => setShowSubmitConfirm(true)}
                      className="inline-flex items-center gap-1.5 px-5 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs sm:text-sm font-bold cursor-pointer whitespace-nowrap shrink-0"
                    >
                      <span>Review &amp; Submit</span>
                      <CheckCircle2 className="w-4 h-4" />
                    </button>
                  )}
                </div>
              </>
            )}
          </div>

          {/* Question Navigator Sidebar with Quick Filter Tabs */}
          <aside className="lg:col-span-4 bg-white rounded-2xl border border-slate-200/90 shadow-xs p-5 space-y-4">
            <div>
              <h2 className="text-sm font-bold text-slate-900">Question Navigator</h2>
              <p className="text-xs text-slate-500 mt-0.5 tabular-nums">
                {answeredCount} answered · {questions.length - answeredCount} left · {flaggedCount} flagged
              </p>
            </div>

            <div className="grid grid-cols-3 gap-1.5 text-[11px] font-bold">
              {(
                [
                  { id: 'all', label: `All (${questions.length})` },
                  { id: 'unanswered', label: `Left (${questions.length - answeredCount})` },
                  { id: 'flagged', label: `Flag (${flaggedCount})` },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setNavFilter(tab.id)}
                  className={`py-1.5 px-2 rounded-lg border transition cursor-pointer tabular-nums ${
                    navFilter === tab.id
                      ? 'bg-slate-900 text-white border-slate-900'
                      : 'bg-slate-50 text-slate-600 border-slate-200 hover:bg-slate-100'
                  }`}
                >
                  {tab.label}
                </button>
              ))}
            </div>

            {filteredNavItems.length === 0 ? (
              <p className="text-xs text-slate-500 text-center py-4 bg-slate-50 rounded-xl border border-slate-200">
                {navFilter === 'unanswered' ? 'Every question has been answered!' : 'No flagged questions.'}
              </p>
            ) : (
              <div className="grid grid-cols-5 sm:grid-cols-6 lg:grid-cols-5 gap-2">
                {filteredNavItems.map(({ q, idx }) => {
                  const entry = answers[q.id];
                  const isCurrent = idx === currentIdx;
                  const isAnswered = Boolean(entry?.selected);
                  const isFlagged = Boolean(entry?.flagged);
                  return (
                    <button
                      key={q.id}
                      type="button"
                      onClick={() => setCurrentIdx(idx)}
                      className={`h-10 rounded-lg text-xs font-bold tabular-nums border transition relative cursor-pointer ${
                        isCurrent
                          ? 'bg-slate-900 text-white border-slate-900'
                          : isAnswered
                            ? 'bg-emerald-50 text-emerald-800 border-emerald-300 hover:bg-emerald-100'
                            : 'bg-slate-50 text-slate-600 border-slate-200 hover:bg-slate-100'
                      }`}
                    >
                      {idx + 1}
                      {isFlagged && (
                        <span className="absolute -top-1 -right-1 w-2.5 h-2.5 rounded-full bg-amber-500 border border-white" />
                      )}
                    </button>
                  );
                })}
              </div>
            )}

            <div className="pt-3 border-t border-slate-100 flex flex-wrap gap-3 text-[11px] text-slate-500">
              <span className="inline-flex items-center gap-1.5">
                <span className="w-3 h-3 rounded bg-slate-900 inline-block" /> Current
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="w-3 h-3 rounded bg-emerald-100 border border-emerald-300 inline-block" /> Answered
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="w-2.5 h-2.5 rounded-full bg-amber-500 inline-block" /> Flagged
              </span>
            </div>
          </aside>
        </div>

        {/* Floating On-Screen CBT Calculator */}
        <CbtCalculatorWidget open={calculatorOpen} onClose={() => setCalculatorOpen(false)} />

        {/* Smart Submit Confirmation Modal with Unanswered Jump Links */}
        {showSubmitConfirm && (
          <div className="fixed inset-0 z-50 bg-slate-950/60 backdrop-blur-xs flex items-center justify-center p-4">
            <div className="bg-white rounded-2xl max-w-md w-full p-6 shadow-2xl border border-slate-200 space-y-4">
              <div className="flex items-start justify-between gap-3">
                <div>
                  <h3 className="text-lg font-bold text-slate-900">Ready to Submit Your Exam?</h3>
                  <p className="text-xs text-slate-500 mt-1">
                    Once submitted, your answers will be graded immediately so you can check your result and score.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setShowSubmitConfirm(false)}
                  className="p-1 text-slate-400 hover:text-slate-700 cursor-pointer"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              <div className="bg-slate-50 rounded-xl p-4 border border-slate-200/80 grid grid-cols-3 gap-2 text-center">
                <div>
                  <p className="text-xs text-slate-500">Answered</p>
                  <p className="text-lg font-extrabold text-emerald-700 tabular-nums">{answeredCount}</p>
                </div>
                <div>
                  <p className="text-xs text-slate-500">Unanswered</p>
                  <p className="text-lg font-extrabold text-slate-900 tabular-nums">
                    {questions.length - answeredCount}
                  </p>
                </div>
                <div>
                  <p className="text-xs text-slate-500">Flagged</p>
                  <p className="text-lg font-extrabold text-amber-600 tabular-nums">{flaggedCount}</p>
                </div>
              </div>

              {unansweredIndices.length > 0 && (
                <div className="bg-amber-50 border border-amber-200 rounded-xl p-3 space-y-2">
                  <p className="text-xs font-semibold text-amber-900">
                    You have {unansweredIndices.length} unanswered question(s). Click any number to jump back:
                  </p>
                  <div className="flex flex-wrap gap-1.5">
                    {unansweredIndices.slice(0, 14).map((qIdx) => (
                      <button
                        key={qIdx}
                        type="button"
                        onClick={() => {
                          setCurrentIdx(qIdx);
                          setShowSubmitConfirm(false);
                        }}
                        className="px-2.5 py-1 rounded-lg bg-white border border-amber-300 text-amber-900 text-xs font-bold tabular-nums hover:bg-amber-100 cursor-pointer"
                      >
                        Q{qIdx + 1}
                      </button>
                    ))}
                    {unansweredIndices.length > 14 && (
                      <span className="text-xs text-amber-800 self-center">+{unansweredIndices.length - 14} more</span>
                    )}
                  </div>
                </div>
              )}

              <div className="flex items-center justify-end gap-2 pt-2">
                <button
                  type="button"
                  disabled={submittingExam}
                  onClick={() => setShowSubmitConfirm(false)}
                  className="px-4 py-2 rounded-xl border border-slate-200 text-slate-700 text-xs font-semibold hover:bg-slate-50 cursor-pointer"
                >
                  Continue Exam
                </button>
                <button
                  type="button"
                  disabled={submittingExam}
                  onClick={() => void handleSubmitExam(false)}
                  className="inline-flex items-center gap-2 px-5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold cursor-pointer disabled:opacity-60"
                >
                  {submittingExam ? <Loader2 className="w-4 h-4 animate-spin" /> : <CheckCircle2 className="w-4 h-4" />}
                  <span>{submittingExam ? 'Grading...' : 'Confirm & Submit'}</span>
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    );
  }

  // ============================================================================
  // VIEW 3: POST-SUBMISSION CONFIRMATION -> CHECK MY RESULT & SCORE -> FULL SLIP
  // ============================================================================
  if (mode === 'result' && resultPayload) {
    const r = resultPayload.result;
    const minsSpent = Math.floor((r.time_spent_seconds || 0) / 60);
    const secsSpent = (r.time_spent_seconds || 0) % 60;

    if (!resultRevealed) {
      return (
        <div className="max-w-xl mx-auto py-8 sm:py-12">
          <div className="bg-white rounded-3xl border border-slate-200 shadow-lg p-7 sm:p-10 text-center space-y-6">
            <div className="w-16 h-16 rounded-2xl bg-emerald-50 border border-emerald-200 flex items-center justify-center mx-auto">
              <CheckCircle2 className="w-9 h-9 text-emerald-600" />
            </div>
            <div className="space-y-1.5">
              <p className="text-xs font-bold uppercase tracking-wider text-emerald-700">
                Exam Submitted &amp; Graded
              </p>
              <h1 className="text-2xl font-extrabold text-slate-900 tracking-tight">
                Well Done, {r.candidate_name}!
              </h1>
              <p className="text-sm text-slate-600">
                Your answers for <strong className="text-slate-900">{r.subject_name}</strong> ({r.class_level}) have been recorded and marked.
              </p>
            </div>

            <div className="grid grid-cols-2 gap-3 bg-slate-50 rounded-2xl p-4 border border-slate-200/80 text-xs tabular-nums">
              <div>
                <p className="text-slate-500">Questions Graded</p>
                <p className="text-base font-black text-slate-900 mt-0.5">{r.total_questions}</p>
              </div>
              <div>
                <p className="text-slate-500">Time Completed</p>
                <p className="text-base font-black text-slate-900 mt-0.5">
                  {minsSpent}m {String(secsSpent).padStart(2, '0')}s
                </p>
              </div>
            </div>

            <div className="space-y-2.5 pt-1">
              <button
                type="button"
                onClick={() => setResultRevealed(true)}
                className="w-full py-3.5 px-6 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-sm font-bold inline-flex items-center justify-center gap-2 transition cursor-pointer shadow-sm"
              >
                <Eye className="w-4 h-4" />
                <span>Check My Result &amp; Score</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setMode('hub');
                  setActiveSession(null);
                }}
                className="w-full py-2.5 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 text-xs font-semibold cursor-pointer"
              >
                Return to Open CBT Hub
              </button>
            </div>
          </div>
        </div>
      );
    }

    const wrongCount = resultPayload.review.filter((i) => !i.is_correct).length;
    const correctReviewCount = resultPayload.review.filter((i) => i.is_correct).length;
    const filteredReview = resultPayload.review.filter((item) => {
      if (reviewFilter === 'wrong') return !item.is_correct;
      if (reviewFilter === 'correct') return item.is_correct;
      return true;
    });

    return (
      <div className="space-y-6 pb-12">
        {/* Top Action Strip */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <button
            type="button"
            onClick={() => {
              setMode('hub');
              setActiveSession(null);
            }}
            className="inline-flex items-center gap-1.5 text-sm font-semibold text-slate-700 hover:text-slate-900 cursor-pointer"
          >
            <ChevronLeft className="w-4 h-4" />
            <span>Back to Open CBT Hub</span>
          </button>

          <div className="flex flex-wrap items-center gap-2">
            {r.certificate_code && (
              <button
                type="button"
                onClick={() => setShowCertificateModal(true)}
                className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold transition cursor-pointer whitespace-nowrap shrink-0"
              >
                <Award className="w-4 h-4 text-amber-400" />
                <span>View &amp; Print Certificate</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                setMode('hub');
                setActiveSession(null);
                setTimeout(() => builderSectionRef.current?.scrollIntoView({ behavior: 'smooth' }), 60);
              }}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold transition cursor-pointer whitespace-nowrap shrink-0"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              <span>Write Another CBT</span>
            </button>
          </div>
        </div>

        {/* Merit Reward & Score Hero Card */}
        <div className="bg-slate-900 text-white rounded-3xl p-6 sm:p-8 shadow-xl border border-slate-800 space-y-6">
          <div className="flex flex-col md:flex-row md:items-center justify-between gap-6">
            <div className="space-y-2">
              <div className="flex items-center gap-2 text-amber-400 text-xs font-bold uppercase tracking-wider">
                <Trophy className="w-4 h-4" />
                <span>{r.reward.badgeLabel}</span>
                <span>·</span>
                <span className="tabular-nums">+{r.xp_earned} XP</span>
              </div>
              <h1 className="text-2xl sm:text-3xl font-extrabold tracking-tight text-white">
                {r.candidate_name} — {r.subject_name}
              </h1>
              <p className="text-xs sm:text-sm text-slate-300">
                {r.class_level} · {r.curriculum_standard_label} · {r.difficulty_level}
                {r.is_free_sample ? ' · Free 5-Question Diagnostic' : ' · Official Paid CBT'}
              </p>
              <p className="text-sm text-slate-200 max-w-2xl leading-relaxed pt-1">
                {r.reward.encouragement}
              </p>
              {/* Stars */}
              <div className="flex items-center gap-1 pt-1">
                {[1, 2, 3, 4, 5].map((starIdx) => (
                  <Star
                    key={starIdx}
                    className={`w-5 h-5 ${
                      starIdx <= r.reward.stars ? 'text-amber-400 fill-amber-400' : 'text-slate-700'
                    }`}
                  />
                ))}
              </div>
            </div>

            <div className="bg-slate-800/90 border border-slate-700 rounded-2xl p-5 min-w-[210px] text-center space-y-1">
              <p className="text-[11px] font-semibold uppercase tracking-wider text-slate-400">Overall Score</p>
              <p className="text-4xl font-black text-emerald-400 tabular-nums">{r.percentage}%</p>
              <p className="text-xs font-bold text-white tabular-nums">
                {r.correct_count} / {r.total_questions} Correct · Grade {r.grade}
              </p>
              <p className="text-[11px] text-slate-300">{r.international_band}</p>
            </div>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 pt-4 border-t border-slate-800">
            <div className="bg-slate-800/60 rounded-xl p-3">
              <p className="text-[11px] text-slate-400">WAEC / National Grade</p>
              <p className="text-lg font-bold text-white">{r.grade}</p>
            </div>
            <div className="bg-slate-800/60 rounded-xl p-3">
              <p className="text-[11px] text-slate-400">Time Completed</p>
              <p className="text-lg font-bold text-white tabular-nums">
                {minsSpent}m {String(secsSpent).padStart(2, '0')}s
              </p>
            </div>
            <div className="bg-slate-800/60 rounded-xl p-3">
              <p className="text-[11px] text-slate-400">Accuracy</p>
              <p className="text-lg font-bold text-emerald-400 tabular-nums">
                {r.correct_count} right · {r.wrong_count} wrong
              </p>
            </div>
            <div className="bg-slate-800/60 rounded-xl p-3">
              <p className="text-[11px] text-slate-400">Certificate Status</p>
              <p className="text-sm font-bold text-white truncate">
                {r.certificate_code ? r.certificate_code : 'Upgrade to Paid Pass'}
              </p>
            </div>
          </div>
        </div>

        {/* Upgrade Banner if Taken as Free Sample */}
        {r.is_free_sample && (
          <div className="bg-emerald-50 border border-emerald-200 rounded-2xl p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div className="space-y-1">
              <h2 className="text-sm sm:text-base font-bold text-slate-900">
                Ready for the Full 20–30 Question Exam &amp; Verifiable Certificate?
              </h2>
              <p className="text-xs sm:text-sm text-slate-600">
                Get an instant Open CBT Pass via Bachs.io starting from ₦500 — includes full exam length, topic mastery report, and verifiable digital certificate.
              </p>
            </div>
            <button
              type="button"
              onClick={() => {
                setMode('hub');
                setTimeout(() => pricingSectionRef.current?.scrollIntoView({ behavior: 'smooth' }), 80);
              }}
              className="px-5 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs sm:text-sm font-bold transition cursor-pointer whitespace-nowrap shrink-0"
            >
              Get CBT Pass via Bachs.io
            </button>
          </div>
        )}

        {/* Topic Mastery Breakdown */}
        {r.topic_breakdown && r.topic_breakdown.length > 0 && (
          <div className="bg-white rounded-2xl border border-slate-200/90 p-5 sm:p-6 space-y-4">
            <div>
              <h2 className="text-base font-bold text-slate-900">Topic Mastery Breakdown</h2>
              <p className="text-xs text-slate-500">
                See exact curriculum topics mastered and where targeted revision will raise your score fastest.
              </p>
            </div>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {r.topic_breakdown.map((entry) => (
                <div key={entry.topic} className="space-y-1.5">
                  <div className="flex items-center justify-between text-xs font-semibold">
                    <span className="text-slate-800 truncate pr-2">{entry.topic}</span>
                    <span className="text-slate-600 tabular-nums shrink-0">
                      {entry.correct}/{entry.total} ({entry.accuracyPercent}%)
                    </span>
                  </div>
                  <div className="h-2.5 w-full bg-slate-100 rounded-full overflow-hidden">
                    <div
                      className={`h-full rounded-full ${
                        entry.masteryLevel === 'MASTERED'
                          ? 'bg-emerald-600'
                          : entry.masteryLevel === 'DEVELOPING'
                            ? 'bg-amber-500'
                            : 'bg-rose-500'
                      }`}
                      style={{ width: `${Math.max(4, entry.accuracyPercent)}%` }}
                    />
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Question-by-Question Answer Explanations with Filter Tabs */}
        <div className="bg-white rounded-2xl border border-slate-200/90 p-5 sm:p-6 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-base font-bold text-slate-900">Detailed Answer Review &amp; Explanations</h2>
              <p className="text-xs text-slate-500">
                Every question includes clear reasoning so the learner builds true mastery.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {showAllExplanations && (
                <div className="flex items-center gap-1 bg-slate-100 p-1 rounded-xl text-xs font-bold tabular-nums">
                  {(
                    [
                      { id: 'all', label: `All (${resultPayload.review.length})` },
                      { id: 'wrong', label: `Missed (${wrongCount})` },
                      { id: 'correct', label: `Correct (${correctReviewCount})` },
                    ] as const
                  ).map((f) => (
                    <button
                      key={f.id}
                      type="button"
                      onClick={() => setReviewFilter(f.id)}
                      className={`px-2.5 py-1 rounded-lg cursor-pointer transition ${
                        reviewFilter === f.id ? 'bg-slate-900 text-white' : 'text-slate-600 hover:text-slate-900'
                      }`}
                    >
                      {f.label}
                    </button>
                  ))}
                </div>
              )}
              <button
                type="button"
                onClick={() => setShowAllExplanations((v) => !v)}
                className="text-xs font-semibold text-emerald-700 hover:text-emerald-800 cursor-pointer whitespace-nowrap"
              >
                {showAllExplanations ? 'Collapse' : 'Show Explanations'}
              </button>
            </div>
          </div>

          {showAllExplanations && (
            filteredReview.length === 0 ? (
              <p className="text-xs text-slate-500 text-center py-6 bg-slate-50 rounded-xl border border-slate-200">
                {reviewFilter === 'wrong'
                  ? 'Perfect score! You did not miss any question.'
                  : 'No questions match this filter.'}
              </p>
            ) : (
            <div className="divide-y divide-slate-100">
              {filteredReview.map((item) => (
                <div key={item.question_id} className="py-4 space-y-2.5">
                  <div className="flex items-start justify-between gap-3">
                    <p className="text-sm font-semibold text-slate-900 leading-relaxed">
                      <span className="text-slate-500 mr-1.5 tabular-nums">Q{item.question_order}.</span>
                      {item.question_text}
                    </p>
                    <span
                      className={`text-xs font-bold shrink-0 ${
                        item.is_correct ? 'text-emerald-700' : 'text-rose-600'
                      }`}
                    >
                      {item.is_correct ? 'Correct' : 'Incorrect'}
                    </span>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs">
                    {(
                      [
                        ['A', item.option_a],
                        ['B', item.option_b],
                        ['C', item.option_c],
                        ['D', item.option_d],
                      ] as const
                    ).map(([key, label]) => {
                      const isCorrectOpt = item.correct_answer === key;
                      const isChosen = item.selected_answer === key;
                      return (
                        <div
                          key={key}
                          className={`px-3 py-2 rounded-lg border ${
                            isCorrectOpt
                              ? 'bg-emerald-50 border-emerald-300 text-emerald-900 font-semibold'
                              : isChosen && !isCorrectOpt
                                ? 'bg-rose-50 border-rose-300 text-rose-900'
                                : 'bg-slate-50/60 border-slate-200/80 text-slate-600'
                          }`}
                        >
                          <span className="font-bold mr-1.5">{key}.</span>
                          {label}
                          {isCorrectOpt ? ' ✓' : isChosen ? ' (Your Answer)' : ''}
                        </div>
                      );
                    })}
                  </div>

                  {item.explanation && (
                    <p className="text-xs text-slate-700 bg-slate-50 rounded-lg px-3.5 py-2.5 border border-slate-200/70 leading-relaxed">
                      <span className="font-bold text-slate-900">Explanation: </span>
                      {item.explanation}
                    </p>
                  )}
                </div>
              ))}
            </div>
            )
          )}
        </div>

        {/* Printable Verifiable Certificate Modal */}
        {showCertificateModal && r.certificate_code && (
          <div className="fixed inset-0 z-50 bg-slate-950/70 backdrop-blur-xs flex items-center justify-center p-4 overflow-y-auto">
            <div className="bg-white rounded-3xl max-w-2xl w-full p-6 sm:p-10 shadow-2xl border-4 border-double border-emerald-700 space-y-6 my-8">
              <div className="flex items-center justify-between print:hidden">
                <span className="text-xs font-semibold text-slate-500">Verifiable Digital Certificate</span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => window.print()}
                    className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold cursor-pointer"
                  >
                    <Printer className="w-3.5 h-3.5" />
                    <span>Print / Save PDF</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowCertificateModal(false)}
                    className="p-1.5 text-slate-400 hover:text-slate-700 cursor-pointer"
                  >
                    <X className="w-5 h-5" />
                  </button>
                </div>
              </div>

              <div className="text-center space-y-3 border-y border-slate-200 py-8">
                <p className="text-xs font-bold uppercase tracking-[0.2em] text-emerald-700">
                  BursarIQ Open CBT Assessment Hub
                </p>
                <h2 className="text-2xl sm:text-3xl font-extrabold text-slate-900 tracking-tight">
                  Certificate of Academic Achievement
                </h2>
                <p className="text-xs text-slate-500">This certifies that</p>
                <p className="text-2xl sm:text-3xl font-black text-emerald-800">{r.candidate_name}</p>
                <p className="text-sm text-slate-700 max-w-lg mx-auto leading-relaxed">
                  successfully completed the standardized Computer-Based Assessment in{' '}
                  <strong className="text-slate-900">{r.subject_name}</strong> ({r.class_level}) benchmarked to{' '}
                  <strong className="text-slate-900">{r.curriculum_standard_label}</strong>.
                </p>

                <div className="pt-4 grid grid-cols-3 gap-3 max-w-md mx-auto">
                  <div className="bg-slate-50 rounded-xl p-3 border border-slate-200">
                    <p className="text-[10px] uppercase text-slate-500 font-semibold">Score</p>
                    <p className="text-lg font-black text-slate-900 tabular-nums">{r.percentage}%</p>
                  </div>
                  <div className="bg-slate-50 rounded-xl p-3 border border-slate-200">
                    <p className="text-[10px] uppercase text-slate-500 font-semibold">Grade</p>
                    <p className="text-lg font-black text-emerald-700">{r.grade}</p>
                  </div>
                  <div className="bg-slate-50 rounded-xl p-3 border border-slate-200">
                    <p className="text-[10px] uppercase text-slate-500 font-semibold">Honour</p>
                    <p className="text-xs font-bold text-amber-700 mt-1">{r.reward.badgeLabel}</p>
                  </div>
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500">
                <span>
                  Verification Code: <strong className="font-mono text-slate-900">{r.certificate_code}</strong>
                </span>
                <span>Issued: {new Date(r.submitted_at).toLocaleDateString('en-NG', { dateStyle: 'medium' })}</span>
              </div>
            </div>
          </div>
        )}
      </div>
    );
  }

  // ============================================================================
  // VIEW 1: OPEN PUBLIC CBT HUB LANDING, CONFIGURATOR & BACHS.IO CHECKOUT
  // ============================================================================
  return (
    <div className="space-y-10 pb-14">
      {/* Subtle Top Context Bar distinguishing Open CBT from School Portal */}
      <div className="flex flex-wrap items-center justify-between gap-3 pb-3 border-b border-slate-200/80">
        <div className="flex items-center gap-2 text-xs text-slate-600">
          <Globe className="w-4 h-4 text-emerald-600 shrink-0" />
          <span className="font-semibold text-slate-900">BursarIQ Open CBT</span>
          <span>·</span>
          <span>Independent Public Assessments (No School Login Required)</span>
        </div>
        <div className="flex items-center gap-3">
          <button
            type="button"
            onClick={() => {
              setVerifierOpen(true);
              setVerifyError(null);
              setVerifiedCert(null);
            }}
            className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-700 hover:text-emerald-700 transition cursor-pointer whitespace-nowrap shrink-0"
          >
            <ShieldCheck className="w-4 h-4 text-emerald-600" />
            <span>Verify Certificate</span>
          </button>
          <span className="text-slate-300">|</span>
          <button
            type="button"
            onClick={onBackToSchoolPortal}
            className="text-xs font-semibold text-slate-600 hover:text-slate-900 transition cursor-pointer whitespace-nowrap shrink-0"
          >
            School Portal Login →
          </button>
        </div>
      </div>

      {/* Payment Verification Status Banner */}
      {verifyingOrderNotice && (
        <div className="bg-slate-900 text-white rounded-2xl px-5 py-4 flex items-center gap-3 text-sm font-medium">
          <Loader2 className="w-5 h-5 animate-spin text-emerald-400 shrink-0" />
          <span>{verifyingOrderNotice}</span>
        </div>
      )}

      {passFeedback && (
        <div
          className={`rounded-2xl px-5 py-4 border flex flex-wrap items-center justify-between gap-3 text-sm ${
            passFeedback.type === 'success'
              ? 'bg-emerald-50 border-emerald-200 text-emerald-950'
              : 'bg-rose-50 border-rose-200 text-rose-900'
          }`}
        >
          <div className="flex items-center gap-2.5">
            {passFeedback.type === 'success' ? (
              <CheckCircle2 className="w-5 h-5 text-emerald-600 shrink-0" />
            ) : (
              <AlertCircle className="w-5 h-5 text-rose-600 shrink-0" />
            )}
            <span className="font-medium">{passFeedback.text}</span>
          </div>
          {activePass && passFeedback.type === 'success' && (
            <button
              type="button"
              onClick={() => handleCopyPassCode(activePass.pass_code)}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-white border border-emerald-300 text-emerald-800 text-xs font-bold cursor-pointer whitespace-nowrap shrink-0"
            >
              {copiedPassCode ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
              <span className="font-mono">{activePass.pass_code}</span>
            </button>
          )}
        </div>
      )}

      {/* Editorial Split Hero */}
      <section className="grid grid-cols-1 lg:grid-cols-12 gap-8 items-center">
        <div className="lg:col-span-6 space-y-5">
          <p className="text-xs font-bold uppercase tracking-[0.14em] text-emerald-700">
            Lower Primary (Ages 5–8) to Senior Secondary (Ages 14–18)
          </p>
          <h1 className="text-3xl sm:text-5xl font-extrabold text-slate-900 tracking-tight leading-[1.1]">
            Write National &amp; International Standard CBT Exams — No School Login Required.
          </h1>
          <p className="text-sm sm:text-base text-slate-600 leading-relaxed">
            Built for independent students, home-schooled learners, and parents preparing for NCEE, BECE, WAEC, NECO, Cambridge Checkpoint, IGCSE, or US SAT benchmarks. Pick your class and standard, write a timed CBT instantly, earn Merit rewards, and receive detailed answer explanations.
          </p>

          <div className="flex flex-wrap items-center gap-3 pt-1">
            <button
              type="button"
              onClick={() => builderSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })}
              className="px-5 py-3 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-sm font-bold shadow-md shadow-emerald-950/15 transition cursor-pointer inline-flex items-center gap-2 whitespace-nowrap shrink-0"
            >
              <Sparkles className="w-4 h-4" />
              <span>Start Free 5-Q Diagnostic</span>
            </button>
            <button
              type="button"
              onClick={() => pricingSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })}
              className="px-5 py-3 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-sm font-bold transition cursor-pointer inline-flex items-center gap-2 whitespace-nowrap shrink-0"
            >
              <CreditCard className="w-4 h-4 text-emerald-400" />
              <span>Buy Full CBT Pass · Bachs.io</span>
            </button>
          </div>

          <div className="pt-2 flex flex-wrap items-center gap-x-5 gap-y-2 text-xs font-medium text-slate-500">
            <span>NERDC · WAEC · NECO · BECE</span>
            <span>·</span>
            <span>Cambridge Primary &amp; IGCSE</span>
            <span>·</span>
            <span>US Common Core &amp; SAT</span>
          </div>
        </div>

        <div className="lg:col-span-6">
          <div className="relative rounded-3xl overflow-hidden border border-slate-200/90 shadow-xl bg-slate-900 aspect-16/10">
            {!heroImgFailed ? (
              <img
                src={openCbtHeroImg}
                alt="Independent student completing a standardized computer-based assessment"
                decoding="async"
                onError={() => setHeroImgFailed(true)}
                className="w-full h-full object-cover"
              />
            ) : (
              <div className="w-full h-full bg-gradient-to-br from-slate-900 via-emerald-950 to-slate-900 flex flex-col items-center justify-center p-8 text-center text-white">
                <GraduationCap className="w-12 h-12 text-emerald-400 mb-3" />
                <p className="text-lg font-bold">Standardized Open CBT Hub</p>
                <p className="text-xs text-slate-300 mt-1">Ages 5–18 · Instant Grading · Verifiable Certificates</p>
              </div>
            )}
            <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-slate-950/90 via-slate-950/50 to-transparent p-5 text-white">
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <span className="font-semibold text-emerald-300">Fresh Curriculum-Aligned Questions Every Sitting</span>
                <span className="text-slate-300">Powered by Bachs.io Checkout</span>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* Catalog Load Error */}
      {catalogError && (
        <div className="bg-rose-50 border border-rose-200 rounded-2xl p-4 text-sm text-rose-800 flex items-center gap-2">
          <AlertCircle className="w-4 h-4 shrink-0" />
          <span>{catalogError}</span>
        </div>
      )}

      {/* Interactive Assessment Studio */}
      <section
        ref={builderSectionRef}
        className="bg-white rounded-3xl border border-slate-200/90 shadow-xs p-5 sm:p-8 space-y-6 scroll-mt-24"
      >
        <div className="flex flex-wrap items-end justify-between gap-4 pb-4 border-b border-slate-100">
          <div>
            <p className="text-xs font-bold uppercase tracking-wider text-emerald-700">Step 1 · Configure Your Exam</p>
            <h2 className="text-xl sm:text-2xl font-extrabold text-slate-900 mt-0.5">
              Interactive Standard CBT Assessment Studio
            </h2>
          </div>
          <p className="text-xs text-slate-500">
            Questions are automatically calibrated to the learner&apos;s stage, age band, and curriculum standard.
          </p>
        </div>

        {loadingCatalog ? (
          <div className="py-12 flex items-center justify-center gap-3 text-slate-500 text-sm">
            <Loader2 className="w-5 h-5 animate-spin text-emerald-600" />
            <span>Loading national &amp; international curriculum catalog...</span>
          </div>
        ) : (
          <div className="space-y-6">
            {/* Stage Selector Cards */}
            <div className="space-y-2">
              <label className="text-xs font-bold uppercase tracking-wider text-slate-500">
                Select Education Stage &amp; Age Band
              </label>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                {(catalog?.stages || []).map((st) => {
                  const selected = st.id === stageId;
                  return (
                    <button
                      key={st.id}
                      type="button"
                      onClick={() => setStageId(st.id)}
                      className={`text-left p-4 rounded-2xl border transition cursor-pointer space-y-1 ${
                        selected
                          ? 'bg-slate-900 text-white border-slate-900 shadow-md'
                          : 'bg-slate-50/70 hover:bg-slate-100/80 text-slate-900 border-slate-200'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-sm font-bold">{st.shortLabel}</span>
                        <span
                          className={`text-[11px] font-semibold tabular-nums ${
                            selected ? 'text-emerald-300' : 'text-slate-500'
                          }`}
                        >
                          {st.ageRange}
                        </span>
                      </div>
                      <p className={`text-xs leading-snug ${selected ? 'text-slate-300' : 'text-slate-500'}`}>
                        {st.nationalBenchmark}
                      </p>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Candidate + Class + Subject + Standard Grid */}
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
              <div className="space-y-1.5">
                <label className="text-xs font-semibold text-slate-700">Student / Candidate Full Name *</label>
                <input
                  type="text"
                  value={candidateName}
                  onChange={(e) => setCandidateName(e.target.value)}
                  placeholder="e.g. Chidinma Okafor"
                  className="w-full px-3.5 py-2.5 rounded-xl border border-slate-200 text-sm text-slate-900 focus:outline-hidden focus:border-emerald-600"
                />
              </div>

              <div className="space-y-1.5">
                <label className="text-xs font-semibold text-slate-700">Candidate Age (Optional, 5–25)</label>
                <input
                  type="number"
                  min={5}
                  max={25}
                  value={candidateAge}
                  onChange={(e) => setCandidateAge(e.target.value)}
                  placeholder={selectedStage?.ageRange || 'e.g. 12'}
                  className="w-full px-3.5 py-2.5 rounded-xl border border-slate-200 text-sm text-slate-900 focus:outline-hidden focus:border-emerald-600 tabular-nums"
                />
              </div>

              <div className="space-y-1.5">
                <label className="text-xs font-semibold text-slate-700">Class / Grade Level</label>
                <select
                  value={classLevel}
                  onChange={(e) => setClassLevel(e.target.value)}
                  className="w-full px-3.5 py-2.5 rounded-xl border border-slate-200 text-sm text-slate-900 bg-white focus:outline-hidden focus:border-emerald-600"
                >
                  {(selectedStage?.classLevels || []).map((cl) => (
                    <option key={cl.id} value={cl.label}>
                      {cl.label} ({cl.ageBand})
                    </option>
                  ))}
                </select>
              </div>

              <div className="space-y-1.5">
                <label className="text-xs font-semibold text-slate-700">Subject</label>
                <select
                  value={subjectName}
                  onChange={(e) => {
                    setSubjectName(e.target.value);
                    setCustomSubject('');
                  }}
                  className="w-full px-3.5 py-2.5 rounded-xl border border-slate-200 text-sm text-slate-900 bg-white focus:outline-hidden focus:border-emerald-600"
                >
                  {(selectedStage?.subjects || []).map((subj) => (
                    <option key={subj} value={subj}>
                      {subj}
                    </option>
                  ))}
                </select>
              </div>

              <div className="space-y-1.5">
                <label className="text-xs font-semibold text-slate-700">Curriculum Standard</label>
                <select
                  value={standardId}
                  onChange={(e) => setStandardId(e.target.value)}
                  className="w-full px-3.5 py-2.5 rounded-xl border border-slate-200 text-sm text-slate-900 bg-white focus:outline-hidden focus:border-emerald-600"
                >
                  {(catalog?.standards || []).map((std) => (
                    <option key={std.id} value={std.id}>
                      {std.label}
                    </option>
                  ))}
                </select>
              </div>

              <div className="space-y-1.5">
                <label className="text-xs font-semibold text-slate-700">Difficulty Calibration</label>
                <div className="grid grid-cols-3 gap-1.5">
                  {(['FOUNDATIONAL', 'STANDARD', 'HONORS'] as const).map((lvl) => (
                    <button
                      key={lvl}
                      type="button"
                      onClick={() => setDifficulty(lvl)}
                      className={`py-2.5 rounded-xl text-xs font-bold border transition cursor-pointer ${
                        difficulty === lvl
                          ? 'bg-emerald-600 text-white border-emerald-600'
                          : 'bg-white text-slate-600 border-slate-200 hover:bg-slate-50'
                      }`}
                    >
                      {lvl === 'FOUNDATIONAL' ? 'Basic' : lvl === 'STANDARD' ? 'Standard' : 'Honors'}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            {/* Optional Custom Subject & Topic Focus */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div className="space-y-1.5">
                <label className="text-xs font-semibold text-slate-700">Or Type Another Subject (Optional)</label>
                <input
                  type="text"
                  value={customSubject}
                  onChange={(e) => setCustomSubject(e.target.value)}
                  placeholder="Leave blank to use selected subject above"
                  className="w-full px-3.5 py-2.5 rounded-xl border border-slate-200 text-sm text-slate-900 focus:outline-hidden focus:border-emerald-600"
                />
              </div>
              <div className="space-y-1.5">
                <label className="text-xs font-semibold text-slate-700">Specific Topic Focus (Optional)</label>
                <input
                  type="text"
                  value={topicFocus}
                  onChange={(e) => setTopicFocus(e.target.value)}
                  placeholder="e.g. Fractions & Decimals, Photosynthesis, Quadratic Equations"
                  className="w-full px-3.5 py-2.5 rounded-xl border border-slate-200 text-sm text-slate-900 focus:outline-hidden focus:border-emerald-600"
                />
              </div>
            </div>

            {selectedStandard && (
              <p className="text-xs text-slate-500">
                <span className="font-semibold text-slate-700">{selectedStandard.label}:</span>{' '}
                {selectedStandard.description} ({selectedStandard.authorityLine})
              </p>
            )}

            {launchError && (
              <div className="bg-rose-50 border border-rose-200 text-rose-800 rounded-xl px-4 py-3 text-xs sm:text-sm flex items-center gap-2">
                <AlertCircle className="w-4 h-4 shrink-0" />
                <span>{launchError}</span>
              </div>
            )}

            {/* Launch Bar: Free Diagnostic OR Existing Paid Pass */}
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-4 pt-2">
              {/* Path A: Free 5-Question Diagnostic */}
              <div className="lg:col-span-5 bg-slate-50 rounded-2xl border border-slate-200/90 p-5 flex flex-col justify-between gap-4">
                <div className="space-y-1">
                  <h3 className="text-sm font-bold text-slate-900">Try Free 5-Question Diagnostic</h3>
                  <p className="text-xs text-slate-600 leading-relaxed">
                    Experience live curriculum-calibrated questions, instant grading, Merit rewards, and full answer explanations — zero payment needed.
                  </p>
                </div>
                <button
                  type="button"
                  disabled={startingExamMode !== null}
                  onClick={() => void handleStartExam(true)}
                  className="w-full py-2.5 px-4 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs sm:text-sm font-bold transition cursor-pointer inline-flex items-center justify-center gap-2 disabled:opacity-60"
                >
                  {startingExamMode === 'free' ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" />
                      <span>Generating Standard Questions...</span>
                    </>
                  ) : (
                    <>
                      <BookOpen className="w-4 h-4 text-emerald-400" />
                      <span>Launch Free 5-Q Diagnostic</span>
                    </>
                  )}
                </button>
              </div>

              {/* Path B: Paid Pass Code Launcher */}
              <div className="lg:col-span-7 bg-emerald-50/60 rounded-2xl border border-emerald-200 p-5 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <h3 className="text-sm font-bold text-slate-900">Already Have a Bachs.io CBT Pass Code?</h3>
                    <p className="text-xs text-slate-600">
                      Enter your <span className="font-mono font-semibold text-slate-800">BIQ-CBT-XXXXXX</span> code to start a full exam with a verifiable certificate.
                    </p>
                  </div>
                  {activePass && !activePass.is_expired && activePass.credits_remaining > 0 && (
                    <span className="text-xs font-bold text-emerald-800 tabular-nums">
                      {activePass.credits_remaining} credit(s) left
                    </span>
                  )}
                </div>

                <form onSubmit={handleLookupPass} className="flex flex-col sm:flex-row gap-2">
                  <div className="relative flex-1">
                    <KeyRound className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                    <input
                      type="text"
                      value={passCodeInput}
                      onChange={(e) => setPassCodeInput(e.target.value.toUpperCase())}
                      placeholder="BIQ-CBT-XXXXXX"
                      className="w-full pl-9 pr-3 py-2.5 rounded-xl border border-slate-300 bg-white font-mono text-sm text-slate-900 uppercase focus:outline-hidden focus:border-emerald-600"
                    />
                  </div>
                  <button
                    type="submit"
                    disabled={passLookupLoading}
                    className="px-4 py-2.5 rounded-xl border border-slate-300 bg-white hover:bg-slate-50 text-slate-800 text-xs font-bold transition cursor-pointer whitespace-nowrap shrink-0"
                  >
                    {passLookupLoading ? 'Checking...' : 'Check Pass'}
                  </button>
                  <button
                    type="button"
                    disabled={startingExamMode !== null}
                    onClick={() => void handleStartExam(false)}
                    className="px-5 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs sm:text-sm font-bold transition cursor-pointer inline-flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 disabled:opacity-60"
                  >
                    {startingExamMode === 'paid' ? (
                      <>
                        <Loader2 className="w-4 h-4 animate-spin" />
                        <span>Preparing Exam...</span>
                      </>
                    ) : (
                      <>
                        <span>Start Full CBT</span>
                        <ArrowRight className="w-4 h-4" />
                      </>
                    )}
                  </button>
                </form>

                {activePass?.recent_exams && activePass.recent_exams.length > 0 && (
                  <div className="pt-2 border-t border-emerald-200/70">
                    <p className="text-[11px] font-semibold text-slate-600 mb-1.5">Recent sittings on this pass:</p>
                    <div className="flex flex-wrap gap-2">
                      {activePass.recent_exams.slice(0, 3).map((ex) => (
                        <span key={ex.id} className="text-[11px] text-slate-700 bg-white px-2.5 py-1 rounded-lg border border-emerald-200">
                          {ex.subject_name}: <strong>{ex.percentage ?? 0}%</strong> ({ex.grade || '—'})
                        </span>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            </div>
          </div>
        )}
      </section>

      {/* Bachs.io Monetized CBT Pass Packages */}
      <section ref={pricingSectionRef} className="space-y-6 scroll-mt-24">
        <div className="flex flex-wrap items-end justify-between gap-4">
          <div>
            <p className="text-xs font-bold uppercase tracking-wider text-emerald-700">
              Step 2 · Full Standard CBT Passes (Powered by Bachs.io)
            </p>
            <h2 className="text-2xl font-extrabold text-slate-900 mt-0.5">
              Unlock Full-Length Exams, Merit Rewards &amp; Verifiable Certificates
            </h2>
          </div>
          <p className="text-xs text-slate-500">
            Instant Pass Code issued immediately after Bachs.io checkout confirmation.
          </p>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-5">
          {(catalog?.packages || []).map((pkg) => (
            <div
              key={pkg.code}
              className={`rounded-3xl p-6 flex flex-col justify-between gap-5 border transition ${
                pkg.popular
                  ? 'bg-slate-900 text-white border-slate-900 shadow-xl'
                  : 'bg-white text-slate-900 border-slate-200/90 shadow-xs'
              }`}
            >
              <div className="space-y-4">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <h3 className="text-lg font-extrabold">{pkg.name}</h3>
                    <p className={`text-xs mt-0.5 ${pkg.popular ? 'text-slate-300' : 'text-slate-500'}`}>
                      {pkg.audience}
                    </p>
                  </div>
                  {pkg.popular && (
                    <span className="text-[11px] font-bold uppercase tracking-wider text-emerald-400 shrink-0">
                      Most Popular
                    </span>
                  )}
                </div>

                <div>
                  <span className="text-3xl font-black tabular-nums">{formatNaira(pkg.priceNaira)}</span>
                  <span className={`text-xs ml-2 ${pkg.popular ? 'text-slate-400' : 'text-slate-500'}`}>
                    {pkg.credits} exam{pkg.credits > 1 ? 's' : ''} · {pkg.questionsPerExam} Qs/exam · {pkg.validityDays}d validity
                  </span>
                </div>

                <ul className="space-y-2.5 text-xs">
                  {pkg.highlights.map((h) => (
                    <li key={h} className="flex items-start gap-2">
                      <CheckCircle2
                        className={`w-4 h-4 shrink-0 mt-0.5 ${pkg.popular ? 'text-emerald-400' : 'text-emerald-600'}`}
                      />
                      <span className={pkg.popular ? 'text-slate-200' : 'text-slate-600'}>{h}</span>
                    </li>
                  ))}
                </ul>
              </div>

              <button
                type="button"
                onClick={() => {
                  setCheckoutPackage(pkg);
                  setCheckoutName(candidateName);
                  setCheckoutError(null);
                }}
                className={`w-full py-3 rounded-xl text-xs sm:text-sm font-bold transition cursor-pointer inline-flex items-center justify-center gap-2 ${
                  pkg.popular
                    ? 'bg-emerald-500 hover:bg-emerald-400 text-slate-950'
                    : 'bg-slate-900 hover:bg-slate-800 text-white'
                }`}
              >
                <Ticket className="w-4 h-4" />
                <span>Pay {formatNaira(pkg.priceNaira)} with Bachs.io</span>
              </button>
            </div>
          ))}
        </div>
      </section>

      {/* Dual-Track Clarification Card */}
      <section className="bg-slate-900 text-white rounded-3xl p-6 sm:p-8 flex flex-col md:flex-row md:items-center justify-between gap-6">
        <div className="space-y-1.5 max-w-2xl">
          <p className="text-xs font-bold uppercase tracking-wider text-emerald-400">
            Are you a School Proprietor, Principal, or Enrolled Student?
          </p>
          <h3 className="text-lg sm:text-xl font-extrabold">
            Schools get Automated AI CBT synced straight into Termly Report Cards.
          </h3>
          <p className="text-xs sm:text-sm text-slate-300 leading-relaxed">
            Inside your private school portal, admins and teachers generate national &amp; international CBT exams in 1 click, control questions &amp; grading, award school honor roll badges, and sync CBT scores automatically into official student results.
          </p>
        </div>
        <button
          type="button"
          onClick={onBackToSchoolPortal}
          className="px-5 py-3 rounded-xl bg-white hover:bg-slate-100 text-slate-900 text-xs sm:text-sm font-extrabold transition cursor-pointer whitespace-nowrap shrink-0"
        >
          Go to School Portal
        </button>
      </section>

      {/* Bachs.io Checkout Modal */}
      {checkoutPackage && (
        <div className="fixed inset-0 z-50 bg-slate-950/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-3xl max-w-md w-full p-6 shadow-2xl border border-slate-200 space-y-5">
            <div className="flex items-start justify-between gap-3">
              <div>
                <p className="text-xs font-bold uppercase tracking-wider text-emerald-700">Secure Bachs.io Checkout</p>
                <h3 className="text-lg font-extrabold text-slate-900 mt-0.5">{checkoutPackage.name}</h3>
                <p className="text-xs text-slate-500 mt-0.5 tabular-nums">
                  {formatNaira(checkoutPackage.priceNaira)} · {checkoutPackage.credits} exam credit(s) ·{' '}
                  {checkoutPackage.questionsPerExam} questions each
                </p>
              </div>
              <button
                type="button"
                onClick={() => setCheckoutPackage(null)}
                className="p-1 text-slate-400 hover:text-slate-700 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {checkoutError && (
              <div className="bg-rose-50 border border-rose-200 text-rose-800 rounded-xl px-3.5 py-2.5 text-xs flex items-center gap-2">
                <AlertCircle className="w-4 h-4 shrink-0" />
                <span>{checkoutError}</span>
              </div>
            )}

            <form onSubmit={handleInitializeCheckout} className="space-y-3.5">
              <div className="space-y-1">
                <label className="text-xs font-semibold text-slate-700">Candidate Full Name *</label>
                <input
                  type="text"
                  required
                  value={checkoutName}
                  onChange={(e) => setCheckoutName(e.target.value)}
                  placeholder="Student's full name for certificate"
                  className="w-full px-3.5 py-2.5 rounded-xl border border-slate-200 text-sm focus:outline-hidden focus:border-emerald-600"
                />
              </div>
              <div className="space-y-1">
                <label className="text-xs font-semibold text-slate-700">Email Address (for Pass Code &amp; Receipt) *</label>
                <input
                  type="email"
                  required
                  value={checkoutEmail}
                  onChange={(e) => setCheckoutEmail(e.target.value)}
                  placeholder="parent@example.com"
                  className="w-full px-3.5 py-2.5 rounded-xl border border-slate-200 text-sm focus:outline-hidden focus:border-emerald-600"
                />
              </div>
              <div className="space-y-1">
                <label className="text-xs font-semibold text-slate-700">Phone Number (Optional)</label>
                <input
                  type="tel"
                  value={checkoutPhone}
                  onChange={(e) => setCheckoutPhone(e.target.value)}
                  placeholder="080..."
                  className="w-full px-3.5 py-2.5 rounded-xl border border-slate-200 text-sm focus:outline-hidden focus:border-emerald-600"
                />
              </div>

              <div className="pt-2 flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setCheckoutPackage(null)}
                  className="px-4 py-2.5 rounded-xl border border-slate-200 text-slate-700 text-xs font-semibold hover:bg-slate-50 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={checkoutBusy}
                  className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold transition cursor-pointer disabled:opacity-60"
                >
                  {checkoutBusy ? <Loader2 className="w-4 h-4 animate-spin" /> : <CreditCard className="w-4 h-4" />}
                  <span>{checkoutBusy ? 'Connecting to Bachs.io...' : `Proceed · ${formatNaira(checkoutPackage.priceNaira)}`}</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Public Certificate Verifier Modal */}
      {verifierOpen && (
        <div className="fixed inset-0 z-50 bg-slate-950/60 backdrop-blur-xs flex items-center justify-center p-4">
          <div className="bg-white rounded-3xl max-w-lg w-full p-6 shadow-2xl border border-slate-200 space-y-4">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h3 className="text-lg font-extrabold text-slate-900">Verify Open CBT Certificate</h3>
                <p className="text-xs text-slate-500 mt-0.5">
                  Confirm the authenticity of any BursarIQ Open CBT Achievement Certificate.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setVerifierOpen(false)}
                className="p-1 text-slate-400 hover:text-slate-700 cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleVerifyCertificate} className="flex gap-2">
              <input
                type="text"
                value={verifyCodeInput}
                onChange={(e) => setVerifyCodeInput(e.target.value.toUpperCase())}
                placeholder="CERT-BIQ-OPEN-XXXXXXXX"
                className="flex-1 px-3.5 py-2.5 rounded-xl border border-slate-200 font-mono text-sm uppercase focus:outline-hidden focus:border-emerald-600"
              />
              <button
                type="submit"
                disabled={verifyBusy}
                className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold cursor-pointer whitespace-nowrap shrink-0"
              >
                {verifyBusy ? <Loader2 className="w-4 h-4 animate-spin" /> : <Search className="w-4 h-4" />}
                <span>Verify</span>
              </button>
            </form>

            {verifyError && (
              <div className="bg-rose-50 border border-rose-200 text-rose-800 rounded-xl px-3.5 py-2.5 text-xs flex items-center gap-2">
                <AlertCircle className="w-4 h-4 shrink-0" />
                <span>{verifyError}</span>
              </div>
            )}

            {verifiedCert && (
              <div className="bg-emerald-50 border border-emerald-200 rounded-2xl p-4 space-y-2.5">
                <div className="flex items-center gap-2 text-emerald-800 text-xs font-bold">
                  <ShieldCheck className="w-4 h-4 text-emerald-600" />
                  <span>Authentic Certificate Verified · {verifiedCert.certificate_code}</span>
                </div>
                <div className="grid grid-cols-2 gap-2 text-xs">
                  <div>
                    <p className="text-slate-500">Candidate</p>
                    <p className="font-bold text-slate-900">{verifiedCert.candidate_name}</p>
                  </div>
                  <div>
                    <p className="text-slate-500">Subject &amp; Level</p>
                    <p className="font-bold text-slate-900">
                      {verifiedCert.subject_name} ({verifiedCert.class_level})
                    </p>
                  </div>
                  <div>
                    <p className="text-slate-500">Score &amp; Grade</p>
                    <p className="font-bold text-emerald-800 tabular-nums">
                      {verifiedCert.percentage}% · {verifiedCert.grade} ({verifiedCert.international_band})
                    </p>
                  </div>
                  <div>
                    <p className="text-slate-500">Honour Tier</p>
                    <p className="font-bold text-amber-800">{verifiedCert.reward_badge_label}</p>
                  </div>
                </div>
                <p className="text-[11px] text-slate-500 pt-1 border-t border-emerald-200/70">
                  {verifiedCert.issuer} · Issued{' '}
                  {new Date(verifiedCert.submitted_at).toLocaleDateString('en-NG', { dateStyle: 'medium' })}
                </p>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
