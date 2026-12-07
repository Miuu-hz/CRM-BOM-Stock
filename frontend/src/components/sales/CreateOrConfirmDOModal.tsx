import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Truck, AlertTriangle } from 'lucide-react'
import toast from 'react-hot-toast'
import salesService from '../../services/sales.service'
import { DocModal, DocBand, DocSection, DocFooter, btnPrimary, btnClose } from '../common/DocModal'
import { todayBangkokStr } from './BuybackModal'
import { calcVat, sumLines } from '../../utils/vat'
import type {
  ConfirmDOPayload, ConfirmDOResult, CreateDOPayload, DOStockShortageItem,
} from '../../types/salesPhase2'

const r2 = (n: number) => Math.round((Number(n) || 0) * 100) / 100
const baht = (n: number) => `฿${r2(n).toLocaleString('th-TH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`
const qtyFmt = (n: number) => (Number(n) || 0).toLocaleString('th-TH', { maximumFractionDigits: 4 })

/** api = ฟังก์ชันที่ T8 ต่อให้
 *  createDeliveryOrder  → POST /sales/sales-orders/:id/delivery-orders
 *  confirmDeliveryOrder → POST /sales/delivery-orders/:id/confirm */
export interface DeliveryOrderApi {
  createDeliveryOrder: (salesOrderId: string, payload: CreateDOPayload) => Promise<any>
  confirmDeliveryOrder: (deliveryOrderId: string, payload: ConfirmDOPayload) => Promise<ConfirmDOResult>
}

interface Line {
  key: string          // sales_order_item_id (create) หรือ delivery_order_item id (confirm)
  soItemId?: string
  doItemId?: string
  name: string
  unit: string
  max: number          // create = ค้างส่ง · confirm = จำนวนในใบส่งของ
  price: number
  disc: number
}

/** สรุปข้อผิดพลาดจาก axios หรือ SalesPhase2Error ให้เป็นรูปเดียว */
function errInfo(err: any): { code?: string; message?: string; shortages?: DOStockShortageItem[] } {
  const d = err?.response?.data
  if (d) return { code: d.code, message: d.message, shortages: d.shortages }
  return { code: err?.code, message: err?.message, shortages: err?.details?.shortages }
}

export function CreateOrConfirmDOModal({ mode, salesOrder, deliveryOrder, onClose, onCompleted, api }: {
  mode: 'create' | 'confirm'
  salesOrder?: any
  deliveryOrder?: any
  onClose: () => void
  onCompleted: (res: ConfirmDOResult) => void
  api: DeliveryOrderApi
}) {
  const { t } = useTranslation()
  const isConfirm = mode === 'confirm'

  const lines: Line[] = useMemo(() => {
    if (isConfirm) {
      const soItems: any[] = salesOrder?.items || []
      return (deliveryOrder?.items || []).map((di: any) => {
        const so = soItems.find(s => s.id === di.sales_order_item_id)
        return {
          key: di.id, doItemId: di.id, soItemId: di.sales_order_item_id,
          name: di.product_name || so?.product_name || '-', unit: di.unit || so?.unit || '',
          max: Number(di.quantity) || 0, price: Number(so?.unit_price) || 0, disc: Number(so?.discount_percent) || 0,
        }
      })
    }
    return (salesOrder?.items || [])
      .map((it: any) => ({
        key: it.id, soItemId: it.id, name: it.product_name || '-', unit: it.unit || '',
        max: Math.max(0, r2((Number(it.quantity) || 0) - (Number(it.delivered_qty) || 0))),
        price: Number(it.unit_price) || 0, disc: Number(it.discount_percent) || 0,
      }))
      .filter((l: Line) => l.max > 0)
  }, [isConfirm, salesOrder, deliveryOrder])

  const [qty, setQty] = useState<Record<string, string>>(() => Object.fromEntries(lines.map(l => [l.key, String(l.max)])))
  const [date, setDate] = useState(String(deliveryOrder?.delivery_date || '').slice(0, 10) || todayBangkokStr())
  const [driver, setDriver] = useState(deliveryOrder?.driver_name || '')
  const [plate, setPlate] = useState(deliveryOrder?.vehicle_plate || '')
  const [notes, setNotes] = useState('')
  const [autoConfirm, setAutoConfirm] = useState(false)
  const [backorder, setBackorder] = useState(true)
  const [saving, setSaving] = useState(false)
  const [shortages, setShortages] = useState<DOStockShortageItem[]>([])
  const [producing, setProducing] = useState(false)
  const soId = salesOrder?.id || deliveryOrder?.sales_order_id

  // ของไม่พอส่ง → สั่งผลิตส่วนที่ขาดของ SO นี้ (WO ผลิตเสร็จทันที ของเข้าคลัง) แล้วกดยืนยันส่งของอีกครั้ง
  const produce = async () => {
    if (!soId) return
    setProducing(true)
    try {
      const r = await salesService.produceShortfall(soId)
      const wos = (r?.workOrders || []).map((w: any) => w.wo_number).join(', ')
      toast.success(wos ? `ผลิตเสร็จแล้ว ${wos} — กดยืนยันส่งของอีกครั้ง` : 'ไม่มีรายการที่ต้องผลิตเพิ่ม — ลองยืนยันอีกครั้ง')
      setShortages([])
    } catch (err: any) {
      toast.error(errInfo(err).message || 'สั่งผลิตไม่สำเร็จ')
    } finally {
      setProducing(false)
    }
  }

  const q = (l: Line) => Math.min(l.max, Math.max(0, Number(qty[l.key]) || 0))
  const picked = lines.filter(l => q(l) > 0)
  const reduced = isConfirm && picked.some(l => q(l) < l.max - 1e-9)
  const willConfirm = isConfirm || autoConfirm
  const legacy = Number(salesOrder?.legacy_stock_deducted) === 1

  // ประมาณการใบแจ้งหนี้ที่จะออก — ใช้ราคาจากคำสั่งขาย + VAT ตามอัตราของ SO
  // ponytail: ไม่ทอนส่วนลด/ค่าส่งท้ายบิลตามสัดส่วน และไม่เรียก FIFO มัดจำจริง (หลังบ้านคิดตอนยืนยัน) — ตัวเลขจริงอยู่ในใบที่ออก
  const est = useMemo(() => {
    const sub = sumLines(picked.map(l => ({ quantity: q(l), unitPrice: l.price, discountPercent: l.disc })))
    const v = calcVat(sub, { rate: Number(salesOrder?.tax_rate) || 0, inclusive: !!Number(salesOrder?.vat_inclusive) })
    const advLeft = Math.max(0, r2((Number(salesOrder?.advance_received_amount) || 0) - (Number(salesOrder?.advance_applied_amount) || 0)))
    const advance = r2(Math.min(advLeft, v.totalAmount))
    return { total: v.totalAmount, advance, balance: r2(v.totalAmount - advance) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [qty, lines, salesOrder])

  const submit = async () => {
    if (picked.length === 0) {
      toast.error(t('sales.do.err.empty', 'กรุณาระบุจำนวนสินค้าที่ต้องการส่งอย่างน้อย 1 รายการ'))
      return
    }
    setSaving(true)
    setShortages([])
    try {
      let res: any
      if (isConfirm) {
        res = await api.confirmDeliveryOrder(deliveryOrder.id, {
          deliveryDate: date, driverName: driver || undefined, vehiclePlate: plate || undefined, notes: notes || undefined,
          createBackorder: reduced ? backorder : undefined,
          items: lines.map(l => ({ deliveryOrderItemId: l.doItemId, salesOrderItemId: l.soItemId, quantity: q(l) })),
        })
      } else {
        res = await api.createDeliveryOrder(salesOrder.id, {
          deliveryDate: date, driverName: driver || undefined, vehiclePlate: plate || undefined, notes: notes || undefined,
          autoConfirm,
          items: picked.map(l => ({ salesOrderItemId: l.soItemId!, quantity: q(l) })),
        })
      }
      toast.success(willConfirm
        ? t('sales.do.toast.confirmed', 'ยืนยันส่งของแล้ว')
        : t('sales.do.toast.created', 'ออกใบส่งของแล้ว'))
      onCompleted({
        deliveryOrder: res?.deliveryOrder ?? res,
        invoice: res?.invoice ?? null,
        advanceAppliedAmount: res?.advanceAppliedAmount ?? 0,
        alreadyInvoicedLegacy: res?.alreadyInvoicedLegacy,
      })
      onClose()
    } catch (err: any) {
      const e = errInfo(err)
      if (e.code === 'DO_STOCK_SHORT') setShortages(e.shortages || [])
      toast.error(e.message || t('sales.do.toast.failed', 'ดำเนินการใบส่งของไม่สำเร็จ'))
    } finally {
      setSaving(false)
    }
  }

  const title = isConfirm ? t('sales.do.confirmTitle', 'ยืนยันส่งของ') : t('sales.do.createTitle', 'ออกใบส่งของ')
  const number = isConfirm ? (deliveryOrder?.do_number || '-') : (salesOrder?.so_number || '-')

  return (
    <DocModal
      title={title}
      onClose={onClose}
      footer={<DocFooter
        left={<button type="button" onClick={onClose} className={btnClose}>{t('common.close', 'ปิด')}</button>}
        right={<button type="button" onClick={submit} disabled={saving || picked.length === 0} className={btnPrimary}>
          <Truck className="w-4 h-4" />
          {saving ? t('common.saving', 'กำลังบันทึก...') : willConfirm ? t('sales.do.submitConfirm', 'ยืนยันส่งของ') : t('sales.do.submitCreate', 'ออกใบส่งของ')}
        </button>}
      />}
    >
      <DocBand icon={Truck} number={number} party={salesOrder?.customer_name || deliveryOrder?.customer_name} />

      {shortages.length > 0 && (
        <div role="alert" className="rounded-xl border border-danger/40 bg-[var(--danger-soft)] p-3 space-y-2">
          <p className="flex items-center gap-2 text-sm font-semibold text-danger">
            <AlertTriangle className="w-4 h-4 shrink-0" />{t('sales.do.stockShort', 'สต็อกคงเหลือจริงในคลังไม่พอส่งของ')}
          </p>
          <ul className="space-y-1 text-xs text-[var(--fg-1)]">
            {shortages.map(s => (
              <li key={s.stockItemId} className="break-words">
                {s.itemName}{s.sku ? ` (${s.sku})` : ''} — {t('sales.do.need', 'ต้องการ')} {qtyFmt(s.needBaseQty)} {s.baseUnit},
                {' '}{t('sales.do.onHand', 'มีในคลัง')} {qtyFmt(s.onHandQty)} {s.baseUnit},
                {' '}<span className="text-danger font-semibold">{t('sales.do.short', 'ขาด')} {qtyFmt(s.shortQty)} {s.baseUnit}</span>
              </li>
            ))}
          </ul>
          {soId && (
            <button type="button" onClick={produce} disabled={producing}
              className="px-3 py-1.5 rounded-lg bg-phopy-indigo text-white text-xs font-semibold hover:bg-phopy-indigo/80 disabled:opacity-50">
              {producing ? 'กำลังสั่งผลิต…' : t('sales.shortfall.produceBtn', 'สั่งผลิตส่วนที่ขาด')}
            </button>
          )}
        </div>
      )}

      <DocSection title={t('sales.do.lines', 'จำนวนที่ส่งครั้งนี้')}>
        {lines.length === 0 ? (
          <p className="text-xs text-[var(--fg-4)] py-4 text-center">{t('sales.do.noRemaining', 'ไม่มีรายการค้างส่ง')}</p>
        ) : (
          <div className="rounded-xl border border-[var(--border)] divide-y divide-[var(--border)]/60">
            {lines.map(l => (
              <div key={l.key} className="p-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                <div className="min-w-0">
                  <p className="text-sm font-medium text-[var(--fg-1)] break-words">{l.name}</p>
                  <p className="text-[11px] text-[var(--fg-4)]">
                    {isConfirm ? t('sales.do.inDo', 'ในใบส่งของ') : t('sales.do.remaining', 'ค้างส่ง')} {qtyFmt(l.max)} {l.unit}
                  </p>
                </div>
                <div className="flex items-center gap-2 shrink-0">
                  <input type="number" min="0" max={l.max} step="any" inputMode="decimal"
                    aria-label={l.name}
                    value={qty[l.key] ?? ''}
                    onChange={e => setQty(p => ({ ...p, [l.key]: e.target.value }))}
                    onBlur={() => setQty(p => ({ ...p, [l.key]: String(q(l)) }))}
                    className="phopy-input w-28 text-right" />
                  <span className="text-xs text-[var(--fg-3)] w-12 truncate">{l.unit}</span>
                </div>
              </div>
            ))}
          </div>
        )}
      </DocSection>

      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <div>
          <label className="block text-xs text-[var(--fg-3)] mb-1">{t('sales.do.date', 'วันที่ส่งของ')}</label>
          <input type="date" value={date} onChange={e => setDate(e.target.value)} className="phopy-input w-full" />
        </div>
        <div>
          <label className="block text-xs text-[var(--fg-3)] mb-1">{t('sales.do.driver', 'คนขับ')}</label>
          <input type="text" value={driver} onChange={e => setDriver(e.target.value)} className="phopy-input w-full" />
        </div>
        <div>
          <label className="block text-xs text-[var(--fg-3)] mb-1">{t('sales.do.plate', 'ทะเบียนรถ')}</label>
          <input type="text" value={plate} onChange={e => setPlate(e.target.value)} className="phopy-input w-full" />
        </div>
      </div>
      <div>
        <label className="block text-xs text-[var(--fg-3)] mb-1">{t('sales.do.notes', 'หมายเหตุ')}</label>
        <input type="text" value={notes} onChange={e => setNotes(e.target.value)} className="phopy-input w-full" />
      </div>

      {!isConfirm && (
        <label className="flex items-start gap-2 text-sm cursor-pointer">
          <input type="checkbox" className="mt-1" checked={autoConfirm} onChange={e => setAutoConfirm(e.target.checked)} />
          <span>
            <span className="font-medium text-[var(--fg-1)]">{t('sales.do.autoConfirm', 'ออกและยืนยันส่งของทันที')}</span>
            <span className="block text-xs text-[var(--fg-3)]">{t('sales.do.autoConfirmHint', 'ตัดสต็อกและออกใบแจ้งหนี้ทันที ถ้าไม่ติ๊ก จะตัดตอนกดยืนยันภายหลัง')}</span>
          </span>
        </label>
      )}

      {reduced && (
        <label className="flex items-start gap-2 text-sm cursor-pointer">
          <input type="checkbox" className="mt-1" checked={backorder} onChange={e => setBackorder(e.target.checked)} />
          <span className="text-[var(--fg-1)]">{t('sales.do.backorder', 'ส่วนที่ไม่ได้ส่งให้ค้างส่งไว้ (ออกใบส่งของค้างส่ง)')}</span>
        </label>
      )}

      {/* สรุปก่อนยืนยัน: ตัดสต็อกอะไร / ใบแจ้งหนี้ที่จะออก / มัดจำที่หัก */}
      <DocSection title={t('sales.do.summary', 'สรุปก่อนยืนยัน')}>
        {!willConfirm ? (
          <p className="text-xs text-[var(--fg-3)] rounded-xl border border-[var(--border)] p-3">
            {t('sales.do.notYet', 'ใบส่งของนี้ยังไม่ตัดสต็อกและยังไม่ออกใบแจ้งหนี้ จะทำเมื่อกดยืนยันส่งของ')}
          </p>
        ) : (
          <div className="rounded-xl border border-[var(--border)] p-3 space-y-3 text-sm">
            <div>
              <p className="text-xs font-semibold text-[var(--fg-3)] mb-1">{t('sales.do.sumStock', 'สต็อกที่จะตัด')}</p>
              {legacy
                ? <p className="text-xs text-[var(--fg-3)]">{t('sales.do.legacy', 'คำสั่งขายเก่า ตัดสต็อกไปแล้ว จะไม่ตัดซ้ำ')}</p>
                : picked.length === 0
                  ? <p className="text-xs text-[var(--fg-4)]">-</p>
                  : <ul className="text-xs text-[var(--fg-1)] space-y-0.5">{picked.map(l => <li key={l.key}>{l.name}: −{qtyFmt(q(l))} {l.unit}</li>)}</ul>}
            </div>
            <dl className="space-y-1 border-t border-[var(--border)]/60 pt-2">
              <div className="flex justify-between gap-2"><dt className="text-[var(--fg-3)]">{t('sales.do.sumInvoice', 'ใบแจ้งหนี้ที่จะออก (ประมาณการ)')}</dt><dd className="tabular-nums">{baht(est.total)}</dd></div>
              <div className="flex justify-between gap-2"><dt className="text-[var(--fg-3)]">{t('sales.do.sumAdvance', 'หักเงินรับล่วงหน้า')}</dt><dd className="tabular-nums">−{baht(est.advance)}</dd></div>
              <div className="flex justify-between gap-2 font-bold text-[var(--fg-1)]"><dt>{t('sales.do.sumBalance', 'คงเหลือต้องเก็บเงิน')}</dt><dd className="tabular-nums">{baht(est.balance)}</dd></div>
            </dl>
          </div>
        )}
      </DocSection>
    </DocModal>
  )
}

export default CreateOrConfirmDOModal
