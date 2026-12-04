import { useState, useEffect, useRef, useMemo } from 'react'
import { useTranslation } from 'react-i18next'
import { motion } from 'framer-motion'
import {FileText, ShoppingCart, Receipt, Plus, Search, CheckCircle, Clock, AlertCircle, DollarSign, TrendingUp, Package, RotateCcw, LayoutTemplate, LayoutList, LayoutGrid, ChevronRight, ArrowRight, X, Store, ShoppingBag, Ban, ChevronDown, ChevronUp, Banknote, QrCode, Printer, Trash2, Pencil, AlertTriangle, Check, Layers} from 'lucide-react'
import { useAuth } from '../contexts/AuthContext'
import api from '../services/api'
import posService, { shiftErrorCode, openBillNumbers, expectedShiftCash } from '../services/pos.service'
import salesService, { canManageCollections, CN_REASON_CODES, cnReasonLabel, type Customer, type Product } from '../services/sales.service'
import { printBill } from '../utils/printBill'
import { getCachedCompanySettings } from '../services/companySettings.service'
import bankAccountsService, { getCachedDefaultBankAccount } from '../services/bankAccounts.service'
import { normalizeUnit, unitLabelTh } from '../utils/unitNormalize'
import toast from 'react-hot-toast'
import { useApprovalGate } from '../components/common/ApprovalGate'
import { useModalClose } from '../hooks/useModalClose'
import { useOpenFromSearch } from '../hooks/useOpenFromSearch'
import { FilterBar, FilterSearch, FilterChips, StatusChips, SortLabel, sortRows, type SortState } from '../components/common/FilterBar'
import { SourceDocModal } from '../components/accounting/SourceDocModal'
import { RowMenu, StagePips, NextStepCell, type StageView, type NextStep } from '../components/common/DocRow'
import { DocModal, DocBand, StatusFlow, DocSection, FieldGrid, ItemsTable, TotalsBox, LockedNote, btnPrimary, btnSecondary, btnDanger, btnClose, type DocItemRow } from '../components/common/DocModal'
import { UnitPicker } from '../components/common/UnitPicker'
import { VatModeSelector, VatModeField } from '../components/common/VatModeSelector'
import { PaymentAttachments } from '../components/common/PaymentAttachments'
import { unitLabel } from '../hooks/useUnits'
import { timeAgo } from '../utils/timeAgo'
import { calcVat, calcDocTotals, type VatMode, vatModeOf, vatModeToFields, defaultVatMode, vatModeWarning, VAT_MODE_LABEL } from '../utils/vat'
import { priceForSaleUnit, applyRepricedRow } from '../utils/salePrice'
import { ProduceShortfallDialog } from '../components/sales/ProduceShortfallDialog'
import { SearchableDropdown } from '../components/common/SearchableDropdown'
import { CreateOrConfirmDOModal } from '../components/sales/CreateOrConfirmDOModal'
import { AdvancePaymentModal, ExcessAdvanceSettlementFields } from '../components/sales/AdvancePaymentModal'
import { ConfirmedSOEditModal } from '../components/sales/ConfirmedSOEditModal'
import { DraftInvoicePreviewModal } from '../components/sales/DraftInvoicePreviewModal'
import type { AdvanceReceiptRow, AdvanceApplicationSummary, ExcessAdvanceAction } from '../types/salesPhase2'

// Types
// รายการเดียวในฟีด "ความเคลื่อนไหวล่าสุด" — มาจากคิวรี UNION ฝั่ง backend
// amount เป็น null ได้ (ใบส่งของไม่มียอดเงินของตัวเอง)
// open_id = เอกสารที่เปิดเมื่อคลิก — ใบเสร็จไม่มีหน้าของตัวเอง จึงชี้กลับไปที่ใบแจ้งหนี้
interface SalesActivity {
  kind: 'QT' | 'SO' | 'DO' | 'INV' | 'RC' | 'CN'
  id: string
  doc: string
  party: string | null
  amount: number | null
  status: string
  updated_at: string
  open_id: string
}

interface SalesSummary {
  recentActivity?: SalesActivity[]
  salesOrders: {
    total: number
    draft: number
    processing: number
    partial: number
    completed: number
    totalSales: number
  }
  invoices: {
    total: number
    unpaid: number
    partial: number
    paid: number
    totalInvoiced: number
    outstanding: number
  }
  receipts: {
    todayReceived: number
  }
  creditNotes: {
    total: number
    totalAmount: number
  }
  backorders: {
    pending: number
  }
}

interface Quotation {
  id: string
  quotation_number: string
  customer_name: string
  customer_code: string
  quotation_date: string
  expiry_date: string
  due_date?: string | null
  total_amount: number
  status: string
  item_count: number
}

interface SalesOrder {
  id: string
  so_number: string
  customer_name: string
  customer_code: string
  quotation_number?: string
  order_date: string
  delivery_date: string
  due_date?: string | null
  customer_po_number?: string | null
  total_amount: number
  status: string
  payment_status: string
  item_count: number
  pending_qty?: number
}

interface Invoice {
  id: string
  invoice_number: string
  customer_name: string
  customer_code: string
  customer_tax_id?: string
  customer_address?: string
  so_number: string
  customer_po_number?: string | null
  invoice_date: string
  due_date?: string | null
  total_amount: number
  tax_amount?: number
  balance_amount: number
  status: string
  payment_status: string
}

interface CreditNote {
  id: string
  cn_number: string
  customer_name: string
  customer_code: string
  invoice_number: string
  /** ใบลดหนี้ของใบรับเงินมัดจำ — ไม่มี invoice_number แต่มี advance_number แทน */
  advance_receipt_id?: string | null
  advance_number?: string | null
  credit_date: string
  total_amount: number
  reason: string
  reason_code?: string
  original_invoice_date?: string
  original_value?: number
  correct_value?: number
  difference?: number
  vat?: number
  status: string
}

interface Backorder {
  id: string
  bo_number: string
  customer_name: string
  customer_code: string
  so_number: string
  original_do?: string
  status: string
}

interface DeliveryOrder {
  id: string
  do_number: string
  customer_name: string
  customer_code: string
  so_number: string
  customer_po_number?: string | null
  delivery_date: string
  status: string
  driver_name?: string
  vehicle_plate?: string
}

interface QuotationTemplate {
  id: string
  name: string
  description: string
  item_count: number
  is_default: number
  expiration_days: number
}

interface POSPendingBill {
  id: string
  bill_number: string
  display_name: string
  total_amount: number
  closed_at: string
  payment_method: string
}

interface POSShift {
  id: string
  shift_number: string
  status: 'OPEN' | 'CLOSED'
  opened_at: string
  closed_at?: string
  opening_cash: number
  closing_cash_counted?: number
  expected_cash?: number
  cash_difference?: number
  total_revenue: number
  cash_revenue: number
  bank_revenue: number
  bill_count: number
  opened_by_name?: string
  closed_by_name?: string
  notes?: string
  live?: {
    bill_count: number
    total_revenue: number
    cash_revenue: number
    bank_revenue: number
    cash_in?: number
    paid_out?: number
  }
}

interface POSDailySales {
  id: string
  summary_number: string
  sales_date: string
  total_revenue: number
  total_tax: number
  total_service_charge: number
  total_discount: number
  estimated_cogs: number
  net_profit: number
  cash_amount: number
  bank_amount: number
  other_amount: number
  bill_count: number
  notes?: string
  closed_by_name?: string
  created_at: string
}

// ─── UI helpers ───────────────────────────────────────────────────────────────
// ป้าย ปลายทาง และ endpoint ของแต่ละชนิดเอกสารในฟีดความเคลื่อนไหว
// คู่ขนานกับ ACTIVITY_TARGET ของฝั่งจัดซื้อ ให้ทั้งสองโมดูลอ่านเหมือนกัน
const ACTIVITY_TARGET: Record<string, { tab: string; path: string; labelKey: string; tone: string }> = {
  QT:  { tab: 'quotations',      path: 'quotations',      labelKey: 'sales.docType.quotation',     tone: 'bg-[var(--info-soft)] text-info border-info/30' },
  SO:  { tab: 'orders',          path: 'sales-orders',    labelKey: 'sales.docType.salesOrder',    tone: 'bg-purple-500/10 text-purple-500 border-purple-500/30' },
  DO:  { tab: 'delivery-orders', path: 'delivery-orders', labelKey: 'sales.docType.deliveryOrder', tone: 'bg-[var(--success-soft)] text-success border-success/30' },
  INV: { tab: 'invoices',        path: 'invoices',        labelKey: 'sales.docType.invoice',       tone: 'bg-[var(--warning-soft)] text-warning border-warning/30' },
  RC:  { tab: 'invoices',        path: 'invoices',        labelKey: 'sales.docType.receipt',       tone: 'bg-phopy-indigo/10 text-[var(--primary)] border-phopy-indigo/30' },
  CN:  { tab: 'credit-notes',    path: 'credit-notes',    labelKey: 'sales.docType.creditNote',    tone: 'bg-[var(--danger-soft)] text-danger border-danger/30' },
}

const STATUS_CONFIG: Record<string, { labelKey: string; bg: string; text: string }> = {
  DRAFT:      { labelKey: 'sales.status.draft',        bg: 'bg-gray-500/15',    text: 'text-[var(--fg-2)]' },
  SENT:       { labelKey: 'sales.status.sent',         bg: 'bg-blue-500/15',    text: 'text-blue-300' },
  ACCEPTED:   { labelKey: 'sales.status.approved',     bg: 'bg-[var(--success-soft)]',   text: 'text-green-300' },
  REJECTED:   { labelKey: 'sales.status.rejected',     bg: 'bg-[var(--danger-soft)]',     text: 'text-red-300' },
  EXPIRED:    { labelKey: 'sales.status.expired',      bg: 'bg-gray-500/15',    text: 'text-[var(--fg-3)]' },
  CANCELLED:  { labelKey: 'sales.status.cancelled',    bg: 'bg-[var(--danger-soft)]',     text: 'text-red-300' },
  CONFIRMED:  { labelKey: 'sales.status.confirmedReserved', bg: 'bg-cyan-500/15',    text: 'text-cyan-300' },
  PROCESSING: { labelKey: 'sales.status.processing',   bg: 'bg-yellow-500/15',  text: 'text-yellow-300' },
  READY:      { labelKey: 'sales.status.readyToShip',  bg: 'bg-purple-500/15',  text: 'text-purple-300' },
  SHIPPED:    { labelKey: 'sales.status.shipped',      bg: 'bg-blue-500/15',    text: 'text-blue-300' },
  DELIVERED:  { labelKey: 'sales.status.delivered',    bg: 'bg-indigo-500/15',  text: 'text-indigo-300' },
  COMPLETED:  { labelKey: 'sales.status.completed',    bg: 'bg-green-600/15',   text: 'text-green-300' },
  PARTIAL:    { labelKey: 'sales.status.partialShipped', bg: 'bg-orange-500/15',  text: 'text-orange-300' },
  ISSUED:     { labelKey: 'sales.status.invoiced',     bg: 'bg-blue-500/15',    text: 'text-blue-300' },
  PAID:       { labelKey: 'sales.status.paid',         bg: 'bg-[var(--success-soft)]',   text: 'text-green-300' },
  UNPAID:     { labelKey: 'sales.status.unpaid',       bg: 'bg-[var(--danger-soft)]',     text: 'text-red-300' },
  OVERDUE:    { labelKey: 'sales.status.overdue',      bg: 'bg-red-600/15',     text: 'text-danger' },
  PENDING:    { labelKey: 'sales.status.pending',      bg: 'bg-yellow-500/15',  text: 'text-yellow-300' },
  PARTIAL_PAID: { labelKey: 'sales.status.partialPaid', bg: 'bg-orange-500/15', text: 'text-orange-300' },
  PENDING_APPROVAL: { labelKey: 'sales.status.pendingApproval', bg: 'bg-amber-500/20', text: 'text-amber-400' },
}

const STATUS_ORDER = Object.keys(STATUS_CONFIG)
// สถานะหลักของแต่ละแท็บ — ชิปโชว์เสมอแม้ยังไม่มีเอกสาร
const TAB_STATUSES: Record<string, string[]> = {
  quotations: ['DRAFT', 'SENT', 'ACCEPTED', 'REJECTED', 'EXPIRED', 'CANCELLED'],
  orders: ['DRAFT', 'CONFIRMED', 'PROCESSING', 'READY', 'PARTIAL', 'DELIVERED', 'COMPLETED', 'CANCELLED'],
  'delivery-orders': ['DRAFT', 'READY', 'SHIPPED', 'DELIVERED', 'CANCELLED'],
  invoices: ['ISSUED', 'PARTIAL', 'PAID', 'OVERDUE', 'CANCELLED'],
}

/** แก้ไขวันครบกำหนดชำระแบบอินไลน์ในโมดัลรายละเอียด SO / INV */
function DueDateEditor({
  dueDate, canEdit, disabled, isOverdue, onSave,
}: {
  dueDate?: string | null
  canEdit: boolean
  disabled?: boolean
  isOverdue?: boolean
  onSave: (val: string | null) => Promise<void>
}) {
  const { t } = useTranslation()
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(() => (dueDate ? String(dueDate).split('T')[0] : ''))
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    if (!editing) setDraft(dueDate ? String(dueDate).split('T')[0] : '')
  }, [dueDate, editing])

  if (!editing) {
    return (
      <span className="inline-flex items-center gap-1.5 flex-wrap">
        <span className={isOverdue ? 'text-danger font-medium' : undefined}>
          {dueDate ? new Date(dueDate).toLocaleDateString('th-TH') : '-'}
        </span>
        {canEdit && !disabled && (
          <button
            type="button"
            onClick={() => setEditing(true)}
            aria-label={t('sales.common.editDueDate')}
            title={t('sales.common.editDueDate')}
            className="p-1 rounded hover:bg-[var(--surface-2)] text-[var(--fg-3)] hover:text-[var(--primary)] transition-colors"
          >
            <Pencil className="w-3.5 h-3.5" />
          </button>
        )}
      </span>
    )
  }

  const handleSave = async () => {
    setSaving(true)
    try {
      await onSave(draft || null)
      setEditing(false)
    } catch { /* onSave แจ้ง toast แล้ว */ } finally {
      setSaving(false)
    }
  }

  return (
    <span className="inline-flex items-center gap-1.5 flex-wrap">
      <input
        type="date"
        value={draft}
        onChange={e => setDraft(e.target.value)}
        aria-label={t('sales.common.dueDatePayment')}
        className="bg-[var(--bg)] border border-[var(--border)] rounded-lg px-2 py-1 text-xs text-[var(--fg-1)] focus:outline-none focus:border-phopy-indigo"
      />
      <button
        type="button"
        onClick={handleSave}
        disabled={saving}
        className="px-2.5 py-1 rounded-lg bg-phopy-indigo text-white text-xs font-medium hover:bg-phopy-indigo/80 disabled:opacity-50"
      >
        {saving ? '...' : t('sales.common.save')}
      </button>
      <button
        type="button"
        onClick={() => { setEditing(false); setDraft(dueDate ? String(dueDate).split('T')[0] : '') }}
        disabled={saving}
        className="px-2 py-1 rounded-lg border border-[var(--border)] text-xs text-[var(--fg-3)] hover:text-[var(--fg-1)]"
      >
        {t('sales.common.cancel')}
      </button>
    </span>
  )
}

/** วันนี้ตามเวลาเครื่อง (YYYY-MM-DD) — เทียบวันหมดอายุ/วันส่งแบบรายวัน ไม่ใช่รายมิลลิวินาที */
const todayStr = () => new Date().toLocaleDateString('sv-SE')

/** อัตรา VAT ที่กิจการตั้งไว้ (Settings > บิล/VAT) — backend รับแค่ 0 หรือค่านี้ */
const tenantVatRate = () => {
  const r = Number(getCachedCompanySettings()?.pos_vat_rate)
  return Number.isFinite(r) && r > 0 ? r : undefined
}

const StatusBadge = ({ status, payment }: { status: string; payment?: boolean }) => {
  const { t } = useTranslation()
  const cfg = (payment && status === 'PARTIAL' ? STATUS_CONFIG.PARTIAL_PAID : STATUS_CONFIG[status]) || { labelKey: status, bg: 'bg-gray-500/15', text: 'text-[var(--fg-3)]' }
  return (
    <span className={`inline-flex items-center px-2.5 py-0.5 rounded-full text-xs font-medium ${cfg.bg} ${cfg.text}`}>
      {t(cfg.labelKey as any)}
    </span>
  )
}

function ModalShell({ title, icon: Icon, iconColor = 'text-[var(--primary)]', onClose, children, footer }: {
  title: string; icon: any; iconColor?: string; onClose: () => void; children: React.ReactNode; footer: React.ReactNode
}) {
  useModalClose(onClose)
  return (
  <div className="fixed inset-0 bg-[var(--fg-1)]/70 backdrop-blur-sm z-50 flex items-center justify-center p-4" onClick={onClose}>
    <motion.div initial={{ scale: 0.95, opacity: 0 }} animate={{ scale: 1, opacity: 1 }}
      onClick={e => e.stopPropagation()}
      className="bg-[var(--surface)] border border-[var(--border)] rounded-2xl w-full max-w-md flex flex-col" style={{ maxHeight: 'calc(100vh - 2rem)' }}>
      <div className="p-5 border-b border-[var(--border)] flex justify-between items-center shrink-0">
        <h2 className="text-lg font-bold text-[var(--fg-1)] flex items-center gap-2">
          <Icon className={`w-5 h-5 ${iconColor}`} /> {title}
        </h2>
        <button onClick={onClose} className="p-1.5 rounded-lg hover:bg-[var(--bg)] text-[var(--fg-3)] hover:text-[var(--fg-1)]">
          <X className="w-4 h-4" />
        </button>
      </div>
      <div className="overflow-y-auto modal-scroll p-5 space-y-4">{children}</div>
      <div className="p-5 border-t border-[var(--border)] flex flex-wrap gap-3 shrink-0">{footer}</div>
    </motion.div>
  </div>
  )
}

const Field = ({ label, children }: { label: string; children: React.ReactNode }) => (
  <div>
    <label className="block text-sm text-[var(--fg-3)] mb-1.5">{label}</label>
    {children}
  </div>
)

// ── Reusable Journal Preview (outside main component) ────────────────────────
const JournalPreview = ({ entries }: { entries: { dr?: boolean; account: string; label: string; amount?: number }[] }) => {
  const { t } = useTranslation()
  return (
  <div className="p-3 bg-yellow-500/5 border border-yellow-500/20 rounded-xl space-y-1">
    <p className="text-xs text-warning font-medium mb-2">{t('sales.journal.title')}</p>
    {entries.map((e, i) => (
      <div key={i} className={`flex items-center gap-2 text-xs ${e.dr ? '' : 'pl-6'}`}>
        <span className={`font-mono w-14 shrink-0 ${e.dr ? 'text-blue-400' : 'text-danger'}`}>{e.dr ? t('sales.journal.debit') : t('sales.journal.credit')}</span>
        <span className="text-[var(--fg-2)] flex-1">{e.account}</span>
        <span className="text-[var(--fg-3)]">{e.label}</span>
        {e.amount !== undefined && <span className="text-[var(--fg-1)] font-medium">฿{(e.amount).toLocaleString('th-TH')}</span>}
      </div>
    ))}
  </div>
  )
}

// ── POS components (outside main component to avoid remounting on state changes) ──
const fmt = (n: number) => `฿${(n || 0).toLocaleString('th-TH', { minimumFractionDigits: 2 })}`
const fmtDT = (s: string) => new Date(s).toLocaleString('th-TH', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })

const PendingBillsPanel = ({ bills, onVoid }: { bills: POSPendingBill[]; onVoid: (b: POSPendingBill) => void }) => {
  const { t } = useTranslation()
  const [expanded, setExpanded] = useState(false)
  return (
    <div className="bg-[var(--surface)] border border-[var(--border)] rounded-xl overflow-hidden">
      <button onClick={() => setExpanded(!expanded)}
        className="w-full px-5 py-3 flex items-center justify-between hover:bg-[var(--bg)]/30">
        <div className="flex items-center gap-2">
          <Receipt className="w-4 h-4 text-[var(--primary)]" />
          <span className="text-sm font-medium text-[var(--fg-1)]">{t('sales.pos.billsInShift')}</span>
          <span className="text-xs text-[var(--fg-4)]">{t('sales.common.billCount', { count: bills.length })}</span>
        </div>
        <div className="flex items-center gap-3">
          <span className="text-sm font-semibold text-[var(--primary)]">
            {fmt(bills.reduce((s, b) => s + b.total_amount, 0))}
          </span>
          {expanded ? <ChevronUp className="w-4 h-4 text-[var(--fg-4)]" /> : <ChevronDown className="w-4 h-4 text-[var(--fg-4)]" />}
        </div>
      </button>
      {expanded && (
        <div className="divide-y divide-[var(--border)]/50">
          {bills.map(bill => (
            <div key={bill.id} className="px-5 py-3 flex items-center justify-between bg-[var(--bg)]/20">
              <div>
                <div className="flex items-center gap-2">
                  {bill.payment_method === 'CASH'
                    ? <Banknote className="w-3 h-3 text-warning" />
                    : <QrCode className="w-3 h-3 text-blue-400" />}
                  <span className="text-sm text-[var(--fg-1)]">{bill.bill_number}</span>
                </div>
                <p className="text-xs text-[var(--fg-4)] mt-0.5">
                  {bill.display_name} · {fmtDT(bill.closed_at)}
                </p>
              </div>
              <div className="flex items-center gap-3">
                <span className="text-sm font-medium text-[var(--fg-1)]">{fmt(bill.total_amount)}</span>
                <button onClick={() => onVoid(bill)}
                  className="flex items-center gap-1 px-2 py-1 rounded-lg text-xs text-danger border border-danger/30 hover:bg-[var(--danger-soft)]">
                  <Ban className="w-3 h-3" /> {t('sales.common.cancel')}
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

const OpenShiftModal = ({ onClose, onOpened }: { onClose: () => void; onOpened?: () => void }) => {
  const { t } = useTranslation()
  const [openingCash, setOpeningCash] = useState('0')
  const [lastClosedShift, setLastClosedShift] = useState<{ shift_number: string; closing_cash_counted: number } | null>(null)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    posService.getLastClosedShift().then((res: any) => {
      if (res.success && res.data) {
        setLastClosedShift(res.data)
        if (res.suggested_opening_cash !== undefined && res.suggested_opening_cash > 0) {
          setOpeningCash(res.suggested_opening_cash.toString())
        }
      }
    }).catch(() => {})
  }, [])

  const handleOpen = async () => {
    const opening = openingCash.trim() === '' ? NaN : Number(openingCash)
    if (!Number.isFinite(opening) || opening < 0) {
      toast.error(t('sales.validation.cashAmount', { defaultValue: 'กรุณากรอกยอดเงินสดเป็นตัวเลขตั้งแต่ 0 ขึ้นไป' }))
      return
    }
    setSaving(true)
    try {
      const { data } = await api.post('/sales/pos-shifts/open', { opening_cash: opening })
      if (data.success) {
        toast.success(t('sales.toast.shiftOpened', { number: data.data.shift_number }))
        onOpened?.()
        onClose()
      }
    } catch (e: any) { toast.error(e.response?.data?.message || t('sales.error.openShiftFailed')) }
    finally { setSaving(false) }
  }
  return (
    <ModalShell title={t('sales.actions.openShift')} icon={ShoppingBag} onClose={onClose}
      footer={
        <>
          <button onClick={onClose} className="px-4 py-2 text-[var(--fg-3)] hover:text-[var(--fg-1)] text-sm">{t('sales.common.cancel')}</button>
          <button onClick={handleOpen} disabled={saving}
            className="flex-1 flex items-center justify-center gap-2 py-2.5 bg-phopy-indigo text-white font-semibold rounded-lg hover:bg-phopy-indigo/80 disabled:opacity-50">
            {saving ? <div className="w-4 h-4 border-2 border-current border-t-transparent rounded-full animate-spin" /> : <CheckCircle className="w-4 h-4" />}
            {t('sales.pos.startShift')}
          </button>
        </>
      }>
      <div className="p-4 bg-blue-500/10 border border-info/30 rounded-lg">
        <p className="text-sm text-blue-400">{t('sales.pos.openShiftHint')}</p>
      </div>
      <Field label={t('sales.pos.cashInDrawerStart')}>
        <div className="relative">
          <span className="absolute left-3 top-1/2 -translate-y-1/2 text-[var(--fg-3)] text-sm">฿</span>
          <input type="number" value={openingCash}
            onChange={e => setOpeningCash(e.target.value)}
            onFocus={e => e.target.select()}
            className="w-full pl-8 pr-3 py-3 bg-[var(--bg)] border border-[var(--border)] rounded-lg text-[var(--fg-1)] text-xl font-bold focus:outline-none focus:border-phopy-indigo" />
        </div>
        {lastClosedShift && (lastClosedShift.closing_cash_counted ?? 0) > 0 && (
          <div className="mt-2 text-xs text-[var(--fg-3)] bg-[var(--bg)] p-2.5 rounded-lg border border-[var(--border)] flex items-center justify-between">
            <span>{t('sales.pos.previousShiftRemaining', { shift: lastClosedShift.shift_number })}:</span>
            <span className="font-semibold text-success">{fmt(lastClosedShift.closing_cash_counted)}</span>
          </div>
        )}
      </Field>
    </ModalShell>
  )
}

const CloseShiftModal = ({ shift, onClose, onClosed }: { shift: POSShift; onClose: () => void; onClosed?: () => void }) => {
  const { t } = useTranslation()
  useModalClose(onClose)
  // snapshot ที่ส่งมากับ prop เก่าได้ (โหลดตอนเปิดแท็บ) — ดึงกะปัจจุบันใหม่ทุกครั้งที่เปิดโมดัล แล้วคิดยอดจากข้อมูลสดนี้เท่านั้น
  const [fresh, setFresh] = useState<POSShift | null>(null)
  const [freshError, setFreshError] = useState(false)
  const [reloadKey, setReloadKey] = useState(0)
  const cur = fresh
  const live = cur?.live
  const cashRevenue = live?.cash_revenue || 0
  const cashIn = live?.cash_in || 0
  const paidOut = live?.paid_out || 0
  const expectedCash = expectedShiftCash(cur)
  // null = ผู้ใช้ยังไม่ได้พิมพ์ → ใช้ยอดที่ควรมีเป็นค่าเริ่มต้น
  const [closingCashInput, setClosingCash] = useState<string | null>(null)
  const closingCash = closingCashInput ?? expectedCash.toFixed(2)
  const [notes, setNotes] = useState('')
  const [saving, setSaving] = useState(false)
  const [openBillsError, setOpenBillsError] = useState<{ message: string; bills: string[] } | null>(null)
  const [movements, setMovements] = useState<Array<{ id: string; type: 'PAID_OUT' | 'CASH_IN'; amount: number; reason?: string; created_at: string }>>([])
  const [expenses, setExpenses] = useState<Array<{ id: string; reason: string; amount: string }>>([])

  const totalNewExpenses = expenses.reduce((sum, item) => sum + (parseFloat(item.amount) || 0), 0)
  const adjustedExpectedCash = Math.round((expectedCash - totalNewExpenses) * 100) / 100
  const closingValue = closingCash.trim() === '' ? NaN : Number(closingCash)
  const diff = (Number.isFinite(closingValue) ? closingValue : 0) - adjustedExpectedCash

  useEffect(() => {
    let alive = true
    setFreshError(false)
    api.get('/sales/pos-shifts/current')
      .then(({ data }) => {
        if (!alive) return
        if (data.success && data.data && data.data.id === shift.id) setFresh(data.data)
        else setFreshError(true)
      })
      .catch(() => { if (alive) setFreshError(true) })
    return () => { alive = false }
  }, [shift.id, reloadKey])

  useEffect(() => {
    api.get(`/sales/pos-shifts/${shift.id}/cash-movements`)
      .then(({ data }) => { if (data.success) setMovements(data.data) })
      .catch(() => {})
  }, [shift.id])

  const handleClose = async () => {
    if (!cur) return
    if (!Number.isFinite(closingValue) || closingValue < 0) {
      toast.error(t('sales.validation.cashAmount', { defaultValue: 'กรุณากรอกยอดเงินสดเป็นตัวเลขตั้งแต่ 0 ขึ้นไป' }))
      return
    }
    setSaving(true)
    try {
      const validExpenses = expenses
        .filter(e => (parseFloat(e.amount) || 0) > 0 && e.reason.trim())
        .map(e => ({ reason: e.reason.trim(), amount: parseFloat(e.amount) || 0 }))

      const { data } = await api.post(`/sales/pos-shifts/${shift.id}/close`, {
        closing_cash_counted: closingValue,
        notes,
        cash_expenses: validExpenses.length > 0 ? validExpenses : undefined
      })
      if (data.success) {
        toast.success(t('sales.toast.shiftClosed'))
        onClosed?.()
        onClose()
      }
    } catch (e: any) {
      const message = e.response?.data?.message || t('sales.error.closeShiftFailed')
      // ยังมีบิลค้างชำระ → ค้างโมดัลไว้ พร้อมบอกเลขบิลที่ต้องจัดการก่อน
      if (shiftErrorCode(e) === 'SHIFT_HAS_OPEN_BILLS') setOpenBillsError({ message, bills: openBillNumbers(e) })
      toast.error(message)
    }
    finally { setSaving(false) }
  }
  return (
    <div className="fixed inset-0 bg-[var(--fg-1)]/70 backdrop-blur-sm z-50 flex items-center justify-center p-4">
      <motion.div initial={{ scale: 0.95, opacity: 0 }} animate={{ scale: 1, opacity: 1 }}
        className="bg-[var(--surface)] border border-[var(--border)] rounded-2xl w-full max-w-sm flex flex-col" style={{ maxHeight: 'calc(100vh - 2rem)' }}>
        <div className="p-5 border-b border-[var(--border)] flex justify-between items-center shrink-0">
          <h2 className="text-lg font-bold text-[var(--fg-1)] flex items-center gap-2">
            <X className="w-5 h-5 text-danger" /> {t('sales.actions.closeShift')} — {shift.shift_number}
          </h2>
          <button onClick={onClose} className="p-1.5 rounded-lg hover:bg-[var(--bg)] text-[var(--fg-3)] hover:text-[var(--fg-1)]"><X className="w-4 h-4" /></button>
        </div>
        <div className="overflow-y-auto p-5 space-y-4">
          {!cur ? (
            <div className="py-10 flex flex-col items-center gap-3 text-sm text-[var(--fg-3)]">
              {freshError ? (
                <>
                  <p className="text-danger">{t('sales.pos.loadShiftFailed', { defaultValue: 'โหลดยอดกะล่าสุดไม่สำเร็จ' })}</p>
                  <button onClick={() => setReloadKey(k => k + 1)} className="px-3 py-1.5 rounded-lg border border-[var(--border)] hover:bg-[var(--bg)]">{t('common.retry', { defaultValue: 'ลองใหม่' })}</button>
                </>
              ) : (
                <>
                  <div className="w-6 h-6 border-2 border-current border-t-transparent rounded-full animate-spin" />
                  <p>{t('sales.pos.loadingShift', { defaultValue: 'กำลังโหลดยอดกะล่าสุด...' })}</p>
                </>
              )}
            </div>
          ) : (<>
          {openBillsError && (
            <div className="p-3 rounded-lg bg-[var(--danger-soft)] border border-danger/30 text-sm text-danger">
              <p className="font-semibold">{openBillsError.message}</p>
              {openBillsError.bills.length > 0 && <p className="text-xs mt-1">{t('sales.pos.openBillsList', { bills: openBillsError.bills.join(', ') })}</p>}
            </div>
          )}
          <div className="grid grid-cols-3 gap-2">
            <div className="bg-[var(--bg)] rounded-lg p-3 text-center">
              <p className="text-xs text-[var(--fg-4)] mb-1">{t('sales.common.total')}</p>
              <p className="text-base font-bold text-[var(--primary)]">{fmt(live?.total_revenue || 0)}</p>
            </div>
            <div className="bg-[var(--bg)] rounded-lg p-3 text-center">
              <p className="text-xs text-[var(--fg-4)] mb-1">{t('sales.pos.cash')}</p>
              <p className="text-base font-bold text-warning">{fmt(cashRevenue)}</p>
            </div>
            <div className="bg-[var(--bg)] rounded-lg p-3 text-center">
              <p className="text-xs text-[var(--fg-4)] mb-1">{t('sales.pos.qrTransfer')}</p>
              <p className="text-base font-bold text-blue-400">{fmt(live?.bank_revenue || 0)}</p>
            </div>
          </div>
          <div className="p-4 bg-[var(--bg)] rounded-lg space-y-1 text-sm">
            <div className="flex justify-between text-[var(--fg-3)]">
              <span>{t('sales.pos.openingCash')}</span><span>{fmt(cur.opening_cash)}</span>
            </div>
            <div className="flex justify-between text-[var(--fg-3)]">
              <span>{t('sales.pos.cashSales')}</span><span>{fmt(cashRevenue)}</span>
            </div>
            {cashIn > 0 && (
              <div className="flex justify-between text-success">
                <span>+ {t('sales.pos.cashIn')}</span><span>{fmt(cashIn)}</span>
              </div>
            )}
            {paidOut > 0 && (
              <div className="flex justify-between text-danger">
                <span>− {t('sales.pos.paidOut')}</span><span>{fmt(paidOut)}</span>
              </div>
            )}
            {totalNewExpenses > 0 && (
              <div className="flex justify-between text-danger font-medium">
                <span>− {t('sales.pos.cashExpensesBeforeClose')} ({expenses.filter(e => (parseFloat(e.amount) || 0) > 0).length})</span>
                <span>−{fmt(totalNewExpenses)}</span>
              </div>
            )}
            <div className="flex justify-between font-semibold text-[var(--fg-1)] border-t border-[var(--border)] pt-2 mt-2">
              <span>{t('sales.pos.expectedCash')}</span><span>{fmt(adjustedExpectedCash)}</span>
            </div>
          </div>
          {movements.length > 0 && (
            <div className="p-3 bg-[var(--bg)] rounded-lg">
              <p className="text-xs font-medium text-[var(--fg-3)] mb-2">{t('sales.pos.cashMovementsInShift')}</p>
              <div className="space-y-1.5">
                {movements.map(m => (
                  <div key={m.id} className="flex justify-between items-center text-xs">
                    <span className={m.type === 'CASH_IN' ? 'text-success' : 'text-danger'}>
                      {m.type === 'CASH_IN' ? '+' : '−'} {m.reason || (m.type === 'CASH_IN' ? t('sales.pos.cashIn') : t('sales.pos.paidOut'))}
                    </span>
                    <span className="text-[var(--fg-2)]">{fmt(m.amount)}</span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* รายการใช้เงินสด / นำเงินออกจากเก๊ะก่อนปิดกะ */}
          <div className="border border-[var(--border)] rounded-xl p-3 bg-[var(--bg)]">
            <div className="flex items-center justify-between mb-2">
              <span className="text-xs font-semibold text-[var(--fg-2)] flex items-center gap-1.5">
                <Receipt className="w-3.5 h-3.5 text-warning" />
                {t('sales.pos.cashExpenses')} ({expenses.length})
              </span>
              <button
                type="button"
                onClick={() => setExpenses(prev => [...prev, { id: Date.now().toString(), reason: '', amount: '' }])}
                className="px-2.5 py-1 text-xs font-medium rounded-md bg-phopy-indigo/10 text-phopy-indigo hover:bg-phopy-indigo/20 flex items-center gap-1 border border-phopy-indigo/30 transition-colors"
              >
                <Plus className="w-3 h-3" /> {t('sales.pos.addCashExpense')}
              </button>
            </div>

            {diff < -0.01 && expenses.length === 0 && (
              <div className="mb-2 p-2 rounded-lg bg-danger/10 border border-danger/20 text-xs text-danger flex items-start gap-1.5">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                <span>{t('sales.pos.cashDiscrepancyHint', { amount: fmt(Math.abs(diff)) })}</span>
              </div>
            )}

            {expenses.length === 0 ? (
              <p className="text-xs text-[var(--fg-4)] py-1 italic text-center">{t('sales.pos.noExpensesAdded')}</p>
            ) : (
              <div className="space-y-2 mt-2 max-h-44 overflow-y-auto pr-1">
                {expenses.map((exp, idx) => (
                  <div key={exp.id} className="flex items-center gap-2 bg-[var(--surface)] p-2 rounded-lg border border-[var(--border)]">
                    <span className="text-xs text-[var(--fg-4)] w-4 text-center">{idx + 1}.</span>
                    <input
                      type="text"
                      placeholder={t('sales.pos.expenseReasonPlaceholder')}
                      value={exp.reason}
                      onChange={e => {
                        const val = e.target.value
                        setExpenses(prev => prev.map(item => item.id === exp.id ? { ...item, reason: val } : item))
                      }}
                      className="flex-1 min-w-0 px-2 py-1 bg-[var(--bg)] border border-[var(--border)] rounded text-xs text-[var(--fg-1)] focus:outline-none focus:border-phopy-indigo"
                    />
                    <div className="relative w-24 shrink-0">
                      <span className="absolute left-2 top-1/2 -translate-y-1/2 text-xs text-[var(--fg-4)]">฿</span>
                      <input
                        type="number"
                        placeholder="0"
                        value={exp.amount}
                        onChange={e => {
                          const val = e.target.value
                          setExpenses(prev => prev.map(item => item.id === exp.id ? { ...item, amount: val } : item))
                        }}
                        className="w-full pl-5 pr-2 py-1 bg-[var(--bg)] border border-[var(--border)] rounded text-xs font-semibold text-[var(--fg-1)] focus:outline-none focus:border-phopy-indigo text-right"
                      />
                    </div>
                    <button
                      type="button"
                      onClick={() => setExpenses(prev => prev.filter(item => item.id !== exp.id))}
                      className="p-1 text-danger hover:bg-danger/10 rounded transition-colors"
                      title={t('sales.common.delete')}
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                ))}
                {totalNewExpenses > 0 && (
                  <div className="flex justify-between items-center text-xs font-medium text-[var(--fg-2)] pt-1 px-1">
                    <span>{t('sales.pos.totalExpenses')}:</span>
                    <span className="text-danger font-bold">−{fmt(totalNewExpenses)}</span>
                  </div>
                )}
              </div>
            )}
          </div>

          <Field label={t('sales.pos.countCash')}>
            <div className="relative">
              <span className="absolute left-3 top-1/2 -translate-y-1/2 text-[var(--fg-3)] text-sm">฿</span>
              <input type="number" value={closingCash}
                onChange={e => setClosingCash(e.target.value)}
                onFocus={e => e.target.select()}
                className="w-full pl-8 pr-3 py-3 bg-[var(--bg)] border border-[var(--border)] rounded-lg text-[var(--fg-1)] text-xl font-bold focus:outline-none focus:border-phopy-indigo" />
            </div>
          </Field>
          <div className={`flex justify-between items-center p-3 rounded-lg text-sm font-medium ${
            Math.abs(diff) < 0.01 ? 'bg-success/10 border border-success/30 text-success'
            : diff > 0 ? 'bg-[var(--warning-soft)] border border-warning/30 text-warning'
            : 'bg-[var(--danger-soft)] border border-danger/30 text-danger'
          }`}>
            <span>{t('sales.pos.difference')}</span>
            <span>{diff >= 0 ? '+' : ''}{fmt(diff)} {Math.abs(diff) < 0.01 ? t('sales.pos.match') : diff > 0 ? t('sales.pos.over') : t('sales.pos.short')}</span>
          </div>
          <Field label={t('sales.pos.noteOptional')}>
            <textarea value={notes} onChange={e => setNotes(e.target.value)} rows={2}
              className="w-full px-3 py-2 bg-[var(--bg)] border border-[var(--border)] rounded-lg text-[var(--fg-1)] text-sm focus:outline-none focus:border-phopy-indigo resize-none"
              placeholder={t('sales.pos.notePlaceholder')} />
          </Field>
          </>)}
        </div>
        <div className="p-5 border-t border-[var(--border)] flex flex-wrap gap-3 shrink-0">
          <button onClick={onClose} className="px-4 py-2 text-[var(--fg-3)] hover:text-[var(--fg-1)] text-sm">{t('sales.common.cancel')}</button>
          <button onClick={handleClose} disabled={saving || !cur}
            className="flex-1 flex items-center justify-center gap-2 py-2.5 bg-red-500/80 text-white font-semibold rounded-lg hover:bg-red-500 disabled:opacity-50">
            {saving ? <div className="w-4 h-4 border-2 border-current border-t-transparent rounded-full animate-spin" /> : <CheckCircle className="w-4 h-4" />}
            {t('sales.pos.confirmCloseShift')}
          </button>
        </div>
      </motion.div>
    </div>
  )
}

const VoidBillModal = ({ bill, onClose, onVoided }: { bill: POSPendingBill; onClose: () => void; onVoided?: () => void }) => {
  const { t } = useTranslation()
  useModalClose(onClose)
  const [reason, setReason] = useState('')
  const [saving, setSaving] = useState(false)
  const approvalGate = useApprovalGate()
  const handleVoid = async () => {
    if (!reason.trim()) { toast.error(t('sales.validation.cancelReason')); return }
    try {
      setSaving(true)
      const res = await posService.voidBill(bill.id, reason)
      // ติดด่านอนุมัติ: บิลยังไม่ถูกยกเลิก — เปิด popup ค้างบนโมดัลเดิม ไม่ปิดหน้าต่าง
      if (approvalGate.handleResponse(res)) { setSaving(false); return }
      if (res.success) {
        toast.success(`${t('sales.actions.voidBill')} ${bill.bill_number} ${t('sales.common.success')}`)
        onVoided?.()
        onClose()
      }
    } catch (err: any) {
      toast.error(err.response?.data?.message || t('sales.toast.cancelBillFailed'))
    } finally { setSaving(false) }
  }
  return (
    <div className="fixed inset-0 bg-[var(--fg-1)]/70 backdrop-blur-sm z-50 flex items-center justify-center p-4">
      {approvalGate.modal}
      <motion.div initial={{ scale: 0.95, opacity: 0 }} animate={{ scale: 1, opacity: 1 }}
        className="bg-[var(--surface)] border border-danger/40 rounded-2xl w-full max-w-sm max-h-[80vh] overflow-y-auto">
        <div className="p-5 border-b border-[var(--border)] flex items-center justify-between">
          <h2 className="text-lg font-bold text-[var(--fg-1)] flex items-center gap-2">
            <Ban className="w-5 h-5 text-danger" /> {t('sales.actions.voidBill')}
          </h2>
          <button onClick={onClose} className="p-1.5 rounded-lg hover:bg-[var(--bg)] text-[var(--fg-3)] hover:text-[var(--fg-1)]">
            <X className="w-4 h-4" />
          </button>
        </div>
        <div className="p-5 space-y-4">
          <div className="bg-[var(--danger-soft)] border border-danger/20 rounded-xl p-4">
            <p className="text-sm font-medium text-[var(--fg-1)]">{bill.bill_number}</p>
            <p className="text-xs text-[var(--fg-3)] mt-0.5">
              {bill.display_name} · {fmt(bill.total_amount)} · {bill.payment_method === 'CASH' ? t('sales.paymentMethod.cash') : t('sales.paymentMethod.qrTransfer')}
            </p>
          </div>
          <div className="bg-[var(--warning-soft)] border border-yellow-500/20 rounded-lg px-3 py-2 text-xs text-warning">
            {t('sales.pos.voidJournalHint')}
          </div>
          <Field label={t('sales.labels.cancelReason')}>
            <textarea value={reason} onChange={e => setReason(e.target.value)} rows={3}
              className="w-full px-3 py-2 bg-[var(--bg)] border border-[var(--border)] rounded-lg text-[var(--fg-1)] text-sm focus:outline-none focus:border-red-400 resize-none"
              placeholder={t('sales.placeholders.cancelReason')} />
          </Field>
        </div>
        <div className="p-5 border-t border-[var(--border)] flex flex-wrap gap-3">
          <button onClick={onClose} className="px-4 py-2 text-[var(--fg-3)] hover:text-[var(--fg-1)] text-sm">{t('sales.common.close')}</button>
          <button onClick={handleVoid} disabled={saving || !reason.trim()}
            className="flex-1 flex items-center justify-center gap-2 py-2.5 bg-red-500/80 hover:bg-red-500 text-white font-semibold rounded-lg disabled:opacity-50">
            {saving ? <div className="w-4 h-4 border-2 border-current border-t-transparent rounded-full animate-spin" /> : <Ban className="w-4 h-4" />}
            {t('sales.pos.confirmVoidBill')}
          </button>
        </div>
      </motion.div>
    </div>
  )
}

// ─── Main Component ───────────────────────────────────────────────────────────
const Sales = () => {
  const { t } = useTranslation()
  const { tenant } = useAuth()
  const [activeTab, setActiveTab] = useState<'overview' | 'quotations' | 'orders' | 'delivery-orders' | 'invoices' | 'credit-notes' | 'backorders' | 'templates' | 'pos-daily'>('overview')
  const [summary, setSummary] = useState<SalesSummary | null>(null)
  const [quotations, setQuotations] = useState<Quotation[]>([])
  const [salesOrders, setSalesOrders] = useState<SalesOrder[]>([])
  const [invoices, setInvoices] = useState<Invoice[]>([])
  const [creditNotes, setCreditNotes] = useState<CreditNote[]>([])
  const [backorders, setBackorders] = useState<Backorder[]>([])
  const [deliveryOrders, setDeliveryOrders] = useState<DeliveryOrder[]>([])
  const [templates, setTemplates] = useState<QuotationTemplate[]>([])
  const [, setPosDailySales] = useState<POSDailySales[]>([])
  const [posPendingBills, setPosPendingBills] = useState<POSPendingBill[]>([])
  const [posCurrentShift, setPosCurrentShift] = useState<POSShift | null | undefined>(undefined)
  const [posShifts, setPosShifts] = useState<POSShift[]>([])
  const [loading, setLoading] = useState(true)
  const [searchQuery, setSearchQuery] = useState('')
  const [currentPage, setCurrentPage] = useState(1)
  const [pageSize, setPageSize] = useState<25 | 50 | 100>(25)
  // Tab-strip badge counts — fetched from the DB directly (not derived from whichever
  // tab's list happens to be loaded), so a category shows its real outstanding count
  // even if the user has never opened that tab yet this session.
  const [badgeCounts, setBadgeCounts] = useState({ quotations: 0, orders: 0, deliveryOrders: 0, invoices: 0, backorders: 0 })

  // Memoized O(1) lookup maps
  const doBySoNumber = useMemo(() => {
    const map = new Map<string, DeliveryOrder[]>()
    for (const d of deliveryOrders) {
      if (!d.so_number) continue
      const list = map.get(d.so_number)
      if (list) list.push(d)
      else map.set(d.so_number, [d])
    }
    return map
  }, [deliveryOrders])

  const invCountBySoNumber = useMemo(() => {
    const map = new Map<string, number>()
    for (const inv of invoices) {
      if (!inv.so_number) continue
      map.set(inv.so_number, (map.get(inv.so_number) || 0) + 1)
    }
    return map
  }, [invoices])

  const soByNumber = useMemo(() => {
    const map = new Map<string, SalesOrder>()
    for (const so of salesOrders) {
      if (so.so_number) map.set(so.so_number, so)
    }
    return map
  }, [salesOrders])

  // ใบเสนอราคาที่มีใบสั่งขาย (ไม่ยกเลิก) แล้ว — แปลงซ้ำไม่ได้ (backend ก็บล็อก 409)
  const convertedQtNumbers = useMemo(() => {
    const set = new Set<string>()
    for (const so of salesOrders) {
      if (so.quotation_number && so.status !== 'CANCELLED') set.add(so.quotation_number)
    }
    return set
  }, [salesOrders])

  // POS shift modals
  const [showOpenShift, setShowOpenShift] = useState(false)
  const [showCloseShift, setShowCloseShift] = useState(false)
  const [voidingBill, setVoidingBill] = useState<POSPendingBill | null>(null)

  // Sales modals
  const [showCreateQT, setShowCreateQT]     = useState(false)
  const [showCreateSO, setShowCreateSO]     = useState(false)
  const [showCreateCN, setShowCreateCN]     = useState(false)
  const [editQTData, setEditQTData]         = useState<any>(null)
  const [editSOData, setEditSOData]         = useState<any>(null)
  const [detailQT, setDetailQT]             = useState<Quotation | null>(null)
  const [detailSO, setDetailSO]             = useState<SalesOrder | null>(null)
  const [detailInv, setDetailInv]           = useState<Invoice | null>(null)
  const [detailCN, setDetailCN]             = useState<CreditNote | null>(null)
  const [detailBO, setDetailBO]             = useState<Backorder | null>(null)
  const [detailDO, setDetailDO]             = useState<DeliveryOrder | null>(null)
  const [convertQT, setConvertQT]           = useState<Quotation | null>(null)  // QT → SO
  const [produceShortfallSO, setProduceShortfallSO] = useState<{ id: string; so_number?: string } | null>(null)
  const [confirmDO, setConfirmDO]           = useState<DeliveryOrder | null>(null)  // ยืนยันส่งของ (DO_CONFIRM)

  // Prime the bank-account cache (used by print templates for the QR/payment block)
  // — mirrors how Stock.tsx primes getCachedCompanySettings() on mount.
  useEffect(() => { bankAccountsService.list().catch(() => {}) }, [])

  const fetchBadgeCounts = async () => {
    try {
      const { data } = await api.get('/sales/badge-counts')
      if (data.success) setBadgeCounts(data.data)
    } catch (error) {
      console.error('Fetch sales badge counts error:', error)
    }
  }
  useEffect(() => {
    setCurrentPage(1)
    fetchBadgeCounts()
    if (activeTab === 'overview') {
      fetchSummary()
    } else if (activeTab === 'quotations') {
      fetchQuotations()
      fetchSalesOrders(true)   // ใช้ซ่อนปุ่ม → SO ของใบเสนอราคาที่แปลงไปแล้ว
    } else if (activeTab === 'orders') {
      fetchSalesOrders()
      fetchDeliveryOrders(true)
      fetchInvoices(true)
    } else if (activeTab === 'delivery-orders') {
      fetchDeliveryOrders()
    } else if (activeTab === 'invoices') {
      fetchInvoices()
      fetchSalesOrders(true)
    } else if (activeTab === 'credit-notes') {
      fetchCreditNotes()
    } else if (activeTab === 'backorders') {
      fetchBackorders()
    } else if (activeTab === 'templates') {
      fetchTemplates()
    } else if (activeTab === 'pos-daily') {
      fetchPOSDailySales()
      fetchPOSShifts()
    }
  }, [activeTab])

  const handleApiError = (error: any, defaultMsg: string) => {
    console.error('API Error:', error)
    if (error.response?.status === 401) {
      toast.error('Session expired. Please login again.')
    } else {
      toast.error(defaultMsg)
    }
  }

  const fetchSummary = async () => {
    setLoading(true)
    try {
      const { data } = await api.get('/sales/summary')
      if (data.success) setSummary(data.data)
    } catch (error) {
      console.error('Fetch summary error:', error)
    } finally {
      setLoading(false)
    }
  }

  const fetchQuotations = async () => {
    setLoading(true)
    try {
      const { data } = await api.get('/sales/quotations')
      if (data.success) setQuotations(data.data)
      fetchBadgeCounts()
    } catch (error: any) {
      handleApiError(error, t('sales.error.loadQuotations'))
    } finally { setLoading(false) }
  }

  const fetchSalesOrders = async (silent = false) => {
    if (!silent) setLoading(true)
    try {
      const { data } = await api.get('/sales/sales-orders')
      if (data.success) setSalesOrders(data.data)
      fetchBadgeCounts()
    } catch (error: any) {
      handleApiError(error, t('sales.error.loadOrders'))
    } finally { if (!silent) setLoading(false) }
  }

  const fetchInvoices = async (silent = false) => {
    if (!silent) setLoading(true)
    try {
      const { data } = await api.get('/sales/invoices')
      if (data.success) setInvoices(data.data)
      fetchBadgeCounts()
    } catch (error: any) {
      handleApiError(error, t('sales.error.loadInvoices'))
    } finally { if (!silent) setLoading(false) }
  }

  const fetchCreditNotes = async () => {
    setLoading(true)
    try {
      const { data } = await api.get('/sales/credit-notes')
      if (data.success) setCreditNotes(data.data)
    } catch (error: any) {
      handleApiError(error, t('sales.error.loadCreditNotes'))
    } finally { setLoading(false) }
  }

  const fetchBackorders = async () => {
    setLoading(true)
    try {
      const { data } = await api.get('/sales/backorders')
      if (data.success) setBackorders(data.data)
      fetchBadgeCounts()
    } catch (error: any) {
      handleApiError(error, t('sales.error.loadBackorders'))
    } finally { setLoading(false) }
  }

  const fetchDeliveryOrders = async (silent = false) => {
    if (!silent) setLoading(true)
    try {
      const { data } = await api.get('/sales/delivery-orders')
      if (data.success) setDeliveryOrders(data.data)
      fetchBadgeCounts()
    } catch (error: any) {
      handleApiError(error, t('sales.error.loadDeliveries'))
    } finally { if (!silent) setLoading(false) }
  }

  const fetchTemplates = async () => {
    setLoading(true)
    try {
      const { data } = await api.get('/sales/quotation-templates')
      if (data.success) setTemplates(data.data)
    } catch (error: any) {
      handleApiError(error, t('sales.error.loadTemplates'))
    } finally { setLoading(false) }
  }

  const fetchPOSShifts = async () => {
    try {
      const [currentRes, listRes] = await Promise.all([
        api.get('/sales/pos-shifts/current'),
        api.get('/sales/pos-shifts')
      ])
      if (currentRes.data.success) setPosCurrentShift(currentRes.data.data)
      if (listRes.data.success) setPosShifts(listRes.data.data)
    } catch (error: any) {
      handleApiError(error, t('sales.error.loadShifts'))
    }
  }

  const fetchPOSDailySales = async () => {
    setLoading(true)
    try {
      const [summaryRes, pendingRes] = await Promise.all([
        api.get('/sales/pos-daily-sales'),
        api.get('/sales/pos-daily-sales/pending-bills')
      ])
      if (summaryRes.data.success) setPosDailySales(summaryRes.data.data)
      if (pendingRes.data.success) setPosPendingBills(pendingRes.data.data)
    } catch (error: any) {
      handleApiError(error, t('sales.error.loadPosDaily'))
    } finally { setLoading(false) }
  }

  // Action handlers
  const handleCreateQuotation  = () => setShowCreateQT(true)
  const handleCreateSalesOrder = () => setShowCreateSO(true)
  const handleCreateInvoice    = () => toast(t('sales.toast.selectSOFirst'))
  const handleCreateInvoiceFromSO = async (so: SalesOrder) => {
    try {
      await salesService.createInvoice(so.id)
      toast.success(t('sales.toast.invoiceCreated'))
      fetchInvoices()
      setActiveTab('invoices')
    } catch (err: any) { toast.error(err?.response?.data?.message || t('sales.toast.invoiceCreateFailed')) }
  }
  const handleCreateCreditNote = () => setShowCreateCN(true)
  const handleCreateBackorder  = () => toast(t('sales.info.backorderAutoCreated'))
  const handleCreateTemplate   = () => toast(t('sales.info.templateFeature'))
  const handleViewDetail = (item: any, type: string) => {
    if (type === t('sales.docType.quotation')) setDetailQT(item)
    else if (type === t('sales.docType.salesOrder')) setDetailSO(item)
    else if (type === t('sales.docType.invoice')) setDetailInv(item)
    else if (type === t('sales.docType.creditNote')) setDetailCN(item)
    else if (type === t('sales.docType.backorder')) setDetailBO(item)
    else if (type === t('sales.docType.deliveryOrder')) setDetailDO(item)
    else toast(`${t('sales.viewDetails')} ${type} — ${t('sales.common.comingSoon')}`)
  }
  // เปิดเอกสารจากฟีดความเคลื่อนไหว — โหลดตัวจริงก่อนค่อยส่งเข้าโมดัล
  // โมดัลใบลดหนี้อ่านค่าจาก prop ตรง ๆ (ไม่ fetch เอง) ส่ง stub ไปจะได้ช่องว่าง
  const openActivity = async (a: SalesActivity) => {
    const target = ACTIVITY_TARGET[a.kind]
    if (!target) return
    setActiveTab(target.tab as any)
    try {
      const { data } = await api.get(`/sales/${target.path}/${a.open_id}`)
      const doc = data.data || data
      if (a.kind === 'QT') setDetailQT(doc)
      else if (a.kind === 'SO') setDetailSO(doc)
      else if (a.kind === 'DO') setDetailDO(doc)
      else if (a.kind === 'CN') setDetailCN(doc)
      else setDetailInv(doc)   // INV และ RC — ใบเสร็จเปิดใบแจ้งหนี้ต้นทาง
    } catch { toast.error(t('sales.error.loadFailed')) }
  }
  // คลิกผลค้นหา ใบเสนอราคา/ใบสั่งขาย/ใบแจ้งหนี้/ใบลดหนี้/ใบเสร็จ → ใช้ทางเดียวกับฟีดความเคลื่อนไหว
  useOpenFromSearch((type, id) => {
    const kind = ({ quotation: 'QT', sales_order: 'SO', invoice: 'INV', CREDIT_NOTE: 'CN', PAYMENT: 'RC' } as Record<string, string>)[type]
    if (kind) openActivity({ kind, open_id: id } as SalesActivity)
  })

  const handleEditQT = async (q: Quotation) => {
    try {
      const r = await salesService.getQuotation(q.id)
      setEditQTData(r.data)
    } catch { toast.error(t('sales.error.loadFailed')) }
  }
  const handleEditSO = async (so: SalesOrder) => {
    try {
      const r = await salesService.getSalesOrder(so.id)
      setEditSOData(r.data)
    } catch { toast.error(t('sales.error.loadFailed')) }
  }
  const handleRecordPayment    = (invoice: Invoice) => setDetailInv(invoice)
  const handleConvertQtToSO    = (quotation: Quotation) => setConvertQT(quotation)

  // Inline status updates
  const handleUpdateQTStatus = async (id: string, status: string) => {
    try {
      await salesService.updateQuotationStatus(id, status)
      toast.success(t('sales.toast.statusUpdated'))
      fetchQuotations()
    } catch (err: any) { toast.error(err?.response?.data?.message || t('sales.toast.statusUpdateFailed')) }
  }
  const handleUpdateSOStatus = async (id: string, status: string) => {
    try {
      const result = await salesService.updateSOStatus(id, status)
      if (result?.pending_approval) toast.success(result.message || t('sales.status.pendingApproval'))
      else if (result?.shortfall?.length) {
        // ยืนยันแล้วจองสต็อกเรียบร้อย (ไม่บล็อก) — ของไม่พอแค่เสนอให้สั่งผลิต
        toast.success(t('sales.shortfall.confirmedToast', 'ยืนยันคำสั่งขายและจองสต็อกแล้ว — มีสินค้าไม่พอพร้อมขาย'))
        setProduceShortfallSO({ id, so_number: salesOrders.find(o => o.id === id)?.so_number })
      } else toast.success(t('sales.toast.statusUpdated'))
      fetchSalesOrders()
      // กด "ส่งของแล้ว" แล้ว backend ออกใบส่งของให้อัตโนมัติ ต้องโหลดมาใหม่
      // ไม่งั้นป้าย "DO ×n" ในแถวคำสั่งขายจะยังไม่ขึ้นจนกว่าจะเข้าแท็บใบส่งของ
      if (status === 'DELIVERED' || status === 'COMPLETED') fetchDeliveryOrders()
    } catch (err: any) {
      toast.error(err?.response?.data?.message || t('sales.toast.statusUpdateFailed'))
    }
  }
  const handleIssueDeliveryOrder = async (id: string) => {
    try {
      const res = await api.post(`/sales/sales-orders/${id}/delivery-order`)
      toast.success(t('sales.toast.doIssued', { number: res.data?.data?.doNumber || '' }))
      fetchDeliveryOrders()
      fetchSalesOrders()
    } catch (err: any) { toast.error(err?.response?.data?.message || t('sales.toast.doIssueFailed')) }
  }

  // Delete handlers
  const handleDeleteQuotation = async (id: string) => {
    if (!confirm(t('sales.confirm.deleteQuotation'))) return
    try {
      await api.delete(`/sales/quotations/${id}`)
      toast.success(t('sales.toast.quotationDeleted'))
      fetchQuotations()
    } catch { toast.error(t('sales.toast.quotationDeleteFailed')) }
  }
  const handleDeleteSO = async (id: string) => {
    if (!confirm('ยืนยันลบ Sales Order นี้? (ลบได้เฉพาะ DRAFT)')) return
    try {
      await api.delete(`/sales/sales-orders/${id}`)
      toast.success('ลบ SO เรียบร้อย')
      fetchSalesOrders()
    } catch (err: any) { toast.error(err?.response?.data?.message || 'ลบไม่สำเร็จ') }
  }
  const handleDeleteDO = async (id: string) => {
    if (!confirm('ยืนยันลบใบส่งของนี้? (ลบได้เฉพาะ DRAFT)')) return
    try {
      await api.delete(`/sales/delivery-orders/${id}`)
      toast.success('ลบใบส่งของเรียบร้อย')
      fetchDeliveryOrders()
    } catch (err: any) { toast.error(err?.response?.data?.message || 'ลบไม่สำเร็จ') }
  }
  const handleDeleteTemplate = async (id: string) => {
    if (!confirm(t('sales.confirm.deleteTemplate'))) return
    try {
      await api.delete(`/sales/quotation-templates/${id}`)
      toast.success(t('sales.toast.templateDeleted'))
      fetchTemplates()
    } catch { toast.error(t('sales.toast.templateDeleteFailed')) }
  }
  const handleDeleteCreditNote = async (id: string) => {
    if (!confirm(t('sales.confirm.deleteCreditNote'))) return
    try {
      await api.delete(`/sales/credit-notes/${id}`)
      toast.success(t('sales.toast.creditNoteDeleted'))
      fetchCreditNotes()
    } catch (err: any) { toast.error(err?.response?.data?.message || t('sales.toast.creditNoteDeleteFailed')) }
  }
  const handleUpdateDOStatus = async (id: string, status: string) => {
    try {
      await api.put(`/sales/delivery-orders/${id}/status`, { status })
      toast.success(t('sales.toast.statusUpdated'))
      fetchDeliveryOrders()
      // รับของแล้ว = backend เขียน delivered_qty/สถานะกลับไปที่ SO ต้องโหลดใหม่ ไม่งั้นหน้าคำสั่งขายค้างของเก่า
      if (status === 'DELIVERED') fetchSalesOrders()
    } catch (err: any) { toast.error(err?.response?.data?.message || t('sales.toast.statusUpdateFailed')) }
  }

  // Formatters
  const formatCurrency = (amount: number) => `฿${(amount || 0).toLocaleString('th-TH')}`
  const formatDate     = (dateStr?: string | null) => {
    if (!dateStr) return '-'
    return new Date(dateStr).toLocaleDateString('th-TH')
  }
  const fmt   = (n: number) => `฿${(n || 0).toLocaleString('th-TH', { minimumFractionDigits: 2 })}`
  const fmtDT = (s: string) => new Date(s).toLocaleString('th-TH', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })

  // ── Search filter ──────────────────────────────────────────────────────────
  const [dateFrom, setDateFrom] = useState('')
  const [dateTo,   setDateTo]   = useState('')
  const [viewMode, setViewMode] = useState<'list' | 'card'>(typeof window !== 'undefined' && window.matchMedia('(max-width: 767px)').matches ? 'card' : 'list')
  const [filterStatus, setFilterStatus] = useState<string>('')
  // เปลี่ยนคำค้น/ช่วงวันที่/ตัวกรองสถานะ → กลับหน้า 1 ไม่งั้นค้างหน้าที่ไม่มีแถวแล้ว
  useEffect(() => { setCurrentPage(1) }, [searchQuery, dateFrom, dateTo, filterStatus])

  // คำค้น + ช่วงวันที่ (ยังไม่กรองสถานะ) — ชิปสถานะนับจากชุดนี้ ตัวเลขบนชิปจะตรงกับที่กดแล้วเห็น
  // timestamp (UTC ISO / 'YYYY-MM-DD HH:MM:SS' จาก SQLite) → วันที่ตามเครื่องผู้ใช้ · ค่าที่เป็นวันที่ล้วนใช้ตามเดิม
  const localDateOf = (v: unknown) => {
    const str = String(v || '')
    if (str.length <= 10) return str
    const d = new Date(/(Z|[+-]\d\d:?\d\d)$/.test(str) ? str : str.replace(' ', 'T') + 'Z')
    return Number.isNaN(d.getTime()) ? str.slice(0, 10) : d.toLocaleDateString('sv-SE')
  }
  const searchItems = <T extends Record<string, any>>(items: T[], keys: (keyof T)[], dateKey?: keyof T) => {
    let result = items.filter(item => !searchQuery || keys.some(k => String(item[k] || '').toLowerCase().includes(searchQuery.toLowerCase())))
    if (dateKey) {
      if (dateFrom) result = result.filter(it => localDateOf(it[dateKey]) >= dateFrom)
      if (dateTo)   result = result.filter(it => localDateOf(it[dateKey]) <= dateTo)
    }
    return result
  }
  const [sort, setSort] = useState<SortState>(null)
  const filterItems = <T extends Record<string, any>>(items: T[], keys: (keyof T)[], dateKey?: keyof T) =>
    sortRows(searchItems(items, keys, dateKey).filter(it => !filterStatus || it.status === filterStatus), sort)
  // สถานะ/การเรียงของแต่ละแท็บคนละชุด — เปลี่ยนแท็บแล้วล้าง ไม่งั้นแท็บใหม่ว่างเปล่าเพราะสถานะค้าง
  useEffect(() => { setFilterStatus(''); setSort(null) }, [activeTab])
  const sortLabel = (label: string, key: string, align?: 'right') =>
    <SortLabel label={label} sortKey={key} sort={sort} align={align} onSort={s => { setSort(s); setCurrentPage(1) }} />

  const paginate = <T,>(items: T[]) => {
    const page = Math.min(currentPage, Math.max(1, Math.ceil(items.length / pageSize)))
    return items.slice((page - 1) * pageSize, page * pageSize)
  }

  const Pagination = ({ total }: { total: number }) => {
    const totalPages = Math.ceil(total / pageSize)
    if (totalPages <= 1) return null
    const pages: (number | '...')[] = []
    if (totalPages <= 7) {
      for (let i = 1; i <= totalPages; i++) pages.push(i)
    } else {
      pages.push(1)
      if (currentPage > 3) pages.push('...')
      for (let i = Math.max(2, currentPage - 1); i <= Math.min(totalPages - 1, currentPage + 1); i++) pages.push(i)
      if (currentPage < totalPages - 2) pages.push('...')
      pages.push(totalPages)
    }
    return (
      <div className="col-span-full flex flex-col sm:flex-row items-center justify-between gap-2 pt-3 px-4 pb-3 sm:px-0 sm:pb-0 border-t border-[var(--border)]/40">
        <p className="text-xs text-[var(--fg-4)] text-center sm:text-left">
          {t('sales.pagination.showing', { start: Math.min((currentPage - 1) * pageSize + 1, total), end: Math.min(currentPage * pageSize, total), total })}
        </p>
        <div className="flex items-center gap-0.5 sm:gap-1">
          <button onClick={() => setCurrentPage(p => Math.max(1, p - 1))} disabled={currentPage === 1}
            className="px-1.5 sm:px-2 py-1 text-xs text-[var(--fg-3)] bg-[var(--bg)] rounded-lg disabled:opacity-30 hover:text-[var(--fg-1)] transition-colors">‹</button>
          {pages.map((p, i) => p === '...'
            ? <span key={`e${i}`} className="px-1 sm:px-2 py-1 text-xs text-[var(--fg-4)]">…</span>
            : <button key={p} onClick={() => setCurrentPage(p as number)}
                className={`px-1.5 sm:px-2.5 py-1 text-xs rounded-lg transition-colors ${currentPage === p ? 'bg-phopy-indigo text-white font-bold' : 'text-[var(--fg-3)] bg-[var(--bg)] hover:text-[var(--fg-1)]'}`}>
                {p}
              </button>
          )}
          <button onClick={() => setCurrentPage(p => Math.min(totalPages, p + 1))} disabled={currentPage === totalPages}
            className="px-1.5 sm:px-2 py-1 text-xs text-[var(--fg-3)] bg-[var(--bg)] rounded-lg disabled:opacity-30 hover:text-[var(--fg-1)] transition-colors">›</button>
        </div>
      </div>
    )
  }

  // ── Pending counts for tab badges ──────────────────────────────────────────
  // pending* tab-badge counts now come from badgeCounts (fetched from DB directly, see above)

  // ── Overview ──────────────────────────────────────────────────────────────
  const OverviewContent = () => (
    <div className="space-y-6">
      {/* Metric cards */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
        {[
          { label: t('sales.stats.totalSales'),   value: formatCurrency(summary?.salesOrders.totalSales || 0), icon: TrendingUp,  color: 'text-[var(--primary)]', bg: 'bg-gradient-to-br from-phopy-indigo/20 to-phopy-indigo-600/20',  border: 'border-phopy-indigo/30' },
          { label: t('sales.docType.salesOrder'),   value: `${t('sales.common.itemCount', { count: summary?.salesOrders.total || 0 })}`,          icon: ShoppingCart, color: 'text-purple-500',  bg: 'bg-gradient-to-br from-purple-500/20 to-pink-500/20',   border: 'border-purple-500/30' },
          { label: t('sales.stats.collectedToday'), value: formatCurrency(summary?.receipts.todayReceived || 0), icon: DollarSign,  color: 'text-success',   bg: 'bg-gradient-to-br from-success/20 to-emerald-500/20',    border: 'border-success/30' },
          { label: t('sales.stats.receivable'),   value: formatCurrency(summary?.invoices.outstanding || 0),   icon: AlertCircle, color: 'text-warning',    bg: 'bg-gradient-to-br from-orange-500/20 to-red-500/20',     border: 'border-warning/30' },
        ].map((card, i) => (
          <motion.div key={card.label}
            initial={{ opacity: 0, y: 20 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: i * 0.07 }}
            className={`rounded-xl p-5 border ${card.border} ${card.bg}`}>
            <div className="flex items-start justify-between gap-2">
              <div>
                <p className="text-xs text-[var(--fg-3)] mb-1">{card.label}</p>
                <p className={`text-xl font-bold ${card.color}`}>{card.value}</p>
              </div>
              <div className="p-2 rounded-lg bg-[var(--surface)]/50 shrink-0">
                <card.icon className={`w-5 h-5 ${card.color}`} />
              </div>
            </div>
          </motion.div>
        ))}
      </div>

      {/* ความเคลื่อนไหวล่าสุด — ใบล่าสุดของทั้งโมดูลเรียงตามเวลาที่ขยับ คลิกแล้วเปิดใบนั้นได้เลย */}
      <motion.div initial={{ opacity: 0, y: 20 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: 0.25 }}
        className="bg-[var(--surface)] border border-[var(--border)] rounded-xl p-5">
        <h3 className="text-sm font-semibold text-[var(--fg-1)] mb-3 flex items-center gap-2">
          <Clock className="w-4 h-4 text-[var(--primary)]" /> {t('sales.overview.recentTitle')}
        </h3>
        {(summary?.recentActivity?.length ?? 0) === 0 ? (
          <p className="text-sm text-[var(--fg-4)] py-6 text-center">{t('sales.overview.recentEmpty')}</p>
        ) : (
          <div className="divide-y divide-[var(--border)]/30">
            {summary!.recentActivity!.map(a => {
              const go = ACTIVITY_TARGET[a.kind]
              if (!go) return null
              return (
                <button key={`${a.kind}-${a.id}`} onClick={() => openActivity(a)}
                  className="w-full flex items-center gap-3 py-2.5 px-1 text-left rounded-lg hover:bg-[var(--bg)] transition-colors">
                  <span className={`shrink-0 px-2 py-0.5 rounded-md text-[10px] font-bold border ${go.tone}`}>{t(go.labelKey)}</span>
                  <span className="font-mono text-xs text-[var(--primary)] shrink-0">{a.doc}</span>
                  <span className="text-sm text-[var(--fg-2)] truncate flex-1 min-w-0">{a.party || '-'}</span>
                  {a.amount != null && (
                    <span className="text-xs font-semibold text-[var(--fg-1)] tabular-nums shrink-0">{formatCurrency(a.amount)}</span>
                  )}
                  <span className="text-[11px] text-[var(--fg-4)] shrink-0 w-20 text-right">{timeAgo(a.updated_at)}</span>
                </button>
              )
            })}
          </div>
        )}
      </motion.div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* Pending actions */}
        <motion.div initial={{ opacity: 0, y: 16 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: 0.3 }}
          className="lg:col-span-1 bg-[var(--surface)] border border-[var(--border)] rounded-xl p-5">
          <h3 className="text-sm font-semibold text-[var(--fg-1)] mb-3 flex items-center gap-2">
            <Clock className="w-4 h-4 text-warning" /> {t('sales.overview.pendingActionsTitle')}
          </h3>
          <div className="space-y-2">
            {[
              { label: t('sales.stats.draftSentQuotations'), count: badgeCounts.quotations,          color: 'text-warning', tab: 'quotations' as const },
              { label: t('sales.stats.processingOrders'),     count: summary?.salesOrders.processing || 0,    color: 'text-blue-400',   tab: 'orders' as const },
              { label: t('sales.stats.unpaidInvoices'),          count: summary?.invoices.unpaid || 0,           color: 'text-danger',    tab: 'invoices' as const },
              { label: t('sales.stats.partialDelivery'),         count: summary?.salesOrders.partial || 0,       color: 'text-warning', tab: 'orders' as const },
              { label: t('sales.stats.backorders'),                count: summary?.backorders.pending || 0,        color: 'text-warning', tab: 'backorders' as const },
            ].map(item => (
              <button key={item.label} onClick={() => setActiveTab(item.tab)}
                className={`w-full flex items-center justify-between p-3 rounded-lg hover:bg-[var(--bg)]/60 transition-colors ${item.count > 0 ? 'border border-yellow-500/20 bg-yellow-500/5' : 'bg-[var(--bg)]/30'}`}>
                <span className="text-sm text-[var(--fg-2)]">{item.label}</span>
                <div className="flex items-center gap-1.5">
                  <span className={`text-sm font-semibold ${item.count > 0 ? item.color : 'text-[var(--fg-4)]'}`}>{item.count}</span>
                  <ChevronRight className="w-3.5 h-3.5 text-[var(--fg-4)]" />
                </div>
              </button>
            ))}
          </div>
        </motion.div>

        {/* Sales workflow pipeline */}
        <motion.div initial={{ opacity: 0, y: 16 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: 0.4 }}
          className="lg:col-span-2 bg-[var(--surface)] border border-[var(--border)] rounded-xl p-5">
          <h3 className="text-sm font-semibold text-[var(--fg-1)] mb-4 flex items-center gap-2">
            <ArrowRight className="w-4 h-4 text-[var(--primary)]" /> {t('sales.overview.workflowTitle')}
          </h3>
          <div className="flex items-center gap-1 flex-wrap">
            {[
              { label: t('sales.docType.quotation'), sub: t('sales.common.itemCount', { count: badgeCounts.quotations }), icon: FileText,   color: 'text-blue-400',   bg: 'bg-blue-500/10',   border: 'border-info/30',   tab: 'quotations' as const },
              { label: t('sales.docType.salesOrder'),  sub: `${summary?.salesOrders.total || 0} ${t('sales.common.itemNumberPrefix')}`, icon: ShoppingCart, color: 'text-purple-400', bg: 'bg-purple-500/10', border: 'border-purple-500/30', tab: 'orders' as const },
              { label: t('sales.docType.invoice'), sub: `${t('sales.common.itemCount', { count: summary?.invoices.total || 0 })}`,    icon: Receipt,    color: 'text-warning', bg: 'bg-[var(--warning-soft)]', border: 'border-warning/30', tab: 'invoices' as const },
              { label: t('sales.actions.collect'),    sub: t('sales.common.itemCount', { count: summary?.invoices.paid || 0 }),   icon: DollarSign, color: 'text-success',  bg: 'bg-[var(--success-soft)]',  border: 'border-green-500/30',  tab: 'invoices' as const },
            ].map((step, i) => (
              <div key={step.label} className="flex items-center gap-1 flex-1 min-w-[100px]">
                <button onClick={() => setActiveTab(step.tab)}
                  className={`flex-1 flex flex-col items-center gap-1.5 p-3 rounded-xl border ${step.bg} ${step.border} hover:brightness-110 transition-all`}>
                  <step.icon className={`w-5 h-5 ${step.color}`} />
                  <span className="text-xs font-medium text-[var(--fg-1)]">{step.label}</span>
                  <span className="text-xs text-[var(--fg-4)]">{step.sub}</span>
                </button>
                {i < 3 && <ArrowRight className="w-4 h-4 text-[var(--fg-4)] shrink-0" />}
              </div>
            ))}
          </div>

          {/* Invoice payment breakdown */}
          <div className="mt-4 grid grid-cols-3 gap-3">
            {[
              { label: t('sales.status.unpaid'),    value: summary?.invoices.unpaid || 0,   color: 'text-danger' },
              { label: t('sales.status.partialPaid'), value: summary?.invoices.partial || 0,  color: 'text-warning' },
              { label: t('sales.status.fullyPaid'), value: summary?.invoices.paid || 0,     color: 'text-success' },
            ].map(item => (
              <div key={item.label} className="bg-[var(--bg)] rounded-lg p-3 text-center">
                <p className="text-xs text-[var(--fg-4)] mb-1">{item.label}</p>
                <p className={`text-lg font-bold ${item.color}`}>{item.value}</p>
              </div>
            ))}
          </div>
        </motion.div>
      </div>
    </div>
  )

  // ── Toolbar: ค้นหา + ชิปสถานะ (นับจำนวน) + ช่วงวันที่ + จำนวนต่อหน้า — หน้าตาเดียวกับหน้าคลังสินค้า ──
  const ListToolbar = ({ placeholder, action, rows }: { placeholder: string; action?: React.ReactNode; rows?: Record<string, any>[] }) => (
    <FilterBar>
      <FilterSearch value={searchQuery} onChange={setSearchQuery} placeholder={placeholder} />
      {rows && (
        // ชิปสถานะกันไว้อย่างน้อย 320px จาก sm ขึ้นไป — ต่ำกว่า sm ปล่อยเต็มความกว้าง เลื่อนแนวนอน
        <div className="w-full min-w-0 sm:w-auto sm:min-w-[320px] sm:flex-1 flex"><FilterChips>
          <StatusChips rows={rows} value={filterStatus} onChange={setFilterStatus} order={STATUS_ORDER} always={TAB_STATUSES[activeTab]}
            allLabel={t('sales.common.all')} labelOf={st => t((STATUS_CONFIG[st]?.labelKey ?? st) as any)} />
        </FilterChips></div>
      )}
      <div className="flex flex-wrap items-center gap-2 w-full sm:w-auto sm:ml-auto">
        <div className="flex items-center gap-1.5 text-sm w-full sm:w-auto min-w-0">
          <input type="date" value={dateFrom} onChange={e => setDateFrom(e.target.value)} aria-label="ตั้งแต่วันที่"
            className="min-w-0 w-full flex-1 h-9 bg-[var(--bg)] border border-[var(--border)] rounded-[10px] px-2 text-xs sm:text-sm text-[var(--fg-1)] focus:outline-none focus:border-[var(--primary)]" />
          <span className="text-[var(--fg-4)] text-xs shrink-0">{t('sales.common.to')}</span>
          <input type="date" value={dateTo} onChange={e => setDateTo(e.target.value)} aria-label="ถึงวันที่"
            className="min-w-0 w-full flex-1 h-9 bg-[var(--bg)] border border-[var(--border)] rounded-[10px] px-2 text-xs sm:text-sm text-[var(--fg-1)] focus:outline-none focus:border-[var(--primary)]" />
          {(dateFrom || dateTo) && (
            <button onClick={() => { setDateFrom(''); setDateTo('') }}
              className="text-[var(--fg-4)] hover:text-danger text-xs px-1.5 py-1 rounded shrink-0">{t('sales.common.clear')}</button>
          )}
        </div>
        <div className="flex items-center gap-0.5 h-9 bg-[var(--bg)] border border-[var(--border)] rounded-[10px] p-1 shrink-0">
          {([25, 50, 100] as const).map(n => (
            <button key={n} onClick={() => { setPageSize(n); setCurrentPage(1) }}
              className={`h-full px-2.5 rounded-md text-xs font-medium transition-colors ${pageSize === n ? 'bg-[var(--primary)] text-white' : 'text-[var(--fg-3)] hover:text-[var(--fg-1)]'}`}>
              {n}
            </button>
          ))}
        </div>
        <div className="flex items-center gap-0.5 h-9 bg-[var(--bg)] border border-[var(--border)] rounded-[10px] p-1 shrink-0">
          <button onClick={() => setViewMode('list')} title={t('sales.view.list')} aria-pressed={viewMode === 'list'}
            className={`h-full px-1.5 rounded-md transition-colors ${viewMode === 'list' ? 'bg-[var(--primary)] text-white' : 'text-[var(--fg-3)] hover:text-[var(--fg-1)]'}`}>
            <LayoutList className="w-3.5 h-3.5" />
          </button>
          <button onClick={() => setViewMode('card')} title={t('sales.view.card')} aria-pressed={viewMode === 'card'}
            className={`h-full px-1.5 rounded-md transition-colors ${viewMode === 'card' ? 'bg-[var(--primary)] text-white' : 'text-[var(--fg-3)] hover:text-[var(--fg-1)]'}`}>
            <LayoutGrid className="w-3.5 h-3.5" />
          </button>
        </div>
        {action && <div className="flex gap-2 shrink-0">{action}</div>}
      </div>
    </FilterBar>
  )


  // ── แถวเอกสารแบบเดียวกับหน้าจัดซื้อ ──────────────────────────────────────────
  // คลิกตรงไหนของแถวก็เปิดใบนั้น (เดิมต้องเล็งปุ่ม "ดู" เล็ก ๆ ท้ายแถว เลขที่สีน้ำเงินกดไม่ได้)
  // ช่องขั้นต่อไป/เมนู ⋯ หยุด event ไว้ จะได้ไม่เปิดใบซ้อนตอนกดปุ่ม
  // 12 ช่อง: เลขที่ 2 · ลูกค้า 3 · วันที่ 1 · ไปถึงไหน 2 · ยอด 1 · ขั้นต่อไป 2 · เมนู 1
  const docList = (head: React.ReactNode[], body: React.ReactNode, total: number) => (
    <div className="bg-[var(--surface)] border border-[var(--border)] rounded-xl overflow-hidden">
      <div className="hidden xl:grid grid-cols-12 gap-2 px-4 py-2 bg-[var(--surface-2)] text-xs text-[var(--fg-4)] font-medium border-b border-[var(--border)]/50">
        <span className="col-span-2">{head[0]}</span><span className="col-span-3">{head[1]}</span>
        <span className="col-span-1">{head[2]}</span><span className="col-span-2">{t('purchase.common.progress')}</span>
        <span className="col-span-1 text-right">{head[3]}</span><span className="col-span-2">{t('purchase.common.nextStep')}</span><span className="col-span-1" />
      </div>
      {body}
      {Pagination({ total })}
    </div>
  )
  const docRow = (key: string, i: number, open: () => void, c: { number: React.ReactNode; party: React.ReactNode; date?: React.ReactNode; progress: React.ReactNode; total?: React.ReactNode; next?: React.ReactNode; menu: React.ReactNode }) => (
    <div key={key} role="button" tabIndex={0} onClick={open}
      onKeyDown={e => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); open() } }}
      className={`group px-4 py-3 text-sm border-b border-[var(--border)]/20 cursor-pointer transition-colors ${i % 2 === 1 ? 'bg-[var(--surface-2)]/20 hover:bg-[var(--surface-2)]' : 'hover:bg-[var(--surface-2)]'}`}>
      {/* จอต่ำกว่า xl (< 1280px): แสดง 2–3 บรรทัดซ้อน */}
      <div className="xl:hidden flex flex-col gap-2">
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0 flex-1">{c.number}</div>
          {c.total && <div className="text-right text-[var(--fg-1)] font-medium text-xs tabular-nums shrink-0">{c.total}</div>}
        </div>
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0 flex-1">{c.party}</div>
          {c.date && <div className="text-[var(--fg-3)] text-xs shrink-0">{c.date}</div>}
        </div>
        <div className="flex items-center justify-between gap-2 pt-1">
          <div className="min-w-0 flex-1">{c.progress}</div>
          <div className="flex items-center gap-1 shrink-0 max-w-[70%]">
            {c.next && <div className="w-full max-w-[220px] min-w-0" onClick={e => e.stopPropagation()}>{c.next}</div>}
            <div className="shrink-0" onClick={e => e.stopPropagation()}>{c.menu}</div>
          </div>
        </div>
      </div>
      {/* จอ xl ขึ้นไป (>= 1280px): แสดง 12 คอลัมน์เดิมทุกประการ */}
      <div className="hidden xl:grid grid-cols-12 gap-2 items-center">
        <div className="col-span-2 min-w-0">{c.number}</div>
        <div className="col-span-3 min-w-0">{c.party}</div>
        <div className="col-span-1 text-[var(--fg-3)] text-xs">{c.date}</div>
        <div className="col-span-2 min-w-0">{c.progress}</div>
        <div className="col-span-1 text-right text-[var(--fg-1)] font-medium text-xs tabular-nums">{c.total}</div>
        <div className="col-span-2" onClick={e => e.stopPropagation()}>{c.next}</div>
        <div className="col-span-1" onClick={e => e.stopPropagation()}>{c.menu}</div>
      </div>
    </div>
  )
  const docNo = (num: string, chips: React.ReactNode = null) => (
    <div className="min-w-0">
      <div className="flex items-center gap-1.5 flex-wrap xl:block">
        <span className="font-mono text-xs text-[var(--primary)] group-hover:underline truncate">{num}</span>
        {chips && <div className="flex items-center gap-1 xl:mt-1 flex-wrap">{chips}</div>}
      </div>
    </div>
  )
  const refChip = (text: string, tone = 'text-[var(--fg-4)] bg-gray-500/10') =>
    <span key={text} className={`text-[10px] px-1.5 py-0.5 rounded leading-none shrink-0 ${tone}`}>{text}</span>
  const partyCell = (name: string, sub?: string) => (
    <div className="min-w-0">
      <p className="text-[var(--fg-1)] font-medium truncate">{name}</p>
      <p className="text-[11px] text-[var(--fg-4)] truncate">{sub || '-'}</p>
    </div>
  )
  const statusText = (s: string) => t((STATUS_CONFIG[s]?.labelKey ?? s) as any)
  const deadView = (stages: string[], s: string): StageView | null =>
    ['CANCELLED', 'REJECTED', 'EXPIRED'].includes(s) ? { stages, idx: 0, dead: statusText(s) } : null
  const cancelledStep: NextStep = { kind: 'locked', label: t('purchase.nextStep.cancelled') }
  const viewItem = (open: () => void) => ({ label: t('sales.viewDetails'), onClick: open })

  // ── Quotations ─────────────────────────────────────────────────────────────
  const QuotationsContent = () => {
    const filtered = filterItems(quotations, ['quotation_number', 'customer_name'], 'quotation_date')
    const items = paginate(filtered)
    const qtNextStatus: Record<string, { status: string; label: string; color: string }> = {
      DRAFT: { status: 'SENT', label: t('sales.actions.sendQuotation'), color: 'text-blue-400 bg-blue-500/10 hover:bg-[var(--info-soft)]' },
      SENT:  { status: 'ACCEPTED', label: t('sales.status.approved'), color: 'text-success bg-success/10 hover:bg-[var(--success-soft)]' },
    }
    const qtSO = (q: Quotation) => salesOrders.find(so => so.quotation_number === q.quotation_number && so.status !== 'CANCELLED')
    const qtStages = [t('sales.stage.qt.draft'), t('sales.stage.qt.sent'), t('sales.stage.qt.accepted'), t('sales.stage.qt.converted')]
    const qtNext = (q: Quotation, so?: SalesOrder): NextStep => {
      if (so) return { kind: 'done', label: t('sales.nextStep.soCreated'), docNumber: so.so_number, onClick: () => setDetailSO(so) }
      const n = qtNextStatus[q.status]
      if (n) return { kind: 'action', label: n.label, onClick: () => handleUpdateQTStatus(q.id, n.status) }
      if (q.status === 'ACCEPTED') return { kind: 'action', label: t('sales.actions.convertToSOFull'), onClick: () => handleConvertQtToSO(q) }
      return cancelledStep
    }
    return (
      <div className="space-y-3">
        {ListToolbar({ rows: searchItems(quotations, ['quotation_number', 'customer_name'], 'quotation_date'), placeholder: t('sales.searchQuotation'), action: (
          <>
            <button onClick={() => setActiveTab('templates')}
              className="flex items-center gap-1.5 px-3 py-2 bg-[var(--bg)] border border-[var(--border)] rounded-lg text-[var(--fg-2)] hover:border-phopy-indigo text-sm">
              <LayoutTemplate className="w-4 h-4" /> {t('sales.common.template')}
            </button>
            <button onClick={handleCreateQuotation}
              className="flex items-center gap-1.5 px-4 py-2 bg-phopy-indigo text-white font-semibold rounded-lg hover:bg-phopy-indigo/80 text-sm">
              <Plus className="w-4 h-4" /> {t('sales.createQuotation')}
            </button>
          </>
        ) })}

        {filtered.length === 0 ? (
          <div className="text-center py-16 text-[var(--fg-4)]"><FileText className="w-10 h-10 mx-auto mb-3 opacity-30" /><p>{t('sales.emptyQuotation')}</p></div>
        ) : viewMode === 'list' ? (
          docList([sortLabel(t('sales.common.number'), 'quotation_number'), sortLabel(t('sales.common.customer'), 'customer_name'), sortLabel(t('sales.common.date'), 'quotation_date'), sortLabel(t('sales.common.total'), 'total_amount', 'right')],
            items.map((q, i) => {
              const so = qtSO(q)
              const expired = q.expiry_date && q.expiry_date.slice(0, 10) < todayStr()
              const dueOverdue = !!(q.due_date && q.due_date.slice(0, 10) < todayStr() && ['DRAFT', 'SENT'].includes(q.status) && !so)
              const open = () => handleViewDetail(q, t('sales.docType.quotation'))
              return docRow(q.id, i, open, {
                number: docNo(q.quotation_number),
                party: partyCell(q.customer_name, q.customer_code),
                date: <>{formatDate(q.quotation_date)}{q.expiry_date && <p className={`text-[10px] ${expired ? 'text-danger' : 'text-[var(--fg-4)]'}`}>{t('sales.common.expiryDate')} {formatDate(q.expiry_date)}</p>}{q.due_date && <p className={`text-[10px] ${dueOverdue ? 'text-danger' : 'text-[var(--fg-4)]'}`}>{t('sales.common.dueDatePayment')} {formatDate(q.due_date)}</p>}</>,
                progress: <StagePips view={deadView(qtStages, q.status) ?? { stages: qtStages, idx: q.status === 'DRAFT' ? 0 : q.status === 'SENT' ? 1 : so ? 3 : 2 }} />,
                total: formatCurrency(q.total_amount),
                next: <NextStepCell step={qtNext(q, so)} />,
                menu: <RowMenu label={t('purchase.rowMenu.more')} items={[
                  viewItem(open),
                  ...(['DRAFT', 'SENT'].includes(q.status) ? [{ label: t('sales.common.edit'), onClick: () => handleEditQT(q) }] : []),
                  ...(q.status === 'DRAFT' ? [{ label: t('sales.common.delete'), onClick: () => handleDeleteQuotation(q.id), danger: true }] : []),
                ]} />,
              })
            }), filtered.length)
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
            {items.map((q, i) => {
              const so = qtSO(q)
              const isExpired = q.expiry_date && q.expiry_date.slice(0, 10) < todayStr()
              const isDueOverdue = !!(q.due_date && q.due_date.slice(0, 10) < todayStr() && ['DRAFT', 'SENT'].includes(q.status) && !so)
              const next = qtNextStatus[q.status]
              return (
                <motion.div key={q.id}
                  initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: i * 0.04 }}
                  role="button" tabIndex={0} onClick={() => handleViewDetail(q, t('sales.docType.quotation'))}
                  onKeyDown={e => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); handleViewDetail(q, t('sales.docType.quotation')) } }}
                  className="bg-[var(--surface)] border border-[var(--border)] rounded-xl p-4 hover:border-phopy-indigo/50 transition-colors cursor-pointer">
                  <div className="flex justify-between items-start mb-3">
                    <div>
                      <p className="font-mono text-sm font-semibold text-[var(--primary)]">{q.quotation_number}</p>
                      <p className="text-[var(--fg-1)] font-medium mt-0.5">{q.customer_name}</p>
                      <p className="text-xs text-[var(--fg-4)]">{q.customer_code}</p>
                    </div>
                    <StatusBadge status={q.status} />
                  </div>
                  <div className="grid grid-cols-2 gap-x-4 gap-y-1 text-xs text-[var(--fg-3)] mb-3">
                    <span>{t('sales.common.date')} <span className="text-[var(--fg-2)]">{formatDate(q.quotation_date)}</span></span>
                    <span>{t('sales.common.expiryDate')} <span className={isExpired ? 'text-danger font-medium' : 'text-[var(--fg-2)]'}>{formatDate(q.expiry_date)}</span></span>
                    {q.due_date && <span className="col-span-2">{t('sales.common.dueDatePayment')} <span className={isDueOverdue ? 'text-danger font-medium' : 'text-[var(--fg-2)]'}>{formatDate(q.due_date)}</span></span>}
                    <span>{t('sales.common.itemCount', { count: q.item_count })}</span>
                    <span className="text-right font-semibold text-[var(--fg-1)]">{formatCurrency(q.total_amount)}</span>
                  </div>
                  <div className="flex gap-2 pt-3 border-t border-[var(--border)]/50" onClick={e => e.stopPropagation()}>
                    <button onClick={e => { e.stopPropagation(); handleViewDetail(q, t('sales.docType.quotation')) }}
                      className="flex-1 py-1.5 text-xs text-[var(--fg-2)] bg-[var(--bg)] rounded-lg hover:text-[var(--fg-1)] transition-colors">
                      {t('sales.viewDetails')}
                    </button>
                    {['DRAFT', 'SENT'].includes(q.status) && (
                      <button onClick={e => { e.stopPropagation(); handleEditQT(q) }}
                        className="px-3 py-1.5 text-xs text-warning bg-[var(--warning-soft)] rounded-lg flex items-center gap-1" title={t('sales.common.edit')}>
                        <Pencil className="w-3 h-3" />
                      </button>
                    )}
                    {q.status === 'DRAFT' && (
                      <button onClick={e => { e.stopPropagation(); handleDeleteQuotation(q.id) }}
                        className="px-3 py-1.5 text-xs text-danger bg-[var(--danger-soft)] rounded-lg" title={t('sales.common.delete')}>
                        <Trash2 className="w-3 h-3" />
                      </button>
                    )}
                    {next && (
                      <button onClick={e => { e.stopPropagation(); handleUpdateQTStatus(q.id, next.status) }}
                        className={`flex-1 py-1.5 text-xs rounded-lg flex items-center justify-center gap-1 ${next.color}`}>
                        <CheckCircle className="w-3 h-3" /> {next.label}
                      </button>
                    )}
                    {q.status === 'ACCEPTED' && !convertedQtNumbers.has(q.quotation_number) && (
                      <button onClick={e => { e.stopPropagation(); handleConvertQtToSO(q) }}
                        className="flex-1 py-1.5 text-xs font-medium text-[var(--primary)] bg-phopy-indigo/10 rounded-lg hover:bg-[var(--primary-soft)] flex items-center justify-center gap-1">
                        <ArrowRight className="w-3 h-3" /> {t('sales.actions.convertToSO')}
                      </button>
                    )}
                  </div>
                </motion.div>
              )
            })}
            {Pagination({ total: filtered.length })}
          </div>
        )}
      </div>
    )
  }

  // ── Sales Orders ───────────────────────────────────────────────────────────
  const SO_DELIVERY_STEPS = [
    { status: 'DRAFT',      label: t('sales.status.draft'),        color: 'text-[var(--fg-3)]' },
    { status: 'CONFIRMED',  label: t('sales.status.confirmed2'),       color: 'text-blue-400' },
    { status: 'PROCESSING', label: t('sales.status.preparing'),      color: 'text-warning' },
    { status: 'READY',      label: t('sales.status.readyToShip'),          color: 'text-purple-400' },
    { status: 'DELIVERED',  label: t('sales.status.sent'),           color: 'text-success' },
    { status: 'COMPLETED',  label: t('sales.status.completed'),         color: 'text-success' },
  ]

  const OrdersContent = () => {
    const filtered = filterItems(salesOrders, ['so_number', 'customer_name'], 'order_date')
    const items = paginate(filtered)
    const soNextStatus: Record<string, { status: string; label: string; color: string }> = {
      DRAFT:      { status: 'CONFIRMED',  label: t('sales.status.confirmed'),       color: 'text-blue-400 bg-blue-500/10 hover:bg-[var(--info-soft)]' },
      CONFIRMED:  { status: 'PROCESSING', label: t('sales.status.prepareGoods'), color: 'text-warning bg-[var(--warning-soft)] hover:bg-[var(--warning-soft)]' },
      PROCESSING: { status: 'READY',      label: t('sales.status.readyToShip'),     color: 'text-purple-400 bg-purple-500/10 hover:bg-purple-500/20' },
      READY:      { status: 'DELIVERED',  label: t('sales.status.delivered'),  color: 'text-success bg-success/10 hover:bg-[var(--success-soft)]' },
      // PARTIAL เคยเป็นทางตัน (ไม่มีปุ่มพาไปต่อ) — ให้เดินต่อแบบเดียวกับ READY (สี/ป้ายเดียวกัน)
      PARTIAL:    { status: 'DELIVERED',  label: t('sales.status.delivered'),  color: 'text-success bg-success/10 hover:bg-[var(--success-soft)]' },
      DELIVERED:  { status: 'COMPLETED',  label: t('sales.status.completed'),   color: 'text-success bg-success/10 hover:bg-[var(--success-soft)]' },
    }
    const soStages = SO_DELIVERY_STEPS.map(s => s.label)
    // ขั้นต่อไปของใบสั่งขาย: เดินสถานะส่งของก่อน · ส่งจบแล้วค่อยเป็นเรื่องใบแจ้งหนี้/เก็บเงิน
    const soNext = (o: SalesOrder): NextStep => {
      if (o.status === 'CANCELLED') return cancelledStep
      const inv = invoices.find(i => i.so_number === o.so_number && i.status !== 'CANCELLED')
      if (o.status === 'COMPLETED' && o.payment_status === 'PAID' && inv)
        return { kind: 'done', label: t('purchase.nextStep.cycleClosed'), docNumber: inv.invoice_number, onClick: () => setDetailInv(inv) }
      const n = soNextStatus[o.status]
      if (n) return { kind: 'action', label: n.label, onClick: () => handleUpdateSOStatus(o.id, n.status) }
      if (o.status !== 'COMPLETED') return { kind: 'locked', label: statusText(o.status) }
      if (inv) return { kind: 'done', label: t('sales.nextStep.invoiced'), docNumber: inv.invoice_number, onClick: () => setDetailInv(inv) }
      return { kind: 'action', label: t('sales.actions.createInvoice'), onClick: () => handleCreateInvoiceFromSO(o) }
    }

    return (
      <div className="space-y-3">
        {ListToolbar({ rows: searchItems(salesOrders, ['so_number', 'customer_name', 'customer_po_number'], 'order_date'), placeholder: t('sales.searchOrder'), action: (
          <>
            <button onClick={handleCreateSalesOrder}
              className="flex items-center gap-1.5 px-4 py-2 bg-phopy-indigo text-white font-semibold rounded-lg hover:bg-phopy-indigo/80 text-sm">
              <Plus className="w-4 h-4" /> {t('sales.createOrder')}
            </button>
          </>
        ) })}

        {filtered.length === 0 ? (
          <div className="text-center py-16 text-[var(--fg-4)]"><ShoppingCart className="w-10 h-10 mx-auto mb-3 opacity-30" /><p>{t('sales.emptyOrder')}</p></div>
        ) : viewMode === 'list' ? (
          docList([sortLabel(t('sales.common.number'), 'so_number'), sortLabel(t('sales.common.customer'), 'customer_name'), sortLabel(t('sales.common.orderDate'), 'order_date'), sortLabel(t('sales.common.total'), 'total_amount', 'right')],
            items.map((order, i) => {
              const stepIdx = SO_DELIVERY_STEPS.findIndex(s => s.status === order.status)
              const isLate = order.delivery_date && order.delivery_date.slice(0, 10) < todayStr() && order.status !== 'DELIVERED' && order.status !== 'COMPLETED'
              const isDueOverdue = !!(order.due_date && order.due_date.slice(0, 10) < todayStr() && order.status !== 'CANCELLED' && order.payment_status !== 'PAID')
              const orderDOs = doBySoNumber.get(order.so_number) || []
              const hasDO = orderDOs.some(d => d.status !== 'CANCELLED')
              const doShipped = orderDOs.filter(d => d.status === 'SHIPPED').length
              const doDraft = orderDOs.filter(d => d.status === 'DRAFT').length
              const invCount = invCountBySoNumber.get(order.so_number) || 0
              const billable = ['CONFIRMED', 'PROCESSING', 'READY', 'PARTIAL', 'DELIVERED', 'COMPLETED'].includes(order.status)
              const open = () => handleViewDetail(order, t('sales.docType.salesOrder'))
              return docRow(order.id, i, open, {
                number: docNo(order.so_number, (order.quotation_number || doShipped || doDraft || invCount) ? <>
                  {order.quotation_number && refChip(`QT: ${order.quotation_number}`)}
                  {doShipped > 0 && refChip(`DO ×${doShipped}`, 'text-blue-400 bg-blue-500/10')}
                  {doDraft > 0 && refChip(`DO ${t('sales.creditNoteStatus.draft')} ×${doDraft}`, 'text-warning bg-[var(--warning-soft)]')}
                  {invCount > 0 && refChip(`INV ×${invCount}`, 'text-[var(--primary)] bg-phopy-indigo/10')}
                </> : null),
                party: partyCell(order.customer_name, order.customer_code),
                date: <>{formatDate(order.order_date)}{order.delivery_date && <p className={`text-[10px] ${isLate ? 'text-danger' : 'text-[var(--fg-4)]'}`}>{t('sales.common.deliveryDate')} {formatDate(order.delivery_date)}</p>}{order.due_date && <p className={`text-[10px] ${isDueOverdue ? 'text-danger' : 'text-[var(--fg-4)]'}`}>{t('sales.common.dueDatePayment')} {formatDate(order.due_date)}</p>}{order.customer_po_number && <p className="text-[10px] text-[var(--fg-4)]">{t('sales.common.customerPoShort', 'PO ลูกค้า')}: {order.customer_po_number}</p>}</>,
                progress: <>
                  <StagePips view={deadView(soStages, order.status) ?? { stages: soStages, idx: stepIdx < 0 ? (order.status === 'PARTIAL' ? 3 : 0) : stepIdx }} />
                  {(order.pending_qty ?? 0) > 0 && <p className="text-[10px] text-warning">{t('sales.statusBadge.pendingDelivery', { count: order.pending_qty })}</p>}
                </>,
                total: <>{formatCurrency(order.total_amount)}<div className="mt-1"><StatusBadge payment status={order.payment_status} /></div></>,
                next: <NextStepCell step={soNext(order)} />,
                menu: <RowMenu label={t('purchase.rowMenu.more')} items={[
                  viewItem(open),
                  ...(order.status === 'DRAFT' ? [{ label: t('sales.common.edit'), onClick: () => handleEditSO(order) }] : []),
                  ...(billable ? [{ label: t('sales.actions.createInvoice'), onClick: () => handleCreateInvoiceFromSO(order) }] : []),
                  ...(!hasDO && billable ? [{ label: t('sales.actions.issueDeliveryOrder'), onClick: () => handleIssueDeliveryOrder(order.id) }] : []),
                  ...(order.status === 'DRAFT' ? [{ label: t('sales.common.delete'), onClick: () => handleDeleteSO(order.id), danger: true }] : []),
                ]} />,
              })
            }), filtered.length)
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
            {items.map((order, i) => {
              const step = SO_DELIVERY_STEPS.find(s => s.status === order.status)
              const stepIdx = SO_DELIVERY_STEPS.findIndex(s => s.status === order.status)
              const isLate = order.delivery_date && order.delivery_date.slice(0, 10) < todayStr() && order.status !== 'DELIVERED' && order.status !== 'COMPLETED'
              const isDueOverdue = !!(order.due_date && order.due_date.slice(0, 10) < todayStr() && order.status !== 'CANCELLED' && order.payment_status !== 'PAID')
              const next = soNextStatus[order.status]
              const orderDOs = doBySoNumber.get(order.so_number) || []
              const hasDO = orderDOs.some(d => d.status !== 'CANCELLED')
              return (
                <motion.div key={order.id}
                  initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: i * 0.04 }}
                  role="button" tabIndex={0} onClick={() => handleViewDetail(order, t('sales.docType.salesOrder'))}
                  onKeyDown={e => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); handleViewDetail(order, t('sales.docType.salesOrder')) } }}
                  className="bg-[var(--surface)] border border-[var(--border)] rounded-xl p-4 hover:border-purple-500/40 transition-colors cursor-pointer">
                  <div className="flex justify-between items-start mb-2">
                    <div>
                      <button onClick={e => { e.stopPropagation(); handleViewDetail(order, t('sales.docType.salesOrder')) }} className="font-mono text-sm font-semibold text-purple-400 hover:underline" title={t('sales.viewDetails')}>{order.so_number}</button>
                      <div className="flex items-center gap-1 mt-1 flex-wrap">
                        {order.quotation_number && (
                          <span className="text-[10px] text-[var(--fg-4)] bg-gray-500/10 px-1.5 py-0.5 rounded">QT: {order.quotation_number}</span>
                        )}
                        {(() => {
                          const doAll = orderDOs
                          const doDraft = doAll.filter(d => d.status === 'DRAFT')
                          const doShipped = doAll.filter(d => d.status === 'SHIPPED')
                          return (<>
                            {doShipped.length > 0 && (
                              <span className="text-[10px] text-blue-400 bg-blue-500/10 px-1.5 py-0.5 rounded">DO ×{doShipped.length}</span>
                            )}
                            {doDraft.length > 0 && (
                              <span className="text-[10px] text-warning bg-[var(--warning-soft)] px-1.5 py-0.5 rounded">DO {t('sales.creditNoteStatus.draft')} ×{doDraft.length}</span>
                            )}
                          </>)
                        })()}
                        {(() => { const invCount = invCountBySoNumber.get(order.so_number) || 0; return invCount > 0 ? (
                          <span className="text-[10px] text-[var(--primary)] bg-phopy-indigo/10 px-1.5 py-0.5 rounded">INV ×{invCount}</span>
                        ) : null })()}
                      </div>
                      <p className="text-[var(--fg-1)] font-medium mt-0.5">{order.customer_name}</p>
                      <p className="text-xs text-[var(--fg-4)]">{order.customer_code}</p>
                    </div>
                    <StatusBadge payment status={order.payment_status} />
                  </div>
                  {/* Delivery progress bar */}
                  <div className="flex items-center gap-0.5 my-2">
                    {SO_DELIVERY_STEPS.slice(0, 5).map((s, idx) => (
                      <div key={s.status} className={`h-1.5 rounded-full flex-1 ${idx <= stepIdx ? 'bg-phopy-indigo' : 'bg-[var(--border)]'}`} />
                    ))}
                  </div>
                  <p className={`text-xs font-medium mb-2 ${step?.color || 'text-[var(--fg-3)]'}`}>{step?.label ?? t((STATUS_CONFIG[order.status]?.labelKey ?? order.status) as any)}{(order.pending_qty ?? 0) > 0 ? ` · ${t('sales.statusBadge.pendingDelivery', { count: order.pending_qty })}` : ''}</p>
                  <div className="grid grid-cols-2 gap-x-4 gap-y-1 text-xs text-[var(--fg-3)] mb-3">
                    <span>{t('sales.common.orderDate')} <span className="text-[var(--fg-2)]">{formatDate(order.order_date)}</span></span>
                    <span>{t('sales.common.deliveryDate')} <span className={isLate ? 'text-danger font-medium' : 'text-[var(--fg-2)]'}>{formatDate(order.delivery_date)}{isLate ? <AlertTriangle className="w-3 h-3 inline" /> : ''}</span></span>
                    {order.due_date && <span className="col-span-2">{t('sales.common.dueDatePayment')} <span className={isDueOverdue ? 'text-danger font-medium' : 'text-[var(--fg-2)]'}>{formatDate(order.due_date)}</span></span>}
                    {order.customer_po_number && <span className="col-span-2">{t('sales.common.customerPoShort', 'PO ลูกค้า')}: <span className="text-[var(--fg-2)] font-mono">{order.customer_po_number}</span></span>}
                    <span>{t('sales.common.itemCount', { count: order.item_count })}</span>
                    <span className="text-right font-semibold text-[var(--fg-1)]">{formatCurrency(order.total_amount)}</span>
                  </div>
                  <div className="flex gap-2 pt-3 border-t border-[var(--border)]/50" onClick={e => e.stopPropagation()}>
                    <button onClick={e => { e.stopPropagation(); handleViewDetail(order, t('sales.docType.salesOrder')) }}
                      className="flex-1 py-1.5 text-xs text-[var(--fg-2)] bg-[var(--bg)] rounded-lg hover:text-[var(--fg-1)] transition-colors">
                      {t('sales.viewDetails')}
                    </button>
                    {order.status === 'DRAFT' && (
                      <button onClick={e => { e.stopPropagation(); handleEditSO(order) }}
                        className="px-3 py-1.5 text-xs text-warning bg-[var(--warning-soft)] rounded-lg flex items-center gap-1" title={t('sales.common.edit')}>
                        <Pencil className="w-3 h-3" />
                      </button>
                    )}
                    {order.status === 'DRAFT' && (
                      <button onClick={e => { e.stopPropagation(); handleDeleteSO(order.id) }}
                        className="px-3 py-1.5 text-xs text-danger bg-[var(--danger-soft)] rounded-lg flex items-center gap-1" title={t('sales.common.delete')}>
                        <Trash2 className="w-3 h-3" />
                      </button>
                    )}
                    {next && (
                      <button onClick={e => { e.stopPropagation(); handleUpdateSOStatus(order.id, next.status) }}
                        className={`flex-1 py-1.5 text-xs rounded-lg flex items-center justify-center gap-1 ${next.color}`}>
                        <CheckCircle className="w-3 h-3" /> {next.label}
                      </button>
                    )}
                    {['CONFIRMED','PROCESSING','READY','PARTIAL','DELIVERED','COMPLETED'].includes(order.status) && (
                      <button onClick={e => { e.stopPropagation(); handleCreateInvoiceFromSO(order) }}
                        className="flex-1 py-1.5 text-xs text-warning bg-[var(--warning-soft)] rounded-lg hover:bg-[var(--warning-soft)] flex items-center justify-center gap-1">
                        <Receipt className="w-3 h-3" /> {t('sales.actions.createInvoiceShort')}
                      </button>
                    )}
                    {!hasDO && ['CONFIRMED','PROCESSING','READY','PARTIAL','DELIVERED','COMPLETED'].includes(order.status) && (
                      <button onClick={e => { e.stopPropagation(); handleIssueDeliveryOrder(order.id) }}
                        className="px-3 py-1.5 text-xs text-blue-400 bg-blue-500/10 rounded-lg hover:bg-[var(--info-soft)] flex items-center gap-1" title={t('sales.actions.issueDeliveryOrder')}>
                        <Package className="w-3 h-3" />
                      </button>
                    )}
                  </div>
                </motion.div>
              )
            })}
            {Pagination({ total: filtered.length })}
          </div>
        )}
      </div>
    )
  }

  // ── Invoices ───────────────────────────────────────────────────────────────
  const InvoicesContent = () => {
    const filtered = filterItems(invoices, ['invoice_number', 'customer_name'], 'invoice_date')
    const items = paginate(filtered)
    const invStages = [t('sales.stage.inv.issued'), t('sales.stage.inv.partial'), t('sales.stage.inv.paid')]
    return (
      <div className="space-y-3">
        {ListToolbar({ rows: searchItems(invoices, ['invoice_number', 'customer_name'], 'invoice_date'), placeholder: t('sales.searchInvoice'), action: (
          <>
            <button onClick={handleCreateInvoice}
              className="flex items-center gap-1.5 px-4 py-2 bg-phopy-indigo text-white font-semibold rounded-lg hover:bg-phopy-indigo/80 text-sm">
              <Plus className="w-4 h-4" /> {t('sales.createInvoice')}
            </button>
          </>
        ) })}

        {filtered.length === 0 ? (
          <div className="text-center py-16 text-[var(--fg-4)]">
            <Receipt className="w-10 h-10 mx-auto mb-3 opacity-30" />
            <p>{t('sales.emptyInvoice')}</p>
          </div>
        ) : viewMode === 'list' ? (
          docList([sortLabel(t('sales.common.number'), 'invoice_number'), sortLabel(t('sales.common.customer'), 'customer_name'), sortLabel(t('sales.common.date'), 'invoice_date'), sortLabel(t('sales.common.total'), 'total_amount', 'right')],
            items.map((inv, i) => {
              const cancelled = inv.status === 'CANCELLED'
              const isOverdue = inv.payment_status === 'OVERDUE'
              const isDuePast = !cancelled && inv.payment_status !== 'PAID' && (isOverdue || !!(inv.due_date && inv.due_date.slice(0, 10) < todayStr()))
              const isUnpaid = (inv.payment_status === 'UNPAID' || inv.payment_status === 'PARTIAL' || isOverdue) && !cancelled
              const qtNo = inv.so_number ? soByNumber.get(inv.so_number)?.quotation_number : undefined
              const open = () => handleViewDetail(inv, t('sales.docType.invoice'))
              return docRow(inv.id, i, open, {
                number: docNo(inv.invoice_number, inv.so_number ? <>
                  {refChip(inv.so_number, 'text-purple-400 bg-purple-500/10')}
                  {qtNo && refChip(qtNo)}
                </> : null),
                party: partyCell(inv.customer_name, inv.customer_code),
                date: <>{formatDate(inv.invoice_date)}{inv.due_date && <p className={`text-[10px] ${isDuePast ? 'text-danger' : 'text-[var(--fg-4)]'}`}>{t('sales.common.dueDate')} {formatDate(inv.due_date)}</p>}</>,
                progress: <StagePips view={cancelled ? { stages: invStages, idx: 0, dead: statusText('CANCELLED') }
                  : { stages: invStages, idx: inv.payment_status === 'PAID' ? 2 : inv.payment_status === 'PARTIAL' ? 1 : 0 }} />,
                total: <>{formatCurrency(inv.total_amount)}{!cancelled && inv.balance_amount > 0 && <p className="text-[10px] text-danger">{t('sales.common.balance')} {formatCurrency(inv.balance_amount)}</p>}</>,
                next: <NextStepCell step={cancelled ? cancelledStep
                  : isUnpaid ? { kind: 'action', label: t('sales.actions.collectPayment'), onClick: () => handleRecordPayment(inv) }
                  : { kind: 'done', label: t('sales.nextStep.fullyCollected') }} />,
                menu: <RowMenu label={t('purchase.rowMenu.more')} items={[viewItem(open)]} />,
              })
            }), filtered.length)
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
            {items.map((inv, i) => {
              const isOverdue = inv.payment_status === 'OVERDUE'
              const isDuePast = inv.status !== 'CANCELLED' && inv.payment_status !== 'PAID' && (isOverdue || !!(inv.due_date && inv.due_date.slice(0, 10) < todayStr()))
              const isUnpaid  = (inv.payment_status === 'UNPAID' || inv.payment_status === 'PARTIAL' || isOverdue) && inv.status !== 'CANCELLED'
              return (
                <motion.div key={inv.id}
                  initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: i * 0.04 }}
                  role="button" tabIndex={0} onClick={() => handleViewDetail(inv, t('sales.docType.invoice'))}
                  onKeyDown={e => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); handleViewDetail(inv, t('sales.docType.invoice')) } }}
                  className={`bg-[var(--surface)] border rounded-xl p-4 hover:brightness-105 transition-all cursor-pointer ${isDuePast ? 'border-danger/40' : 'border-[var(--border)] hover:border-phopy-indigo/50'}`}>
                  <div className="flex justify-between items-start mb-3">
                    <div>
                      <p className="font-mono text-sm font-semibold text-warning">{inv.invoice_number}</p>
                      <div className="flex items-center gap-1 mt-1 flex-wrap">
                        {inv.so_number && (
                          <>
                            <span className="text-[10px] text-purple-400 bg-purple-500/10 px-1.5 py-0.5 rounded">{inv.so_number}</span>
                            {(() => {
                              const so = soByNumber.get(inv.so_number)
                              return so?.quotation_number ? (
                                <span className="text-[10px] text-[var(--fg-4)] bg-gray-500/10 px-1.5 py-0.5 rounded">{so.quotation_number}</span>
                              ) : null
                            })()}
                          </>
                        )}
                      </div>
                      <p className="text-[var(--fg-1)] font-medium mt-0.5">{inv.customer_name}</p>
                      <p className="text-xs text-[var(--fg-4)]">{inv.customer_code}</p>
                    </div>
                    <StatusBadge payment status={inv.status === 'CANCELLED' ? 'CANCELLED' : inv.payment_status} />
                  </div>
                  <div className="grid grid-cols-2 gap-x-4 gap-y-1 text-xs text-[var(--fg-3)] mb-3">
                    <span>{t('sales.common.date')} <span className="text-[var(--fg-2)]">{formatDate(inv.invoice_date)}</span></span>
                    <span>{t('sales.common.dueDate')} <span className={isDuePast ? 'text-danger font-medium' : 'text-[var(--fg-2)]'}>{formatDate(inv.due_date || '')}</span></span>
                    <span>{t('sales.common.total')} <span className="text-[var(--fg-1)] font-medium">{formatCurrency(inv.total_amount)}</span></span>
                    <span className="text-right">
                      {t('sales.common.balance')} <span className={inv.status !== 'CANCELLED' && inv.balance_amount > 0 ? 'text-danger font-semibold' : 'text-success font-semibold'}>
                        {formatCurrency(inv.status === 'CANCELLED' ? 0 : inv.balance_amount)}
                      </span>
                    </span>
                  </div>
                  <div className="flex gap-2 pt-3 border-t border-[var(--border)]/50" onClick={e => e.stopPropagation()}>
                    <button onClick={e => { e.stopPropagation(); handleViewDetail(inv, t('sales.docType.invoice')) }}
                      className="flex-1 py-1.5 text-xs text-[var(--fg-2)] bg-[var(--bg)] rounded-lg hover:text-[var(--fg-1)] transition-colors">
                      {t('sales.viewDetails')}
                    </button>
                    {isUnpaid && (
                      <button onClick={e => { e.stopPropagation(); handleRecordPayment(inv) }}
                        className="flex-1 py-1.5 text-xs font-medium text-success bg-success/10 rounded-lg hover:bg-[var(--success-soft)] transition-colors flex items-center justify-center gap-1">
                        <DollarSign className="w-3 h-3" /> {t('sales.actions.collectPayment')}
                      </button>
                    )}
                  </div>
                </motion.div>
              )
            })}
            {Pagination({ total: filtered.length })}
          </div>
        )}
      </div>
    )
  }

  // ── Credit Notes ───────────────────────────────────────────────────────────
  const CreditNotesContent = () => {
    const filtered = filterItems(creditNotes, ['cn_number', 'customer_name'], 'credit_date')
    const items = paginate(filtered)
    return (
      <div className="space-y-3">
        {ListToolbar({ rows: searchItems(creditNotes, ['cn_number', 'customer_name'], 'credit_date'), placeholder: t('sales.searchCreditNote'), action: (
          <button onClick={handleCreateCreditNote}
            className="flex items-center gap-1.5 px-4 py-2 bg-red-500/80 text-white font-semibold rounded-lg hover:bg-red-500 text-sm">
            <Plus className="w-4 h-4" /> {t('sales.createCreditNote')}
          </button>
        ) })}

        {filtered.length === 0 ? (
          <div className="text-center py-16 text-[var(--fg-4)]">
            <RotateCcw className="w-10 h-10 mx-auto mb-3 opacity-30" />
            <p>{t('sales.emptyCreditNote')}</p>
          </div>
        ) : viewMode === 'list' ? (
          docList([sortLabel(t('sales.common.number'), 'cn_number'), sortLabel(t('sales.common.customer'), 'customer_name'), sortLabel(t('sales.common.date'), 'credit_date'), sortLabel(t('sales.common.amount'), 'total_amount', 'right')],
            items.map((cn, i) => {
              const open = () => handleViewDetail(cn, t('sales.docType.creditNote'))
              return docRow(cn.id, i, open, {
                number: docNo(cn.cn_number, cn.invoice_number ? refChip(`INV: ${cn.invoice_number}`) : cn.advance_number ? refChip(`ADV: ${cn.advance_number}`, 'text-cyan-400 bg-cyan-500/10') : null),
                party: partyCell(cn.customer_name, cn.reason),
                date: formatDate(cn.credit_date),
                progress: <StatusBadge status={cn.status} />,
                total: <span className="text-danger">-{formatCurrency(cn.total_amount)}</span>,
                menu: <RowMenu label={t('purchase.rowMenu.more')} items={[
                  viewItem(open),
                  ...(cn.status === 'DRAFT' ? [{ label: t('sales.common.delete'), onClick: () => handleDeleteCreditNote(cn.id), danger: true }] : []),
                ]} />,
              })
            }), filtered.length)
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
            {items.map((cn, i) => (
              <motion.div key={cn.id}
                initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: i * 0.04 }}
                role="button" tabIndex={0} onClick={() => handleViewDetail(cn, t('sales.docType.creditNote'))}
                onKeyDown={e => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); handleViewDetail(cn, t('sales.docType.creditNote')) } }}
                className="bg-[var(--surface)] border border-[var(--border)] rounded-xl p-4 hover:border-danger/40 transition-colors cursor-pointer">
                <div className="flex justify-between items-start mb-3">
                  <div>
                    <p className="font-mono text-sm font-semibold text-danger">{cn.cn_number}</p>
                    <p className="text-xs text-[var(--fg-4)]">{cn.invoice_number ? `INV: ${cn.invoice_number}` : cn.advance_number ? `ADV: ${cn.advance_number}` : ''}</p>
                    <p className="text-[var(--fg-1)] font-medium mt-0.5">{cn.customer_name}</p>
                    <p className="text-xs text-[var(--fg-4)]">{cn.customer_code}</p>
                  </div>
                  <StatusBadge status={cn.status} />
                </div>
                <div className="grid grid-cols-2 gap-x-4 gap-y-1 text-xs text-[var(--fg-3)] mb-3">
                  <span>{t('sales.common.date')} <span className="text-[var(--fg-2)]">{formatDate(cn.credit_date)}</span></span>
                  <span className="text-right font-semibold text-danger">-{formatCurrency(cn.total_amount)}</span>
                  <span className="col-span-2 text-[var(--fg-3)]">{t('sales.common.reason')} {cn.reason}</span>
                </div>
                <div className="pt-3 border-t border-[var(--border)]/50 flex gap-2" onClick={e => e.stopPropagation()}>
                  <button onClick={e => { e.stopPropagation(); handleViewDetail(cn, t('sales.docType.creditNote')) }}
                    className="flex-1 py-1.5 text-xs text-[var(--fg-2)] bg-[var(--bg)] rounded-lg hover:text-[var(--fg-1)] transition-colors">
                    {t('sales.viewDetails')}
                  </button>
                  {cn.status === 'DRAFT' && (
                    <button onClick={e => { e.stopPropagation(); handleDeleteCreditNote(cn.id) }} title={t('sales.common.delete')}
                      className="px-3 py-1.5 text-xs text-danger bg-[var(--danger-soft)] rounded-lg transition-colors">
                      <Trash2 className="w-3 h-3" />
                    </button>
                  )}
                </div>
              </motion.div>
            ))}
            {Pagination({ total: filtered.length })}
          </div>
        )}
      </div>
    )
  }

  // ── Backorders ─────────────────────────────────────────────────────────────
  const BackordersContent = () => {
    const filtered = filterItems(backorders, ['bo_number', 'customer_name'])
    const items = paginate(filtered)
    return (
      <div className="space-y-3">
        {ListToolbar({ rows: searchItems(backorders, ['bo_number', 'customer_name']), placeholder: t('sales.search.backorder'), action: (
          <button onClick={handleCreateBackorder}
            className="flex items-center gap-1.5 px-4 py-2 bg-orange-500/80 text-white font-semibold rounded-lg hover:bg-orange-500 text-sm">
            <Plus className="w-4 h-4" /> {t('sales.createBackorder')}
          </button>
        ) })}

        {filtered.length === 0 ? (
          <div className="text-center py-16 text-[var(--fg-4)]">
            <Package className="w-10 h-10 mx-auto mb-3 opacity-30" />
            <p>{t('sales.emptyBackorder')}</p>
          </div>
        ) : viewMode === 'list' ? (
          docList([sortLabel(t('sales.common.number'), 'bo_number'), sortLabel(t('sales.common.customer'), 'customer_name'), '', ''],
            items.map((bo, i) => {
              const open = () => handleViewDetail(bo, t('sales.docType.backorder'))
              return docRow(bo.id, i, open, {
                number: docNo(bo.bo_number, <>
                  {bo.so_number && refChip(`SO: ${bo.so_number}`, 'text-purple-400 bg-purple-500/10')}
                  {bo.original_do && refChip(`DO: ${bo.original_do}`, 'text-blue-400 bg-blue-500/10')}
                </>),
                party: partyCell(bo.customer_name, bo.customer_code),
                progress: <StatusBadge status={bo.status} />,
                menu: <RowMenu label={t('purchase.rowMenu.more')} items={[viewItem(open)]} />,
              })
            }), filtered.length)
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
            {items.map((bo, i) => (
              <motion.div key={bo.id}
                initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: i * 0.04 }}
                role="button" tabIndex={0} onClick={() => handleViewDetail(bo, t('sales.docType.backorder'))}
                onKeyDown={e => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); handleViewDetail(bo, t('sales.docType.backorder')) } }}
                className="bg-[var(--surface)] border border-[var(--border)] rounded-xl p-4 hover:border-orange-500/40 transition-colors cursor-pointer">
                <div className="flex justify-between items-start mb-3">
                  <div>
                    <p className="font-mono text-sm font-semibold text-warning">{bo.bo_number}</p>
                    <p className="text-xs text-[var(--fg-4)]">SO: {bo.so_number}</p>
                    <p className="text-[var(--fg-1)] font-medium mt-0.5">{bo.customer_name}</p>
                    <p className="text-xs text-[var(--fg-4)]">{bo.customer_code}</p>
                  </div>
                  <StatusBadge status={bo.status} />
                </div>
                {bo.original_do && (
                  <p className="text-xs text-[var(--fg-3)] mb-3">{t('sales.common.originalDO')} <span className="text-[var(--fg-2)]">{bo.original_do}</span></p>
                )}
                <div className="pt-3 border-t border-[var(--border)]/50" onClick={e => e.stopPropagation()}>
                  <button onClick={e => { e.stopPropagation(); handleViewDetail(bo, t('sales.docType.backorder')) }}
                    className="w-full py-1.5 text-xs text-[var(--fg-2)] bg-[var(--bg)] rounded-lg hover:text-[var(--fg-1)] transition-colors">
                    {t('sales.viewDetails')}
                  </button>
                </div>
              </motion.div>
            ))}
            {Pagination({ total: filtered.length })}
          </div>
        )}
      </div>
    )
  }

  // ── Delivery Orders ────────────────────────────────────────────────────────
  const DeliveryOrdersContent = () => {
    const filtered = filterItems(deliveryOrders, ['do_number', 'customer_name'], 'delivery_date')
    const items = paginate(filtered)
    const doNextStatus: Record<string, { status: string; label: string; color: string }> = {
      DRAFT: { status: 'READY',    label: t('sales.status.readyToShip'),   color: 'text-purple-400 bg-purple-500/10 hover:bg-purple-500/20' },
      READY: { status: 'SHIPPED',  label: t('sales.status.sent'),    color: 'text-blue-400 bg-blue-500/10 hover:bg-[var(--info-soft)]' },
      SHIPPED: { status: 'DELIVERED', label: t('sales.status.delivered'), color: 'text-indigo-400 bg-indigo-500/10 hover:bg-indigo-500/20' },
    }
    const DO_FLOW = ['DRAFT', 'READY', 'SHIPPED', 'DELIVERED']
    const doStages = [t('sales.stage.do.draft'), t('sales.stage.do.ready'), t('sales.stage.do.shipped'), t('sales.stage.do.delivered')]
    return (
      <div className="space-y-3">
        {ListToolbar({ rows: searchItems(deliveryOrders, ['do_number', 'customer_name'], 'delivery_date'), placeholder: t('sales.searchDelivery'), action: (
          <>
            <button onClick={() => toast(t('sales.actions.createDeliveryFromSO'))}
              className="flex items-center gap-1.5 px-4 py-2 bg-phopy-indigo text-white font-semibold rounded-lg hover:bg-phopy-indigo/80 text-sm">
              <Plus className="w-4 h-4" /> {t('sales.createDelivery')}
            </button>
          </>
        ) })}

        {filtered.length === 0 ? (
          <div className="text-center py-16 text-[var(--fg-4)]"><Package className="w-10 h-10 mx-auto mb-3 opacity-30" /><p>{t('sales.emptyDelivery')}</p></div>
        ) : viewMode === 'list' ? (
          docList([sortLabel(t('sales.common.number'), 'do_number'), sortLabel(t('sales.common.customer'), 'customer_name'), sortLabel(t('sales.common.deliveryDate'), 'delivery_date'), ''],
            items.map((do_, i) => {
              const next = doNextStatus[do_.status]
              const open = () => handleViewDetail(do_, t('sales.docType.deliveryOrder'))
              return docRow(do_.id, i, open, {
                number: docNo(do_.do_number, do_.so_number ? refChip(`SO: ${do_.so_number}`, 'text-purple-400 bg-purple-500/10') : null),
                party: partyCell(do_.customer_name, do_.driver_name || do_.customer_code),
                date: formatDate(do_.delivery_date),
                progress: <StagePips view={deadView(doStages, do_.status) ?? { stages: doStages, idx: Math.max(0, DO_FLOW.indexOf(do_.status)) }} />,
                next: <NextStepCell step={do_.status === 'CANCELLED' ? cancelledStep
                  : next ? { kind: 'action', label: next.label, onClick: () => next.status === 'DELIVERED' ? setConfirmDO(do_) : handleUpdateDOStatus(do_.id, next.status) }
                  : { kind: 'done', label: t('sales.nextStep.delivered') }} />,
                menu: <RowMenu label={t('purchase.rowMenu.more')} items={[
                  viewItem(open),
                  ...(['DRAFT', 'READY', 'SHIPPED'].includes(do_.status) ? [{ label: t('sales.do.confirmShip', 'ยืนยันส่งของ'), onClick: () => setConfirmDO(do_) }] : []),
                  ...(do_.status === 'DRAFT' ? [{ label: t('sales.common.delete'), onClick: () => handleDeleteDO(do_.id), danger: true }] : []),
                ]} />,
              })
            }), filtered.length)
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
            {items.map((do_, i) => {
              const next = doNextStatus[do_.status]
              return (
                <motion.div key={do_.id}
                  initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: i * 0.04 }}
                  role="button" tabIndex={0} onClick={() => handleViewDetail(do_, t('sales.docType.deliveryOrder'))}
                  onKeyDown={e => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); handleViewDetail(do_, t('sales.docType.deliveryOrder')) } }}
                  className="bg-[var(--surface)] border border-[var(--border)] rounded-xl p-4 hover:border-blue-500/40 transition-colors cursor-pointer">
                  <div className="flex justify-between items-start mb-3">
                    <div>
                      <p className="font-mono text-sm font-semibold text-blue-400">{do_.do_number}</p>
                      <p className="text-xs text-[var(--fg-4)]">SO: {do_.so_number}</p>
                      <p className="text-[var(--fg-1)] font-medium mt-0.5">{do_.customer_name}</p>
                      <p className="text-xs text-[var(--fg-4)]">{do_.customer_code}</p>
                    </div>
                    <StatusBadge status={do_.status} />
                  </div>
                  <div className="grid grid-cols-2 gap-x-4 gap-y-1 text-xs text-[var(--fg-3)] mb-3">
                    <span>{t('sales.common.deliveryDate')} <span className="text-[var(--fg-2)]">{formatDate(do_.delivery_date)}</span></span>
                    <span className="text-right">{do_.driver_name || '-'}</span>
                  </div>
                  <div className="flex gap-2 pt-3 border-t border-[var(--border)]/50" onClick={e => e.stopPropagation()}>
                    <button onClick={e => { e.stopPropagation(); handleViewDetail(do_, t('sales.docType.deliveryOrder')) }}
                      className="flex-1 py-1.5 text-xs text-[var(--fg-2)] bg-[var(--bg)] rounded-lg hover:text-[var(--fg-1)] transition-colors">
                      {t('sales.viewDetails')}
                    </button>
                    {next && (
                      <button onClick={e => { e.stopPropagation(); next.status === 'DELIVERED' ? setConfirmDO(do_) : handleUpdateDOStatus(do_.id, next.status) }}
                        className={`flex-1 py-1.5 text-xs rounded-lg flex items-center justify-center gap-1 ${next.color}`}>
                        <CheckCircle className="w-3 h-3" /> {next.label}
                      </button>
                    )}
                    {do_.status === 'DRAFT' && (
                      <button onClick={e => { e.stopPropagation(); handleDeleteDO(do_.id) }}
                        className="px-3 py-1.5 text-xs text-danger bg-[var(--danger-soft)] rounded-lg" title={t('sales.common.delete')}>
                        <Trash2 className="w-3 h-3" />
                      </button>
                    )}
                  </div>
                </motion.div>
              )
            })}
            {Pagination({ total: filtered.length })}
          </div>
        )}
      </div>
    )
  }

  // ── Templates ──────────────────────────────────────────────────────────────
  const TemplatesContent = () => (
    <div className="space-y-4">
      <div className="flex justify-between items-center">
        <h2 className="text-base font-semibold text-[var(--fg-1)]">{t('sales.templates.title')}</h2>
        <button onClick={handleCreateTemplate}
          className="flex items-center gap-2 px-4 py-2 bg-phopy-indigo text-white font-semibold rounded-lg hover:bg-phopy-indigo/80 text-sm transition-colors">
          <Plus className="w-4 h-4" /> {t('sales.templates.create')}
        </button>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
        {templates.map((template, i) => (
          <motion.div key={template.id}
            initial={{ opacity: 0, y: 20 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: i * 0.05 }}
            className="bg-[var(--surface)] rounded-xl border border-[var(--border)] p-5 hover:border-phopy-indigo/50 transition-colors">
            <div className="flex justify-between items-start mb-3">
              <div className="p-2.5 bg-[var(--primary-soft)] rounded-lg">
                <LayoutTemplate className="w-5 h-5 text-[var(--primary)]" />
              </div>
              {template.is_default === 1 && (
                <span className="px-2 py-0.5 bg-[var(--success-soft)] text-success text-xs rounded-full">{t('sales.common.default')}</span>
              )}
            </div>
            <h3 className="text-base font-semibold text-[var(--fg-1)] mb-1">{template.name}</h3>
            <p className="text-sm text-[var(--fg-3)] mb-3">{template.description || t('sales.empty.noDescription')}</p>
            <div className="flex justify-between text-xs text-[var(--fg-4)] mb-4">
              <span>{t('sales.common.itemCount', { count: template.item_count })}</span>
              <span>{t('sales.templates.expirationDays', { days: template.expiration_days })}</span>
            </div>
            <div className="flex gap-2">
              <button onClick={() => toast(t('sales.info.editTemplateComing'))}
                className="flex-1 py-2 bg-[var(--bg)] border border-[var(--border)] rounded-lg text-[var(--fg-2)] hover:border-phopy-indigo text-sm transition-colors">
                {t('sales.common.edit')}
              </button>
              <button onClick={() => toast(t('sales.info.useTemplate') + template.name)}
                className="flex-1 py-2 bg-phopy-indigo text-white font-semibold rounded-lg hover:bg-phopy-indigo/80 text-sm transition-colors">
                {t('sales.templates.use')}
              </button>
              <button onClick={() => handleDeleteTemplate(template.id)} title={t('sales.common.delete')}
                className="px-3 py-2 bg-[var(--danger-soft)] text-danger rounded-lg hover:bg-[var(--danger-soft)] text-sm transition-colors">
                <Trash2 className="w-4 h-4" />
              </button>
            </div>
          </motion.div>
        ))}
      </div>
    </div>
  )

  // ── Tab definitions ────────────────────────────────────────────────────────


  const tabs = [
    { id: 'overview',        label: t('sales.tabs.overview2'),       icon: TrendingUp,     badge: 0 },
    { id: 'quotations',      label: t('sales.docType.quotation'),   icon: FileText,       badge: badgeCounts.quotations },
    { id: 'orders',          label: t('sales.docType.salesOrder'),    icon: ShoppingCart,   badge: badgeCounts.orders },
    { id: 'delivery-orders', label: t('sales.docType.deliveryOrder'),    icon: Package,        badge: badgeCounts.deliveryOrders },
    { id: 'invoices',        label: t('sales.docType.invoice'),   icon: Receipt,        badge: badgeCounts.invoices },
    { id: 'credit-notes',    label: t('sales.docType.creditNote'),     icon: RotateCcw,      badge: 0 },
    { id: 'backorders',      label: t('sales.tabs.backorders2'),       icon: Package,        badge: badgeCounts.backorders },
    { id: 'templates',       label: t('sales.tabs.templates2'),       icon: LayoutTemplate, badge: 0 },
    { id: 'pos-daily',       label: t('sales.tabs.posShifts'),    icon: Store,          badge: 0 },
  ]

  const POSDailyContent = () => (
    <div className="space-y-5 max-w-2xl">
      <div className="flex justify-between items-center">
        <div>
          <h2 className="text-xl font-semibold text-[var(--fg-1)]">{t('sales.pos.shiftTitle')}</h2>
          <p className="text-[var(--fg-3)] text-sm">{t('sales.pos.shiftSubtitle')}</p>
        </div>
        <button onClick={fetchPOSShifts} className="p-2 rounded-lg bg-[var(--bg)] text-[var(--fg-3)] hover:text-[var(--fg-1)]">
          <RotateCcw className="w-4 h-4" />
        </button>
      </div>

      {posCurrentShift === undefined ? (
        <div className="p-8 text-center">
          <div className="w-6 h-6 border-2 border-phopy-indigo border-t-transparent rounded-full animate-spin mx-auto" />
        </div>
      ) : posCurrentShift === null ? (
        <motion.div initial={{ opacity: 0, y: 16 }} animate={{ opacity: 1, y: 0 }}
          className="bg-[var(--surface)] border border-[var(--border)] rounded-xl p-8 text-center space-y-4">
          <div className="w-16 h-16 rounded-full bg-gray-700/50 flex items-center justify-center mx-auto">
            <Store className="w-8 h-8 text-[var(--fg-4)]" />
          </div>
          <div>
            <p className="text-[var(--fg-1)] font-medium">{t('sales.pos.noOpenShift')}</p>
            <p className="text-[var(--fg-4)] text-sm mt-1">{t('sales.pos.openShiftHint2')}</p>
          </div>
          <button onClick={() => setShowOpenShift(true)}
            className="inline-flex items-center gap-2 px-6 py-3 bg-phopy-indigo text-white font-semibold rounded-xl hover:bg-phopy-indigo/80 text-lg">
            <ShoppingBag className="w-5 h-5" /> {t('sales.actions.openShift')}
          </button>
        </motion.div>
      ) : (
        <>
        {/* กะค้างจากวันก่อน — POS ขายต่อไม่ได้จนกว่าจะปิดกะนี้ */}
        {(posCurrentShift as POSShift & { stale?: boolean }).stale && (
          <div className="flex items-center gap-3 p-4 rounded-xl bg-[var(--warning-soft)] border border-warning/30 text-warning">
            <AlertTriangle className="w-5 h-5 shrink-0" />
            <div className="flex-1 text-sm">
              <p className="font-semibold">{t('sales.pos.staleShiftTitle')}</p>
              <p className="text-xs mt-0.5">{t('sales.pos.staleShiftHint', { number: posCurrentShift.shift_number, date: fmtDT(posCurrentShift.opened_at) })}</p>
            </div>
            <button onClick={() => setShowCloseShift(true)}
              className="shrink-0 px-3 py-2 rounded-lg bg-danger/10 text-danger text-sm font-medium border border-danger/30 hover:bg-danger/20">
              {t('sales.pos.closeOldShift')}
            </button>
          </div>
        )}
        <motion.div initial={{ opacity: 0, y: 16 }} animate={{ opacity: 1, y: 0 }}
          className="bg-[var(--surface)] border border-success/40 rounded-xl overflow-hidden">
          <div className="px-5 py-3 bg-success/10 border-b border-success/30 flex items-center gap-2">
            <span className="w-2 h-2 rounded-full bg-success animate-pulse" />
            <span className="text-success font-medium text-sm">{t('sales.pos.shiftOpen')}</span>
            <span className="ml-auto text-[var(--fg-3)] text-xs">{posCurrentShift.shift_number} · {t('sales.pos.openSince', { time: fmtDT(posCurrentShift.opened_at) })}</span>
          </div>
          <div className="p-5 space-y-4">
            <div className="grid grid-cols-3 gap-3">
              <div className="bg-[var(--bg)] rounded-lg p-3 text-center">
                <p className="text-xs text-[var(--fg-4)] mb-1">{t('sales.pos.totalSales')}</p>
                <p className="text-xl font-bold text-[var(--primary)]">{fmt(posCurrentShift.live?.total_revenue || 0)}</p>
                <p className="text-xs text-[var(--fg-4)]">{t('sales.common.billCount', { count: posCurrentShift.live?.bill_count || 0 })}</p>
              </div>
              <div className="bg-[var(--bg)] rounded-lg p-3 text-center">
                <p className="text-xs text-[var(--fg-4)] mb-1">{t('sales.pos.cash')}</p>
                <p className="text-xl font-bold text-warning">{fmt(posCurrentShift.live?.cash_revenue || 0)}</p>
              </div>
              <div className="bg-[var(--bg)] rounded-lg p-3 text-center">
                <p className="text-xs text-[var(--fg-4)] mb-1">{t('sales.pos.qrTransfer')}</p>
                <p className="text-xl font-bold text-blue-400">{fmt(posCurrentShift.live?.bank_revenue || 0)}</p>
              </div>
            </div>
            <div className="flex items-center justify-between text-sm text-[var(--fg-3)] bg-[var(--bg)] rounded-lg px-4 py-2.5">
              <span>{t('sales.pos.openingCash')}</span>
              <span className="text-[var(--fg-1)] font-medium">{fmt(posCurrentShift.opening_cash)}</span>
            </div>
            <button onClick={() => setShowCloseShift(true)}
              className="w-full flex items-center justify-center gap-2 py-3 border-2 border-danger/50 text-danger font-semibold rounded-xl hover:bg-[var(--danger-soft)] transition-colors">
              <X className="w-4 h-4" /> {t('sales.actions.closeShift')}
            </button>
          </div>
        </motion.div>
        </>
      )}

      {posShifts.filter(s => s.status === 'CLOSED').length > 0 && (
        <div className="bg-[var(--surface)] border border-[var(--border)] rounded-xl overflow-hidden">
          <div className="px-5 py-3 border-b border-[var(--border)]">
            <h3 className="text-sm font-medium text-[var(--fg-3)]">{t('sales.pos.shiftHistory')}</h3>
          </div>
          <div className="divide-y divide-[var(--border)]">
            {posShifts.filter(s => s.status === 'CLOSED').slice(0, 10).map(s => (
              <div key={s.id} className="px-5 py-4">
                <div className="flex justify-between items-start">
                  <div>
                    <p className="text-sm font-medium text-[var(--fg-1)]">{s.shift_number}</p>
                    <p className="text-xs text-[var(--fg-4)] mt-0.5">
                      {fmtDT(s.opened_at)} → {s.closed_at ? fmtDT(s.closed_at) : '-'}
                    </p>
                  </div>
                  <div className="text-right">
                    <p className="font-semibold text-[var(--primary)]">{fmt(s.total_revenue)}</p>
                    <p className="text-xs text-[var(--fg-4)]">{t('sales.common.billCount', { count: s.bill_count })}</p>
                  </div>
                </div>
                <div className="grid grid-cols-3 gap-2 mt-3">
                  {[
                    { label: t('sales.actions.openShift'),  value: fmt(s.opening_cash) },
                    { label: t('sales.pos.counted'),  value: fmt(s.closing_cash_counted || 0) },
                    { label: t('sales.pos.difference'), value: fmt(s.cash_difference || 0), color: (s.cash_difference || 0) >= 0 ? 'text-success' : 'text-danger' },
                  ].map(item => (
                    <div key={item.label} className="text-xs text-center">
                      <p className="text-[var(--fg-4)]">{item.label}</p>
                      <p className={item.color || 'text-[var(--fg-1)]'}>{item.value}</p>
                    </div>
                  ))}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {posPendingBills.length > 0 && (
        <PendingBillsPanel bills={posPendingBills} onVoid={b => setVoidingBill(b)} />
      )}

      {showOpenShift && <OpenShiftModal onClose={() => setShowOpenShift(false)} onOpened={fetchPOSShifts} />}
      {showCloseShift && posCurrentShift && (
        <CloseShiftModal shift={posCurrentShift} onClose={() => setShowCloseShift(false)} onClosed={fetchPOSShifts} />
      )}
      {voidingBill && <VoidBillModal bill={voidingBill} onClose={() => setVoidingBill(null)} onVoided={() => { fetchPOSDailySales(); fetchPOSShifts() }} />}
    </div>
  )

  // ── Render ─────────────────────────────────────────────────────────────────
  return (
    <div className="p-6 space-y-6">
      {/* Header */}
      <motion.div initial={{ opacity: 0, y: -20 }} animate={{ opacity: 1, y: 0 }}
        className="flex justify-between items-center">
        <div>
          <h1 className="text-3xl font-bold text-[var(--fg-1)] flex items-center gap-3">
            <TrendingUp className="w-8 h-8 text-[var(--primary)]" />
            {t('sales.title')}
          </h1>
          <p className="text-[var(--fg-3)] mt-1 text-sm">{t('sales.subtitle')}</p>
        </div>
      </motion.div>

      {/* Tabs */}
      <motion.div initial={{ opacity: 0, y: 20 }} animate={{ opacity: 1, y: 0 }}
        className="flex flex-wrap gap-1.5 bg-[var(--surface)] p-1.5 rounded-xl border border-[var(--border)] tab-scroll">
        {tabs.map(tab => (
          <button key={tab.id} onClick={() => { setSearchQuery(''); setActiveTab(tab.id as any) }}
            className={`relative flex items-center gap-2 px-3 py-2.5 rounded-lg font-medium text-sm transition-all ${
              activeTab === tab.id
                ? 'bg-phopy-indigo text-white'
                : 'text-[var(--fg-3)] hover:text-[var(--fg-1)] hover:bg-[var(--bg)]'
            }`}>
            <tab.icon className="w-4 h-4" />
            <span>{tab.label}</span>
            {tab.badge > 0 && (
              <span className={`text-xs font-bold px-1.5 py-0.5 rounded-full min-w-[20px] text-center ${
                activeTab === tab.id ? 'bg-[var(--bg)] text-[var(--primary)]' : 'bg-[var(--warning-soft)] text-warning'
              }`}>
                {tab.badge}
              </span>
            )}
          </button>
        ))}
      </motion.div>

      {/* Content */}
      {loading ? (
        <div className="flex justify-center items-center h-64">
          <div className="animate-spin rounded-full h-12 w-12 border-b-2 border-phopy-indigo" />
        </div>
      ) : (
        <motion.div key={activeTab}
          initial={{ opacity: 0, y: 10 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.15 }}>
          {activeTab === 'overview'     && OverviewContent()}
          {activeTab === 'quotations'   && QuotationsContent()}
          {activeTab === 'orders'          && OrdersContent()}
          {activeTab === 'delivery-orders' && DeliveryOrdersContent()}
          {activeTab === 'invoices'        && InvoicesContent()}
          {activeTab === 'credit-notes'    && CreditNotesContent()}
          {activeTab === 'backorders'      && BackordersContent()}
          {activeTab === 'templates'       && TemplatesContent()}
          {activeTab === 'pos-daily'       && POSDailyContent()}
        </motion.div>
      )}

      {/* ── Sales Modals — always mounted at top-level ── */}
      {showCreateQT && (
        <CreateQuotationModal
          onClose={() => setShowCreateQT(false)}
          onSaved={() => { setShowCreateQT(false); fetchQuotations() }}
        />
      )}
      {editQTData && (
        <CreateQuotationModal
          editData={editQTData}
          onClose={() => setEditQTData(null)}
          onSaved={() => { setEditQTData(null); fetchQuotations() }}
        />
      )}
      {showCreateSO && (
        <CreateSOModal
          onClose={() => setShowCreateSO(false)}
          onSaved={() => { setShowCreateSO(false); fetchSalesOrders() }}
        />
      )}
      {editSOData && (
        <CreateSOModal
          editData={editSOData}
          onClose={() => setEditSOData(null)}
          onSaved={() => { setEditSOData(null); fetchSalesOrders() }}
        />
      )}
      {convertQT && (
        <CreateSOModal
          sourceQuotation={convertQT}
          onClose={() => setConvertQT(null)}
          onSaved={() => { setConvertQT(null); fetchSalesOrders(); fetchQuotations() }}
        />
      )}
      {detailQT && (
        <QuotationDetailModal
          quotation={detailQT}
          onClose={() => setDetailQT(null)}
          onRefresh={() => fetchQuotations()}
          onConvert={(q) => { setDetailQT(null); setConvertQT(q) }}
          alreadyConverted={convertedQtNumbers.has(detailQT.quotation_number)}
          companyName={tenant?.name}
        />
      )}
      {detailSO && (
        <SODetailModal
          salesOrder={detailSO}
          onClose={() => setDetailSO(null)}
          onRefresh={() => { fetchSalesOrders(); fetchInvoices(true); fetchDeliveryOrders(true) }}
          onCreateInvoice={() => { setDetailSO(null); fetchInvoices(); setActiveTab('invoices') }}
          companyName={tenant?.name}
          deliveryOrders={deliveryOrders.filter(d => d.so_number === detailSO.so_number && d.status !== 'CANCELLED')}
          onConfirmShortfall={(so) => setProduceShortfallSO({ id: so.id, so_number: so.so_number })}
        />
      )}
      {confirmDO && (
        <ConfirmDOLoader
          deliveryOrder={confirmDO}
          onClose={() => setConfirmDO(null)}
          onDone={() => { setConfirmDO(null); fetchDeliveryOrders(true); fetchSalesOrders(); fetchInvoices(true) }}
        />
      )}
      {produceShortfallSO && (
        <ProduceShortfallDialog
          mode="suggestion"
          salesOrderId={produceShortfallSO.id}
          soNumber={produceShortfallSO.so_number}
          onClose={() => setProduceShortfallSO(null)}
          onSuccess={async () => {
            fetchSalesOrders()
            if (detailSO && detailSO.id === produceShortfallSO.id) {
              try {
                const r = await salesService.getSalesOrder(detailSO.id)
                setDetailSO(r.data)
              } catch { /* ignore */ }
            }
          }}
        />
      )}
      {detailInv && (
        <InvoiceDetailModal
          invoice={detailInv}
          onClose={() => setDetailInv(null)}
          onRefresh={() => fetchInvoices()}
          companyName={tenant?.name}
        />
      )}
      {showCreateCN && (
        <CreateCreditNoteModal
          onClose={() => setShowCreateCN(false)}
          onSaved={() => { setShowCreateCN(false); fetchCreditNotes() }}
        />
      )}
      {detailCN && (
        <CreditNoteDetailModal
          creditNote={detailCN}
          onClose={() => setDetailCN(null)}
          onRefresh={() => fetchCreditNotes()}
          companyName={tenant?.name}
        />
      )}
      {detailBO && (
        <BackorderDetailModal
          backorder={detailBO}
          onClose={() => setDetailBO(null)}
          onRefresh={() => fetchBackorders()}
        />
      )}
      {detailDO && (
        <DeliveryOrderDetailModal
          deliveryOrder={detailDO}
          onClose={() => setDetailDO(null)}
          onRefresh={() => { fetchDeliveryOrders(); fetchSalesOrders() }}
          companyName={tenant?.name}
        />
      )}
    </div>
  )
}

// ─── Quick Add Customer Modal ─────────────────────────────────────────────────
function QuickAddCustomerModal({ onClose, onCreated }: {
  onClose: () => void
  onCreated: (c: Customer) => void
}) {
  const { t } = useTranslation()
  useModalClose(onClose)
  const [name, setName] = useState('')
  const [code, setCode] = useState('')
  const [phone, setPhone] = useState('')
  const [email, setEmail] = useState('')
  const [type, setType] = useState('INDIVIDUAL')
  const [vatMode, setVatMode] = useState<VatMode | null>(null)
  const [saving, setSaving] = useState(false)

  // Auto-generate code from name
  useEffect(() => {
    if (!code && name) {
      const gen = 'C-' + name.replace(/\s+/g, '').substring(0, 6).toUpperCase() + '-' + Date.now().toString().slice(-4)
      setCode(gen)
    }
  }, [name])

  const handleSave = async () => {
    if (!name.trim() || !code.trim() || !phone.trim()) {
      toast.error(t('sales.validation.customerInfo'))
      return
    }
    setSaving(true)
    try {
      const customer = await salesService.createCustomer({
        code: code.trim(),
        name: name.trim(),
        type,
        contactName: name.trim(),
        phone: phone.trim(),
        email: email.trim() || undefined,
        vatMode,
      })
      toast.success(t('sales.toast.customerAdded'))
      onCreated(customer)
    } catch (err: any) {
      toast.error(err?.response?.data?.message || t('sales.toast.customerAddFailed'))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="fixed inset-0 bg-[var(--fg-1)]/80 backdrop-blur-sm z-50 flex items-center justify-center p-4" onClick={onClose}>
      <motion.div initial={{ scale: 0.95, opacity: 0 }} animate={{ scale: 1, opacity: 1 }}
        onClick={e => e.stopPropagation()}
        className="bg-[var(--surface)] border border-[var(--border)] rounded-2xl w-full max-w-sm max-h-[80vh] overflow-y-auto">
        <div className="p-4 border-b border-[var(--border)] flex justify-between items-center">
          <h3 className="text-base font-bold text-[var(--fg-1)] flex items-center gap-2">
            <Plus className="w-4 h-4 text-[var(--primary)]" /> {t('sales.quickAddCustomer.title')}
          </h3>
          <button onClick={onClose} className="p-1.5 rounded-lg hover:bg-[var(--bg)] text-[var(--fg-3)] hover:text-[var(--fg-1)]">
            <X className="w-4 h-4" />
          </button>
        </div>
        <div className="p-4 space-y-3">
          <div>
            <label className="text-xs text-[var(--fg-4)] mb-1 block">{t('sales.quickAddCustomer.nameLabel')}</label>
            <input value={name} onChange={e => setName(e.target.value)} placeholder={t('sales.quickAddCustomer.namePlaceholder')}
              className="w-full bg-[var(--bg)] border border-[var(--border)] rounded-lg px-3 py-2 text-[var(--fg-1)] text-sm focus:outline-none focus:border-phopy-indigo" />
          </div>
          <div className="grid grid-cols-2 gap-2">
            <div>
              <label className="text-xs text-[var(--fg-4)] mb-1 block">{t('sales.quickAddCustomer.codeLabel')}</label>
              <input value={code} onChange={e => setCode(e.target.value)} placeholder="C-XXXX"
                className="w-full bg-[var(--bg)] border border-[var(--border)] rounded-lg px-3 py-2 text-[var(--fg-1)] text-sm focus:outline-none focus:border-phopy-indigo" />
            </div>
            <div>
              <label className="text-xs text-[var(--fg-4)] mb-1 block">{t('sales.common.type')}</label>
              <select value={type} onChange={e => setType(e.target.value)}
                className="w-full bg-[var(--bg)] border border-[var(--border)] rounded-lg px-3 py-2 text-[var(--fg-1)] text-sm focus:outline-none focus:border-phopy-indigo">
                <option value="INDIVIDUAL">{t('sales.customerType.individual')}</option>
                <option value="COMPANY">{t('sales.customerType.company')}</option>
                <option value="GOVERNMENT">{t('sales.customerType.government')}</option>
              </select>
            </div>
          </div>
          <div>
            <label className="text-xs text-[var(--fg-4)] mb-1 block">{t('sales.quickAddCustomer.phoneLabel')}</label>
            <input value={phone} onChange={e => setPhone(e.target.value)} placeholder="0812345678"
              className="w-full bg-[var(--bg)] border border-[var(--border)] rounded-lg px-3 py-2 text-[var(--fg-1)] text-sm focus:outline-none focus:border-phopy-indigo" />
          </div>
          <div>
            <label className="text-xs text-[var(--fg-4)] mb-1 block">{t('sales.common.email')}</label>
            <input value={email} onChange={e => setEmail(e.target.value)} placeholder="email@example.com"
              className="w-full bg-[var(--bg)] border border-[var(--border)] rounded-lg px-3 py-2 text-[var(--fg-1)] text-sm focus:outline-none focus:border-phopy-indigo" />
          </div>
          <VatModeField value={vatMode} onChange={setVatMode} />
        </div>
        <div className="p-4 border-t border-[var(--border)] flex flex-wrap gap-2">
          <button onClick={onClose} className="px-3 py-2 text-sm text-[var(--fg-3)] hover:text-[var(--fg-1)]">{t('sales.common.cancel')}</button>
          <button onClick={handleSave} disabled={saving}
            className="flex-1 py-2 bg-phopy-indigo text-white font-semibold rounded-lg text-sm hover:bg-phopy-indigo/80 disabled:opacity-50 flex items-center justify-center gap-1">
            {saving ? <div className="w-4 h-4 border-2 border-current border-t-transparent rounded-full animate-spin" /> : <CheckCircle className="w-4 h-4" />}
            {t('sales.common.save')}
          </button>
        </div>
      </motion.div>
    </div>
  )
}

// ─── Shared: Customer Search Dropdown ────────────────────────────────────────
function CustomerSearch({ value, onChange }: {
  value: Customer | null
  onChange: (c: Customer | null) => void
}) {
  const { t } = useTranslation()
  const [query, setQuery] = useState('')
  const [results, setResults] = useState<Customer[]>([])
  const [open, setOpen] = useState(false)
  const [showQuickAdd, setShowQuickAdd] = useState(false)
  const [searched, setSearched] = useState(false)

  useEffect(() => {
    if (!query.trim()) { setResults([]); setSearched(false); return }
    let live = true
    const tm = setTimeout(async () => {
      try {
        const r = await salesService.searchCustomers(query)
        if (!live) return
        setResults(r)
        setSearched(true)
        setOpen(true)
      } catch { /* คงผลเดิมไว้ */ }
    }, 300)
    return () => { live = false; clearTimeout(tm) }
  }, [query])

  if (value) {
    return (
      <div className="flex items-center gap-2 px-3 py-2 bg-[var(--bg)] border border-phopy-indigo/50 rounded-lg">
        <div className="flex-1 min-w-0">
          <p className="text-sm font-medium text-[var(--fg-1)] truncate">{value.name}</p>
          <p className="text-xs text-[var(--fg-4)]">{value.code} · {value.phone || '-'}</p>
        </div>
        <button onClick={() => onChange(null)} className="text-[var(--fg-4)] hover:text-danger">
          <X className="w-4 h-4" />
        </button>
      </div>
    )
  }

  return (
    <>
      <div className="relative">
        <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-[var(--fg-3)]" />
        <input
          type="text"
          value={query}
          onChange={e => { setQuery(e.target.value); setSearched(false) }}
          onFocus={() => { if (results.length > 0) setOpen(true) }}
          onBlur={() => setTimeout(() => setOpen(false), 150)}
          placeholder={t('sales.customerSearch.placeholder')}
          className="w-full pl-9 pr-4 py-2 bg-[var(--bg)] border border-[var(--border)] rounded-lg text-[var(--fg-1)] placeholder-gray-500 text-sm focus:outline-none focus:border-phopy-indigo"
        />
        {open && (results.length > 0 || searched) && (
          <div className="absolute z-50 w-full mt-1 bg-[var(--surface)] border border-[var(--border)] rounded-xl shadow-xl overflow-hidden max-h-52 overflow-y-auto">
            {results.map(c => (
              <button key={c.id} onMouseDown={() => { onChange(c); setQuery(''); setOpen(false); setSearched(false) }}
                className="w-full px-4 py-2.5 flex items-start gap-2 hover:bg-[var(--bg)] text-left">
                <div className="flex-1 min-w-0">
                  <p className="text-sm text-[var(--fg-1)] font-medium truncate">{c.name}</p>
                  <p className="text-xs text-[var(--fg-4)]">{c.code} · {c.phone || '-'}</p>
                </div>
              </button>
            ))}
            {results.length === 0 && searched && (
              <div className="px-4 py-3 text-sm text-[var(--fg-4)]">{t('sales.customerSearch.noResults')}</div>
            )}
          </div>
        )}
      </div>
      {showQuickAdd && (
        <QuickAddCustomerModal
          onClose={() => setShowQuickAdd(false)}
          onCreated={c => { onChange(c); setShowQuickAdd(false); setQuery('') }}
        />
      )}
    </>
  )
}

// ─── Shared: Product Line Items Editor ───────────────────────────────────────

/** ราคาเริ่มต้นของแถว: ชื่อเรียกแทนที่ผูกหน่วย = ราคาต่อหน่วยฐาน × จำนวนหน่วยฐานต่อหน่วยนั้น */
// ปัดเป็นสตางค์ — 7.15 × 3 = 21.450000000000003 ไม่ควรโผล่ในช่องราคา
const aliasPrice = (p: Product) => Math.round((p.sell_price || 0) * (p.alias_unit && p.alias_factor ? p.alias_factor : 1) * 100) / 100
/** เปิดใช้ชื่อเรียกแทน SKU ไหม (ตั้งค่า > ทั่วไป) — ไม่มีค่า = เปิด */
const aliasEnabledCo = () => {
  const s = getCachedCompanySettings() as any
  // แคชยังว่าง (ตั้งค่ายังไม่โหลด) = ยังไม่รู้ว่าเปิดไหม — ไม่โชว์ช่องชื่อเอกสารตอนสวิตช์อาจปิดอยู่
  if (!s || Object.keys(s).length === 0) return false
  const v = s.stock_alias_enabled
  return v !== 0 && v !== false
}

interface LineItem {
  productId?: string
  productName: string
  quantity: number
  unit: string
  unitPrice: number
  discountPercent: number
  quotationItemId?: string
  /** true เมื่อผู้ใช้พิมพ์ราคาเองในแถวนี้ — กันไม่ให้การเปลี่ยนหน่วยทับราคาที่ตั้งใจพิมพ์ */
  priceEdited?: boolean
  /** id คงที่ของแถวใน editor (ใช้เป็น React key) — ไม่ส่งขึ้น backend */
  _key?: string
}

let lineKeySeq = 0
const newLineKey = () => `ln_${Date.now().toString(36)}_${++lineKeySeq}`

function ProductSearch({ value, products, onSelect, onClear }: {
  value: { id?: string; name: string } | null
  products: Product[]
  onSelect: (p: Product) => void
  onClear: () => void
}) {
  const { t } = useTranslation()
  const [query, setQuery] = useState('')
  const [open, setOpen] = useState(false)

  const filtered = query.trim().length > 0
    ? products.filter(p =>
        p.name.toLowerCase().includes(query.toLowerCase()) ||
        p.code.toLowerCase().includes(query.toLowerCase())
      ).slice(0, 30)
    : []

  if (value?.id || value?.name) {
    const displayName = value.name || products.find(p => p.id === value.id)?.name || value.id?.slice(0, 12) || '...'
    return (
      <div className="flex items-center gap-1 px-2 py-1.5 bg-[var(--bg)] border border-phopy-indigo/50 rounded-lg min-w-0">
        <span className="flex-1 text-sm text-[var(--fg-1)] truncate">{displayName}</span>
        <button type="button" onClick={onClear} className="shrink-0 text-[var(--fg-4)] hover:text-danger">
          <X className="w-3.5 h-3.5" />
        </button>
      </div>
    )
  }

  return (
    <div className="relative">
      <input
        type="text"
        value={query}
        onChange={e => { setQuery(e.target.value); setOpen(true) }}
        onFocus={() => setOpen(true)}
        onBlur={() => setTimeout(() => setOpen(false), 150)}
        placeholder={t('sales.productSearch.placeholder')}
        className="w-full bg-[var(--bg)] border border-[var(--border)] rounded-lg px-2 py-1.5 text-sm text-[var(--fg-1)] placeholder-gray-600 focus:outline-none focus:border-phopy-indigo"
      />
      {open && filtered.length > 0 && (
        <div className="absolute z-50 w-full mt-0.5 bg-[var(--surface)] border border-[var(--border)] rounded-xl shadow-xl overflow-hidden max-h-48 overflow-y-auto">
          {filtered.map(p => (
            <button key={`${p.id}:${p.name}`} type="button"
              onMouseDown={() => { onSelect(p); setQuery(''); setOpen(false) }}
              className="w-full px-3 py-2 flex items-center justify-between hover:bg-[var(--bg)] text-left gap-2">
              <div className="min-w-0">
                <p className="text-sm text-[var(--fg-1)] truncate">{p.name}</p>
                {/* ชื่อเรียกแทน — บอกว่าตัดสต็อก SKU ไหน และแพ็คของชื่อนี้กี่หน่วยฐาน */}
                <p className="text-xs text-[var(--fg-4)] truncate">
                  {p.code}{p.alias_of ? ` · ${t('stock.alias.aliasOf', { name: p.alias_of })}${p.alias_unit && p.alias_factor ? ` (${t('stock.alias.binding', { unit: unitLabelTh(p.alias_unit), factor: p.alias_factor, base: unitLabelTh(p.base_unit || p.unit || '') })})` : ''}` : ''}
                </p>
              </div>
              <span className="text-xs text-[var(--primary)] shrink-0">฿{aliasPrice(p).toLocaleString('th-TH')}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

function UnitSelectForRow({ productId, value, onChange, baseUnit }: {
  productId?: string
  value: string
  onChange: (unit: string) => void
  /** หน่วยฐาน/หน่วยสต็อกของสินค้าที่เลือกไว้ในบรรทัดนี้ — ใช้กรอง/เตือนหน่วยที่แปลงไม่ถึง */
  baseUnit?: string
}) {
  const { t } = useTranslation()
  return (
    <UnitPicker
      value={value || ''}
      onChange={onChange}
      materialId={productId || null}
      baseUnit={baseUnit}
      size="sm"
      placeholder={t('sales.common.selectUnit')}
    />
  )
}

function LineItemsEditor({
  items, onChange, products,
}: {
  items: LineItem[]
  onChange: (items: LineItem[]) => void
  products: Product[]
}) {
  const { t } = useTranslation()
  const add = () => onChange([...items, { _key: newLineKey(), productName: '', quantity: 1, unit: '', unitPrice: 0, discountPercent: 0 }])
  // แถวที่มาจากข้อมูลเดิม/ใบอื่น (ไม่ผ่าน add) ยังไม่มี _key → เติมให้ครั้งเดียว
  useEffect(() => {
    if (items.some(it => !it._key)) onChange(items.map(it => it._key ? it : { ...it, _key: newLineKey() }))
  })
  const remove = (i: number) => onChange(items.filter((_, idx) => idx !== i))
  const update = (i: number, patch: Partial<LineItem>) => {
    const next = [...items]
    next[i] = { ...next[i], ...patch }
    onChange(next)
  }
  // ผลแปลงหน่วยกลับมาแบบ async — ต้องอ่านรายการล่าสุด ไม่ใช่ items ของรอบ render ตอนกดเลือก
  const itemsRef = useRef(items)
  itemsRef.current = items

  // stock_items.unit_price คือราคาต่อ "หน่วยฐาน" เสมอ (เจ้าของยืนยัน, Stock.tsx ป้ายไว้ตรงๆ)
  // ขายเป็นหน่วยอื่น (เช่นแพ็ค) ต้องคูณด้วย factor หน่วยฐานต่อหน่วยที่เลือก — ขอ factor จาก backend
  // ตัวเดียวกับที่ BOMModal ใช้คำนวณต้นทุน BOM ไม่เขียนสูตรแปลงหน่วยเองอีกชุด
  // ponytail: single-hop แปลงไม่ได้ (404/ไม่มีกฎ) = เงียบๆคงราคาต่อหน่วยฐานไว้ ไม่บล็อกผู้ใช้
  const repriceRow = async (i: number, productId: string, baseUnit: string, unit: string, basePrice: number) => {
    if (!baseUnit || !unit || normalizeUnit(unit) === normalizeUnit(baseUnit)) return
    try {
      const res = await api.post('/materials/unit-conversions/convert', {
        quantity: 1, from_unit: unit, to_unit: baseUnit, material_id: productId,
      })
      const next = applyRepricedRow(itemsRef.current, i, { productId, unit }, Math.round(priceForSaleUnit(basePrice, res.data?.data?.converted) * 10000) / 10000)
      if (next) onChange(next)
    } catch { /* แปลงไม่ได้ก็คงราคาต่อหน่วยฐานเดิมไว้ */ }
  }

  return (
    <div className="space-y-2">
      <div className="flex justify-between items-center">
        <p className="text-sm font-semibold text-[var(--fg-2)]">{t('sales.common.items')}</p>
        <button type="button" onClick={add}
          className="flex items-center gap-1 text-xs text-[var(--primary)] hover:text-[var(--primary)]/80">
          <Plus className="w-3.5 h-3.5" /> {t('sales.itemEditor.addItem')}
        </button>
      </div>
      {items.map((item, i) => {
        const selectedProduct = products.find(p => p.id === item.productId)
        return (
        <div key={item._key ?? `i${i}`} className="bg-[var(--surface-2)] p-3 rounded-lg space-y-2">
          <div className="grid grid-cols-2 gap-2 items-end sm:grid-cols-12">
            <div className="col-span-2 sm:col-span-5">
              <label className="text-xs text-[var(--fg-4)] mb-1 block">{t('sales.common.product')}</label>
              <ProductSearch
                value={item.productId ? { id: item.productId, name: item.productName } : item.productName ? { id: undefined, name: item.productName } : null}
                products={products}
                onSelect={p => {
                  const base = normalizeUnit(p.base_unit || p.unit || '')
                  if (p.alias_unit && p.alias_factor) {
                    // ชื่อเรียกแทนผูกหน่วย (แพ็คสิงห์ = 15 ขวด) → หน่วย/ราคาตามชื่อนั้น ไม่ใช้กฎแปลงของ SKU
                    update(i, { productId: p.id, productName: p.name, unit: p.alias_unit, unitPrice: aliasPrice(p), priceEdited: false })
                    return
                  }
                  // ค่าเริ่มต้นหน่วย: หน่วยที่ตั้งไว้ให้ขาย (sale_unit) ก่อน แล้วค่อย fallback ไปหน่วยฐาน/หน่วยสินค้า
                  const unit = normalizeUnit(p.sale_unit || p.base_unit || p.unit || '')
                  update(i, {
                    productId: p.id,
                    productName: p.name,
                    unit,
                    unitPrice: p.sell_price || 0, // ราคาต่อหน่วยฐานก่อน — รีไพรซ์ทันทีด้านล่างถ้าหน่วยขายไม่ใช่หน่วยฐาน
                    priceEdited: false,
                  })
                  if (p.id) repriceRow(i, p.id, base, unit, p.sell_price || 0)
                }}
onClear={() => update(i, { productId: undefined, productName: '', unit: '', unitPrice: 0, priceEdited: false })}
              />
              {/* ชื่อบนเอกสาร — ต่างจากชื่อ SKU ได้ (เหมือนฝั่งซื้อ) ยืนยันใบสั่งขายแล้วระบบจำเป็นชื่อเรียกแทนของ SKU นี้
                  ปิดฟีเจอร์ที่ ตั้งค่า แล้วช่องนี้หายไป */}
              {item.productId && aliasEnabledCo() && (
                <input type="text" value={item.productName} title={t('stock.alias.docNameTitle')}
                  placeholder={selectedProduct?.name || t('stock.alias.docName')}
                  onChange={e => update(i, { productName: e.target.value })}
                  onBlur={() => { if (!item.productName.trim() && selectedProduct) update(i, { productName: selectedProduct.name }) }}
                  className="mt-1 w-full bg-[var(--bg)] border border-[var(--border)] rounded-lg px-2 py-1 text-xs text-[var(--fg-2)] focus:outline-none focus:border-phopy-indigo" />
              )}
            </div>
            <div className="col-span-1 sm:col-span-2">
              <label className="text-xs text-[var(--fg-4)] mb-1 block">{t('sales.common.qty')}</label>
              <input type="number" value={item.quantity} min={0.01} step={0.01}
                onChange={e => update(i, { quantity: parseFloat(e.target.value) || 0 })}
                className="w-full bg-[var(--bg)] border border-[var(--border)] rounded-lg px-2 py-1.5 text-sm text-[var(--fg-1)] focus:outline-none focus:border-phopy-indigo" />
            </div>
            <div className="col-span-1 sm:col-span-2">
              <label className="text-xs text-[var(--fg-4)] mb-1 block">{t('sales.common.unit')}</label>
              <UnitSelectForRow
                productId={item.productId}
                value={item.unit}
                onChange={u => {
                  // กลับมาใช้หน่วยที่ผูกกับชื่อเรียกแทน → ราคาตามตัวคูณของชื่อนั้น (ไม่ใช่กฎแปลงของ SKU)
                  const aliasRow = products.find(p => p.id === item.productId && p.name === item.productName && p.alias_unit)
                  if (!item.priceEdited && aliasRow && normalizeUnit(u) === aliasRow.alias_unit) {
                    update(i, { unit: u, unitPrice: aliasPrice(aliasRow) })
                    return
                  }
                  // ไม่ทับราคาที่ผู้ใช้พิมพ์เองในแถวนี้ — รีไพรซ์เฉพาะตอนราคายังมาจากค่าเริ่มต้น
                  if (!item.priceEdited && item.productId && selectedProduct) {
                    const base = normalizeUnit(selectedProduct.base_unit || selectedProduct.unit || '')
                    // ตั้งกลับเป็นราคาหน่วยฐานก่อน — repriceRow ไม่ทำอะไรเมื่อเลือกหน่วยฐาน ราคาแพ็คเดิมจะค้าง
                    update(i, { unit: u, unitPrice: selectedProduct.sell_price || 0 })
                    repriceRow(i, item.productId, base, u, selectedProduct.sell_price || 0)
                  } else update(i, { unit: u })
                }}
                baseUnit={selectedProduct?.base_unit || selectedProduct?.unit}
              />
            </div>
            <div className="col-span-1 sm:col-span-2">
              <label className="text-xs text-[var(--fg-4)] mb-1 block">{t('sales.common.unitPrice')}</label>
              <input type="number" value={item.unitPrice} min={0} step={0.01}
                onChange={e => update(i, { unitPrice: parseFloat(e.target.value) || 0, priceEdited: true })}
                className="w-full bg-[var(--bg)] border border-[var(--border)] rounded-lg px-2 py-1.5 text-sm text-[var(--fg-1)] focus:outline-none focus:border-phopy-indigo" />
            </div>
            <div className="col-span-1 sm:col-span-2">
              <label className="text-xs text-[var(--fg-4)] mb-1 block">{t('sales.itemEditor.discountPercent')}</label>
              <input type="number" value={item.discountPercent} min={0} max={100}
                onChange={e => update(i, { discountPercent: parseFloat(e.target.value) || 0 })}
                className="w-full bg-[var(--bg)] border border-[var(--border)] rounded-lg px-2 py-1.5 text-sm text-[var(--fg-1)] focus:outline-none focus:border-phopy-indigo" />
            </div>
            <div className="col-span-2 sm:col-span-1 flex justify-end pb-1">
              {items.length > 1 && (
                <button type="button" onClick={() => remove(i)} className="p-1.5 text-danger hover:bg-[var(--danger-soft)] rounded-lg">
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
          </div>
          <div className="text-right text-xs text-[var(--fg-3)]">
            {t('sales.common.lineTotal')} <span className="text-[var(--fg-1)] font-medium">
              ฿{(item.quantity * item.unitPrice * (1 - item.discountPercent / 100)).toLocaleString('th-TH', { minimumFractionDigits: 2 })}
            </span>
          </div>
        </div>
        )
      })}
    </div>
  )
}

// ─── Shared: Totals Summary ───────────────────────────────────────────────────
// ใบขายใหม่เปิด VAT 7% เป็นค่าเริ่มต้น — ยกเว้นกิจการที่ยังไม่จด VAT ซึ่งเก็บ VAT จากลูกค้าไม่ได้ตามกฎหมาย
const vatRegisteredCo = () => {
  const v = (getCachedCompanySettings() as any)?.vat_registered
  return v !== 0 && v !== false
}

/** จำนวน > 0, ราคา/ส่วนลด/ค่าขนส่งไม่ติดลบ, ส่วนลด % อยู่ใน 0–100 — backend ไม่ตรวจให้ */
const invalidLineValues = (items: LineItem[], discountAmount: number, extraAmount: number) =>
  items.filter(it => it.productName || it.productId).some(it =>
    !(it.quantity > 0) || !(it.unitPrice >= 0) || !((it.discountPercent || 0) >= 0) || (it.discountPercent || 0) > 100)
  || !((discountAmount || 0) >= 0) || !((extraAmount || 0) >= 0)

function TotalsSummary({ items, mode, discountAmount, setDiscountAmount, extraCharge, setExtraCharge, onEditVat }: {
  items: LineItem[]
  mode: VatMode
  discountAmount: number; setDiscountAmount: (v: number) => void
  extraCharge: { label: string; amount: number }; setExtraCharge: (v: { label: string; amount: number }) => void
  onEditVat: () => void
}) {
  const { t } = useTranslation()
  const { rate, inclusive } = vatModeToFields(mode, tenantVatRate())
  const { subtotal, taxAmount: tax, totalAmount: total } =
    calcDocTotals(items.map(it => ({ quantity: it.quantity, unitPrice: it.unitPrice, discountPercent: it.discountPercent })),
      { rate, discountAmount, inclusive, extraCharge: extraCharge.amount })
  return (
    <div className="bg-[var(--surface-2)] p-4 rounded-xl space-y-2 text-sm">
      <div className="flex justify-between text-[var(--fg-3)]">
        <span>{t('sales.common.total')}</span><span>฿{subtotal.toLocaleString('th-TH', { minimumFractionDigits: 2 })}</span>
      </div>
      <div className="flex justify-between text-[var(--fg-3)] items-center gap-4">
        <span className="shrink-0">{t('sales.totals.discountAmount')}</span>
        <input type="number" value={discountAmount} min={0}
          onChange={e => setDiscountAmount(parseFloat(e.target.value) || 0)}
          onFocus={e => e.target.select()}
          className="w-28 text-right bg-[var(--bg)] border border-[var(--border)] rounded px-2 py-1 text-[var(--fg-1)] focus:outline-none focus:border-phopy-indigo" />
      </div>
      <div className="flex justify-between text-[var(--fg-3)] items-center gap-4">
        <span className="shrink-0">{t('common.extraCharge')}</span>
        <div className="flex items-center gap-2 min-w-0">
          <input type="text" value={extraCharge.label} placeholder={t('common.extraChargeLabel')}
            onChange={e => setExtraCharge({ ...extraCharge, label: e.target.value })}
            className="w-28 min-w-0 bg-[var(--bg)] border border-[var(--border)] rounded px-2 py-1 text-[var(--fg-1)] text-xs focus:outline-none focus:border-phopy-indigo" />
          <input type="number" value={extraCharge.amount} min={0}
            onChange={e => setExtraCharge({ ...extraCharge, amount: parseFloat(e.target.value) || 0 })}
            onFocus={e => e.target.select()}
            className="w-24 text-right bg-[var(--bg)] border border-[var(--border)] rounded px-2 py-1 text-[var(--fg-1)] focus:outline-none focus:border-phopy-indigo" />
        </div>
      </div>
      <div className="flex justify-between items-center text-[var(--fg-3)]">
        <span className="flex items-center gap-1.5">
          {t('common.vatMode', { defaultValue: 'โหมด VAT' })}: {VAT_MODE_LABEL[mode]}
          <button type="button" onClick={onEditVat} aria-label="แก้ไขโหมด VAT" className="text-[var(--primary)] hover:opacity-70">
            <Pencil className="w-3.5 h-3.5" />
          </button>
        </span>
      </div>
      {mode !== 'NONE' && (
        <div className="flex justify-between text-warning">
          <span>{mode === 'INCLUSIVE' ? `แยก VAT ${rate}%` : `VAT ${rate}%`}</span>
          <span>{mode === 'INCLUSIVE' ? `(฿${tax.toLocaleString('th-TH', { minimumFractionDigits: 2 })})` : `+฿${tax.toLocaleString('th-TH', { minimumFractionDigits: 2 })}`}</span>
        </div>
      )}
      <div className="flex justify-between font-bold text-base border-t border-[var(--border)] pt-2">
        <span className="text-[var(--fg-1)]">{t('sales.common.grandTotal')}</span>
        <span className="text-success">฿{total.toLocaleString('th-TH', { minimumFractionDigits: 2 })}</span>
      </div>
    </div>
  )
}

// ─── Create / Edit Quotation Modal ───────────────────────────────────────────
function CreateQuotationModal({ onClose, onSaved, editData }: {
  onClose: () => void; onSaved: () => void; editData?: any
}) {
  const { t } = useTranslation()
  useModalClose(onClose)
  const isEdit = !!editData
  const [customer, setCustomer] = useState<Customer | null>(null)
  const [expiryDate, setExpiryDate] = useState(editData?.expiry_date?.split('T')[0] || '')
  const [dueDate, setDueDate] = useState(editData?.due_date?.split('T')[0] || '')
  const registered = vatRegisteredCo()
  const [vatMode, setVatMode] = useState<VatMode>(() => isEdit ? vatModeOf(editData?.tax_rate, editData?.vat_inclusive === 1) : 'EXCLUSIVE')
  const [vatModeTouched, setVatModeTouched] = useState(isEdit)
  const vatSelectorRef = useRef<HTMLDivElement>(null)
  const [extraCharge, setExtraCharge] = useState<{ label: string; amount: number }>({ label: editData?.extra_charge_label || '', amount: editData?.extra_charge_amount || 0 })
  const [discountAmount, setDiscountAmount] = useState(editData?.discount_amount ?? 0)
  const [notes, setNotes] = useState(editData?.notes || '')
  // แคมเปญ: ถ้าแก้ใบเดิมใช้ค่าเดิม ถ้าสร้างใหม่ค่อย default จากแคมเปญของลูกค้าตอนเลือก (เหมือน vatMode ด้านบน)
  const [campaign, setCampaign] = useState(editData?.campaign || '')
  const [campaignTouched, setCampaignTouched] = useState(isEdit)
  const [campaignOptions, setCampaignOptions] = useState<string[]>([])
  const [items, setItems] = useState<LineItem[]>(
    editData?.items?.length
      ? editData.items.map((it: any) => ({
          productId: it.stock_item_id || it.product_id || undefined,
          productName: it.product_name || '',
          quantity: it.quantity,
          unit: it.unit || '',
          unitPrice: it.unit_price,
          discountPercent: it.discount_percent || 0,
          priceEdited: true,
        }))
      : [{ productName: '', quantity: 1, unit: '', unitPrice: 0, discountPercent: 0 }]
  )
  const [products, setProducts] = useState<Product[]>([])
  const [saving, setSaving] = useState(false)
  const [showQuickAddCust, setShowQuickAddCust] = useState(false)

  const contactMode = customer?.vat_mode ?? null
  const { locked: vatLocked, hint: vatHint } = defaultVatMode({ side: 'sale', registered, contactMode })
  const effectiveVatMode: VatMode = vatLocked ? 'NONE' : vatMode
  const vatWarning = vatModeWarning(effectiveVatMode, { side: 'sale', registered, contactMode })
  const handleCustomerChange = (c: Customer | null) => {
    setCustomer(c)
    if (!vatModeTouched) setVatMode(defaultVatMode({ side: 'sale', registered, contactMode: c?.vat_mode ?? null }).mode)
    if (!campaignTouched) setCampaign(c?.campaign || '')
  }
  const handleCampaignChange = (v: string) => { setCampaign(v); setCampaignTouched(true) }
  const handleVatModeChange = (m: VatMode) => { setVatMode(m); setVatModeTouched(true) }
  const scrollToVatSelector = () => {
    vatSelectorRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' })
    vatSelectorRef.current?.querySelector<HTMLButtonElement>('[role="radio"][aria-checked="true"]')?.focus()
  }

  useEffect(() => {
    salesService.getProducts().then(setProducts).catch(() => {})
    if (isEdit && editData?.customer_id) {
      salesService.getCustomer(editData.customer_id).then(c => { if (c) setCustomer(c) }).catch(() => {})
    }
    api.get('/customers/meta/attribution-options').then(res => setCampaignOptions(res.data.data.campaigns)).catch(() => {})
  }, [])

  const handleSave = async () => {
    if (!customer) { toast.error(t('sales.validation.selectCustomer')); return }
    if (items.every(it => !it.productName && !it.productId)) { toast.error(t('sales.validation.addItem')); return }
    if (invalidLineValues(items, discountAmount, extraCharge.amount)) { toast.error(t('sales.validation.itemValues', { defaultValue: 'จำนวนต้องมากกว่า 0 และราคา/ส่วนลดต้องไม่ติดลบ (ส่วนลด % ไม่เกิน 100)' })); return }
    setSaving(true)
    try {
      const { rate, inclusive } = vatModeToFields(effectiveVatMode, tenantVatRate())
      const payload = {
        customerId: customer.id,
        expiryDate: expiryDate || undefined,
        dueDate: dueDate || null,
        taxRate: rate,
        vatInclusive: inclusive,
        extraChargeAmount: extraCharge.amount,
        extraChargeLabel: extraCharge.label,
        discountAmount,
        notes,
        campaign: isEdit ? campaign : (campaign || undefined),
        items: items.filter(it => it.productName || it.productId).map(it => ({
          productId: it.productId,
          productName: it.productName,
          quantity: it.quantity,
          unit: it.unit,
          unitPrice: it.unitPrice,
          discountPercent: it.discountPercent,
        })),
      }
      if (isEdit) {
        await salesService.updateQuotation(editData.id, payload)
        toast.success(t('sales.toast.quotationUpdated'))
      } else {
        await salesService.createQuotation(payload)
        toast.success(t('sales.toast.quotationCreated'))
      }
      onSaved()
    } catch (err: any) {
      toast.error(err?.response?.data?.message || t('sales.toast.quotationSaveFailed'))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="fixed inset-0 bg-[var(--fg-1)]/70 backdrop-blur-sm z-50 flex items-center justify-center p-4" onClick={onClose}>
      <motion.div initial={{ scale: 0.95, opacity: 0 }} animate={{ scale: 1, opacity: 1 }}
        onClick={e => e.stopPropagation()}
        className="bg-[var(--surface)] border border-[var(--border)] rounded-2xl w-full max-w-2xl flex flex-col" style={{ maxHeight: 'calc(100vh - 2rem)' }}>
        <div className="p-5 border-b border-[var(--border)] flex justify-between items-center shrink-0">
          <h2 className="text-lg font-bold text-[var(--fg-1)] flex items-center gap-2">
            <FileText className="w-5 h-5 text-[var(--primary)]" />
            {isEdit ? t('sales.quotationModal.titleEdit', { number: editData.quotation_number }) : t('sales.quotationModal.titleCreate')}
          </h2>
          <button onClick={onClose} className="p-1.5 rounded-lg hover:bg-[var(--bg)] text-[var(--fg-3)] hover:text-[var(--fg-1)]">
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="overflow-y-auto p-5 space-y-4">
          <div className="grid grid-cols-2 gap-4">
            <div className="col-span-2">
              <div className="flex justify-between items-center mb-1.5">
                <label className="text-sm text-[var(--fg-3)]">{t('sales.common.customerRequired')}</label>
                <button type="button" onClick={() => setShowQuickAddCust(true)}
                  className="flex items-center gap-1 text-xs text-[var(--primary)] hover:text-[var(--primary)]/80">
                  <Plus className="w-3.5 h-3.5" /> {t('sales.actions.addCustomer')}
                </button>
              </div>
              <CustomerSearch value={customer} onChange={handleCustomerChange} />
              {showQuickAddCust && (
                <QuickAddCustomerModal
                  onClose={() => setShowQuickAddCust(false)}
                  onCreated={c => { handleCustomerChange(c); setShowQuickAddCust(false) }}
                />
              )}
            </div>
            <div className="col-span-2" ref={vatSelectorRef}>
              <label className="block text-sm text-[var(--fg-3)] mb-1.5">{t('common.vatMode', { defaultValue: 'โหมด VAT' })}</label>
              <VatModeSelector value={effectiveVatMode} onChange={handleVatModeChange} locked={vatLocked} sourceHint={vatHint} warning={vatWarning} />
            </div>
            <div>
              <label className="block text-sm text-[var(--fg-3)] mb-1.5">{t('sales.common.expiryDate')}</label>
              <input type="date" value={expiryDate} onChange={e => setExpiryDate(e.target.value)}
                className="w-full bg-[var(--bg)] border border-[var(--border)] rounded-lg px-3 py-2 text-sm text-[var(--fg-1)] focus:outline-none focus:border-phopy-indigo" />
            </div>
            <div>
              <label className="block text-sm text-[var(--fg-3)] mb-1.5">{t('sales.common.dueDatePayment')}</label>
              <input type="date" value={dueDate} onChange={e => setDueDate(e.target.value)}
                className="w-full bg-[var(--bg)] border border-[var(--border)] rounded-lg px-3 py-2 text-sm text-[var(--fg-1)] focus:outline-none focus:border-phopy-indigo" />
            </div>
            <div>
              <label className="block text-sm text-[var(--fg-3)] mb-1.5">{t('sales.common.notes')}</label>
              <input type="text" value={notes} onChange={e => setNotes(e.target.value)} placeholder={t('sales.common.notesPlaceholder')}
                className="w-full bg-[var(--bg)] border border-[var(--border)] rounded-lg px-3 py-2 text-sm text-[var(--fg-1)] placeholder-gray-600 focus:outline-none focus:border-phopy-indigo" />
            </div>
            <div>
              <label className="block text-sm text-[var(--fg-3)] mb-1.5">{t('sales.common.campaign')}</label>
              <input type="text" value={campaign} list="qt-campaign-options" onChange={e => handleCampaignChange(e.target.value)}
                placeholder={t('sales.common.campaignPlaceholder')}
                className="w-full bg-[var(--bg)] border border-[var(--border)] rounded-lg px-3 py-2 text-sm text-[var(--fg-1)] placeholder-gray-600 focus:outline-none focus:border-phopy-indigo" />
              <datalist id="qt-campaign-options">
                {campaignOptions.map(c => <option key={c} value={c} />)}
              </datalist>
            </div>
          </div>

          <LineItemsEditor items={items} onChange={setItems} products={products} />
          <TotalsSummary items={items} mode={effectiveVatMode} discountAmount={discountAmount} setDiscountAmount={setDiscountAmount} extraCharge={extraCharge} setExtraCharge={setExtraCharge} onEditVat={scrollToVatSelector} />
        </div>

        <div className="p-5 border-t border-[var(--border)] flex flex-wrap gap-3 shrink-0">
          <button onClick={onClose} className="px-4 py-2 text-[var(--fg-3)] hover:text-[var(--fg-1)] text-sm">{t('sales.common.cancel')}</button>
          <button onClick={handleSave} disabled={saving}
            className="flex-1 flex items-center justify-center gap-2 py-2.5 bg-phopy-indigo text-white font-semibold rounded-lg hover:bg-phopy-indigo/80 disabled:opacity-50 text-sm">
            {saving ? <div className="w-4 h-4 border-2 border-current border-t-transparent rounded-full animate-spin" /> : isEdit ? <Pencil className="w-4 h-4" /> : <Plus className="w-4 h-4" />}
            {isEdit ? t('sales.common.saveEdit') : t('sales.createQuotation')}
          </button>
        </div>
      </motion.div>
    </div>
  )
}

// ─── Quotation Detail Modal ───────────────────────────────────────────────────
function QuotationDetailModal({ quotation, onClose, onRefresh, onConvert, companyName, alreadyConverted }: {
  quotation: Quotation; onClose: () => void; onRefresh: () => void; onConvert: (q: Quotation) => void; companyName?: string; alreadyConverted?: boolean
}) {
  const { t } = useTranslation()
  const [detail, setDetail] = useState<any>(null)
  const [loading, setLoading] = useState(true)
  const [updating, setUpdating] = useState(false)

  useEffect(() => {
    salesService.getQuotation(quotation.id)
      .then(r => setDetail(r.data))
      .catch(() => toast.error(t('sales.error.loadQuotations')))
      .finally(() => setLoading(false))
  }, [quotation.id])

  const handlePrint = (format: 'a4' | 'thermal') => {
    if (!detail) return
    const co = getCachedCompanySettings()
    const bank = getCachedDefaultBankAccount()
    printBill('qt', {
      ...detail,
      _company: co.name || '-',
      _companyAddress: co.address || '',
      _companyTax: co.tax_id || '',
      _companyPhone: co.phone || '',
      _companyLogo: co.logo_base64 || '',
      _bankName: bank?.bank_name || '',
      _bankAccountName: bank?.account_name || '',
      _bankAccountNumber: bank?.account_number || '',
      _bankQrImage: bank?.qr_code_base64 || '',
    }, format)
  }

  const updateStatus = async (status: string) => {
    setUpdating(true)
    try {
      await salesService.updateQuotationStatus(quotation.id, status)
      toast.success(t('sales.toast.statusUpdated'))
      onRefresh()
      onClose()
    } catch (err: any) {
      toast.error(err?.response?.data?.message || t('sales.toast.statusUpdateFailed'))
    } finally {
      setUpdating(false)
    }
  }

  const formatDate = (s?: string | null) => s ? new Date(s).toLocaleDateString('th-TH') : '-'
  const expiry = detail?.expiry_date || quotation.expiry_date
  const isExpired = !!(expiry && expiry.slice(0, 10) < todayStr())
  const qtDue = (detail ?? quotation).due_date
  const isDueOverdue = !!(qtDue && qtDue.slice(0, 10) < todayStr() && ['DRAFT', 'SENT'].includes(quotation.status) && !alreadyConverted)

  const isDead = ['CANCELLED', 'EXPIRED', 'REJECTED'].includes(quotation.status)
  const deadLabel = quotation.status === 'CANCELLED' ? t('sales.status.cancelled')
    : quotation.status === 'REJECTED' ? t('sales.status.rejected')
    : quotation.status === 'EXPIRED' ? t('sales.status.expired')
    : undefined
  const currentStep = alreadyConverted ? 'CONVERTED' : quotation.status
  const steps = [
    { key: 'DRAFT', label: t('sales.status.draft') },
    { key: 'SENT', label: t('sales.status.sent') },
    { key: 'ACCEPTED', label: t('sales.status.approved') },
    { key: 'CONVERTED', label: t('sales.stage.qt.converted') },
  ]

  const party = quotation.customer_code
    ? `${quotation.customer_name} (${quotation.customer_code})`
    : quotation.customer_name

  const itemRows: DocItemRow[] = (detail?.items || []).map((it: any, i: number) => {
    const name = it.product_name || it.productName || `${t('sales.common.itemNumberPrefix')} ${i + 1}`
    const sub = it.product_code || it.productCode || undefined
    const qty = Number(it.quantity || 0)
    const unit = it.unit ? unitLabel(it.unit) : undefined
    const price = Number(it.unit_price || 0)
    const discount = it.discount_percent > 0 ? `${it.discount_percent}%` : undefined
    const amount = Number(it.total_price ?? (qty * price))
    return { name, sub, qty, unit, price, discount, amount }
  })

  const totalsRows: { label: string; value: number; sign?: '+' | '-' }[] = [
    { label: t('sales.common.total'), value: Number(detail?.subtotal || 0) },
  ]
  if ((detail?.discount_amount || 0) > 0) {
    totalsRows.push({
      label: t('sales.common.discount'),
      value: Number(detail.discount_amount),
      sign: '-',
    })
  }
  if ((detail?.extra_charge_amount || 0) > 0) {
    totalsRows.push({
      label: detail.extra_charge_label || t('common.extraCharge'),
      value: Number(detail.extra_charge_amount),
      sign: '+',
    })
  }
  if ((detail?.tax_amount || 0) > 0) {
    totalsRows.push({
      label: `${t('sales.common.tax')} (${detail?.tax_rate ?? 0}%)`,
      value: Number(detail.tax_amount),
      sign: '+',
    })
  }

  const isLocked = isDead || !!alreadyConverted
  const canCancel = !isDead && !alreadyConverted

  const footer = (
    <div className="flex items-center justify-between gap-3 w-full flex-wrap">
      <div>
        <button type="button" onClick={onClose} className={btnClose}>
          {t('sales.common.close')}
        </button>
      </div>
      <div className="flex items-center gap-2 flex-wrap">
        {isLocked && <LockedNote text={t('sales.detail.lockedNote')} />}
        {canCancel && (
          <button type="button" onClick={() => updateStatus('CANCELLED')} disabled={updating} className={btnDanger}>
            {t('sales.common.cancel')}
          </button>
        )}
        {!loading && (
          <>
            <button type="button" onClick={() => handlePrint('a4')} className={btnSecondary} title={t('sales.actions.printA4')} aria-label={t('sales.actions.printA4')}>
              <Printer className="w-4 h-4" />
              <span className="hidden sm:inline">{t('sales.actions.printA4')}</span><span className="sm:hidden">A4</span>
            </button>
            <button type="button" onClick={() => handlePrint('thermal')} className={btnSecondary} title={t('sales.actions.printThermal')} aria-label={t('sales.actions.printThermal')}>
              <Printer className="w-4 h-4" />
              <span className="hidden sm:inline">{t('sales.actions.printThermal')}</span><span className="sm:hidden">80mm</span>
            </button>
          </>
        )}
        {quotation.status === 'DRAFT' && (
          <button type="button" onClick={() => updateStatus('ACCEPTED')} disabled={updating} className={btnSecondary}>
            {t('sales.status.approved')}
          </button>
        )}
        {quotation.status === 'DRAFT' && (
          <button type="button" onClick={() => updateStatus('SENT')} disabled={updating} className={btnPrimary}>
            {t('sales.actions.sendQuotation')}
          </button>
        )}
        {quotation.status === 'SENT' && (
          <button type="button" onClick={() => updateStatus('ACCEPTED')} disabled={updating} className={btnPrimary}>
            {t('sales.status.approved')}
          </button>
        )}
        {quotation.status === 'ACCEPTED' && !alreadyConverted && (
          <button type="button" onClick={() => onConvert(quotation)} disabled={updating} className={btnPrimary}>
            <ArrowRight className="w-4 h-4" />
            <span>{t('sales.actions.convertToSOFull')}</span>
          </button>
        )}
      </div>
    </div>
  )

  return (
    <DocModal
      title={t('sales.detail.title', { doc: t('sales.docType.quotation') })}
      onClose={onClose}
      footer={footer}
      wide
    >
      <DocBand icon={FileText} number={quotation.quotation_number} party={party} />

      <StatusFlow steps={steps} current={currentStep} dead={deadLabel} />

      {loading ? (
        <div className="text-center py-12">
          <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-phopy-indigo mx-auto" />
        </div>
      ) : (
        <>
          <DocSection title={t('sales.detail.docInfo')}>
            <FieldGrid
              fields={[
                { label: t('sales.common.date'), value: formatDate(detail?.quotation_date || quotation.quotation_date) },
                {
                  label: t('sales.common.expiryDate'),
                  value: formatDate(detail?.expiry_date || quotation.expiry_date),
                  tone: isExpired ? 'text-danger font-medium' : undefined,
                },
                {
                  label: t('sales.common.dueDatePayment'),
                  value: formatDate(qtDue),
                  tone: isDueOverdue ? 'text-danger font-medium' : undefined,
                },
                {
                  label: t('sales.detail.vatMode'),
                  value: detail
                    ? `${VAT_MODE_LABEL[vatModeOf(detail?.tax_rate, detail?.vat_inclusive === 1)]}${detail.tax_rate ? ` (${detail.tax_rate}%)` : ''}`
                    : '-',
                },
                { label: t('sales.common.campaign'), value: detail?.campaign || '-' },
                {
                  label: t('sales.detail.reference'),
                  value: detail?.so_number || detail?.sales_order_number || (alreadyConverted ? t('sales.stage.qt.converted') : '-'),
                },
              ]}
            />
          </DocSection>

          <DocSection title={t('sales.detail.customerInfo')}>
            <FieldGrid
              fields={[
                { label: t('sales.common.customerCode'), value: detail?.customer_code || quotation.customer_code || '-' },
                { label: t('sales.detail.taxId'), value: detail?.customer_tax_id || detail?.tax_id || '-' },
                { label: t('sales.detail.phone'), value: detail?.customer_phone || detail?.phone || '-' },
                { label: t('sales.detail.address'), value: detail?.customer_address || detail?.address || '-', full: true },
              ]}
            />
          </DocSection>

          <DocSection title={t('sales.common.items')}>
            <ItemsTable
              rows={itemRows}
              labels={{
                no: t('sales.detail.no'),
                item: t('sales.detail.item'),
                qty: t('sales.common.qty'),
                unit: t('sales.common.unit'),
                price: t('sales.common.unitPrice'),
                discount: t('sales.common.discount'),
                amount: t('sales.common.total'),
                empty: t('sales.detail.noItems'),
              }}
            />
            <div className="pt-2">
              <TotalsBox
                rows={totalsRows}
                grand={{
                  label: t('sales.common.grandTotal'),
                  value: Number(detail?.total_amount ?? quotation.total_amount ?? 0),
                }}
              />
            </div>
          </DocSection>

          {detail?.notes && (
            <DocSection title={t('sales.common.notes')}>
              <p className="text-sm text-[var(--fg-2)] whitespace-pre-wrap bg-[var(--surface-2)] rounded-xl p-3 border border-[var(--border)]">
                {detail.notes}
              </p>
            </DocSection>
          )}
        </>
      )}
    </DocModal>
  )
}

// ─── Create / Edit Sales Order Modal ─────────────────────────────────────────
function CreateSOModal({ sourceQuotation, onClose, onSaved, editData }: {
  sourceQuotation?: Quotation; onClose: () => void; onSaved: () => void; editData?: any
}) {
  const { t } = useTranslation()
  useModalClose(onClose)
  const isEdit = !!editData
  const [customer, setCustomer] = useState<Customer | null>(null)
  const [deliveryDate, setDeliveryDate] = useState(editData?.delivery_date?.split('T')[0] || '')
  const [dueDate, setDueDate] = useState(editData?.due_date?.split('T')[0] || sourceQuotation?.due_date?.split('T')[0] || '')
  const [customerPoNumber, setCustomerPoNumber] = useState(editData?.customer_po_number || '')
  const registered = vatRegisteredCo()
  const [vatMode, setVatMode] = useState<VatMode>(() => isEdit ? vatModeOf(editData?.tax_rate, editData?.vat_inclusive === 1) : 'EXCLUSIVE')
  const [vatModeTouched, setVatModeTouched] = useState(isEdit || !!sourceQuotation)
  const vatSelectorRef = useRef<HTMLDivElement>(null)
  const [extraCharge, setExtraCharge] = useState<{ label: string; amount: number }>({ label: editData?.extra_charge_label || '', amount: editData?.extra_charge_amount || 0 })
  const [discountAmount, setDiscountAmount] = useState(editData?.discount_amount ?? 0)
  const [notes, setNotes] = useState(editData?.notes || '')
  const [items, setItems] = useState<LineItem[]>(
    editData?.items?.length
      ? editData.items.map((it: any) => ({
          productId: it.stock_item_id || it.product_id || undefined,
          productName: it.product_name || '',
          quantity: it.quantity,
          unit: it.unit || '',
          unitPrice: it.unit_price,
          discountPercent: it.discount_percent || 0,
          quotationItemId: it.quotation_item_id || undefined,
          priceEdited: true,
        }))
      : [{ productName: '', quantity: 1, unit: '', unitPrice: 0, discountPercent: 0 }]
  )
  const [products, setProducts] = useState<Product[]>([])
  const [saving, setSaving] = useState(false)
  const [showQuickAddCust, setShowQuickAddCust] = useState(false)

  const contactMode = customer?.vat_mode ?? null
  const { locked: vatLocked, hint: vatHint } = defaultVatMode({ side: 'sale', registered, contactMode })
  const effectiveVatMode: VatMode = vatLocked ? 'NONE' : vatMode
  const vatWarning = vatModeWarning(effectiveVatMode, { side: 'sale', registered, contactMode })
  const handleCustomerChange = (c: Customer | null) => {
    setCustomer(c)
    if (!vatModeTouched) setVatMode(defaultVatMode({ side: 'sale', registered, contactMode: c?.vat_mode ?? null }).mode)
  }
  const handleVatModeChange = (m: VatMode) => { setVatMode(m); setVatModeTouched(true) }
  const scrollToVatSelector = () => {
    vatSelectorRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' })
    vatSelectorRef.current?.querySelector<HTMLButtonElement>('[role="radio"][aria-checked="true"]')?.focus()
  }

  useEffect(() => {
    salesService.getProducts().then(prods => {
      setProducts(prods)
      // Pre-fill from quotation (after products loaded so we can lookup names)
      if (sourceQuotation) {
        salesService.getQuotation(sourceQuotation.id).then(r => {
          const qt = r.data
          if (qt) {
            setVatMode(vatModeOf(qt.tax_rate, qt.vat_inclusive === 1))
            setDiscountAmount(qt.discount_amount || 0)
            setExtraCharge({ label: qt.extra_charge_label || '', amount: qt.extra_charge_amount || 0 })
            if (qt.due_date) setDueDate(String(qt.due_date).split('T')[0])
            if (qt.notes) setNotes(qt.notes)
            if (qt.customer_id) salesService.getCustomer(qt.customer_id).then(c => { if (c) setCustomer(c) }).catch(() => {})
            if (qt.items?.length) {
              setItems(qt.items.map((it: any) => {
                const pid = it.stock_item_id || it.product_id || undefined
                const pname = it.product_name || prods.find(p => p.id === pid)?.name || ''
                return {
                  productId: pid,
                  productName: pname,
                  quantity: it.quantity,
                  unit: it.unit || '',
                  unitPrice: it.unit_price,
                  discountPercent: it.discount_percent || 0,
                  quotationItemId: it.id,
                  priceEdited: true,
                }
              }))
            }
          }
        }).catch(() => {})
      }
      // Edit mode: load existing customer
      if (isEdit && editData?.customer_id) {
        salesService.getCustomer(editData.customer_id).then(c => { if (c) setCustomer(c) }).catch(() => {})
      }
    }).catch(() => toast.error(t('sales.toast.loadProductsFailed', { defaultValue: 'โหลดรายการสินค้าไม่สำเร็จ' })))
  }, [])

  const handleSave = async () => {
    if (!customer) { toast.error(t('sales.validation.selectCustomer')); return }
    if (items.every(it => !it.productName && !it.productId)) { toast.error(t('sales.validation.addItem')); return }
    if (invalidLineValues(items, discountAmount, extraCharge.amount)) { toast.error(t('sales.validation.itemValues', { defaultValue: 'จำนวนต้องมากกว่า 0 และราคา/ส่วนลดต้องไม่ติดลบ (ส่วนลด % ไม่เกิน 100)' })); return }
    setSaving(true)
    try {
      const { rate, inclusive } = vatModeToFields(effectiveVatMode, tenantVatRate())
      const payload = {
        customerId: customer.id,
        quotationId: sourceQuotation?.id,
        deliveryDate: deliveryDate || undefined,
        dueDate: dueDate || null,
        customerPoNumber: customerPoNumber.trim() || null,
        taxRate: rate,
        vatInclusive: inclusive,
        extraChargeAmount: extraCharge.amount,
        extraChargeLabel: extraCharge.label,
        discountAmount,
        notes,
        items: items.filter(it => it.productName || it.productId).map(it => ({
          productId: it.productId,
          productName: it.productName,
          quantity: it.quantity,
          unit: it.unit,
          unitPrice: it.unitPrice,
          discountPercent: it.discountPercent,
          quotationItemId: it.quotationItemId,
        })),
      }
      if (isEdit) {
        await salesService.updateSalesOrder(editData.id, payload)
        toast.success(t('sales.toast.orderUpdated'))
      } else {
        await salesService.createSalesOrder(payload)
        toast.success(t('sales.toast.orderCreated'))
      }
      onSaved()
    } catch (err: any) {
      toast.error(err?.response?.data?.message || (isEdit ? t('sales.toast.orderSaveFailed') : t('sales.toast.orderSaveFailed')))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="fixed inset-0 bg-[var(--fg-1)]/70 backdrop-blur-sm z-50 flex items-center justify-center p-4" onClick={onClose}>
      <motion.div initial={{ scale: 0.95, opacity: 0 }} animate={{ scale: 1, opacity: 1 }}
        onClick={e => e.stopPropagation()}
        className="bg-[var(--surface)] border border-[var(--border)] rounded-2xl w-full max-w-2xl flex flex-col" style={{ maxHeight: 'calc(100vh - 2rem)' }}>
        <div className="p-5 border-b border-[var(--border)] flex justify-between items-center shrink-0">
          <h2 className="text-lg font-bold text-[var(--fg-1)] flex items-center gap-2">
            <ShoppingCart className="w-5 h-5 text-purple-400" />
            {isEdit ? t('sales.orderModal.titleEdit', { number: editData.so_number }) : sourceQuotation ? t('sales.orderModal.titleConvert', { quotation: sourceQuotation.quotation_number, number: sourceQuotation.quotation_number }) : t('sales.orderModal.titleCreate')}
          </h2>
          <button onClick={onClose} className="p-1.5 rounded-lg hover:bg-[var(--bg)] text-[var(--fg-3)] hover:text-[var(--fg-1)]"><X className="w-4 h-4" /></button>
        </div>

        <div className="overflow-y-auto p-5 space-y-4">
          <div className="grid grid-cols-2 gap-4">
            <div className="col-span-2">
              <div className="flex justify-between items-center mb-1.5">
                <label className="text-sm text-[var(--fg-3)]">{t('sales.common.customerRequired')}</label>
                <button type="button" onClick={() => setShowQuickAddCust(true)}
                  className="flex items-center gap-1 text-xs text-[var(--primary)] hover:text-[var(--primary)]/80">
                  <Plus className="w-3.5 h-3.5" /> {t('sales.actions.addCustomer')}
                </button>
              </div>
              <CustomerSearch value={customer} onChange={handleCustomerChange} />
              {showQuickAddCust && (
                <QuickAddCustomerModal
                  onClose={() => setShowQuickAddCust(false)}
                  onCreated={c => { handleCustomerChange(c); setShowQuickAddCust(false) }}
                />
              )}
            </div>
            <div className="col-span-2" ref={vatSelectorRef}>
              <label className="block text-sm text-[var(--fg-3)] mb-1.5">{t('common.vatMode', { defaultValue: 'โหมด VAT' })}</label>
              <VatModeSelector value={effectiveVatMode} onChange={handleVatModeChange} locked={vatLocked} sourceHint={vatHint} warning={vatWarning} />
            </div>
            <div>
              <label className="block text-sm text-[var(--fg-3)] mb-1.5">{t('sales.common.deliveryDate')}</label>
              <input type="date" value={deliveryDate} onChange={e => setDeliveryDate(e.target.value)}
                className="w-full bg-[var(--bg)] border border-[var(--border)] rounded-lg px-3 py-2 text-sm text-[var(--fg-1)] focus:outline-none focus:border-phopy-indigo" />
            </div>
            <div>
              <label className="block text-sm text-[var(--fg-3)] mb-1.5">{t('sales.common.customerPo', 'เลขที่ PO ลูกค้า')}</label>
              <input type="text" maxLength={50} value={customerPoNumber} onChange={e => setCustomerPoNumber(e.target.value)}
                placeholder={t('sales.common.customerPoPlaceholder', 'เช่น PO-2026-001 (ถ้ามี)')}
                className="w-full bg-[var(--bg)] border border-[var(--border)] rounded-lg px-3 py-2 text-sm text-[var(--fg-1)] placeholder-gray-600 focus:outline-none focus:border-phopy-indigo" />
            </div>
            <div>
              <label className="block text-sm text-[var(--fg-3)] mb-1.5">{t('sales.common.dueDatePayment')}</label>
              <input type="date" value={dueDate} onChange={e => setDueDate(e.target.value)}
                className="w-full bg-[var(--bg)] border border-[var(--border)] rounded-lg px-3 py-2 text-sm text-[var(--fg-1)] focus:outline-none focus:border-phopy-indigo" />
            </div>
            <div className="col-span-2">
              <label className="block text-sm text-[var(--fg-3)] mb-1.5">{t('sales.common.notes')}</label>
              <input type="text" value={notes} onChange={e => setNotes(e.target.value)} placeholder={t('sales.common.notesPlaceholder')}
                className="w-full bg-[var(--bg)] border border-[var(--border)] rounded-lg px-3 py-2 text-sm text-[var(--fg-1)] placeholder-gray-600 focus:outline-none focus:border-phopy-indigo" />
            </div>
          </div>

          <LineItemsEditor items={items} onChange={setItems} products={products} />
          <TotalsSummary items={items} mode={effectiveVatMode} discountAmount={discountAmount} setDiscountAmount={setDiscountAmount} extraCharge={extraCharge} setExtraCharge={setExtraCharge} onEditVat={scrollToVatSelector} />
        </div>

        <div className="p-5 border-t border-[var(--border)] flex flex-wrap gap-3 shrink-0">
          <button onClick={onClose} className="px-4 py-2 text-[var(--fg-3)] hover:text-[var(--fg-1)] text-sm">{t('sales.common.cancel')}</button>
          <button onClick={handleSave} disabled={saving}
            className="flex-1 flex items-center justify-center gap-2 py-2.5 bg-purple-500 text-[var(--fg-1)] font-semibold rounded-lg hover:bg-purple-600 disabled:opacity-50 text-sm">
            {saving ? <div className="w-4 h-4 border-2 border-current border-t-transparent rounded-full animate-spin" /> : isEdit ? <Pencil className="w-4 h-4" /> : <Plus className="w-4 h-4" />}
            {isEdit ? t('sales.common.saveEdit') : sourceQuotation ? t('sales.actions.convertToOrder') : t('sales.createOrder')}
          </button>
        </div>
      </motion.div>
    </div>
  )
}

// ─── Sales Order Detail Modal ─────────────────────────────────────────────────
// เส้นทางเอกสารของดีล: ใบเสนอราคา → ใบสั่งขาย → ใบส่งของ → ใบแจ้งหนี้ → เก็บเงิน
// ต่างจาก Status Flow ด้านบนตรงที่ไล่ตามสายเอกสารจริง และบอกว่าเงินเข้าครบหรือยัง
function DealTimeline({ soId, advances, onLoaded }: { soId: string; advances?: AdvanceReceiptRow[]; onLoaded?: (d: any) => void }) {
  const { t } = useTranslation()
  const [data, setData] = useState<any>(null)
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    let alive = true
    api.get(`/receivables/deal-timeline/${soId}`)
      .then(r => { if (alive) { setData(r.data.data); onLoaded?.(r.data.data) } })
      .catch(() => {})
      .finally(() => { if (alive) setLoading(false) })
    return () => { alive = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [soId])

  if (loading) return <div className="h-20 rounded-lg bg-[var(--surface-2)] animate-pulse" />
  if (!data) return null

  const fmtB = (n: number) => `฿${Math.round(n).toLocaleString('th-TH')}`

  // SO → ADV → DO/INV → RC: แทรกใบรับมัดจำต่อท้ายใบสั่งขาย (ถ้า backend ยังไม่ส่งขั้นนี้มาเอง)
  const live = (advances || []).filter(a => a.status !== 'CANCELLED')
  const stages: any[] = [...data.stages]
  if (live.length && !stages.some(s => /adv/i.test(s.key))) {
    const at = stages.findIndex(s => s.key === 'salesOrder')
    stages.splice(at + 1, 0, {
      key: 'advance', done: true, docNumber: live.length > 1 ? `${live[0].advance_number} +${live.length - 1}` : live[0].advance_number,
      amount: live.reduce((s, a) => s + Number(a.total_amount || 0), 0),
    })
  }

  return (
    <div className="rounded-lg border border-[var(--border)] p-3">
      <p className="text-xs font-semibold text-[var(--fg-2)] mb-2.5">{t('sales.dealTimeline.title')}</p>
      <div className="flex items-stretch gap-1 overflow-x-auto pb-1">
        {stages.map((s: any, i: number) => (
          <div key={s.key} className="flex items-center gap-1 shrink-0">
            <div className={`min-w-[94px] rounded-lg px-2.5 py-2 border ${s.done ? 'border-success/30 bg-[var(--success-soft)]' : 'border-[var(--border)] bg-[var(--surface-2)]'}`}>
              <p className={`text-[10px] font-medium ${s.done ? 'text-success' : 'text-[var(--fg-4)]'}`}>{String(t(`sales.dealTimeline.${s.key}`, s.key === 'advance' ? 'ใบรับมัดจำ (ADV)' : s.key))}</p>
              <p className="text-[11px] font-mono text-[var(--fg-2)] truncate">{s.docNumber || '—'}</p>
              {s.amount != null && <p className="text-[11px] font-semibold text-[var(--fg-1)] tabular-nums">{fmtB(s.amount)}</p>}
            </div>
            {i < stages.length - 1 && <ArrowRight className="w-3 h-3 text-[var(--fg-4)] shrink-0" />}
          </div>
        ))}
      </div>
      {data.summary.outstandingAmount > 0 && (
        <p className="text-[11px] text-danger mt-2">
          {t('sales.dealTimeline.outstanding', { amount: fmtB(data.summary.outstandingAmount) })}
        </p>
      )}
    </div>
  )
}

function SODetailModal({ salesOrder, onClose, onRefresh, onCreateInvoice, companyName, deliveryOrders = [], onConfirmShortfall }: {
  salesOrder: SalesOrder; onClose: () => void; onRefresh: () => void; onCreateInvoice: () => void; companyName?: string
  /** ใบส่งของที่ยังไม่ยกเลิกของ SO นี้ (1..N ใบ) */
  deliveryOrders?: DeliveryOrder[]
  /** เปิดกล่องเสนอสั่งผลิตส่วนที่ขาด (SO ยืนยัน+จองสต็อกแล้ว ไม่บล็อก) */
  onConfirmShortfall?: (so: SalesOrder) => void
}) {
  const { t } = useTranslation()
  const { user } = useAuth()
  // Cancel reverses stock + journal for CONFIRMED+ orders — gate behind ADMIN/MANAGER/MASTER
  // same as other irreversible accounting actions elsewhere in the app.
  const canCancelDoc = user?.role === 'ADMIN' || user?.role === 'MANAGER' || user?.role === 'MASTER'
  const canEditDue = canManageCollections(user?.role)
  const canEditFinancials = user?.role === 'ADMIN' || user?.role === 'MASTER' || user?.role === 'OWNER'
  const [detail, setDetail] = useState<any>(null)
  const [showEditFinancials, setShowEditFinancials] = useState(false)
  const [loading, setLoading] = useState(true)
  const [updating, setUpdating] = useState(false)
  const [creatingInv, setCreatingInv] = useState(false)
  const [showSourceDoc, setShowSourceDoc] = useState(false)
  const [editingPo, setEditingPo] = useState(false)
  const [poDraft, setPoDraft] = useState('')
  const [savingPo, setSavingPo] = useState(false)
  // Sales Phase 2/3 — มัดจำ / ใบส่งของหลายใบ / ร่างใบแจ้งหนี้ / แก้รายการหลังยืนยัน
  const canEditUp = ['MANAGER', 'ADMIN', 'MASTER', 'OWNER'].includes(user?.role || '')
  const [adv, setAdv] = useState<{ receipts: AdvanceReceiptRow[]; summary: AdvanceApplicationSummary } | null>(null)
  const [timeline, setTimeline] = useState<any>(null)
  const [reloadKey, setReloadKey] = useState(0)
  const [showAdvance, setShowAdvance] = useState(false)
  const [showCreateDO, setShowCreateDO] = useState(false)
  const [confirmDOrow, setConfirmDOrow] = useState<DeliveryOrder | null>(null)
  const [showDraftInv, setShowDraftInv] = useState(false)
  const [showEditItems, setShowEditItems] = useState(false)
  const [editProducts, setEditProducts] = useState<Product[]>([])
  const [showCancel, setShowCancel] = useState(false)
  const [excess, setExcess] = useState<ExcessAdvanceAction>({ settlementChoice: 'CUSTOMER_CREDIT' })
  const [voidingAdv, setVoidingAdv] = useState<string | null>(null)

  useEffect(() => {
    salesService.getSalesOrder(salesOrder.id).then(r => setDetail(r.data)).catch(() => toast.error(t('sales.error.loadOrders'))).finally(() => setLoading(false))
  }, [salesOrder.id, salesOrder.status, reloadKey])

  // เงินมัดจำ — DRAFT/PENDING ยังรับไม่ได้ จึงไม่ต้องโหลด
  useEffect(() => {
    if (['DRAFT', 'PENDING_APPROVAL'].includes(salesOrder.status)) return
    salesService.listAdvanceReceipts(salesOrder.id).then(setAdv).catch(() => {})
  }, [salesOrder.id, salesOrder.status, reloadKey])

  /** โหลด SO/มัดจำใหม่ + บอกหน้าแม่ให้รีเฟรชรายการ */
  const reloadAll = () => { setReloadKey(k => k + 1); onRefresh() }
  /** SO ยืนยัน/แก้รายการแล้วของไม่พอ → เสนอสั่งผลิต (ไม่บล็อก) */
  const suggestShortfall = (res: { shortfall?: any[] }) => {
    if (res?.shortfall?.length) {
      toast.success(t('sales.shortfall.confirmedToast', 'ยืนยันคำสั่งขายและจองสต็อกแล้ว — มีสินค้าไม่พอพร้อมขาย'))
      onConfirmShortfall?.(salesOrder)
    }
  }
  const openEditItems = async () => {
    try { if (!editProducts.length) setEditProducts(await salesService.getProducts()) } catch { /* ใช้รายการว่าง — ยังแก้จำนวน/ราคาได้ */ }
    setShowEditItems(true)
  }

  const printAdv = (row: AdvanceReceiptRow, fmt: 'a4' | 'thermal') => {
    const co = getCachedCompanySettings()
    const bank = getCachedDefaultBankAccount()
    printBill('adv', { ...row, _company: co.name || '-', _companyAddress: co.address || '', _companyTax: co.tax_id || '', _companyPhone: co.phone || '', _companyLogo: co.logo_base64 || '', _bankName: bank?.bank_name || '', _bankAccountName: bank?.account_name || '', _bankAccountNumber: bank?.account_number || '', _bankQrImage: bank?.qr_code_base64 || '' }, fmt)
  }

  const voidAdv = async (row: AdvanceReceiptRow) => {
    const reason = window.prompt(t('sales.advance.voidReason', 'เหตุผลที่ยกเลิกใบรับเงินมัดจำ'))
    if (!reason?.trim()) return
    setVoidingAdv(row.id)
    try {
      const res = await salesService.voidAdvanceReceipt(row.id, reason.trim())
      // 202 = ส่งขออนุมัติ (ยังไม่ยกเลิกจนกว่าผู้อนุมัติยืนยัน)
      toast.success(res?.pending_approval ? (res.message || t('sales.advance.voidPending', 'ส่งคำขอยกเลิกใบรับเงินมัดจำให้ผู้อนุมัติแล้ว')) : t('sales.advance.voided', 'ยกเลิกใบรับเงินมัดจำแล้ว'))
      reloadAll()
    } catch (err: any) { toast.error(err?.response?.data?.message || t('sales.advance.voidFailed', 'ยกเลิกใบรับเงินมัดจำไม่สำเร็จ')) }
    finally { setVoidingAdv(null) }
  }

  const handleSaveSODueDate = async (nextDue: string | null) => {
    try {
      await salesService.updateSODueDate(salesOrder.id, nextDue)
      setDetail((prev: any) => prev ? { ...prev, due_date: nextDue } : prev)
      toast.success(t('sales.toast.dueDateUpdated'))
      onRefresh()
    } catch (err: any) {
      toast.error(err?.response?.data?.message || t('sales.toast.dueDateUpdateFailed'))
      throw err
    }
  }

  const handleSaveCustomerPo = async () => {
    setSavingPo(true)
    try {
      const nextPo = poDraft.trim() || null
      const res = await salesService.updateSalesOrderCustomerPo(salesOrder.id, nextPo)
      setDetail((prev: any) => prev ? { ...prev, customer_po_number: res?.data?.customer_po_number ?? nextPo } : prev)
      setEditingPo(false)
      toast.success(t('sales.toast.customerPoUpdated', 'บันทึกเลขที่ PO ลูกค้าแล้ว'))
      onRefresh()
    } catch (err: any) {
      toast.error(err?.response?.data?.message || t('sales.toast.customerPoUpdateFailed', 'บันทึกเลขที่ PO ลูกค้าไม่สำเร็จ'))
    } finally {
      setSavingPo(false)
    }
  }

  const handlePrint = () => {
    if (!detail) return
    const co = getCachedCompanySettings()
    const bank = getCachedDefaultBankAccount()
    printBill('so', { ...detail, _company: co.name || '-', _companyAddress: co.address || '', _companyTax: co.tax_id || '', _companyPhone: co.phone || '', _companyLogo: co.logo_base64 || '', _bankName: bank?.bank_name || '', _bankAccountName: bank?.account_name || '', _bankAccountNumber: bank?.account_number || '', _bankQrImage: bank?.qr_code_base64 || '' }, 'a4')
  }

  const advRemaining = Number(adv?.summary.advanceRemainingAmount) || 0
  const updateStatus = async (status: string, extra?: { excessAdvanceAction?: ExcessAdvanceAction }) => {
    setUpdating(true)
    try {
      const result = await salesService.updateSOStatus(salesOrder.id, status, extra)
      if (result?.pending_approval) {
        // ยืนยัน SO ที่ต้องอนุมัติ หรือยกเลิก SO (ต้องขออนุมัติเสมอ) — ยังไม่เปลี่ยนสถานะจนกว่าผู้อนุมัติยืนยัน
        toast.success(result.message || 'ส่งคำขออนุมัติแล้ว กรุณารอ Approver ยืนยัน')
      } else if (result?.shortfall?.length) {
        suggestShortfall(result)
      } else {
        toast.success(t('sales.toast.statusUpdated'))
      }
      onRefresh()
      onClose()
    } catch (err: any) {
      // มีมัดจำคงเหลือแต่ยังไม่ได้เลือกคืนเงิน/เก็บเป็นเครดิต → เปิดหน้าเลือก
      if (err?.response?.data?.code === 'ADVANCE_SETTLEMENT_REQUIRED') { setShowCancel(true); return }
      toast.error(err?.response?.data?.message || t('sales.toast.statusUpdateFailed'))
    } finally { setUpdating(false) }
  }
  const onCancelClick = () => advRemaining > 0.005 ? setShowCancel(true) : updateStatus('CANCELLED')

  const handleCreateInvoice = async () => {
    setCreatingInv(true)
    try {
      await salesService.createInvoice(salesOrder.id)
      toast.success(t('sales.toast.invoiceCreated'))
      onCreateInvoice()
    } catch (err: any) { toast.error(err?.response?.data?.message || t('sales.toast.invoiceCreateFailed')) }
    finally { setCreatingInv(false) }
  }

  const fmtD = (s: string) => s ? new Date(s).toLocaleDateString('th-TH') : '-'

  // SO หลัง Phase 2: ส่งของ/ออกบิลผ่านใบส่งของ (DO) เท่านั้น — READY/PARTIAL → DELIVERED มือใช้ได้เฉพาะ SO เก่า (legacy)
  const legacySO = Number(detail?.legacy_stock_deducted) === 1
  const SO_FLOW = ['DRAFT', 'CONFIRMED', 'PROCESSING', 'READY', 'PARTIAL', 'DELIVERED', 'COMPLETED']
  const nextStatus: Record<string, string> = { DRAFT: 'CONFIRMED', CONFIRMED: 'PROCESSING', PROCESSING: 'READY', DELIVERED: 'COMPLETED' }
  if (legacySO) { nextStatus.READY = 'DELIVERED'; nextStatus.PARTIAL = 'DELIVERED' }
  const nextLabel: Record<string, string> = { DRAFT: t('sales.soActions.confirmSO'), CONFIRMED: t('sales.soActions.startProcessing'), PROCESSING: t('sales.status.readyToShip'), READY: t('sales.status.delivered'), PARTIAL: t('sales.status.delivered'), DELIVERED: t('sales.status.completed') }

  // ยอดค้างส่ง/สถานะที่เปิดปุ่มได้ (ตามสัญญา §8.2)
  const remainingToDeliver = (detail?.items || []).reduce((s: number, it: any) => s + Math.max(0, (Number(it.quantity) || 0) - (Number(it.delivered_qty) || 0)), 0)
  const activeDOs = deliveryOrders.filter(d => d.status !== 'CANCELLED')
  const canCreateDO = !!detail && ['CONFIRMED', 'PROCESSING', 'READY', 'PARTIAL'].includes(salesOrder.status) && remainingToDeliver > 0
  const canEditItems = !!detail && ['CONFIRMED', 'PROCESSING', 'READY'].includes(salesOrder.status) && activeDOs.length === 0
  const canReceiveAdvance = !!adv && !['DRAFT', 'PENDING_APPROVAL', 'CANCELLED'].includes(salesOrder.status) && Number(adv.summary.maxReceivableAdvance) > 0.005
  const canDraftInv = !!detail && ['CONFIRMED', 'PROCESSING', 'READY', 'PARTIAL'].includes(salesOrder.status) && !legacySO

  const dead = ['CANCELLED', 'REJECTED'].includes(salesOrder.status)
    ? t(STATUS_CONFIG[salesOrder.status]?.labelKey as any || 'sales.status.cancelled')
    : undefined

  const itemRows: DocItemRow[] = (detail?.items || []).map((it: any, i: number) => {
    const insufficient = it.stock_item_id && (it.stock_qty ?? Infinity) < it.quantity
    return {
      name: it.product_name || `${t('sales.common.itemNumberPrefix')} ${i + 1}`,
      warn: insufficient ? t('sales.statusBadge.outOfStock', { count: it.stock_qty ?? 0 }) : undefined,
      qty: Number(it.quantity) || 0,
      unit: unitLabelTh(it.unit) || it.unit || '-',
      price: Number(it.unit_price) || 0,
      discount: it.discount_percent > 0 ? `${it.discount_percent}%` : '-',
      amount: Number(it.total_price) || 0,
    }
  })

  const totalRows: { label: string; value: number; sign?: '+' | '-' }[] = [
    { label: t('sales.common.total'), value: Number(detail?.subtotal) || 0 },
  ]
  if ((detail?.discount_amount || 0) > 0) {
    totalRows.push({ label: t('sales.common.discount'), value: Number(detail.discount_amount), sign: '-' })
  }
  if ((detail?.extra_charge_amount || 0) > 0) {
    totalRows.push({ label: detail.extra_charge_label || t('common.extraCharge', { defaultValue: 'ค่าใช้จ่ายเพิ่มเติม' }), value: Number(detail.extra_charge_amount), sign: '+' })
  }
  if ((detail?.tax_amount || 0) > 0) {
    totalRows.push({ label: `${t('sales.common.tax')} (${detail.tax_rate}%)`, value: Number(detail.tax_amount), sign: '+' })
  }

  const isLocked = salesOrder.status === 'CANCELLED' || (!nextStatus[salesOrder.status] && salesOrder.status === 'COMPLETED')

  const footerContent = (
    <div className="flex items-center justify-between gap-3 flex-wrap">
      <div className="flex items-center gap-2">
        <button type="button" onClick={onClose} className={btnClose}>
          {t('sales.common.close')}
        </button>
        {canCancelDoc && !['CANCELLED', 'COMPLETED'].includes(salesOrder.status) && (
          <button
            type="button"
            onClick={onCancelClick}
            disabled={updating}
            className={btnDanger}
          >
            {t('sales.common.cancel')}
          </button>
        )}
      </div>
      <div className="flex items-center gap-2 flex-wrap ml-auto">
        {!loading && (
          <button
            type="button"
            onClick={handlePrint}
            title={t('sales.actions.printSOA4')}
            className={btnSecondary}
          >
            <Printer className="w-4 h-4" />
            <span className="hidden sm:inline">{t('sales.actions.printA4')}</span><span className="sm:hidden">A4</span>
          </button>
        )}
        <button
          type="button"
          onClick={() => setShowSourceDoc(true)}
          title={t('sales.detail.docTrail', { defaultValue: 'สายเอกสาร' })}
          className={btnSecondary}
        >
          <FileText className="w-4 h-4" />
          <span className="hidden sm:inline">{t('sales.detail.docTrail')}</span>
        </button>
        {salesOrder.status === 'PENDING_APPROVAL' && (
          <span className="flex items-center gap-1.5 text-xs text-amber-500 px-3 py-2 rounded-xl bg-amber-500/10 border border-amber-500/30 font-medium">
            <Clock className="w-3.5 h-3.5" />
            {t('sales.detail.pendingApprovalBanner', { defaultValue: 'รออนุมัติจาก Approver' })}
          </span>
        )}
        {canReceiveAdvance && (
          <button type="button" onClick={() => setShowAdvance(true)} className={btnSecondary}>
            <Banknote className="w-4 h-4" />
            <span>{t('sales.advance.receive', 'รับเงินมัดจำ')}</span>
          </button>
        )}
        {canDraftInv && (
          <button type="button" onClick={() => setShowDraftInv(true)} className={btnSecondary}>
            <FileText className="w-4 h-4" />
            <span>{t('sales.draftInvoice.view', 'ดูร่างใบแจ้งหนี้')}</span>
          </button>
        )}
        {canEditItems && (
          <button type="button" onClick={openEditItems} className={btnSecondary}>
            <Pencil className="w-4 h-4" />
            <span>{t('sales.soEdit.button', 'แก้ไขรายการ')}</span>
          </button>
        )}
        {!!detail && !legacySO && ['CONFIRMED', 'PROCESSING', 'READY', 'PARTIAL'].includes(salesOrder.status) && onConfirmShortfall && (
          <button type="button" onClick={() => onConfirmShortfall(salesOrder)} className={btnSecondary}>
            <Layers className="w-4 h-4" />
            <span>{t('sales.shortfall.produceBtn', 'สั่งผลิตส่วนที่ขาด')}</span>
          </button>
        )}
        {canCreateDO && (
          <button type="button" onClick={() => setShowCreateDO(true)} className={btnSecondary}>
            <Package className="w-4 h-4" />
            <span>{t('sales.do.create', 'ออกใบส่งของ (DO)')}</span>
          </button>
        )}
        {canEditFinancials && !loading && detail && ['CONFIRMED', 'PROCESSING', 'READY', 'PARTIAL', 'DELIVERED', 'COMPLETED'].includes(salesOrder.status) && (
          <button
            type="button"
            onClick={() => setShowEditFinancials(true)}
            className={btnSecondary}
          >
            <Pencil className="w-4 h-4" />
            <span>{t('sales.actions.editFinancials', { defaultValue: 'แก้ไข VAT / ราคา' })}</span>
          </button>
        )}
        {legacySO && ['CONFIRMED', 'PROCESSING', 'READY', 'PARTIAL', 'DELIVERED', 'COMPLETED'].includes(salesOrder.status) && (
          <button
            type="button"
            onClick={handleCreateInvoice}
            disabled={creatingInv}
            className={btnSecondary}
          >
            {creatingInv ? <div className="w-3.5 h-3.5 border-2 border-current border-t-transparent rounded-full animate-spin" /> : <Receipt className="w-4 h-4" />}
            <span>{t('sales.actions.createInvoice')}</span>
          </button>
        )}
        {nextStatus[salesOrder.status] && salesOrder.status !== 'PENDING_APPROVAL' && (
          <button
            type="button"
            onClick={() => updateStatus(nextStatus[salesOrder.status])}
            disabled={updating}
            className={btnPrimary}
          >
            {updating && <div className="w-3.5 h-3.5 border-2 border-current border-t-transparent rounded-full animate-spin" />}
            <span>{nextLabel[salesOrder.status]}</span>
          </button>
        )}
        {isLocked && (
          <LockedNote text={t('sales.detail.lockedNote')} />
        )}
      </div>
    </div>
  )

  return (
    <>
      <DocModal
        wide
        title={t('sales.detail.title', { doc: t('sales.docType.salesOrder') })}
        onClose={onClose}
        footer={footerContent}
      >
        <DocBand
          icon={ShoppingBag}
          number={salesOrder.so_number}
          party={salesOrder.customer_code ? `${salesOrder.customer_name} (${salesOrder.customer_code})` : salesOrder.customer_name}
        />

        <div className="flex items-center justify-between gap-3 flex-wrap">
          <div className="flex-1 min-w-0 overflow-x-auto">
            <StatusFlow
              steps={SO_FLOW.map(s => ({ key: s, label: t(STATUS_CONFIG[s]?.labelKey as any || s) }))}
              current={salesOrder.status}
              dead={dead}
            />
          </div>
          <StatusBadge payment status={salesOrder.payment_status} />
        </div>

        <DealTimeline soId={salesOrder.id} advances={adv?.receipts} onLoaded={setTimeline} />

        {/* สรุปเงิน: ยอดสั่งซื้อ / มัดจำ / ออกบิลแล้ว / ค้างชำระ */}
        {adv && (() => {
          const s = adv.summary
          const paidOnInv = (timeline?.invoices || []).reduce((sum: number, i: any) => sum + (Number(i.paid_amount) || 0), 0)
          const balance = Math.max(0, (Number(s.orderedAmount) || 0) - (Number(s.advanceReceivedAmount) || 0) - paidOnInv)
          const fb = (n: number) => `฿${(Number(n) || 0).toLocaleString('th-TH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
          const cards = [
            { label: t('sales.money.ordered', 'ยอดสั่งซื้อสุทธิ'), value: fb(s.orderedAmount), sub: '' },
            { label: t('sales.money.advance', 'รับมัดจำแล้ว'), value: fb(s.advanceReceivedAmount), sub: `${t('sales.money.advanceLeft', 'คงเหลือตัดบิล')} ${fb(s.advanceRemainingAmount)}` },
            { label: t('sales.money.invoiced', 'ออกใบกำกับแล้ว'), value: fb(s.invoicedAmount), sub: '' },
            { label: t('sales.money.balance', 'ค้างชำระรวม'), value: fb(balance), sub: '' },
          ]
          return (
            <div className="grid grid-cols-2 md:grid-cols-4 gap-2">
              {cards.map(c => (
                <div key={c.label} className="rounded-lg border border-[var(--border)] bg-[var(--surface-2)] px-3 py-2">
                  <p className="text-[10px] text-[var(--fg-4)]">{c.label}</p>
                  <p className="text-sm font-semibold text-[var(--fg-1)] tabular-nums">{c.value}</p>
                  {c.sub && <p className="text-[10px] text-[var(--fg-3)] tabular-nums">{c.sub}</p>}
                </div>
              ))}
            </div>
          )
        })()}

        {/* ใบรับเงินมัดจำ (ADV) */}
        {adv && adv.receipts.length > 0 && (
          <DocSection title={t('sales.advance.listTitle', 'ใบรับเงินมัดจำ')}>
            <div className="border border-[var(--border)] rounded-xl overflow-hidden divide-y divide-[var(--border)]/50">
              {adv.receipts.map(r => (
                <div key={r.id} className="p-3 bg-[var(--surface-2)] flex items-center justify-between gap-2 flex-wrap text-sm">
                  <div className="min-w-0">
                    <p className="font-mono font-semibold text-xs text-cyan-400">{r.advance_number}</p>
                    <p className="text-[11px] text-[var(--fg-3)]">{fmtD(r.receipt_date)} · {t('sales.advance.remaining', 'คงเหลือ')} ฿{(Number(r.remaining_amount) || 0).toLocaleString('th-TH')}</p>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <span className="text-xs font-semibold tabular-nums">฿{(Number(r.total_amount) || 0).toLocaleString('th-TH')}</span>
                    <span className="text-[10px] px-2 py-0.5 rounded border border-[var(--border)] text-[var(--fg-2)]">{r.status}</span>
                    {r.status !== 'CANCELLED' && (<>
                      <button type="button" onClick={() => printAdv(r, 'a4')} className={btnSecondary} title={t('sales.actions.printA4')}><Printer className="w-3.5 h-3.5" /><span>A4</span></button>
                      <button type="button" onClick={() => printAdv(r, 'thermal')} className={btnSecondary} title="80mm"><Printer className="w-3.5 h-3.5" /><span>80mm</span></button>
                      {canEditUp && Number(r.applied_amount) === 0 && Number(r.credited_amount) === 0 && (
                        <button type="button" onClick={() => voidAdv(r)} disabled={voidingAdv === r.id} className={btnDanger}>{t('sales.common.cancel')}</button>
                      )}
                    </>)}
                  </div>
                </div>
              ))}
            </div>
          </DocSection>
        )}

        {/* ใบส่งของ (DO) — หลายใบต่อ SO */}
        {activeDOs.length > 0 && (
          <DocSection title={t('sales.do.listTitle', 'ใบส่งของ')}>
            <div className="border border-[var(--border)] rounded-xl overflow-hidden divide-y divide-[var(--border)]/50">
              {activeDOs.map(d => (
                <div key={d.id} className="p-3 bg-[var(--surface-2)] flex items-center justify-between gap-2 text-sm">
                  <div className="min-w-0">
                    <p className="font-mono font-semibold text-xs text-blue-400">{d.do_number}</p>
                    <p className="text-[11px] text-[var(--fg-3)]">{fmtD(d.delivery_date)}</p>
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    <StatusBadge status={d.status} />
                    {['DRAFT', 'READY', 'SHIPPED'].includes(d.status) && (
                      <button type="button" onClick={() => setConfirmDOrow(d)} className={btnSecondary}>{t('sales.do.confirmShip', 'ยืนยันส่งของ')}</button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          </DocSection>
        )}

        {loading ? (
          <div className="text-center py-8">
            <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-phopy-indigo mx-auto" />
          </div>
        ) : (
          <>
            <DocSection title={t('sales.detail.docInfo')}>
              <FieldGrid
                fields={[
                  { label: t('sales.common.orderDateLabel'), value: fmtD(detail?.order_date || salesOrder.order_date) },
                  { label: t('sales.common.deliveryDate'), value: fmtD(detail?.delivery_date || salesOrder.delivery_date) },
                  {
                    label: t('sales.common.dueDatePayment'),
                    value: (
                      <DueDateEditor
                        dueDate={(detail ?? salesOrder).due_date}
                        canEdit={canEditDue}
                        disabled={salesOrder.status === 'CANCELLED'}
                        isOverdue={!!(((detail ?? salesOrder).due_date) && String((detail ?? salesOrder).due_date).slice(0, 10) < todayStr() && salesOrder.status !== 'CANCELLED' && salesOrder.payment_status !== 'PAID')}
                        onSave={handleSaveSODueDate}
                      />
                    ),
                  },
                  { label: t('sales.detail.reference'), value: (salesOrder.quotation_number || detail?.quotation_number) ? <span className="font-mono">{salesOrder.quotation_number || detail?.quotation_number}</span> : undefined },
                  {
                    label: t('sales.common.customerPo', 'เลขที่ PO ลูกค้า'),
                    value: editingPo ? (
                      <div className="flex items-center gap-1.5">
                        <input
                          type="text"
                          maxLength={50}
                          value={poDraft}
                          onChange={e => setPoDraft(e.target.value)}
                          disabled={savingPo}
                          className="w-36 bg-[var(--bg)] border border-[var(--border)] rounded px-2 py-0.5 text-xs text-[var(--fg-1)] focus:outline-none focus:border-phopy-indigo"
                        />
                        <button type="button" onClick={handleSaveCustomerPo} disabled={savingPo}
                          className="p-1 rounded bg-phopy-indigo text-white hover:bg-phopy-indigo/80 disabled:opacity-50"
                          title={t('sales.common.save', 'บันทึก')}>
                          <Check className="w-3 h-3" />
                        </button>
                        <button type="button" onClick={() => setEditingPo(false)} disabled={savingPo}
                          className="p-1 rounded bg-[var(--surface-2)] text-[var(--fg-3)] hover:text-[var(--fg-1)]"
                          title={t('sales.common.cancel', 'ยกเลิก')}>
                          <X className="w-3 h-3" />
                        </button>
                      </div>
                    ) : (
                      <span className="inline-flex items-center gap-1.5">
                        <span className="font-mono">{(detail ?? salesOrder).customer_po_number || '-'}</span>
                        {salesOrder.status !== 'CANCELLED' && (
                          <button type="button" onClick={() => { setPoDraft((detail ?? salesOrder).customer_po_number || ''); setEditingPo(true) }}
                            className="p-0.5 rounded text-[var(--fg-4)] hover:text-[var(--fg-1)]"
                            title={t('sales.common.edit', 'แก้ไข')}>
                            <Pencil className="w-3 h-3" />
                          </button>
                        )}
                      </span>
                    ),
                  },
                  { label: t('sales.common.customerCode'), value: salesOrder.customer_code || detail?.customer_code || undefined },
                  { label: t('sales.detail.taxId'), value: detail?.customer_tax_id || undefined },
                  { label: t('sales.detail.vatMode'), value: detail ? VAT_MODE_LABEL[vatModeOf(detail.tax_rate, detail.vat_inclusive === 1)] : undefined },
                  { label: t('sales.detail.paymentTerms'), value: detail?.payment_terms || undefined },
                  { label: t('sales.detail.address'), value: detail?.customer_address || undefined, full: true },
                ]}
              />
            </DocSection>

            <DocSection title={t('sales.common.items')}>
              <ItemsTable
                rows={itemRows}
                labels={{
                  no: t('sales.detail.no'),
                  item: t('sales.detail.item'),
                  qty: t('sales.common.qty'),
                  unit: t('sales.common.unit'),
                  price: t('sales.common.unitPrice'),
                  discount: t('sales.common.discount'),
                  amount: t('sales.common.amount'),
                  empty: t('sales.detail.noItems'),
                }}
              />
            </DocSection>

            {detail?.work_orders && detail.work_orders.length > 0 && (
              <DocSection title={t('sales.detail.linkedWorkOrders', { defaultValue: 'ใบสั่งผลิตที่เชื่อมกับใบขายนี้' })}>
                <div className="border border-[var(--border)] rounded-xl overflow-hidden divide-y divide-[var(--border)]/50">
                  {detail.work_orders.map((wo: any) => (
                    <div key={wo.id} className="p-3 bg-[var(--surface-2)] flex items-center justify-between text-sm">
                      <div className="min-w-0 flex-1">
                        <p className="font-mono font-semibold text-xs text-[var(--primary)]">{wo.wo_number}</p>
                        <p className="text-[var(--fg-1)] text-xs mt-0.5 truncate">{wo.product_name}</p>
                      </div>
                      <div className="flex items-center gap-3 shrink-0 ml-3">
                        <span className="text-xs text-[var(--fg-3)]">× {wo.quantity}</span>
                        <span className="text-xs px-2 py-0.5 rounded font-medium bg-[var(--surface)] border border-[var(--border)] text-[var(--fg-2)]">
                          {wo.status}
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              </DocSection>
            )}

            <TotalsBox
              rows={totalRows}
              grand={{ label: t('sales.common.grandTotal'), value: Number(detail?.total_amount || salesOrder.total_amount) || 0 }}
            />

            {detail?.notes && (
              <DocSection title={t('sales.common.notes')}>
                <div className="rounded-xl border border-[var(--border)] p-3 text-sm text-[var(--fg-2)] bg-[var(--surface-2)]/30 break-words whitespace-pre-wrap">
                  {detail.notes}
                </div>
              </DocSection>
            )}
          </>
        )}
      </DocModal>
      {showSourceDoc && (
        <SourceDocModal kind="SALES_ORDER" refId={salesOrder.id} title={salesOrder.so_number} onClose={() => setShowSourceDoc(false)} />
      )}
      {showEditFinancials && detail && (
        <EditSOFinancialsModal
          detail={detail}
          onClose={() => setShowEditFinancials(false)}
          onSaved={(updated) => {
            setDetail(updated)
            setShowEditFinancials(false)
            onRefresh()
          }}
        />
      )}
      {showAdvance && detail && adv && (
        <AdvancePaymentModal salesOrder={detail} summary={adv.summary} api={salesService}
          onClose={() => setShowAdvance(false)}
          onCreated={() => { setShowAdvance(false); reloadAll() }} />
      )}
      {showCreateDO && detail && (
        <CreateOrConfirmDOModal mode="create" salesOrder={detail} api={salesService}
          onClose={() => setShowCreateDO(false)}
          onCompleted={() => { setShowCreateDO(false); reloadAll() }} />
      )}
      {confirmDOrow && (
        <ConfirmDOLoader deliveryOrder={confirmDOrow} onClose={() => setConfirmDOrow(null)}
          onDone={() => { setConfirmDOrow(null); reloadAll() }} />
      )}
      {showDraftInv && (
        <DraftInvoicePreviewModal salesOrderId={salesOrder.id} api={salesService} onClose={() => setShowDraftInv(false)} />
      )}
      {showEditItems && detail && (
        <ConfirmedSOEditModal detail={detail} products={editProducts} api={salesService} canEditUp={canEditUp}
          onClose={() => setShowEditItems(false)}
          onSaved={(res) => {
            setShowEditItems(false)
            if (res?.pending_approval) toast.success(res.message || t('sales.soEdit.pending', 'ส่งคำขอแก้ไขให้ผู้อนุมัติแล้ว'))
            else toast.success(t('sales.soEdit.saved', 'แก้ไขรายการคำสั่งขายแล้ว'))
            reloadAll()
            suggestShortfall(res)
          }} />
      )}
      {showCancel && (
        <DocModal title={t('sales.cancelSO.title', 'ยกเลิกคำสั่งขาย')} onClose={() => setShowCancel(false)}
          footer={
            <div className="flex items-center justify-end gap-2">
              <button type="button" onClick={() => setShowCancel(false)} className={btnClose}>{t('sales.common.close')}</button>
              <button type="button" disabled={updating} className={btnDanger}
                onClick={() => { setShowCancel(false); updateStatus('CANCELLED', { excessAdvanceAction: excess }) }}>
                {t('sales.cancelSO.confirm', 'ยืนยันยกเลิกคำสั่งขาย')}
              </button>
            </div>
          }>
          <ExcessAdvanceSettlementFields excessAmount={advRemaining} value={excess} onChange={setExcess} />
        </DocModal>
      )}
    </>
  )
}

function EditSOFinancialsModal({ detail, onClose, onSaved }: {
  detail: any
  onClose: () => void
  onSaved: (updated: any) => void
}) {
  const { t } = useTranslation()
  const co = getCachedCompanySettings()
  const registered = co.vat_registered !== 0
  const [vatMode, setVatMode] = useState<VatMode>(() => vatModeOf(detail.tax_rate, detail.vat_inclusive === 1))
  const [discountAmount, setDiscountAmount] = useState<number>(() => Number(detail.discount_amount || 0))
  const [extraChargeAmount, setExtraChargeAmount] = useState<number>(() => Number(detail.extra_charge_amount || 0))
  const [extraChargeLabel, setExtraChargeLabel] = useState<string>(() => detail.extra_charge_label || 'ค่าขนส่ง')
  const [reason, setReason] = useState('')
  const [saving, setSaving] = useState(false)
  const [items, setItems] = useState<{ id: string; name: string; quantity: number; unit: string; unitPrice: number; discountPercent: number }[]>(() =>
    (detail.items || []).map((it: any, i: number) => ({
      id: it.id,
      name: it.product_name || `รายการที่ ${i + 1}`,
      quantity: Number(it.quantity) || 0,
      unit: unitLabelTh(it.unit) || it.unit || '-',
      unitPrice: Number(it.unit_price) || 0,
      discountPercent: Number(it.discount_percent) || 0,
    }))
  )

  const effectiveVatMode: VatMode = !registered ? 'NONE' : vatMode
  const { rate, inclusive } = vatModeToFields(effectiveVatMode, tenantVatRate())
  const rawSubtotal = items.reduce((s, it) => s + it.quantity * it.unitPrice * (1 - it.discountPercent / 100), 0)
  const calc = calcVat(rawSubtotal, {
    rate,
    discountAmount: Math.max(0, Number(discountAmount) || 0),
    inclusive,
    extraCharge: Math.max(0, Number(extraChargeAmount) || 0),
  })

  const updateItemField = (idx: number, field: 'unitPrice' | 'discountPercent', val: number) => {
    setItems(prev => prev.map((it, i) => i === idx ? { ...it, [field]: Number.isFinite(val) ? Math.max(0, val) : 0 } : it))
  }

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    setSaving(true)
    try {
      const res = await salesService.updateSOFinancials(detail.id, {
        taxRate: rate,
        vatInclusive: inclusive,
        discountAmount: Math.max(0, Number(discountAmount) || 0),
        extraChargeAmount: Math.max(0, Number(extraChargeAmount) || 0),
        extraChargeLabel: extraChargeAmount > 0 ? (extraChargeLabel.trim() || 'ค่าขนส่ง') : null,
        items: items.map(it => ({ id: it.id, unitPrice: it.unitPrice, discountPercent: Math.min(100, it.discountPercent) })),
        reason: reason.trim() || undefined,
      })
      toast.success(t('sales.toast.financialsUpdated', { defaultValue: 'อัปเดต VAT / ราคาคำสั่งขายเรียบร้อยแล้ว' }))
      onSaved(res.data)
    } catch (err: any) {
      toast.error(err?.response?.data?.message || t('sales.toast.financialsUpdateFailed', { defaultValue: 'แก้ไข VAT / ราคาไม่สำเร็จ' }))
    } finally {
      setSaving(false)
    }
  }

  return (
    <DocModal
      wide
      title={`แก้ไข VAT / ราคา — ${detail.so_number}`}
      onClose={onClose}
      footer={
        <div className="flex items-center justify-end gap-2">
          <button type="button" onClick={onClose} className={btnClose} disabled={saving}>
            {t('sales.common.cancel')}
          </button>
          <button type="submit" form="edit-so-financials-form" className={btnPrimary} disabled={saving}>
            {saving && <div className="w-3.5 h-3.5 border-2 border-current border-t-transparent rounded-full animate-spin" />}
            <span>บันทึกการแก้ไข</span>
          </button>
        </div>
      }
    >
      <form id="edit-so-financials-form" onSubmit={handleSubmit} className="space-y-4">
        <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-600 dark:text-amber-400 flex items-start gap-2">
          <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
          <div>
            <p className="font-semibold">แก้ไขเฉพาะ VAT / ราคาต่อหน่วย / ส่วนลด (เฉพาะ Admin)</p>
            <p className="mt-0.5 opacity-90">จำนวนสินค้า สต็อก ใบสั่งผลิต และใบส่งของจะคงเดิม · หากมีใบแจ้งหนี้ที่ยังไม่ยกเลิกผูกอยู่ ระบบจะบล็อกจนกว่าจะยกเลิกใบแจ้งหนี้นั้นก่อน</p>
          </div>
        </div>

        <div>
          <label className="block text-sm text-[var(--fg-3)] mb-1.5">{t('common.vatMode', { defaultValue: 'โหมด VAT' })}</label>
          <VatModeSelector value={effectiveVatMode} onChange={setVatMode} locked={!registered ? { reason: 'กิจการยังไม่จดทะเบียน VAT' } : undefined} />
        </div>

        <div className="border border-[var(--border)] rounded-xl overflow-hidden">
          <table className="w-full text-sm">
            <thead className="bg-[var(--surface-2)] text-xs text-[var(--fg-3)]">
              <tr>
                <th className="text-left px-3 py-2">สินค้า / บริการ</th>
                <th className="text-right px-3 py-2">จำนวน</th>
                <th className="text-right px-3 py-2 w-32">ราคา/หน่วย</th>
                <th className="text-right px-3 py-2 w-24">ส่วนลด %</th>
                <th className="text-right px-3 py-2">รวม</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[var(--border)]/60">
              {items.map((it, idx) => (
                <tr key={it.id}>
                  <td className="px-3 py-2 text-[var(--fg-1)]">{it.name}</td>
                  <td className="px-3 py-2 text-right text-[var(--fg-3)]">{it.quantity} {it.unit}</td>
                  <td className="px-3 py-2">
                    <input
                      type="number"
                      min="0"
                      step="any"
                      value={it.unitPrice}
                      onChange={(e) => updateItemField(idx, 'unitPrice', parseFloat(e.target.value))}
                      className="w-full text-right px-2 py-1 rounded-lg border border-[var(--border)] bg-[var(--surface)] text-[var(--fg-1)] text-sm"
                    />
                  </td>
                  <td className="px-3 py-2">
                    <input
                      type="number"
                      min="0"
                      max="100"
                      step="any"
                      value={it.discountPercent}
                      onChange={(e) => updateItemField(idx, 'discountPercent', Math.min(100, parseFloat(e.target.value)))}
                      className="w-full text-right px-2 py-1 rounded-lg border border-[var(--border)] bg-[var(--surface)] text-[var(--fg-1)] text-sm"
                    />
                  </td>
                  <td className="px-3 py-2 text-right font-medium text-[var(--fg-1)]">
                    {(it.quantity * it.unitPrice * (1 - it.discountPercent / 100)).toLocaleString('th-TH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
          <div>
            <label className="block text-xs text-[var(--fg-3)] mb-1">ส่วนลดท้ายบิล (บาท)</label>
            <input
              type="number"
              min="0"
              step="any"
              value={discountAmount}
              onChange={(e) => setDiscountAmount(Math.max(0, parseFloat(e.target.value) || 0))}
              className="w-full px-3 py-2 rounded-xl border border-[var(--border)] bg-[var(--surface)] text-[var(--fg-1)] text-sm"
            />
          </div>
          <div>
            <label className="block text-xs text-[var(--fg-3)] mb-1">ค่าขนส่ง / เพิ่มเติม (บาท)</label>
            <input
              type="number"
              min="0"
              step="any"
              value={extraChargeAmount}
              onChange={(e) => setExtraChargeAmount(Math.max(0, parseFloat(e.target.value) || 0))}
              className="w-full px-3 py-2 rounded-xl border border-[var(--border)] bg-[var(--surface)] text-[var(--fg-1)] text-sm"
            />
          </div>
          <div>
            <label className="block text-xs text-[var(--fg-3)] mb-1">ชื่อค่าใช้จ่ายเพิ่มเติม</label>
            <input
              type="text"
              value={extraChargeLabel}
              onChange={(e) => setExtraChargeLabel(e.target.value)}
              disabled={extraChargeAmount <= 0}
              className="w-full px-3 py-2 rounded-xl border border-[var(--border)] bg-[var(--surface)] text-[var(--fg-1)] text-sm disabled:opacity-50"
            />
          </div>
        </div>

        <div>
          <label className="block text-xs text-[var(--fg-3)] mb-1">เหตุผลการแก้ไข (บันทึกในประวัติ)</label>
          <input
            type="text"
            placeholder="เช่น ลูกค้าไม่ต้องการ VAT / ปรับราคาหลังตกลงใหม่"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            className="w-full px-3 py-2 rounded-xl border border-[var(--border)] bg-[var(--surface)] text-[var(--fg-1)] text-sm"
          />
        </div>

        <TotalsBox
          rows={[
            { label: 'ยอดก่อน VAT', value: calc.subtotal },
            ...(calc.discount > 0 ? [{ label: 'ส่วนลด', value: calc.discount, sign: '-' as const }] : []),
            ...(calc.extraCharge > 0 ? [{ label: extraChargeLabel || 'ค่าขนส่ง', value: calc.extraCharge, sign: '+' as const }] : []),
            ...(calc.taxAmount > 0 ? [{ label: `ภาษีมูลค่าเพิ่ม (${rate}%)`, value: calc.taxAmount, sign: '+' as const }] : []),
          ]}
          grand={{ label: 'ยอดรวมสุทธิใหม่', value: calc.totalAmount }}
        />
      </form>
    </DocModal>
  )
}

// ─── Invoice Detail Modal ─────────────────────────────────────────────────────
function InvoiceDetailModal({ invoice, onClose, onRefresh, companyName }: {
  invoice: Invoice; onClose: () => void; onRefresh: () => void; companyName?: string
}) {
  const { t } = useTranslation()
  const { user } = useAuth()
  // Cancel invoice / void receipt reverses journal + stock — gate behind ADMIN/MANAGER/MASTER
  // same as other irreversible accounting actions elsewhere in the app.
  const canCancelDoc = user?.role === 'ADMIN' || user?.role === 'MANAGER' || user?.role === 'MASTER'
  const canEditDue = canManageCollections(user?.role)
  const [detail, setDetail] = useState<any>(null)
  const [loading, setLoading] = useState(true)
  const [showPayment, setShowPayment] = useState(false)
  const [payAmount, setPayAmount] = useState('')
  const [payMethod, setPayMethod] = useState('CASH')
  const [payDate, setPayDate] = useState(todayStr())
  const [payRef, setPayRef] = useState('')
  const [payNote, setPayNote] = useState('')
  const [saving, setSaving] = useState(false)
  const [sourceDocModal, setSourceDocModal] = useState<{ kind: string; refId: string; title: string } | null>(null)

  const loadDetail = () => {
    salesService.getInvoice(invoice.id).then(r => setDetail(r.data)).catch(() => toast.error(t('sales.error.loadInvoices'))).finally(() => setLoading(false))
  }
  useEffect(() => { loadDetail() }, [invoice.id])
  // ยอด/สถานะล่าสุดจาก detail (โหลดใหม่หลังยกเลิกใบเสร็จ) — props เป็นแค่ snapshot จากตาราง
  const docStatus: string = detail?.status ?? invoice.status
  const isCancelled = docStatus === 'CANCELLED'
  const balance: number = isCancelled ? 0 : (detail?.balance_amount ?? invoice.balance_amount)
  const payStatus: string = detail?.payment_status ?? invoice.payment_status

  const handlePrintInv = (format: 'a4' | 'thermal') => {
    if (!detail) return
    const co = getCachedCompanySettings()
    const bank = getCachedDefaultBankAccount()
    printBill('inv', { ...detail, _company: co.name || '-', _companyAddress: co.address || '', _companyTax: co.tax_id || '', _companyPhone: co.phone || '', _companyLogo: co.logo_base64 || '', _bankName: bank?.bank_name || '', _bankAccountName: bank?.account_name || '', _bankAccountNumber: bank?.account_number || '', _bankQrImage: bank?.qr_code_base64 || '' }, format)
  }
  const handlePrintReceipt = (r: any, format: 'a4' | 'thermal') => {
    const co = getCachedCompanySettings()
    // ใบเสร็จต้องบอกว่าลูกค้าซื้ออะไร (เจ้าของขอ 2026-11-18) — ดึงรายการจากใบแจ้งหนี้ต้นทาง
    // จ่ายครบใบ = ยกยอดก่อนส่วนลด/ส่วนลด/VAT มาด้วย · จ่ายบางส่วน = แสดงรายการ แต่ยอดรวมเป็นยอดที่รับจริง
    const inv = detail ?? invoice
    const fullPayment = Math.abs(Number(r.amount || 0) - Number(inv.total_amount || 0)) < 0.005
    const breakdown = fullPayment
      ? { subtotal: inv.subtotal, discount_amount: inv.discount_amount, tax_amount: inv.tax_amount, tax_rate: inv.tax_rate,
          vat_inclusive: inv.vat_inclusive, extra_charge_amount: inv.extra_charge_amount, extra_charge_label: inv.extra_charge_label }
      : { notes: [`ชำระบางส่วนของใบแจ้งหนี้ ${invoice.invoice_number} ยอดเต็ม ${fmt(inv.total_amount)}`, r.notes].filter(Boolean).join(' · ') }
    printBill('rc', {
      ...r,
      items: detail?.items || [],
      ...breakdown,
      customer_name: invoice.customer_name,
      customer_code: invoice.customer_code,
      // ใบเสร็จ/ใบกำกับภาษีอย่างย่อต้องมีเลขภาษีผู้ซื้อ ข้อมูลมีอยู่แล้วในใบแจ้งหนี้
      // แต่เดิม copy มาแค่ชื่อกับรหัส เลขภาษีเลยหายไปทุกใบ
      customer_tax_id: invoice.customer_tax_id,
      customer_address: invoice.customer_address,
      // ใบแจ้งหนี้ไม่มี VAT → ใบเสร็จไม่มีช่องเฉพาะใบกำกับภาษี (ดู resolveBillType)
      invoice_tax_amount: detail?.tax_amount ?? invoice.tax_amount,
      invoice_number: invoice.invoice_number,
      so_number: invoice.so_number,
      _company: co.name || '-',
      _companyAddress: co.address || '',
      _companyTax: co.tax_id || '',
      _companyPhone: co.phone || '',
      _companyLogo: co.logo_base64 || '',
    }, format)
  }

  const handleRecordPayment = async () => {
    // ปัดเป็นสตางค์ก่อนส่ง — 0.1 + 0.2 ทิ้งเศษ 1e-14 ทำให้ใบค้าง PARTIAL ยอด ฿0.00
    const amount = Math.round(parseFloat(payAmount) * 100) / 100
    if (!Number.isFinite(amount) || amount <= 0) { toast.error(t('sales.validation.amountRequired')); return }
    if (amount > Math.round(balance * 100) / 100) { toast.error(t('sales.validation.amountExceedsBalance', { defaultValue: 'จำนวนเงินเกินยอดคงเหลือ' })); return }
    setSaving(true)
    try {
      await salesService.recordPayment(invoice.id, {
        amount,
        paymentMethod: payMethod,
        receiptDate: payDate,
        paymentReference: payRef || undefined,
        notes: payNote || undefined,
      })
      toast.success(t('sales.toast.paymentRecorded'))
      onRefresh()
      onClose()
    } catch (err: any) { toast.error(err?.response?.data?.message || t('sales.toast.paymentRecordFailed')) }
    finally { setSaving(false) }
  }

  // Cancel this invoice — backend cascade-voids any customer receipts first, then
  // reverses the AR/revenue/VAT/COGS/inventory journal.
  const handleCancelInvoice = async () => {
    if (!confirm(t('sales.confirm.cancelInvoice'))) return
    setSaving(true)
    try {
      const { data } = await api.put(`/sales/invoices/${invoice.id}/status`, { status: 'CANCELLED' })
      // 202 = ยกเลิกใบขายต้องขออนุมัติ — ยังไม่ถูกยกเลิกจนกว่าผู้อนุมัติยืนยัน
      if (data.pending_approval) {
        toast.success(data.message || 'ส่งคำขออนุมัติแล้ว')
        onRefresh()
        onClose()
      } else if (data.success) {
        toast.success(t('sales.toast.invoiceCancelled'))
        onRefresh()
        onClose()
      } else { toast.error(data.message || t('sales.toast.invoiceCancelFailed')) }
    } catch (error: any) { toast.error(error.response?.data?.message || t('sales.toast.invoiceCancelFailed')) }
    finally { setSaving(false) }
  }

  // Void a customer receipt — backend reverses its journal and restores the invoice balance.
  const handleVoidReceipt = async (receiptId: string) => {
    if (!confirm(t('sales.confirm.voidReceipt'))) return
    try {
      const { data } = await api.delete(`/sales/receipts/${receiptId}`)
      // 202 = ส่งคำขออนุมัติแล้ว ใบเสร็จยังไม่ถูกยกเลิก
      if (data?.pending_approval) toast.success(data.message || 'ส่งคำขออนุมัติแล้ว')
      else toast.success(t('sales.toast.receiptVoided'))
      loadDetail()
      onRefresh()
    } catch (error: any) { toast.error(error.response?.data?.message || t('sales.toast.receiptVoidFailed')) }
  }

  const fmt = (n: number) => `฿${(n || 0).toLocaleString('th-TH', { minimumFractionDigits: 2 })}`
  const fmtD = (s?: string) => s ? new Date(s).toLocaleDateString('th-TH') : '-'
  const isUnpaid = (payStatus === 'UNPAID' || payStatus === 'OVERDUE' || payStatus === 'PARTIAL') && !isCancelled
  const invDue = (detail ?? invoice).due_date
  const isDueOverdue = !isCancelled && payStatus !== 'PAID' && (payStatus === 'OVERDUE' || !!(invDue && String(invDue).slice(0, 10) < todayStr()))

  const handleSaveInvDueDate = async (nextDue: string | null) => {
    try {
      await salesService.updateInvoiceDueDate(invoice.id, nextDue)
      setDetail((prev: any) => prev ? { ...prev, due_date: nextDue } : prev)
      toast.success(t('sales.toast.dueDateUpdated'))
      onRefresh()
    } catch (err: any) {
      toast.error(err?.response?.data?.message || t('sales.toast.dueDateUpdateFailed'))
      throw err
    }
  }

  const customerCode = detail?.customer_code ?? invoice.customer_code
  const partyLabel = customerCode ? `${invoice.customer_name} (${customerCode})` : invoice.customer_name
  const vatMode = vatModeOf(detail?.tax_rate ?? detail?.vat_rate, detail?.vat_inclusive === 1)

  const itemRows: DocItemRow[] = (detail?.items || []).map((it: any, i: number) => ({
    name: it.product_name || `${t('sales.common.itemNumberPrefix')} ${i + 1}`,
    sub: it.product_code || undefined,
    qty: Number(it.quantity) || 0,
    unit: unitLabel(it.unit || '') || undefined,
    price: Number(it.unit_price) || 0,
    discount: it.discount_percent ? `${it.discount_percent}%` : undefined,
    amount: Number(it.total_price) || 0,
  }))

  const totalAmount = Number(detail?.total_amount ?? invoice.total_amount) || 0
  const taxAmount = Number(detail?.tax_amount ?? detail?.vat_amount ?? invoice.tax_amount) || 0
  const subtotal = Number(detail?.subtotal ?? (totalAmount - taxAmount)) || 0
  const discountAmount = Number(detail?.discount_amount) || 0
  const extraChargeAmount = Number(detail?.extra_charge_amount) || 0
  const paidAmount = Number(detail?.paid_amount) || 0
  const whtList = (detail?.withholdingTax || []) as any[]
  const whtTotal = whtList.reduce((s: number, w: any) => s + (Number(w.tax_amount) || 0), 0)

  const totalRows: { label: string; value: number; sign?: '+' | '-' }[] = [
    { label: t('sales.invoiceDetail.beforeTax'), value: subtotal },
    ...(discountAmount > 0 ? [{ label: t('sales.common.discount'), value: discountAmount, sign: '-' as const }] : []),
    ...(extraChargeAmount > 0 ? [{ label: detail?.extra_charge_label || t('common.extraCharge'), value: extraChargeAmount, sign: '+' as const }] : []),
    ...(taxAmount > 0 ? [{ label: `${t('sales.common.tax')} (${detail?.tax_rate ?? detail?.vat_rate ?? 0}%)`, value: taxAmount, sign: '+' as const }] : []),
    { label: t('sales.common.total'), value: totalAmount },
    ...whtList.map((w: any) => ({
      label: t('sales.invoiceDetail.withholdingTax', { type: w.tax_type, rate: w.tax_rate }),
      value: Number(w.tax_amount) || 0,
      sign: '-' as const,
    })),
    ...(whtList.length > 0 ? [{ label: t('sales.invoiceDetail.netAfterWht'), value: totalAmount - whtTotal }] : []),
    ...(paidAmount > 0 ? [{ label: t('sales.invoiceDetail.paidAmount'), value: paidAmount, sign: '-' as const }] : []),
  ]

  const journalEntries = [
    { dr: true, account: payMethod === 'CASH' ? t('sales.paymentAccount.cash') : t('sales.paymentAccount.bank'), label: t('sales.paymentModal.debitLabel'), amount: parseFloat(payAmount) || 0 },
    { dr: false, account: t('sales.paymentAccount.receivable'), label: t('sales.paymentModal.creditLabel'), amount: parseFloat(payAmount) || 0 },
  ]

  return (
    <>
      <DocModal
        title={t('sales.detail.title', { doc: t('sales.docType.invoice') })}
        onClose={onClose}
        wide
        footer={!loading && (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <button onClick={onClose} className={btnClose}>{t('sales.common.close')}</button>
              {canCancelDoc && !isCancelled && (
                <button onClick={handleCancelInvoice} disabled={saving} title={t('sales.actions.cancelInvoice')} className={btnDanger}>
                  {t('sales.actions.cancelInvoice')}
                </button>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button onClick={() => handlePrintInv('a4')} disabled={!detail} title={t('sales.actions.printInvoiceA4')} className={btnSecondary}>
                <Printer className="w-4 h-4" /> <span className="hidden sm:inline">{t('sales.actions.printA4')}</span><span className="sm:hidden">A4</span>
              </button>
              <button onClick={() => handlePrintInv('thermal')} disabled={!detail} title={t('sales.actions.printThermal')} className={btnSecondary}>
                <Printer className="w-4 h-4" /> <span className="hidden sm:inline">{t('sales.actions.printThermal')}</span><span className="sm:hidden">80mm</span>
              </button>
              <button onClick={() => setSourceDocModal({ kind: 'INVOICE', refId: invoice.id, title: invoice.invoice_number })} className={btnSecondary} title={t('sales.detail.docTrail')} aria-label={t('sales.detail.docTrail')}>
                <FileText className="w-4 h-4" /> <span className="hidden sm:inline">{t('sales.detail.docTrail')}</span>
              </button>
              {isUnpaid ? (
                !showPayment && (
                  <button onClick={() => setShowPayment(true)} className={btnPrimary}>
                    <DollarSign className="w-4 h-4" /> {t('sales.paymentModal.title')}
                  </button>
                )
              ) : (
                <LockedNote text={t('sales.detail.lockedNote')} />
              )}
            </div>
          </div>
        )}
      >
        <DocBand icon={Receipt} number={invoice.invoice_number} party={partyLabel} />

        <div className="flex items-center justify-between gap-2 flex-wrap">
          <StatusFlow
            steps={[
              { key: 'ISSUED', label: t('sales.stage.inv.issued') },
              { key: 'PARTIAL', label: t('sales.stage.inv.partial') },
              { key: 'PAID', label: t('sales.stage.inv.paid') },
            ]}
            current={payStatus === 'PAID' ? 'PAID' : payStatus === 'PARTIAL' ? 'PARTIAL' : 'ISSUED'}
            dead={isCancelled ? t('sales.status.cancelled') : undefined}
          />
          <StatusBadge payment status={isCancelled ? 'CANCELLED' : payStatus} />
        </div>

        {loading ? (
          <div className="text-center py-12"><div className="animate-spin rounded-full h-8 w-8 border-b-2 border-phopy-indigo mx-auto" /></div>
        ) : (
          <>
            <DocSection title={t('sales.detail.docInfo')}>
              <FieldGrid
                fields={[
                  { label: t('sales.invoiceDetail.issuedDate'), value: fmtD(detail?.invoice_date ?? invoice.invoice_date) },
                  {
                    label: t('sales.common.dueDate'),
                    value: (
                      <DueDateEditor
                        dueDate={invDue}
                        canEdit={canEditDue}
                        disabled={isCancelled}
                        isOverdue={isDueOverdue}
                        onSave={handleSaveInvDueDate}
                      />
                    ),
                  },
                  { label: t('sales.detail.reference'), value: detail?.so_number || invoice.so_number },
                  { label: t('sales.detail.vatMode'), value: VAT_MODE_LABEL[vatMode] },
                  { label: t('sales.detail.taxId'), value: detail?.customer_tax_id || invoice.customer_tax_id },
                  { label: t('sales.common.balance'), value: fmt(balance), tone: balance > 0 ? 'text-danger font-semibold' : 'text-success font-semibold' },
                  { label: t('sales.detail.address'), value: detail?.customer_address || invoice.customer_address, full: true },
                ]}
              />
            </DocSection>

            <DocSection title={t('sales.common.items')}>
              <ItemsTable
                rows={itemRows}
                labels={{
                  no: t('sales.detail.no'),
                  item: t('sales.detail.item'),
                  qty: t('sales.common.qty'),
                  unit: t('sales.common.unit'),
                  price: t('sales.common.unitPrice'),
                  discount: t('sales.common.discount'),
                  amount: t('sales.common.lineTotal'),
                  empty: t('sales.detail.noItems'),
                }}
              />
            </DocSection>

            <TotalsBox
              rows={totalRows}
              grand={{ label: t('sales.common.balance'), value: balance }}
            />

            {detail?.notes && (
              <DocSection title={t('sales.common.notes')}>
                <p className="text-sm text-[var(--fg-2)] whitespace-pre-wrap rounded-xl border border-[var(--border)] p-3">{detail.notes}</p>
              </DocSection>
            )}

            <DocSection title={t('sales.invoiceDetail.paymentHistory')}>
              {(detail?.receipts || []).length === 0 ? (
                <div className="rounded-xl border border-[var(--border)] p-4 text-center text-xs text-[var(--fg-4)]">{t('sales.invoiceDetail.noPayments')}</div>
              ) : (
                <div className="space-y-2">
                  {detail.receipts.map((r: any) => (
                    <div key={r.id} className="rounded-xl border border-[var(--border)] p-4 text-sm space-y-2">
                      <div className="flex justify-between items-start">
                        <div className="flex-1">
                          <p className="text-[var(--fg-1)] font-mono text-xs font-semibold">{r.receipt_number}</p>
                          <p className="text-xs text-[var(--fg-4)] mt-0.5">{fmtD(r.receipt_date)} · {r.payment_method}{r.payment_reference ? ` · ${r.payment_reference}` : ''}</p>
                          {r.notes && <p className="text-xs text-[var(--fg-3)] mt-1">{r.notes}</p>}
                        </div>
                        <p className="text-[var(--fg-1)] font-semibold tabular-nums ml-3">{fmt(r.amount)}</p>
                      </div>
                      <div className="flex flex-wrap items-center gap-2">
                        <button onClick={() => handlePrintReceipt(r, 'a4')} className={btnSecondary}>
                          <Printer className="w-3.5 h-3.5" /> {t('sales.actions.printA4')}
                        </button>
                        <button onClick={() => handlePrintReceipt(r, 'thermal')} className={btnSecondary}>
                          <Printer className="w-3.5 h-3.5" /> {t('sales.actions.printThermal')}
                        </button>
                        <button onClick={() => setSourceDocModal({ kind: 'PAYMENT', refId: r.id, title: r.receipt_number })} className={btnSecondary}>
                          <FileText className="w-3.5 h-3.5" /> {t('sales.detail.docTrail')}
                        </button>
                        {canCancelDoc && (
                          <button onClick={() => handleVoidReceipt(r.id)} title={t('sales.actions.voidReceipt')} className={btnDanger}>
                            {t('sales.actions.voidReceipt')}
                          </button>
                        )}
                      </div>
                      <div className="pt-2 border-t border-[var(--border)]/60">
                        <PaymentAttachments refType="RECEIPT" refId={r.id} />
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </DocSection>

            <DocSection title={t('sales.invoiceDetail.attachments')}>
              <PaymentAttachments refType="INVOICE" refId={invoice.id} />
            </DocSection>

            {isUnpaid && showPayment && (
              <DocSection title={t('sales.paymentModal.title')}>
                <div className="rounded-xl border border-[var(--border)] p-4 space-y-3">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="text-xs text-[var(--fg-4)] mb-1 block">{t('sales.paymentModal.amountLabel')}</label>
                      <input type="number" value={payAmount} onChange={e => setPayAmount(e.target.value)}
                        placeholder={t('sales.paymentModal.maxAmountPlaceholder', { amount: fmt(balance) })}
                        onFocus={e => e.target.select()}
                        className="w-full bg-[var(--surface-2)] border border-[var(--border)] rounded-lg px-3 py-2 text-[var(--fg-1)] text-sm focus:outline-none focus:border-phopy-indigo" />
                    </div>
                    <div>
                      <label className="text-xs text-[var(--fg-4)] mb-1 block">{t('sales.paymentModal.methodLabel')}</label>
                      <select value={payMethod} onChange={e => setPayMethod(e.target.value)}
                        className="w-full bg-[var(--surface-2)] border border-[var(--border)] rounded-lg px-3 py-2 text-[var(--fg-1)] text-sm focus:outline-none focus:border-phopy-indigo">
                        <option value="CASH">{t('sales.pos.cash')}</option>
                        <option value="TRANSFER">{t('sales.paymentMethod.transfer')}</option>
                        <option value="CHEQUE">{t('sales.paymentMethod.cheque')}</option>
                        <option value="CREDIT_CARD">{t('sales.paymentMethod.creditCard')}</option>
                      </select>
                    </div>
                    <div>
                      <label className="text-xs text-[var(--fg-4)] mb-1 block">{t('sales.paymentModal.dateLabel')}</label>
                      <input type="date" value={payDate} onChange={e => setPayDate(e.target.value)}
                        className="w-full bg-[var(--surface-2)] border border-[var(--border)] rounded-lg px-3 py-2 text-[var(--fg-1)] text-sm focus:outline-none focus:border-phopy-indigo" />
                    </div>
                    <div>
                      <label className="text-xs text-[var(--fg-4)] mb-1 block">{t('sales.paymentModal.refLabel')}</label>
                      <input type="text" value={payRef} onChange={e => setPayRef(e.target.value)} placeholder={t('sales.paymentModal.refPlaceholder')}
                        className="w-full bg-[var(--surface-2)] border border-[var(--border)] rounded-lg px-3 py-2 text-[var(--fg-1)] text-sm focus:outline-none focus:border-phopy-indigo" />
                    </div>
                  </div>
                  <div>
                    <label className="text-xs text-[var(--fg-4)] mb-1 block">{t('sales.common.notes')}</label>
                    <textarea value={payNote} onChange={e => setPayNote(e.target.value)} rows={2}
                      placeholder={t('sales.paymentModal.notePlaceholder')}
                      className="w-full bg-[var(--surface-2)] border border-[var(--border)] rounded-lg px-3 py-2 text-[var(--fg-1)] text-sm focus:outline-none focus:border-phopy-indigo resize-none" />
                  </div>
                  <JournalPreview entries={journalEntries} />
                  <div className="flex justify-end gap-2">
                    <button onClick={() => setShowPayment(false)} className={btnSecondary}>{t('sales.common.cancel')}</button>
                    <button onClick={handleRecordPayment} disabled={saving} className={btnPrimary}>
                      {saving ? <div className="w-4 h-4 border-2 border-current border-t-transparent rounded-full animate-spin" /> : <CheckCircle className="w-4 h-4" />}
                      {t('sales.pos.confirmReceivePayment')}
                    </button>
                  </div>
                </div>
              </DocSection>
            )}
          </>
        )}
      </DocModal>
      {sourceDocModal && (
        <SourceDocModal
          kind={sourceDocModal.kind}
          refId={sourceDocModal.refId}
          title={sourceDocModal.title}
          onClose={() => setSourceDocModal(null)}
        />
      )}
    </>
  )
}

// ─── Create Credit Note Modal ─────────────────────────────────────────────────
interface CNReturnLine {
  invoiceItemId: string
  productId?: string
  productName: string
  productCode?: string
  maxQty: number
  unitPrice: number
  checked: boolean
  qty: number
}

function CreateCreditNoteModal({ onClose, onSaved }: { onClose: () => void; onSaved: () => void }) {
  const { t } = useTranslation()
  useModalClose(onClose)
  const [invoices, setInvoices] = useState<any[]>([])
  const [invoiceId, setInvoiceId] = useState('')
  const [invoiceDate, setInvoiceDate] = useState<string | null>(null)
  const [reasonCode, setReasonCode] = useState('')
  const [reason, setReason] = useState('')
  const [creditDate, setCreditDate] = useState(todayStr())
  const [saving, setSaving] = useState(false)
  // ponytail: two modes share one modal instead of two components — the only
  // difference is whether line items are collected/sent, so a boolean + the
  // existing header fields cover it without duplicating the invoice-picker/date/reason UI.
  const [mode, setMode] = useState<'DISCOUNT' | 'RETURN'>('DISCOUNT')
  const [returnLines, setReturnLines] = useState<CNReturnLine[]>([])
  const [loadingLines, setLoadingLines] = useState(false)
  const [invVat, setInvVat] = useState<{ rate: number; inclusive: boolean }>({ rate: 7, inclusive: false })
  // โหมด "ลดราคา" — ยอดลดหนี้ (ฐานเดียวกับราคาบนใบแจ้งหนี้) เดิมไม่มีช่องให้กรอก ได้ใบลดหนี้ ฿0
  const [discountAmt, setDiscountAmt] = useState('')
  // ยอดลดหนี้รวมที่ยังออกได้อีก (จาก GET /sales/invoices/:id ที่ backend คำนวณไว้แล้ว) — null = ยังไม่รู้/โหลดไม่ทัน ไม่บล็อก
  const [creditableRemaining, setCreditableRemaining] = useState<number | null>(null)

  const fmt = (n: number) => `฿${(n || 0).toLocaleString('th-TH', { minimumFractionDigits: 2 })}`

  useEffect(() => {
    api.get('/sales/invoices').then(({ data }) => {
      const list = (data.data || []).filter((inv: any) => ['DRAFT', 'ISSUED', 'PARTIAL', 'PAID', 'OVERDUE'].includes(inv.status))
      setInvoices(list)
    }).catch(() => {})
  }, [])

  // โหมด "รับคืนสินค้า" — ดึงรายการสินค้าของใบแจ้งหนี้ที่เลือก (reuse GET /sales/invoices/:id
  // ที่มีอยู่แล้ว แทนที่จะสร้าง endpoint ใหม่) จำนวนสูงสุดที่คืนได้ผูกกับ quantity ที่ขายจริง
  // ส่วนกันคืนเกินยอดที่เคยออกใบลดหนี้ไปแล้ว backend เป็นผู้ตัดสินสุดท้าย (มี alreadyCredited อยู่แล้ว)
  useEffect(() => {
    // ล้างของใบเก่าทันทีที่เปลี่ยนใบ + กันคำตอบเก่าที่มาช้ากว่าทับของใบใหม่ (alive guard ใน cleanup)
    let alive = true
    setReturnLines([])
    setCreditableRemaining(null)
    setInvoiceDate(null)
    if (!invoiceId) return
    if (mode !== 'RETURN') {
      setLoadingLines(false)
      salesService.getInvoice(invoiceId).then(r => {
        if (!alive) return
        setInvVat({ rate: Number(r.data?.tax_rate ?? 7), inclusive: r.data?.vat_inclusive === 1 })
        setCreditableRemaining(r.data?.creditable_remaining != null ? Number(r.data.creditable_remaining) : null)
        setInvoiceDate(r.data?.invoice_date || null)
      }).catch(() => {})
      return () => { alive = false }
    }
    setLoadingLines(true)
    salesService.getInvoice(invoiceId).then(r => {
      if (!alive) return
      setInvVat({ rate: Number(r.data?.tax_rate ?? 7), inclusive: r.data?.vat_inclusive === 1 })
      setCreditableRemaining(r.data?.creditable_remaining != null ? Number(r.data.creditable_remaining) : null)
      setInvoiceDate(r.data?.invoice_date || null)
      const items = (r.data?.items || []) as any[]
      setReturnLines(items.map(it => {
        const qty = it.creditable_qty != null ? Number(it.creditable_qty) : (Number(it.quantity) || 0)
        // ราคาสุทธิหลังส่วนลดรายการ + ปันส่วนส่วนลดท้ายบิล — ใช้ creditable_unit_price จาก backend ก่อน
        const price = it.creditable_unit_price != null
          ? Number(it.creditable_unit_price)
          : Math.round(((Number(it.total_price) || 0) / (Number(it.quantity) || 1)) * 10000) / 10000
        return {
          invoiceItemId: it.id,
          productId: it.product_id || undefined,
          productName: it.product_name || t('sales.common.itemNumberPrefix'),
          productCode: it.product_code,
          maxQty: Math.max(0, qty),
          unitPrice: price,
          checked: false,
          qty: Math.max(0, qty),
        }
      }))
    }).catch(() => { if (alive) setReturnLines([]) }).finally(() => { if (alive) setLoadingLines(false) })
    return () => { alive = false }
  }, [mode, invoiceId])

  const daysSinceInvoice = useMemo(() => {
    if (!invoiceDate || !creditDate) return null
    const invMs = Date.parse(String(invoiceDate).slice(0, 10))
    const cnMs = Date.parse(String(creditDate).slice(0, 10))
    if (!Number.isFinite(invMs) || !Number.isFinite(cnMs)) return null
    return Math.floor((cnMs - invMs) / 86400000)
  }, [invoiceDate, creditDate])

  const toggleLine = (idx: number) => {
    setReturnLines(lines => lines.map((l, i) => i === idx ? { ...l, checked: !l.checked } : l))
  }
  const setLineQty = (idx: number, qty: number) => {
    setReturnLines(lines => lines.map((l, i) => i === idx ? { ...l, qty: Math.max(0, Math.min(qty, l.maxQty)) } : l))
  }

  const selectedLines = returnLines.filter(l => l.checked && l.qty > 0)
  const discountValue = Math.round((parseFloat(discountAmt) || 0) * 100) / 100
  const lineBase = mode === 'RETURN' ? selectedLines.reduce((s, l) => s + l.qty * l.unitPrice, 0) : discountValue
  // อัตรา/โหมด VAT ตามใบแจ้งหนี้ต้นทาง (backend คิดแบบเดียวกัน)
  const { subtotal: returnSubtotal, taxAmount: returnTax, totalAmount: returnTotal } = calcVat(lineBase, invVat)
  // ยอดลดหนี้รวม (ใบนี้ + ที่ออกไปแล้ว) ต้องไม่เกินมูลค่าใบแจ้งหนี้ — backend เป็นผู้ตัดสินสุดท้าย
  // (tolerance 0.005 เดียวกับฝั่ง backend) อันนี้แค่กันพลาดตั้งแต่หน้าจอ/ปิดปุ่มบันทึก
  const exceedsRemaining = creditableRemaining != null && returnTotal > creditableRemaining + 0.005
  // ช่องกรอกยอด (โหมดลดราคา) กรอกเป็นฐานก่อน/รวม VAT ตาม invVat.inclusive — max ต้องแปลงกลับจาก
  // ยอดรวมที่เหลือให้ได้ (ตรงกันข้ามกับ calcVat ที่ใช้คำนวณ returnTotal ด้านบน)
  const maxDiscountAmt = creditableRemaining == null ? undefined
    : invVat.inclusive ? creditableRemaining : creditableRemaining / (1 + invVat.rate / 100)

  const cnTotals = (
    <div className="mt-3 bg-[var(--surface-2)] rounded-xl p-3 space-y-1 text-sm">
      <div className="flex justify-between text-[var(--fg-3)]"><span>{t('sales.common.subtotal')}</span><span>{fmt(returnSubtotal)}</span></div>
      <div className="flex justify-between text-[var(--fg-3)]"><span>{t('sales.common.tax')} {invVat.rate}%</span><span>{fmt(returnTax)}</span></div>
      <div className="flex justify-between text-[var(--fg-1)] font-bold border-t border-[var(--border)]/50 pt-1"><span>{t('sales.common.total')}</span><span className="text-warning">{fmt(returnTotal)}</span></div>
      {exceedsRemaining && <p className="text-danger text-xs pt-1">{t('sales.creditNoteModal.exceedsRemaining')}</p>}
    </div>
  )

  const handleSave = async () => {
    if (!invoiceId) { toast.error(t('sales.validation.selectInvoice')); return }
    if (!reasonCode) { toast.error(t('sales.validation.creditReasonCode', { defaultValue: 'กรุณาเลือกเหตุผลตามกฎหมาย (ม.82/10)' })); return }
    if (!reason.trim()) { toast.error(t('sales.validation.creditReason')); return }
    if (mode === 'RETURN' && selectedLines.length === 0) { toast.error(t('sales.creditNoteModal.selectReturnItems')); return }
    if (mode === 'DISCOUNT' && !(discountValue > 0)) { toast.error(t('sales.validation.amountRequired')); return }
    if (exceedsRemaining) { toast.error(t('sales.creditNoteModal.exceedsRemaining')); return }
    setSaving(true)
    try {
      const res = await salesService.createCreditNote({
        invoiceId, reasonCode, reason, creditDate,
        amount: mode === 'DISCOUNT' ? discountValue : undefined,
        items: mode === 'RETURN'
          ? selectedLines.map(l => ({ invoiceItemId: l.invoiceItemId, productId: l.productId, quantity: l.qty, unitPrice: l.unitPrice }))
          : undefined,
      })
      toast.success(t('sales.toast.creditNoteCreated'))
      const warnings = res?.warnings ?? res?.data?.warnings
      if (Array.isArray(warnings)) {
        for (const w of warnings) {
          toast(w, { icon: <AlertTriangle className="w-5 h-5 text-warning" />, duration: 6000 })
        }
      }
      onSaved()
    } catch (err: any) {
      toast.error(err?.response?.data?.message || t('sales.toast.creditNoteCreateFailed'))
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="fixed inset-0 bg-[var(--fg-1)]/70 backdrop-blur-sm z-50 flex items-center justify-center p-4" onClick={onClose}>
      <motion.div initial={{ scale: 0.95, opacity: 0 }} animate={{ scale: 1, opacity: 1 }}
        onClick={e => e.stopPropagation()}
        className={`bg-[var(--surface)] border border-[var(--border)] rounded-2xl w-full flex flex-col ${mode === 'RETURN' ? 'max-w-2xl' : 'max-w-lg'}`} style={{ maxHeight: 'calc(100vh - 2rem)' }}>
        <div className="p-5 border-b border-[var(--border)] flex justify-between items-center shrink-0">
          <h2 className="text-lg font-bold text-[var(--fg-1)] flex items-center gap-2">
            <RotateCcw className="w-5 h-5 text-warning" /> {t('sales.creditNoteModal.title')}
          </h2>
          <button onClick={onClose} className="p-1.5 rounded-lg hover:bg-[var(--bg)] text-[var(--fg-3)] hover:text-[var(--fg-1)]">
            <X className="w-4 h-4" />
          </button>
        </div>

        <div className="overflow-y-auto p-5 space-y-4">
          {/* Mode toggle */}
          <div>
            <label className="text-xs text-[var(--fg-4)] mb-1.5 block">{t('sales.creditNoteModal.modeLabel')}</label>
            <div className="grid grid-cols-2 gap-2">
              <button type="button" onClick={() => setMode('RETURN')}
                className={`px-3 py-2.5 rounded-lg text-sm font-medium border transition-colors ${mode === 'RETURN' ? 'bg-warning/10 border-warning text-warning' : 'bg-[var(--bg)] border-[var(--border)] text-[var(--fg-3)] hover:text-[var(--fg-1)]'}`}>
                {t('sales.creditNoteModal.modeReturn')}
              </button>
              <button type="button" onClick={() => setMode('DISCOUNT')}
                className={`px-3 py-2.5 rounded-lg text-sm font-medium border transition-colors ${mode === 'DISCOUNT' ? 'bg-warning/10 border-warning text-warning' : 'bg-[var(--bg)] border-[var(--border)] text-[var(--fg-3)] hover:text-[var(--fg-1)]'}`}>
                {t('sales.creditNoteModal.modeDiscount')}
              </button>
            </div>
          </div>

          <div>
            <label className="text-xs text-[var(--fg-4)] mb-1.5 block">{t('sales.creditNoteModal.invoiceLabel')}</label>
            <SearchableDropdown
              value={invoiceId}
              onChange={setInvoiceId}
              options={invoices.map((inv: any) => ({
                id: inv.id,
                label: `${inv.invoice_number} · ${inv.customer_name} · ฿${Number(inv.total_amount).toLocaleString('th-TH')}`,
                searchText: `${inv.invoice_number} ${inv.customer_name}`,
              }))}
              placeholder={t('sales.creditNoteModal.selectInvoice')}
              className="w-full"
            />
            <p className="text-xs text-[var(--fg-4)] mt-1">
              {t('sales.creditNoteModal.buybackHint', { defaultValue: 'หาใบเดิมไม่เจอ? ใช้รับซื้อคืนใน CRM' })}
            </p>
            {daysSinceInvoice !== null && daysSinceInvoice > 90 && (
              <div className="mt-2 flex items-start gap-2 rounded-lg bg-[var(--warning-soft)] border border-warning/30 px-3 py-2 text-xs text-warning">
                <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                <span>
                  {t('sales.creditNoteModal.oldInvoiceWarning', {
                    days: daysSinceInvoice,
                    defaultValue: `ใบแจ้งหนี้เดิมออกมาแล้ว ${daysSinceInvoice} วัน — การคืนควรอยู่ในเวลาอันสมควร`,
                  })}
                </span>
              </div>
            )}
          </div>

          {/* Return-mode item picker — mirrors the invoice items table style used in
              InvoiceDetailModal (grid-cols-12 rows), with a checkbox + capped qty input added. */}
          {mode === 'RETURN' && invoiceId && (
            <div>
              <label className="text-xs text-[var(--fg-4)] mb-1.5 block">{t('sales.creditNoteModal.returnItemsLabel')}</label>
              {loadingLines ? (
                <div className="text-center py-6 text-[var(--fg-4)] text-sm">{t('sales.common.loading')}</div>
              ) : returnLines.length === 0 ? (
                <div className="text-center py-6 text-[var(--fg-4)] text-sm">{t('sales.creditNoteModal.noReturnItems')}</div>
              ) : (
                <div className="border border-[var(--border)] rounded-xl overflow-hidden">
                  <div className="hidden sm:grid sm:grid-cols-12 px-3 py-2 bg-[var(--surface-2)] text-xs text-[var(--fg-4)] font-medium border-b border-[var(--border)]/50">
                    <span className="col-span-1"></span>
                    <span className="col-span-5">{t('sales.common.product')}</span>
                    <span className="col-span-3 text-center">{t('sales.creditNoteModal.returnQty')}</span>
                    <span className="col-span-3 text-right">{t('sales.common.lineTotal')}</span>
                  </div>
                  {returnLines.map((l, i) => (
                    <div key={l.invoiceItemId} className={`grid grid-cols-2 gap-2 sm:grid-cols-12 sm:gap-0 px-3 py-2.5 text-sm items-center ${i % 2 === 0 ? '' : 'bg-[var(--surface-2)]/40'} border-b border-[var(--border)]/30 last:border-0`}>
                      <div className="col-span-2 sm:col-span-1">
                        <button type="button" disabled={l.maxQty <= 0} onClick={() => toggleLine(i)}
                          className={`w-5 h-5 rounded border flex items-center justify-center disabled:opacity-40 ${l.checked ? 'bg-warning border-warning text-white' : 'border-[var(--border)] text-transparent'}`}>
                          <Check className="w-3.5 h-3.5" />
                        </button>
                      </div>
                      <div className="col-span-2 sm:col-span-5">
                        <p className="text-[var(--fg-1)] font-medium">{l.productName}</p>
                        <p className="text-xs text-[var(--fg-4)]">
                          {l.maxQty <= 0
                            ? t('sales.creditNoteModal.fullyReturned', { defaultValue: 'คืนครบแล้ว' })
                            : `${t('sales.creditNoteModal.soldQty')}: ${l.maxQty} · ${fmt(l.unitPrice)}`}
                        </p>
                      </div>
                      <div className="col-span-1 sm:col-span-3 flex sm:justify-center">
                        <input type="number" min={0} max={l.maxQty} step="any" disabled={!l.checked}
                          value={l.qty} onChange={e => setLineQty(i, parseFloat(e.target.value) || 0)}
                          className="w-20 bg-[var(--bg)] border border-[var(--border)] rounded-lg px-2 py-1.5 text-center text-[var(--fg-1)] text-sm focus:outline-none focus:border-phopy-indigo disabled:opacity-40" />
                      </div>
                      <p className="col-span-1 sm:col-span-3 text-right text-[var(--fg-1)] font-semibold">{fmt(l.checked ? l.qty * l.unitPrice : 0)}</p>
                    </div>
                  ))}
                </div>
              )}
              {selectedLines.length > 0 && cnTotals}
            </div>
          )}

          {mode === 'DISCOUNT' && invoiceId && (
            <div>
              <label className="text-xs text-[var(--fg-4)] mb-1.5 block">
                {t('sales.creditNoteModal.discountAmountLabel', { defaultValue: invVat.inclusive ? 'ยอดลดหนี้ (รวม VAT)' : 'ยอดลดหนี้ (ก่อน VAT)' })}
              </label>
              <input type="number" min={0} step="0.01" value={discountAmt} onChange={e => setDiscountAmt(e.target.value)}
                max={maxDiscountAmt}
                className="w-full bg-[var(--bg)] border border-[var(--border)] rounded-lg px-3 py-2.5 text-[var(--fg-1)] text-sm focus:outline-none focus:border-phopy-indigo" />
              {creditableRemaining != null && (
                <p className="text-xs text-[var(--fg-4)] mt-1">{t('sales.creditNoteModal.remainingHint', { amount: fmt(creditableRemaining) })}</p>
              )}
              {discountValue > 0 && cnTotals}
            </div>
          )}

          <div>
            <label className="text-xs text-[var(--fg-4)] mb-1.5 block">{t('sales.creditNoteModal.dateLabel')}</label>
            <input type="date" value={creditDate} onChange={e => setCreditDate(e.target.value)}
              className="w-full bg-[var(--bg)] border border-[var(--border)] rounded-lg px-3 py-2.5 text-[var(--fg-1)] text-sm focus:outline-none focus:border-phopy-indigo" />
          </div>

          <div>
            <label className="text-xs text-[var(--fg-4)] mb-1.5 block">
              {t('sales.creditNoteModal.reasonCodeLabel', { defaultValue: 'เหตุผลตามกฎหมาย (ม.82/10) *' })}
            </label>
            <select value={reasonCode} onChange={e => setReasonCode(e.target.value)}
              className="w-full bg-[var(--bg)] border border-[var(--border)] rounded-lg px-3 py-2.5 text-[var(--fg-1)] text-sm focus:outline-none focus:border-phopy-indigo">
              <option value="">{t('sales.creditNoteModal.selectReasonCode', { defaultValue: '-- เลือกเหตุผลตามกฎหมาย --' })}</option>
              {CN_REASON_CODES.map(rc => (
                <option key={rc.value} value={rc.value}>
                  {t(`sales.creditNoteReasonCodes.${rc.value}`, { defaultValue: rc.label })}
                </option>
              ))}
            </select>
          </div>

          <div>
            <label className="text-xs text-[var(--fg-4)] mb-1.5 block">{t('sales.creditNoteModal.reasonLabel')}</label>
            <textarea value={reason} onChange={e => setReason(e.target.value)} rows={3}
              placeholder={t('sales.creditNoteModal.reasonPlaceholder')}
              className="w-full bg-[var(--bg)] border border-[var(--border)] rounded-lg px-3 py-2.5 text-[var(--fg-1)] text-sm placeholder-gray-600 focus:outline-none focus:border-phopy-indigo resize-none" />
          </div>
        </div>

        <div className="p-5 border-t border-[var(--border)] shrink-0 flex flex-wrap gap-3">
          <button onClick={onClose} className="px-4 py-2 text-[var(--fg-3)] text-sm hover:text-[var(--fg-1)]">{t('sales.common.cancel')}</button>
          <button onClick={handleSave} disabled={saving || exceedsRemaining}
            className="flex-1 py-2 bg-orange-500 text-white font-semibold rounded-lg text-sm hover:bg-orange-400 disabled:opacity-50 flex items-center justify-center gap-1">
            {saving ? <div className="w-4 h-4 border-2 border-current border-t-transparent rounded-full animate-spin" /> : <CheckCircle className="w-4 h-4" />}
            {t('sales.createCreditNote')}
          </button>
        </div>
      </motion.div>
    </div>
  )
}

// ─── Credit Note Detail Modal ─────────────────────────────────────────────────
function CreditNoteDetailModal({ creditNote, onClose, onRefresh, companyName }: {
  creditNote: CreditNote
  onClose: () => void
  onRefresh: () => void
  companyName?: string
}) {
  const { t } = useTranslation()
  const [saving, setSaving] = useState(false)
  const [showSourceDoc, setShowSourceDoc] = useState(false)
  const fmt = (v: number) => `฿${Number(v).toLocaleString('th-TH', { minimumFractionDigits: 2 })}`
  const fmtD = (d: string) => d ? new Date(d).toLocaleDateString('th-TH') : '-'

  const handlePrint = () => {
    const co = getCachedCompanySettings()
    printBill('cn', { ...creditNote, _company: companyName || co.name || '-', _companyAddress: co.address || '', _companyTax: co.tax_id || '', _companyPhone: co.phone || '', _companyLogo: co.logo_base64 || '' }, 'a4')
  }

  const statusSteps = [
    { key: 'DRAFT', label: t('sales.creditNoteStatus.draft') },
    { key: 'ISSUED', label: t('sales.creditNoteStatus.issued') },
    { key: 'APPLIED', label: t('sales.creditNoteStatus.applied') },
  ]

  const handleIssue = async () => {
    setSaving(true)
    try {
      const { data } = await api.put(`/sales/credit-notes/${creditNote.id}/status`, { status: 'ISSUED' })
      toast.success(t('sales.toast.creditNoteIssued'))
      // ลูกค้าจ่ายไปแล้วบางส่วน/ทั้งหมด → ใบลดหนี้นี้เกินยอดค้างที่เหลือ กลายเป็นเครดิตให้ลูกค้าใช้หักบิลอื่นได้ที่ CRM
      const refundDue = Number(data?.refundDue ?? data?.data?.refundDue ?? 0)
      if (refundDue > 0) {
        toast(t('sales.toast.creditNoteExcessCredit', {
          amount: fmt(refundDue),
          defaultValue: `เครดิตคงเหลือ ${fmt(refundDue)} ใช้หักบิลอื่นได้ที่ CRM`,
        }), { icon: <AlertTriangle className="w-5 h-5 text-warning" />, duration: 7000 })
      }
      onRefresh()
      onClose()
    } catch (err: any) {
      toast.error(err?.response?.data?.message || t('sales.toast.creditNoteIssueFailed'))
    } finally {
      setSaving(false)
    }
  }

  const partyName = creditNote.customer_name
    ? `${creditNote.customer_name}${creditNote.customer_code ? ` (${creditNote.customer_code})` : ''}`
    : creditNote.customer_code || '-'

  const itemRows: DocItemRow[] = ((creditNote as any).items || []).map((it: any) => ({
    name: it.product_name || it.name || it.description || t('sales.common.itemNumberPrefix'),
    sub: it.product_code || it.code,
    qty: Number(it.quantity || it.qty) || 0,
    unit: it.unit ? (unitLabelTh(it.unit) || it.unit) : undefined,
    price: Number(it.unit_price || it.price) || 0,
    discount: it.discount ? String(it.discount) : undefined,
    amount: Number(it.total_price || it.amount) || 0,
  }))

  const totalsBreakdown: { label: string; value: number; sign?: '+' | '-' }[] = []
  if ((creditNote as any).subtotal != null) {
    totalsBreakdown.push({ label: t('sales.common.subtotal'), value: Number((creditNote as any).subtotal) })
  }
  if ((creditNote as any).tax_amount != null) {
    totalsBreakdown.push({ label: t('sales.common.tax'), value: Number((creditNote as any).tax_amount) })
  }

  const isCancelled = creditNote.status === 'CANCELLED'

  return (
    <>
      <DocModal
        title={t('sales.detail.title', { doc: t('sales.docType.creditNote') })}
        onClose={onClose}
        wide
        footer={
          <div className="flex items-center justify-between gap-3 w-full">
            <button type="button" onClick={onClose} className={btnClose}>
              {t('sales.common.close')}
            </button>
            <div className="flex items-center gap-2">
              {creditNote.status !== 'DRAFT' && (
                <LockedNote text={t('sales.detail.lockedNote')} />
              )}
              <button
                type="button"
                onClick={() => setShowSourceDoc(true)}
                className={btnSecondary}
                title={t('sales.detail.docTrail')}
              >
                <FileText className="w-4 h-4" />
                <span className="hidden sm:inline">{t('sales.detail.docTrail')}</span>
              </button>
              <button
                type="button"
                onClick={handlePrint}
                className={btnSecondary}
                title={t('sales.actions.printCreditNoteA4')}
              >
                <Printer className="w-4 h-4" />
                <span className="hidden sm:inline">{t('sales.actions.printCreditNoteA4')}</span>
              </button>
              {creditNote.status === 'DRAFT' && (
                <button
                  type="button"
                  onClick={handleIssue}
                  disabled={saving}
                  className={btnPrimary}
                >
                  {saving ? (
                    <div className="w-4 h-4 border-2 border-current border-t-transparent rounded-full animate-spin" />
                  ) : (
                    <CheckCircle className="w-4 h-4" />
                  )}
                  <span>{t('sales.actions.issueCreditNote')}</span>
                </button>
              )}
            </div>
          </div>
        }
      >
        <DocBand
          icon={RotateCcw}
          number={creditNote.cn_number}
          party={partyName}
        />

        <StatusFlow
          steps={statusSteps}
          current={creditNote.status}
          dead={isCancelled ? (t('sales.creditNoteStatus.cancelled') || t('sales.common.cancel')) : undefined}
        />

        <DocSection title={t('sales.detail.docInfo')}>
          <FieldGrid
            fields={[
              {
                label: t('sales.detail.reference'),
                value: creditNote.invoice_number ? <span className="font-mono">{creditNote.invoice_number}</span> : creditNote.advance_number ? <span className="font-mono">ADV: {creditNote.advance_number}</span> : '-',
              },
              {
                label: t('sales.creditNoteDetail.issuedDate'),
                value: fmtD(creditNote.credit_date),
              },
              {
                label: t('sales.common.customerCode'),
                value: creditNote.customer_code || '-',
              },
              {
                label: t('sales.common.customerName'),
                value: creditNote.customer_name || '-',
              },
              ...(creditNote.reason_code ? [{
                label: t('sales.creditNoteDetail.reasonCode', { defaultValue: 'เหตุผลตามกฎหมาย' }),
                value: cnReasonLabel(creditNote.reason_code) || creditNote.reason_code,
              }] : []),
            ]}
          />
        </DocSection>

        <DocSection title={t('sales.common.items')}>
          <ItemsTable
            rows={itemRows}
            labels={{
              no: t('sales.detail.no'),
              item: t('sales.detail.item'),
              qty: t('sales.common.qty'),
              unit: t('sales.common.unit'),
              price: t('sales.common.unitPrice'),
              discount: t('sales.common.discount'),
              amount: t('sales.common.amount'),
              empty: t('sales.detail.noItems'),
            }}
          />
        </DocSection>

        <TotalsBox
          rows={totalsBreakdown}
          grand={{
            label: t('sales.creditNoteDetail.amount'),
            value: Number(creditNote.total_amount) || 0,
          }}
        />

        {creditNote.reason && (
          <DocSection title={t('sales.common.reason')}>
            <p className="text-sm text-[var(--fg-2)] bg-[var(--surface-2)]/40 rounded-xl p-3 border border-[var(--border)] whitespace-pre-wrap">
              {creditNote.reason}
            </p>
          </DocSection>
        )}
      </DocModal>

      {showSourceDoc && (
        <SourceDocModal
          kind="CREDIT_NOTE"
          refId={creditNote.id}
          title={creditNote.cn_number}
          onClose={() => setShowSourceDoc(false)}
        />
      )}
    </>
  )
}

// ─── Backorder Detail Modal ───────────────────────────────────────────────────
function BackorderDetailModal({ backorder, onClose, onRefresh }: {
  backorder: Backorder
  onClose: () => void
  onRefresh: () => void
}) {
  const { t } = useTranslation()
  const [detail, setDetail] = useState<any>(null)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    api.get(`/sales/backorders/${backorder.id}`).then(({ data }) => {
      setDetail(data.data || data)
    }).catch(() => {})
  }, [backorder.id])

  const statusLabel: Record<string, string> = {
    PENDING: t('sales.backorderStatus.pending'),
    FULFILLED: t('sales.backorderStatus.fulfilled'),
    CANCELLED: t('sales.backorderStatus.cancelled'),
  }

  const handleFulfill = async () => {
    setSaving(true)
    try {
      await api.put(`/sales/backorders/${backorder.id}/status`, { status: 'FULFILLED' })
      toast.success(t('sales.toast.statusUpdated'))
      onRefresh()
      onClose()
    } catch (err: any) {
      toast.error(err?.response?.data?.message || t('sales.toast.statusUpdateFailed'))
    } finally {
      setSaving(false)
    }
  }

  const items: any[] = detail?.items || []

  const itemRows: DocItemRow[] = useMemo(() => {
    return items.map((item: any) => {
      const remQty = Number(item.remaining_qty ?? ((item.ordered_qty ?? item.quantity ?? 0) - (item.delivered_qty ?? 0)))
      const ordered = item.ordered_qty ?? item.quantity
      const delivered = item.delivered_qty ?? 0
      const sub = (ordered !== undefined || delivered !== undefined)
        ? `${t('sales.backorderDetail.ordered')} ${ordered ?? 0} · ${t('sales.backorderDetail.delivered')} ${delivered}`
        : undefined
      const unit = item.unit ? unitLabelTh(item.unit) : '-'
      const price = Number(item.unit_price ?? item.price ?? 0)
      const amount = Number(item.amount ?? (remQty * price))
      const discount = item.discount ? `${item.discount}%` : (item.discount_amount ? `${item.discount_amount}` : undefined)

      return {
        name: item.product_name || item.productName || item.name || '-',
        sub,
        qty: remQty,
        unit,
        price,
        discount,
        amount,
      }
    })
  }, [items, t])

  const itemLabels = {
    no: t('sales.detail.no'),
    item: t('sales.detail.item'),
    qty: t('sales.common.qty'),
    unit: t('sales.common.unit'),
    price: t('sales.common.unitPrice'),
    discount: t('sales.common.discount'),
    amount: t('sales.common.amount'),
    empty: detail === null ? t('sales.common.loading') : t('sales.detail.noItems'),
  }

  const fmtDate = (d?: string) => {
    if (!d) return undefined
    const parsed = new Date(d)
    return isNaN(parsed.getTime()) ? d : parsed.toLocaleDateString('th-TH')
  }

  const fields = [
    { label: t('sales.common.customerName'), value: backorder.customer_name },
    { label: t('sales.common.customerCode'), value: backorder.customer_code || detail?.customer_code },
    { label: t('sales.docType.salesOrder'), value: backorder.so_number || detail?.so_number },
    { label: t('sales.common.originalDO'), value: backorder.original_do || detail?.original_do },
    { label: t('sales.common.date'), value: fmtDate(detail?.created_at || detail?.date) },
    { label: t('sales.common.status'), value: statusLabel[backorder.status] || backorder.status },
  ]

  const steps = [
    { key: 'PENDING', label: t('sales.backorderStatus.pending') },
    { key: 'FULFILLED', label: t('sales.backorderStatus.fulfilled') },
  ]


  const footer = (
    <div className="flex items-center justify-between w-full">
      <button type="button" onClick={onClose} className={btnClose}>
        {t('sales.common.close')}
      </button>
      <div className="flex items-center gap-2">
        {backorder.status === 'PENDING' ? (
          <button type="button" onClick={handleFulfill} disabled={saving} className={btnPrimary}>
            {saving ? (
              <div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />
            ) : (
              <Package className="w-4 h-4" />
            )}
            {t('sales.actions.fulfillBackorder')}
          </button>
        ) : (
          <LockedNote text={t('sales.detail.lockedNote')} />
        )}
      </div>
    </div>
  )

  return (
    <DocModal
      title={t('sales.detail.title', { doc: t('sales.docType.backorder') })}
      onClose={onClose}
      footer={footer}
    >
      <DocBand
        icon={Package}
        number={backorder.bo_number}
        party={backorder.customer_code ? `${backorder.customer_name} (${backorder.customer_code})` : backorder.customer_name}
      />

      <StatusFlow
        steps={steps}
        current={backorder.status}
        dead={backorder.status === 'CANCELLED' ? t('sales.backorderStatus.cancelled') : undefined}
      />

      <DocSection title={t('sales.detail.docInfo')}>
        <FieldGrid fields={fields} />
      </DocSection>

      <DocSection title={t('sales.backorderDetail.itemsTitle')}>
        <ItemsTable qtyOnly rows={itemRows} labels={itemLabels} />
      </DocSection>

      {detail?.notes && (
        <DocSection title={t('sales.common.notes')}>
          <p className="text-sm text-[var(--fg-2)] whitespace-pre-wrap bg-[var(--bg)] rounded-xl p-3 border border-[var(--border)]">
            {detail.notes}
          </p>
        </DocSection>
      )}
    </DocModal>
  )
}

// ─── Delivery Order Detail Modal ──────────────────────────────────────────────
function DeliveryOrderDetailModal({ deliveryOrder, onClose, onRefresh, companyName }: {
  deliveryOrder: DeliveryOrder
  onClose: () => void
  onRefresh: () => void
  companyName?: string
}) {
  const { t } = useTranslation()
  const [detail, setDetail] = useState<any>(null)
  const [showConfirm, setShowConfirm] = useState(false)

  useEffect(() => {
    api.get(`/sales/delivery-orders/${deliveryOrder.id}`).then(({ data }) => setDetail(data.data || data)).catch(() => {})
  }, [deliveryOrder.id])

  const handlePrint = () => {
    const co = getCachedCompanySettings()
    // ใบส่งของไม่ใช่เอกสารเรียกเก็บเงิน — total_amount ที่ join มาจาก SO ต้องไม่ถูกพิมพ์เป็นยอดของใบนี้
    printBill('do', { ...(detail || deliveryOrder), total_amount: 0, subtotal: 0,
      _company: co.name || '-', _companyAddress: co.address || '', _companyTax: co.tax_id || '',
      _companyPhone: co.phone || '', _companyLogo: co.logo_base64 || '' }, 'a4')
  }


  const items: any[] = detail?.items || []

  const steps = [
    { key: 'DRAFT', label: t('sales.stage.do.draft') },
    { key: 'READY', label: t('sales.stage.do.ready') },
    { key: 'SHIPPED', label: t('sales.stage.do.shipped') },
    { key: 'DELIVERED', label: t('sales.stage.do.delivered') },
  ]

  const rows: DocItemRow[] = items.map((it: any) => {
    const qty = Number(it.quantity) || 0
    const price = Number(it.unit_price ?? it.price ?? 0)
    const amount = Number(it.amount ?? (qty * price))
    const sub = it.ordered_qty != null
      ? `${t('sales.backorderDetail.ordered')} ${it.ordered_qty}`
      : (it.product_code || undefined)
    const unitStr = it.unit ? (unitLabelTh(it.unit) || it.unit) : ''
    return {
      name: it.product_name || '-',
      sub,
      qty,
      unit: unitStr,
      price,
      discount: it.discount ? String(it.discount) : undefined,
      amount,
    }
  })


  const driverInfo = [
    deliveryOrder.driver_name || detail?.driver_name,
    detail?.vehicle_plate || deliveryOrder.vehicle_plate
  ].filter(Boolean).join(' ')

  const notes = detail?.notes || (deliveryOrder as any).notes

  const footer = (
    <div className="flex items-center justify-between w-full">
      <button type="button" onClick={onClose} className={btnClose}>
        {t('sales.common.close')}
      </button>
      <div className="flex items-center gap-2">
        {!['DRAFT', 'READY', 'SHIPPED'].includes(deliveryOrder.status) && (
          <LockedNote text={t('sales.detail.lockedNote')} />
        )}
        <button type="button" onClick={handlePrint} className={btnSecondary} title={t('sales.actions.printDeliveryA4')} aria-label={t('sales.actions.printDeliveryA4')}>
          <Printer className="w-4 h-4" />
          <span className="hidden sm:inline">{t('sales.actions.printDeliveryA4')}</span>
        </button>
        {['DRAFT', 'READY', 'SHIPPED'].includes(deliveryOrder.status) && (
          <button type="button" onClick={() => setShowConfirm(true)} className={btnPrimary}>
            <CheckCircle className="w-4 h-4" />
            {t('sales.do.confirmShip', 'ยืนยันส่งของ')}
          </button>
        )}
      </div>
    </div>
  )

  return (
    <>
    <DocModal
      title={t('sales.detail.title', { doc: t('sales.docType.deliveryOrder') })}
      onClose={onClose}
      footer={footer}
      wide
    >
      <DocBand
        icon={Package}
        number={deliveryOrder.do_number}
        party={`${deliveryOrder.customer_name}${deliveryOrder.customer_code ? ` (${deliveryOrder.customer_code})` : ''}`}
      />

      <StatusFlow
        steps={steps}
        current={deliveryOrder.status}
        dead={deliveryOrder.status === 'CANCELLED' ? t('sales.status.cancelled') : undefined}
      />

      <DocSection title={t('sales.detail.docInfo')}>
        <FieldGrid
          fields={[
            { label: t('sales.detail.reference'), value: deliveryOrder.so_number || '-' },
            { label: t('sales.common.deliveryDate'), value: deliveryOrder.delivery_date ? new Date(deliveryOrder.delivery_date).toLocaleDateString('th-TH') : '-' },
            { label: t('sales.common.customerCode'), value: deliveryOrder.customer_code || '-' },
            { label: t('sales.detail.driver'), value: driverInfo || '-' },
          ]}
        />
      </DocSection>

      <DocSection title={t('sales.common.items')}>
        <ItemsTable
          qtyOnly
          rows={rows}
          labels={{
            no: t('sales.detail.no'),
            item: t('sales.detail.item'),
            qty: t('sales.common.qty'),
            unit: t('sales.common.unit'),
            price: t('sales.common.unitPrice'),
            discount: t('sales.common.discount'),
            amount: t('sales.common.amount'),
            empty: detail === null ? t('sales.common.loading') : t('sales.detail.noItems'),
          }}
        />
      </DocSection>

      {notes && (
        <DocSection title={t('sales.common.notes')}>
          <div className="rounded-xl border border-[var(--border)] p-3 text-sm text-[var(--fg-2)] whitespace-pre-wrap">
            {notes}
          </div>
        </DocSection>
      )}
    </DocModal>
    {showConfirm && (
      <ConfirmDOLoader deliveryOrder={deliveryOrder} onClose={() => setShowConfirm(false)}
        onDone={() => { setShowConfirm(false); onRefresh(); onClose() }} />
    )}
    </>
  )
}

/** โหลดใบส่งของ (พร้อมรายการ) + คำสั่งขายต้นทาง แล้วเปิดโมดัล "ยืนยันส่งของ" — ใช้ทั้งแถว DO, หน้า DO และหน้า SO */
function ConfirmDOLoader({ deliveryOrder, onClose, onDone }: { deliveryOrder: DeliveryOrder; onClose: () => void; onDone: () => void }) {
  const { t } = useTranslation()
  const [data, setData] = useState<{ so: any; dOrder: any } | null>(null)
  useEffect(() => {
    (async () => {
      try {
        const { data: d } = await api.get(`/sales/delivery-orders/${deliveryOrder.id}`)
        const dOrder = d.data || d
        const soId = dOrder.sales_order_id || (deliveryOrder as any).sales_order_id
        const so = await salesService.getSalesOrder(soId)
        setData({ so: so.data, dOrder })
      } catch { toast.error(t('sales.error.loadFailed')); onClose() }
    })()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [deliveryOrder.id])
  if (!data) return null
  return <CreateOrConfirmDOModal mode="confirm" salesOrder={data.so} deliveryOrder={data.dOrder} api={salesService}
    onClose={onClose} onCompleted={onDone} />
}

export default Sales