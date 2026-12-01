import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  ArrowLeft,
  ArrowUpRight,
  Award,
  BarChart3,
  BookOpen,
  Calculator,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ChevronUp,
  Clock,
  Download,
  Edit2,
  Eye,
  FileSpreadsheet,
  Flag,
  KeyRound,
  Loader2,
  MonitorCheck,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  Save,
  Search,
  Send,
  SlidersHorizontal,
  Sparkles,
  Star,
  Strikethrough,
  Trash2,
  Trophy,
  Upload,
  X,
} from 'lucide-react';
import { api } from '../../services/api.js';
import { useAuth } from '../../context/AuthContext.js';
import {
  CbtCurriculumStandardSpec,
  CbtEducationStageSpec,
  CbtExamItem,
  CbtExamMode,
  CbtExamResultsResponse,
  CbtLeaderboardEntry,
  CbtQuestionItem,
  CbtQuestionType,
  CbtReviewItem,
  ClassItem,
  ExaminationItem,
  Student,
  SubjectItem,
} from '../../types/index.js';
import { compressImageFileToDataUrl } from '../../utils/imageUpload.js';
import { CbtCalculatorWidget } from './CbtCalculatorWidget.js';

interface SchoolCBTManagerViewProps {
  isAdminOverride?: boolean;
}

const EXAM_MODE_LABELS: Record<CbtExamMode, string> = {
  TERM_EXAM: 'Term Examination',
  CA_TEST: 'Continuous Assessment (CA)',
  MOCK: 'Mock Exam (WAEC / JAMB)',
  PRACTICE: 'Practice Drill',
  ENTRANCE: 'Entrance CBT',
};

const QUICK_QUESTION_PRESETS = [
  { count: 5, duration: 10 },
  { count: 10, duration: 15 },
  { count: 15, duration: 25 },
  { count: 20, duration: 30 },
  { count: 30, duration: 45 },
];

const FALLBACK_STAGES = [
  {
    id: 'LOWER_PRIMARY',
    label: 'Lower Primary (Primary 1–3)',
    ageRange: 'Ages 5–8',
    recommendedQuestions: 10,
    recommendedDurationMinutes: 15,
    subjects: ['Mathematics', 'English Language', 'Basic Science', 'Quantitative Reasoning', 'Verbal Reasoning'],
  },
  {
    id: 'UPPER_PRIMARY',
    label: 'Upper Primary (Primary 4–6)',
    ageRange: 'Ages 9–11',
    recommendedQuestions: 15,
    recommendedDurationMinutes: 20,
    subjects: ['Mathematics', 'English Language', 'Basic Science & Technology', 'Social Studies', 'Quantitative Reasoning'],
  },
  {
    id: 'JUNIOR_SECONDARY',
    label: 'Junior Secondary (JSS 1–3)',
    ageRange: 'Ages 11–14',
    recommendedQuestions: 15,
    recommendedDurationMinutes: 25,
    subjects: ['Mathematics', 'English Language', 'Basic Science', 'Business Studies', 'Civic Education', 'Computer Studies'],
  },
  {
    id: 'SENIOR_SECONDARY',
    label: 'Senior Secondary (SSS 1–3)',
    ageRange: 'Ages 14–18',
    recommendedQuestions: 20,
    recommendedDurationMinutes: 30,
    subjects: ['Mathematics', 'English Language', 'Physics', 'Chemistry', 'Biology', 'Economics', 'Government', 'Literature-in-English'],
  },
];

const FALLBACK_STANDARDS = [
  { id: 'BLENDED_GLOBAL', label: 'National + International Excellence (Recommended)', shortLabel: 'National + International' },
  { id: 'NERDC_NATIONAL', label: 'Nigerian National (NERDC / WAEC / NECO / BECE)', shortLabel: 'NERDC / WAEC / BECE' },
  { id: 'CAMBRIDGE_INTERNATIONAL', label: 'Cambridge International (Primary / IGCSE)', shortLabel: 'Cambridge International' },
  { id: 'COMMON_CORE_US', label: 'US Common Core & NGSS / SAT', shortLabel: 'US Common Core / SAT' },
];

const SAMPLE_BULK_QUESTIONS = `1. Which city is the Federal Capital Territory of Nigeria?
A. Lagos
B. Abuja
C. Port Harcourt
D. Kano
Answer: B
Explanation: Abuja became Nigeria's Federal Capital Territory in December 1991.
Marks: 2

2. Solve for x: 3x + 6 = 21
A. 3
B. 4
C. 5
D. 7
Answer: C
Explanation: Subtract 6 from both sides (3x = 15), then divide by 3 (x = 5).
Marks: 2

3. Photosynthesis takes place primarily in the chloroplasts of plant leaves.
Answer: TRUE
Marks: 1`;

function formatSeconds(sec: number): string {
  const s = Math.max(0, Math.floor(sec || 0));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${m}m ${String(r).padStart(2, '0')}s`;
}

function computePreviewGrade(pct: number): string {
  if (pct >= 75) return 'A1';
  if (pct >= 70) return 'B2';
  if (pct >= 65) return 'B3';
  if (pct >= 60) return 'C4';
  if (pct >= 55) return 'C5';
  if (pct >= 50) return 'C6';
  if (pct >= 45) return 'D7';
  if (pct >= 40) return 'E8';
  return 'F9';
}

export const SchoolCBTManagerView: React.FC<SchoolCBTManagerViewProps> = ({ isAdminOverride }) => {
  const { activeRole, isSuperAdmin } = useAuth();
  const isAdmin =
    isAdminOverride ??
    Boolean(isSuperAdmin || ['SCHOOL_OWNER', 'SCHOOL_ADMIN'].includes(activeRole?.role_name || ''));

  const [exams, setExams] = useState<CbtExamItem[]>([]);
  const [classes, setClasses] = useState<ClassItem[]>([]);
  const [subjects, setSubjects] = useState<SubjectItem[]>([]);
  const [reportExams, setReportExams] = useState<ExaminationItem[]>([]);
  const [students, setStudents] = useState<Student[]>([]);
  const [curriculumStandards, setCurriculumStandards] = useState<CbtCurriculumStandardSpec[]>([]);
  const [educationStages, setEducationStages] = useState<CbtEducationStageSpec[]>([]);
  const [classStageHints, setClassStageHints] = useState<
    Array<{ class_id: string; class_name: string; stage: string; ageRange: string }>
  >([]);
  const [leaderboard, setLeaderboard] = useState<CbtLeaderboardEntry[]>([]);
  const [leaderboardClassFilter, setLeaderboardClassFilter] = useState('ALL');
  const [rewardsLoaded, setRewardsLoaded] = useState(false);
  const [directoryTab, setDirectoryTab] = useState<'exams' | 'rewards'>('exams');
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  // Filters
  const [filterClassId, setFilterClassId] = useState('ALL');
  const [filterStatus, setFilterStatus] = useState('ALL');
  const [searchQuery, setSearchQuery] = useState('');

  // Inline Quick CBT Creator (front-and-center on Exams tab)
  const [creatorExpanded, setCreatorExpanded] = useState(true);
  const [creatorAdvancedOpen, setCreatorAdvancedOpen] = useState(false);
  const [aiGenerating, setAiGenerating] = useState(false);
  const [justLaunchedExam, setJustLaunchedExam] = useState<{
    exam: CbtExamItem;
    generatedCount: number;
  } | null>(null);

  const [quickForm, setQuickForm] = useState({
    class_id: 'ALL',
    education_stage: 'JUNIOR_SECONDARY',
    target_age_range: 'Ages 11–14',
    subject_id: '',
    subject_name: 'Mathematics',
    curriculum_standard: 'BLENDED_GLOBAL',
    difficulty_level: 'STANDARD' as 'FOUNDATIONAL' | 'STANDARD' | 'HONORS',
    question_count: 10,
    duration_minutes: 15,
    pass_mark_percent: 50,
    max_attempts: 1,
    access_code: '',
    exam_mode: 'TERM_EXAM' as CbtExamMode,
    topic_focus: '',
    title: '',
    linked_examination_id: '',
    sync_score_target: 'EXAM' as 'NONE' | 'CA' | 'EXAM',
    auto_sync_to_results: true,
    rewards_enabled: true,
    show_result_immediately: true,
    show_correct_answers: true,
    publish_immediately: true,
  });

  // Selected Exam Studio
  const [selectedExam, setSelectedExam] = useState<CbtExamItem | null>(null);
  const [studioTab, setStudioTab] = useState<'questions' | 'results'>('questions');
  const [questions, setQuestions] = useState<CbtQuestionItem[]>([]);
  const [resultsData, setResultsData] = useState<CbtExamResultsResponse | null>(null);
  const [studioLoading, setStudioLoading] = useState(false);

  // In-Studio AI Question Bank Generator Modal & Single Question Regenerator
  const [aiBankModalOpen, setAiBankModalOpen] = useState(false);
  const [aiBankForm, setAiBankForm] = useState({
    question_count: 10,
    curriculum_standard: 'BLENDED_GLOBAL',
    difficulty_level: 'STANDARD' as 'FOUNDATIONAL' | 'STANDARD' | 'HONORS',
    topic_focus: '',
    replace_existing: false,
  });
  const [regeneratingQid, setRegeneratingQid] = useState<string | null>(null);

  // Add / Edit Question Modal (keeps Question Bank Studio clean and full-width!)
  const [questionModalOpen, setQuestionModalOpen] = useState(false);
  const [editingQuestion, setEditingQuestion] = useState<CbtQuestionItem | null>(null);
  const [qForm, setQForm] = useState({
    question_type: 'MCQ' as CbtQuestionType,
    question_text: '',
    question_image_url: '',
    option_a: '',
    option_b: '',
    option_c: '',
    option_d: '',
    option_e: '',
    correct_answer: 'A',
    explanation: '',
    marks: 1,
  });

  // Admin Bonus Merit Award Form
  const [awardForm, setAwardForm] = useState({
    student_id: '',
    badge_title: 'Academic Excellence Merit Star',
    xp_points: 75,
    stars: 4,
    notes: '',
  });
  const [awardingMerit, setAwardingMerit] = useState(false);

  // Create / Edit Manual Exam Modal
  const [examModalOpen, setExamModalOpen] = useState(false);
  const [editingExam, setEditingExam] = useState<CbtExamItem | null>(null);
  const [examForm, setExamForm] = useState({
    title: '',
    subject_id: '',
    subject_name: '',
    class_id: 'ALL',
    exam_mode: 'TERM_EXAM' as CbtExamMode,
    duration_minutes: 30,
    pass_mark_percent: 50,
    max_attempts: 1,
    access_code: '',
    starts_at: '',
    ends_at: '',
    description: '',
    instructions: 'Read every question carefully before selecting your answer. Your progress is auto-saved.',
    shuffle_questions: true,
    show_result_immediately: true,
    show_correct_answers: true,
    linked_examination_id: '',
    sync_score_target: 'NONE' as 'NONE' | 'CA' | 'EXAM',
    auto_sync_to_results: false,
    rewards_enabled: true,
  });

  // Bulk Import Modal
  const [bulkModalOpen, setBulkModalOpen] = useState(false);
  const [bulkRawText, setBulkRawText] = useState('');
  const [bulkImporting, setBulkImporting] = useState(false);

  // Sync Scores Modal
  const [syncModalOpen, setSyncModalOpen] = useState(false);
  const [syncForm, setSyncForm] = useState({
    examination_id: '',
    subject_id: '',
    target: 'EXAM' as 'CA' | 'EXAM',
  });

  // Attempt Review Modal
  const [reviewModal, setReviewModal] = useState<{
    attempt: any;
    exam: any;
    review: CbtReviewItem[] | null;
  } | null>(null);

  // Interactive "Preview as Student" Simulator Modal
  const [previewState, setPreviewState] = useState<{
    exam: CbtExamItem;
    questions: CbtQuestionItem[];
    loading: boolean;
    idx: number;
    answers: Record<string, string>;
    flagged: Record<string, boolean>;
    eliminated: Record<string, string[]>;
    stage: 'exam' | 'submitted' | 'result';
    calculatorOpen: boolean;
  } | null>(null);

  const stageOptions = educationStages.length > 0 ? educationStages : FALLBACK_STAGES;
  const standardOptions = curriculumStandards.length > 0 ? curriculumStandards : FALLBACK_STANDARDS;

  const loadDirectory = async (initializeDefaults = false) => {
    setLoading(true);
    try {
      const [examsRes, clsRes, subRes, perfExamsRes, catalogRes] = await Promise.all([
        api.getCbtExams(),
        api.getSchoolClasses().catch(() => ({ classes: [] })),
        api.getSubjects().catch(() => ({ subjects: [] })),
        api.getExaminations().catch(() => ({ examinations: [] })),
        api.getCbtCurriculumCatalog().catch(() => ({ standards: [], stages: [], classStageHints: [] })),
      ]);
      const loadedClasses = clsRes.classes || [];
      const loadedSubjects = subRes.subjects || [];
      const loadedReportExams = perfExamsRes.examinations || [];
      const loadedHints = catalogRes.classStageHints || [];
      const loadedStages = catalogRes.stages || [];

      setExams(examsRes.exams || []);
      setClasses(loadedClasses);
      setSubjects(loadedSubjects);
      setReportExams(loadedReportExams);
      setCurriculumStandards(catalogRes.standards || []);
      setEducationStages(loadedStages);
      setClassStageHints(loadedHints);

      if (initializeDefaults) {
        const firstClass = loadedClasses[0];
        const hint = firstClass ? loadedHints.find((h) => h.class_id === firstClass.id) : null;
        const stage = hint?.stage || 'JUNIOR_SECONDARY';
        const stageSpec = (loadedStages.length > 0 ? loadedStages : FALLBACK_STAGES).find((s) => s.id === stage);
        const firstSubject = loadedSubjects[0];
        setQuickForm((prev) => ({
          ...prev,
          class_id: firstClass ? firstClass.id : 'ALL',
          education_stage: stage,
          target_age_range: hint?.ageRange || stageSpec?.ageRange || 'Ages 11–14',
          subject_id: firstSubject ? firstSubject.id : '',
          subject_name: firstSubject ? firstSubject.name : stageSpec?.subjects[0] || 'Mathematics',
          linked_examination_id: loadedReportExams[0]?.id || '',
          sync_score_target: loadedReportExams[0] ? 'EXAM' : 'NONE',
          auto_sync_to_results: Boolean(loadedReportExams[0]),
        }));
      }
    } catch (err: any) {
      setFeedback({ type: 'err', text: err?.message || 'Failed to load CBT examinations.' });
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadDirectory(true);
  }, []);

  const loadLeaderboard = async (clsId: string) => {
    setLeaderboardClassFilter(clsId);
    try {
      const [res, studRes] = await Promise.all([
        api.getCbtRewardsLeaderboard(clsId),
        students.length === 0
          ? api.getSchoolStudents({ limit: 500 }).catch(() => ({ students: [] }))
          : Promise.resolve(null),
      ]);
      setLeaderboard(res.leaderboard || []);
      if (studRes && Array.isArray((studRes as any).students)) {
        setStudents((studRes as any).students);
      }
      setRewardsLoaded(true);
    } catch {}
  };

  const loadExamStudio = async (exam: CbtExamItem, tab: 'questions' | 'results' = studioTab) => {
    setSelectedExam(exam);
    setStudioTab(tab);
    setStudioLoading(true);
    try {
      const [qRes, rRes] = await Promise.all([
        api.getCbtQuestions(exam.id),
        api.getCbtExamResults(exam.id),
      ]);
      setSelectedExam(qRes.exam || exam);
      setQuestions(qRes.questions || []);
      setResultsData(rRes);
    } catch (err: any) {
      setFeedback({ type: 'err', text: err?.message || 'Failed to load CBT exam studio.' });
    } finally {
      setStudioLoading(false);
    }
  };

  const openStudentPreview = async (exam: CbtExamItem, preloadedQuestions?: CbtQuestionItem[]) => {
    if (preloadedQuestions && preloadedQuestions.length > 0) {
      setPreviewState({
        exam,
        questions: preloadedQuestions,
        loading: false,
        idx: 0,
        answers: {},
        flagged: {},
        eliminated: {},
        stage: 'exam',
        calculatorOpen: false,
      });
      return;
    }

    setPreviewState({
      exam,
      questions: [],
      loading: true,
      idx: 0,
      answers: {},
      flagged: {},
      eliminated: {},
      stage: 'exam',
      calculatorOpen: false,
    });
    try {
      const res = await api.getCbtQuestions(exam.id);
      setPreviewState((prev) =>
        prev
          ? {
              ...prev,
              exam: res.exam || exam,
              questions: res.questions || [],
              loading: false,
            }
          : null
      );
    } catch (err: any) {
      setPreviewState(null);
      setFeedback({ type: 'err', text: err?.message || 'Could not load questions for student preview.' });
    }
  };

  const filteredExams = useMemo(() => {
    return exams.filter((e) => {
      if (filterClassId !== 'ALL') {
        if (filterClassId === 'SCHOOL_WIDE') {
          if (e.class_id) return false;
        } else if (e.class_id !== filterClassId) {
          return false;
        }
      }
      if (filterStatus !== 'ALL' && e.status !== filterStatus) return false;
      if (searchQuery.trim()) {
        const q = searchQuery.trim().toLowerCase();
        const hay = `${e.title} ${e.subject_name} ${e.class_name || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [exams, filterClassId, filterStatus, searchQuery]);

  const activeStageSpec = useMemo(() => {
    return stageOptions.find((s) => s.id === quickForm.education_stage) || stageOptions[2] || stageOptions[0];
  }, [stageOptions, quickForm.education_stage]);

  const handleQuickAutoGenerate = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!quickForm.subject_name.trim()) {
      setFeedback({ type: 'err', text: 'Please select or enter a subject first.' });
      return;
    }
    setAiGenerating(true);
    setFeedback(null);
    setJustLaunchedExam(null);
    try {
      const res = await api.autoGenerateCbtExam({
        title: quickForm.title.trim() || undefined,
        class_id: quickForm.class_id === 'ALL' ? null : quickForm.class_id,
        education_stage: quickForm.education_stage,
        target_age_range: quickForm.target_age_range,
        subject_id: quickForm.subject_id || null,
        subject_name: quickForm.subject_name.trim(),
        curriculum_standard: quickForm.curriculum_standard,
        difficulty_level: quickForm.difficulty_level,
        question_count: Number(quickForm.question_count) || 10,
        duration_minutes: Number(quickForm.duration_minutes) || 15,
        pass_mark_percent: Number(quickForm.pass_mark_percent) || 50,
        max_attempts: Number(quickForm.max_attempts) || 1,
        access_code: quickForm.access_code.trim() || null,
        exam_mode: quickForm.exam_mode,
        topic_focus: quickForm.topic_focus.trim() || undefined,
        linked_examination_id: quickForm.linked_examination_id || null,
        sync_score_target: quickForm.linked_examination_id ? quickForm.sync_score_target : 'NONE',
        auto_sync_to_results: Boolean(quickForm.linked_examination_id && quickForm.auto_sync_to_results),
        rewards_enabled: quickForm.rewards_enabled,
        show_result_immediately: quickForm.show_result_immediately,
        show_correct_answers: quickForm.show_correct_answers,
        publish_immediately: quickForm.publish_immediately,
      });
      setJustLaunchedExam({ exam: res.exam, generatedCount: res.generatedCount });
      setFeedback({
        type: 'ok',
        text: res.message || `Generated ${res.generatedCount} standard questions for ${res.exam.subject_name}.`,
      });
      await loadDirectory(false);
    } catch (err: any) {
      setFeedback({ type: 'err', text: err?.message || 'Unable to generate CBT questions right now.' });
    } finally {
      setAiGenerating(false);
    }
  };

  const handleAiGenerateMoreQuestions = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedExam) return;
    setAiGenerating(true);
    setFeedback(null);
    try {
      const res = await api.generateCbtQuestionsForExam(selectedExam.id, {
        question_count: Number(aiBankForm.question_count) || 10,
        curriculum_standard: aiBankForm.curriculum_standard,
        difficulty_level: aiBankForm.difficulty_level,
        topic_focus: aiBankForm.topic_focus.trim() || undefined,
        replace_existing: aiBankForm.replace_existing,
      });
      setAiBankModalOpen(false);
      setFeedback({ type: 'ok', text: res.message });
      await loadExamStudio(selectedExam, 'questions');
      await loadDirectory(false);
    } catch (err: any) {
      setFeedback({ type: 'err', text: err?.message || 'Failed to generate AI questions.' });
    } finally {
      setAiGenerating(false);
    }
  };

  const handleRegenerateQuestion = async (qid: string) => {
    if (!selectedExam) return;
    setRegeneratingQid(qid);
    setFeedback(null);
    try {
      const res = await api.regenerateSingleCbtQuestion(selectedExam.id, qid);
      setQuestions((prev) => prev.map((q) => (q.id === qid ? res.question : q)));
      setFeedback({ type: 'ok', text: res.message || 'Question regenerated.' });
    } catch (err: any) {
      setFeedback({ type: 'err', text: err?.message || 'Could not regenerate question.' });
    } finally {
      setRegeneratingQid(null);
    }
  };

  const handleAwardBonusMerit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!awardForm.student_id || !awardForm.badge_title.trim()) return;
    setAwardingMerit(true);
    setFeedback(null);
    try {
      const res = await api.awardCbtBonusMerit({
        student_id: awardForm.student_id,
        badge_title: awardForm.badge_title.trim(),
        xp_points: Number(awardForm.xp_points) || 50,
        stars: Number(awardForm.stars) || 3,
        notes: awardForm.notes.trim() || undefined,
      });
      setFeedback({ type: 'ok', text: res.message });
      setAwardForm((prev) => ({ ...prev, notes: '' }));
      await loadLeaderboard(leaderboardClassFilter);
    } catch (err: any) {
      setFeedback({ type: 'err', text: err?.message || 'Failed to award bonus merit badge.' });
    } finally {
      setAwardingMerit(false);
    }
  };

  const openCreateExamModal = () => {
    setEditingExam(null);
    setExamForm({
      title: '',
      subject_id: '',
      subject_name: '',
      class_id: 'ALL',
      exam_mode: 'TERM_EXAM',
      duration_minutes: 30,
      pass_mark_percent: 50,
      max_attempts: 1,
      access_code: '',
      starts_at: '',
      ends_at: '',
      description: '',
      instructions: 'Read every question carefully before selecting your answer. Your progress is auto-saved.',
      shuffle_questions: true,
      show_result_immediately: true,
      show_correct_answers: true,
      linked_examination_id: '',
      sync_score_target: 'NONE',
      auto_sync_to_results: false,
      rewards_enabled: true,
    });
    setExamModalOpen(true);
  };

  const openEditExamModal = (exam: CbtExamItem) => {
    setEditingExam(exam);
    setExamForm({
      title: exam.title,
      subject_id: exam.subject_id || '',
      subject_name: exam.subject_name,
      class_id: exam.class_id || 'ALL',
      exam_mode: exam.exam_mode || 'TERM_EXAM',
      duration_minutes: exam.duration_minutes || 30,
      pass_mark_percent: exam.pass_mark_percent ?? 50,
      max_attempts: exam.max_attempts || 1,
      access_code: exam.access_code || '',
      starts_at: exam.starts_at ? exam.starts_at.slice(0, 16) : '',
      ends_at: exam.ends_at ? exam.ends_at.slice(0, 16) : '',
      description: exam.description || '',
      instructions: exam.instructions || '',
      shuffle_questions: Number(exam.shuffle_questions ?? 1) === 1,
      show_result_immediately: Number(exam.show_result_immediately ?? 1) === 1,
      show_correct_answers: Number(exam.show_correct_answers ?? 1) === 1,
      linked_examination_id: exam.linked_examination_id || '',
      sync_score_target: (exam.sync_score_target as 'NONE' | 'CA' | 'EXAM') || 'NONE',
      auto_sync_to_results: Number(exam.auto_sync_to_results || 0) === 1,
      rewards_enabled: Number(exam.rewards_enabled ?? 1) === 1,
    });
    setExamModalOpen(true);
  };

  const handleSaveExam = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setFeedback(null);
    try {
      const payload: Partial<CbtExamItem> = {
        title: examForm.title.trim(),
        subject_id: examForm.subject_id || null,
        subject_name: examForm.subject_name.trim(),
        class_id: examForm.class_id === 'ALL' ? null : examForm.class_id,
        exam_mode: examForm.exam_mode,
        duration_minutes: Number(examForm.duration_minutes) || 30,
        pass_mark_percent: Number(examForm.pass_mark_percent) || 50,
        max_attempts: Number(examForm.max_attempts) || 1,
        access_code: examForm.access_code.trim() || null,
        starts_at: examForm.starts_at ? new Date(examForm.starts_at).toISOString() : null,
        ends_at: examForm.ends_at ? new Date(examForm.ends_at).toISOString() : null,
        description: examForm.description.trim() || null,
        instructions: examForm.instructions.trim() || null,
        shuffle_questions: examForm.shuffle_questions ? 1 : 0,
        show_result_immediately: examForm.show_result_immediately ? 1 : 0,
        show_correct_answers: examForm.show_correct_answers ? 1 : 0,
        linked_examination_id: examForm.linked_examination_id || null,
        sync_score_target: examForm.linked_examination_id
          ? examForm.sync_score_target === 'NONE'
            ? 'EXAM'
            : examForm.sync_score_target
          : 'NONE',
        auto_sync_to_results: examForm.auto_sync_to_results && Boolean(examForm.linked_examination_id) ? 1 : 0,
        rewards_enabled: examForm.rewards_enabled ? 1 : 0,
      };

      if (editingExam) {
        const res = await api.updateCbtExam(editingExam.id, payload);
        setFeedback({ type: 'ok', text: `Updated "${res.exam.title}".` });
        setExamModalOpen(false);
        await loadDirectory(false);
        if (selectedExam?.id === editingExam.id) {
          setSelectedExam(res.exam);
        }
      } else {
        const res = await api.createCbtExam(payload);
        setFeedback({
          type: 'ok',
          text: `Created CBT Exam "${res.exam.title}". Generate AI questions or add manually below.`,
        });
        setExamModalOpen(false);
        await loadDirectory(false);
        await loadExamStudio(res.exam, 'questions');
      }
    } catch (err: any) {
      setFeedback({ type: 'err', text: err?.message || 'Failed to save CBT exam.' });
    } finally {
      setSaving(false);
    }
  };

  const handleToggleExamStatus = async (exam: CbtExamItem, nextStatus: 'DRAFT' | 'PUBLISHED' | 'CLOSED') => {
    setFeedback(null);
    try {
      const res = await api.updateCbtExam(exam.id, { status: nextStatus });
      setFeedback({
        type: 'ok',
        text:
          nextStatus === 'PUBLISHED'
            ? `"${exam.title}" is now LIVE for students in ${exam.class_name || 'All Classes'}.`
            : nextStatus === 'CLOSED'
              ? `"${exam.title}" has been closed to new attempts.`
              : `"${exam.title}" moved back to Draft.`,
      });
      await loadDirectory(false);
      if (selectedExam?.id === exam.id) {
        setSelectedExam(res.exam);
      }
    } catch (err: any) {
      setFeedback({ type: 'err', text: err?.message || 'Failed to update CBT exam status.' });
    }
  };

  const handleDeleteExam = async (exam: CbtExamItem) => {
    setFeedback(null);
    try {
      await api.deleteCbtExam(exam.id);
      setExams((prev) => prev.filter((item) => item.id !== exam.id));
      if (selectedExam?.id === exam.id) setSelectedExam(null);
      if (justLaunchedExam?.exam.id === exam.id) setJustLaunchedExam(null);
      setFeedback({ type: 'ok', text: `Removed "${exam.title}".` });
    } catch (err: any) {
      setFeedback({ type: 'err', text: err?.message || 'Failed to delete CBT exam.' });
    }
  };

  const openAddQuestionModal = () => {
    setEditingQuestion(null);
    setQForm({
      question_type: 'MCQ',
      question_text: '',
      question_image_url: '',
      option_a: '',
      option_b: '',
      option_c: '',
      option_d: '',
      option_e: '',
      correct_answer: 'A',
      explanation: '',
      marks: 1,
    });
    setQuestionModalOpen(true);
  };

  const openEditQuestionModal = (q: CbtQuestionItem) => {
    setEditingQuestion(q);
    setQForm({
      question_type: q.question_type,
      question_text: q.question_text,
      question_image_url: q.question_image_url || '',
      option_a: q.option_a || '',
      option_b: q.option_b || '',
      option_c: q.option_c || '',
      option_d: q.option_d || '',
      option_e: q.option_e || '',
      correct_answer: q.correct_answer || '',
      explanation: q.explanation || '',
      marks: q.marks || 1,
    });
    setQuestionModalOpen(true);
  };

  const handleSaveQuestion = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedExam) return;
    setSaving(true);
    setFeedback(null);
    try {
      const payload: Partial<CbtQuestionItem> = {
        question_type: qForm.question_type,
        question_text: qForm.question_text.trim(),
        question_image_url: qForm.question_image_url.trim() || null,
        option_a: qForm.question_type === 'TRUE_FALSE' ? 'True' : qForm.option_a.trim() || null,
        option_b: qForm.question_type === 'TRUE_FALSE' ? 'False' : qForm.option_b.trim() || null,
        option_c: qForm.question_type === 'MCQ' ? qForm.option_c.trim() || null : null,
        option_d: qForm.question_type === 'MCQ' ? qForm.option_d.trim() || null : null,
        option_e: qForm.question_type === 'MCQ' ? qForm.option_e.trim() || null : null,
        correct_answer: qForm.correct_answer.trim(),
        explanation: qForm.explanation.trim() || null,
        marks: Math.max(0.5, Number(qForm.marks) || 1),
      };

      if (editingQuestion) {
        await api.updateCbtQuestion(selectedExam.id, editingQuestion.id, payload);
        setFeedback({ type: 'ok', text: 'Question updated.' });
      } else {
        await api.createCbtQuestion(selectedExam.id, payload);
        setFeedback({ type: 'ok', text: 'Question added to CBT bank.' });
      }
      setQuestionModalOpen(false);
      await loadExamStudio(selectedExam, 'questions');
      await loadDirectory(false);
    } catch (err: any) {
      setFeedback({ type: 'err', text: err?.message || 'Could not save question.' });
    } finally {
      setSaving(false);
    }
  };

  const handleDeleteQuestion = async (qid: string) => {
    if (!selectedExam) return;
    try {
      await api.deleteCbtQuestion(selectedExam.id, qid);
      setQuestions((prev) => prev.filter((q) => q.id !== qid));
      await loadDirectory(false);
      setFeedback({ type: 'ok', text: 'Question deleted.' });
    } catch (err: any) {
      setFeedback({ type: 'err', text: err?.message || 'Failed to delete question.' });
    }
  };

  const handleDiagramUpload = async (file: File | undefined) => {
    if (!file) return;
    try {
      const dataUrl = await compressImageFileToDataUrl(file);
      setQForm((prev) => ({ ...prev, question_image_url: dataUrl }));
    } catch (err: any) {
      setFeedback({ type: 'err', text: err?.message || 'Could not process diagram image.' });
    }
  };

  const handleBulkImport = async () => {
    if (!selectedExam || !bulkRawText.trim()) return;
    setBulkImporting(true);
    setFeedback(null);
    try {
      const res = await api.bulkImportCbtQuestions(selectedExam.id, { raw_text: bulkRawText });
      setBulkModalOpen(false);
      setBulkRawText('');
      setFeedback({
        type: 'ok',
        text: `Imported ${res.importedCount} question(s) (${res.total_marks} total marks).${res.skippedCount ? ` Skipped ${res.skippedCount} incomplete item(s).` : ''}`,
      });
      await loadExamStudio(selectedExam, 'questions');
      await loadDirectory(false);
    } catch (err: any) {
      setFeedback({ type: 'err', text: err?.message || 'Bulk question import failed.' });
    } finally {
      setBulkImporting(false);
    }
  };

  const handleExportCsv = async () => {
    if (!selectedExam) return;
    try {
      const blob = await api.exportCbtExamResultsCsv(selectedExam.id);
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `cbt_results_${selectedExam.title.replace(/[^a-z0-9]+/gi, '_').toLowerCase()}.csv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      window.URL.revokeObjectURL(url);
    } catch (err: any) {
      setFeedback({ type: 'err', text: err?.message || 'Failed to export CBT CSV.' });
    }
  };

  const handleOpenSyncModal = () => {
    if (!selectedExam) return;
    const matchedSubj =
      selectedExam.subject_id ||
      subjects.find((s) => s.name.toLowerCase() === selectedExam.subject_name.toLowerCase())?.id ||
      '';
    setSyncForm({
      examination_id: selectedExam.linked_examination_id || reportExams[0]?.id || '',
      subject_id: matchedSubj,
      target: selectedExam.sync_score_target === 'CA' ? 'CA' : 'EXAM',
    });
    setSyncModalOpen(true);
  };

  const handleSyncScores = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedExam) return;
    setSaving(true);
    setFeedback(null);
    try {
      const res = await api.syncCbtScoresToReportCard(selectedExam.id, {
        examination_id: syncForm.examination_id,
        subject_id: syncForm.subject_id || undefined,
        target: syncForm.target,
      });
      setSyncModalOpen(false);
      setFeedback({ type: 'ok', text: res.message });
      await loadExamStudio(selectedExam, 'results');
    } catch (err: any) {
      setFeedback({ type: 'err', text: err?.message || 'Could not sync CBT scores.' });
    } finally {
      setSaving(false);
    }
  };

  const handleResetAttempt = async (attemptId: string) => {
    if (!selectedExam) return;
    setFeedback(null);
    try {
      const res = await api.resetCbtAttempt(attemptId);
      setFeedback({ type: 'ok', text: res.message });
      await loadExamStudio(selectedExam, 'results');
    } catch (err: any) {
      setFeedback({ type: 'err', text: err?.message || 'Failed to reset student attempt.' });
    }
  };

  const handleInspectAttempt = async (attemptId: string) => {
    try {
      const res = await api.getStudentCbtAttemptReview(attemptId);
      setReviewModal({ attempt: res.attempt, exam: res.exam, review: res.review });
    } catch (err: any) {
      setFeedback({ type: 'err', text: err?.message || 'Could not load student attempt review.' });
    }
  };

  // ============================================================================
  // SHARED MODAL: INTERACTIVE "PREVIEW AS STUDENT" SIMULATOR
  // ============================================================================
  function renderStudentPreviewModal() {
    if (!previewState) return null;
    const { exam, questions: pQuestions, loading: pLoading, idx, answers, flagged, eliminated, stage, calculatorOpen } =
      previewState;
    const currentQ = pQuestions[idx];
    const answeredCount = pQuestions.filter((q) => Boolean(answers[q.id]?.trim())).length;
    const progressPct = pQuestions.length > 0 ? Math.round((answeredCount / pQuestions.length) * 100) : 0;

    // Score calculation for preview result
    let totalMarks = 0;
    let earnedMarks = 0;
    let correctCount = 0;
    const evaluated = pQuestions.map((q) => {
      const m = Number(q.marks || 1);
      totalMarks += m;
      const ans = (answers[q.id] || '').trim();
      let isCorrect = false;
      if (q.question_type === 'SHORT_ANSWER') {
        const accepted = String(q.correct_answer || '')
          .split('|')
          .map((v) => v.trim().toLowerCase())
          .filter(Boolean);
        isCorrect = Boolean(ans && accepted.includes(ans.toLowerCase()));
      } else {
        isCorrect = Boolean(ans && ans.toUpperCase() === String(q.correct_answer || '').trim().toUpperCase());
      }
      if (isCorrect) {
        earnedMarks += m;
        correctCount += 1;
      }
      return { q, ans, isCorrect };
    });
    const pct = totalMarks > 0 ? Math.round((earnedMarks / totalMarks) * 100) : 0;
    const passed = pct >= (exam.pass_mark_percent ?? 50);

    return (
      <div className="fixed inset-0 z-50 bg-slate-950/75 backdrop-blur-xs flex items-center justify-center p-3 sm:p-5 overflow-y-auto">
        <div className="bg-slate-50 rounded-2xl border border-slate-200 w-full max-w-5xl max-h-[94vh] flex flex-col overflow-hidden shadow-2xl">
          {/* Preview Banner Header */}
          <div className="bg-slate-900 text-white px-5 py-3.5 space-y-2.5 shrink-0">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0">
                <p className="text-[11px] font-bold uppercase tracking-wider text-emerald-400">
                  Student View Preview · No Student Record Saved
                </p>
                <h3 className="text-sm sm:text-base font-bold text-white truncate">
                  {exam.title} · {exam.subject_name}
                </h3>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                {stage === 'exam' && pQuestions.length > 0 && (
                  <>
                    <button
                      type="button"
                      onClick={() => setPreviewState((p) => (p ? { ...p, calculatorOpen: !p.calculatorOpen } : null))}
                      className={`px-3 py-1.5 rounded-lg text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer border whitespace-nowrap ${
                        calculatorOpen
                          ? 'bg-emerald-600 text-white border-emerald-500'
                          : 'bg-slate-800 text-slate-200 border-slate-700 hover:bg-slate-700'
                      }`}
                    >
                      <Calculator className="w-3.5 h-3.5" />
                      <span>Calculator</span>
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        setPreviewState((p) => (p ? { ...p, stage: 'submitted', calculatorOpen: false } : null))
                      }
                      className="px-3.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold cursor-pointer whitespace-nowrap"
                    >
                      Finish Preview
                    </button>
                  </>
                )}
                <button
                  type="button"
                  onClick={() => setPreviewState(null)}
                  className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-bold inline-flex items-center gap-1 cursor-pointer whitespace-nowrap"
                >
                  <X className="w-3.5 h-3.5" />
                  <span>Close</span>
                </button>
              </div>
            </div>
            {stage === 'exam' && pQuestions.length > 0 && (
              <div className="flex items-center gap-3">
                <div className="flex-1 h-1.5 bg-slate-800 rounded-full overflow-hidden">
                  <div className="h-full bg-emerald-500 rounded-full transition-all" style={{ width: `${progressPct}%` }} />
                </div>
                <span className="text-[11px] text-slate-300 tabular-nums shrink-0">
                  {answeredCount}/{pQuestions.length} answered
                </span>
              </div>
            )}
          </div>

          {/* Preview Content Body */}
          <div className="p-5 overflow-y-auto flex-1">
            {pLoading ? (
              <div className="py-16 text-center text-sm text-slate-500 flex flex-col items-center gap-3">
                <Loader2 className="w-6 h-6 animate-spin text-emerald-600" />
                <span>Loading student view...</span>
              </div>
            ) : pQuestions.length === 0 ? (
              <div className="py-14 text-center space-y-3">
                <p className="text-sm font-bold text-slate-900">This exam has no questions yet.</p>
                <p className="text-xs text-slate-500">Generate or add questions first, then preview how students see it.</p>
              </div>
            ) : stage === 'exam' && currentQ ? (
              <div className="grid grid-cols-1 lg:grid-cols-12 gap-5 items-start">
                <div className="lg:col-span-8 bg-white rounded-2xl border border-slate-200 p-5 sm:p-6 space-y-5">
                  <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-slate-100">
                    <span className="text-xs font-bold text-slate-600 tabular-nums">
                      Question {idx + 1} of {pQuestions.length} · {currentQ.marks} mark{currentQ.marks === 1 ? '' : 's'}
                      {currentQ.topic_tag ? ` · ${currentQ.topic_tag}` : ''}
                    </span>
                    <div className="flex items-center gap-2">
                      {answers[currentQ.id] && (
                        <button
                          type="button"
                          onClick={() =>
                            setPreviewState((p) => {
                              if (!p) return null;
                              const next = { ...p.answers };
                              delete next[currentQ.id];
                              return { ...p, answers: next };
                            })
                          }
                          className="text-xs font-semibold text-slate-500 hover:text-slate-900 cursor-pointer"
                        >
                          Clear
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() =>
                          setPreviewState((p) =>
                            p ? { ...p, flagged: { ...p.flagged, [currentQ.id]: !p.flagged[currentQ.id] } } : null
                          )
                        }
                        className={`px-2.5 py-1 rounded-lg text-xs font-semibold border inline-flex items-center gap-1 cursor-pointer ${
                          flagged[currentQ.id]
                            ? 'bg-amber-50 border-amber-300 text-amber-800'
                            : 'bg-white border-slate-200 text-slate-600'
                        }`}
                      >
                        <Flag className="w-3.5 h-3.5" />
                        <span>{flagged[currentQ.id] ? 'Flagged' : 'Flag'}</span>
                      </button>
                    </div>
                  </div>

                  <p className="text-base font-semibold text-slate-900 leading-relaxed whitespace-pre-wrap">
                    {currentQ.question_text}
                  </p>

                  {currentQ.question_image_url && (
                    <img
                      src={currentQ.question_image_url}
                      alt="Question diagram"
                      className="max-h-52 rounded-xl border border-slate-200 object-contain"
                    />
                  )}

                  {currentQ.question_type === 'MCQ' && (
                    <div className="space-y-2.5">
                      {(['A', 'B', 'C', 'D', 'E'] as const).map((ltr) => {
                        const text = (currentQ as any)[`option_${ltr.toLowerCase()}`];
                        if (!text) return null;
                        const selected = answers[currentQ.id] === ltr;
                        const isEliminated = (eliminated[currentQ.id] || []).includes(ltr);
                        return (
                          <div key={ltr} className="flex items-stretch gap-2">
                            <button
                              type="button"
                              onClick={() =>
                                setPreviewState((p) =>
                                  p ? { ...p, answers: { ...p.answers, [currentQ.id]: ltr } } : null
                                )
                              }
                              className={`flex-1 text-left p-3.5 rounded-xl border transition flex items-start gap-3 cursor-pointer ${
                                selected
                                  ? 'bg-emerald-50 border-emerald-600 ring-1 ring-emerald-600'
                                  : isEliminated
                                    ? 'bg-slate-50 border-slate-200 opacity-50'
                                    : 'bg-white border-slate-200 hover:bg-slate-50'
                              }`}
                            >
                              <span
                                className={`w-7 h-7 rounded-lg flex items-center justify-center text-xs font-bold shrink-0 ${
                                  selected ? 'bg-emerald-600 text-white' : 'bg-slate-100 text-slate-700'
                                }`}
                              >
                                {ltr}
                              </span>
                              <span className={`text-sm text-slate-800 ${isEliminated ? 'line-through text-slate-400' : ''}`}>
                                {text}
                              </span>
                            </button>
                            <button
                              type="button"
                              onClick={() =>
                                setPreviewState((p) => {
                                  if (!p) return null;
                                  const list = p.eliminated[currentQ.id] || [];
                                  const nextList = list.includes(ltr)
                                    ? list.filter((x) => x !== ltr)
                                    : [...list, ltr];
                                  return { ...p, eliminated: { ...p.eliminated, [currentQ.id]: nextList } };
                                })
                              }
                              title="Cross out option"
                              className={`px-2.5 rounded-xl border cursor-pointer ${
                                isEliminated
                                  ? 'bg-slate-900 text-white border-slate-900'
                                  : 'bg-white text-slate-400 border-slate-200 hover:text-slate-700'
                              }`}
                            >
                              <Strikethrough className="w-4 h-4" />
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {currentQ.question_type === 'TRUE_FALSE' && (
                    <div className="grid grid-cols-2 gap-3">
                      {(['TRUE', 'FALSE'] as const).map((val) => {
                        const selected = answers[currentQ.id] === val;
                        return (
                          <button
                            key={val}
                            type="button"
                            onClick={() =>
                              setPreviewState((p) => (p ? { ...p, answers: { ...p.answers, [currentQ.id]: val } } : null))
                            }
                            className={`p-4 rounded-xl border text-sm font-bold cursor-pointer ${
                              selected
                                ? 'bg-emerald-50 border-emerald-600 text-emerald-900'
                                : 'bg-white border-slate-200 text-slate-800 hover:bg-slate-50'
                            }`}
                          >
                            {val}
                          </button>
                        );
                      })}
                    </div>
                  )}

                  {currentQ.question_type === 'SHORT_ANSWER' && (
                    <input
                      type="text"
                      value={answers[currentQ.id] || ''}
                      onChange={(e) =>
                        setPreviewState((p) =>
                          p ? { ...p, answers: { ...p.answers, [currentQ.id]: e.target.value } } : null
                        )
                      }
                      placeholder="Type student answer..."
                      className="w-full px-4 py-3 border border-slate-300 rounded-xl text-sm"
                    />
                  )}

                  <div className="flex items-center justify-between pt-4 border-t border-slate-100">
                    <button
                      type="button"
                      disabled={idx === 0}
                      onClick={() => setPreviewState((p) => (p ? { ...p, idx: Math.max(0, p.idx - 1) } : null))}
                      className="px-4 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs font-bold inline-flex items-center gap-1 cursor-pointer disabled:opacity-40"
                    >
                      <ChevronLeft className="w-4 h-4" />
                      <span>Previous</span>
                    </button>
                    {idx < pQuestions.length - 1 ? (
                      <button
                        type="button"
                        onClick={() =>
                          setPreviewState((p) => (p ? { ...p, idx: Math.min(pQuestions.length - 1, p.idx + 1) } : null))
                        }
                        className="px-4 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold inline-flex items-center gap-1 cursor-pointer"
                      >
                        <span>Next</span>
                        <ChevronRight className="w-4 h-4" />
                      </button>
                    ) : (
                      <button
                        type="button"
                        onClick={() =>
                          setPreviewState((p) => (p ? { ...p, stage: 'submitted', calculatorOpen: false } : null))
                        }
                        className="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold inline-flex items-center gap-1 cursor-pointer"
                      >
                        <span>Finish Preview &amp; Check Score</span>
                        <CheckCircle2 className="w-4 h-4" />
                      </button>
                    )}
                  </div>
                </div>

                {/* Preview Navigator */}
                <div className="lg:col-span-4 bg-white rounded-2xl border border-slate-200 p-4 space-y-3">
                  <p className="text-xs font-bold text-slate-900">Question Navigator</p>
                  <div className="grid grid-cols-5 gap-1.5 tabular-nums">
                    {pQuestions.map((q, i) => {
                      const isCur = i === idx;
                      const isAns = Boolean(answers[q.id]?.trim());
                      const isFlg = Boolean(flagged[q.id]);
                      return (
                        <button
                          key={q.id}
                          type="button"
                          onClick={() => setPreviewState((p) => (p ? { ...p, idx: i } : null))}
                          className={`h-9 rounded-lg text-xs font-bold border relative cursor-pointer ${
                            isCur
                              ? 'bg-slate-900 text-white border-slate-900'
                              : isAns
                                ? 'bg-emerald-50 text-emerald-800 border-emerald-300'
                                : 'bg-slate-50 text-slate-600 border-slate-200'
                          }`}
                        >
                          {i + 1}
                          {isFlg && (
                            <span className="absolute -top-1 -right-1 w-2.5 h-2.5 rounded-full bg-amber-500 border border-white" />
                          )}
                        </button>
                      );
                    })}
                  </div>
                  <p className="text-[11px] text-slate-500 leading-relaxed">
                    This is the exact experience students see inside <strong>Student Portal → CBT Exam Hall</strong>, including the on-screen calculator and instant result check after submission.
                  </p>
                </div>
              </div>
            ) : stage === 'submitted' ? (
              <div className="max-w-lg mx-auto bg-white rounded-2xl border border-slate-200 p-8 text-center space-y-5 my-4">
                <div className="w-14 h-14 rounded-2xl bg-emerald-50 border border-emerald-200 flex items-center justify-center mx-auto">
                  <CheckCircle2 className="w-8 h-8 text-emerald-600" />
                </div>
                <div className="space-y-1">
                  <h4 className="text-lg font-extrabold text-slate-900">Preview Test Submitted!</h4>
                  <p className="text-xs text-slate-600">
                    When students finish answering, they see this confirmation and click the button below to view their score and review answers.
                  </p>
                </div>
                <div className="grid grid-cols-2 gap-3 text-xs bg-slate-50 rounded-xl p-3.5 border border-slate-200 tabular-nums">
                  <div>
                    <p className="text-slate-500">Answered</p>
                    <p className="text-base font-black text-slate-900">
                      {answeredCount} / {pQuestions.length}
                    </p>
                  </div>
                  <div>
                    <p className="text-slate-500">Pass Mark</p>
                    <p className="text-base font-black text-slate-900">{exam.pass_mark_percent}%</p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setPreviewState((p) => (p ? { ...p, stage: 'result' } : null))}
                  className="w-full py-3 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-sm font-bold inline-flex items-center justify-center gap-2 cursor-pointer"
                >
                  <Eye className="w-4 h-4" />
                  <span>Check Sample Result &amp; Score</span>
                </button>
              </div>
            ) : (
              <div className="space-y-5">
                <div className="bg-slate-900 text-white rounded-2xl p-6 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
                  <div className="space-y-1">
                    <p className="text-xs font-bold uppercase tracking-wider text-emerald-400">
                      Sample Student Result Preview
                    </p>
                    <h4 className="text-xl font-extrabold">{exam.title}</h4>
                    <p className="text-xs text-slate-300 tabular-nums">
                      {correctCount} of {pQuestions.length} correct · {earnedMarks}/{totalMarks} marks ·{' '}
                      {passed ? 'Passed' : 'Below Pass Mark'}
                    </p>
                  </div>
                  <div className="bg-slate-800 border border-slate-700 rounded-xl px-5 py-3 text-center shrink-0 tabular-nums">
                    <p className="text-3xl font-black text-emerald-400">{pct}%</p>
                    <p className="text-xs font-bold text-white">Grade {computePreviewGrade(pct)}</p>
                  </div>
                </div>

                <div className="bg-white rounded-2xl border border-slate-200 p-5 space-y-3">
                  <div className="flex items-center justify-between">
                    <h5 className="text-sm font-bold text-slate-900">Answer Review Preview</h5>
                    <button
                      type="button"
                      onClick={() =>
                        setPreviewState((p) =>
                          p ? { ...p, idx: 0, answers: {}, flagged: {}, eliminated: {}, stage: 'exam' } : null
                        )
                      }
                      className="text-xs font-bold text-emerald-700 hover:underline cursor-pointer"
                    >
                      Try Preview Again
                    </button>
                  </div>
                  {evaluated.map(({ q, ans, isCorrect }, i) => (
                    <div
                      key={q.id}
                      className={`p-3.5 rounded-xl border text-xs space-y-1 ${
                        isCorrect ? 'bg-emerald-50/50 border-emerald-200' : 'bg-rose-50/40 border-rose-200'
                      }`}
                    >
                      <p className="font-bold text-slate-900">
                        Q{i + 1}. {q.question_text}
                      </p>
                      <p className="text-slate-700">
                        Your preview answer: <strong>{ans || 'Skipped'}</strong> · Correct answer:{' '}
                        <strong className="text-emerald-800">{q.correct_answer}</strong>
                      </p>
                      {q.explanation && (
                        <p className="text-slate-600 pt-0.5">
                          <strong>Explanation:</strong> {q.explanation}
                        </p>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>

        <CbtCalculatorWidget
          open={Boolean(previewState.calculatorOpen && stage === 'exam')}
          onClose={() => setPreviewState((p) => (p ? { ...p, calculatorOpen: false } : null))}
        />
      </div>
    );
  }

  // ============================================================================
  // SHARED MODAL: ADD / EDIT SINGLE QUESTION
  // ============================================================================
  function renderQuestionModal() {
    if (!questionModalOpen) return null;
    return (
      <div className="fixed inset-0 z-50 bg-slate-950/60 flex items-center justify-center p-4">
        <form
          onSubmit={handleSaveQuestion}
          className="bg-white rounded-2xl border border-slate-200 w-full max-w-xl max-h-[90vh] overflow-y-auto p-6 space-y-4"
        >
          <div className="flex items-center justify-between border-b border-slate-100 pb-3">
            <h3 className="text-base font-bold text-slate-900">
              {editingQuestion ? `Edit Question #${editingQuestion.question_order}` : 'Add Manual CBT Question'}
            </h3>
            <button type="button" onClick={() => setQuestionModalOpen(false)} className="cursor-pointer text-slate-500">
              <X className="w-5 h-5" />
            </button>
          </div>

          <div className="grid grid-cols-2 gap-3 text-xs">
            <div>
              <label className="block font-semibold text-slate-700 mb-1">Question Type</label>
              <select
                value={qForm.question_type}
                onChange={(e) => {
                  const nextType = e.target.value as CbtQuestionType;
                  setQForm((prev) => ({
                    ...prev,
                    question_type: nextType,
                    correct_answer: nextType === 'TRUE_FALSE' ? 'TRUE' : nextType === 'MCQ' ? 'A' : '',
                  }));
                }}
                className="w-full px-3 py-2 border border-slate-300 rounded-xl bg-white"
              >
                <option value="MCQ">Multiple Choice (A–E)</option>
                <option value="TRUE_FALSE">True / False</option>
                <option value="SHORT_ANSWER">Short Answer</option>
              </select>
            </div>
            <div>
              <label className="block font-semibold text-slate-700 mb-1">Marks</label>
              <input
                type="number"
                min={0.5}
                step={0.5}
                required
                value={qForm.marks}
                onChange={(e) => setQForm((prev) => ({ ...prev, marks: Number(e.target.value) || 1 }))}
                className="w-full px-3 py-2 border border-slate-300 rounded-xl tabular-nums"
              />
            </div>
          </div>

          <div className="text-xs">
            <label className="block font-semibold text-slate-700 mb-1">Question Prompt *</label>
            <textarea
              rows={3}
              required
              value={qForm.question_text}
              onChange={(e) => setQForm((prev) => ({ ...prev, question_text: e.target.value }))}
              placeholder="Enter the question stem clearly..."
              className="w-full px-3 py-2 border border-slate-300 rounded-xl"
            />
          </div>

          <div className="text-xs space-y-1.5">
            <label className="block font-semibold text-slate-700">Optional Diagram / Image</label>
            <div className="flex items-center gap-2">
              <label className="px-3 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-700 font-semibold cursor-pointer inline-flex items-center gap-1.5">
                <Upload className="w-3.5 h-3.5" />
                <span>Upload Image</span>
                <input
                  type="file"
                  accept="image/*"
                  className="hidden"
                  onChange={(e) => handleDiagramUpload(e.target.files?.[0])}
                />
              </label>
              {qForm.question_image_url && (
                <button
                  type="button"
                  onClick={() => setQForm((prev) => ({ ...prev, question_image_url: '' }))}
                  className="text-rose-600 font-semibold hover:underline cursor-pointer"
                >
                  Remove
                </button>
              )}
            </div>
            {qForm.question_image_url && (
              <img
                src={qForm.question_image_url}
                alt="Question diagram preview"
                className="max-h-32 rounded-lg border border-slate-200 object-contain"
              />
            )}
          </div>

          {qForm.question_type === 'MCQ' && (
            <div className="space-y-2 text-xs">
              {(['a', 'b', 'c', 'd', 'e'] as const).map((letter) => {
                const key = `option_${letter}` as keyof typeof qForm;
                const required = letter === 'a' || letter === 'b';
                return (
                  <div key={letter} className="flex items-center gap-2">
                    <span className="w-6 h-6 rounded-lg bg-slate-100 text-slate-700 font-bold flex items-center justify-center shrink-0 uppercase">
                      {letter}
                    </span>
                    <input
                      type="text"
                      required={required}
                      value={String(qForm[key] || '')}
                      onChange={(e) => setQForm((prev) => ({ ...prev, [key]: e.target.value }))}
                      placeholder={required ? `Option ${letter.toUpperCase()} *` : `Option ${letter.toUpperCase()} (optional)`}
                      className="flex-1 px-3 py-2 border border-slate-300 rounded-xl"
                    />
                  </div>
                );
              })}
              <div>
                <label className="block font-semibold text-slate-700 mb-1">Correct Option *</label>
                <select
                  value={qForm.correct_answer}
                  onChange={(e) => setQForm((prev) => ({ ...prev, correct_answer: e.target.value }))}
                  className="w-full px-3 py-2 border border-slate-300 rounded-xl bg-white font-bold"
                >
                  <option value="A">Option A</option>
                  <option value="B">Option B</option>
                  {qForm.option_c.trim() && <option value="C">Option C</option>}
                  {qForm.option_d.trim() && <option value="D">Option D</option>}
                  {qForm.option_e.trim() && <option value="E">Option E</option>}
                </select>
              </div>
            </div>
          )}

          {qForm.question_type === 'TRUE_FALSE' && (
            <div className="text-xs">
              <label className="block font-semibold text-slate-700 mb-1">Correct Answer *</label>
              <select
                value={qForm.correct_answer}
                onChange={(e) => setQForm((prev) => ({ ...prev, correct_answer: e.target.value }))}
                className="w-full px-3 py-2 border border-slate-300 rounded-xl bg-white font-bold"
              >
                <option value="TRUE">TRUE</option>
                <option value="FALSE">FALSE</option>
              </select>
            </div>
          )}

          {qForm.question_type === 'SHORT_ANSWER' && (
            <div className="text-xs">
              <label className="block font-semibold text-slate-700 mb-1">
                Accepted Answer(s) * <span className="font-normal text-slate-500">(separate variants with |)</span>
              </label>
              <input
                type="text"
                required
                value={qForm.correct_answer}
                onChange={(e) => setQForm((prev) => ({ ...prev, correct_answer: e.target.value }))}
                placeholder="e.g. Abuja|FCT Abuja"
                className="w-full px-3 py-2 border border-slate-300 rounded-xl"
              />
            </div>
          )}

          <div className="text-xs">
            <label className="block font-semibold text-slate-700 mb-1">Answer Explanation (Optional)</label>
            <input
              type="text"
              value={qForm.explanation}
              onChange={(e) => setQForm((prev) => ({ ...prev, explanation: e.target.value }))}
              placeholder="Shown to students when they check their result"
              className="w-full px-3 py-2 border border-slate-300 rounded-xl"
            />
          </div>

          <div className="flex items-center justify-end gap-2 pt-3 border-t border-slate-100">
            <button
              type="button"
              onClick={() => setQuestionModalOpen(false)}
              className="px-4 py-2 rounded-xl bg-slate-100 text-slate-700 text-xs font-bold cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={saving}
              className="px-5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-60"
            >
              <Save className="w-3.5 h-3.5" />
              <span>{saving ? 'Saving...' : editingQuestion ? 'Update Question' : 'Add Question'}</span>
            </button>
          </div>
        </form>
      </div>
    );
  }

  // ============================================================================
  // SHARED MODAL: CREATE / EDIT EXAM SETTINGS
  // ============================================================================
  function renderExamModal() {
    return (
      <div className="fixed inset-0 z-50 bg-slate-950/60 flex items-center justify-center p-4">
        <form
          onSubmit={handleSaveExam}
          className="bg-white rounded-2xl border border-slate-200 w-full max-w-2xl max-h-[90vh] overflow-y-auto p-6 space-y-4"
        >
          <div className="flex items-center justify-between border-b border-slate-100 pb-3">
            <h3 className="text-base font-bold text-slate-900">
              {editingExam ? 'Edit CBT Examination Settings' : 'Create Manual CBT Examination'}
            </h3>
            <button type="button" onClick={() => setExamModalOpen(false)} className="cursor-pointer text-slate-500">
              <X className="w-5 h-5" />
            </button>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3.5 text-xs">
            <div className="sm:col-span-2">
              <label className="block font-semibold text-slate-700 mb-1">Exam Title *</label>
              <input
                type="text"
                required
                value={examForm.title}
                onChange={(e) => setExamForm((prev) => ({ ...prev, title: e.target.value }))}
                placeholder="e.g. 1st Term JSS 1 Mathematics CBT Examination"
                className="w-full px-3 py-2 border border-slate-300 rounded-xl"
              />
            </div>

            <div>
              <label className="block font-semibold text-slate-700 mb-1">Subject *</label>
              {subjects.length > 0 && (
                <select
                  value={examForm.subject_id}
                  onChange={(e) => {
                    const id = e.target.value;
                    const found = subjects.find((s) => s.id === id);
                    setExamForm((prev) => ({
                      ...prev,
                      subject_id: id,
                      subject_name: found ? found.name : prev.subject_name,
                    }));
                  }}
                  className="w-full px-3 py-2 border border-slate-300 rounded-xl bg-white mb-1.5"
                >
                  <option value="">Custom Subject Name...</option>
                  {subjects.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name} ({s.code})
                    </option>
                  ))}
                </select>
              )}
              <input
                type="text"
                required
                value={examForm.subject_name}
                onChange={(e) => setExamForm((prev) => ({ ...prev, subject_name: e.target.value }))}
                placeholder="e.g. Mathematics, English Language, Biology"
                className="w-full px-3 py-2 border border-slate-300 rounded-xl"
              />
            </div>

            <div>
              <label className="block font-semibold text-slate-700 mb-1">Target Class Scope *</label>
              <select
                value={examForm.class_id}
                onChange={(e) => setExamForm((prev) => ({ ...prev, class_id: e.target.value }))}
                className="w-full px-3 py-2 border border-slate-300 rounded-xl bg-white"
              >
                <option value="ALL">All Classes (School-Wide CBT)</option>
                {classes.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name} {c.level ? `(${c.level})` : ''}
                  </option>
                ))}
              </select>
              <p className="text-[11px] text-slate-500 mt-1">
                Students only see CBT exams assigned to their class or All Classes.
              </p>
            </div>

            <div>
              <label className="block font-semibold text-slate-700 mb-1">Exam Mode</label>
              <select
                value={examForm.exam_mode}
                onChange={(e) => setExamForm((prev) => ({ ...prev, exam_mode: e.target.value as CbtExamMode }))}
                className="w-full px-3 py-2 border border-slate-300 rounded-xl bg-white"
              >
                {Object.entries(EXAM_MODE_LABELS).map(([k, label]) => (
                  <option key={k} value={k}>
                    {label}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block font-semibold text-slate-700 mb-1">Duration (Minutes) *</label>
              <input
                type="number"
                min={1}
                max={300}
                required
                value={examForm.duration_minutes}
                onChange={(e) => setExamForm((prev) => ({ ...prev, duration_minutes: Number(e.target.value) || 30 }))}
                className="w-full px-3 py-2 border border-slate-300 rounded-xl tabular-nums"
              />
            </div>

            <div>
              <label className="block font-semibold text-slate-700 mb-1">Pass Mark (%)</label>
              <input
                type="number"
                min={0}
                max={100}
                value={examForm.pass_mark_percent}
                onChange={(e) => setExamForm((prev) => ({ ...prev, pass_mark_percent: Number(e.target.value) || 50 }))}
                className="w-full px-3 py-2 border border-slate-300 rounded-xl tabular-nums"
              />
            </div>

            <div>
              <label className="block font-semibold text-slate-700 mb-1">Max Attempts per Student</label>
              <input
                type="number"
                min={1}
                max={10}
                value={examForm.max_attempts}
                onChange={(e) => setExamForm((prev) => ({ ...prev, max_attempts: Number(e.target.value) || 1 }))}
                className="w-full px-3 py-2 border border-slate-300 rounded-xl tabular-nums"
              />
            </div>

            <div>
              <label className="block font-semibold text-slate-700 mb-1">Optional Exam Access PIN</label>
              <input
                type="text"
                value={examForm.access_code}
                onChange={(e) => setExamForm((prev) => ({ ...prev, access_code: e.target.value.toUpperCase() }))}
                placeholder="Leave blank for open entry"
                className="w-full px-3 py-2 border border-slate-300 rounded-xl font-mono uppercase"
              />
            </div>

            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="block font-semibold text-slate-700 mb-1">Opens At (Optional)</label>
                <input
                  type="datetime-local"
                  value={examForm.starts_at}
                  onChange={(e) => setExamForm((prev) => ({ ...prev, starts_at: e.target.value }))}
                  className="w-full px-2.5 py-2 border border-slate-300 rounded-xl"
                />
              </div>
              <div>
                <label className="block font-semibold text-slate-700 mb-1">Closes At (Optional)</label>
                <input
                  type="datetime-local"
                  value={examForm.ends_at}
                  onChange={(e) => setExamForm((prev) => ({ ...prev, ends_at: e.target.value }))}
                  className="w-full px-2.5 py-2 border border-slate-300 rounded-xl"
                />
              </div>
            </div>

            <div className="sm:col-span-2">
              <label className="block font-semibold text-slate-700 mb-1">Exam Instructions for Students</label>
              <textarea
                rows={2}
                value={examForm.instructions}
                onChange={(e) => setExamForm((prev) => ({ ...prev, instructions: e.target.value }))}
                className="w-full px-3 py-2 border border-slate-300 rounded-xl"
              />
            </div>

            <div className="sm:col-span-2 grid grid-cols-1 sm:grid-cols-2 gap-3 pt-2 border-t border-slate-100">
              <div>
                <label className="block font-semibold text-slate-700 mb-1">Linked Term Result / Report Card</label>
                <select
                  value={examForm.linked_examination_id}
                  onChange={(e) =>
                    setExamForm((prev) => ({
                      ...prev,
                      linked_examination_id: e.target.value,
                      sync_score_target: e.target.value
                        ? prev.sync_score_target === 'NONE'
                          ? 'EXAM'
                          : prev.sync_score_target
                        : 'NONE',
                    }))
                  }
                  className="w-full px-3 py-2 border border-slate-300 rounded-xl bg-white"
                >
                  <option value="">Not linked (Manual sync later)</option>
                  {reportExams.map((ex) => (
                    <option key={ex.id} value={ex.id}>
                      {ex.title} {ex.class_name ? `(${ex.class_name})` : ''}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block font-semibold text-slate-700 mb-1">Result Score Column</label>
                <select
                  value={examForm.sync_score_target}
                  disabled={!examForm.linked_examination_id}
                  onChange={(e) => setExamForm((prev) => ({ ...prev, sync_score_target: e.target.value as any }))}
                  className="w-full px-3 py-2 border border-slate-300 rounded-xl bg-white disabled:bg-slate-50"
                >
                  <option value="EXAM">Exam Score Column</option>
                  <option value="CA">Continuous Assessment (CA)</option>
                  <option value="NONE">Do Not Auto-Sync</option>
                </select>
              </div>
            </div>

            <div className="sm:col-span-2 flex flex-wrap gap-4 pt-1">
              <label className="inline-flex items-center gap-2 font-semibold text-slate-700 cursor-pointer">
                <input
                  type="checkbox"
                  checked={examForm.shuffle_questions}
                  onChange={(e) => setExamForm((prev) => ({ ...prev, shuffle_questions: e.target.checked }))}
                />
                <span>Shuffle question order per student</span>
              </label>
              <label className="inline-flex items-center gap-2 font-semibold text-slate-700 cursor-pointer">
                <input
                  type="checkbox"
                  checked={examForm.show_result_immediately}
                  onChange={(e) => setExamForm((prev) => ({ ...prev, show_result_immediately: e.target.checked }))}
                />
                <span>Let students check score right after finishing</span>
              </label>
              <label className="inline-flex items-center gap-2 font-semibold text-slate-700 cursor-pointer">
                <input
                  type="checkbox"
                  checked={examForm.show_correct_answers}
                  onChange={(e) => setExamForm((prev) => ({ ...prev, show_correct_answers: e.target.checked }))}
                />
                <span>Show correct answers &amp; explanations</span>
              </label>
              <label className="inline-flex items-center gap-2 font-semibold text-slate-700 cursor-pointer">
                <input
                  type="checkbox"
                  checked={examForm.rewards_enabled}
                  onChange={(e) => setExamForm((prev) => ({ ...prev, rewards_enabled: e.target.checked }))}
                />
                <span>Award XP, Merit Badges &amp; Certificates</span>
              </label>
              <label className="inline-flex items-center gap-2 font-semibold text-emerald-800 cursor-pointer">
                <input
                  type="checkbox"
                  disabled={!examForm.linked_examination_id}
                  checked={examForm.auto_sync_to_results && Boolean(examForm.linked_examination_id)}
                  onChange={(e) => setExamForm((prev) => ({ ...prev, auto_sync_to_results: e.target.checked }))}
                />
                <span>Auto-reflect CBT scores into official results on submit</span>
              </label>
            </div>
          </div>

          <div className="flex items-center justify-end gap-2 pt-3 border-t border-slate-100">
            <button
              type="button"
              onClick={() => setExamModalOpen(false)}
              className="px-4 py-2 rounded-xl bg-slate-100 text-slate-700 text-xs font-bold cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={saving}
              className="px-5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold cursor-pointer disabled:opacity-50"
            >
              {saving ? 'Saving...' : editingExam ? 'Save Changes' : 'Create Exam & Open Studio'}
            </button>
          </div>
        </form>
      </div>
    );
  }

  // ============================================================================
  // RENDER 1: SELECTED EXAM STUDIO (CLEAN FULL-WIDTH QUESTION BANK + LIVE RESULTS)
  // ============================================================================
  if (selectedExam) {
    return (
      <div className="space-y-6">
        {/* Studio Header */}
        <div className="bg-white rounded-2xl border border-slate-200 p-5 sm:p-6 space-y-4">
          <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
            <div className="space-y-1 min-w-0">
              <button
                type="button"
                onClick={() => setSelectedExam(null)}
                className="text-xs font-bold text-slate-500 hover:text-slate-900 inline-flex items-center gap-1.5 cursor-pointer mb-1"
              >
                <ArrowLeft className="w-3.5 h-3.5" />
                <span>Back to School CBT Centre</span>
              </button>
              <div className="flex flex-wrap items-center gap-2.5">
                <h2 className="text-xl font-bold text-slate-900 tracking-tight break-words">{selectedExam.title}</h2>
                <span
                  className={`text-xs font-bold px-2.5 py-0.5 rounded-md ${
                    selectedExam.status === 'PUBLISHED'
                      ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                      : selectedExam.status === 'CLOSED'
                        ? 'bg-slate-100 text-slate-700 border border-slate-200'
                        : 'bg-amber-50 text-amber-800 border border-amber-200'
                  }`}
                >
                  {selectedExam.status === 'PUBLISHED' ? 'LIVE FOR STUDENTS' : selectedExam.status}
                </span>
              </div>
              <p className="text-xs text-slate-600 tabular-nums">
                {selectedExam.subject_name} · Class: <strong className="text-slate-800">{selectedExam.class_name || 'All Classes'}</strong> ·{' '}
                {selectedExam.duration_minutes} mins · {questions.length} question(s) · {selectedExam.total_marks} marks · Pass: {selectedExam.pass_mark_percent}%
                {selectedExam.access_code ? ` · PIN: ${selectedExam.access_code}` : ''}
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <button
                type="button"
                disabled={questions.length === 0}
                onClick={() => openStudentPreview(selectedExam, questions)}
                className="px-3.5 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap disabled:opacity-40"
              >
                <Play className="w-3.5 h-3.5 text-emerald-600" />
                <span>Preview as Student</span>
              </button>
              <button
                type="button"
                onClick={() => openEditExamModal(selectedExam)}
                className="px-3.5 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
              >
                <Edit2 className="w-3.5 h-3.5" />
                <span>Settings</span>
              </button>
              {selectedExam.status !== 'PUBLISHED' ? (
                <button
                  type="button"
                  onClick={() => handleToggleExamStatus(selectedExam, 'PUBLISHED')}
                  className="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
                >
                  <Send className="w-3.5 h-3.5" />
                  <span>Publish for Students</span>
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => handleToggleExamStatus(selectedExam, 'CLOSED')}
                  className="px-4 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
                >
                  <span>Close Exam</span>
                </button>
              )}
            </div>
          </div>

          {/* Studio Sub-Tabs */}
          <div className="flex flex-wrap items-center justify-between gap-3 pt-3 border-t border-slate-100">
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setStudioTab('questions')}
                className={`px-4 py-2 rounded-xl text-xs font-bold cursor-pointer transition whitespace-nowrap ${
                  studioTab === 'questions' ? 'bg-slate-900 text-white' : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                }`}
              >
                Questions ({questions.length})
              </button>
              <button
                type="button"
                onClick={() => {
                  setStudioTab('results');
                  loadExamStudio(selectedExam, 'results');
                }}
                className={`px-4 py-2 rounded-xl text-xs font-bold cursor-pointer transition whitespace-nowrap ${
                  studioTab === 'results' ? 'bg-slate-900 text-white' : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                }`}
              >
                Student Scores &amp; Analytics ({resultsData?.summary.completed_count ?? 0})
              </button>
            </div>

            {studioTab === 'questions' && (
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => {
                    setAiBankForm({
                      question_count: 10,
                      curriculum_standard: selectedExam.curriculum_standard || 'BLENDED_GLOBAL',
                      difficulty_level: (selectedExam.difficulty_level as any) || 'STANDARD',
                      topic_focus: selectedExam.topic_focus || '',
                      replace_existing: false,
                    });
                    setAiBankModalOpen(true);
                  }}
                  className="px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
                >
                  <Sparkles className="w-3.5 h-3.5" />
                  <span>Generate More Questions</span>
                </button>
                <button
                  type="button"
                  onClick={openAddQuestionModal}
                  className="px-3.5 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>Add Manually</span>
                </button>
                <button
                  type="button"
                  onClick={() => setBulkModalOpen(true)}
                  className="px-3.5 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
                >
                  <FileSpreadsheet className="w-3.5 h-3.5" />
                  <span>Bulk Importer</span>
                </button>
              </div>
            )}
          </div>
        </div>

        {/* Helpful Live Status Hint for Admin */}
        {selectedExam.status === 'PUBLISHED' && (
          <div className="bg-emerald-50 border border-emerald-200 rounded-xl px-4 py-3 flex flex-wrap items-center justify-between gap-2 text-xs text-emerald-900">
            <span>
              <strong>Live for {selectedExam.class_name || 'All Classes'}:</strong> Students sign in to{' '}
              <strong>Student Portal → CBT Exam Hall</strong>, answer all {questions.length} question(s), and click{' '}
              <strong>Check My Result &amp; Score</strong> to view their score immediately.
            </span>
            <button
              type="button"
              onClick={() => openStudentPreview(selectedExam, questions)}
              className="font-bold text-emerald-800 underline hover:text-emerald-950 cursor-pointer whitespace-nowrap"
            >
              Test as Student →
            </button>
          </div>
        )}

        {feedback && (
          <div
            className={`p-3.5 rounded-xl border text-xs font-semibold flex items-center justify-between gap-3 ${
              feedback.type === 'ok'
                ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
                : 'bg-rose-50 border-rose-200 text-rose-800'
            }`}
          >
            <span className="flex items-center gap-2">
              {feedback.type === 'ok' ? (
                <CheckCircle2 className="w-4 h-4 shrink-0" />
              ) : (
                <AlertCircle className="w-4 h-4 shrink-0" />
              )}
              <span>{feedback.text}</span>
            </span>
            <button type="button" onClick={() => setFeedback(null)} className="cursor-pointer">
              <X className="w-4 h-4" />
            </button>
          </div>
        )}

        {/* TAB 1: CLEAN FULL-WIDTH QUESTION BANK */}
        {studioTab === 'questions' && (
          <div className="bg-white rounded-2xl border border-slate-200 p-5 sm:p-6 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-sm font-bold text-slate-900">
                  Exam Questions ({questions.length})
                </h3>
                <p className="text-xs text-slate-500">
                  Review, regenerate any single question with one click, edit, or add more questions anytime.
                </p>
              </div>
              <span className="text-xs font-bold text-slate-600 tabular-nums">
                Total Marks: {selectedExam.total_marks}
              </span>
            </div>

            {studioLoading ? (
              <div className="py-12 text-center text-xs text-slate-500 flex items-center justify-center gap-2">
                <Loader2 className="w-4 h-4 animate-spin text-emerald-600" />
                <span>Loading questions...</span>
              </div>
            ) : questions.length === 0 ? (
              <div className="py-12 text-center space-y-3 border border-dashed border-slate-200 rounded-xl p-6">
                <Sparkles className="w-8 h-8 text-emerald-600 mx-auto" />
                <p className="text-sm font-bold text-slate-900">No questions in this exam yet</p>
                <p className="text-xs text-slate-500 max-w-md mx-auto">
                  Generate curriculum-standard questions automatically, add manually, or paste existing questions using the Bulk Importer.
                </p>
                <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                  <button
                    type="button"
                    onClick={() => setAiBankModalOpen(true)}
                    className="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer"
                  >
                    <Sparkles className="w-3.5 h-3.5" />
                    <span>Auto-Generate Questions</span>
                  </button>
                  <button
                    type="button"
                    onClick={openAddQuestionModal}
                    className="px-4 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs font-bold cursor-pointer"
                  >
                    Add Manually
                  </button>
                </div>
              </div>
            ) : (
              <div className="space-y-3">
                {questions.map((q, index) => (
                  <div
                    key={q.id}
                    className="p-4 rounded-xl border border-slate-200 bg-slate-50/50 hover:border-slate-300 transition space-y-2.5 text-xs"
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="space-y-1 min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2 text-[11px] font-bold text-slate-500 tabular-nums">
                          <span className="text-slate-900">Q{index + 1}</span>
                          <span>·</span>
                          <span>{q.question_type}</span>
                          <span>·</span>
                          <span>
                            {q.marks} mark{q.marks === 1 ? '' : 's'}
                          </span>
                          {q.topic_tag && (
                            <>
                              <span>·</span>
                              <span className="text-emerald-700">{q.topic_tag}</span>
                            </>
                          )}
                          {q.cognitive_level && (
                            <>
                              <span>·</span>
                              <span className="text-slate-500">{q.cognitive_level}</span>
                            </>
                          )}
                        </div>
                        <p className="text-sm font-semibold text-slate-900 break-words leading-relaxed">
                          {q.question_text}
                        </p>
                      </div>
                      <div className="flex items-center gap-1 shrink-0">
                        <button
                          type="button"
                          disabled={regeneratingQid === q.id}
                          onClick={() => handleRegenerateQuestion(q.id)}
                          className="px-2.5 py-1.5 rounded-lg text-emerald-700 hover:bg-emerald-50 font-semibold inline-flex items-center gap-1 cursor-pointer disabled:opacity-40 whitespace-nowrap"
                          title="Replace this question with a fresh generated question"
                        >
                          <Sparkles className={`w-3.5 h-3.5 ${regeneratingQid === q.id ? 'animate-spin' : ''}`} />
                          <span className="hidden sm:inline">{regeneratingQid === q.id ? 'Replacing...' : 'Replace'}</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => openEditQuestionModal(q)}
                          className="p-1.5 rounded-lg text-slate-500 hover:text-slate-900 hover:bg-white cursor-pointer"
                          title="Edit question"
                        >
                          <Edit2 className="w-3.5 h-3.5" />
                        </button>
                        <button
                          type="button"
                          onClick={() => handleDeleteQuestion(q.id)}
                          className="p-1.5 rounded-lg text-slate-500 hover:text-rose-600 hover:bg-white cursor-pointer"
                          title="Delete question"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </div>

                    {q.question_image_url && (
                      <img
                        src={q.question_image_url}
                        alt={`Question ${index + 1} diagram`}
                        className="max-h-36 rounded-lg border border-slate-200 object-contain bg-white"
                      />
                    )}

                    {q.question_type === 'MCQ' && (
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-1.5 pt-1">
                        {(['A', 'B', 'C', 'D', 'E'] as const).map((ltr) => {
                          const val = (q as any)[`option_${ltr.toLowerCase()}`];
                          if (!val) return null;
                          const isCorrect = String(q.correct_answer || '').toUpperCase() === ltr;
                          return (
                            <div
                              key={ltr}
                              className={`px-3 py-1.5 rounded-lg border ${
                                isCorrect
                                  ? 'bg-emerald-50 border-emerald-300 text-emerald-900 font-bold'
                                  : 'bg-white border-slate-200 text-slate-700'
                              }`}
                            >
                              <span className="font-bold mr-1.5">{ltr}.</span>
                              <span>{val}</span>
                              {isCorrect && <span className="ml-1.5 text-emerald-700">✓</span>}
                            </div>
                          );
                        })}
                      </div>
                    )}

                    {q.question_type !== 'MCQ' && (
                      <p className="text-emerald-800 font-bold">
                        Correct Answer: <span className="font-mono">{q.correct_answer}</span>
                      </p>
                    )}

                    {q.explanation && (
                      <p className="text-[11px] text-slate-600 bg-white px-3 py-2 rounded-lg border border-slate-200/70">
                        <strong className="text-slate-800">Explanation:</strong> {q.explanation}
                      </p>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* TAB 2: LIVE RESULTS, ANALYTICS & REPORT CARD SYNC */}
        {studioTab === 'results' && resultsData && (
          <div className="space-y-6">
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
              <div className="bg-white rounded-2xl border border-slate-200 p-4">
                <p className="text-xs font-semibold text-slate-500">Completed Submissions</p>
                <p className="text-2xl font-black text-slate-900 tabular-nums mt-1">
                  {resultsData.summary.completed_count}
                </p>
                <p className="text-[11px] text-slate-500 mt-0.5 tabular-nums">
                  {resultsData.summary.in_progress_count} in progress
                </p>
              </div>
              <div className="bg-white rounded-2xl border border-slate-200 p-4">
                <p className="text-xs font-semibold text-slate-500">Class Average Score</p>
                <p className="text-2xl font-black text-slate-900 tabular-nums mt-1">
                  {resultsData.summary.average_percentage}%
                </p>
                <p className="text-[11px] text-slate-500 mt-0.5 tabular-nums">
                  Pass mark: {selectedExam.pass_mark_percent}%
                </p>
              </div>
              <div className="bg-white rounded-2xl border border-slate-200 p-4">
                <p className="text-xs font-semibold text-slate-500">Pass Rate</p>
                <p className="text-2xl font-black text-emerald-700 tabular-nums mt-1">
                  {resultsData.summary.pass_rate_percent}%
                </p>
                <p className="text-[11px] text-slate-500 mt-0.5 tabular-nums">
                  {resultsData.summary.passed_count} passed
                </p>
              </div>
              <div className="bg-white rounded-2xl border border-slate-200 p-4">
                <p className="text-xs font-semibold text-slate-500">Highest / Lowest</p>
                <p className="text-2xl font-black text-slate-900 tabular-nums mt-1">
                  {resultsData.summary.highest_percentage}%
                </p>
                <p className="text-[11px] text-slate-500 mt-0.5 tabular-nums">
                  Lowest: {resultsData.summary.lowest_percentage}%
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-3 bg-white rounded-2xl border border-slate-200 p-4">
              <div className="text-xs text-slate-600">
                <strong className="text-slate-900">Report Card Integration:</strong> Sync completed CBT scores directly into any termly Examination&apos;s CA or Exam score column.
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => loadExamStudio(selectedExam, 'results')}
                  className="px-3 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer"
                >
                  <RefreshCw className="w-3.5 h-3.5" />
                  <span>Refresh</span>
                </button>
                <button
                  type="button"
                  onClick={handleExportCsv}
                  className="px-3.5 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer"
                >
                  <Download className="w-3.5 h-3.5" />
                  <span>Export CSV</span>
                </button>
                <button
                  type="button"
                  onClick={handleOpenSyncModal}
                  disabled={resultsData.summary.completed_count === 0}
                  className="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                >
                  <ArrowUpRight className="w-3.5 h-3.5" />
                  <span>Sync Scores to Report Card</span>
                </button>
              </div>
            </div>

            <div className="bg-white rounded-2xl border border-slate-200 overflow-hidden">
              <div className="px-5 py-4 border-b border-slate-100">
                <h3 className="text-sm font-bold text-slate-900">Student Submissions Leaderboard</h3>
              </div>
              {resultsData.attempts.length === 0 ? (
                <p className="p-8 text-center text-xs text-slate-500">
                  No student has submitted this CBT exam yet. Once students complete the test, their scores appear here live.
                </p>
              ) : (
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="bg-slate-50 text-slate-500 uppercase text-[11px] border-b border-slate-200">
                      <tr>
                        <th className="py-3 px-4">Student</th>
                        <th className="py-3 px-3">Class</th>
                        <th className="py-3 px-3">Status</th>
                        <th className="py-3 px-3 text-right">Score</th>
                        <th className="py-3 px-3 text-right">%</th>
                        <th className="py-3 px-3">Grade</th>
                        <th className="py-3 px-3">Duration</th>
                        <th className="py-3 px-3">Focus</th>
                        <th className="py-3 px-4 text-right">Actions</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 tabular-nums">
                      {resultsData.attempts.map((a) => (
                        <tr key={a.id} className="hover:bg-slate-50/70">
                          <td className="py-3 px-4">
                            <p className="font-bold text-slate-900">{a.student_name}</p>
                            <p className="text-[11px] font-mono text-slate-500">{a.admission_number || '—'}</p>
                          </td>
                          <td className="py-3 px-3 text-slate-700">{a.class_name || '—'}</td>
                          <td className="py-3 px-3">
                            <span className="font-semibold text-slate-700">
                              {a.status === 'IN_PROGRESS' ? 'In Progress' : a.synced_to_report_card ? 'Synced' : 'Submitted'}
                            </span>
                          </td>
                          <td className="py-3 px-3 text-right font-bold text-slate-900">
                            {a.score_obtained} / {a.max_score}
                          </td>
                          <td className="py-3 px-3 text-right font-bold">
                            <span className={a.passed ? 'text-emerald-700' : 'text-rose-700'}>{a.percentage}%</span>
                          </td>
                          <td className="py-3 px-3 font-bold text-slate-900">{a.grade || '—'}</td>
                          <td className="py-3 px-3 text-slate-600">{formatSeconds(a.time_spent_seconds)}</td>
                          <td className="py-3 px-3">
                            <span className={a.tab_switch_count > 0 ? 'text-amber-700 font-bold' : 'text-slate-500'}>
                              {a.tab_switch_count} switch{a.tab_switch_count === 1 ? '' : 'es'}
                            </span>
                          </td>
                          <td className="py-3 px-4 text-right">
                            <div className="inline-flex items-center gap-1.5">
                              {a.status !== 'IN_PROGRESS' && (
                                <button
                                  type="button"
                                  onClick={() => handleInspectAttempt(a.id)}
                                  className="px-2.5 py-1 rounded-lg bg-slate-100 hover:bg-slate-200 text-slate-800 font-semibold cursor-pointer inline-flex items-center gap-1"
                                >
                                  <Eye className="w-3.5 h-3.5" />
                                  <span>Review</span>
                                </button>
                              )}
                              {isAdmin && (
                                <button
                                  type="button"
                                  onClick={() => handleResetAttempt(a.id)}
                                  className="px-2.5 py-1 rounded-lg bg-amber-50 hover:bg-amber-100 text-amber-800 font-semibold cursor-pointer inline-flex items-center gap-1"
                                  title="Allow student to retake this CBT exam"
                                >
                                  <RotateCcw className="w-3.5 h-3.5" />
                                  <span>Reset</span>
                                </button>
                              )}
                            </div>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>

            {resultsData.questionAnalytics.length > 0 && (
              <div className="bg-white rounded-2xl border border-slate-200 p-5 space-y-3">
                <h3 className="text-sm font-bold text-slate-900 flex items-center gap-2">
                  <BarChart3 className="w-4 h-4 text-emerald-600" />
                  <span>Question Difficulty &amp; Accuracy Breakdown</span>
                </h3>
                <div className="space-y-2.5">
                  {resultsData.questionAnalytics.map((qa) => (
                    <div key={qa.question_id} className="space-y-1 text-xs">
                      <div className="flex items-center justify-between gap-3">
                        <p className="text-slate-800 font-medium truncate">
                          <strong className="text-slate-900">Q{qa.question_number}.</strong> {qa.question_text}
                        </p>
                        <span className="font-bold text-slate-700 tabular-nums shrink-0">
                          {qa.accuracy_percent}% correct ({qa.correct_count}/{resultsData.summary.completed_count})
                        </span>
                      </div>
                      <div className="w-full h-2 rounded-full bg-slate-100 overflow-hidden">
                        <div
                          className={`h-full rounded-full ${
                            qa.accuracy_percent >= 70
                              ? 'bg-emerald-600'
                              : qa.accuracy_percent >= 45
                                ? 'bg-amber-500'
                                : 'bg-rose-500'
                          }`}
                          style={{ width: `${Math.min(100, Math.max(0, qa.accuracy_percent))}%` }}
                        />
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        {/* SMART BULK QUESTION IMPORTER MODAL */}
        {bulkModalOpen && (
          <div className="fixed inset-0 z-50 bg-slate-950/60 flex items-center justify-center p-4">
            <div className="bg-white rounded-2xl border border-slate-200 w-full max-w-2xl max-h-[90vh] overflow-y-auto p-6 space-y-4">
              <div className="flex items-center justify-between">
                <h3 className="text-base font-bold text-slate-900">Smart Bulk CBT Question Importer</h3>
                <button type="button" onClick={() => setBulkModalOpen(false)} className="cursor-pointer text-slate-500">
                  <X className="w-5 h-5" />
                </button>
              </div>
              <p className="text-xs text-slate-600 leading-relaxed">
                Paste multiple WAEC/JAMB-style numbered questions (with <code className="font-mono">A.</code>–
                <code className="font-mono">D.</code> and <code className="font-mono">Answer: B</code>) or CSV rows.
              </p>
              <div className="flex items-center justify-between">
                <span className="text-xs font-bold text-slate-700">Raw Questions Text or CSV</span>
                <button
                  type="button"
                  onClick={() => setBulkRawText(SAMPLE_BULK_QUESTIONS)}
                  className="text-xs font-bold text-emerald-700 hover:underline cursor-pointer"
                >
                  Load Sample Format
                </button>
              </div>
              <textarea
                rows={11}
                value={bulkRawText}
                onChange={(e) => setBulkRawText(e.target.value)}
                placeholder={SAMPLE_BULK_QUESTIONS}
                className="w-full p-3 border border-slate-300 rounded-xl font-mono text-xs"
              />
              <div className="flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setBulkModalOpen(false)}
                  className="px-4 py-2 rounded-xl bg-slate-100 text-slate-700 text-xs font-bold cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={bulkImporting || !bulkRawText.trim()}
                  onClick={handleBulkImport}
                  className="px-5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold cursor-pointer disabled:opacity-50"
                >
                  {bulkImporting ? 'Importing Questions...' : 'Parse & Import Questions'}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* SYNC SCORES TO REPORT CARD MODAL */}
        {syncModalOpen && (
          <div className="fixed inset-0 z-50 bg-slate-950/60 flex items-center justify-center p-4">
            <form
              onSubmit={handleSyncScores}
              className="bg-white rounded-2xl border border-slate-200 w-full max-w-md p-6 space-y-4"
            >
              <div className="flex items-center justify-between">
                <h3 className="text-base font-bold text-slate-900">Sync CBT Scores to Report Card</h3>
                <button type="button" onClick={() => setSyncModalOpen(false)} className="cursor-pointer text-slate-500">
                  <X className="w-5 h-5" />
                </button>
              </div>
              <p className="text-xs text-slate-600">
                Each student&apos;s best CBT percentage is proportionally scaled to your school&apos;s CA or Exam maximum score.
              </p>
              <div className="space-y-3 text-xs">
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Target Examination *</label>
                  <select
                    required
                    value={syncForm.examination_id}
                    onChange={(e) => setSyncForm((prev) => ({ ...prev, examination_id: e.target.value }))}
                    className="w-full px-3 py-2 border border-slate-300 rounded-xl bg-white"
                  >
                    <option value="">Select an Examination...</option>
                    {reportExams.map((ex) => (
                      <option key={ex.id} value={ex.id}>
                        {ex.title} {ex.class_name ? `(${ex.class_name})` : ''} — {ex.status}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Target Subject *</label>
                  <select
                    required
                    value={syncForm.subject_id}
                    onChange={(e) => setSyncForm((prev) => ({ ...prev, subject_id: e.target.value }))}
                    className="w-full px-3 py-2 border border-slate-300 rounded-xl bg-white"
                  >
                    <option value="">Select Subject from Catalog...</option>
                    {subjects.map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.name} ({s.code})
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Score Column *</label>
                  <select
                    value={syncForm.target}
                    onChange={(e) => setSyncForm((prev) => ({ ...prev, target: e.target.value as 'CA' | 'EXAM' }))}
                    className="w-full px-3 py-2 border border-slate-300 rounded-xl bg-white"
                  >
                    <option value="EXAM">Examination Score Column (e.g. /60)</option>
                    <option value="CA">Continuous Assessment / CA Column (e.g. /40)</option>
                  </select>
                </div>
              </div>
              <div className="flex items-center justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setSyncModalOpen(false)}
                  className="px-4 py-2 rounded-xl bg-slate-100 text-slate-700 text-xs font-bold cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  className="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold cursor-pointer disabled:opacity-50"
                >
                  {saving ? 'Syncing...' : 'Sync Scores Now'}
                </button>
              </div>
            </form>
          </div>
        )}

        {/* ATTEMPT REVIEW MODAL */}
        {reviewModal && (
          <div className="fixed inset-0 z-50 bg-slate-950/60 flex items-center justify-center p-4">
            <div className="bg-white rounded-2xl border border-slate-200 w-full max-w-2xl max-h-[88vh] overflow-y-auto p-6 space-y-4">
              <div className="flex items-center justify-between border-b border-slate-100 pb-3">
                <div>
                  <h3 className="text-base font-bold text-slate-900">
                    {reviewModal.attempt.student_name} — {reviewModal.exam.title}
                  </h3>
                  <p className="text-xs text-slate-600 tabular-nums">
                    Score: {reviewModal.attempt.score_obtained}/{reviewModal.attempt.max_score} (
                    {reviewModal.attempt.percentage}% · Grade {reviewModal.attempt.grade})
                  </p>
                </div>
                <button type="button" onClick={() => setReviewModal(null)} className="cursor-pointer text-slate-500">
                  <X className="w-5 h-5" />
                </button>
              </div>
              <div className="space-y-3 text-xs">
                {(reviewModal.review || []).map((item, i) => (
                  <div
                    key={item.question_id}
                    className={`p-3.5 rounded-xl border ${
                      item.is_correct ? 'bg-emerald-50/50 border-emerald-200' : 'bg-rose-50/40 border-rose-200'
                    }`}
                  >
                    <p className="font-bold text-slate-900">
                      Q{i + 1}. {item.question_text}
                    </p>
                    <p className="mt-1 text-slate-700">
                      Student Answer: <strong>{item.selected_answer || 'Unanswered'}</strong> · Correct Answer:{' '}
                      <strong className="text-emerald-800">{item.correct_answer}</strong> ({item.earned_marks}/{item.marks} marks)
                    </p>
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}

        {/* IN-STUDIO AI QUESTION BANK GENERATOR MODAL */}
        {aiBankModalOpen && (
          <div className="fixed inset-0 z-50 bg-slate-950/60 flex items-center justify-center p-4">
            <form
              onSubmit={handleAiGenerateMoreQuestions}
              className="bg-white rounded-2xl border border-slate-200 w-full max-w-lg p-6 space-y-4"
            >
              <div className="flex items-center justify-between border-b border-slate-100 pb-3">
                <h3 className="text-base font-bold text-slate-900 flex items-center gap-2">
                  <Sparkles className="w-4 h-4 text-emerald-600" />
                  <span>Generate More Standard Questions</span>
                </h3>
                <button type="button" onClick={() => setAiBankModalOpen(false)} className="cursor-pointer text-slate-500">
                  <X className="w-5 h-5" />
                </button>
              </div>
              <p className="text-xs text-slate-600">
                Automatically add curriculum-standard questions for <strong>{selectedExam.subject_name}</strong> (
                {selectedExam.class_name || 'All Classes'}).
              </p>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Curriculum Standard</label>
                  <select
                    value={aiBankForm.curriculum_standard}
                    onChange={(e) => setAiBankForm((p) => ({ ...p, curriculum_standard: e.target.value }))}
                    className="w-full px-3 py-2 border border-slate-300 rounded-xl bg-white"
                  >
                    {standardOptions.map((s: any) => (
                      <option key={s.id} value={s.id}>
                        {s.shortLabel || s.label}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Difficulty Tier</label>
                  <select
                    value={aiBankForm.difficulty_level}
                    onChange={(e) => setAiBankForm((p) => ({ ...p, difficulty_level: e.target.value as any }))}
                    className="w-full px-3 py-2 border border-slate-300 rounded-xl bg-white"
                  >
                    <option value="FOUNDATIONAL">Foundational</option>
                    <option value="STANDARD">Standard Exam</option>
                    <option value="HONORS">Honors / Distinction</option>
                  </select>
                </div>
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Number of Questions</label>
                  <input
                    type="number"
                    min={1}
                    max={35}
                    value={aiBankForm.question_count}
                    onChange={(e) => setAiBankForm((p) => ({ ...p, question_count: Number(e.target.value) || 10 }))}
                    className="w-full px-3 py-2 border border-slate-300 rounded-xl tabular-nums"
                  />
                </div>
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Topic Focus (Optional)</label>
                  <input
                    type="text"
                    value={aiBankForm.topic_focus}
                    onChange={(e) => setAiBankForm((p) => ({ ...p, topic_focus: e.target.value }))}
                    placeholder="e.g. Fractions, Electricity"
                    className="w-full px-3 py-2 border border-slate-300 rounded-xl"
                  />
                </div>
              </div>
              <label className="inline-flex items-center gap-2 text-xs font-semibold text-slate-700 cursor-pointer">
                <input
                  type="checkbox"
                  checked={aiBankForm.replace_existing}
                  onChange={(e) => setAiBankForm((p) => ({ ...p, replace_existing: e.target.checked }))}
                />
                <span>Replace existing questions instead of appending</span>
              </label>
              <div className="flex items-center justify-end gap-2 pt-2 border-t border-slate-100">
                <button
                  type="button"
                  onClick={() => setAiBankModalOpen(false)}
                  className="px-4 py-2 rounded-xl bg-slate-100 text-slate-700 text-xs font-bold cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={aiGenerating}
                  className="px-5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                >
                  {aiGenerating ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Sparkles className="w-3.5 h-3.5" />}
                  <span>{aiGenerating ? 'Generating...' : 'Generate Questions'}</span>
                </button>
              </div>
            </form>
          </div>
        )}

        {renderQuestionModal()}
        {examModalOpen && renderExamModal()}
        {renderStudentPreviewModal()}
      </div>
    );
  }

  // ============================================================================
  // RENDER 2: SCHOOL CBT DIRECTORY WITH INLINE 3-STEP QUICK CBT CREATOR
  // ============================================================================
  return (
    <div className="space-y-6">
      {/* Header + 3-Step Visual Workflow */}
      <div className="bg-white rounded-2xl border border-slate-200 p-5 sm:p-6 space-y-5">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div className="space-y-1">
            <h2 className="text-lg font-bold text-slate-900 flex items-center gap-2">
              <MonitorCheck className="w-5 h-5 text-emerald-600 shrink-0" />
              <span>School CBT Exam Centre</span>
            </h2>
            <p className="text-xs text-slate-600 max-w-2xl">
              Pick a class and subject below — BursarIQ generates standard exam questions automatically, publishes the test to your students, grades submissions, and lets students check their scores right away.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={openCreateExamModal}
              className="px-4 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
            >
              <Plus className="w-4 h-4" />
              <span>Manual Exam</span>
            </button>
          </div>
        </div>

        {/* Simple 3-Step Visual Guide */}
        <div className="grid grid-cols-1 md:grid-cols-3 gap-3 pt-1">
          <div className="rounded-xl bg-slate-50 border border-slate-200/80 p-3.5 flex items-start gap-3">
            <span className="w-6 h-6 rounded-lg bg-slate-900 text-white text-xs font-black flex items-center justify-center shrink-0">
              1
            </span>
            <div className="min-w-0">
              <p className="text-xs font-bold text-slate-900">Choose Class &amp; Subject</p>
              <p className="text-[11px] text-slate-600 mt-0.5">
                Pick the class, subject, and number of questions. No manual typing needed.
              </p>
            </div>
          </div>
          <div className="rounded-xl bg-slate-50 border border-slate-200/80 p-3.5 flex items-start gap-3">
            <span className="w-6 h-6 rounded-lg bg-emerald-600 text-white text-xs font-black flex items-center justify-center shrink-0">
              2
            </span>
            <div className="min-w-0">
              <p className="text-xs font-bold text-slate-900">Questions Generated Instantly</p>
              <p className="text-[11px] text-slate-600 mt-0.5">
                Standard national &amp; international questions are built and published live.
              </p>
            </div>
          </div>
          <div className="rounded-xl bg-slate-50 border border-slate-200/80 p-3.5 flex items-start gap-3">
            <span className="w-6 h-6 rounded-lg bg-slate-900 text-white text-xs font-black flex items-center justify-center shrink-0">
              3
            </span>
            <div className="min-w-0">
              <p className="text-xs font-bold text-slate-900">Students Answer &amp; Check Score</p>
              <p className="text-[11px] text-slate-600 mt-0.5">
                Students sit the test in their portal, submit, and view their score &amp; review.
              </p>
            </div>
          </div>
        </div>

        {/* Main Directory Tabs */}
        <div className="flex flex-wrap items-center justify-between gap-2 pt-3 border-t border-slate-100">
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setDirectoryTab('exams')}
              className={`px-4 py-2 rounded-xl text-xs font-bold cursor-pointer transition whitespace-nowrap ${
                directoryTab === 'exams' ? 'bg-slate-900 text-white' : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
              }`}
            >
              CBT Examinations ({exams.length})
            </button>
            <button
              type="button"
              onClick={() => {
                setDirectoryTab('rewards');
                loadLeaderboard(leaderboardClassFilter);
              }}
              className={`px-4 py-2 rounded-xl text-xs font-bold cursor-pointer transition inline-flex items-center gap-1.5 whitespace-nowrap ${
                directoryTab === 'rewards' ? 'bg-slate-900 text-white' : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
              }`}
            >
              <Trophy className="w-3.5 h-3.5" />
              <span>Honor Roll &amp; Rewards{rewardsLoaded ? ` (${leaderboard.length})` : ''}</span>
            </button>
          </div>

          {directoryTab === 'exams' && (
            <button
              type="button"
              onClick={() => setCreatorExpanded((v) => !v)}
              className="text-xs font-bold text-emerald-700 hover:text-emerald-800 inline-flex items-center gap-1 cursor-pointer whitespace-nowrap"
            >
              <span>{creatorExpanded ? 'Hide Quick Setup' : 'Show Quick CBT Setup'}</span>
              {creatorExpanded ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
            </button>
          )}
        </div>
      </div>

      {/* Feedback Banner */}
      {feedback && (
        <div
          className={`p-3.5 rounded-xl border text-xs font-semibold flex items-center justify-between gap-3 ${
            feedback.type === 'ok'
              ? 'bg-emerald-50 border-emerald-200 text-emerald-800'
              : 'bg-rose-50 border-rose-200 text-rose-800'
          }`}
        >
          <span className="flex items-center gap-2">
            {feedback.type === 'ok' ? (
              <CheckCircle2 className="w-4 h-4 shrink-0" />
            ) : (
              <AlertCircle className="w-4 h-4 shrink-0" />
            )}
            <span>{feedback.text}</span>
          </span>
          <button type="button" onClick={() => setFeedback(null)} className="cursor-pointer">
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* TAB A: QUICK CBT CREATOR + EXAMS LIST */}
      {directoryTab === 'exams' && (
        <>
          {/* Post-Creation Clear Action Card */}
          {justLaunchedExam && (
            <div className="bg-emerald-50 border border-emerald-300 rounded-2xl p-5 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
              <div className="space-y-1">
                <p className="text-xs font-extrabold uppercase tracking-wider text-emerald-800 flex items-center gap-1.5">
                  <CheckCircle2 className="w-4 h-4 text-emerald-600" />
                  <span>
                    {justLaunchedExam.exam.status === 'PUBLISHED' ? 'CBT Exam Is Live for Students!' : 'CBT Draft Created!'}
                  </span>
                </p>
                <h3 className="text-base font-bold text-slate-900">
                  {justLaunchedExam.exam.title} ({justLaunchedExam.generatedCount} questions ready)
                </h3>
                <p className="text-xs text-slate-700 leading-relaxed">
                  {justLaunchedExam.exam.status === 'PUBLISHED'
                    ? `Students in ${justLaunchedExam.exam.class_name || 'All Classes'} can log in to Student Portal → CBT Exam Hall right now, answer the questions, and click "Check My Result & Score" to see their grade immediately.`
                    : `Review the generated questions below and click "Publish for Students" whenever you are ready.`}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => openStudentPreview(justLaunchedExam.exam)}
                  className="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer whitespace-nowrap"
                >
                  <Play className="w-3.5 h-3.5" />
                  <span>Preview as Student</span>
                </button>
                <button
                  type="button"
                  onClick={() => loadExamStudio(justLaunchedExam.exam, 'questions')}
                  className="px-4 py-2 rounded-xl bg-white hover:bg-slate-50 text-slate-900 border border-slate-300 text-xs font-bold cursor-pointer whitespace-nowrap"
                >
                  Review Questions
                </button>
                <button
                  type="button"
                  onClick={() => loadExamStudio(justLaunchedExam.exam, 'results')}
                  className="px-4 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold cursor-pointer whitespace-nowrap"
                >
                  View Student Scores
                </button>
                <button
                  type="button"
                  onClick={() => setJustLaunchedExam(null)}
                  className="p-2 text-slate-500 hover:text-slate-800 cursor-pointer"
                  aria-label="Dismiss"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>
          )}

          {/* INLINE 3-STEP QUICK CBT CREATOR */}
          {creatorExpanded && (
            <form
              onSubmit={handleQuickAutoGenerate}
              className="bg-white rounded-2xl border border-slate-200 p-5 sm:p-6 space-y-5 shadow-xs"
            >
              <div className="flex flex-wrap items-center justify-between gap-2 pb-3 border-b border-slate-100">
                <div>
                  <h3 className="text-base font-bold text-slate-900 flex items-center gap-2">
                    <Sparkles className="w-4 h-4 text-emerald-600" />
                    <span>Quick CBT Setup — Generate &amp; Launch in 1 Click</span>
                  </h3>
                  <p className="text-xs text-slate-500 mt-0.5">
                    Select a class and subject, pick how many questions you want, and let BursarIQ build the test for your students.
                  </p>
                </div>
              </div>

              {/* Row 1: Class + Stage + Subject */}
              <div className="grid grid-cols-1 md:grid-cols-3 gap-4 text-xs">
                <div>
                  <label className="block font-bold text-slate-800 mb-1.5">1. Target Class *</label>
                  <select
                    value={quickForm.class_id}
                    onChange={(e) => {
                      const cid = e.target.value;
                      const hint = classStageHints.find((h) => h.class_id === cid);
                      const stage = hint?.stage || quickForm.education_stage;
                      const spec = stageOptions.find((s) => s.id === stage);
                      setQuickForm((prev) => ({
                        ...prev,
                        class_id: cid,
                        education_stage: stage,
                        target_age_range: hint?.ageRange || spec?.ageRange || prev.target_age_range,
                      }));
                    }}
                    className="w-full px-3.5 py-2.5 border border-slate-300 rounded-xl bg-white text-sm font-medium text-slate-900"
                  >
                    <option value="ALL">All Classes (School-Wide)</option>
                    {classes.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name} {c.level ? `(${c.level})` : ''}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block font-bold text-slate-800 mb-1.5">2. Level &amp; Age Standard</label>
                  <select
                    value={quickForm.education_stage}
                    onChange={(e) => {
                      const nextStage = e.target.value;
                      const spec = stageOptions.find((s) => s.id === nextStage);
                      setQuickForm((prev) => ({
                        ...prev,
                        education_stage: nextStage,
                        target_age_range: spec?.ageRange || prev.target_age_range,
                      }));
                    }}
                    className="w-full px-3.5 py-2.5 border border-slate-300 rounded-xl bg-white text-sm font-medium text-slate-900"
                  >
                    {stageOptions.map((st) => (
                      <option key={st.id} value={st.id}>
                        {st.label} ({st.ageRange})
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block font-bold text-slate-800 mb-1.5">3. Subject *</label>
                  <div className="space-y-1.5">
                    {subjects.length > 0 && (
                      <select
                        value={quickForm.subject_id}
                        onChange={(e) => {
                          const sid = e.target.value;
                          const found = subjects.find((s) => s.id === sid);
                          setQuickForm((prev) => ({
                            ...prev,
                            subject_id: sid,
                            subject_name: found ? found.name : prev.subject_name,
                          }));
                        }}
                        className="w-full px-3 py-2 border border-slate-300 rounded-xl bg-white text-xs text-slate-700"
                      >
                        <option value="">Choose from school subjects or type below...</option>
                        {subjects.map((s) => (
                          <option key={s.id} value={s.id}>
                            {s.name} ({s.code})
                          </option>
                        ))}
                      </select>
                    )}
                    <input
                      type="text"
                      required
                      value={quickForm.subject_name}
                      onChange={(e) => setQuickForm((prev) => ({ ...prev, subject_name: e.target.value }))}
                      placeholder="e.g. Mathematics, English Language, Basic Science"
                      className="w-full px-3.5 py-2.5 border border-slate-300 rounded-xl text-sm font-medium text-slate-900"
                    />
                  </div>
                </div>
              </div>

              {/* Quick Subject Shortcuts for selected stage */}
              {activeStageSpec?.subjects?.length > 0 && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-[11px] font-semibold text-slate-500 mr-1">Popular subjects:</span>
                  {activeStageSpec.subjects.slice(0, 7).map((subj) => {
                    const active = quickForm.subject_name.toLowerCase() === subj.toLowerCase();
                    return (
                      <button
                        key={subj}
                        type="button"
                        onClick={() => {
                          const matched = subjects.find((s) => s.name.toLowerCase() === subj.toLowerCase());
                          setQuickForm((prev) => ({
                            ...prev,
                            subject_name: subj,
                            subject_id: matched ? matched.id : '',
                          }));
                        }}
                        className={`px-2.5 py-1 rounded-lg text-[11px] font-semibold border cursor-pointer transition ${
                          active
                            ? 'bg-slate-900 text-white border-slate-900'
                            : 'bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100'
                        }`}
                      >
                        {subj}
                      </button>
                    );
                  })}
                </div>
              )}

              {/* Row 2: Question Count + Standard + Difficulty + Topic Focus */}
              <div className="grid grid-cols-1 md:grid-cols-12 gap-4 text-xs pt-2 border-t border-slate-100">
                <div className="md:col-span-4">
                  <label className="block font-bold text-slate-800 mb-1.5">Number of Questions</label>
                  <div className="flex items-center gap-1.5">
                    {QUICK_QUESTION_PRESETS.map((preset) => {
                      const active = Number(quickForm.question_count) === preset.count;
                      return (
                        <button
                          key={preset.count}
                          type="button"
                          onClick={() =>
                            setQuickForm((prev) => ({
                              ...prev,
                              question_count: preset.count,
                              duration_minutes: preset.duration,
                            }))
                          }
                          className={`flex-1 py-2 rounded-xl text-xs font-bold border tabular-nums cursor-pointer transition ${
                            active
                              ? 'bg-emerald-600 text-white border-emerald-600'
                              : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-50'
                          }`}
                        >
                          {preset.count}
                        </button>
                      );
                    })}
                  </div>
                  <p className="text-[11px] text-slate-500 mt-1 tabular-nums">
                    Auto-timer: {quickForm.duration_minutes} mins (editable in More Settings)
                  </p>
                </div>

                <div className="md:col-span-4">
                  <label className="block font-bold text-slate-800 mb-1.5">Curriculum Standard</label>
                  <select
                    value={quickForm.curriculum_standard}
                    onChange={(e) => setQuickForm((prev) => ({ ...prev, curriculum_standard: e.target.value }))}
                    className="w-full px-3 py-2 border border-slate-300 rounded-xl bg-white"
                  >
                    {standardOptions.map((std: any) => (
                      <option key={std.id} value={std.id}>
                        {std.shortLabel || std.label}
                      </option>
                    ))}
                  </select>
                </div>

                <div className="md:col-span-4">
                  <label className="block font-bold text-slate-800 mb-1.5">Difficulty Level</label>
                  <div className="grid grid-cols-3 gap-1.5">
                    {(
                      [
                        { id: 'FOUNDATIONAL', label: 'Easy' },
                        { id: 'STANDARD', label: 'Standard' },
                        { id: 'HONORS', label: 'Honors' },
                      ] as const
                    ).map((d) => (
                      <button
                        key={d.id}
                        type="button"
                        onClick={() => setQuickForm((prev) => ({ ...prev, difficulty_level: d.id }))}
                        className={`py-2 rounded-xl text-xs font-bold border cursor-pointer transition ${
                          quickForm.difficulty_level === d.id
                            ? 'bg-slate-900 text-white border-slate-900'
                            : 'bg-white text-slate-700 border-slate-300 hover:bg-slate-50'
                        }`}
                      >
                        {d.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="md:col-span-12">
                  <label className="block font-bold text-slate-800 mb-1">
                    Specific Topic Focus <span className="font-normal text-slate-500">(Optional — leave blank for full term syllabus)</span>
                  </label>
                  <input
                    type="text"
                    value={quickForm.topic_focus}
                    onChange={(e) => setQuickForm((prev) => ({ ...prev, topic_focus: e.target.value }))}
                    placeholder="e.g. Fractions & Decimals, Photosynthesis, Parts of Speech, Quadratic Equations"
                    className="w-full px-3.5 py-2 border border-slate-300 rounded-xl"
                  />
                </div>
              </div>

              {/* Collapsible Advanced Settings */}
              <div className="border-t border-slate-100 pt-3 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="flex flex-wrap items-center gap-4 text-xs">
                    <label className="inline-flex items-center gap-2 font-semibold text-slate-800 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={quickForm.publish_immediately}
                        onChange={(e) => setQuickForm((prev) => ({ ...prev, publish_immediately: e.target.checked }))}
                      />
                      <span>Publish immediately for students</span>
                    </label>
                    <label className="inline-flex items-center gap-2 font-semibold text-slate-800 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={quickForm.show_result_immediately}
                        onChange={(e) =>
                          setQuickForm((prev) => ({
                            ...prev,
                            show_result_immediately: e.target.checked,
                            show_correct_answers: e.target.checked,
                          }))
                        }
                      />
                      <span>Students can check score &amp; explanations right after finishing</span>
                    </label>
                  </div>

                  <button
                    type="button"
                    onClick={() => setCreatorAdvancedOpen((v) => !v)}
                    className="inline-flex items-center gap-1.5 text-xs font-bold text-slate-600 hover:text-slate-900 cursor-pointer whitespace-nowrap"
                  >
                    <SlidersHorizontal className="w-3.5 h-3.5" />
                    <span>{creatorAdvancedOpen ? 'Hide More Settings' : 'More Settings (Timer, PIN, Report Card)'}</span>
                  </button>
                </div>

                {creatorAdvancedOpen && (
                  <div className="bg-slate-50 rounded-xl border border-slate-200 p-4 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
                    <div>
                      <label className="block font-semibold text-slate-700 mb-1">Duration (Minutes)</label>
                      <input
                        type="number"
                        min={5}
                        max={180}
                        value={quickForm.duration_minutes}
                        onChange={(e) =>
                          setQuickForm((prev) => ({ ...prev, duration_minutes: Number(e.target.value) || 15 }))
                        }
                        className="w-full px-3 py-2 border border-slate-300 rounded-xl bg-white tabular-nums"
                      />
                    </div>
                    <div>
                      <label className="block font-semibold text-slate-700 mb-1">Pass Mark (%)</label>
                      <input
                        type="number"
                        min={0}
                        max={100}
                        value={quickForm.pass_mark_percent}
                        onChange={(e) =>
                          setQuickForm((prev) => ({ ...prev, pass_mark_percent: Number(e.target.value) || 50 }))
                        }
                        className="w-full px-3 py-2 border border-slate-300 rounded-xl bg-white tabular-nums"
                      />
                    </div>
                    <div>
                      <label className="block font-semibold text-slate-700 mb-1">Max Attempts</label>
                      <input
                        type="number"
                        min={1}
                        max={10}
                        value={quickForm.max_attempts}
                        onChange={(e) =>
                          setQuickForm((prev) => ({ ...prev, max_attempts: Number(e.target.value) || 1 }))
                        }
                        className="w-full px-3 py-2 border border-slate-300 rounded-xl bg-white tabular-nums"
                      />
                    </div>
                    <div>
                      <label className="block font-semibold text-slate-700 mb-1">Access PIN (Optional)</label>
                      <input
                        type="text"
                        value={quickForm.access_code}
                        onChange={(e) =>
                          setQuickForm((prev) => ({ ...prev, access_code: e.target.value.toUpperCase() }))
                        }
                        placeholder="Open entry"
                        className="w-full px-3 py-2 border border-slate-300 rounded-xl bg-white font-mono uppercase"
                      />
                    </div>

                    <div>
                      <label className="block font-semibold text-slate-700 mb-1">Exam Type</label>
                      <select
                        value={quickForm.exam_mode}
                        onChange={(e) => setQuickForm((prev) => ({ ...prev, exam_mode: e.target.value as CbtExamMode }))}
                        className="w-full px-3 py-2 border border-slate-300 rounded-xl bg-white"
                      >
                        {Object.entries(EXAM_MODE_LABELS).map(([k, label]) => (
                          <option key={k} value={k}>
                            {label}
                          </option>
                        ))}
                      </select>
                    </div>

                    <div>
                      <label className="block font-semibold text-slate-700 mb-1">Custom Title (Optional)</label>
                      <input
                        type="text"
                        value={quickForm.title}
                        onChange={(e) => setQuickForm((prev) => ({ ...prev, title: e.target.value }))}
                        placeholder="Auto-named if blank"
                        className="w-full px-3 py-2 border border-slate-300 rounded-xl bg-white"
                      />
                    </div>

                    <div>
                      <label className="block font-semibold text-slate-700 mb-1">Link to Term Report Card</label>
                      <select
                        value={quickForm.linked_examination_id}
                        onChange={(e) =>
                          setQuickForm((prev) => ({
                            ...prev,
                            linked_examination_id: e.target.value,
                            sync_score_target: e.target.value
                              ? prev.sync_score_target === 'NONE'
                                ? 'EXAM'
                                : prev.sync_score_target
                              : 'NONE',
                            auto_sync_to_results: Boolean(e.target.value),
                          }))
                        }
                        className="w-full px-3 py-2 border border-slate-300 rounded-xl bg-white"
                      >
                        <option value="">Not linked yet</option>
                        {reportExams.map((ex) => (
                          <option key={ex.id} value={ex.id}>
                            {ex.title} {ex.class_name ? `(${ex.class_name})` : ''}
                          </option>
                        ))}
                      </select>
                    </div>

                    <div>
                      <label className="block font-semibold text-slate-700 mb-1">Report Card Column</label>
                      <select
                        disabled={!quickForm.linked_examination_id}
                        value={quickForm.sync_score_target}
                        onChange={(e) =>
                          setQuickForm((prev) => ({ ...prev, sync_score_target: e.target.value as any }))
                        }
                        className="w-full px-3 py-2 border border-slate-300 rounded-xl bg-white disabled:bg-slate-100"
                      >
                        <option value="EXAM">Exam Score Column</option>
                        <option value="CA">Continuous Assessment (CA)</option>
                      </select>
                    </div>

                    <div className="sm:col-span-2 lg:col-span-4 flex flex-wrap gap-4 pt-1">
                      <label className="inline-flex items-center gap-2 font-semibold text-slate-700 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={quickForm.rewards_enabled}
                          onChange={(e) => setQuickForm((prev) => ({ ...prev, rewards_enabled: e.target.checked }))}
                        />
                        <span>Award XP, Merit Badges &amp; Certificates</span>
                      </label>
                      <label className="inline-flex items-center gap-2 font-semibold text-emerald-800 cursor-pointer">
                        <input
                          type="checkbox"
                          disabled={!quickForm.linked_examination_id}
                          checked={quickForm.auto_sync_to_results && Boolean(quickForm.linked_examination_id)}
                          onChange={(e) =>
                            setQuickForm((prev) => ({ ...prev, auto_sync_to_results: e.target.checked }))
                          }
                        />
                        <span>Auto-sync student CBT scores into Report Card on submit</span>
                      </label>
                    </div>
                  </div>
                )}

                <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                  <p className="text-[11px] text-slate-500">
                    Questions are calibrated for <strong>{quickForm.target_age_range}</strong> and automatically include verified answers &amp; explanations.
                  </p>
                  <button
                    type="submit"
                    disabled={aiGenerating}
                    className="px-6 py-3 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs sm:text-sm font-bold inline-flex items-center gap-2 cursor-pointer disabled:opacity-60 whitespace-nowrap"
                  >
                    {aiGenerating ? (
                      <>
                        <Loader2 className="w-4 h-4 animate-spin" />
                        <span>Generating {quickForm.question_count} Questions...</span>
                      </>
                    ) : (
                      <>
                        <Sparkles className="w-4 h-4" />
                        <span>
                          {quickForm.publish_immediately
                            ? `Generate ${quickForm.question_count} Questions & Publish for Students`
                            : `Generate ${quickForm.question_count} Questions & Save Draft`}
                        </span>
                      </>
                    )}
                  </button>
                </div>
              </div>
            </form>
          )}

          {/* Filter Bar */}
          <div className="bg-white rounded-2xl border border-slate-200 p-4 flex flex-col md:flex-row items-stretch md:items-center gap-3 text-xs">
            <div className="relative flex-1">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search school CBT exams by title, subject, or class..."
                className="w-full pl-9 pr-3 py-2 border border-slate-300 rounded-xl"
              />
            </div>
            <select
              value={filterClassId}
              onChange={(e) => setFilterClassId(e.target.value)}
              className="px-3 py-2 border border-slate-300 rounded-xl bg-white"
            >
              <option value="ALL">All Classes Filter</option>
              <option value="SCHOOL_WIDE">School-Wide (All Classes)</option>
              {classes.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
            <select
              value={filterStatus}
              onChange={(e) => setFilterStatus(e.target.value)}
              className="px-3 py-2 border border-slate-300 rounded-xl bg-white"
            >
              <option value="ALL">All Statuses</option>
              <option value="PUBLISHED">Live (Published)</option>
              <option value="DRAFT">Draft</option>
              <option value="CLOSED">Closed</option>
            </select>
          </div>

          {/* Exams Grid */}
          {loading ? (
            <div className="bg-white rounded-2xl border border-slate-200 p-10 text-center text-xs text-slate-500">
              Loading CBT examinations...
            </div>
          ) : filteredExams.length === 0 ? (
            <div className="bg-white rounded-2xl border border-slate-200 p-10 text-center space-y-2">
              <BookOpen className="w-9 h-9 text-slate-300 mx-auto" />
              <h3 className="text-sm font-bold text-slate-900">No CBT Exams Match This Filter</h3>
              <p className="text-xs text-slate-500 max-w-md mx-auto">
                Use the Quick CBT Setup form above to pick a class and subject and generate your first CBT exam in one click.
              </p>
            </div>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
              {filteredExams.map((exam) => (
                <div
                  key={exam.id}
                  className="bg-white rounded-2xl border border-slate-200 p-5 flex flex-col justify-between gap-4 hover:border-slate-300 transition"
                >
                  <div className="space-y-2.5">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <p className="text-[11px] font-bold text-emerald-700 uppercase tracking-wide truncate">
                          {exam.subject_name} · {exam.class_name || 'All Classes'}
                        </p>
                        <h3 className="text-sm font-bold text-slate-900 mt-0.5 break-words">{exam.title}</h3>
                      </div>
                      <span
                        className={`text-[11px] font-bold px-2 py-0.5 rounded-md shrink-0 ${
                          exam.status === 'PUBLISHED'
                            ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                            : exam.status === 'CLOSED'
                              ? 'bg-slate-100 text-slate-700 border border-slate-200'
                              : 'bg-amber-50 text-amber-800 border border-amber-200'
                        }`}
                      >
                        {exam.status === 'PUBLISHED' ? 'LIVE' : exam.status}
                      </span>
                    </div>

                    <p className="text-[11px] text-slate-500">
                      {exam.is_ai_generated ? 'Auto-Generated Standard' : 'Custom Question Bank'}
                      {exam.target_age_range ? ` · ${exam.target_age_range}` : ''}
                      {Number(exam.auto_sync_to_results || 0) === 1 ? ' · Auto-Syncs Results' : ''}
                    </p>

                    <div className="grid grid-cols-3 gap-2 pt-2 border-t border-slate-100 text-[11px] tabular-nums">
                      <div>
                        <p className="text-slate-500">Questions</p>
                        <p className="font-bold text-slate-900">{exam.question_count ?? 0}</p>
                      </div>
                      <div>
                        <p className="text-slate-500">Duration</p>
                        <p className="font-bold text-slate-900">{exam.duration_minutes} min</p>
                      </div>
                      <div>
                        <p className="text-slate-500">Submitted</p>
                        <p className="font-bold text-slate-900">
                          {exam.completed_count ?? 0}
                          {exam.avg_percentage !== null && exam.avg_percentage !== undefined ? ` (${exam.avg_percentage}%)` : ''}
                        </p>
                      </div>
                    </div>

                    {exam.access_code && (
                      <p className="text-[11px] text-slate-600 flex items-center gap-1 font-mono">
                        <KeyRound className="w-3 h-3 text-slate-400" />
                        <span>PIN: {exam.access_code}</span>
                      </p>
                    )}
                  </div>

                  <div className="space-y-2 pt-3 border-t border-slate-100">
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => loadExamStudio(exam, 'questions')}
                        className="flex-1 px-3 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white text-xs font-bold cursor-pointer text-center whitespace-nowrap"
                      >
                        Questions ({exam.question_count ?? 0})
                      </button>
                      <button
                        type="button"
                        onClick={() => loadExamStudio(exam, 'results')}
                        className="flex-1 px-3 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs font-bold cursor-pointer text-center whitespace-nowrap"
                      >
                        Scores ({exam.completed_count ?? 0})
                      </button>
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        disabled={(exam.question_count ?? 0) === 0}
                        onClick={() => openStudentPreview(exam)}
                        className="flex-1 px-3 py-1.5 rounded-xl bg-slate-50 hover:bg-slate-100 border border-slate-200 text-slate-700 text-xs font-semibold inline-flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-40 whitespace-nowrap"
                      >
                        <Play className="w-3 h-3 text-emerald-600" />
                        <span>Preview as Student</span>
                      </button>
                      {exam.status !== 'PUBLISHED' ? (
                        <button
                          type="button"
                          onClick={() => handleToggleExamStatus(exam, 'PUBLISHED')}
                          className="px-3 py-1.5 rounded-xl bg-emerald-50 hover:bg-emerald-100 text-emerald-800 text-xs font-bold cursor-pointer whitespace-nowrap"
                        >
                          Publish
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={() => handleToggleExamStatus(exam, 'CLOSED')}
                          className="px-3 py-1.5 rounded-xl bg-amber-50 hover:bg-amber-100 text-amber-800 text-xs font-bold cursor-pointer whitespace-nowrap"
                        >
                          Close
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => handleDeleteExam(exam)}
                        className="p-1.5 rounded-xl text-slate-400 hover:text-rose-600 hover:bg-rose-50 cursor-pointer"
                        title="Delete CBT exam"
                      >
                        <Trash2 className="w-4 h-4" />
                      </button>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </>
      )}

      {/* TAB B: SCHOOL CBT HONOR ROLL & ADMIN BONUS MERIT REWARDS */}
      {directoryTab === 'rewards' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          <div className="lg:col-span-8 bg-white rounded-2xl border border-slate-200 overflow-hidden">
            <div className="px-5 py-4 border-b border-slate-100 flex flex-wrap items-center justify-between gap-3">
              <div>
                <h3 className="text-sm font-bold text-slate-900 flex items-center gap-2">
                  <Trophy className="w-4 h-4 text-amber-500" />
                  <span>School CBT Honor Roll &amp; Merit Leaderboard</span>
                </h3>
                <p className="text-xs text-slate-500 mt-0.5">
                  Students earn XP, Stars, Merit Tiers, and Certificates automatically after every CBT submission.
                </p>
              </div>
              <select
                value={leaderboardClassFilter}
                onChange={(e) => loadLeaderboard(e.target.value)}
                className="px-3 py-1.5 border border-slate-300 rounded-xl bg-white text-xs"
              >
                <option value="ALL">All Classes</option>
                {classes.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </div>

            {leaderboard.length === 0 ? (
              <div className="p-10 text-center space-y-2 text-xs text-slate-500">
                <Award className="w-9 h-9 text-slate-300 mx-auto" />
                <p className="font-bold text-slate-800">No CBT Rewards Recorded Yet</p>
                <p>Once students complete CBT exams or receive bonus merit awards, their rankings appear here.</p>
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs tabular-nums">
                  <thead className="bg-slate-50 text-slate-500 uppercase text-[11px] border-b border-slate-200">
                    <tr>
                      <th className="py-3 px-4">Rank</th>
                      <th className="py-3 px-3">Student</th>
                      <th className="py-3 px-3">Class</th>
                      <th className="py-3 px-3">Scholar Title</th>
                      <th className="py-3 px-3 text-right">XP</th>
                      <th className="py-3 px-3 text-right">Stars</th>
                      <th className="py-3 px-4 text-right">Avg %</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {leaderboard.map((entry) => (
                      <tr key={entry.student_id} className="hover:bg-slate-50/70">
                        <td className="py-3 px-4 font-black text-slate-900">#{entry.rank}</td>
                        <td className="py-3 px-3 font-bold text-slate-900">{entry.student_name}</td>
                        <td className="py-3 px-3 text-slate-600">{entry.class_name}</td>
                        <td className="py-3 px-3 font-semibold text-emerald-700">{entry.scholar_title}</td>
                        <td className="py-3 px-3 text-right font-black text-slate-900">{entry.total_xp} XP</td>
                        <td className="py-3 px-3 text-right font-semibold text-amber-600">{entry.total_stars} ★</td>
                        <td className="py-3 px-4 text-right font-bold text-slate-700">
                          {entry.avg_percentage !== null ? `${entry.avg_percentage}%` : '—'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          <form
            onSubmit={handleAwardBonusMerit}
            className="lg:col-span-4 bg-white rounded-2xl border border-slate-200 p-5 space-y-4 text-xs"
          >
            <div>
              <h3 className="text-sm font-bold text-slate-900 flex items-center gap-2">
                <Award className="w-4 h-4 text-emerald-600" />
                <span>Grant Bonus Merit Badge</span>
              </h3>
              <p className="text-slate-500 mt-0.5">
                Recognize outstanding effort, improvement, or distinction with an official school merit award.
              </p>
            </div>

            <div>
              <label className="block font-semibold text-slate-700 mb-1">Select Student *</label>
              <select
                required
                value={awardForm.student_id}
                onChange={(e) => setAwardForm((p) => ({ ...p, student_id: e.target.value }))}
                className="w-full px-3 py-2 border border-slate-300 rounded-xl bg-white"
              >
                <option value="">Choose student...</option>
                {students.map((st) => (
                  <option key={st.id} value={st.id}>
                    {st.full_name} {st.class_name ? `(${st.class_name})` : ''}
                  </option>
                ))}
              </select>
            </div>

            <div>
              <label className="block font-semibold text-slate-700 mb-1">Merit Badge Title *</label>
              <input
                type="text"
                required
                value={awardForm.badge_title}
                onChange={(e) => setAwardForm((p) => ({ ...p, badge_title: e.target.value }))}
                placeholder="e.g. Principal's STEM Distinction Medal"
                className="w-full px-3 py-2 border border-slate-300 rounded-xl"
              />
            </div>

            <div className="grid grid-cols-2 gap-3">
              <div>
                <label className="block font-semibold text-slate-700 mb-1">Bonus XP</label>
                <input
                  type="number"
                  min={10}
                  max={500}
                  value={awardForm.xp_points}
                  onChange={(e) => setAwardForm((p) => ({ ...p, xp_points: Number(e.target.value) || 50 }))}
                  className="w-full px-3 py-2 border border-slate-300 rounded-xl tabular-nums"
                />
              </div>
              <div>
                <label className="block font-semibold text-slate-700 mb-1">Stars (1–5)</label>
                <select
                  value={awardForm.stars}
                  onChange={(e) => setAwardForm((p) => ({ ...p, stars: Number(e.target.value) || 3 }))}
                  className="w-full px-3 py-2 border border-slate-300 rounded-xl bg-white"
                >
                  {[5, 4, 3, 2, 1].map((n) => (
                    <option key={n} value={n}>
                      {n} Star{n === 1 ? '' : 's'}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            <div>
              <label className="block font-semibold text-slate-700 mb-1">Commendation Note (Optional)</label>
              <textarea
                rows={2}
                value={awardForm.notes}
                onChange={(e) => setAwardForm((p) => ({ ...p, notes: e.target.value }))}
                placeholder="Reason for awarding this merit badge..."
                className="w-full px-3 py-2 border border-slate-300 rounded-xl"
              />
            </div>

            <button
              type="submit"
              disabled={awardingMerit || !awardForm.student_id}
              className="w-full py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white font-bold inline-flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              <Star className="w-4 h-4" />
              <span>{awardingMerit ? 'Awarding...' : 'Award Merit Badge & XP'}</span>
            </button>
          </form>
        </div>
      )}

      {examModalOpen && renderExamModal()}
      {renderStudentPreviewModal()}
    </div>
  );
};
