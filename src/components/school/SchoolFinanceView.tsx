import { exportTableToPdf } from '../../utils/pdfExport.ts';
import React, { useEffect, useMemo, useState } from 'react';
import {
  CreditCard,
  Plus,
  Search,
  Printer,
  FileText,
  DollarSign,
  TrendingUp,
  AlertCircle,
  CheckCircle2,
  MessageSquare,
  Send,
  Clock,
  Layers,
  Download,
  Percent,
  X,
  ChevronRight,
  ShieldCheck,
  Tag,
  Receipt,
  FileSpreadsheet,
  Globe,
  RefreshCw,
  Copy,
  Check,
  Zap,
  Edit3,
  Trash2,
  ClipboardPaste,
  SlidersHorizontal,
  Sparkles,
  RotateCcw,
  Ban,
  Power,
} from 'lucide-react';
import { useAuth } from '../../context/AuthContext.js';
import { api, safeFetch } from '../../services/api.js';
import { copyTextToClipboard } from '../../utils/clipboard.js';
import { resolveInstitutionProfile } from '../../utils/institutionMode.js';
import {
  formatKoboToNaira,
  koboToInputValue,
  parseNairaToKobo,
} from '../../utils/bulkPaidFeesParser.js';
import {
  InvoiceDef,
  PaymentItem,
  FeeCategoryItem,
  FeeStructureDef,
  FinancialStatsDef,
  ClassItem,
  AcademicSessionItem,
  Student,
  ReceiptItem,
  GatewayStatus,
} from '../../types/index.js';
import { ModalPortal } from '../common/ModalPortal.js';
import { PrintableInvoiceModal } from './PrintableInvoiceModal.js';
import { PrintableReceiptModal } from './PrintableReceiptModal.js';
import { BulkImportPaidFeesModal } from './BulkImportPaidFeesModal.js';
import {
  BulkAdjustFeesModal,
  CloneFeeStructureModal,
  EditInvoiceModal,
  FeeStructureEditorModal,
  InlineCategoryCreator,
} from './FeeAdjustmentModals.js';

const STANDARD_CATEGORY_SUGGESTIONS: Array<{ name: string; description: string }> = [
  { name: 'School Fees / Tuition', description: 'Core academic tuition fee' },
  { name: 'PTA Fees', description: 'Parent-Teacher Association levy' },
  { name: 'Hostel / Boarding Fees', description: 'Student accommodation & boarding' },
  { name: 'Examination Fees', description: 'Internal & external exam fees' },
  { name: 'Uniform & Books', description: 'Uniforms, textbooks & stationery' },
  { name: 'Development Levy', description: 'Campus infrastructure & facilities' },
  { name: 'Transport / Bus', description: 'School shuttle & bus service' },
  { name: 'Lab & ICT Fee', description: 'Science laboratory & computer studio' },
  { name: 'Medical & Health', description: 'School clinic & student health cover' },
  { name: 'Sports & Extra-Curricular', description: 'Athletics, clubs & excursions' },
  { name: 'Acceptance / Registration Fee', description: 'New intake registration & admission' },
];

function formatBillingCycleLabel(cycle?: string): string {
  switch (cycle) {
    case 'PER_SEMESTER':
      return 'Per Semester';
    case 'PER_SESSION':
      return 'Per Session';
    case 'ONE_TIME':
      return 'One-Time';
    case 'PER_TERM':
    default:
      return 'Per Term';
  }
}

function defaultDueDate30Days(): string {
  const d = new Date();
  d.setDate(d.getDate() + 30);
  return d.toISOString().slice(0, 10);
}

export const SchoolFinanceView: React.FC = () => {
  const { activeSchool: currentSchool, user } = useAuth();
  const profile = useMemo(
    () => resolveInstitutionProfile(currentSchool, (currentSchool as any)?.settings),
    [currentSchool]
  );

  const classLabel = profile.labels.classLabel || 'Class';
  const classPlural = profile.labels.classPlural || 'Classes';
  const cycleLabel = profile.labels.cycle || 'Term';
  const idLabel = profile.labels.studentId || 'Admission No.';
  const isTertiary = profile.isTertiary;

  const [activeTab, setActiveTab] = useState<
    'overview' | 'invoices' | 'payments' | 'gateways' | 'reports' | 'structures' | 'categories'
  >('overview');

  // Core Data
  const [stats, setStats] = useState<FinancialStatsDef | null>(null);
  const [invoices, setInvoices] = useState<InvoiceDef[]>([]);
  const [payments, setPayments] = useState<PaymentItem[]>([]);
  const [categories, setCategories] = useState<FeeCategoryItem[]>([]);
  const [structures, setStructures] = useState<FeeStructureDef[]>([]);
  const [classes, setClasses] = useState<ClassItem[]>([]);
  const [students, setStudents] = useState<Student[]>([]);
  const [sessions, setSessions] = useState<AcademicSessionItem[]>([]);
  const [, setGateways] = useState<GatewayStatus[]>([]);

  // Gateways & Webhooks Data
  const [webhookCopied, setWebhookCopied] = useState(false);
  const [webhookSimulating, setWebhookSimulating] = useState(false);
  const [webhookResult, setWebhookResult] = useState<any>(null);

  // Filter States
  const [searchQuery, setSearchQuery] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [classFilter, setClassFilter] = useState('');

  // Payment Tab Filter States
  const [paySearchQuery, setPaySearchQuery] = useState('');
  const [payStatusFilter, setPayStatusFilter] = useState('');
  const [payMethodFilter, setPayMethodFilter] = useState('');

  // Loading & Feedback States
  const [loading, setLoading] = useState(true);
  const [actionLoading, setActionLoading] = useState(false);
  const [csvDownloading, setCsvDownloading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  // Modals: Print Invoice & Receipt
  const [selectedInvoice, setSelectedInvoice] = useState<InvoiceDef | null>(null);
  const [isPrintModalOpen, setIsPrintModalOpen] = useState(false);
  const [selectedReceipt, setSelectedReceipt] = useState<ReceiptItem | null>(null);
  const [isReceiptModalOpen, setIsReceiptModalOpen] = useState(false);

  // New Upgraded Modals
  const [isBulkImportModalOpen, setIsBulkImportModalOpen] = useState(false);
  const [isBulkAdjustModalOpen, setIsBulkAdjustModalOpen] = useState(false);
  const [isStructureModalOpen, setIsStructureModalOpen] = useState(false);
  const [editingStructure, setEditingStructure] = useState<FeeStructureDef | null>(null);
  const [cloningStructure, setCloningStructure] = useState<FeeStructureDef | null>(null);
  const [editingInvoice, setEditingInvoice] = useState<InvoiceDef | null>(null);

  // Payment Modal
  const [isPaymentModalOpen, setIsPaymentModalOpen] = useState(false);
  const [paymentInvoice, setPaymentInvoice] = useState<InvoiceDef | null>(null);
  const [payAmount, setPayAmount] = useState('');
  const [payMethod, setPayMethod] = useState<'BANK_TRANSFER' | 'POS' | 'CASH' | 'ONLINE' | 'CHEQUE'>('BANK_TRANSFER');
  const [payDate, setPayDate] = useState(new Date().toISOString().slice(0, 10));
  const [payNotes, setPayNotes] = useState('');
  const [isPendingPayment, setIsPendingPayment] = useState(false);

  // Online Checkout Simulator Modal
  const [isCheckoutModalOpen, setIsCheckoutModalOpen] = useState(false);
  const [checkoutInvoice, setCheckoutInvoice] = useState<InvoiceDef | null>(null);
  const [checkoutProvider, setCheckoutProvider] = useState<'TEST_SANDBOX' | 'PAYSTACK' | 'FLUTTERWAVE'>('TEST_SANDBOX');
  const [checkoutAmount, setCheckoutAmount] = useState('');
  const [checkoutEmail, setCheckoutEmail] = useState('');
  const [checkoutSimulating, setCheckoutSimulating] = useState(false);

  // Discount / Scholarship Modal
  const [isDiscountModalOpen, setIsDiscountModalOpen] = useState(false);
  const [discountInvoice, setDiscountInvoice] = useState<InvoiceDef | null>(null);
  const [discountType, setDiscountType] = useState<'FIXED' | 'PERCENTAGE' | 'SCHOLARSHIP' | 'WAIVER'>('SCHOLARSHIP');
  const [discountVal, setDiscountVal] = useState('');
  const [discountReason, setDiscountReason] = useState('');

  // Create Single Invoice Modal
  const [isCreateInvoiceModalOpen, setIsCreateInvoiceModalOpen] = useState(false);
  const [newInvStudentSearch, setNewInvStudentSearch] = useState('');
  const [newInvStudentId, setNewInvStudentId] = useState('');
  const [newInvSessionId, setNewInvSessionId] = useState('');
  const [newInvTermId, setNewInvTermId] = useState('');
  const [newInvDueDate, setNewInvDueDate] = useState(defaultDueDate30Days());
  const [newInvNotes, setNewInvNotes] = useState('');
  const [newInvShowInlineCat, setNewInvShowInlineCat] = useState(false);
  const [newInvItems, setNewInvItems] = useState<Array<{ categoryId: string; desc: string; qty: number; unit: string }>>([
    { categoryId: '', desc: 'School Fees / Tuition', qty: 1, unit: '25000.00' },
  ]);

  // Bulk Generate Modal
  const [isBulkModalOpen, setIsBulkModalOpen] = useState(false);
  const [bulkFsId, setBulkFsId] = useState('');
  const [bulkClassId, setBulkClassId] = useState('ALL');
  const [bulkSessionId, setBulkSessionId] = useState('');
  const [bulkTermId, setBulkTermId] = useState('');
  const [bulkDueDate, setBulkDueDate] = useState(defaultDueDate30Days());
  const [bulkSkipExisting, setBulkSkipExisting] = useState(true);

  // Create / Edit Fee Category Modal
  const [isCategoryModalOpen, setIsCategoryModalOpen] = useState(false);
  const [editingCategory, setEditingCategory] = useState<FeeCategoryItem | null>(null);
  const [catName, setCatName] = useState('');
  const [catDesc, setCatDesc] = useState('');
  const [catStatus, setCatStatus] = useState<'ACTIVE' | 'INACTIVE'>('ACTIVE');

  // In-app Confirmation / Reason Modals (Zero window.confirm / window.prompt)
  const [confirmAction, setConfirmAction] = useState<{
    title: string;
    message: string;
    confirmLabel: string;
    tone: 'danger' | 'primary';
    requireReason?: boolean;
    reasonPlaceholder?: string;
    onConfirm: (reason: string) => Promise<void>;
  } | null>(null);
  const [confirmReason, setConfirmReason] = useState('');

  // Reports
  const [reportSubTab, setReportSubTab] = useState<'summary' | 'daily' | 'monthly' | 'defaulters'>('summary');
  const [reminderModalDefaulter, setReminderModalDefaulter] = useState<any | null>(null);
  const [reminderCustomNote, setReminderCustomNote] = useState('');
  const [reminderSending, setReminderSending] = useState(false);
  const [reminderResult, setReminderResult] = useState<any | null>(null);
  const [reportData, setReportData] = useState<{
    classRevenue: any[];
    categoryRevenue: any[];
    paymentMethods: any[];
  } | null>(null);
  const [dailyReports, setDailyReports] = useState<any[]>([]);
  const [monthlyReports, setMonthlyReports] = useState<any[]>([]);
  const [defaulters, setDefaulters] = useState<any[]>([]);

  const fetchFinanceData = async () => {
    try {
      setLoading(true);
      setError(null);

      const [statsRes, invRes, payRes, catRes, fsRes, classRes, stuRes, sesRes, gwRes] = await Promise.all([
        api.getFinancialDashboardStats().catch(() => ({ stats: null })),
        api.getInvoices({ limit: 500 }).catch(() => ({ invoices: [], total: 0 })),
        api.getPayments({ limit: 500 }).catch(() => ({ payments: [] })),
        api.getFeeCategories().catch(() => ({ categories: [] })),
        api.getFeeStructures().catch(() => ({ feeStructures: [] })),
        api.getSchoolClasses().catch(() => ({ classes: [] })),
        api.getSchoolStudents({ limit: 500 }).catch(() => ({ students: [] })),
        api.getSchoolAcademicSessions().catch(() => ({ sessions: [] })),
        api.getGatewayStatus().catch(() => ({ providers: [] })),
      ]);

      if (statsRes.stats) setStats(statsRes.stats);
      setInvoices(invRes.invoices || []);
      setPayments(payRes.payments || []);
      setCategories(catRes.categories || []);
      setStructures(fsRes.feeStructures || []);
      setClasses(classRes.classes || []);
      setStudents(stuRes.students || []);
      setSessions(sesRes.sessions || []);
      setGateways(gwRes.providers || []);
    } catch (err: any) {
      setError(err.message || 'Failed to load financial records.');
    } finally {
      setLoading(false);
    }
  };

  const fetchReports = async () => {
    try {
      const [repRes, dailyRes, monthlyRes, defRes] = await Promise.all([
        api.getFinancialReportsSummary().catch(() => null),
        api.getDailyCollectionsReport(14).catch(() => ({ daily: [] })),
        api.getMonthlyCollectionsReport().catch(() => ({ monthly: [] })),
        api.getDefaultersReport().catch(() => ({ defaulters: [] })),
      ]);
      if (repRes) setReportData(repRes);
      setDailyReports(dailyRes.daily || []);
      setMonthlyReports(monthlyRes.monthly || []);
      setDefaulters(defRes.defaulters || []);
    } catch (err: any) {
      console.error('Failed to load reports:', err);
    }
  };

  useEffect(() => {
    fetchFinanceData();
  }, [currentSchool?.id]);

  useEffect(() => {
    if (activeTab === 'reports') {
      fetchReports();
    }
  }, [activeTab]);

  // Authenticated CSV Export Helper
  const handleDownloadCsv = async (
    type: 'invoices' | 'payments',
    params?: { status?: string; academic_session_id?: string }
  ) => {
    try {
      setCsvDownloading(true);
      setError(null);
      await api.downloadFinanceCsv(type, params);
      setSuccessMsg(`Exported ${type} CSV successfully.`);
    } catch (err: any) {
      setError(err.message || 'CSV export failed.');
    } finally {
      setCsvDownloading(false);
    }
  };

  // Filtered invoices
  const filteredInvoices = useMemo(() => {
    return invoices.filter((inv) => {
      if (statusFilter && inv.status !== statusFilter) return false;
      if (classFilter && inv.class_id !== classFilter) return false;
      if (searchQuery) {
        const q = searchQuery.toLowerCase();
        const matchInv = inv.invoice_number.toLowerCase().includes(q);
        const matchName = (inv.student_name || '').toLowerCase().includes(q);
        const matchAdm = (inv.admission_number || '').toLowerCase().includes(q);
        if (!matchInv && !matchName && !matchAdm) return false;
      }
      return true;
    });
  }, [invoices, statusFilter, classFilter, searchQuery]);

  const handleExportInvoicesPdf = () => {
    exportTableToPdf({
      title: 'Official Invoices & Billing Statement',
      subtitle: 'Comprehensive Student Billing Register',
      school: {
        name: currentSchool?.name || 'School Portal',
        slug: currentSchool?.slug,
        email: currentSchool?.email,
        phone: currentSchool?.phone,
        address: currentSchool?.address,
        state: currentSchool?.state,
      },
      columns: [
        { header: 'Invoice #', key: 'invoice_number' },
        { header: 'Student', key: 'student_name' },
        { header: classLabel, key: 'class_name' },
        {
          header: 'Total (₦)',
          key: 'total',
          align: 'right',
          format: (val) => Number(val || 0).toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
        },
        {
          header: 'Paid (₦)',
          key: 'amount_paid',
          align: 'right',
          format: (val) => Number(val || 0).toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
        },
        {
          header: 'Balance (₦)',
          key: 'balance',
          align: 'right',
          format: (val) => Number(val || 0).toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 }),
        },
        { header: 'Status', key: 'status', align: 'center' },
      ],
      data: filteredInvoices.map((inv) => ({
        invoice_number: inv.invoice_number,
        student_name: inv.student_name || (inv as any).student_admission_number || (inv as any).admission_number || '-',
        class_name: inv.class_name || '-',
        total: (inv.total || 0) / 100,
        amount_paid: (inv.amount_paid || 0) / 100,
        balance: (inv.balance || 0) / 100,
        status: inv.status,
      })),
      summaryItems: [
        {
          label: 'Total Invoiced',
          value: formatKoboToNaira(filteredInvoices.reduce((acc, i) => acc + (i.total || 0), 0)),
        },
        {
          label: 'Total Paid',
          value: formatKoboToNaira(filteredInvoices.reduce((acc, i) => acc + (i.amount_paid || 0), 0)),
        },
        {
          label: 'Outstanding Balance',
          value: formatKoboToNaira(filteredInvoices.reduce((acc, i) => acc + (i.balance || 0), 0)),
        },
      ],
    });
  };

  // Open Official Receipt
  const handleOpenReceipt = async (p: PaymentItem) => {
    try {
      setActionLoading(true);
      if (p.receipt_id) {
        const res = await api.getReceiptDetails(p.receipt_id);
        setSelectedReceipt(res.receipt);
        setIsReceiptModalOpen(true);
        return;
      }

      const res = await api.getReceipts({ search: p.payment_reference });
      if (res.receipts && res.receipts.length > 0) {
        setSelectedReceipt(res.receipts[0]);
        setIsReceiptModalOpen(true);
        return;
      }

      setSelectedReceipt({
        id: p.id,
        school_id: p.school_id,
        receipt_number: p.receipt_number || p.payment_reference,
        payment_id: p.id,
        invoice_id: p.invoice_id,
        student_id: p.student_id,
        amount: p.amount,
        amount_naira: p.amount_naira || p.amount / 100,
        previous_balance: (p.invoice_balance || 0) + p.amount,
        previous_balance_naira: ((p.invoice_balance || 0) + p.amount) / 100,
        current_balance: p.invoice_balance || 0,
        current_balance_naira: (p.invoice_balance || 0) / 100,
        issue_date: p.payment_date,
        issued_by: p.received_by,
        issuer_name: p.receiver_name || 'Bursary Officer',
        notes: p.notes,
        created_at: p.created_at || new Date().toISOString(),
        payment_reference: p.payment_reference,
        internal_reference: p.internal_reference,
        payment_method: p.payment_method,
        payment_status: p.status,
        invoice_number: p.invoice_number,
        student_name: p.student_name,
        admission_number: p.admission_number,
        class_name: p.class_name,
        class_display_name: p.class_display_name,
        school_name: currentSchool?.name,
        school_slug: currentSchool?.slug,
        school_type: currentSchool?.type,
        school_address: currentSchool?.address,
        school_state: currentSchool?.state,
        school_lga: currentSchool?.lga,
        school_phone: currentSchool?.phone,
        school_email: currentSchool?.email,
        school_website: currentSchool?.website,
        school_logo_url: currentSchool?.logo_url,
      });
      setIsReceiptModalOpen(true);
    } catch (err: any) {
      setError('Could not open receipt: ' + err.message);
    } finally {
      setActionLoading(false);
    }
  };

  // In-app Confirm Runner
  const openConfirmDialog = (cfg: NonNullable<typeof confirmAction>) => {
    setConfirmReason('');
    setConfirmAction(cfg);
  };

  const executeConfirmDialog = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!confirmAction) return;
    if (confirmAction.requireReason && !confirmReason.trim()) {
      setError('Please enter a reason for the audit trail.');
      return;
    }
    try {
      setActionLoading(true);
      setError(null);
      await confirmAction.onConfirm(confirmReason.trim());
      setConfirmAction(null);
      setConfirmReason('');
    } catch (err: any) {
      setError(err.message || 'Action failed.');
    } finally {
      setActionLoading(false);
    }
  };

  // Handle Recording Payment
  const handleSendReminder = async (studentId: string, customNote?: string) => {
    setReminderSending(true);
    setReminderResult(null);
    try {
      const res = await api.sendDefaulterReminder(studentId, 'ALL', customNote);
      setReminderResult(res);
    } catch (err: any) {
      setError(err?.message || 'Failed to dispatch reminder');
    } finally {
      setReminderSending(false);
    }
  };

  const handleRecordPayment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!paymentInvoice) return;
    const amtKobo = parseNairaToKobo(payAmount);
    if (!Number.isFinite(amtKobo) || amtKobo <= 0) {
      setError('Please enter a valid payment amount greater than zero.');
      return;
    }
    try {
      setActionLoading(true);
      setError(null);
      const res = await api.recordPayment(paymentInvoice.id, {
        amount_kobo: amtKobo,
        payment_method: payMethod,
        payment_date: payDate,
        notes: payNotes,
        is_pending: isPendingPayment,
      });

      if (isPendingPayment) {
        setSuccessMsg(`Payment of ${formatKoboToNaira(amtKobo)} logged as pending verification.`);
      } else {
        setSuccessMsg(`Payment of ${formatKoboToNaira(amtKobo)} confirmed. Official receipt generated.`);
        if (res.payment?.receipt?.receiptId) {
          const rRes = await api.getReceiptDetails(res.payment.receipt.receiptId);
          setSelectedReceipt(rRes.receipt);
          setIsReceiptModalOpen(true);
        }
      }

      setIsPaymentModalOpen(false);
      setPayAmount('');
      setPayNotes('');
      setIsPendingPayment(false);
      fetchFinanceData();
    } catch (err: any) {
      setError(err.message || 'Payment recording failed.');
    } finally {
      setActionLoading(false);
    }
  };

  // Handle Online Checkout Simulation
  const handleSimulateOnlineCheckout = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!checkoutInvoice) return;
    const amtKobo = parseNairaToKobo(checkoutAmount);
    if (!Number.isFinite(amtKobo) || amtKobo <= 0) {
      setError('Enter a valid checkout amount.');
      return;
    }
    try {
      setCheckoutSimulating(true);
      setError(null);

      const initRes = await api.initializeOnlineCheckout(checkoutInvoice.id, {
        provider: checkoutProvider,
        amount_kobo: amtKobo,
        email: checkoutEmail || user?.email || 'guardian@student.sch.ng',
      });

      const verifyRes = await api.verifyOnlinePayment({
        provider: checkoutProvider,
        reference: initRes.providerReference,
        invoice_id: checkoutInvoice.id,
        amount_kobo: amtKobo,
      });

      setSuccessMsg(`Payment confirmed via ${checkoutProvider}. Official receipt issued.`);
      setIsCheckoutModalOpen(false);
      fetchFinanceData();

      if (verifyRes.payment?.receipt?.receiptId) {
        const rRes = await api.getReceiptDetails(verifyRes.payment.receipt.receiptId);
        setSelectedReceipt(rRes.receipt);
        setIsReceiptModalOpen(true);
      }
    } catch (err: any) {
      setError(err.message || 'Online payment simulation failed.');
    } finally {
      setCheckoutSimulating(false);
    }
  };

  // Handle Simulate Webhook
  const handleSimulateWebhook = async (providerName: string) => {
    try {
      setWebhookSimulating(true);
      setError(null);
      const targetInvoice = invoices.find((inv) => inv.balance > 0) || invoices[0];
      if (!targetInvoice) {
        setError('No active invoices available for webhook testing.');
        return;
      }

      const testAmountKobo = Math.min(targetInvoice.balance, 1000000);
      const testRef = `wh_demo_${Date.now()}`;

      const json = await safeFetch(`/api/v1/webhooks/payments/${providerName.toLowerCase()}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-webhook-signature': 'sandbox-test-sig',
        },
        body: JSON.stringify({
          event: 'charge.success',
          reference: testRef,
          provider_reference: testRef,
          amount_kobo: testAmountKobo,
          currency: 'NGN',
          school_id: currentSchool?.id,
          invoice_id: targetInvoice.id,
          student_id: targetInvoice.student_id,
          internal_reference: `PAY-WH-${Date.now().toString().slice(-4)}`,
        }),
      });

      setWebhookResult(json);
      setSuccessMsg(`Webhook verified idempotently. Receipt #${json.receiptNumber} generated.`);
      fetchFinanceData();
    } catch (err: any) {
      setError(`Webhook error: ${err.message}`);
    } finally {
      setWebhookSimulating(false);
    }
  };

  // Handle Applying Discount
  const handleApplyDiscount = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!discountInvoice) return;
    try {
      setActionLoading(true);
      setError(null);
      await api.applyInvoiceDiscount(discountInvoice.id, {
        type: discountType,
        amount: discountType !== 'PERCENTAGE' ? discountVal : undefined,
        percentage: discountType === 'PERCENTAGE' ? parseFloat(discountVal) : undefined,
        reason: discountReason,
      });
      setSuccessMsg(`Adjustment applied to ${discountInvoice.invoice_number}.`);
      setIsDiscountModalOpen(false);
      setDiscountVal('');
      setDiscountReason('');
      fetchFinanceData();
    } catch (err: any) {
      setError(err.message || 'Failed to apply discount.');
    } finally {
      setActionLoading(false);
    }
  };

  // Open Create Invoice Modal with sensible defaults
  const openCreateInvoiceModal = () => {
    const activeSes = sessions.find((s) => s.status === 'ACTIVE') || sessions[0];
    setNewInvSessionId(activeSes?.id || '');
    setNewInvTermId('');
    setNewInvDueDate(defaultDueDate30Days());
    setNewInvStudentSearch('');
    setNewInvShowInlineCat(false);
    setNewInvItems([
      {
        categoryId: categories[0]?.id || '',
        desc: categories[0]?.name || 'School Fees / Tuition',
        qty: 1,
        unit: '25000.00',
      },
    ]);
    setIsCreateInvoiceModalOpen(true);
  };

  const handleLoadStructureIntoNewInvoice = (structureId: string) => {
    const fs = structures.find((s) => s.id === structureId);
    if (!fs) return;
    if (fs.academic_session_id) setNewInvSessionId(fs.academic_session_id);
    if (fs.term_id) setNewInvTermId(fs.term_id);
    setNewInvNotes(fs.name);
    if (fs.items && fs.items.length > 0) {
      setNewInvItems(
        fs.items.map((it) => ({
          categoryId: it.fee_category_id || '',
          desc: it.description || it.category_name || 'Fee Item',
          qty: 1,
          unit: koboToInputValue(it.amount),
        }))
      );
    }
  };

  const newInvTotalKobo = useMemo(() => {
    return newInvItems.reduce((sum, it) => {
      const k = parseNairaToKobo(it.unit);
      const q = Math.max(1, Number(it.qty) || 1);
      return sum + (Number.isFinite(k) && k >= 0 ? k * q : 0);
    }, 0);
  }, [newInvItems]);

  // Handle Creating Single Invoice
  const handleCreateInvoice = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newInvStudentId) {
      setError('Please choose a student.');
      return;
    }
    try {
      setActionLoading(true);
      setError(null);
      await api.createInvoice({
        student_id: newInvStudentId,
        academic_session_id: newInvSessionId || undefined,
        term_id: newInvTermId || undefined,
        due_date: newInvDueDate,
        notes: newInvNotes,
        items: newInvItems.map((it) => ({
          fee_category_id: it.categoryId || undefined,
          category_name: !it.categoryId && it.desc.trim() ? it.desc.trim() : undefined,
          description: it.desc.trim() || categories.find((c) => c.id === it.categoryId)?.name || 'Fee Item',
          quantity: Math.max(1, Math.round(Number(it.qty) || 1)),
          unit_amount: it.unit,
        })),
      });
      setSuccessMsg('Student invoice issued successfully.');
      setIsCreateInvoiceModalOpen(false);
      setNewInvStudentId('');
      setNewInvNotes('');
      fetchFinanceData();
    } catch (err: any) {
      setError(err.message || 'Failed to create invoice.');
    } finally {
      setActionLoading(false);
    }
  };

  // Handle Bulk Generate
  const handleBulkGenerate = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      setActionLoading(true);
      setError(null);
      const res = await api.bulkGenerateInvoices({
        fee_structure_id: bulkFsId,
        class_id: bulkClassId,
        academic_session_id: bulkSessionId || undefined,
        term_id: bulkTermId || undefined,
        due_date: bulkDueDate,
        skip_existing: bulkSkipExisting,
      });
      setSuccessMsg(res.message || `Batch generation complete: ${res.count} invoices created.`);
      setIsBulkModalOpen(false);
      fetchFinanceData();
    } catch (err: any) {
      setError(err.message || 'Bulk invoice generation failed.');
    } finally {
      setActionLoading(false);
    }
  };

  // Open Create / Edit Category Modal
  const openCreateCategoryModal = () => {
    setEditingCategory(null);
    setCatName('');
    setCatDesc('');
    setCatStatus('ACTIVE');
    setIsCategoryModalOpen(true);
  };

  const openEditCategoryModal = (cat: FeeCategoryItem) => {
    setEditingCategory(cat);
    setCatName(cat.name);
    setCatDesc(cat.description || '');
    setCatStatus(cat.status || 'ACTIVE');
    setIsCategoryModalOpen(true);
  };

  const handleSaveCategory = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!catName.trim()) {
      setError('Category name is required.');
      return;
    }
    try {
      setActionLoading(true);
      setError(null);
      if (editingCategory) {
        await api.updateFeeCategory(editingCategory.id, {
          name: catName.trim(),
          description: catDesc.trim(),
          status: catStatus,
        });
        setSuccessMsg(`Updated fee category "${catName.trim()}".`);
      } else {
        await api.createFeeCategory({
          name: catName.trim(),
          description: catDesc.trim(),
        });
        setSuccessMsg(`Created fee category "${catName.trim()}".`);
      }
      setIsCategoryModalOpen(false);
      setEditingCategory(null);
      setCatName('');
      setCatDesc('');
      fetchFinanceData();
    } catch (err: any) {
      setError(err.message || 'Failed to save fee category.');
    } finally {
      setActionLoading(false);
    }
  };

  const handleQuickAddCategory = async (name: string, description: string) => {
    try {
      setActionLoading(true);
      setError(null);
      await api.createFeeCategory({ name, description });
      setSuccessMsg(`Added fee category "${name}".`);
      fetchFinanceData();
    } catch (err: any) {
      setError(err.message || `Could not add "${name}".`);
    } finally {
      setActionLoading(false);
    }
  };

  const handleSeedStandardCategories = async () => {
    try {
      setActionLoading(true);
      setError(null);
      const res = await api.seedDefaultFeeCategories();
      setSuccessMsg(res.message || 'Standard fee categories added.');
      fetchFinanceData();
    } catch (err: any) {
      setError(err.message || 'Could not seed standard categories.');
    } finally {
      setActionLoading(false);
    }
  };

  // View & Print invoice
  const handleViewInvoice = async (inv: InvoiceDef) => {
    try {
      const full = await api.getInvoice(inv.id);
      setSelectedInvoice(full.invoice);
      setIsPrintModalOpen(true);
    } catch {
      setSelectedInvoice(inv);
      setIsPrintModalOpen(true);
    }
  };

  // Open Edit / Adjust Student Invoice Modal (always load full line items first)
  const handleOpenEditInvoice = async (inv: InvoiceDef) => {
    try {
      setActionLoading(true);
      const full = await api.getInvoice(inv.id);
      setEditingInvoice(full.invoice || inv);
    } catch {
      setEditingInvoice(inv);
    } finally {
      setActionLoading(false);
    }
  };

  const getStatusBadge = (status: string) => {
    switch (status) {
      case 'PAID':
        return (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200">
            <CheckCircle2 className="w-3 h-3" /> Paid
          </span>
        );
      case 'PARTIALLY_PAID':
        return (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-semibold bg-amber-50 text-amber-800 border border-amber-200">
            <Clock className="w-3 h-3" /> Partial
          </span>
        );
      case 'OVERDUE':
        return (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-semibold bg-rose-50 text-rose-700 border border-rose-200">
            <AlertCircle className="w-3 h-3" /> Overdue
          </span>
        );
      case 'CANCELLED':
        return (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-semibold bg-slate-100 text-slate-600 border border-slate-200">
            Cancelled
          </span>
        );
      default:
        return (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-semibold bg-blue-50 text-blue-700 border border-blue-200">
            Issued
          </span>
        );
    }
  };

  // Missing standard categories for 1-click quick-add chips
  const existingCatNamesLower = useMemo(
    () => new Set(categories.map((c) => c.name.trim().toLowerCase())),
    [categories]
  );
  const missingStandardCategories = useMemo(
    () => STANDARD_CATEGORY_SUGGESTIONS.filter((s) => !existingCatNamesLower.has(s.name.toLowerCase())),
    [existingCatNamesLower]
  );

  const filteredModalStudents = useMemo(() => {
    if (!newInvStudentSearch.trim()) return students;
    const q = newInvStudentSearch.toLowerCase();
    return students.filter(
      (st) =>
        (st.full_name || '').toLowerCase().includes(q) ||
        (st.admission_number || '').toLowerCase().includes(q) ||
        (st.class_name || '').toLowerCase().includes(q)
    );
  }, [students, newInvStudentSearch]);

  const newInvSelectedSession = useMemo(
    () => sessions.find((s) => s.id === newInvSessionId) || null,
    [sessions, newInvSessionId]
  );

  const bulkSelectedSession = useMemo(
    () => sessions.find((s) => s.id === bulkSessionId) || null,
    [sessions, bulkSessionId]
  );

  return (
    <div className="space-y-5">
      {/* Notifications */}
      {error && (
        <div className="p-3.5 bg-rose-50 border border-rose-200 rounded-xl flex items-center justify-between text-rose-800 text-xs">
          <div className="flex items-center gap-2">
            <AlertCircle className="w-4 h-4 text-rose-600 shrink-0" />
            <span>{error}</span>
          </div>
          <button type="button" onClick={() => setError(null)} className="text-rose-500 hover:text-rose-800 cursor-pointer">
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {successMsg && (
        <div className="p-3.5 bg-emerald-50 border border-emerald-200 rounded-xl flex items-center justify-between text-emerald-800 text-xs">
          <div className="flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
            <span>{successMsg}</span>
          </div>
          <button type="button" onClick={() => setSuccessMsg(null)} className="text-emerald-500 hover:text-emerald-800 cursor-pointer">
            <X className="w-4 h-4" />
          </button>
        </div>
      )}

      {/* Top Header & Primary Bursary Controls */}
      <div className="bg-white rounded-2xl p-5 border border-slate-200 shadow-xs flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-1.5 text-[11px] font-bold tracking-wider text-blue-700 uppercase">
            <CreditCard className="w-3.5 h-3.5" /> School Fees &amp; Bursary
          </div>
          <h2 className="text-xl sm:text-2xl font-bold text-slate-900 tracking-tight mt-0.5">
            {currentSchool?.name} &mdash; Billing &amp; Fee Ledger
          </h2>
          <p className="text-slate-500 text-xs mt-0.5">
            Configure custom fee categories &amp; schedules with exact kobo precision, adjust student bills, and bulk import paid school fees.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={openCreateInvoiceModal}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-lg text-xs font-semibold shadow-xs transition-colors cursor-pointer"
          >
            <Plus className="w-3.5 h-3.5" /> Issue Invoice
          </button>
          <button
            type="button"
            onClick={() => setIsBulkImportModalOpen(true)}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg text-xs font-semibold shadow-xs transition-colors cursor-pointer"
          >
            <ClipboardPaste className="w-3.5 h-3.5" /> Bulk Import Paid Fees
          </button>
          <button
            type="button"
            onClick={() => {
              const activeSes = sessions.find((s) => s.status === 'ACTIVE') || sessions[0];
              setBulkSessionId(activeSes?.id || '');
              setBulkTermId('');
              setBulkDueDate(defaultDueDate30Days());
              setIsBulkModalOpen(true);
            }}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 bg-slate-900 hover:bg-slate-800 text-white rounded-lg text-xs font-semibold shadow-xs transition-colors cursor-pointer"
          >
            <Layers className="w-3.5 h-3.5" /> Bulk {classLabel} Invoices
          </button>
          <button
            type="button"
            onClick={() => setIsBulkAdjustModalOpen(true)}
            className="inline-flex items-center gap-1.5 px-3 py-2 bg-white hover:bg-slate-50 text-slate-700 border border-slate-300 rounded-lg text-xs font-semibold transition-colors cursor-pointer"
          >
            <SlidersHorizontal className="w-3.5 h-3.5 text-slate-500" /> Bulk Adjust Fees
          </button>
          <button
            type="button"
            onClick={handleExportInvoicesPdf}
            className="inline-flex items-center gap-1.5 px-3 py-2 bg-white hover:bg-slate-50 text-slate-700 border border-slate-300 rounded-lg text-xs font-semibold transition-colors cursor-pointer"
            title="Export Invoices to PDF"
          >
            <Printer className="w-3.5 h-3.5 text-emerald-700" /> PDF
          </button>
          <button
            type="button"
            disabled={csvDownloading}
            onClick={() => handleDownloadCsv('invoices')}
            className="inline-flex items-center gap-1.5 px-3 py-2 bg-white hover:bg-slate-50 text-slate-700 border border-slate-300 rounded-lg text-xs font-semibold transition-colors cursor-pointer disabled:opacity-50"
          >
            <Download className="w-3.5 h-3.5" /> CSV
          </button>
        </div>
      </div>

      {/* Sub-Navigation Tabs */}
      <div className="flex flex-wrap gap-1 bg-slate-100 p-1 rounded-xl border border-slate-200">
        {[
          { id: 'overview', label: 'Overview', icon: TrendingUp },
          { id: 'invoices', label: 'Student Invoices', icon: FileText, count: invoices.length },
          { id: 'payments', label: 'Payments & Receipts', icon: Receipt, count: payments.length },
          { id: 'structures', label: 'Fee Structures', icon: Layers, count: structures.length },
          { id: 'categories', label: 'Fee Categories', icon: Tag, count: categories.length },
          { id: 'reports', label: 'Reports', icon: FileSpreadsheet },
          { id: 'gateways', label: 'Online Gateways', icon: Globe },
        ].map((tab) => {
          const Icon = tab.icon;
          const isActive = activeTab === tab.id;
          return (
            <button
              key={tab.id}
              type="button"
              onClick={() => setActiveTab(tab.id as any)}
              className={`flex items-center gap-1.5 px-3.5 py-2 rounded-lg text-xs font-semibold transition-all cursor-pointer ${
                isActive
                  ? 'bg-white text-slate-900 shadow-xs'
                  : 'text-slate-600 hover:text-slate-900 hover:bg-white/60'
              }`}
            >
              <Icon className={`w-3.5 h-3.5 ${isActive ? 'text-blue-600' : 'text-slate-400'}`} />
              <span>{tab.label}</span>
              {tab.count !== undefined && (
                <span
                  className={`px-1.5 py-0.5 rounded-md text-[10px] tabular-nums ${
                    isActive ? 'bg-blue-50 text-blue-700 font-bold' : 'bg-slate-200/80 text-slate-600'
                  }`}
                >
                  {tab.count}
                </span>
              )}
            </button>
          );
        })}
      </div>

      {loading && !stats && invoices.length === 0 && (
        <div className="bg-white rounded-2xl border border-slate-200 p-8 text-center text-xs text-slate-500">
          Loading bursary &amp; fee records...
        </div>
      )}

      {/* =========================================================================
          TAB 1: OVERVIEW DASHBOARD
      ========================================================================== */}
      {activeTab === 'overview' && (
        <div className="space-y-5">
          {/* Quick Setup Helper if categories or structures are empty */}
          {(categories.length === 0 || structures.length === 0) && (
            <div className="bg-blue-50/70 border border-blue-200 rounded-2xl p-4 flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3">
              <div className="text-xs space-y-0.5">
                <div className="font-bold text-slate-900">Quick Bursary Setup</div>
                <p className="text-slate-600">
                  Set up standard fee categories (Tuition, PTA, Hostel, Exam) in one click, define custom fee structures (e.g. ₦25,000.04 per {cycleLabel.toLowerCase()}), or paste already-paid student fees directly.
                </p>
              </div>
              <div className="flex flex-wrap gap-2 shrink-0">
                {categories.length === 0 && (
                  <button
                    type="button"
                    disabled={actionLoading}
                    onClick={handleSeedStandardCategories}
                    className="inline-flex items-center gap-1.5 px-3 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-lg text-xs font-semibold cursor-pointer"
                  >
                    <Sparkles className="w-3.5 h-3.5" /> Add Standard Categories
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    setEditingStructure(null);
                    setIsStructureModalOpen(true);
                  }}
                  className="inline-flex items-center gap-1.5 px-3 py-2 bg-white border border-blue-300 hover:bg-blue-50 text-blue-800 rounded-lg text-xs font-semibold cursor-pointer"
                >
                  <Layers className="w-3.5 h-3.5" /> Create Fee Structure
                </button>
              </div>
            </div>
          )}

          {/* Key Metric KPI Cards */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            <div className="bg-white p-5 rounded-2xl border border-slate-200 shadow-xs">
              <div className="text-slate-500 text-[11px] font-semibold uppercase tracking-wider">Total Invoiced</div>
              <div className="text-2xl font-bold text-slate-900 mt-1 font-mono tabular-nums">
                ₦{(stats?.totalInvoicedNaira || 0).toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
              </div>
              <div className="text-[11px] text-slate-500 mt-1 tabular-nums">
                {stats?.totalInvoices || 0} student bills issued
              </div>
            </div>

            <div className="bg-white p-5 rounded-2xl border border-slate-200 shadow-xs">
              <div className="text-emerald-700 text-[11px] font-semibold uppercase tracking-wider">Total Collected</div>
              <div className="text-2xl font-bold text-emerald-700 mt-1 font-mono tabular-nums">
                ₦{(stats?.totalCollectedNaira || 0).toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
              </div>
              <div className="text-[11px] text-emerald-600 mt-1 font-medium flex items-center gap-1 tabular-nums">
                <CheckCircle2 className="w-3.5 h-3.5" /> {stats?.collectionRate || 0}% collection rate
              </div>
            </div>

            <div className="bg-white p-5 rounded-2xl border border-slate-200 shadow-xs">
              <div className="text-amber-700 text-[11px] font-semibold uppercase tracking-wider">Outstanding Fees</div>
              <div className="text-2xl font-bold text-amber-700 mt-1 font-mono tabular-nums">
                ₦{(stats?.outstandingNaira || 0).toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
              </div>
              <div className="text-[11px] text-amber-700 mt-1 tabular-nums">
                {stats?.partiallyPaidCount || 0} partial &bull; {stats?.unpaidCount || 0} unpaid
              </div>
            </div>

            <div className="bg-white p-5 rounded-2xl border border-slate-200 shadow-xs">
              <div className="text-rose-700 text-[11px] font-semibold uppercase tracking-wider">Overdue Fees</div>
              <div className="text-2xl font-bold text-rose-700 mt-1 font-mono tabular-nums">
                ₦{(stats?.overdueNaira || 0).toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
              </div>
              <div className="text-[11px] text-rose-600 mt-1 flex items-center gap-1 font-medium tabular-nums">
                <AlertCircle className="w-3.5 h-3.5" /> {stats?.overdueCount || 0} overdue invoices
              </div>
            </div>
          </div>

          {/* Collection Progress */}
          <div className="bg-white p-5 rounded-2xl border border-slate-200 shadow-xs space-y-3">
            <div className="flex justify-between items-center text-xs">
              <span className="font-bold text-slate-800 uppercase tracking-wider">Collection Progress</span>
              <span className="font-bold text-blue-700 tabular-nums">{stats?.collectionRate || 0}% Collected</span>
            </div>
            <div className="w-full bg-slate-100 h-2.5 rounded-full overflow-hidden flex">
              <div
                style={{ width: `${Math.min(100, stats?.collectionRate || 0)}%` }}
                className="bg-emerald-600 h-full transition-all duration-500"
              />
            </div>
            <div className="flex flex-wrap gap-5 text-xs text-slate-600 pt-1 tabular-nums">
              <div className="flex items-center gap-1.5">
                <span className="w-2.5 h-2.5 rounded-full bg-emerald-600" />
                <span>Fully Paid: {stats?.paidCount || 0}</span>
              </div>
              <div className="flex items-center gap-1.5">
                <span className="w-2.5 h-2.5 rounded-full bg-amber-500" />
                <span>Partially Paid: {stats?.partiallyPaidCount || 0}</span>
              </div>
              <div className="flex items-center gap-1.5">
                <span className="w-2.5 h-2.5 rounded-full bg-blue-500" />
                <span>Issued / Unpaid: {stats?.unpaidCount || 0}</span>
              </div>
              <div className="flex items-center gap-1.5">
                <span className="w-2.5 h-2.5 rounded-full bg-rose-500" />
                <span>Overdue: {stats?.overdueCount || 0}</span>
              </div>
            </div>
          </div>

          {/* Recent Invoices & Recent Payments */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
            <div className="bg-white rounded-2xl border border-slate-200 shadow-xs overflow-hidden flex flex-col">
              <div className="px-5 py-3.5 border-b border-slate-100 flex items-center justify-between">
                <div className="font-bold text-slate-900 text-sm flex items-center gap-2">
                  <FileText className="w-4 h-4 text-blue-600" /> Recent Invoices
                </div>
                <button
                  type="button"
                  onClick={() => setActiveTab('invoices')}
                  className="text-xs text-blue-600 font-semibold hover:underline flex items-center gap-1 cursor-pointer"
                >
                  View All <ChevronRight className="w-3.5 h-3.5" />
                </button>
              </div>
              <div className="divide-y divide-slate-100 flex-1">
                {stats?.recentInvoices && stats.recentInvoices.length > 0 ? (
                  stats.recentInvoices.map((inv) => (
                    <div
                      key={inv.id}
                      onClick={() => handleViewInvoice(inv)}
                      className="px-5 py-3.5 hover:bg-slate-50 transition-colors flex items-center justify-between cursor-pointer"
                    >
                      <div className="space-y-0.5">
                        <div className="font-semibold text-slate-900 text-xs">{inv.student_name}</div>
                        <div className="text-[11px] text-slate-500 font-mono">
                          {inv.invoice_number} &bull; {inv.admission_number}
                        </div>
                      </div>
                      <div className="text-right space-y-1">
                        <div className="font-mono tabular-nums font-bold text-xs text-slate-900">
                          {formatKoboToNaira(inv.total)}
                        </div>
                        <div>{getStatusBadge(inv.status)}</div>
                      </div>
                    </div>
                  ))
                ) : (
                  <div className="p-8 text-center text-slate-400 text-xs">No recent invoices recorded.</div>
                )}
              </div>
            </div>

            <div className="bg-white rounded-2xl border border-slate-200 shadow-xs overflow-hidden flex flex-col">
              <div className="px-5 py-3.5 border-b border-slate-100 flex items-center justify-between">
                <div className="font-bold text-slate-900 text-sm flex items-center gap-2">
                  <Receipt className="w-4 h-4 text-emerald-600" /> Recent Payments
                </div>
                <button
                  type="button"
                  onClick={() => setActiveTab('payments')}
                  className="text-xs text-blue-600 font-semibold hover:underline flex items-center gap-1 cursor-pointer"
                >
                  View All <ChevronRight className="w-3.5 h-3.5" />
                </button>
              </div>
              <div className="divide-y divide-slate-100 flex-1">
                {stats?.recentPayments && stats.recentPayments.length > 0 ? (
                  stats.recentPayments.map((p) => (
                    <div key={p.id} className="px-5 py-3.5 flex items-center justify-between">
                      <div className="space-y-0.5">
                        <div className="font-semibold text-slate-900 text-xs">{p.student_name}</div>
                        <div className="text-[11px] text-slate-500 font-mono">
                          {p.payment_reference} &bull; {p.payment_method}
                        </div>
                      </div>
                      <div className="text-right space-y-0.5">
                        <div className="font-mono tabular-nums font-bold text-xs text-emerald-700">
                          +{formatKoboToNaira(p.amount)}
                        </div>
                        <div className="text-[10px] text-slate-400">{p.payment_date}</div>
                      </div>
                    </div>
                  ))
                ) : (
                  <div className="p-8 text-center text-slate-400 text-xs">No payments recorded yet.</div>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* =========================================================================
          TAB 2: INVOICES MANAGEMENT
      ========================================================================== */}
      {activeTab === 'invoices' && (
        <div className="space-y-4">
          <div className="bg-white p-4 rounded-2xl border border-slate-200 shadow-xs flex flex-col md:flex-row gap-3 items-stretch md:items-center justify-between">
            <div className="relative w-full md:w-80">
              <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
              <input
                type="text"
                placeholder={`Search invoice #, student or ${idLabel.toLowerCase()}...`}
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                className="w-full pl-9 pr-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-xs focus:outline-hidden focus:ring-2 focus:ring-blue-500/20"
              />
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <select
                value={statusFilter}
                onChange={(e) => setStatusFilter(e.target.value)}
                className="px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-xs font-medium text-slate-700 focus:outline-hidden"
              >
                <option value="">All Statuses</option>
                <option value="ISSUED">Issued (Unpaid)</option>
                <option value="PARTIALLY_PAID">Partially Paid</option>
                <option value="PAID">Paid</option>
                <option value="OVERDUE">Overdue</option>
                <option value="CANCELLED">Cancelled</option>
              </select>

              <select
                value={classFilter}
                onChange={(e) => setClassFilter(e.target.value)}
                className="px-3 py-2 bg-slate-50 border border-slate-200 rounded-lg text-xs font-medium text-slate-700 focus:outline-hidden"
              >
                <option value="">All {classPlural}</option>
                {classes.map((cls) => (
                  <option key={cls.id} value={cls.id}>
                    {cls.name}
                  </option>
                ))}
              </select>

              <button
                type="button"
                onClick={() => setIsBulkAdjustModalOpen(true)}
                className="inline-flex items-center gap-1.5 px-3 py-2 bg-slate-100 hover:bg-slate-200 text-slate-800 text-xs font-semibold rounded-lg cursor-pointer"
              >
                <SlidersHorizontal className="w-3.5 h-3.5" /> Bulk Adjust
              </button>

              <button
                type="button"
                onClick={openCreateInvoiceModal}
                className="inline-flex items-center gap-1.5 px-3 py-2 bg-blue-600 hover:bg-blue-700 text-white text-xs font-semibold rounded-lg cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" /> New Invoice
              </button>
            </div>
          </div>

          <div className="bg-white rounded-2xl border border-slate-200 shadow-xs overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="bg-slate-50 text-slate-600 font-semibold border-b border-slate-200">
                    <th className="py-3 px-4">Invoice #</th>
                    <th className="py-3 px-4">Student</th>
                    <th className="py-3 px-4">{classLabel}</th>
                    <th className="py-3 px-4">Due Date</th>
                    <th className="py-3 px-4 text-right">Total (₦)</th>
                    <th className="py-3 px-4 text-right">Paid (₦)</th>
                    <th className="py-3 px-4 text-right">Balance (₦)</th>
                    <th className="py-3 px-4 text-center">Status</th>
                    <th className="py-3 px-4 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 font-medium">
                  {filteredInvoices.length > 0 ? (
                    filteredInvoices.map((inv) => (
                      <tr key={inv.id} className="hover:bg-slate-50/70 transition-colors">
                        <td className="py-3 px-4 font-mono font-bold text-blue-700 whitespace-nowrap">
                          {inv.invoice_number}
                        </td>
                        <td className="py-3 px-4">
                          <div className="font-semibold text-slate-900">{inv.student_name}</div>
                          <div className="text-[11px] text-slate-500 font-mono">{inv.admission_number}</div>
                        </td>
                        <td className="py-3 px-4 text-slate-700 whitespace-nowrap">{inv.class_name || 'N/A'}</td>
                        <td className="py-3 px-4 text-slate-600 whitespace-nowrap">{inv.due_date}</td>
                        <td className="py-3 px-4 text-right font-mono tabular-nums font-bold text-slate-900 whitespace-nowrap">
                          {formatKoboToNaira(inv.total)}
                        </td>
                        <td className="py-3 px-4 text-right font-mono tabular-nums font-semibold text-emerald-700 whitespace-nowrap">
                          {formatKoboToNaira(inv.amount_paid)}
                        </td>
                        <td className="py-3 px-4 text-right font-mono tabular-nums font-bold text-rose-700 whitespace-nowrap">
                          {formatKoboToNaira(inv.balance)}
                        </td>
                        <td className="py-3 px-4 text-center whitespace-nowrap">{getStatusBadge(inv.status)}</td>
                        <td className="py-3 px-4 text-right whitespace-nowrap">
                          <div className="inline-flex items-center gap-1">
                            <button
                              type="button"
                              onClick={() => handleViewInvoice(inv)}
                              title="View & Print Official Invoice"
                              className="p-1.5 bg-blue-50 hover:bg-blue-100 text-blue-700 rounded-lg cursor-pointer"
                            >
                              <Printer className="w-3.5 h-3.5" />
                            </button>

                            {inv.status !== 'CANCELLED' && (
                              <button
                                type="button"
                                onClick={() => handleOpenEditInvoice(inv)}
                                title="Edit / Adjust Student Fees"
                                className="p-1.5 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-lg cursor-pointer"
                              >
                                <Edit3 className="w-3.5 h-3.5" />
                              </button>
                            )}

                            {inv.amount_paid > 0 && (
                              <button
                                type="button"
                                onClick={async () => {
                                  try {
                                    const res = await api.getReceipts({ search: inv.invoice_number });
                                    if (res.receipts && res.receipts.length > 0) {
                                      setSelectedReceipt(res.receipts[0]);
                                      setIsReceiptModalOpen(true);
                                    } else {
                                      const payRes = await api.getPayments({ invoice_id: inv.id });
                                      if (payRes.payments && payRes.payments.length > 0) {
                                        handleOpenReceipt(payRes.payments[0]);
                                      }
                                    }
                                  } catch {
                                    setError('Could not find receipt for this invoice.');
                                  }
                                }}
                                title="View Payment Receipt Voucher"
                                className="p-1.5 bg-purple-50 hover:bg-purple-100 text-purple-700 rounded-lg cursor-pointer"
                              >
                                <Receipt className="w-3.5 h-3.5" />
                              </button>
                            )}

                            {inv.status !== 'PAID' && inv.status !== 'CANCELLED' && (
                              <>
                                <button
                                  type="button"
                                  onClick={() => {
                                    setPaymentInvoice(inv);
                                    setPayAmount(koboToInputValue(inv.balance));
                                    setIsPaymentModalOpen(true);
                                  }}
                                  title="Record Manual Payment"
                                  className="p-1.5 bg-emerald-50 hover:bg-emerald-100 text-emerald-700 rounded-lg cursor-pointer"
                                >
                                  <DollarSign className="w-3.5 h-3.5" />
                                </button>
                                <button
                                  type="button"
                                  onClick={() => {
                                    setCheckoutInvoice(inv);
                                    setCheckoutAmount(koboToInputValue(inv.balance));
                                    setIsCheckoutModalOpen(true);
                                  }}
                                  title="Online Checkout Simulator"
                                  className="p-1.5 bg-indigo-50 hover:bg-indigo-100 text-indigo-700 rounded-lg cursor-pointer"
                                >
                                  <Zap className="w-3.5 h-3.5" />
                                </button>
                                <button
                                  type="button"
                                  onClick={() => {
                                    setDiscountInvoice(inv);
                                    setIsDiscountModalOpen(true);
                                  }}
                                  title="Apply Scholarship / Discount"
                                  className="p-1.5 bg-amber-50 hover:bg-amber-100 text-amber-700 rounded-lg cursor-pointer"
                                >
                                  <Percent className="w-3.5 h-3.5" />
                                </button>
                              </>
                            )}

                            {inv.amount_paid === 0 && inv.status !== 'CANCELLED' && (
                              <button
                                type="button"
                                onClick={() =>
                                  openConfirmDialog({
                                    title: `Cancel Invoice ${inv.invoice_number}`,
                                    message: `Cancel this unpaid invoice for ${inv.student_name}? It will remain in the audit log with CANCELLED status.`,
                                    confirmLabel: 'Cancel Invoice',
                                    tone: 'danger',
                                    requireReason: true,
                                    reasonPlaceholder: 'e.g. Issued to wrong class / duplicate bill',
                                    onConfirm: async (reason) => {
                                      await api.cancelInvoice(inv.id, reason);
                                      setSuccessMsg(`Invoice ${inv.invoice_number} cancelled.`);
                                      fetchFinanceData();
                                    },
                                  })
                                }
                                title="Cancel Unpaid Invoice"
                                className="p-1.5 bg-rose-50 hover:bg-rose-100 text-rose-600 rounded-lg cursor-pointer"
                              >
                                <Ban className="w-3.5 h-3.5" />
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    ))
                  ) : (
                    <tr>
                      <td colSpan={9} className="py-10 text-center text-slate-400">
                        No student invoices found matching filters.
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* =========================================================================
          TAB 3: PAYMENTS, RECEIPTS & VERIFICATION
      ========================================================================== */}
      {activeTab === 'payments' && (
        <div className="space-y-4">
          <div className="bg-white p-4 sm:p-5 rounded-2xl border border-slate-200 shadow-xs flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
            <div>
              <h3 className="font-bold text-slate-900 text-sm flex items-center gap-2">
                <Receipt className="w-4 h-4 text-emerald-600" /> Payment Reconciliation &amp; Receipt Ledger
              </h3>
              <p className="text-xs text-slate-500 mt-0.5">
                Import already-paid school fees in bulk, verify transfers, issue numbered receipts, or reverse errors cleanly.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                onClick={() => setIsBulkImportModalOpen(true)}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg text-xs font-semibold transition-colors cursor-pointer shadow-xs"
              >
                <ClipboardPaste className="w-3.5 h-3.5" /> Bulk Import Paid Fees
              </button>
              <button
                type="button"
                onClick={() => {
                  const unpaidInv = invoices.find((i) => i.balance > 0) || invoices[0];
                  if (unpaidInv) {
                    setCheckoutInvoice(unpaidInv);
                    setCheckoutAmount(koboToInputValue(unpaidInv.balance));
                    setIsCheckoutModalOpen(true);
                  } else {
                    setError('No invoice available for checkout simulation.');
                  }
                }}
                className="inline-flex items-center gap-1.5 px-3 py-2 bg-purple-600 hover:bg-purple-700 text-white rounded-lg text-xs font-semibold transition-colors cursor-pointer shadow-xs"
              >
                <Zap className="w-3.5 h-3.5" /> Online Checkout
              </button>
              <button
                type="button"
                disabled={csvDownloading}
                onClick={() => handleDownloadCsv('payments')}
                className="inline-flex items-center gap-1.5 px-3 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-lg text-xs font-semibold transition-colors cursor-pointer disabled:opacity-50"
              >
                <Download className="w-3.5 h-3.5" /> Export Payments CSV
              </button>
            </div>
          </div>

          {/* Filter Bar */}
          <div className="bg-white p-4 rounded-2xl border border-slate-200 shadow-xs flex flex-wrap items-center gap-3">
            <div className="relative flex-1 min-w-[200px]">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-2.5" />
              <input
                type="text"
                placeholder={`Search reference, student, ${idLabel.toLowerCase()}...`}
                value={paySearchQuery}
                onChange={(e) => setPaySearchQuery(e.target.value)}
                className="w-full pl-9 pr-3 py-1.5 bg-slate-50 border border-slate-200 rounded-lg text-xs focus:outline-hidden focus:ring-2 focus:ring-emerald-500/20"
              />
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <select
                value={payStatusFilter}
                onChange={(e) => setPayStatusFilter(e.target.value)}
                className="px-3 py-1.5 bg-slate-50 border border-slate-200 rounded-lg text-xs font-medium text-slate-700 focus:outline-hidden"
              >
                <option value="">All Statuses</option>
                <option value="SUCCESS">Confirmed</option>
                <option value="PENDING">Pending Verification</option>
                <option value="REFUNDED">Reversed / Refunded</option>
                <option value="CANCELLED">Cancelled</option>
              </select>

              <select
                value={payMethodFilter}
                onChange={(e) => setPayMethodFilter(e.target.value)}
                className="px-3 py-1.5 bg-slate-50 border border-slate-200 rounded-lg text-xs font-medium text-slate-700 focus:outline-hidden"
              >
                <option value="">All Payment Methods</option>
                <option value="BANK_TRANSFER">Bank Transfer</option>
                <option value="POS">POS Terminal</option>
                <option value="CASH">Cash Deposit</option>
                <option value="ONLINE">Online Portal</option>
                <option value="CHEQUE">Bank Cheque</option>
              </select>

              {(paySearchQuery || payStatusFilter || payMethodFilter) && (
                <button
                  type="button"
                  onClick={() => {
                    setPaySearchQuery('');
                    setPayStatusFilter('');
                    setPayMethodFilter('');
                  }}
                  className="px-2.5 py-1.5 text-xs text-rose-600 hover:bg-rose-50 rounded-lg font-semibold transition-colors cursor-pointer"
                >
                  Clear Filters
                </button>
              )}
            </div>
          </div>

          {/* Payments Table */}
          <div className="bg-white rounded-2xl border border-slate-200 shadow-xs overflow-hidden">
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="bg-slate-50 text-slate-600 font-semibold border-b border-slate-200">
                    <th className="py-3 px-4">Receipt &amp; Ref</th>
                    <th className="py-3 px-4">Date</th>
                    <th className="py-3 px-4">Student &amp; {classLabel}</th>
                    <th className="py-3 px-4">Invoice #</th>
                    <th className="py-3 px-4">Method</th>
                    <th className="py-3 px-4 text-right">Amount (₦)</th>
                    <th className="py-3 px-4">Status</th>
                    <th className="py-3 px-4 text-center">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-100 font-medium">
                  {(() => {
                    const filtered = payments.filter((p) => {
                      if (payStatusFilter && p.status !== payStatusFilter) return false;
                      if (payMethodFilter && p.payment_method !== payMethodFilter) return false;
                      if (paySearchQuery) {
                        const q = paySearchQuery.toLowerCase();
                        const matchRef =
                          p.payment_reference?.toLowerCase().includes(q) ||
                          p.internal_reference?.toLowerCase().includes(q);
                        const matchStudent =
                          p.student_name?.toLowerCase().includes(q) ||
                          p.admission_number?.toLowerCase().includes(q);
                        const matchReceipt = p.receipt_number?.toLowerCase().includes(q);
                        if (!matchRef && !matchStudent && !matchReceipt) return false;
                      }
                      return true;
                    });

                    if (filtered.length === 0) {
                      return (
                        <tr>
                          <td colSpan={8} className="py-10 text-center text-slate-400">
                            No payment records matched your search filters.
                          </td>
                        </tr>
                      );
                    }

                    return filtered.map((p) => {
                      const isPending = p.status === 'PENDING';
                      const isSuccess = p.status === 'SUCCESS';
                      const isCancelled = p.status === 'CANCELLED' || p.status === 'REFUNDED';

                      return (
                        <tr key={p.id} className="hover:bg-slate-50/70 transition-colors">
                          <td className="py-3 px-4">
                            <div className="font-mono font-bold text-slate-900">
                              {p.receipt_number || p.payment_reference}
                            </div>
                            {p.internal_reference && p.internal_reference !== p.payment_reference && (
                              <div className="text-[10px] text-slate-400 font-mono">
                                Ref: {p.internal_reference}
                              </div>
                            )}
                          </td>
                          <td className="py-3 px-4 text-slate-600 whitespace-nowrap">{p.payment_date}</td>
                          <td className="py-3 px-4">
                            <div className="font-semibold text-slate-900">{p.student_name || 'N/A'}</div>
                            <div className="text-[11px] text-slate-500 font-mono">
                              {p.admission_number} &bull; {p.class_display_name || p.class_name || classLabel}
                            </div>
                          </td>
                          <td className="py-3 px-4 font-mono text-blue-700 whitespace-nowrap">{p.invoice_number}</td>
                          <td className="py-3 px-4 whitespace-nowrap">
                            <span className="inline-block px-2 py-0.5 rounded-md text-[10px] font-semibold bg-slate-100 text-slate-700 uppercase">
                              {p.payment_method?.replace('_', ' ')}
                            </span>
                            {p.provider && p.provider !== 'MANUAL' && (
                              <span className="ml-1 text-[10px] font-mono text-purple-700 bg-purple-50 px-1.5 py-0.5 rounded border border-purple-200">
                                {p.provider}
                              </span>
                            )}
                          </td>
                          <td className="py-3 px-4 text-right font-mono tabular-nums font-bold text-emerald-700 whitespace-nowrap">
                            {formatKoboToNaira(p.amount)}
                          </td>
                          <td className="py-3 px-4 whitespace-nowrap">
                            {isSuccess && (
                              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200">
                                <CheckCircle2 className="w-3 h-3" /> Confirmed
                              </span>
                            )}
                            {isPending && (
                              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-semibold bg-amber-50 text-amber-800 border border-amber-200">
                                <Clock className="w-3 h-3" /> Pending
                              </span>
                            )}
                            {isCancelled && (
                              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md text-[11px] font-semibold bg-rose-50 text-rose-700 border border-rose-200">
                                <X className="w-3 h-3" /> {p.status === 'REFUNDED' ? 'Reversed' : 'Cancelled'}
                              </span>
                            )}
                          </td>
                          <td className="py-3 px-4 text-center whitespace-nowrap">
                            <div className="inline-flex items-center gap-1">
                              {isSuccess && (
                                <>
                                  <button
                                    type="button"
                                    onClick={() => handleOpenReceipt(p)}
                                    className="inline-flex items-center gap-1 px-2.5 py-1 bg-emerald-50 hover:bg-emerald-100 text-emerald-800 rounded-lg text-[11px] font-semibold transition-colors cursor-pointer border border-emerald-200"
                                    title="Print official receipt voucher"
                                  >
                                    <Printer className="w-3 h-3 text-emerald-600" /> Receipt
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      openConfirmDialog({
                                        title: `Reverse Payment ${p.receipt_number || p.payment_reference}`,
                                        message: `Reverse ${formatKoboToNaira(p.amount)} paid by ${p.student_name}? This restores the invoice balance and logs a permanent audit record.`,
                                        confirmLabel: 'Reverse Payment',
                                        tone: 'danger',
                                        requireReason: true,
                                        reasonPlaceholder: 'e.g. Duplicate bank teller posting / bounced cheque',
                                        onConfirm: async (reason) => {
                                          await api.reversePayment(p.id, reason);
                                          setSuccessMsg('Payment reversed and student invoice balance recalculated.');
                                          fetchFinanceData();
                                        },
                                      })
                                    }
                                    className="p-1.5 text-slate-400 hover:text-rose-600 hover:bg-rose-50 rounded-lg cursor-pointer"
                                    title="Reverse / Refund Payment"
                                  >
                                    <RotateCcw className="w-3.5 h-3.5" />
                                  </button>
                                </>
                              )}
                              {isPending && (
                                <>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      openConfirmDialog({
                                        title: 'Verify & Confirm Payment',
                                        message: `Confirm ${formatKoboToNaira(p.amount)} for ${p.student_name}? The invoice balance will be updated and an official receipt issued immediately.`,
                                        confirmLabel: 'Verify & Issue Receipt',
                                        tone: 'primary',
                                        onConfirm: async () => {
                                          const res = await api.verifyPayment(p.id);
                                          setSuccessMsg('Payment verified and official receipt issued.');
                                          fetchFinanceData();
                                          if (res.payment?.receipt?.receiptId) {
                                            const rRes = await api.getReceiptDetails(res.payment.receipt.receiptId);
                                            setSelectedReceipt(rRes.receipt);
                                            setIsReceiptModalOpen(true);
                                          }
                                        },
                                      })
                                    }
                                    disabled={actionLoading}
                                    className="inline-flex items-center gap-1 px-2.5 py-1 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg text-[11px] font-semibold cursor-pointer"
                                    title="Verify & Confirm Payment"
                                  >
                                    <Check className="w-3 h-3" /> Verify
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() =>
                                      openConfirmDialog({
                                        title: 'Cancel Pending Payment',
                                        message: `Reject pending payment of ${formatKoboToNaira(p.amount)} for ${p.student_name}?`,
                                        confirmLabel: 'Cancel Payment',
                                        tone: 'danger',
                                        requireReason: true,
                                        reasonPlaceholder: 'e.g. Teller slip not found on bank statement',
                                        onConfirm: async (reason) => {
                                          await api.cancelPayment(p.id, reason);
                                          setSuccessMsg('Pending payment marked as CANCELLED.');
                                          fetchFinanceData();
                                        },
                                      })
                                    }
                                    disabled={actionLoading}
                                    className="p-1.5 hover:bg-rose-50 text-rose-600 rounded-lg cursor-pointer"
                                    title="Reject Payment"
                                  >
                                    <X className="w-3.5 h-3.5" />
                                  </button>
                                </>
                              )}
                              {isCancelled && (
                                <span className="text-[11px] text-slate-400">Voided</span>
                              )}
                            </div>
                          </td>
                        </tr>
                      );
                    });
                  })()}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* =========================================================================
          TAB 4: FEE STRUCTURES (WITH DECIMAL AMOUNTS, EDIT & CLONE)
      ========================================================================== */}
      {activeTab === 'structures' && (
        <div className="space-y-4">
          <div className="bg-white p-4 rounded-2xl border border-slate-200 shadow-xs flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <h3 className="font-bold text-slate-900 text-sm">{classLabel} Fee Structures</h3>
              <p className="text-xs text-slate-500">
                Build reusable fee schedules per {cycleLabel.toLowerCase()}, per session, or one-time levy — with exact kobo precision (e.g. ₦25,000.04).
              </p>
            </div>
            <button
              type="button"
              onClick={() => {
                setEditingStructure(null);
                setIsStructureModalOpen(true);
              }}
              className="inline-flex items-center gap-1.5 px-3.5 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-lg text-xs font-semibold cursor-pointer shrink-0"
            >
              <Plus className="w-3.5 h-3.5" /> New Fee Structure
            </button>
          </div>

          {structures.length > 0 ? (
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
              {structures.map((fs) => (
                <div
                  key={fs.id}
                  className="bg-white rounded-2xl border border-slate-200 shadow-xs p-5 flex flex-col justify-between"
                >
                  <div>
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="px-2 py-0.5 rounded-md text-[11px] font-semibold bg-blue-50 text-blue-700 border border-blue-200">
                          {fs.class_name || `All ${classPlural}`}
                        </span>
                        <span className="px-2 py-0.5 rounded-md text-[11px] font-medium bg-slate-100 text-slate-700">
                          {formatBillingCycleLabel(fs.billing_cycle)}
                        </span>
                      </div>
                      <span className="text-sm font-bold text-emerald-700 font-mono tabular-nums whitespace-nowrap">
                        {formatKoboToNaira(fs.total_amount || 0)}
                      </span>
                    </div>

                    <h4 className="font-bold text-slate-900 text-sm mt-3">{fs.name}</h4>
                    {(fs.session_name || fs.term_name) && (
                      <div className="text-[11px] text-slate-500 mt-0.5">
                        {[fs.session_name, fs.term_name].filter(Boolean).join(' • ')}
                      </div>
                    )}
                    {fs.description && <p className="text-xs text-slate-500 mt-1">{fs.description}</p>}

                    {/* Line Items List */}
                    <div className="mt-4 pt-3 border-t border-slate-100 space-y-2">
                      <div className="text-[10px] font-bold text-slate-400 uppercase tracking-wider">
                        Itemized Breakdown
                      </div>
                      {fs.items && fs.items.length > 0 ? (
                        fs.items.map((it) => (
                          <div key={it.id} className="flex justify-between items-center text-xs gap-2">
                            <span className="text-slate-700 truncate">
                              {it.description || it.category_name}
                              {it.compulsory ? (
                                <span className="text-[10px] text-slate-400 ml-1">(Req)</span>
                              ) : (
                                <span className="text-[10px] text-amber-600 ml-1">(Opt)</span>
                              )}
                            </span>
                            <span className="font-mono tabular-nums text-slate-900 font-semibold whitespace-nowrap">
                              {formatKoboToNaira(it.amount)}
                            </span>
                          </div>
                        ))
                      ) : (
                        <div className="text-xs text-slate-400">No line items.</div>
                      )}
                    </div>
                  </div>

                  <div className="mt-5 pt-3 border-t border-slate-100 flex flex-wrap items-center justify-between gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        setBulkFsId(fs.id);
                        setBulkClassId(fs.class_id || 'ALL');
                        setBulkSessionId(fs.academic_session_id || '');
                        setBulkTermId(fs.term_id || '');
                        setBulkDueDate(defaultDueDate30Days());
                        setIsBulkModalOpen(true);
                      }}
                      className="text-xs font-semibold text-blue-600 hover:text-blue-800 inline-flex items-center gap-1 cursor-pointer"
                    >
                      <Layers className="w-3.5 h-3.5" /> Issue to {classLabel}
                    </button>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          setEditingStructure(fs);
                          setIsStructureModalOpen(true);
                        }}
                        className="text-xs font-medium text-slate-600 hover:text-slate-900 inline-flex items-center gap-1 cursor-pointer"
                        title="Edit Fee Structure"
                      >
                        <Edit3 className="w-3.5 h-3.5" /> Edit
                      </button>
                      <button
                        type="button"
                        onClick={() => setCloningStructure(fs)}
                        className="text-xs font-medium text-slate-600 hover:text-slate-900 inline-flex items-center gap-1 cursor-pointer"
                        title="Clone Fee Structure"
                      >
                        <Copy className="w-3.5 h-3.5" /> Clone
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          openConfirmDialog({
                            title: `Delete "${fs.name}"`,
                            message: `Remove this fee structure template? Existing student invoices already generated from it will not be affected.`,
                            confirmLabel: 'Delete Structure',
                            tone: 'danger',
                            onConfirm: async () => {
                              await api.deleteFeeStructure(fs.id);
                              setSuccessMsg(`Deleted fee structure "${fs.name}".`);
                              fetchFinanceData();
                            },
                          })
                        }
                        className="text-xs font-medium text-rose-600 hover:text-rose-800 cursor-pointer"
                      >
                        Delete
                      </button>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <div className="bg-white rounded-2xl border border-dashed border-slate-300 p-10 text-center space-y-3">
              <Layers className="w-8 h-8 text-slate-300 mx-auto" />
              <div className="text-sm font-semibold text-slate-800">No fee structures created yet</div>
              <p className="text-xs text-slate-500 max-w-md mx-auto">
                Create your school&apos;s fee schedule (for example ₦25,000.04 per {cycleLabel.toLowerCase()}, plus PTA, Hostel, or Examination fees) to bill any {classLabel.toLowerCase()} in seconds.
              </p>
              <button
                type="button"
                onClick={() => {
                  setEditingStructure(null);
                  setIsStructureModalOpen(true);
                }}
                className="inline-flex items-center gap-1.5 px-4 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-lg text-xs font-semibold cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" /> Create First Fee Structure
              </button>
            </div>
          )}
        </div>
      )}

      {/* =========================================================================
          TAB 5: FEE CATEGORIES (FIXED ADD, EDIT, TOGGLE, DELETE & 1-CLICK STARTERS)
      ========================================================================== */}
      {activeTab === 'categories' && (
        <div className="space-y-4">
          <div className="bg-white p-4 rounded-2xl border border-slate-200 shadow-xs flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <h3 className="font-bold text-slate-900 text-sm">Payment &amp; Fee Categories</h3>
              <p className="text-xs text-slate-500">
                Create and manage your school&apos;s fee heads (Tuition, PTA, Hostel, Examination, Transport, Uniforms, etc.).
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              {missingStandardCategories.length > 0 && (
                <button
                  type="button"
                  disabled={actionLoading}
                  onClick={handleSeedStandardCategories}
                  className="inline-flex items-center gap-1.5 px-3 py-2 bg-emerald-50 hover:bg-emerald-100 text-emerald-800 border border-emerald-200 rounded-lg text-xs font-semibold cursor-pointer disabled:opacity-50"
                >
                  <Sparkles className="w-3.5 h-3.5" /> Add All Standard Categories
                </button>
              )}
              <button
                type="button"
                onClick={openCreateCategoryModal}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 bg-blue-600 hover:bg-blue-700 text-white rounded-lg text-xs font-semibold cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" /> Add Category
              </button>
            </div>
          </div>

          {/* 1-Click Quick-Add Standard Category Suggestions */}
          {missingStandardCategories.length > 0 && (
            <div className="bg-slate-50 p-4 rounded-2xl border border-slate-200 space-y-2.5">
              <div className="text-xs font-semibold text-slate-700">
                Quick-Add Common School Fee Categories (1 Click):
              </div>
              <div className="flex flex-wrap gap-2">
                {missingStandardCategories.map((item) => (
                  <button
                    key={item.name}
                    type="button"
                    disabled={actionLoading}
                    onClick={() => handleQuickAddCategory(item.name, item.description)}
                    className="inline-flex items-center gap-1 px-3 py-1.5 bg-white hover:bg-blue-50 text-slate-700 hover:text-blue-700 border border-slate-300 hover:border-blue-300 rounded-lg text-xs font-medium transition-colors cursor-pointer disabled:opacity-50"
                  >
                    <Plus className="w-3 h-3 text-blue-600" /> {item.name}
                  </button>
                ))}
              </div>
            </div>
          )}

          {categories.length > 0 ? (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-4">
              {categories.map((cat) => (
                <div
                  key={cat.id}
                  className="bg-white p-4 rounded-2xl border border-slate-200 shadow-xs flex flex-col justify-between gap-3"
                >
                  <div className="flex items-start justify-between gap-2">
                    <div className="space-y-1 min-w-0">
                      <div className="font-bold text-slate-900 text-sm truncate">{cat.name}</div>
                      <p className="text-xs text-slate-500 leading-relaxed">
                        {cat.description || 'Standard fee category'}
                      </p>
                    </div>
                    <span
                      className={`shrink-0 px-2 py-0.5 rounded-md text-[10px] font-semibold border ${
                        cat.status === 'ACTIVE'
                          ? 'bg-emerald-50 text-emerald-700 border-emerald-200'
                          : 'bg-slate-100 text-slate-600 border-slate-200'
                      }`}
                    >
                      {cat.status}
                    </span>
                  </div>

                  <div className="pt-2.5 border-t border-slate-100 flex items-center justify-between text-xs">
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => openEditCategoryModal(cat)}
                        className="inline-flex items-center gap-1 text-blue-600 hover:text-blue-800 font-semibold cursor-pointer"
                      >
                        <Edit3 className="w-3.5 h-3.5" /> Edit
                      </button>
                      <button
                        type="button"
                        disabled={actionLoading}
                        onClick={async () => {
                          try {
                            setActionLoading(true);
                            const nextStatus = cat.status === 'ACTIVE' ? 'INACTIVE' : 'ACTIVE';
                            await api.updateFeeCategory(cat.id, { status: nextStatus });
                            setSuccessMsg(`Category "${cat.name}" marked ${nextStatus}.`);
                            fetchFinanceData();
                          } catch (err: any) {
                            setError(err.message || 'Could not update category status.');
                          } finally {
                            setActionLoading(false);
                          }
                        }}
                        className="inline-flex items-center gap-1 text-slate-600 hover:text-slate-900 font-medium cursor-pointer"
                      >
                        <Power className="w-3.5 h-3.5" /> {cat.status === 'ACTIVE' ? 'Deactivate' : 'Activate'}
                      </button>
                    </div>
                    <button
                      type="button"
                      onClick={() =>
                        openConfirmDialog({
                          title: `Delete "${cat.name}"`,
                          message: `Permanently delete the "${cat.name}" fee category? Categories already attached to fee structures or invoices cannot be deleted until removed from those items.`,
                          confirmLabel: 'Delete Category',
                          tone: 'danger',
                          onConfirm: async () => {
                            await api.deleteFeeCategory(cat.id);
                            setSuccessMsg(`Deleted fee category "${cat.name}".`);
                            fetchFinanceData();
                          },
                        })
                      }
                      className="text-slate-400 hover:text-rose-600 p-1 cursor-pointer"
                      title="Delete category"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          ) : (
            <div className="bg-white rounded-2xl border border-dashed border-slate-300 p-10 text-center space-y-3">
              <Tag className="w-8 h-8 text-slate-300 mx-auto" />
              <div className="text-sm font-semibold text-slate-800">No fee categories configured yet</div>
              <p className="text-xs text-slate-500">
                Click &ldquo;Add All Standard Categories&rdquo; above or create your own custom categories.
              </p>
            </div>
          )}
        </div>
      )}

      {/* =========================================================================
          TAB 6: FINANCIAL REPORTS
      ========================================================================== */}
      {activeTab === 'reports' && (
        <div className="space-y-5">
          <div className="bg-white p-4 rounded-2xl border border-slate-200 shadow-xs flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => setReportSubTab('summary')}
                className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors cursor-pointer ${
                  reportSubTab === 'summary' ? 'bg-slate-900 text-white' : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                }`}
              >
                Summary Realization
              </button>
              <button
                type="button"
                onClick={() => setReportSubTab('daily')}
                className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors cursor-pointer ${
                  reportSubTab === 'daily' ? 'bg-slate-900 text-white' : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                }`}
              >
                Daily Collections
              </button>
              <button
                type="button"
                onClick={() => setReportSubTab('monthly')}
                className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors cursor-pointer ${
                  reportSubTab === 'monthly' ? 'bg-slate-900 text-white' : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                }`}
              >
                Monthly Revenue
              </button>
              <button
                type="button"
                onClick={() => setReportSubTab('defaulters')}
                className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition-colors cursor-pointer ${
                  reportSubTab === 'defaulters' ? 'bg-rose-600 text-white' : 'bg-slate-100 text-slate-700 hover:bg-slate-200'
                }`}
              >
                Outstanding Defaulters ({defaulters.length})
              </button>
            </div>

            <button
              type="button"
              disabled={csvDownloading}
              onClick={() =>
                handleDownloadCsv(
                  reportSubTab === 'defaulters' ? 'invoices' : 'payments',
                  reportSubTab === 'defaulters' ? { status: 'OVERDUE' } : undefined
                )
              }
              className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-lg text-xs font-semibold transition-colors cursor-pointer disabled:opacity-50"
            >
              <Download className="w-3.5 h-3.5" /> Export {reportSubTab.toUpperCase()} CSV
            </button>
          </div>

          {reportSubTab === 'summary' && (
            <div className="space-y-5">
              <div className="bg-white p-5 rounded-2xl border border-slate-200 shadow-xs">
                <h3 className="font-bold text-slate-900 text-base mb-1">{classLabel} Revenue &amp; Fee Realization</h3>
                <p className="text-xs text-slate-500 mb-4">
                  Breakdown of billings, collections, and outstanding balances per {classLabel.toLowerCase()}
                </p>

                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse text-xs">
                    <thead>
                      <tr className="bg-slate-50 text-slate-600 font-semibold border-b border-slate-200">
                        <th className="py-3 px-4">{classLabel}</th>
                        <th className="py-3 px-4 text-center">Invoices</th>
                        <th className="py-3 px-4 text-right">Total Billed (₦)</th>
                        <th className="py-3 px-4 text-right">Total Paid (₦)</th>
                        <th className="py-3 px-4 text-right">Outstanding (₦)</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-100 font-medium">
                      {reportData?.classRevenue && reportData.classRevenue.length > 0 ? (
                        reportData.classRevenue.map((c, idx) => (
                          <tr key={idx} className="hover:bg-slate-50">
                            <td className="py-3 px-4 font-semibold text-slate-900">{c.class_name}</td>
                            <td className="py-3 px-4 text-center tabular-nums">{c.invoice_count}</td>
                            <td className="py-3 px-4 text-right font-mono tabular-nums font-bold text-slate-900">
                              ₦{Number(c.total_billed_naira || 0).toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                            </td>
                            <td className="py-3 px-4 text-right font-mono tabular-nums font-semibold text-emerald-700">
                              ₦{Number(c.total_paid_naira || 0).toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                            </td>
                            <td className="py-3 px-4 text-right font-mono tabular-nums font-bold text-rose-700">
                              ₦{Number(c.total_balance_naira || 0).toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                            </td>
                          </tr>
                        ))
                      ) : (
                        <tr>
                          <td colSpan={5} className="py-6 text-center text-slate-400">
                            No revenue records available yet.
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
                <div className="bg-white p-5 rounded-2xl border border-slate-200 shadow-xs space-y-3">
                  <h4 className="font-bold text-slate-900 text-sm">Revenue By Fee Category</h4>
                  <div className="space-y-2 text-xs">
                    {reportData?.categoryRevenue && reportData.categoryRevenue.length > 0 ? (
                      reportData.categoryRevenue.map((cat, idx) => (
                        <div key={idx} className="flex justify-between items-center p-2.5 rounded-lg bg-slate-50 border border-slate-100">
                          <span className="font-medium text-slate-800">{cat.category_name}</span>
                          <span className="font-mono tabular-nums font-bold text-slate-900">
                            ₦{Number(cat.total_billed_naira || 0).toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                          </span>
                        </div>
                      ))
                    ) : (
                      <div className="text-slate-400">No category revenue yet.</div>
                    )}
                  </div>
                </div>

                <div className="bg-white p-5 rounded-2xl border border-slate-200 shadow-xs space-y-3">
                  <h4 className="font-bold text-slate-900 text-sm">Payment Method Volumes</h4>
                  <div className="space-y-2 text-xs">
                    {reportData?.paymentMethods && reportData.paymentMethods.length > 0 ? (
                      reportData.paymentMethods.map((pm, idx) => (
                        <div key={idx} className="flex justify-between items-center p-2.5 rounded-lg bg-slate-50 border border-slate-100">
                          <span className="font-medium text-slate-800">{pm.payment_method}</span>
                          <span className="font-mono tabular-nums font-bold text-emerald-700">
                            ₦{Number(pm.total_amount_naira || 0).toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                          </span>
                        </div>
                      ))
                    ) : (
                      <div className="text-slate-400">No payment method volume yet.</div>
                    )}
                  </div>
                </div>
              </div>
            </div>
          )}

          {reportSubTab === 'daily' && (
            <div className="bg-white p-5 rounded-2xl border border-slate-200 shadow-xs space-y-4">
              <div>
                <h4 className="font-bold text-slate-900 text-sm">Daily Collection Log (Last 14 Days)</h4>
                <p className="text-xs text-slate-500">Day-by-day cash flow audit for confirmed payments</p>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="bg-slate-50 text-slate-600 font-semibold border-b border-slate-200">
                      <th className="py-3 px-4">Date</th>
                      <th className="py-3 px-4 text-center">Transactions</th>
                      <th className="py-3 px-4 text-right">Total Amount (₦)</th>
                      <th className="py-3 px-4 text-right">Avg. Receipt</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 font-medium">
                    {dailyReports.length > 0 ? (
                      dailyReports.map((d, idx) => (
                        <tr key={idx} className="hover:bg-slate-50">
                          <td className="py-3 px-4 font-semibold text-slate-900">{d.date}</td>
                          <td className="py-3 px-4 text-center tabular-nums">{d.count}</td>
                          <td className="py-3 px-4 text-right font-mono tabular-nums font-bold text-emerald-700">
                            ₦{Number(d.total_naira || 0).toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                          </td>
                          <td className="py-3 px-4 text-right font-mono tabular-nums text-slate-600">
                            ₦{d.count > 0 ? (d.total_naira / d.count).toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : '0.00'}
                          </td>
                        </tr>
                      ))
                    ) : (
                      <tr>
                        <td colSpan={4} className="py-8 text-center text-slate-400">
                          No daily transactions recorded in this period.
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {reportSubTab === 'monthly' && (
            <div className="bg-white p-5 rounded-2xl border border-slate-200 shadow-xs space-y-4">
              <div>
                <h4 className="font-bold text-slate-900 text-sm">Monthly Revenue Trend</h4>
                <p className="text-xs text-slate-500">Aggregate fee realization by calendar month</p>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="bg-slate-50 text-slate-600 font-semibold border-b border-slate-200">
                      <th className="py-3 px-4">Month</th>
                      <th className="py-3 px-4 text-center">Transactions</th>
                      <th className="py-3 px-4 text-right">Revenue (₦)</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 font-medium">
                    {monthlyReports.length > 0 ? (
                      monthlyReports.map((m, idx) => (
                        <tr key={idx} className="hover:bg-slate-50">
                          <td className="py-3 px-4 font-semibold text-slate-900 font-mono">{m.month}</td>
                          <td className="py-3 px-4 text-center tabular-nums">{m.count}</td>
                          <td className="py-3 px-4 text-right font-mono tabular-nums font-bold text-emerald-700">
                            ₦{Number(m.total_naira || 0).toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                          </td>
                        </tr>
                      ))
                    ) : (
                      <tr>
                        <td colSpan={3} className="py-8 text-center text-slate-400">
                          No monthly records found.
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {reportSubTab === 'defaulters' && (
            <div className="bg-white p-5 rounded-2xl border border-slate-200 shadow-xs space-y-4">
              <div>
                <h4 className="font-bold text-slate-900 text-sm flex items-center gap-2">
                  <AlertCircle className="w-4 h-4 text-rose-600" /> Outstanding Fee Balances
                </h4>
                <p className="text-xs text-slate-500">Students with uncollected invoice balances</p>
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="bg-slate-50 text-slate-600 font-semibold border-b border-slate-200">
                      <th className="py-3 px-4">Student Name</th>
                      <th className="py-3 px-4">{idLabel}</th>
                      <th className="py-3 px-4">{classLabel}</th>
                      <th className="py-3 px-4 text-right">Total Billed</th>
                      <th className="py-3 px-4 text-right">Paid</th>
                      <th className="py-3 px-4 text-right text-rose-700">Outstanding Balance</th>
                      <th className="py-3 px-4 text-center">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-100 font-medium">
                    {defaulters.length > 0 ? (
                      defaulters.map((d, idx) => (
                        <tr key={idx} className="hover:bg-slate-50">
                          <td className="py-3 px-4 font-semibold text-slate-900">{d.student_name}</td>
                          <td className="py-3 px-4 font-mono text-slate-600">{d.admission_number}</td>
                          <td className="py-3 px-4">{d.class_name || 'N/A'}</td>
                          <td className="py-3 px-4 text-right font-mono tabular-nums">
                            ₦{Number(d.total_billed_naira || 0).toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                          </td>
                          <td className="py-3 px-4 text-right font-mono tabular-nums text-emerald-700">
                            ₦{Number(d.total_paid_naira || 0).toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                          </td>
                          <td className="py-3 px-4 text-right font-mono tabular-nums font-bold text-rose-700">
                            ₦{Number(d.outstanding_balance_naira || 0).toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                          </td>
                          <td className="py-3 px-4 text-center">
                            <button
                              type="button"
                              onClick={() => {
                                setReminderModalDefaulter(d);
                                setReminderResult(null);
                                setReminderCustomNote('');
                              }}
                              className="px-2.5 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg text-xs font-semibold transition inline-flex items-center gap-1 cursor-pointer"
                            >
                              <MessageSquare className="w-3.5 h-3.5" />
                              <span>Send Notice</span>
                            </button>
                          </td>
                        </tr>
                      ))
                    ) : (
                      <tr>
                        <td colSpan={7} className="py-8 text-center text-emerald-700 font-semibold">
                          All student fees are currently settled in full.
                        </td>
                      </tr>
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      )}

      {/* =========================================================================
          TAB 7: ONLINE PAYMENT GATEWAYS & WEBHOOKS
      ========================================================================== */}
      {activeTab === 'gateways' && (
        <div className="space-y-5">
          <div className="bg-white p-5 rounded-2xl border border-slate-200 shadow-xs flex flex-col sm:flex-row items-start sm:items-center justify-between gap-4">
            <div>
              <h3 className="font-bold text-slate-900 text-sm flex items-center gap-2">
                <Globe className="w-4 h-4 text-purple-600" /> Payment Gateways &amp; Webhook Endpoints
              </h3>
              <p className="text-xs text-slate-500 mt-0.5">
                Paystack, Flutterwave, Instant Sandbox, and Manual Bursary reconciliation channels.
              </p>
            </div>
            <button
              type="button"
              onClick={fetchFinanceData}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded-lg text-xs font-semibold cursor-pointer"
            >
              <RefreshCw className="w-3.5 h-3.5" /> Refresh Status
            </button>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-4">
            {[
              {
                name: 'Paystack',
                badge: 'Sandbox Ready',
                desc: 'Debit Cards, USSD, Direct Bank Transfer, and Apple Pay with HMAC-SHA512 verification.',
                cta: 'Test Paystack Webhook',
                onClick: () => handleSimulateWebhook('PAYSTACK'),
                disabled: webhookSimulating,
                btnClass: 'bg-slate-900 hover:bg-slate-800 text-white',
              },
              {
                name: 'Flutterwave',
                badge: 'Sandbox Ready',
                desc: 'Local & international cards, Mobile Money, Bank Transfers, and QR payments.',
                cta: 'Test Flutterwave Webhook',
                onClick: () => handleSimulateWebhook('FLUTTERWAVE'),
                disabled: webhookSimulating,
                btnClass: 'bg-slate-900 hover:bg-slate-800 text-white',
              },
              {
                name: 'Instant Sandbox',
                badge: 'Zero Setup',
                desc: 'Simulate instant online fee payments, balance updates, and official receipts.',
                cta: 'Simulate Checkout',
                onClick: () => {
                  const unpaidInv = invoices.find((i) => i.balance > 0) || invoices[0];
                  if (unpaidInv) {
                    setCheckoutInvoice(unpaidInv);
                    setCheckoutAmount(koboToInputValue(unpaidInv.balance));
                    setIsCheckoutModalOpen(true);
                  } else {
                    setError('Issue at least one invoice to simulate online checkout.');
                  }
                },
                disabled: false,
                btnClass: 'bg-purple-600 hover:bg-purple-700 text-white',
              },
              {
                name: 'Manual Bursary Desk',
                badge: 'Active',
                desc: 'Record cash deposits, bank teller slips, POS receipts, or bulk import paid lists.',
                cta: 'Record Manual Payment',
                onClick: () => {
                  const unpaidInv = invoices.find((i) => i.balance > 0) || invoices[0];
                  if (unpaidInv) {
                    setPaymentInvoice(unpaidInv);
                    setPayAmount(koboToInputValue(unpaidInv.balance));
                    setIsPaymentModalOpen(true);
                  } else {
                    setError('Issue at least one invoice to record a manual payment.');
                  }
                },
                disabled: false,
                btnClass: 'bg-emerald-600 hover:bg-emerald-700 text-white',
              },
            ].map((gw) => (
              <div key={gw.name} className="bg-white p-5 rounded-2xl border border-slate-200 shadow-xs flex flex-col justify-between gap-4">
                <div>
                  <div className="flex items-center justify-between mb-2">
                    <span className="font-bold text-sm text-slate-900">{gw.name}</span>
                    <span className="px-2 py-0.5 rounded-md text-[10px] font-semibold bg-emerald-50 text-emerald-700 border border-emerald-200">
                      {gw.badge}
                    </span>
                  </div>
                  <p className="text-xs text-slate-500 leading-relaxed">{gw.desc}</p>
                </div>
                <button
                  type="button"
                  disabled={gw.disabled}
                  onClick={gw.onClick}
                  className={`w-full py-2 rounded-lg text-xs font-semibold transition-colors cursor-pointer disabled:opacity-50 ${gw.btnClass}`}
                >
                  {gw.cta}
                </button>
              </div>
            ))}
          </div>

          <div className="bg-white p-5 rounded-2xl border border-slate-200 shadow-xs space-y-4">
            <h4 className="font-bold text-slate-900 text-sm flex items-center gap-2">
              <ShieldCheck className="w-4 h-4 text-emerald-600" /> Webhook Callback URLs
            </h4>
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {['paystack', 'flutterwave'].map((provider) => {
                const url = `${window.location.origin}/api/v1/webhooks/payments/${provider}`;
                return (
                  <div key={provider} className="p-3.5 rounded-xl bg-slate-50 border border-slate-200 space-y-1.5">
                    <span className="text-xs font-semibold text-slate-700 capitalize block">{provider} Webhook URL</span>
                    <div className="flex items-center gap-2">
                      <input
                        type="text"
                        readOnly
                        value={url}
                        className="flex-1 px-3 py-1.5 bg-white border border-slate-200 rounded-lg text-xs font-mono text-slate-800"
                      />
                      <button
                        type="button"
                        onClick={async () => {
                          await copyTextToClipboard(url);
                          setWebhookCopied(true);
                          setTimeout(() => setWebhookCopied(false), 2000);
                        }}
                        className="p-2 bg-slate-200 hover:bg-slate-300 rounded-lg text-slate-700 cursor-pointer"
                        title="Copy URL"
                      >
                        {webhookCopied ? <Check className="w-4 h-4 text-emerald-600" /> : <Copy className="w-4 h-4" />}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
            {webhookResult && (
              <div className="p-4 rounded-xl bg-slate-900 text-white space-y-1.5 text-xs font-mono">
                <div className="text-emerald-400 font-semibold">Webhook Processed &mdash; Receipt #{webhookResult.receiptNumber}</div>
                <div className="text-slate-400 text-[11px]">Payment ID: {webhookResult.paymentId}</div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* =========================================================================
          PORTAL MODALS (ALL MOUNTED VIA ModalPortal AT z-[9999])
      ========================================================================== */}

      {/* Bulk Import Paid Fees Modal */}
      <BulkImportPaidFeesModal
        isOpen={isBulkImportModalOpen}
        onClose={() => setIsBulkImportModalOpen(false)}
        students={students}
        categories={categories}
        sessions={sessions}
        cycleLabel={cycleLabel}
        idLabel={idLabel}
        onCategoriesUpdated={fetchFinanceData}
        onImportComplete={fetchFinanceData}
      />

      {/* Create / Edit Fee Structure Modal */}
      <FeeStructureEditorModal
        isOpen={isStructureModalOpen}
        editingStructure={editingStructure}
        onClose={() => {
          setIsStructureModalOpen(false);
          setEditingStructure(null);
        }}
        classes={classes}
        categories={categories}
        sessions={sessions}
        classLabel={classLabel}
        classPlural={classPlural}
        cycleLabel={cycleLabel}
        isTertiary={isTertiary}
        onCategoriesUpdated={fetchFinanceData}
        onSaved={async (msg) => {
          setSuccessMsg(msg);
          await fetchFinanceData();
        }}
      />

      {/* Clone Fee Structure Modal */}
      <CloneFeeStructureModal
        structure={cloningStructure}
        onClose={() => setCloningStructure(null)}
        classes={classes}
        sessions={sessions}
        classLabel={classLabel}
        classPlural={classPlural}
        cycleLabel={cycleLabel}
        onCloned={async (msg) => {
          setSuccessMsg(msg);
          await fetchFinanceData();
        }}
      />

      {/* Edit / Adjust Student Invoice Modal */}
      <EditInvoiceModal
        invoice={editingInvoice}
        onClose={() => setEditingInvoice(null)}
        categories={categories}
        sessions={sessions}
        cycleLabel={cycleLabel}
        onCategoriesUpdated={fetchFinanceData}
        onSaved={async (msg) => {
          setSuccessMsg(msg);
          await fetchFinanceData();
        }}
      />

      {/* Bulk Adjust Fees Modal */}
      <BulkAdjustFeesModal
        isOpen={isBulkAdjustModalOpen}
        onClose={() => setIsBulkAdjustModalOpen(false)}
        classes={classes}
        categories={categories}
        sessions={sessions}
        classLabel={classLabel}
        classPlural={classPlural}
        cycleLabel={cycleLabel}
        onCategoriesUpdated={fetchFinanceData}
        onAdjusted={async (msg) => {
          setSuccessMsg(msg);
          await fetchFinanceData();
        }}
      />

      {/* CREATE / EDIT FEE CATEGORY MODAL */}
      {isCategoryModalOpen && (
        <ModalPortal onEscape={() => setIsCategoryModalOpen(false)}>
          <div className="fixed inset-0 z-[9999] bg-slate-950/60 backdrop-blur-xs flex items-center justify-center p-3 overflow-y-auto">
            <div
              className="bg-white rounded-2xl max-w-md w-full p-5 shadow-2xl border border-slate-200 space-y-4 my-auto"
              role="dialog"
              aria-modal="true"
              aria-label={editingCategory ? 'Edit Fee Category' : 'New Fee Category'}
            >
              <div className="flex items-center justify-between border-b border-slate-200 pb-3">
                <h3 className="font-bold text-slate-900 text-base flex items-center gap-2">
                  <Tag className="w-4 h-4 text-blue-600" />
                  {editingCategory ? 'Edit Fee Category' : 'Add Fee Category'}
                </h3>
                <button
                  type="button"
                  onClick={() => setIsCategoryModalOpen(false)}
                  className="text-slate-400 hover:text-slate-700 cursor-pointer"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              <form onSubmit={handleSaveCategory} className="space-y-3 text-xs">
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Category Name *</label>
                  <input
                    type="text"
                    required
                    placeholder="e.g. School Fees, PTA Fees, Hostel Fees, Examination Fees"
                    value={catName}
                    onChange={(e) => setCatName(e.target.value)}
                    className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg text-slate-900"
                    autoFocus
                  />
                </div>

                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Description (Optional)</label>
                  <input
                    type="text"
                    placeholder="e.g. Termly boarding accommodation fee"
                    value={catDesc}
                    onChange={(e) => setCatDesc(e.target.value)}
                    className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg text-slate-900"
                  />
                </div>

                {editingCategory && (
                  <div>
                    <label className="block font-semibold text-slate-700 mb-1">Status</label>
                    <select
                      value={catStatus}
                      onChange={(e) => setCatStatus(e.target.value as 'ACTIVE' | 'INACTIVE')}
                      className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg"
                    >
                      <option value="ACTIVE">Active</option>
                      <option value="INACTIVE">Inactive</option>
                    </select>
                  </div>
                )}

                <div className="pt-2 flex justify-end gap-2 border-t border-slate-100">
                  <button
                    type="button"
                    onClick={() => setIsCategoryModalOpen(false)}
                    className="px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 font-semibold rounded-lg cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={actionLoading}
                    className="px-5 py-2 bg-blue-600 hover:bg-blue-700 text-white font-semibold rounded-lg cursor-pointer disabled:opacity-50"
                  >
                    {actionLoading ? 'Saving...' : editingCategory ? 'Save Changes' : 'Create Category'}
                  </button>
                </div>
              </form>
            </div>
          </div>
        </ModalPortal>
      )}

      {/* CREATE SINGLE INVOICE MODAL */}
      {isCreateInvoiceModalOpen && (
        <ModalPortal onEscape={() => setIsCreateInvoiceModalOpen(false)}>
          <div className="fixed inset-0 z-[9999] bg-slate-950/60 backdrop-blur-xs flex items-center justify-center p-2 sm:p-4 overflow-y-auto">
            <div
              className="bg-white rounded-2xl max-w-2xl w-full max-h-[92vh] flex flex-col shadow-2xl border border-slate-200 overflow-hidden my-auto"
              role="dialog"
              aria-modal="true"
              aria-label="Issue Student Invoice"
            >
              <div className="px-5 py-4 border-b border-slate-200 flex items-center justify-between shrink-0">
                <div>
                  <h3 className="font-bold text-slate-900 text-base flex items-center gap-2">
                    <FileText className="w-4 h-4 text-blue-600" /> Issue Student Invoice
                  </h3>
                  <p className="text-xs text-slate-500 mt-0.5">
                    Load from a saved fee structure or enter custom decimal amounts (e.g. 25,000.04).
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setIsCreateInvoiceModalOpen(false)}
                  className="text-slate-400 hover:text-slate-700 cursor-pointer"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              <form onSubmit={handleCreateInvoice} className="flex flex-col flex-1 overflow-hidden text-xs">
                <div className="flex-1 overflow-y-auto p-5 space-y-4">
                  {/* Optional Quick-Load from Fee Structure */}
                  {structures.length > 0 && (
                    <div className="p-3 bg-blue-50/70 border border-blue-200 rounded-xl flex flex-col sm:flex-row sm:items-center gap-2">
                      <span className="font-semibold text-blue-900 shrink-0">Load from Fee Structure:</span>
                      <select
                        defaultValue=""
                        onChange={(e) => {
                          if (e.target.value) handleLoadStructureIntoNewInvoice(e.target.value);
                        }}
                        className="flex-1 px-2.5 py-1.5 bg-white border border-blue-300 rounded-lg text-xs"
                      >
                        <option value="">-- Optional: Select a fee structure template --</option>
                        {structures.map((fs) => (
                          <option key={fs.id} value={fs.id}>
                            {fs.name} ({formatKoboToNaira(fs.total_amount || 0)})
                          </option>
                        ))}
                      </select>
                    </div>
                  )}

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div className="sm:col-span-2 space-y-1.5">
                      <label className="block font-semibold text-slate-700">Select Student *</label>
                      <input
                        type="text"
                        placeholder={`Filter students by name or ${idLabel.toLowerCase()}...`}
                        value={newInvStudentSearch}
                        onChange={(e) => setNewInvStudentSearch(e.target.value)}
                        className="w-full px-3 py-1.5 bg-slate-50 border border-slate-200 rounded-lg text-xs"
                      />
                      <select
                        required
                        value={newInvStudentId}
                        onChange={(e) => setNewInvStudentId(e.target.value)}
                        className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg font-medium"
                      >
                        <option value="">-- Choose Student ({filteredModalStudents.length}) --</option>
                        {filteredModalStudents.map((st) => (
                          <option key={st.id} value={st.id}>
                            {st.full_name} ({st.admission_number}) {st.class_name ? `- ${st.class_name}` : ''}
                          </option>
                        ))}
                      </select>
                    </div>

                    <div>
                      <label className="block font-semibold text-slate-700 mb-1">Academic Session</label>
                      <select
                        value={newInvSessionId}
                        onChange={(e) => {
                          setNewInvSessionId(e.target.value);
                          setNewInvTermId('');
                        }}
                        className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg"
                      >
                        <option value="">Active / Default</option>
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
                        value={newInvTermId}
                        onChange={(e) => setNewInvTermId(e.target.value)}
                        className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg"
                      >
                        <option value="">Full Session / Any {cycleLabel}</option>
                        {(newInvSelectedSession?.terms || []).map((t) => (
                          <option key={t.id} value={t.id}>
                            {t.name}
                          </option>
                        ))}
                      </select>
                    </div>

                    <div>
                      <label className="block font-semibold text-slate-700 mb-1">Due Date *</label>
                      <input
                        type="date"
                        required
                        value={newInvDueDate}
                        onChange={(e) => setNewInvDueDate(e.target.value)}
                        className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg"
                      />
                    </div>

                    <div>
                      <label className="block font-semibold text-slate-700 mb-1">Invoice Notes</label>
                      <input
                        type="text"
                        placeholder="e.g. Standard Termly Bill"
                        value={newInvNotes}
                        onChange={(e) => setNewInvNotes(e.target.value)}
                        className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg"
                      />
                    </div>
                  </div>

                  {/* Line Items */}
                  <div className="space-y-2 pt-2 border-t border-slate-200">
                    <div className="flex flex-wrap justify-between items-center gap-2">
                      <label className="font-bold text-slate-900">Fee Line Items</label>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => setNewInvShowInlineCat((v) => !v)}
                          className="inline-flex items-center gap-1 px-2.5 py-1 bg-blue-50 hover:bg-blue-100 text-blue-700 rounded-lg font-semibold cursor-pointer"
                        >
                          <Tag className="w-3 h-3" /> + New Category
                        </button>
                        <button
                          type="button"
                          onClick={() =>
                            setNewInvItems([
                              ...newInvItems,
                              { categoryId: categories[0]?.id || '', desc: '', qty: 1, unit: '0.00' },
                            ])
                          }
                          className="inline-flex items-center gap-1 px-2.5 py-1 bg-slate-100 hover:bg-slate-200 text-slate-800 rounded-lg font-semibold cursor-pointer"
                        >
                          <Plus className="w-3.5 h-3.5" /> Add Item
                        </button>
                      </div>
                    </div>

                    {newInvShowInlineCat && (
                      <InlineCategoryCreator
                        onCreated={async (cat) => {
                          await fetchFinanceData();
                          setNewInvItems((prev) => [
                            ...prev,
                            { categoryId: cat.id, desc: cat.name, qty: 1, unit: '0.00' },
                          ]);
                          setNewInvShowInlineCat(false);
                        }}
                        onCancel={() => setNewInvShowInlineCat(false)}
                      />
                    )}

                    <div className="space-y-2">
                      {newInvItems.map((it, idx) => (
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
                                setNewInvItems((prev) =>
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
                              placeholder="Description"
                              value={it.desc}
                              onChange={(e) =>
                                setNewInvItems((prev) =>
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
                                placeholder="25,000.04"
                                value={it.unit}
                                onChange={(e) =>
                                  setNewInvItems((prev) =>
                                    prev.map((row, i) => (i === idx ? { ...row, unit: e.target.value } : row))
                                  )
                                }
                                className="w-full pl-6 pr-2 py-1.5 bg-white border border-slate-300 rounded-lg font-mono tabular-nums text-right font-semibold"
                              />
                            </div>
                          </div>
                          <div className="sm:col-span-1 flex justify-end">
                            {newInvItems.length > 1 && (
                              <button
                                type="button"
                                onClick={() => setNewInvItems(newInvItems.filter((_, i) => i !== idx))}
                                className="p-1 text-slate-400 hover:text-rose-600 cursor-pointer"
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
                    Invoice Total:{' '}
                    <strong className="text-sm text-slate-900 font-mono tabular-nums">
                      {formatKoboToNaira(newInvTotalKobo)}
                    </strong>
                  </div>
                  <div className="flex items-center justify-end gap-2">
                    <button
                      type="button"
                      onClick={() => setIsCreateInvoiceModalOpen(false)}
                      className="px-4 py-2 bg-white border border-slate-300 hover:bg-slate-100 text-slate-700 font-semibold rounded-lg cursor-pointer"
                    >
                      Cancel
                    </button>
                    <button
                      type="submit"
                      disabled={actionLoading}
                      className="px-5 py-2 bg-blue-600 hover:bg-blue-700 text-white font-semibold rounded-lg cursor-pointer disabled:opacity-50"
                    >
                      {actionLoading ? 'Issuing...' : 'Generate Invoice'}
                    </button>
                  </div>
                </div>
              </form>
            </div>
          </div>
        </ModalPortal>
      )}

      {/* BULK GENERATE CLASS/LEVEL INVOICES MODAL */}
      {isBulkModalOpen && (
        <ModalPortal onEscape={() => setIsBulkModalOpen(false)}>
          <div className="fixed inset-0 z-[9999] bg-slate-950/60 backdrop-blur-xs flex items-center justify-center p-3 overflow-y-auto">
            <div
              className="bg-white rounded-2xl max-w-md w-full p-5 shadow-2xl border border-slate-200 space-y-4 my-auto"
              role="dialog"
              aria-modal="true"
              aria-label={`Batch Generate ${classLabel} Invoices`}
            >
              <div className="flex items-center justify-between border-b border-slate-200 pb-3">
                <h3 className="font-bold text-slate-900 text-base flex items-center gap-2">
                  <Layers className="w-4 h-4 text-blue-600" /> Batch Generate {classLabel} Invoices
                </h3>
                <button
                  type="button"
                  onClick={() => setIsBulkModalOpen(false)}
                  className="text-slate-400 hover:text-slate-700 cursor-pointer"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              <form onSubmit={handleBulkGenerate} className="space-y-3 text-xs">
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Target {classLabel} *</label>
                  <select
                    required
                    value={bulkClassId}
                    onChange={(e) => setBulkClassId(e.target.value)}
                    className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg font-medium"
                  >
                    <option value="ALL">All Active Students (Across All {classPlural})</option>
                    {classes.map((cls) => (
                      <option key={cls.id} value={cls.id}>
                        {cls.name} {cls.level ? `(${cls.level})` : ''}
                      </option>
                    ))}
                  </select>
                </div>

                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Fee Structure Template *</label>
                  <select
                    required
                    value={bulkFsId}
                    onChange={(e) => setBulkFsId(e.target.value)}
                    className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg font-medium"
                  >
                    <option value="">-- Choose Fee Structure --</option>
                    {structures.map((fs) => (
                      <option key={fs.id} value={fs.id}>
                        {fs.name} ({formatKoboToNaira(fs.total_amount || 0)})
                      </option>
                    ))}
                  </select>
                </div>

                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block font-semibold text-slate-700 mb-1">Academic Session</label>
                    <select
                      value={bulkSessionId}
                      onChange={(e) => {
                        setBulkSessionId(e.target.value);
                        setBulkTermId('');
                      }}
                      className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg"
                    >
                      <option value="">Use Structure Default</option>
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
                      value={bulkTermId}
                      onChange={(e) => setBulkTermId(e.target.value)}
                      className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg"
                    >
                      <option value="">Use Structure Default</option>
                      {(bulkSelectedSession?.terms || []).map((t) => (
                        <option key={t.id} value={t.id}>
                          {t.name}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Due Date *</label>
                  <input
                    type="date"
                    required
                    value={bulkDueDate}
                    onChange={(e) => setBulkDueDate(e.target.value)}
                    className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg"
                  />
                </div>

                <label className="flex items-start gap-2 p-2.5 bg-slate-50 border border-slate-200 rounded-lg cursor-pointer">
                  <input
                    type="checkbox"
                    checked={bulkSkipExisting}
                    onChange={(e) => setBulkSkipExisting(e.target.checked)}
                    className="mt-0.5"
                  />
                  <span className="text-slate-700">
                    Skip students who already have an active invoice for this fee structure &amp; period (prevents double billing).
                  </span>
                </label>

                <div className="pt-2 flex justify-end gap-2 border-t border-slate-100">
                  <button
                    type="button"
                    onClick={() => setIsBulkModalOpen(false)}
                    className="px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 font-semibold rounded-lg cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={actionLoading}
                    className="px-5 py-2 bg-blue-600 hover:bg-blue-700 text-white font-semibold rounded-lg cursor-pointer disabled:opacity-50"
                  >
                    {actionLoading ? 'Generating...' : 'Issue Invoices'}
                  </button>
                </div>
              </form>
            </div>
          </div>
        </ModalPortal>
      )}

      {/* RECORD PAYMENT MODAL */}
      {isPaymentModalOpen && paymentInvoice && (
        <ModalPortal onEscape={() => setIsPaymentModalOpen(false)}>
          <div className="fixed inset-0 z-[9999] bg-slate-950/60 backdrop-blur-xs flex items-center justify-center p-3 overflow-y-auto">
            <div
              className="bg-white rounded-2xl max-w-md w-full p-5 shadow-2xl border border-slate-200 space-y-4 my-auto"
              role="dialog"
              aria-modal="true"
              aria-label="Record Fee Payment"
            >
              <div className="flex items-center justify-between border-b border-slate-200 pb-3">
                <h3 className="font-bold text-slate-900 text-base flex items-center gap-2">
                  <Receipt className="w-4 h-4 text-emerald-600" /> Record Fee Payment
                </h3>
                <button
                  type="button"
                  onClick={() => setIsPaymentModalOpen(false)}
                  className="text-slate-400 hover:text-slate-700 cursor-pointer"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              <div className="p-3 bg-slate-50 rounded-xl text-xs space-y-1 border border-slate-200">
                <div>Invoice: <span className="font-mono font-bold text-blue-700">{paymentInvoice.invoice_number}</span></div>
                <div>Student: <span className="font-semibold text-slate-800">{paymentInvoice.student_name}</span></div>
                <div>
                  Outstanding Balance:{' '}
                  <span className="font-mono tabular-nums font-bold text-rose-700">
                    {formatKoboToNaira(paymentInvoice.balance)}
                  </span>
                </div>
              </div>

              <form onSubmit={handleRecordPayment} className="space-y-3 text-xs">
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Amount Paid (₦) *</label>
                  <input
                    type="text"
                    inputMode="decimal"
                    required
                    value={payAmount}
                    onChange={(e) => setPayAmount(e.target.value)}
                    placeholder="25,000.04"
                    className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg font-mono tabular-nums text-sm font-bold text-slate-900"
                  />
                </div>

                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Payment Method *</label>
                  <select
                    value={payMethod}
                    onChange={(e: any) => setPayMethod(e.target.value)}
                    className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg font-medium text-slate-800"
                  >
                    <option value="BANK_TRANSFER">Bank Transfer (Direct / Wire)</option>
                    <option value="POS">Point of Sale (POS Terminal Card)</option>
                    <option value="CASH">Cash Deposit at Bursary</option>
                    <option value="ONLINE">Online Portal / Gateway</option>
                    <option value="CHEQUE">Bank Draft / Cheque</option>
                  </select>
                </div>

                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Transaction Date *</label>
                  <input
                    type="date"
                    required
                    value={payDate}
                    onChange={(e) => setPayDate(e.target.value)}
                    className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg text-slate-800"
                  />
                </div>

                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Payment Notes / Bank Reference</label>
                  <input
                    type="text"
                    placeholder="e.g. GTBank Transfer Ref: 98124912"
                    value={payNotes}
                    onChange={(e) => setPayNotes(e.target.value)}
                    className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg text-slate-800"
                  />
                </div>

                <label className="flex items-start gap-2 p-3 bg-amber-50/70 border border-amber-200 rounded-xl cursor-pointer">
                  <input
                    type="checkbox"
                    checked={isPendingPayment}
                    onChange={(e) => setIsPendingPayment(e.target.checked)}
                    className="mt-0.5"
                  />
                  <div>
                    <div className="font-semibold text-amber-900">Log as Pending Verification</div>
                    <div className="text-[11px] text-amber-700">
                      Hold receipt issuance until bank statement reconciliation is completed.
                    </div>
                  </div>
                </label>

                <div className="pt-2 flex justify-end gap-2 border-t border-slate-100">
                  <button
                    type="button"
                    onClick={() => setIsPaymentModalOpen(false)}
                    className="px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 font-semibold rounded-lg cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={actionLoading}
                    className="px-5 py-2 bg-emerald-600 hover:bg-emerald-700 text-white font-semibold rounded-lg cursor-pointer disabled:opacity-50"
                  >
                    {actionLoading ? 'Recording...' : isPendingPayment ? 'Submit Pending' : 'Confirm & Issue Receipt'}
                  </button>
                </div>
              </form>
            </div>
          </div>
        </ModalPortal>
      )}

      {/* ONLINE CHECKOUT SIMULATOR MODAL */}
      {isCheckoutModalOpen && checkoutInvoice && (
        <ModalPortal onEscape={() => setIsCheckoutModalOpen(false)}>
          <div className="fixed inset-0 z-[9999] bg-slate-950/60 backdrop-blur-xs flex items-center justify-center p-3 overflow-y-auto">
            <div
              className="bg-white rounded-2xl max-w-md w-full p-5 shadow-2xl border border-slate-200 space-y-4 my-auto"
              role="dialog"
              aria-modal="true"
              aria-label="Online Payment Simulator"
            >
              <div className="flex items-center justify-between border-b border-slate-200 pb-3">
                <h3 className="font-bold text-slate-900 text-base flex items-center gap-2">
                  <Zap className="w-4 h-4 text-purple-600" /> Online Payment Simulator
                </h3>
                <button
                  type="button"
                  onClick={() => setIsCheckoutModalOpen(false)}
                  className="text-slate-400 hover:text-slate-700 cursor-pointer"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              <div className="p-3 bg-purple-50 rounded-xl text-xs space-y-1 text-purple-950 border border-purple-100">
                <div>Invoice: <span className="font-mono font-bold">{checkoutInvoice.invoice_number}</span></div>
                <div>Student: <span className="font-semibold">{checkoutInvoice.student_name}</span></div>
                <div>
                  Balance:{' '}
                  <span className="font-mono tabular-nums font-bold text-purple-700">
                    {formatKoboToNaira(checkoutInvoice.balance)}
                  </span>
                </div>
              </div>

              <form onSubmit={handleSimulateOnlineCheckout} className="space-y-3 text-xs">
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Gateway Provider *</label>
                  <select
                    value={checkoutProvider}
                    onChange={(e: any) => setCheckoutProvider(e.target.value)}
                    className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg font-medium"
                  >
                    <option value="TEST_SANDBOX">Instant Sandbox Simulator</option>
                    <option value="PAYSTACK">Paystack Gateway Checkout</option>
                    <option value="FLUTTERWAVE">Flutterwave Gateway Checkout</option>
                  </select>
                </div>

                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Payment Amount (₦) *</label>
                  <input
                    type="text"
                    inputMode="decimal"
                    required
                    value={checkoutAmount}
                    onChange={(e) => setCheckoutAmount(e.target.value)}
                    className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg font-mono tabular-nums text-sm font-bold"
                  />
                </div>

                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Payer Email</label>
                  <input
                    type="email"
                    placeholder="parent@student.sch.ng"
                    value={checkoutEmail}
                    onChange={(e) => setCheckoutEmail(e.target.value)}
                    className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg"
                  />
                </div>

                <div className="pt-2 flex justify-end gap-2 border-t border-slate-100">
                  <button
                    type="button"
                    onClick={() => setIsCheckoutModalOpen(false)}
                    className="px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 font-semibold rounded-lg cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={checkoutSimulating}
                    className="px-5 py-2 bg-purple-600 hover:bg-purple-700 text-white font-semibold rounded-lg cursor-pointer disabled:opacity-50"
                  >
                    {checkoutSimulating ? 'Verifying...' : 'Confirm Online Checkout'}
                  </button>
                </div>
              </form>
            </div>
          </div>
        </ModalPortal>
      )}

      {/* APPLY DISCOUNT / SCHOLARSHIP MODAL */}
      {isDiscountModalOpen && discountInvoice && (
        <ModalPortal onEscape={() => setIsDiscountModalOpen(false)}>
          <div className="fixed inset-0 z-[9999] bg-slate-950/60 backdrop-blur-xs flex items-center justify-center p-3 overflow-y-auto">
            <div
              className="bg-white rounded-2xl max-w-md w-full p-5 shadow-2xl border border-slate-200 space-y-4 my-auto"
              role="dialog"
              aria-modal="true"
              aria-label="Apply Scholarship or Fee Waiver"
            >
              <div className="flex items-center justify-between border-b border-slate-200 pb-3">
                <h3 className="font-bold text-slate-900 text-base flex items-center gap-2">
                  <Percent className="w-4 h-4 text-amber-600" /> Apply Scholarship or Fee Waiver
                </h3>
                <button
                  type="button"
                  onClick={() => setIsDiscountModalOpen(false)}
                  className="text-slate-400 hover:text-slate-700 cursor-pointer"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              <div className="p-3 bg-slate-50 rounded-xl text-xs space-y-1 border border-slate-200">
                <div>Invoice: <span className="font-mono font-bold">{discountInvoice.invoice_number}</span></div>
                <div>Subtotal: <span className="font-mono tabular-nums font-bold">{formatKoboToNaira(discountInvoice.subtotal)}</span></div>
                <div>Current Discount: <span className="font-mono tabular-nums text-emerald-700">{formatKoboToNaira(discountInvoice.discount)}</span></div>
              </div>

              <form onSubmit={handleApplyDiscount} className="space-y-3 text-xs">
                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Adjustment Type *</label>
                  <select
                    value={discountType}
                    onChange={(e: any) => setDiscountType(e.target.value)}
                    className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg font-medium"
                  >
                    <option value="SCHOLARSHIP">Merit / Need Scholarship</option>
                    <option value="FIXED">Fixed Amount Discount (₦)</option>
                    <option value="PERCENTAGE">Percentage Waiver (%)</option>
                    <option value="WAIVER">Staff Child / Sibling Fee Waiver</option>
                  </select>
                </div>

                <div>
                  <label className="block font-semibold text-slate-700 mb-1">
                    {discountType === 'PERCENTAGE' ? 'Discount Percentage (%) *' : 'Discount Amount (₦) *'}
                  </label>
                  <input
                    type="text"
                    inputMode="decimal"
                    required
                    value={discountVal}
                    onChange={(e) => setDiscountVal(e.target.value)}
                    placeholder={discountType === 'PERCENTAGE' ? '10' : '5,000.00'}
                    className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg font-mono tabular-nums text-sm font-bold"
                  />
                </div>

                <div>
                  <label className="block font-semibold text-slate-700 mb-1">Reason / Audit Justification *</label>
                  <input
                    type="text"
                    required
                    placeholder="e.g. Academic Excellence Award"
                    value={discountReason}
                    onChange={(e) => setDiscountReason(e.target.value)}
                    className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg"
                  />
                </div>

                <div className="pt-2 flex justify-end gap-2 border-t border-slate-100">
                  <button
                    type="button"
                    onClick={() => setIsDiscountModalOpen(false)}
                    className="px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 font-semibold rounded-lg cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={actionLoading}
                    className="px-5 py-2 bg-amber-600 hover:bg-amber-700 text-white font-semibold rounded-lg cursor-pointer disabled:opacity-50"
                  >
                    {actionLoading ? 'Applying...' : 'Apply Adjustment'}
                  </button>
                </div>
              </form>
            </div>
          </div>
        </ModalPortal>
      )}

      {/* SEND PARENT FEE REMINDER NOTICE MODAL */}
      {reminderModalDefaulter && (
        <ModalPortal onEscape={() => setReminderModalDefaulter(null)}>
          <div className="fixed inset-0 z-[9999] bg-slate-950/60 backdrop-blur-xs flex items-center justify-center p-3 overflow-y-auto">
            <div
              className="bg-white rounded-2xl max-w-lg w-full p-5 shadow-2xl border border-slate-200 space-y-4 my-auto"
              role="dialog"
              aria-modal="true"
              aria-label="Dispatch Outstanding Fee Notice"
            >
              <div className="flex items-center justify-between border-b border-slate-200 pb-3">
                <h3 className="font-bold text-slate-900 text-base flex items-center gap-2">
                  <MessageSquare className="w-4 h-4 text-emerald-600" /> Dispatch Outstanding Fee Notice
                </h3>
                <button
                  type="button"
                  onClick={() => setReminderModalDefaulter(null)}
                  className="text-slate-400 hover:text-slate-600 cursor-pointer"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>

              <div className="p-3.5 bg-slate-50 rounded-xl border border-slate-200 text-xs space-y-1.5">
                <div className="flex justify-between">
                  <span className="text-slate-500">Student:</span>
                  <span className="font-semibold text-slate-900">
                    {reminderModalDefaulter.student_name} ({reminderModalDefaulter.admission_number})
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-500">{classLabel}:</span>
                  <span className="font-semibold text-slate-800">{reminderModalDefaulter.class_name || 'N/A'}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-500">Parent / Guardian:</span>
                  <span className="font-semibold text-slate-900">{reminderModalDefaulter.parent_name || 'Parent'}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-500">Phone:</span>
                  <span className="font-mono text-emerald-700 font-semibold">{reminderModalDefaulter.parent_phone || 'None on file'}</span>
                </div>
                <div className="flex justify-between border-t border-slate-200 pt-1.5 mt-1.5">
                  <span className="text-rose-700 font-bold">Outstanding Balance:</span>
                  <span className="font-mono tabular-nums font-bold text-rose-700 text-sm">
                    ₦{Number(reminderModalDefaulter.outstanding_balance_naira || 0).toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                  </span>
                </div>
              </div>

              {reminderResult ? (
                <div className="space-y-3">
                  <div className="p-3 bg-emerald-50 border border-emerald-200 rounded-xl text-xs text-emerald-900 space-y-2">
                    <p className="font-semibold flex items-center gap-1.5 text-emerald-700">
                      <CheckCircle2 className="w-4 h-4 text-emerald-600" /> Notice Logged &amp; Ready
                    </p>
                    <p className="text-[11px] text-slate-700 font-mono bg-white p-2.5 rounded-lg border border-emerald-100">
                      {reminderResult.messageText}
                    </p>
                  </div>
                  <div className="flex flex-col sm:flex-row gap-2">
                    <a
                      href={reminderResult.whatsappUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="flex-1 py-2.5 px-4 bg-emerald-600 hover:bg-emerald-700 text-white font-semibold rounded-lg text-xs flex items-center justify-center gap-2"
                    >
                      <MessageSquare className="w-4 h-4" /> Open WhatsApp Chat
                    </a>
                    <button
                      type="button"
                      onClick={async () => {
                        await copyTextToClipboard(reminderResult.messageText);
                        setSuccessMsg('Reminder text copied to clipboard.');
                      }}
                      className="py-2.5 px-4 bg-slate-100 hover:bg-slate-200 text-slate-700 font-semibold rounded-lg text-xs cursor-pointer"
                    >
                      Copy Text
                    </button>
                  </div>
                </div>
              ) : (
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    handleSendReminder(reminderModalDefaulter.student_id, reminderCustomNote);
                  }}
                  className="space-y-3"
                >
                  <div>
                    <label className="block text-xs font-semibold text-slate-700 mb-1">
                      Custom Note or Grace Period (Optional)
                    </label>
                    <input
                      type="text"
                      value={reminderCustomNote}
                      onChange={(e) => setReminderCustomNote(e.target.value)}
                      placeholder="e.g. Please clear balance on or before Friday."
                      className="w-full px-3 py-2 text-xs border border-slate-300 rounded-lg"
                    />
                  </div>
                  <div className="flex justify-end gap-2 pt-2 border-t border-slate-100">
                    <button
                      type="button"
                      onClick={() => setReminderModalDefaulter(null)}
                      className="px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 font-semibold rounded-lg text-xs cursor-pointer"
                    >
                      Cancel
                    </button>
                    <button
                      type="submit"
                      disabled={reminderSending}
                      className="px-5 py-2 bg-emerald-600 hover:bg-emerald-700 text-white font-semibold rounded-lg text-xs disabled:opacity-50 inline-flex items-center gap-1.5 cursor-pointer"
                    >
                      <Send className="w-3.5 h-3.5" />
                      <span>{reminderSending ? 'Generating...' : 'Generate & Dispatch Notice'}</span>
                    </button>
                  </div>
                </form>
              )}
            </div>
          </div>
        </ModalPortal>
      )}

      {/* IN-APP CONFIRMATION & REASON DIALOG (Replaces window.confirm / window.prompt) */}
      {confirmAction && (
        <ModalPortal onEscape={() => setConfirmAction(null)}>
          <div className="fixed inset-0 z-[9999] bg-slate-950/60 backdrop-blur-xs flex items-center justify-center p-3 overflow-y-auto">
            <div
              className="bg-white rounded-2xl max-w-md w-full p-5 shadow-2xl border border-slate-200 space-y-4 my-auto"
              role="dialog"
              aria-modal="true"
              aria-label={confirmAction.title}
            >
              <div className="flex items-center justify-between border-b border-slate-200 pb-3">
                <h3 className="font-bold text-slate-900 text-base">{confirmAction.title}</h3>
                <button
                  type="button"
                  onClick={() => setConfirmAction(null)}
                  className="text-slate-400 hover:text-slate-700 cursor-pointer"
                >
                  <X className="w-5 h-5" />
                </button>
              </div>
              <p className="text-xs text-slate-600 leading-relaxed">{confirmAction.message}</p>
              <form onSubmit={executeConfirmDialog} className="space-y-3">
                {confirmAction.requireReason && (
                  <div>
                    <label className="block text-xs font-semibold text-slate-700 mb-1">
                      Reason for Audit Trail *
                    </label>
                    <input
                      type="text"
                      required
                      value={confirmReason}
                      onChange={(e) => setConfirmReason(e.target.value)}
                      placeholder={confirmAction.reasonPlaceholder || 'Enter reason...'}
                      className="w-full px-3 py-2 bg-white border border-slate-300 rounded-lg text-xs"
                      autoFocus
                    />
                  </div>
                )}
                <div className="flex justify-end gap-2 pt-2 border-t border-slate-100">
                  <button
                    type="button"
                    onClick={() => setConfirmAction(null)}
                    className="px-4 py-2 bg-slate-100 hover:bg-slate-200 text-slate-700 font-semibold rounded-lg text-xs cursor-pointer"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={actionLoading}
                    className={`px-5 py-2 text-white font-semibold rounded-lg text-xs cursor-pointer disabled:opacity-50 ${
                      confirmAction.tone === 'danger'
                        ? 'bg-rose-600 hover:bg-rose-700'
                        : 'bg-emerald-600 hover:bg-emerald-700'
                    }`}
                  >
                    {actionLoading ? 'Processing...' : confirmAction.confirmLabel}
                  </button>
                </div>
              </form>
            </div>
          </div>
        </ModalPortal>
      )}

      {/* Official Printable Receipt Modal */}
      <PrintableReceiptModal
        receipt={selectedReceipt}
        isOpen={isReceiptModalOpen}
        onClose={() => setIsReceiptModalOpen(false)}
      />

      {/* Printable Invoice Modal */}
      <PrintableInvoiceModal
        isOpen={isPrintModalOpen}
        onClose={() => setIsPrintModalOpen(false)}
        invoice={selectedInvoice}
        currentSchool={currentSchool}
      />
    </div>
  );
};
