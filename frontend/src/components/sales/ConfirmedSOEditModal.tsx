import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Pencil, Trash2, Plus, AlertTriangle, Info } from 'lucide-react'
import toast from 'react-hot-toast'
import { DocModal, DocBand, DocSection, DocFooter, btnPrimary, btnSecondary, btnClose } from '../common/DocModal'
import { SearchableDropdown } from '../common/SearchableDropdown'
import SalesOrderCompare, { diffSOLines, soTotalOf } from '../approval/SalesOrderCompare'
import { ExcessAdvanceSettlementFields } from './AdvancePaymentModal'
import type { Product } from '../../services/sales.service'
import type {
  ConfirmedSOEditItemInput, ConfirmedSOEditPayload, ConfirmedSOEditResult, ExcessAdvanceAction,
} from '../../types/salesPhase2'

const r2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100
const baht = (n: number) => `฿${r2(n).toLocaleString('th-TH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
const qtyFmt = (n: number) => (Number(n) || 0).toLocaleString('th-TH', { maximumFractionDigits: 4 })

/** api = ฟังก์ชันที่ T8 ต่อให้ (PUT /sales/sales-orders/:id/confirmed-items) */
export interface ConfirmedSOEditApi {
  updateConfirmedItems: (salesOrderId: string, payload: ConfirmedSOEditPayload) => Promise<ConfirmedSOEditResult>
}

interface EditLine {
  id?: string                 // มี = แถวเดิมของ SO
  stockItemId?: string | null
  productId?: string | null
  itemCode?: string
  productName: string
  unit: string
  quantity: string
  unitPrice: string
  discountPercent: string
}

export function ConfirmedSOEditModal({ detail, products, onClose, onSaved, api, canEditUp = true }: {
  /** รายละเอียดคำสั่งขาย (GET /sales-orders/:id) — ต้องมี items, tax_rate, vat_inclusive, discount_amount, extra_charge_amount, total_amount, advance_received_amount */
  detail: any
  products: Product[]
  onClose: () => void
  onSaved: (res: ConfirmedSOEditResult) => void
  api: ConfirmedSOEditApi
  /** MANAGER ขึ้นไปเท่านั้นที่แก้ยอดเพิ่มได้ตรง ๆ — ไม่ส่ง = ไม่เตือน (backend ยังเช็คสิทธิ์อยู่) */
  canEditUp?: boolean
}) {
  const { t } = useTranslation()
  const [step, setStep] = useState<1 | 2>(1)
  const [lines, setLines] = useState<EditLine[]>(() =>
    (detail?.items || []).map((it: any) => ({
      id: it.id, stockItemId: it.stock_item_id ?? null, productId: it.product_id ?? null, itemCode: it.item_code || it.sku || undefined,
      productName: it.product_name || '', unit: it.unit || '',
      quantity: String(it.quantity ?? 0), unitPrice: String(it.unit_price ?? 0), discountPercent: String(it.discount_percent ?? 0),
    })))
  const [deliveryDate, setDeliveryDate] = useState(String(detail?.delivery_date || '').slice(0, 10))
  const [reason, setReason] = useState('')
  const [pick, setPick] = useState('')
  const [excess, setExcess] = useState<ExcessAdvanceAction>({ settlementChoice: 'CUSTOMER_CREDIT' })
  const [saving, setSaving] = useState(false)

  const setLine = (i: number, p: Partial<EditLine>) => setLines(ls => ls.map((l, j) => (j === i ? { ...l, ...p } : l)))

  const addProduct = (id: string) => {
    const p = products.find(x => x.id === id)
    if (!p) return
    setLines(ls => [...ls, {
      stockItemId: p.alias_of || p.id, itemCode: p.code, productName: p.name,
      unit: p.sale_unit || p.unit || '', quantity: '1', unitPrice: String(p.sell_price ?? 0), discountPercent: '0',
    }])
    setPick('')
  }

  const items: ConfirmedSOEditItemInput[] = lines.map(l => ({
    id: l.id, stockItemId: l.stockItemId, productId: l.productId, itemCode: l.itemCode,
    productName: l.productName, description: l.productName, unit: l.unit,
    quantity: Number(l.quantity) || 0, unitPrice: Number(l.unitPrice) || 0, discountPercent: Number(l.discountPercent) || 0,
  }))

  const hdr = {
    taxRate: detail?.tax_rate, vatInclusive: detail?.vat_inclusive,
    discountAmount: detail?.discount_amount, extraChargeAmount: detail?.extra_charge_amount,
  }
  const oldTotal = r2(Number(detail?.total_amount) || soTotalOf(detail?.items || [], hdr))
  const newTotal = r2(soTotalOf(items, hdr))
  const direction = newTotal < oldTotal - 0.005 ? 'DOWN' : newTotal > oldTotal + 0.005 ? 'UP' : 'SAME'
  const advance = r2(Number(detail?.advance_received_amount) || 0)
  const excessAmt = advance > 0 && newTotal < advance - 0.005 ? r2(advance - newTotal) : 0
  const shortfallAmt = advance > 0 && excessAmt === 0 ? r2(Math.max(0, newTotal - advance)) : 0

  const payload: ConfirmedSOEditPayload = {
    deliveryDate: deliveryDate || null,
    taxRate: Number(detail?.tax_rate) || 0,
    vatInclusive: !!Number(detail?.vat_inclusive),
    discountAmount: Number(detail?.discount_amount) || 0,
    extraChargeAmount: Number(detail?.extra_charge_amount) || 0,
    extraChargeLabel: detail?.extra_charge_label ?? null,
    reason: reason.trim(),
    items,
    ...(excessAmt > 0 ? { excessAdvanceAction: excess } : {}),
  }

  const rows = useMemo(() => diffSOLines(detail?.items || [], items), [detail, lines]) // eslint-disable-line react-hooks/exhaustive-deps
  // ผลต่อการจองสต็อก: บวก = จองเพิ่ม, ลบ = ปล่อยจอง (หน่วยตามใบสั่งขาย)
  const reservation = rows
    .map(r => ({ name: (r.n || r.o)!.name, unit: (r.n || r.o)!.unit, delta: (r.n?.qty ?? 0) - (r.o?.qty ?? 0) }))
    .filter(x => Math.abs(x.delta) > 1e-9)
  const changed = rows.some(r => r.kind !== 'same')

  const validLines = items.length > 0 && items.every(i => i.quantity > 0 && i.unitPrice >= 0)

  const next = () => {
    if (!validLines) return toast.error(t('sales.edit.err.lines', 'ทุกรายการต้องมีจำนวนมากกว่า 0 และต้องมีอย่างน้อย 1 รายการ'))
    if (!changed && (deliveryDate || '') === String(detail?.delivery_date || '').slice(0, 10)) return toast.error(t('sales.edit.err.noChange', 'ยังไม่มีการเปลี่ยนแปลง'))
    if (!reason.trim()) return toast.error(t('sales.edit.err.reason', 'กรุณาระบุเหตุผลการแก้ไขรายการคำสั่งขาย'))
    setStep(2)
  }

  const submit = async () => {
    setSaving(true)
    try {
      const res = await api.updateConfirmedItems(detail.id, payload)
      toast.success(res?.pending_approval
        ? (res.message || t('sales.edit.toast.pending', 'ส่งคำขอแก้ไขลดยอดคำสั่งขายให้ผู้อนุมัติแล้ว'))
        : t('sales.edit.toast.saved', 'แก้ไขคำสั่งขายแล้ว'))
      onSaved(res)
      onClose()
    } catch (err: any) {
      toast.error(err?.response?.data?.message || err?.message || t('sales.edit.toast.failed', 'แก้ไขคำสั่งขายไม่สำเร็จ'))
    } finally {
      setSaving(false)
    }
  }

  const inCls = 'phopy-input w-full text-right'

  return (
    <DocModal
      wide
      title={t('sales.edit.title', 'แก้ไขรายการสินค้า (คำสั่งขายที่ยืนยันแล้ว)')}
      onClose={onClose}
      footer={<DocFooter
        left={<button type="button" onClick={onClose} className={btnClose}>{t('common.close', 'ปิด')}</button>}
        right={step === 1
          ? <button type="button" onClick={next} className={btnPrimary}>{t('sales.edit.next', 'ตรวจสอบการเปลี่ยนแปลง')}</button>
          : <>
              <button type="button" onClick={() => setStep(1)} disabled={saving} className={btnSecondary}>{t('sales.edit.back', 'กลับไปแก้ไข')}</button>
              <button type="button" onClick={submit} disabled={saving || (direction === 'UP' && !canEditUp)} className={btnPrimary}>
                {saving ? t('common.saving', 'กำลังบันทึก...')
                  : direction === 'DOWN' ? t('sales.edit.submitApproval', 'ส่งขออนุมัติ') : t('sales.edit.submit', 'ยืนยันแก้ไข')}
              </button>
            </>}
      />}
    >
      <DocBand icon={Pencil} number={detail?.so_number || '-'} party={detail?.customer_name} />

      {step === 1 ? (
        <>
          <DocSection title={t('sales.edit.items', 'รายการสินค้า')}>
            <div className="rounded-xl border border-[var(--border)] divide-y divide-[var(--border)]/60">
              {lines.map((l, i) => (
                <div key={l.id ?? `n${i}`} className="p-3 space-y-2">
                  <div className="flex items-start justify-between gap-2">
                    <p className="text-sm font-medium text-[var(--fg-1)] break-words min-w-0">
                      {l.productName}
                      {!l.id && <span className="ml-2 text-[11px] px-1.5 py-0.5 rounded bg-[var(--success)]/20 text-success">{t('sales.edit.newLine', 'เพิ่มใหม่')}</span>}
                    </p>
                    <button type="button" onClick={() => setLines(ls => ls.filter((_, j) => j !== i))}
                      aria-label={t('sales.edit.removeLine', 'ลบรายการ')}
                      className="p-2 -m-1 rounded-lg text-danger hover:bg-[var(--danger-soft)] shrink-0">
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                  <div className="grid grid-cols-3 gap-2">
                    <label className="text-[11px] text-[var(--fg-4)]">{t('sales.edit.qty', 'จำนวน')} ({l.unit || '-'})
                      <input type="number" min="0" step="any" inputMode="decimal" value={l.quantity} onChange={e => setLine(i, { quantity: e.target.value })} className={inCls} />
                    </label>
                    <label className="text-[11px] text-[var(--fg-4)]">{t('sales.edit.price', 'ราคา/หน่วย')}
                      <input type="number" min="0" step="0.01" inputMode="decimal" value={l.unitPrice} onChange={e => setLine(i, { unitPrice: e.target.value })} className={inCls} />
                    </label>
                    <label className="text-[11px] text-[var(--fg-4)]">{t('sales.edit.discount', 'ส่วนลด %')}
                      <input type="number" min="0" max="100" step="0.01" inputMode="decimal" value={l.discountPercent} onChange={e => setLine(i, { discountPercent: e.target.value })} className={inCls} />
                    </label>
                  </div>
                </div>
              ))}
              {lines.length === 0 && <p className="p-4 text-center text-xs text-[var(--fg-4)]">{t('sales.edit.noLines', 'ไม่มีรายการ')}</p>}
            </div>
            <div className="flex items-center gap-2">
              <Plus className="w-4 h-4 text-[var(--fg-3)] shrink-0" />
              <SearchableDropdown
                value={pick}
                onChange={addProduct}
                options={products.map(p => ({ id: p.id, label: `${p.code} · ${p.name}`, searchText: `${p.code} ${p.name}` }))}
                placeholder={t('sales.edit.addProduct', 'เพิ่มสินค้า...')}
                className="w-full"
                clearable={false}
              />
            </div>
          </DocSection>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <label className="block text-xs text-[var(--fg-3)] mb-1">{t('sales.edit.deliveryDate', 'กำหนดส่ง')}</label>
              <input type="date" value={deliveryDate} onChange={e => setDeliveryDate(e.target.value)} className="phopy-input w-full" />
            </div>
            <div className="flex items-end justify-between text-sm gap-2">
              <span className="text-[var(--fg-3)]">{t('sales.edit.newTotal', 'ยอดรวมใหม่')}</span>
              <span className="font-bold tabular-nums text-[var(--fg-1)]">{baht(newTotal)} <span className="text-xs font-normal text-[var(--fg-4)]">({t('sales.edit.was', 'เดิม')} {baht(oldTotal)})</span></span>
            </div>
          </div>

          <div>
            <label className="block text-xs text-[var(--fg-3)] mb-1">{t('sales.edit.reason', 'เหตุผลการแก้ไข')} *</label>
            <textarea rows={2} value={reason} onChange={e => setReason(e.target.value)} className="phopy-input w-full resize-none"
              placeholder={t('sales.edit.reasonPh', 'เช่น ลูกค้าเปลี่ยนขนาดที่นอน')} />
          </div>
        </>
      ) : (
        <>
          <SalesOrderCompare soNumber={detail?.so_number} before={{ header: detail, items: detail?.items || [] }} update={payload} />

          <DocSection title={t('sales.edit.effects', 'ผลที่ตามมา')}>
            <div className="rounded-xl border border-[var(--border)] p-3 space-y-3 text-sm">
              <div>
                <p className="text-xs font-semibold text-[var(--fg-3)] mb-1">{t('sales.edit.effectReserve', 'การจองสต็อก')}</p>
                {reservation.length === 0
                  ? <p className="text-xs text-[var(--fg-4)]">{t('sales.edit.noReserveChange', 'ไม่เปลี่ยน')}</p>
                  : <ul className="text-xs text-[var(--fg-1)] space-y-0.5">
                      {reservation.map((r, i) => (
                        <li key={i}>{r.name}: {r.delta > 0 ? t('sales.edit.reserveMore', 'จองเพิ่ม') : t('sales.edit.reserveRelease', 'ปล่อยจอง')} {qtyFmt(Math.abs(r.delta))} {r.unit}</li>
                      ))}
                    </ul>}
                {reservation.some(r => r.delta > 0) && (
                  <p className="text-[11px] text-[var(--fg-4)] mt-1">{t('sales.edit.noStockBlock', 'ระบบไม่บล็อกแม้สต็อกไม่พอ — ถ้าขาด จะแนะนำให้สั่งผลิตหลังบันทึก')}</p>
                )}
              </div>
              {advance > 0 && (
                <div className="border-t border-[var(--border)]/60 pt-2">
                  <p className="text-xs font-semibold text-[var(--fg-3)] mb-1">{t('sales.edit.effectAdvance', 'เงินรับล่วงหน้า')} {baht(advance)}</p>
                  {excessAmt > 0
                    ? <p className="text-xs text-danger">{t('sales.edit.advanceExcess', { defaultValue: 'ยอดใหม่ต่ำกว่ามัดจำ เกินอยู่ {{amount}}', amount: baht(excessAmt) })}</p>
                    : <p className="text-xs text-[var(--fg-1)]">{t('sales.edit.advanceShort', { defaultValue: 'ยังค้างรับอีก {{amount}}', amount: baht(shortfallAmt) })}</p>}
                </div>
              )}
            </div>
          </DocSection>

          {excessAmt > 0 && <ExcessAdvanceSettlementFields excessAmount={excessAmt} value={excess} onChange={setExcess} />}

          {direction === 'DOWN' && (
            <p className="flex items-start gap-2 text-xs rounded-xl bg-[var(--warning)]/10 border border-warning/40 p-3 text-[var(--fg-1)]">
              <Info className="w-4 h-4 shrink-0 mt-0.5" />{t('sales.edit.goesApproval', 'ยอดลดลง — คำขอนี้จะถูกส่งให้ผู้อนุมัติ และยังไม่เปลี่ยนจนกว่าจะอนุมัติ')}
            </p>
          )}
          {direction !== 'DOWN' && (
            <p className={`flex items-start gap-2 text-xs rounded-xl p-3 border ${canEditUp ? 'bg-[var(--surface-2)] border-[var(--border)] text-[var(--fg-3)]' : 'bg-[var(--danger-soft)] border-danger/30 text-danger'}`}>
              {canEditUp ? <Info className="w-4 h-4 shrink-0 mt-0.5" /> : <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />}
              {canEditUp
                ? t('sales.edit.directEdit', 'ยอดไม่ลด — แก้ไขทันที (ผู้จัดการขึ้นไป)')
                : t('sales.edit.needManager', 'เฉพาะผู้จัดการหรือผู้ดูแลระบบเท่านั้นที่แก้ไขเพิ่มยอดได้โดยตรง')}
            </p>
          )}
        </>
      )}
    </DocModal>
  )
}

export default ConfirmedSOEditModal
