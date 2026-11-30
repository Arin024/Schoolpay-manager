import React, { useEffect, useState } from 'react';
import {
  GraduationCap,
  BarChart3,
  FileText,
  CalendarCheck,
  MessageSquare,
  Bell,
  CreditCard,
  Printer,
  Receipt,
  Check,
  User,
  Megaphone,
  Lock,
  Mail,
  Phone,
  Calendar,
  MonitorCheck,
  BookOpen,
  ShieldCheck,
  KeyRound,
} from 'lucide-react';
import { api } from '../../services/api.js';
import { useAuth } from '../../context/AuthContext.js';
import {
  AcademicSessionItem,
  CourseRegistrationItem,
  ReceiptItem,
  ReportCardItem,
  StudentDashboardData,
} from '../../types/index.js';
import { resolveInstitutionProfile } from '../../utils/institutionMode.js';
import { AttendanceBadge, SeverityBadge, WorkflowStatusBadge } from '../common/StatusBadge.js';
import { PrintableReportCardModal } from '../performance/PrintableReportCardModal.js';
import { PrintableCareerTranscriptModal } from '../performance/PrintableCareerTranscriptModal.js';
import { PrintableReceiptModal } from '../school/PrintableReceiptModal.js';
import { StudentCBTHallView } from '../cbt/StudentCBTHallView.js';

type StudentTab =
  | 'overview'
  | 'courses'
  | 'cbt'
  | 'profile'
  | 'results'
  | 'reports'
  | 'attendance'
  | 'behaviour'
  | 'timetable'
  | 'fees'
  | 'announcements'
  | 'notifications';

export const StudentPortalView: React.FC = () => {
  const { activeSchoolId, activeSchool, activeSettings, user } = useAuth();
  const instProfile = resolveInstitutionProfile(activeSchool, activeSettings);
  const { labels: instLabels, isTertiary } = instProfile;
  const [tab, setTab] = useState<StudentTab>(() => {
    try {
      if (window.sessionStorage.getItem('bursariq_post_login_tab') === 'cbt') {
        window.sessionStorage.removeItem('bursariq_post_login_tab');
        return 'cbt';
      }
    } catch {
      // ignore storage restrictions
    }
    return 'overview';
  });
  const [data, setData] = useState<StudentDashboardData | null>(null);
  const [sessions, setSessions] = useState<AcademicSessionItem[]>([]);
  const [selectedSessionId, setSelectedSessionId] = useState('');
  const [selectedTermId, setSelectedTermId] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [viewingRc, setViewingRc] = useState<ReportCardItem | null>(null);
  const [viewingReceipt, setViewingReceipt] = useState<ReceiptItem | null>(null);
  const [genReportType, setGenReportType] = useState<'TERM' | 'SESSION'>('TERM');
  const [genSessionId, setGenSessionId] = useState('');
  const [genTermId, setGenTermId] = useState('');
  const [generatingReport, setGeneratingReport] = useState(false);
  const [reportGenError, setReportGenError] = useState<string | null>(null);
  const [viewingCareerTranscript, setViewingCareerTranscript] = useState<any | null>(null);
  const [loadingCareerTranscript, setLoadingCareerTranscript] = useState(false);
  const [courseRegs, setCourseRegs] = useState<CourseRegistrationItem[]>([]);
  const [courseRegsTotalUnits, setCourseRegsTotalUnits] = useState(0);
  const [courseRegsLoading, setCourseRegsLoading] = useState(false);

  // Personal Secret Portal PIN state
  const [pinCurrent, setPinCurrent] = useState('');
  const [pinNew, setPinNew] = useState('');
  const [pinConfirm, setPinConfirm] = useState('');
  const [pinSaving, setPinSaving] = useState(false);
  const [pinMessage, setPinMessage] = useState<string | null>(null);
  const [pinError, setPinError] = useState<string | null>(null);
  const [pinRemoveConfirm, setPinRemoveConfirm] = useState(false);
  const [dismissPinNotice, setDismissPinNotice] = useState(false);

  const loadDashboard = async (sessionId = selectedSessionId, termId = selectedTermId) => {
    setLoading(true);
    setError(null);
    try {
      const res = await api.getStudentDashboard({
        academic_session_id: sessionId || undefined,
        term_id: termId || undefined,
      });
      setData(res);
      if (res.sessions) {
        setSessions(res.sessions);
        const activeSess = res.sessions.find((s) => s.status === 'ACTIVE') || res.sessions[0];
        const activeTerm = activeSess?.terms?.find((t) => t.status === 'ACTIVE') || activeSess?.terms?.[0];
        if (activeSess) {
          setGenSessionId((prev) => prev || activeSess.id);
          setGenTermId((prev) => prev || activeTerm?.id || '');
        }
      }
    } catch (err: any) {
      setError(err?.message || 'Failed to load student portal');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadDashboard('', '');
  }, [activeSchoolId]);

  useEffect(() => {
    let cancelled = false;
    setCourseRegsLoading(true);
    api
      .getStudentCourseRegistrations({
        academic_session_id: selectedSessionId || undefined,
        term_id: selectedTermId || undefined,
      })
      .then((res) => {
        if (!cancelled) {
          setCourseRegs(res.registrations || []);
          setCourseRegsTotalUnits(Number(res.totalCreditUnits || 0));
        }
      })
      .catch(() => {
        if (!cancelled) {
          setCourseRegs([]);
          setCourseRegsTotalUnits(0);
        }
      })
      .finally(() => {
        if (!cancelled) setCourseRegsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [activeSchoolId, selectedSessionId, selectedTermId]);

  const handleOpenReportCard = async (id: string) => {
    try {
      const res = await api.getStudentReportCard(id);
      setViewingRc(res.reportCard);
    } catch (err: any) {
      setError(err?.message || 'Failed to open report card');
    }
  };

  const handleOpenSessionReportCard = async (id: string) => {
    try {
      const res = await api.getStudentSessionReportCard(id);
      setViewingRc(res.reportCard);
    } catch (err: any) {
      setReportGenError(err?.message || 'Failed to open full-session cumulative report card');
    }
  };

  const handleSavePortalPin = async (e: React.FormEvent) => {
    e.preventDefault();
    setPinError(null);
    setPinMessage(null);
    if (!/^\d{4,8}$/.test(pinNew.trim())) {
      setPinError('Personal Portal PIN must be 4 to 8 digits (numbers only).');
      return;
    }
    if (pinNew.trim() !== pinConfirm.trim()) {
      setPinError('New PIN and confirmation PIN do not match.');
      return;
    }
    setPinSaving(true);
    try {
      const res = await api.updateStudentPortalPin({
        pin: pinNew.trim(),
        current_pin: data?.student?.has_portal_pin ? pinCurrent.trim() : undefined,
        action: 'SET',
      });
      setPinMessage(res.message || 'Personal Portal PIN saved.');
      setPinCurrent('');
      setPinNew('');
      setPinConfirm('');
      setPinRemoveConfirm(false);
      setData((prev) =>
        prev && prev.student
          ? {
              ...prev,
              student: {
                ...prev.student,
                has_portal_pin: res.has_portal_pin,
                portal_pin_set_at: res.portal_pin_set_at ?? new Date().toISOString(),
              },
            }
          : prev
      );
    } catch (err: any) {
      setPinError(err?.message || 'Failed to update Personal Portal PIN.');
    } finally {
      setPinSaving(false);
    }
  };

  const handleRemovePortalPin = async () => {
    setPinError(null);
    setPinMessage(null);
    if (!pinCurrent.trim()) {
      setPinError('Enter your current PIN above before removing PIN protection.');
      return;
    }
    setPinSaving(true);
    try {
      const res = await api.updateStudentPortalPin({
        current_pin: pinCurrent.trim(),
        action: 'REMOVE',
      });
      setPinMessage(res.message || 'Personal Portal PIN removed.');
      setPinCurrent('');
      setPinNew('');
      setPinConfirm('');
      setPinRemoveConfirm(false);
      setData((prev) =>
        prev && prev.student
          ? {
              ...prev,
              student: {
                ...prev.student,
                has_portal_pin: false,
                portal_pin_set_at: null,
              },
            }
          : prev
      );
    } catch (err: any) {
      setPinError(err?.message || 'Failed to remove Personal Portal PIN.');
    } finally {
      setPinSaving(false);
    }
  };

  const handleGenerateStudentReport = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!genSessionId) {
      setReportGenError('Select an Academic Session first.');
      return;
    }
    if (genReportType === 'TERM' && !genTermId) {
      setReportGenError('Select a Term for the End-of-Term report card.');
      return;
    }
    setGeneratingReport(true);
    setReportGenError(null);
    try {
      const res = await api.generateStudentReportCard({
        academic_session_id: genSessionId,
        term_id: genReportType === 'TERM' ? genTermId : undefined,
        report_type: genReportType,
      });
      setViewingRc(res.reportCard);
    } catch (err: any) {
      setReportGenError(err?.message || 'No published examination results available for this selection yet.');
    } finally {
      setGeneratingReport(false);
    }
  };

  const handleOpenReceipt = async (receiptId: string) => {
    try {
      const res = await api.getReceiptDetails(receiptId);
      setViewingReceipt(res.receipt);
    } catch (err: any) {
      setError(err?.message || 'Failed to open receipt');
    }
  };

  const handleMarkNoticeRead = async (id: string) => {
    try {
      await api.markNotificationAsRead(id);
      await loadDashboard();
    } catch {
      // ignore
    }
  };

  const handleOpenCareerTranscript = async () => {
    setLoadingCareerTranscript(true);
    setReportGenError(null);
    try {
      const res = await api.getStudentCareerTranscript();
      setViewingCareerTranscript(res.transcript);
    } catch (err: any) {
      setReportGenError(err?.message || 'No published cumulative career transcript records are available yet.');
    } finally {
      setLoadingCareerTranscript(false);
    }
  };

  if (loading && !data) {
    return (
      <div className="bg-white rounded-2xl border border-slate-200 p-12 text-center text-xs text-slate-400">
        Loading Student Academic Portal...
      </div>
    );
  }

  if (error) {
    return (
      <div className="bg-rose-50 border border-rose-200 rounded-2xl p-6 text-xs text-rose-800">{error}</div>
    );
  }

  if (!data || !data.student) {
    return (
      <div className="bg-white rounded-2xl border border-slate-200 p-10 text-center space-y-3">
        <div className="w-12 h-12 rounded-full bg-slate-100 text-slate-400 flex items-center justify-center mx-auto">
          <GraduationCap className="w-6 h-6" />
        </div>
        <h2 className="text-base font-bold text-slate-900">Student Profile Not Bound Yet</h2>
        <p className="text-xs text-slate-600 max-w-md mx-auto">
          Your login is active, but your school administrator has not linked it to an enrolled student profile yet.
        </p>
      </div>
    );
  }

  const latestAverage =
    data.results.length > 0
      ? data.results.reduce((acc, r) => acc + Number(r.total_score || 0), 0) / data.results.length
      : null;
  const selectedSessionObj = sessions.find((s) => s.id === selectedSessionId);

  const unreadNotificationsCount = data.notifications.filter((n) => !n.read_at).length;

  const navItems: Array<{ key: StudentTab; label: string; icon: any; badge?: number }> = [
    { key: 'overview', label: 'Overview', icon: GraduationCap },
    { key: 'courses', label: isTertiary ? 'My Courses' : 'My Subjects', icon: BookOpen },
    { key: 'cbt', label: 'CBT Exams', icon: MonitorCheck },
    { key: 'profile', label: 'My Profile', icon: User },
    { key: 'results', label: 'My Results', icon: BarChart3 },
    { key: 'reports', label: isTertiary ? 'Results & Transcripts' : 'My Report Cards', icon: FileText },
    { key: 'attendance', label: 'My Attendance', icon: CalendarCheck },
    { key: 'behaviour', label: 'Behaviour & Remarks', icon: MessageSquare },
    { key: 'timetable', label: 'Timetable & Calendar', icon: Calendar },
    ...(data.feesVisible ? [{ key: 'fees' as const, label: 'My Fee Status', icon: CreditCard }] : []),
    { key: 'announcements', label: 'Announcements', icon: Megaphone },
    { key: 'notifications', label: 'Notifications', icon: Bell, badge: unreadNotificationsCount },
  ];

  return (
    <div className="space-y-6">
      {/* Student Profile Header & Filter Bar */}
      <div className="bg-white rounded-2xl border border-slate-200 p-5 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div>
            <h2 className="text-lg font-bold text-slate-900">{data.student.full_name}</h2>
            <p className="text-xs text-slate-500">
              {instLabels.studentId}: <span className="font-mono text-slate-700">{data.student.admission_number}</span> · {instLabels.classLabel}:{' '}
              {data.student.class_name || 'Unassigned'}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <select
              value={selectedSessionId}
              onChange={(e) => {
                setSelectedSessionId(e.target.value);
                setSelectedTermId('');
                loadDashboard(e.target.value, '');
              }}
              className="px-3 py-2 bg-slate-50 border border-slate-300 rounded-xl"
            >
              <option value="">All Sessions</option>
              {sessions.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
            <select
              value={selectedTermId}
              onChange={(e) => {
                setSelectedTermId(e.target.value);
                loadDashboard(selectedSessionId, e.target.value);
              }}
              className="px-3 py-2 bg-slate-50 border border-slate-300 rounded-xl"
            >
              <option value="">All {instLabels.cyclePlural}</option>
              {(selectedSessionObj?.terms || sessions.flatMap((s) => s.terms || [])).map((t) => (
                <option key={t.id} value={t.id}>
                  {t.name}
                </option>
              ))}
            </select>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5 pt-3 border-t border-slate-100">
          {navItems.map((item) => {
            const Icon = item.icon;
            const active = tab === item.key;
            return (
              <button
                key={item.key}
                type="button"
                onClick={() => setTab(item.key)}
                className={`px-3.5 py-2 rounded-xl text-xs font-semibold inline-flex items-center gap-1.5 transition cursor-pointer whitespace-nowrap shrink-0 ${
                  active ? 'bg-slate-900 text-white' : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                }`}
              >
                <Icon className="w-3.5 h-3.5" />
                <span>{item.label}</span>
                {item.badge ? (
                  <span className="px-1.5 py-0.5 rounded bg-rose-500 text-white text-[10px] font-bold tabular-nums">
                    {item.badge}
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>
      </div>

      {/* REGISTERED COURSES / SUBJECTS SLIP */}
      {tab === 'courses' && (
        <div className="bg-white rounded-2xl border border-slate-200 p-6 space-y-4 text-xs">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-4 border-b border-slate-200">
            <div>
              <h3 className="text-sm font-bold text-slate-900">
                Registered {instLabels.subjectPlural} &amp; Credit Load
              </h3>
              <p className="text-slate-500 mt-0.5">
                {data.student.full_name} · {instLabels.studentId}:{' '}
                <span className="font-mono font-semibold text-slate-700">{data.student.admission_number}</span> ·{' '}
                <span className="font-semibold text-emerald-700 tabular-nums">
                  {courseRegs.length} {instLabels.subject.toLowerCase()}(s) · {courseRegsTotalUnits} Total Credit Units
                </span>
              </p>
            </div>
            <button
              type="button"
              onClick={() => window.print()}
              className="px-3.5 py-2 rounded-xl bg-slate-900 hover:bg-slate-800 text-white font-semibold inline-flex items-center gap-1.5 cursor-pointer self-start print:hidden"
            >
              <Printer className="w-3.5 h-3.5" />
              <span>Print Registration Slip</span>
            </button>
          </div>

          {courseRegsLoading ? (
            <p className="py-10 text-center text-slate-400">Loading registered {instLabels.subjectPlural.toLowerCase()}...</p>
          ) : courseRegs.length === 0 ? (
            <div className="py-10 text-center text-slate-400 space-y-1">
              <p>No {instLabels.subjectPlural.toLowerCase()} registered for this selection yet.</p>
              <p className="text-[11px]">Select &ldquo;All Sessions&rdquo; above or contact your academic registrar.</p>
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-slate-200 bg-slate-50/70 text-slate-500">
                    <th className="py-2.5 px-3">Code</th>
                    <th className="py-2.5 px-3">{instLabels.subject} Title</th>
                    <th className="py-2.5 px-3 text-right">Units</th>
                    <th className="py-2.5 px-3">Session · {instLabels.cycle}</th>
                    <th className="py-2.5 px-3">{instLabels.classLabel}</th>
                    <th className="py-2.5 px-3">Status</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {courseRegs.map((reg) => (
                    <tr key={reg.id} className="hover:bg-slate-50/60">
                      <td className="py-2.5 px-3 font-mono font-semibold text-slate-700">{reg.subject_code || '—'}</td>
                      <td className="py-2.5 px-3 font-semibold text-slate-900">{reg.subject_name}</td>
                      <td className="py-2.5 px-3 text-right font-bold tabular-nums text-emerald-700">
                        {reg.credit_units_snapshot ?? reg.credit_units}
                      </td>
                      <td className="py-2.5 px-3 text-slate-600">
                        {reg.session_name || '—'} · {reg.term_name || 'All'}
                      </td>
                      <td className="py-2.5 px-3 text-slate-600">{reg.class_name || data.student?.class_name || '—'}</td>
                      <td className="py-2.5 px-3 text-[11px] font-semibold text-slate-700">
                        {reg.registration_type === 'HISTORICAL' ? 'Historical Record' : reg.status}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* CBT EXAM HALL */}
      {tab === 'cbt' && <StudentCBTHallView />}

      {/* MY PROFILE (READ-ONLY) */}
      {tab === 'profile' && (
        <div className="bg-white rounded-2xl border border-slate-200 p-6 space-y-5 text-xs">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pb-4 border-b border-slate-200">
            <div>
              <h3 className="text-sm font-bold text-slate-900">Student Academic Profile</h3>
              <p className="text-slate-500 mt-0.5">
                Official student biodata and enrollment records are managed by School Administration.
              </p>
            </div>
            <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-slate-100 text-slate-700 font-semibold self-start">
              <Lock className="w-3 h-3" />
              <span>Read-Only</span>
            </span>
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            <div className="p-4 rounded-xl bg-slate-50 border border-slate-200 space-y-2">
              <p className="text-[11px] uppercase tracking-wider font-bold text-slate-400">Student Record</p>
              <p className="text-sm font-bold text-slate-900">{data.student.full_name}</p>
              <p className="text-slate-600">
                Admission Number: <span className="font-mono font-semibold text-slate-800">{data.student.admission_number}</span>
              </p>
              <p className="text-slate-600">
                Class &amp; Arm: <strong>{data.student.class_name || 'Unassigned'}</strong>
                {data.student.class_arm_name ? ` · ${data.student.class_arm_name}` : ''}
              </p>
              <p className="text-slate-600">Gender: {data.student.gender || '—'}</p>
              <p className="text-slate-600">Status: {data.student.student_status || 'ACTIVE'}</p>
            </div>
            <div className="p-4 rounded-xl bg-slate-50 border border-slate-200 space-y-2">
              <p className="text-[11px] uppercase tracking-wider font-bold text-slate-400">Account &amp; School</p>
              <p className="flex items-center gap-1.5 text-slate-600">
                <Mail className="w-3.5 h-3.5 text-slate-400" />
                <span>
                  {data.student.email ||
                    (user?.email && !user.email.endsWith('.bursariq.local') ? user.email : 'Not recorded (Admission-number portal)')}
                </span>
              </p>
              <p className="flex items-center gap-1.5 text-slate-600">
                <Phone className="w-3.5 h-3.5 text-slate-400" />
                <span>{data.student.phone || 'Not recorded'}</span>
              </p>
              <p className="text-slate-600">School: {data.school?.name || '—'}</p>
              <p className="text-slate-600">State: {data.student.state || '—'}</p>
            </div>
          </div>

          {/* Personal Secret Portal PIN Security */}
          <div className="pt-5 border-t border-slate-200 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div className="flex items-start gap-2.5">
                <div className="w-8 h-8 rounded-lg bg-emerald-50 border border-emerald-200 flex items-center justify-center text-emerald-700 shrink-0">
                  <ShieldCheck className="w-4 h-4" />
                </div>
                <div>
                  <h4 className="text-sm font-bold text-slate-900">Personal Portal PIN Security</h4>
                  <p className="text-xs text-slate-500 mt-0.5">
                    Add a private 4–8 digit PIN so even classmates who know your name and admission number cannot open your results.
                  </p>
                </div>
              </div>
              <span
                className={`text-[11px] font-bold px-2.5 py-1 rounded-lg border shrink-0 self-start ${
                  data.student.has_portal_pin
                    ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                    : 'bg-amber-50 text-amber-800 border-amber-200'
                }`}
              >
                {data.student.has_portal_pin ? 'PIN Protected' : 'Not Set Yet'}
              </span>
            </div>

            {pinMessage && (
              <div className="p-3 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-800 text-xs font-medium">
                {pinMessage}
              </div>
            )}
            {pinError && (
              <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-800 text-xs font-medium">
                {pinError}
              </div>
            )}

            <form onSubmit={handleSavePortalPin} className="grid grid-cols-1 sm:grid-cols-3 gap-3 items-end">
              {data.student.has_portal_pin && (
                <div>
                  <label className="block text-xs font-semibold text-slate-700 mb-1">Current PIN</label>
                  <input
                    type="password"
                    inputMode="numeric"
                    maxLength={8}
                    value={pinCurrent}
                    onChange={(e) => setPinCurrent(e.target.value.replace(/\D/g, '').slice(0, 8))}
                    placeholder="Current 4–8 digit PIN"
                    required
                    className="w-full px-3 py-2 text-xs font-mono bg-slate-50 border border-slate-300 rounded-xl focus:bg-white focus:border-emerald-500"
                  />
                </div>
              )}
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">
                  {data.student.has_portal_pin ? 'New PIN (4–8 digits)' : 'Create PIN (4–8 digits)'}
                </label>
                <input
                  type="password"
                  inputMode="numeric"
                  maxLength={8}
                  value={pinNew}
                  onChange={(e) => setPinNew(e.target.value.replace(/\D/g, '').slice(0, 8))}
                  placeholder="e.g. 2468"
                  required
                  className="w-full px-3 py-2 text-xs font-mono bg-slate-50 border border-slate-300 rounded-xl focus:bg-white focus:border-emerald-500"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-slate-700 mb-1">Confirm PIN</label>
                <input
                  type="password"
                  inputMode="numeric"
                  maxLength={8}
                  value={pinConfirm}
                  onChange={(e) => setPinConfirm(e.target.value.replace(/\D/g, '').slice(0, 8))}
                  placeholder="Re-enter PIN"
                  required
                  className="w-full px-3 py-2 text-xs font-mono bg-slate-50 border border-slate-300 rounded-xl focus:bg-white focus:border-emerald-500"
                />
              </div>
              <div className="sm:col-span-3 flex flex-wrap items-center gap-2 pt-1">
                <button
                  type="submit"
                  disabled={pinSaving}
                  className="px-4 py-2 bg-slate-900 hover:bg-slate-800 text-white rounded-xl text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                >
                  <KeyRound className="w-3.5 h-3.5 text-emerald-400" />
                  <span>{pinSaving ? 'Saving...' : data.student.has_portal_pin ? 'Update Personal PIN' : 'Enable Personal PIN'}</span>
                </button>
                {data.student.has_portal_pin && !pinRemoveConfirm && (
                  <button
                    type="button"
                    onClick={() => setPinRemoveConfirm(true)}
                    className="px-3.5 py-2 bg-white hover:bg-rose-50 text-rose-700 border border-rose-200 rounded-xl text-xs font-semibold cursor-pointer"
                  >
                    Remove PIN
                  </button>
                )}
                {data.student.has_portal_pin && pinRemoveConfirm && (
                  <div className="inline-flex items-center gap-2 text-xs">
                    <span className="text-rose-700 font-semibold">Confirm remove PIN?</span>
                    <button
                      type="button"
                      disabled={pinSaving}
                      onClick={handleRemovePortalPin}
                      className="px-3 py-1.5 bg-rose-600 hover:bg-rose-700 text-white rounded-lg font-bold cursor-pointer disabled:opacity-50"
                    >
                      Yes, Remove
                    </button>
                    <button
                      type="button"
                      onClick={() => setPinRemoveConfirm(false)}
                      className="px-3 py-1.5 bg-slate-100 text-slate-700 rounded-lg font-semibold cursor-pointer"
                    >
                      Cancel
                    </button>
                  </div>
                )}
              </div>
            </form>
          </div>
        </div>
      )}

      {/* OVERVIEW */}
      {tab === 'overview' && (
        <div className="space-y-6">
          {!data.student.has_portal_pin && !dismissPinNotice && (
            <div className="bg-amber-50 border border-amber-200 rounded-2xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="flex items-start gap-2.5 text-xs text-amber-950">
                <ShieldCheck className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
                <div>
                  <p className="font-bold">Protect your results with a Personal Portal PIN</p>
                  <p className="text-amber-800 mt-0.5">
                    Set a private 4–8 digit PIN so nobody else who knows your name and admission number can view your portal.
                  </p>
                </div>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => setTab('profile')}
                  className="px-3.5 py-1.5 bg-slate-900 hover:bg-slate-800 text-white rounded-lg text-xs font-bold cursor-pointer whitespace-nowrap"
                >
                  Set PIN Now
                </button>
                <button
                  type="button"
                  onClick={() => setDismissPinNotice(true)}
                  className="px-2.5 py-1.5 text-xs font-semibold text-amber-800 hover:text-amber-950 cursor-pointer"
                >
                  Later
                </button>
              </div>
            </div>
          )}
          <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
            <div className="bg-white rounded-2xl border border-slate-200 p-4">
              <p className="text-xs text-slate-500">Published Score Avg</p>
              <p className="text-2xl font-bold text-slate-900 mt-1 tabular-nums">
                {latestAverage !== null ? `${latestAverage.toFixed(1)}%` : '—'}
              </p>
              <p className="text-[11px] text-slate-400 mt-0.5 tabular-nums">{data.results.length} subject(s)</p>
            </div>
            <div className="bg-white rounded-2xl border border-slate-200 p-4">
              <p className="text-xs text-slate-500">Attendance Rate</p>
              <p className="text-2xl font-bold text-emerald-700 mt-1 tabular-nums">
                {data.attendance.summary.totalDays > 0 ? `${data.attendance.summary.attendanceRatePct}%` : '—'}
              </p>
              <p className="text-[11px] text-slate-400 mt-0.5 tabular-nums">
                {data.attendance.summary.present}/{data.attendance.summary.totalDays} day(s)
              </p>
            </div>
            <div className="bg-white rounded-2xl border border-slate-200 p-4">
              <p className="text-xs text-slate-500">Report Cards</p>
              <p className="text-2xl font-bold text-slate-900 mt-1 tabular-nums">{data.reportCards.length}</p>
              <p className="text-[11px] text-slate-400 mt-0.5">Published copies</p>
            </div>
            <div className="bg-white rounded-2xl border border-slate-200 p-4">
              <p className="text-xs text-slate-500">Conduct Notes</p>
              <p className="text-2xl font-bold text-slate-900 mt-1 tabular-nums">{data.behaviour.length}</p>
              <p className="text-[11px] text-slate-400 mt-0.5">Shared observations</p>
            </div>
          </div>

          <div className="bg-white rounded-2xl border border-slate-200 p-5 space-y-3">
            <h3 className="text-sm font-bold text-slate-900">Academic Progress Across Terms</h3>
            {data.termTrend.length === 0 ? (
              <p className="py-8 text-center text-xs text-slate-400">
                No published examination trends available yet.
              </p>
            ) : (
              <svg viewBox="0 0 420 140" className="w-full h-36 overflow-visible">
                <line x1="24" y1="115" x2="404" y2="115" stroke="#e2e8f0" strokeWidth="1" />
                {data.termTrend.length > 1 && (
                  <polyline
                    fill="none"
                    stroke="#059669"
                    strokeWidth="2.5"
                    points={data.termTrend
                      .map((pt, i) => {
                        const x = 36 + (i * 356) / Math.max(1, data.termTrend.length - 1);
                        const y = 115 - Math.min(100, Math.max(0, pt.averagePct));
                        return `${x},${y}`;
                      })
                      .join(' ')}
                  />
                )}
                {data.termTrend.map((pt, i) => {
                  const x = data.termTrend.length === 1 ? 210 : 36 + (i * 356) / (data.termTrend.length - 1);
                  const y = 115 - Math.min(100, Math.max(0, pt.averagePct));
                  return (
                    <g key={pt.key}>
                      <circle cx={x} cy={y} r="4.5" fill="#059669" stroke="#fff" strokeWidth="1.5" />
                      <text x={x} y={y - 9} textAnchor="middle" fontSize="10" fontWeight="700" fill="#0f172a">
                        {pt.averagePct.toFixed(1)}%
                      </text>
                      <text x={x} y="132" textAnchor="middle" fontSize="9.5" fill="#64748b">
                        {pt.label.slice(0, 18)}
                      </text>
                    </g>
                  );
                })}
              </svg>
            )}
          </div>
        </div>
      )}

      {/* RESULTS */}
      {tab === 'results' && (
        <div className="space-y-6">
          <form
            onSubmit={handleGenerateStudentReport}
            className="bg-white rounded-2xl border border-slate-200 p-5 space-y-4 text-xs"
          >
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-slate-100">
              <div>
                <h3 className="text-sm font-bold text-slate-900">
                  Generate Performance Result / Report Card
                </h3>
                <p className="text-slate-500 mt-0.5">
                  Compile your published End-of-Term or Full-Session Cumulative results to view or download as PDF.
                </p>
              </div>
              <div className="inline-flex p-1 bg-slate-100 rounded-xl shrink-0">
                <button
                  type="button"
                  onClick={() => setGenReportType('TERM')}
                  className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer whitespace-nowrap ${
                    genReportType === 'TERM' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600'
                  }`}
                >
                  End-of-Term Report
                </button>
                <button
                  type="button"
                  onClick={() => setGenReportType('SESSION')}
                  className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer whitespace-nowrap ${
                    genReportType === 'SESSION' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600'
                  }`}
                >
                  Full-Session Cumulative
                </button>
              </div>
            </div>

            {reportGenError && (
              <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-800">
                {reportGenError}
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 items-end">
              <div>
                <label className="block font-semibold text-slate-700 mb-1">Academic Session</label>
                <select
                  value={genSessionId}
                  onChange={(e) => {
                    const nextSess = e.target.value;
                    setGenSessionId(nextSess);
                    const matched = sessions.find((s) => s.id === nextSess);
                    setGenTermId(matched?.terms?.[0]?.id || '');
                  }}
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-300 rounded-xl"
                >
                  <option value="">Select Session...</option>
                  {sessions.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                    </option>
                  ))}
                </select>
              </div>
              {genReportType === 'TERM' && (
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Term</label>
                  <select
                    value={genTermId}
                    onChange={(e) => setGenTermId(e.target.value)}
                    className="w-full px-3 py-2 bg-slate-50 border border-slate-300 rounded-xl"
                  >
                    <option value="">Select Term...</option>
                    {(sessions.find((s) => s.id === genSessionId)?.terms || []).map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.name}
                      </option>
                    ))}
                  </select>
                </div>
              )}
              <div className={genReportType === 'SESSION' ? 'sm:col-span-2 flex justify-end' : ''}>
                <button
                  type="submit"
                  disabled={generatingReport || !genSessionId}
                  className="w-full sm:w-auto px-4 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl font-bold inline-flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50 whitespace-nowrap"
                >
                  <Printer className="w-3.5 h-3.5" />
                  <span>{generatingReport ? 'Compiling...' : 'Generate & View Report Card'}</span>
                </button>
              </div>
            </div>
          </form>

          <div className="bg-white rounded-2xl border border-slate-200 p-6 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-sm font-bold text-slate-900">Published Examination Results</h3>
              <span className="text-xs font-semibold text-slate-600 tabular-nums">
                {data.results.length} published {isTertiary ? 'course' : 'subject'} result{data.results.length === 1 ? '' : 's'}
              </span>
            </div>
            {data.results.length === 0 ? (
              <p className="py-10 text-center text-xs text-slate-400">No published examination scores yet.</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 text-slate-500 bg-slate-50/70">
                      <th className="py-2.5 px-3">Session · {instLabels.cycle}</th>
                      <th className="py-2.5 px-3">{instLabels.subject}</th>
                      <th className="py-2.5 px-3 text-right">CA</th>
                      <th className="py-2.5 px-3 text-right">Exam</th>
                      <th className="py-2.5 px-3 text-right">Total</th>
                      <th className="py-2.5 px-3 text-center">Grade</th>
                      <th className="py-2.5 px-3">Remark</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {data.results.map((r) => (
                      <tr key={r.id}>
                        <td className="py-2.5 px-3 text-slate-700 whitespace-nowrap">
                          <span className="font-semibold text-slate-900">{r.session_name || '—'}</span>
                          {r.term_name ? <span className="text-slate-500"> · {r.term_name}</span> : null}
                          <div className="text-[10px] text-slate-400">{r.exam_title}</div>
                        </td>
                        <td className="py-2.5 px-3 font-semibold text-slate-900">
                          {r.subject_code ? (
                            <span className="font-mono text-[11px] text-emerald-700 mr-1.5">{r.subject_code}</span>
                          ) : null}
                          <span>{r.subject_name}</span>
                        </td>
                        <td className="py-2.5 px-3 text-right tabular-nums">{r.ca_score ?? '—'}</td>
                        <td className="py-2.5 px-3 text-right tabular-nums">{r.exam_score ?? '—'}</td>
                        <td className="py-2.5 px-3 text-right font-bold tabular-nums">{r.total_score ?? '—'}</td>
                        <td className="py-2.5 px-3 text-center font-bold text-emerald-700">{r.grade || '—'}</td>
                        <td className="py-2.5 px-3 text-slate-600">{r.subject_remark || r.grade_remark || '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      {/* REPORT CARDS */}
      {tab === 'reports' && (
        <div className="space-y-6">
          <form
            onSubmit={handleGenerateStudentReport}
            className="bg-white rounded-2xl border border-slate-200 p-5 space-y-4 text-xs"
          >
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 pb-3 border-b border-slate-100">
              <div>
                <h3 className="text-sm font-bold text-slate-900">
                  Generate End-of-Term or Session Report Card
                </h3>
                <p className="text-slate-500 mt-0.5">
                  Compile published results for any term or an entire academic session to print or save as PDF.
                </p>
              </div>
              <div className="inline-flex p-1 bg-slate-100 rounded-xl shrink-0">
                <button
                  type="button"
                  onClick={() => setGenReportType('TERM')}
                  className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer whitespace-nowrap ${
                    genReportType === 'TERM' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600'
                  }`}
                >
                  End-of-Term Report
                </button>
                <button
                  type="button"
                  onClick={() => setGenReportType('SESSION')}
                  className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer whitespace-nowrap ${
                    genReportType === 'SESSION' ? 'bg-white text-slate-900 shadow-xs' : 'text-slate-600'
                  }`}
                >
                  Full-Session Cumulative
                </button>
              </div>
            </div>

            {reportGenError && (
              <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-rose-800">
                {reportGenError}
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 items-end">
              <div>
                <label className="block font-semibold text-slate-700 mb-1">Academic Session</label>
                <select
                  value={genSessionId}
                  onChange={(e) => {
                    const nextSess = e.target.value;
                    setGenSessionId(nextSess);
                    const matched = sessions.find((s) => s.id === nextSess);
                    setGenTermId(matched?.terms?.[0]?.id || '');
                  }}
                  className="w-full px-3 py-2 bg-slate-50 border border-slate-300 rounded-xl"
                >
                  <option value="">Select Session...</option>
                  {sessions.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.name}
                    </option>
                  ))}
                </select>
              </div>
              {genReportType === 'TERM' && (
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Term</label>
                  <select
                    value={genTermId}
                    onChange={(e) => setGenTermId(e.target.value)}
                    className="w-full px-3 py-2 bg-slate-50 border border-slate-300 rounded-xl"
                  >
                    <option value="">Select Term...</option>
                    {(sessions.find((s) => s.id === genSessionId)?.terms || []).map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.name}
                      </option>
                    ))}
                  </select>
                </div>
              )}
              <div className={genReportType === 'SESSION' ? 'sm:col-span-2 flex justify-end' : ''}>
                <button
                  type="submit"
                  disabled={generatingReport || !genSessionId}
                  className="w-full sm:w-auto px-4 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl font-bold inline-flex items-center justify-center gap-1.5 cursor-pointer disabled:opacity-50 whitespace-nowrap"
                >
                  <Printer className="w-3.5 h-3.5" />
                  <span>{generatingReport ? 'Compiling...' : 'Generate & View Report Card'}</span>
                </button>
              </div>
            </div>
          </form>

          <div className="bg-white rounded-2xl border border-slate-200 p-6 space-y-4">
            <h3 className="text-sm font-bold text-slate-900">Published End-of-Term Report Cards</h3>
            {data.reportCards.length === 0 ? (
              <p className="py-8 text-center text-xs text-slate-400">
                No official published end-of-term report cards archived yet. Use the generator above when scores are published.
              </p>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
                {data.reportCards.map((rc) => (
                  <div key={rc.id} className="p-4 rounded-xl border border-slate-200 flex items-center justify-between gap-4">
                    <div className="space-y-1">
                      <div className="flex items-center gap-2">
                        <p className="font-bold text-slate-900 text-sm">
                          {rc.session_name} · {rc.term_name}
                        </p>
                        <WorkflowStatusBadge status={rc.status} />
                      </div>
                      <p className="text-slate-600 tabular-nums">
                        Average: <strong>{Number(rc.average_score || 0).toFixed(1)}%</strong>
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => handleOpenReportCard(rc.id)}
                      className="px-3.5 py-2 bg-slate-900 hover:bg-slate-800 text-white rounded-xl font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                    >
                      <Printer className="w-3.5 h-3.5" />
                      <span>Open &amp; Print</span>
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="bg-white rounded-2xl border border-slate-200 p-6 space-y-4">
            <h3 className="text-sm font-bold text-slate-900">Published Full-Session Cumulative Report Cards</h3>
            {(!data.sessionReportCards || data.sessionReportCards.length === 0) ? (
              <p className="py-8 text-center text-xs text-slate-400">
                No published full-session cumulative report cards yet.
              </p>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4 text-xs">
                {data.sessionReportCards.map((src) => (
                  <div key={src.id} className="p-4 rounded-xl border border-slate-200 flex items-center justify-between gap-4">
                    <div className="space-y-1">
                      <div className="flex items-center gap-2">
                        <p className="font-bold text-slate-900 text-sm">
                          {src.session_name} · Annual Cumulative
                        </p>
                        <WorkflowStatusBadge status={src.status} />
                      </div>
                      <p className="text-slate-600 tabular-nums">
                        Annual Avg: <strong>{Number(src.average_score || 0).toFixed(1)}%</strong>
                        {src.promotion_status ? ` · ${src.promotion_status}` : ''}
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={() => handleOpenSessionReportCard(src.id)}
                      className="px-3.5 py-2 bg-slate-900 hover:bg-slate-800 text-white rounded-xl font-semibold inline-flex items-center gap-1.5 cursor-pointer"
                    >
                      <Printer className="w-3.5 h-3.5" />
                      <span>Open &amp; Print</span>
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="bg-white rounded-2xl border border-slate-200 p-6 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
            <div className="space-y-1">
              <h3 className="text-sm font-bold text-slate-900">
                {isTertiary ? 'Multi-Year Cumulative Academic Career Transcript' : 'Multi-Year Cumulative Academic Statement'}
              </h3>
              <p className="text-xs text-slate-600">
                View and print your complete academic performance aggregated across all completed sessions, {instLabels.classPlural.toLowerCase()}, and {instLabels.cyclePlural.toLowerCase()}.
              </p>
            </div>
            <button
              type="button"
              onClick={handleOpenCareerTranscript}
              disabled={loadingCareerTranscript}
              className="px-4 py-2.5 bg-slate-900 hover:bg-slate-800 text-white rounded-xl text-xs font-semibold inline-flex items-center gap-2 cursor-pointer disabled:opacity-50 whitespace-nowrap shrink-0"
            >
              <Printer className="w-3.5 h-3.5 text-emerald-400" />
              <span>{loadingCareerTranscript ? 'Compiling Career Record...' : 'Open Full Career Transcript'}</span>
            </button>
          </div>
        </div>
      )}

      {/* ATTENDANCE */}
      {tab === 'attendance' && (
        <div className="bg-white rounded-2xl border border-slate-200 p-6 space-y-4">
          <h3 className="text-sm font-bold text-slate-900">Published Attendance Record</h3>
          {data.attendance.records.length === 0 ? (
            <p className="py-10 text-center text-xs text-slate-400">No published attendance logs yet.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left text-xs">
                <thead>
                  <tr className="border-b border-slate-200 text-slate-500 bg-slate-50/70">
                    <th className="py-2.5 px-3">Date</th>
                    <th className="py-2.5 px-3">Status</th>
                    <th className="py-2.5 px-3">Notes</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100">
                  {data.attendance.records.map((rec) => (
                    <tr key={rec.id}>
                      <td className="py-2.5 px-3 font-mono text-slate-700 tabular-nums">{rec.attendance_date}</td>
                      <td className="py-2.5 px-3">
                        <AttendanceBadge status={rec.status} />
                      </td>
                      <td className="py-2.5 px-3 text-slate-600">{rec.notes || '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* BEHAVIOUR & REMARKS */}
      {tab === 'behaviour' && (
        <div className="space-y-6">
          <div className="bg-white rounded-2xl border border-slate-200 p-6 space-y-3 text-xs">
            <h3 className="text-sm font-bold text-slate-900">Teacher Remarks</h3>
            {data.teacherRemarks.length === 0 ? (
              <p className="text-slate-400 italic">No official remarks shared yet.</p>
            ) : (
              <div className="space-y-2">
                {data.teacherRemarks.map((rm) => (
                  <div key={rm.id} className="p-3.5 rounded-xl border border-slate-200 bg-slate-50">
                    <p className="font-semibold text-slate-900">
                      {rm.session_name} · {rm.term_name}
                    </p>
                    <p className="text-slate-700 mt-1">{rm.remark_text}</p>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="bg-white rounded-2xl border border-slate-200 p-6 space-y-3 text-xs">
            <h3 className="text-sm font-bold text-slate-900">Behaviour Highlights</h3>
            {data.behaviour.length === 0 ? (
              <p className="text-slate-400 italic">No behaviour notes shared with student portal.</p>
            ) : (
              <div className="divide-y divide-slate-100">
                {data.behaviour.map((b) => (
                  <div key={b.id} className="py-3 first:pt-0 last:pb-0 space-y-1">
                    <div className="flex items-center gap-2">
                      <span className="font-bold text-slate-900">{b.title}</span>
                      <SeverityBadge severity={b.severity} />
                    </div>
                    <p className="text-[11px] text-slate-500">
                      {b.category} · <span className="font-mono tabular-nums">{b.record_date}</span>
                    </p>
                    <p className="text-slate-700">{b.description}</p>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* TIMETABLE & PUBLIC CALENDAR */}
      {tab === 'timetable' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 text-xs">
          <div className="lg:col-span-7 bg-white rounded-2xl border border-slate-200 p-6 space-y-4">
            <h3 className="text-sm font-bold text-slate-900">
              My Class Timetable · {data.student.class_name || 'Schedule'} ({(data.timetable || []).length})
            </h3>
            {!data.timetable || data.timetable.length === 0 ? (
              <p className="py-10 text-center text-slate-400">No timetable slots published for your class yet.</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 text-slate-500 bg-slate-50/70">
                      <th className="py-2.5 px-3">Day</th>
                      <th className="py-2.5 px-3">Time</th>
                      <th className="py-2.5 px-3">Subject</th>
                      <th className="py-2.5 px-3">Teacher</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {data.timetable.map((slot) => (
                      <tr key={slot.id}>
                        <td className="py-2.5 px-3 font-semibold text-slate-900">{slot.day_of_week}</td>
                        <td className="py-2.5 px-3 font-mono tabular-nums text-slate-600">
                          {slot.start_time} – {slot.end_time}
                        </td>
                        <td className="py-2.5 px-3 font-semibold text-emerald-700">{slot.subject_name}</td>
                        <td className="py-2.5 px-3 text-slate-600">{slot.teacher_name || '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          <div className="lg:col-span-5 bg-white rounded-2xl border border-slate-200 p-6 space-y-4">
            <h3 className="text-sm font-bold text-slate-900">
              School Events Calendar ({(data.events || []).length})
            </h3>
            {!data.events || data.events.length === 0 ? (
              <p className="py-10 text-center text-slate-400">No upcoming school events scheduled.</p>
            ) : (
              <div className="divide-y divide-slate-100">
                {data.events.map((ev) => (
                  <div key={ev.id} className="py-3 first:pt-0 last:pb-0 space-y-1">
                    <p className="font-mono text-[11px] text-emerald-700 font-semibold tabular-nums">
                      {ev.event_date}{ev.location ? ` · ${ev.location}` : ''}
                    </p>
                    <p className="font-bold text-slate-900">{ev.title}</p>
                    {ev.description && <p className="text-slate-600">{ev.description}</p>}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* SCHOOL ANNOUNCEMENTS */}
      {tab === 'announcements' && (
        <div className="bg-white rounded-2xl border border-slate-200 p-6 space-y-4 text-xs">
          <h3 className="text-sm font-bold text-slate-900">School Announcements ({data.announcements.length})</h3>
          {data.announcements.length === 0 ? (
            <p className="py-10 text-center text-slate-400">No announcements published for students yet.</p>
          ) : (
            <div className="divide-y divide-slate-100">
              {data.announcements.map((a) => (
                <div key={a.id} className="py-3.5 first:pt-0 last:pb-0 space-y-1">
                  <div className="flex items-center justify-between gap-2">
                    <p className="font-bold text-slate-900 text-sm">{a.title}</p>
                    <span className="text-[10px] font-mono text-slate-400 tabular-nums">
                      {a.published_at ? new Date(a.published_at).toLocaleDateString() : ''}
                    </span>
                  </div>
                  <p className="text-slate-700 whitespace-pre-line leading-relaxed">{a.content}</p>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* NOTIFICATIONS */}
      {tab === 'notifications' && (
        <div className="bg-white rounded-2xl border border-slate-200 p-6 space-y-4 text-xs">
          <h3 className="text-sm font-bold text-slate-900">Notifications ({data.notifications.length})</h3>
          {data.notifications.length === 0 ? (
            <p className="py-10 text-center text-slate-400">No notifications yet.</p>
          ) : (
            <div className="divide-y divide-slate-100">
              {data.notifications.map((n) => (
                <div key={n.id} className="py-3 first:pt-0 last:pb-0 flex items-start justify-between gap-3">
                  <div className="space-y-0.5">
                    <p className="font-semibold text-slate-900">{n.title}</p>
                    <p className="text-slate-600">{n.message}</p>
                    <p className="text-[10px] font-mono text-slate-400 tabular-nums">
                      {new Date(n.created_at).toLocaleString()}
                    </p>
                  </div>
                  {!n.read_at && (
                    <button
                      type="button"
                      onClick={() => handleMarkNoticeRead(n.id)}
                      className="p-1.5 rounded-lg bg-emerald-50 text-emerald-700 hover:bg-emerald-100 shrink-0 cursor-pointer"
                      title="Mark read"
                    >
                      <Check className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* CONDITIONAL READ-ONLY FEES TAB */}
      {tab === 'fees' && data.feesVisible && (
        <div className="bg-white rounded-2xl border border-slate-200 p-6 space-y-5 text-xs">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div className="p-4 rounded-xl border border-slate-200 bg-slate-50">
              <p className="text-slate-500">Total Billed</p>
              <p className="text-lg font-bold text-slate-900 tabular-nums">
                ₦{Number(data.feeSummary?.totalBilledNaira || 0).toLocaleString()}
              </p>
            </div>
            <div className="p-4 rounded-xl border border-slate-200 bg-slate-50">
              <p className="text-slate-500">Total Paid</p>
              <p className="text-lg font-bold text-emerald-700 tabular-nums">
                ₦{Number(data.feeSummary?.totalPaidNaira || 0).toLocaleString()}
              </p>
            </div>
            <div className="p-4 rounded-xl border border-slate-200 bg-slate-50">
              <p className="text-slate-500">Outstanding</p>
              <p className="text-lg font-bold text-rose-700 tabular-nums">
                ₦{Number(data.feeSummary?.outstandingNaira || 0).toLocaleString()}
              </p>
            </div>
          </div>

          <div className="space-y-2">
            <h3 className="text-sm font-bold text-slate-900">Receipts</h3>
            {data.receipts.length === 0 ? (
              <p className="text-slate-400 italic">No receipts issued yet.</p>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead>
                    <tr className="border-b border-slate-200 text-slate-500">
                      <th className="py-2 px-3">Receipt #</th>
                      <th className="py-2 px-3">Date</th>
                      <th className="py-2 px-3 text-right">Amount</th>
                      <th className="py-2 px-3 text-right">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100">
                    {data.receipts.map((rcp) => (
                      <tr key={rcp.id}>
                        <td className="py-2 px-3 font-mono font-semibold">{rcp.receipt_number}</td>
                        <td className="py-2 px-3 font-mono tabular-nums">
                          {new Date(rcp.issue_date || rcp.created_at).toLocaleDateString()}
                        </td>
                        <td className="py-2 px-3 text-right font-bold tabular-nums text-emerald-700">
                          ₦{Number(rcp.amount_naira ?? rcp.amount / 100).toLocaleString()}
                        </td>
                        <td className="py-2 px-3 text-right">
                          <button
                            type="button"
                            onClick={() => handleOpenReceipt(rcp.id)}
                            className="px-3 py-1 bg-slate-900 text-white rounded-lg text-[11px] font-semibold inline-flex items-center gap-1 cursor-pointer"
                          >
                            <Receipt className="w-3 h-3" />
                            <span>View</span>
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}

      <PrintableReportCardModal
        reportCard={viewingRc}
        isOpen={Boolean(viewingRc)}
        onClose={() => setViewingRc(null)}
      />

      <PrintableReceiptModal
        receipt={viewingReceipt}
        isOpen={Boolean(viewingReceipt)}
        onClose={() => setViewingReceipt(null)}
      />

      {viewingCareerTranscript && (
        <PrintableCareerTranscriptModal
          transcript={viewingCareerTranscript}
          onClose={() => setViewingCareerTranscript(null)}
        />
      )}
    </div>
  );
};
