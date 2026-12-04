import { useEffect, useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { CheckCircle, Wallet } from 'lucide-react'
import toast from 'react-hot-toast'
import { DocModal, DocBand, DocSection, FieldGrid, TotalsBox, DocFooter, btnPrimary, btnClose } from '../common/DocModal'
import bankAccountsService, { type BankAccount } from '../../services/bankAccounts.service'
import { todayBangkokStr } from './BuybackModal'
import type {
  AdvanceApplicationSummary, AdvanceReceiptRow, CreateAdvanceReceiptPayload, ExcessAdvanceAction,
} from '../../types/salesPhase2'

const r2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100
const baht = (n: number) => `฿${r2(n).toLocaleString('th-TH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`

const METHODS: { v: string; key: string; th: string }[] = [
  { v: 'CASH', key: 'sales.advance.method.cash', th: 'เงินสด' },
  { v: 'TRANSFER', key: 'sales.advance.method.transfer', th: 'โอนเงิน' },
  { v: 'CHEQUE', key: 'sales.advance.method.cheque', th: 'เช็ค' },
  { v: 'CREDIT_CARD', key: 'sales.advance.method.creditCard', th: 'บัตรเครดิต' },
]

/** เลือกวิธีรับ/คืนเงิน + บัญชีธนาคาร — ใช้ร่วมกันทั้งตอนรับมัดจำและตอนคืนเงินส่วนเกิน */
function usePaymentFields(needBanks: boolean) {
  const [banks, setBanks] = useState<BankAccount[]>([])
  useEffect(() => {
    if (!needBanks) return
    let alive = true
    bankAccountsService.list().then(rows => { if (alive) setBanks((rows || []).filter(b => b.is_active)) }).catch(() => {})
    return () => { alive = false }
  }, [needBanks])
  return banks
}

function MethodAndBank({ method, bankId, onMethod, onBank, label }: {
  method: string; bankId: string; onMethod: (v: string) => void; onBank: (v: string) => void; label?: string
}) {
  const { t } = useTranslation()
  const banks = usePaymentFields(method !== 'CASH')
  return (
    <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
      <div>
        <label className="block text-xs text-[var(--fg-3)] mb-1">{label ?? t('sales.advance.method.label', 'วิธีรับเงิน')} *</label>
        <select value={method} onChange={e => onMethod(e.target.value)} className="phopy-input w-full">
          {METHODS.map(m => <option key={m.v} value={m.v}>{t(m.key, m.th)}</option>)}
        </select>
      </div>
      {method !== 'CASH' && (
        <div>
          <label className="block text-xs text-[var(--fg-3)] mb-1">{t('sales.advance.bankAccount', 'บัญชีธนาคาร')}</label>
          <select value={bankId} onChange={e => onBank(e.target.value)} className="phopy-input w-full">
            <option value="">{t('sales.advance.defaultBank', 'บัญชีตั้งต้นของระบบ')}</option>
            {banks.map(b => <option key={b.id} value={b.id}>{b.bank_name} · {b.account_number}</option>)}
          </select>
        </div>
      )}
    </div>
  )
}

/**
 * เลือกจัดการเงินมัดจำส่วนเกิน: เก็บเป็นเครดิตลูกค้า หรือ คืนเงิน
 * ใช้ซ้ำใน ConfirmedSOEditModal (แก้ยอดลง) และตอนยกเลิกคำสั่งขาย (T8 เป็นคนเอาไปวาง)
 */
export function ExcessAdvanceSettlementFields({ excessAmount, value, onChange }: {
  excessAmount: number
  value: ExcessAdvanceAction
  onChange: (v: ExcessAdvanceAction) => void
}) {
  const { t } = useTranslation()
  const set = (p: Partial<ExcessAdvanceAction>) => onChange({ ...value, ...p })
  const refund = value.settlementChoice === 'REFUND'
  const opt = (v: ExcessAdvanceAction['settlementChoice'], title: string, hint: string) => (
    <label className={`flex items-start gap-2 p-3 rounded-xl border cursor-pointer text-sm ${value.settlementChoice === v ? 'border-phopy-indigo bg-phopy-indigo/10' : 'border-[var(--border)]'}`}>
      <input type="radio" name="excess-settlement" className="mt-1" checked={value.settlementChoice === v}
        onChange={() => set({ settlementChoice: v, ...(v === 'CUSTOMER_CREDIT' ? { paymentMethod: undefined, bankAccountId: null } : { paymentMethod: value.paymentMethod || 'TRANSFER' }) })} />
      <span><span className="font-medium text-[var(--fg-1)] block">{title}</span><span className="text-xs text-[var(--fg-3)]">{hint}</span></span>
    </label>
  )
  return (
    <div className="space-y-3 rounded-xl border border-warning/40 bg-[var(--warning)]/8 p-3">
      <p className="text-sm font-semibold text-[var(--fg-1)]">
        {t('sales.advance.excess.title', 'เงินมัดจำเกินยอดใหม่')} {baht(excessAmount)} — {t('sales.advance.excess.choose', 'เลือกวิธีจัดการ')}
      </p>
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
        {opt('CUSTOMER_CREDIT', t('sales.advance.excess.credit', 'เก็บเป็นเครดิตลูกค้า'), t('sales.advance.excess.creditHint', 'ออกใบลดหนี้ เก็บไว้ใช้หักบิลครั้งถัดไป'))}
        {opt('REFUND', t('sales.advance.excess.refund', 'คืนเงินลูกค้า'), t('sales.advance.excess.refundHint', 'ออกใบลดหนี้และจ่ายเงินคืนทันที'))}
      </div>
      {refund && (
        <MethodAndBank
          label={t('sales.advance.excess.refundMethod', 'วิธีจ่ายคืน')}
          method={value.paymentMethod || 'TRANSFER'}
          bankId={value.bankAccountId || ''}
          onMethod={v => set({ paymentMethod: v, ...(v === 'CASH' ? { bankAccountId: null } : {}) })}
          onBank={v => set({ bankAccountId: v || null })}
        />
      )}
    </div>
  )
}

/** api = ฟังก์ชันที่ T8 ต่อให้ (sales.service.ts → POST /sales/sales-orders/:id/advance-receipts) */
export interface AdvancePaymentApi {
  createAdvanceReceipt: (salesOrderId: string, payload: CreateAdvanceReceiptPayload) => Promise<AdvanceReceiptRow>
}

export function AdvancePaymentModal({ salesOrder, summary, onClose, onCreated, api }: {
  salesOrder: any
  summary: AdvanceApplicationSummary
  onClose: () => void
  onCreated: (adv: AdvanceReceiptRow) => void
  api: AdvancePaymentApi
}) {
  const { t } = useTranslation()
  const max = r2(summary.maxReceivableAdvance)
  const [amount, setAmount] = useState(String(max))
  const [date, setDate] = useState(todayBangkokStr)
  const [method, setMethod] = useState('TRANSFER')
  const [bankId, setBankId] = useState('')
  const [reference, setReference] = useState('')
  const [notes, setNotes] = useState('')
  const [saving, setSaving] = useState(false)

  const amt = r2(parseFloat(amount) || 0)
  // ยอดที่รับเป็นยอดรวม VAT — ถอด VAT ออกตามอัตราของคำสั่งขาย (backend คำนวณซ้ำเองตอนบันทึก นี่คือภาพตัวอย่าง)
  const rate = Number(salesOrder?.tax_rate) || 0
  const vat = useMemo(() => (rate > 0 ? r2(amt * rate / (100 + rate)) : 0), [amt, rate])
  const base = r2(amt - vat)
  const valid = amt > 0 && amt <= max + 0.005

  const submit = async () => {
    if (!valid) {
      toast.error(amt <= 0
        ? t('sales.advance.err.amount', 'จำนวนเงินต้องมากกว่า 0')
        : t('sales.advance.err.exceed', { defaultValue: 'รับได้สูงสุด {{max}}', max: baht(max) }))
      return
    }
    setSaving(true)
    try {
      const adv = await api.createAdvanceReceipt(salesOrder.id, {
        amount: amt,
        receiptDate: date,
        paymentMethod: method,
        bankAccountId: method === 'CASH' ? null : (bankId || null),
        paymentReference: reference.trim() || null,
        notes: notes.trim() || null,
      })
      toast.success(t('sales.advance.toast.created', 'บันทึกรับเงินล่วงหน้าแล้ว'))
      onCreated(adv)
      onClose()
    } catch (err: any) {
      toast.error(err?.response?.data?.message || err?.message || t('sales.advance.toast.failed', 'บันทึกรับเงินล่วงหน้าไม่สำเร็จ'))
    } finally {
      setSaving(false)
    }
  }

  const chip = (pct: number) => (
    <button key={pct} type="button" onClick={() => setAmount(String(r2(max * pct / 100)))}
      className="px-3 py-1.5 rounded-lg border border-[var(--border)] text-xs font-medium text-[var(--fg-2)] hover:bg-[var(--bg)] min-h-[36px]">
      {pct}%
    </button>
  )

  return (
    <DocModal
      title={t('sales.advance.title', 'รับชำระล่วงหน้า')}
      onClose={onClose}
      footer={<DocFooter
        left={<button type="button" onClick={onClose} className={btnClose}>{t('common.close', 'ปิด')}</button>}
        right={<button type="button" onClick={submit} disabled={saving || !valid} className={btnPrimary}>
          <CheckCircle className="w-4 h-4" />{saving ? t('common.saving', 'กำลังบันทึก...') : t('sales.advance.submit', 'บันทึกรับเงิน')}
        </button>}
      />}
    >
      <DocBand icon={Wallet} number={salesOrder?.so_number || '-'} party={salesOrder?.customer_name} />

      <FieldGrid fields={[
        { label: t('sales.advance.orderedAmount', 'ยอดคำสั่งขาย'), value: baht(summary.orderedAmount) },
        { label: t('sales.advance.received', 'รับล่วงหน้าแล้ว'), value: baht(summary.advanceReceivedAmount) },
        { label: t('sales.advance.invoiced', 'ออกใบแจ้งหนี้แล้ว'), value: baht(summary.invoicedAmount) },
        { label: t('sales.advance.maxReceivable', 'รับเพิ่มได้สูงสุด'), value: baht(max), tone: 'text-[var(--primary)] font-semibold' },
      ]} />

      <DocSection title={t('sales.advance.amountSection', 'จำนวนเงินที่รับ (เต็มจำนวนหรือมัดจำบางส่วน)')}>
        <div className="flex flex-wrap gap-2">{[30, 50, 100].map(chip)}</div>
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label className="block text-xs text-[var(--fg-3)] mb-1">{t('sales.advance.amount', 'จำนวนเงิน (รวม VAT)')} *</label>
            <input type="number" min="0.01" max={max || undefined} step="0.01" value={amount}
              onChange={e => setAmount(e.target.value)} className="phopy-input w-full" inputMode="decimal" />
          </div>
          <div>
            <label className="block text-xs text-[var(--fg-3)] mb-1">{t('sales.advance.date', 'วันที่รับเงิน')} *</label>
            <input type="date" value={date} max={todayBangkokStr()} onChange={e => setDate(e.target.value)} className="phopy-input w-full" />
          </div>
        </div>
        <MethodAndBank method={method} bankId={bankId} onMethod={setMethod} onBank={setBankId} />
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div>
            <label className="block text-xs text-[var(--fg-3)] mb-1">{t('sales.advance.reference', 'เลขอ้างอิงการชำระ')}</label>
            <input type="text" value={reference} onChange={e => setReference(e.target.value)} className="phopy-input w-full" />
          </div>
          <div>
            <label className="block text-xs text-[var(--fg-3)] mb-1">{t('sales.advance.notes', 'หมายเหตุ')}</label>
            <input type="text" value={notes} onChange={e => setNotes(e.target.value)} className="phopy-input w-full" />
          </div>
        </div>
      </DocSection>

      <DocSection title={t('sales.advance.preview', 'ตัวอย่างใบรับเงินล่วงหน้า / ใบกำกับภาษี')}>
        <div className="rounded-xl border border-dashed border-[var(--border)] p-3 space-y-3">
          <TotalsBox
            rows={[
              { label: t('sales.advance.previewBase', 'มูลค่าก่อน VAT'), value: base },
              { label: t('sales.advance.previewVat', { defaultValue: 'VAT {{rate}}%', rate }), value: vat },
            ]}
            grand={{ label: t('sales.advance.previewTotal', 'รับเงินล่วงหน้ารวม'), value: amt }}
          />
          <div className="text-[11px] text-[var(--fg-4)] space-y-0.5 font-mono">
            <p>Dr {method === 'CASH' ? t('sales.advance.jv.cash', 'เงินสด') : t('sales.advance.jv.bank', 'เงินฝากธนาคาร')} {baht(amt)}</p>
            <p className="pl-4">Cr 2108 {t('sales.advance.jv.deferred', 'รายได้รับล่วงหน้า')} {baht(base)}</p>
            {vat > 0 && <p className="pl-4">Cr 2104 {t('sales.advance.jv.outputVat', 'ภาษีขาย')} {baht(vat)}</p>}
          </div>
        </div>
      </DocSection>
    </DocModal>
  )
}

export default AdvancePaymentModal
