import { useTranslation } from 'react-i18next'
import { calcVat, sumLines } from '../../utils/vat'

// ═══════════════════════════════════════════════════════════════
// คำสั่งขายที่ยืนยันแล้วในโหมดเทียบ ก่อน/หลังแก้ไข (ใช้ทั้งในกล่องอนุมัติและขั้น 2 ของ ConfirmedSOEditModal)
//   before = { header, items } แถวดิบจาก DB (snake_case) — เหมือน sales_order_edit_logs.before
//   update = ConfirmedSOEditPayload (camelCase) — ที่ผู้แก้ส่งมา
// ═══════════════════════════════════════════════════════════════

export interface SOLine {
  key: string
  name: string
  unit: string
  qty: number
  price: number
  disc: number
  total: number
}

export type SORowKind = 'added' | 'removed' | 'changed' | 'same'
export interface SOLineRow { kind: SORowKind; o?: SOLine; n?: SOLine }

const num = (v: any) => { const x = Number(v); return Number.isFinite(x) ? x : 0 }
const str = (v: any) => (v === undefined || v === null ? '' : String(v))
const r2 = (x: number) => Math.round(x * 100) / 100

/** แปลงแถวรายการ (ดิบจาก DB หรือ payload) ให้เป็นรูปเดียวกัน — จับคู่ด้วย id → stockItemId → ชื่อ */
export function soLineOf(raw: any): SOLine {
  const qty = num(raw?.quantity)
  const price = num(raw?.unit_price ?? raw?.unitPrice)
  const disc = num(raw?.discount_percent ?? raw?.discountPercent)
  const name = str(raw?.product_name ?? raw?.productName ?? raw?.description) || '—'
  return {
    key: str(raw?.id) || str(raw?.stock_item_id ?? raw?.stockItemId) || name,
    name,
    unit: str(raw?.unit),
    qty,
    price,
    disc,
    total: r2(qty * price * (1 - disc / 100)),
  }
}

/** จับคู่รายการเก่า-ใหม่ — ใช้ซ้ำใน ConfirmedSOEditModal */
export function diffSOLines(oldItems: any[], newItems: any[]): SOLineRow[] {
  const olds = (oldItems || []).map(soLineOf)
  const news = (newItems || []).map(soLineOf)
  // ponytail: key ซ้ำ (สินค้าเดียวกันหลายแถวที่ไม่มี id) จับคู่แบบ key→แถวสุดท้าย; ถ้าเจอบ่อยค่อยจับคู่ตามลำดับ
  const oldBy = new Map(olds.map(l => [l.key, l]))
  const newBy = new Map(news.map(l => [l.key, l]))
  const rows: SOLineRow[] = []
  for (const n of news) {
    const o = oldBy.get(n.key)
    if (!o) rows.push({ kind: 'added', n })
    else rows.push({ kind: (o.qty !== n.qty || o.price !== n.price || o.disc !== n.disc) ? 'changed' : 'same', o, n })
  }
  for (const o of olds) if (!newBy.has(o.key)) rows.push({ kind: 'removed', o })
  return rows
}

/** ยอดรวมใบ — ใช้ตัวคำนวณ VAT กลางตัวเดียวกับที่ระบบบันทึก */
export function soTotalOf(items: any[], h: { taxRate?: any; vatInclusive?: any; discountAmount?: any; extraChargeAmount?: any }): number {
  const lines = (items || []).map(i => ({ quantity: num(i?.quantity), unitPrice: num(i?.unit_price ?? i?.unitPrice), discountPercent: num(i?.discount_percent ?? i?.discountPercent) }))
  return calcVat(sumLines(lines), {
    rate: num(h.taxRate), inclusive: !!Number(h.vatInclusive), discountAmount: num(h.discountAmount), extraCharge: num(h.extraChargeAmount),
  }).totalAmount
}

const fmtQty = (n: number) => n.toLocaleString('th-TH', { maximumFractionDigits: 4 })
const fmtBaht = (n: number) => n.toLocaleString('th-TH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })

function Changed({ from, to }: { from: string; to: string }) {
  return (
    <span className="inline-flex flex-wrap items-baseline gap-1.5 rounded px-1.5 py-0.5 bg-[var(--warning)]/12">
      <span className="text-[var(--fg-4)] line-through">{from}</span>
      <span className="text-[var(--fg-4)]">→</span>
      <span className="font-bold text-[var(--fg-1)]">{to}</span>
    </span>
  )
}

const ROW_TONE: Record<SORowKind, string> = {
  added: 'bg-[var(--success)]/8',
  removed: 'bg-[var(--danger)]/8 text-[var(--fg-4)] line-through',
  changed: 'bg-[var(--warning)]/8',
  same: '',
}

export default function SalesOrderCompare({ soNumber, before, update }: { soNumber?: string; before: any; update: any }) {
  const { t } = useTranslation()
  const h = before?.header || {}
  const rows = diffSOLines(before?.items || [], update?.items || [])

  const oldTotal = h.total_amount !== undefined && h.total_amount !== null
    ? num(h.total_amount)
    : soTotalOf(before?.items || [], { taxRate: h.tax_rate, vatInclusive: h.vat_inclusive, discountAmount: h.discount_amount, extraChargeAmount: h.extra_charge_amount })
  // ฟิลด์หัวบิลที่ payload ไม่ได้ส่งมา = ไม่เปลี่ยน
  const nextTotal = soTotalOf(update?.items || [], {
    taxRate: update?.taxRate ?? h.tax_rate,
    vatInclusive: update?.vatInclusive ?? h.vat_inclusive,
    discountAmount: update?.discountAmount ?? h.discount_amount,
    extraChargeAmount: update?.extraChargeAmount ?? h.extra_charge_amount,
  })
  const diffTotal = r2(nextTotal - oldTotal)
  const lineChanges = rows.filter(r => r.kind !== 'same').length
  const dateChanged = update?.deliveryDate !== undefined && str(update.deliveryDate) !== str(h.delivery_date).slice(0, 10)
  const changeCount = lineChanges + (dateChanged ? 1 : 0) + (Math.abs(diffTotal) >= 0.01 && lineChanges === 0 ? 1 : 0)

  if (changeCount === 0) {
    return (
      <div className="border border-[var(--border)] rounded-xl p-4 text-sm text-[var(--fg-3)] text-center">
        {t('sales.compare.noChange', 'ไม่พบความแตกต่างจากเอกสารเดิม')}
      </div>
    )
  }

  return (
    <div className="border border-[var(--border)] rounded-xl overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 bg-[var(--warning)]/10 border-b border-[var(--border)]">
        <span className="text-sm font-semibold text-[var(--fg-1)]">
          {t('sales.compare.changeCount', { defaultValue: 'มี {{count}} จุดที่เปลี่ยน', count: changeCount })}
        </span>
        {Math.abs(diffTotal) >= 0.01 && (
          <span className={`text-sm font-bold ${diffTotal > 0 ? 'text-[var(--danger)]' : 'text-success'}`}>
            {t('sales.compare.totalDiff', 'ยอดรวม')} {diffTotal > 0 ? '+' : '−'}฿{fmtBaht(Math.abs(diffTotal))}
          </span>
        )}
      </div>

      <div className="p-4 space-y-4 bg-[var(--surface-2)]/30">
        <div className="text-center">
          <p className="text-base font-bold text-[var(--fg-1)]">{t('sales.compare.title', 'คำสั่งขาย')}</p>
          {soNumber && <p className="text-sm text-[var(--fg-3)]">{soNumber}</p>}
        </div>

        {dateChanged && (
          <div className="text-sm flex gap-2 items-baseline flex-wrap">
            <span className="text-[var(--fg-3)]">{t('sales.compare.deliveryDate', 'กำหนดส่ง')}</span>
            <Changed from={str(h.delivery_date).slice(0, 10) || '—'} to={str(update.deliveryDate).slice(0, 10) || '—'} />
          </div>
        )}

        <div className="overflow-x-auto -mx-4 px-4">
          <table className="w-full text-sm min-w-[30rem]">
            <thead>
              <tr className="text-xs text-[var(--fg-3)] border-b border-[var(--border)]">
                <th className="text-left font-medium py-1.5">{t('sales.compare.item', 'รายการ')}</th>
                <th className="text-right font-medium py-1.5 w-28">{t('sales.compare.qty', 'จำนวน')}</th>
                <th className="text-right font-medium py-1.5 w-28">{t('sales.compare.price', 'ราคา/หน่วย')}</th>
                <th className="text-right font-medium py-1.5 w-28">{t('sales.compare.amount', 'รวม')}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r, i) => {
                const l = r.n || r.o!
                return (
                  <tr key={i} className={`border-b border-[var(--border)]/60 ${ROW_TONE[r.kind]}`}>
                    <td className="py-1.5 pr-2 text-[var(--fg-1)]">
                      {l.name}
                      {r.kind === 'added' && <span className="ml-2 text-[11px] px-1.5 py-0.5 rounded bg-[var(--success)]/20 text-success no-underline">{t('sales.compare.added', 'เพิ่มใหม่')}</span>}
                      {r.kind === 'removed' && <span className="ml-2 text-[11px] px-1.5 py-0.5 rounded bg-[var(--danger)]/20 text-[var(--danger)] no-underline">{t('sales.compare.removed', 'ลบออก')}</span>}
                    </td>
                    <td className="py-1.5 text-right tabular-nums">
                      {r.kind === 'changed' && r.o!.qty !== r.n!.qty
                        ? <Changed from={fmtQty(r.o!.qty)} to={fmtQty(r.n!.qty)} />
                        : <>{fmtQty(l.qty)} <span className="text-[var(--fg-4)]">{l.unit}</span></>}
                    </td>
                    <td className="py-1.5 text-right tabular-nums">
                      {r.kind === 'changed' && r.o!.price !== r.n!.price
                        ? <Changed from={fmtBaht(r.o!.price)} to={fmtBaht(r.n!.price)} />
                        : fmtBaht(l.price)}
                    </td>
                    <td className="py-1.5 text-right tabular-nums text-[var(--fg-1)]">{fmtBaht(l.total)}</td>
                  </tr>
                )
              })}
            </tbody>
            <tfoot>
              <tr className="border-t border-[var(--border)]">
                <td colSpan={3} className="py-2 text-right font-semibold text-[var(--fg-1)]">{t('sales.compare.grandTotal', 'ยอดรวมทั้งสิ้น')}</td>
                <td className="py-2 text-right tabular-nums font-bold text-[var(--fg-1)]">
                  {Math.abs(diffTotal) >= 0.01
                    ? <Changed from={fmtBaht(oldTotal)} to={fmtBaht(nextTotal)} />
                    : fmtBaht(nextTotal)}
                </td>
              </tr>
            </tfoot>
          </table>
        </div>

        {update?.reason && (
          <div className="text-sm">
            <p className="text-[var(--fg-3)] text-xs mb-1">{t('sales.compare.reason', 'เหตุผลการแก้ไข')}</p>
            <p className="text-[var(--fg-1)]">{update.reason}</p>
          </div>
        )}
      </div>
    </div>
  )
}
