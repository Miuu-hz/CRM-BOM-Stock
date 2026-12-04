import db from '../db/sqlite'
import { roundQty } from '../utils/qty'
import { convertQuantityBidirectional, normalizeUnit } from './unitConversion.service'
import { availableQuantity } from './stockValue.service'
import { isServiceItem } from './stockItem.service'
import { calcVat } from '../utils/vat'
import { soStockAlreadyDeducted } from '../routes/sales/shared'
import {
  SalesPhase2Error,
  type ShortfallSummaryItem,
  type StockAvailabilityRow,
  type DraftInvoicePreview,
} from '../types/salesPhase2'

/**
 * Sales Phase 2 — จองสต็อกที่ใบสั่งขาย (docs/contracts/sales-phase2-3.md §2.1)
 *
 * จอง = sales_order_items.reserved_qty (หน่วยฐาน) ของ SO ที่ยืนยันแล้วและยังส่งไม่ครบ · ยืนยัน SO ไม่ตัดสต็อก/ไม่ลงต้นทุน
 * (ย้ายไปตอนยืนยันใบส่งของ) · available = on_hand − reserved ติดลบได้ = "ต้องผลิตเพิ่ม" · ยืนยัน SO ไม่ถูกบล็อกด้วยสต็อก
 * SO เก่า (legacy_stock_deducted = 1) ตัดสต็อกไปแล้วตามระบบเดิม → จอง 0 เสมอ
 */

/** สถานะ SO ที่ถือสต็อกจองไว้ */
export const RESERVING_STATUSES = ['CONFIRMED', 'PROCESSING', 'READY', 'PARTIAL']
const RESERVING_SQL = RESERVING_STATUSES.map(s => `'${s}'`).join(',')

const r2 = (n: unknown) => Math.round((Number(n) || 0) * 100) / 100

/**
 * จำนวนของบรรทัดแปลงเป็นหน่วยฐานของ stock_items — แปลงไม่ได้ throw 400 UNCONVERTIBLE_UNIT (ไม่เดา ไม่ใช้เลขดิบ)
 * บริการ/ไม่พบสินค้า = คืนจำนวนเดิม (ผู้เรียกข้ามบริการเองอยู่แล้ว)
 */
export function resolveLineBaseQty(tenantId: string, stockItemId: string, qty: number, unit?: string | null, lineName?: string | null): number {
  const q = Number(qty) || 0
  const item = db.prepare('SELECT name, category, base_unit, unit FROM stock_items WHERE id = ? AND tenant_id = ?').get(stockItemId, tenantId) as any
  if (!item || isServiceItem(item)) return roundQty(q)
  const baseUnit = item.base_unit || item.unit || ''
  if (q === 0 || !unit || !baseUnit || normalizeUnit(unit) === normalizeUnit(baseUnit)) return roundQty(q)
  const converted = convertQuantityBidirectional(q, unit, baseUnit, tenantId, stockItemId, lineName || item.name) // ชื่อบรรทัด SO ก่อน — ชื่อขายแบบ alias มีตัวคูณแพ็คของตัวเอง
  if (!converted) {
    throw new SalesPhase2Error(400, 'UNCONVERTIBLE_UNIT', `ไม่พบการแปลงหน่วย ${unit} → ${baseUnit} สำหรับ ${item.name}`)
  }
  return roundQty(converted.converted)
}

/** ยอดจองรวมต่อสินค้า (หน่วยฐาน) ข้าม SO ทั้งหมดของ tenant — excludeSalesOrderId = ไม่นับของ SO นั้น (ตอนคิดขาดของ SO เอง) */
export function getReservedQtyMap(tenantId: string, stockItemIds?: string[], opts: { excludeSalesOrderId?: string } = {}): Map<string, number> {
  if (stockItemIds && stockItemIds.length === 0) return new Map()
  const args: any[] = [tenantId]
  let where = ''
  if (stockItemIds) { where += ` AND soi.stock_item_id IN (${stockItemIds.map(() => '?').join(',')})`; args.push(...stockItemIds) }
  if (opts.excludeSalesOrderId) { where += ' AND so.id != ?'; args.push(opts.excludeSalesOrderId) }
  const rows = db.prepare(`
    SELECT soi.stock_item_id AS id, COALESCE(SUM(soi.reserved_qty), 0) AS q
    FROM sales_order_items soi
    JOIN sales_orders so ON so.id = soi.sales_order_id AND so.tenant_id = soi.tenant_id
    WHERE soi.tenant_id = ? AND soi.stock_item_id IS NOT NULL AND soi.reserved_qty > 0
      AND so.status IN (${RESERVING_SQL}) AND COALESCE(so.legacy_stock_deducted, 0) = 0${where}
    GROUP BY soi.stock_item_id
  `).all(...args) as any[]
  return new Map(rows.map(r => [r.id, roundQty(Number(r.q) || 0)]))
}

export function getStockAvailability(tenantId: string, stockItemId: string, opts: { excludeSalesOrderId?: string } = {}): StockAvailabilityRow {
  const item = db.prepare('SELECT * FROM stock_items WHERE id = ? AND tenant_id = ?').get(stockItemId, tenantId) as any
  if (!item) throw new SalesPhase2Error(404, 'STOCK_ITEM_NOT_FOUND', 'ไม่พบสินค้าในคลัง')
  const onHandQty = roundQty(availableQuantity(item, tenantId))
  const reservedQty = getReservedQtyMap(tenantId, [stockItemId], opts).get(stockItemId) || 0
  return {
    stockItemId, sku: item.sku, name: item.name, baseUnit: item.base_unit || item.unit || '',
    onHandQty, reservedQty, availableQty: roundQty(onHandQty - reservedQty),
  }
}

/**
 * ตั้ง reserved_qty ของทุกบรรทัดให้ตรง invariant (§2.1) แล้วคืนรายการที่ขาดของ (shortfallQty > 0)
 * เรียกซ้ำได้ไม่เพี้ยน (ตั้งค่าใหม่ ไม่บวกเพิ่ม) — ใบส่งของยืนยัน/ยกเลิกแล้วเปลี่ยน delivered_qty/สถานะ SO ให้เรียกตัวนี้ต่อ
 * shortfall ต่อ SO: onHand − จองของ SO อื่น (ไม่นับของ SO นี้) · ของ SO อื่นที่ทำให้ติดลบไปแล้วไม่ถูกนับซ้ำ (§2.1)
 */
export function syncReservationsForSO(tenantId: string, soId: string): ShortfallSummaryItem[] {
  const so = db.prepare('SELECT id, status, legacy_stock_deducted FROM sales_orders WHERE id = ? AND tenant_id = ?').get(soId, tenantId) as any
  if (!so) throw new SalesPhase2Error(404, 'SO_NOT_FOUND', 'ไม่พบคำสั่งขาย')
  const reserving = RESERVING_STATUSES.includes(so.status) && !so.legacy_stock_deducted
  const lines = db.prepare('SELECT * FROM sales_order_items WHERE sales_order_id = ? AND tenant_id = ?').all(soId, tenantId) as any[]
  const upd = db.prepare('UPDATE sales_order_items SET reserved_qty = ? WHERE id = ? AND tenant_id = ?')
  const reservedBy = new Map<string, number>()
  const items = new Map<string, any>()

  db.transaction(() => {
    for (const l of lines) {
      let reserved = 0
      if (reserving && l.stock_item_id) {
        let item = items.get(l.stock_item_id)
        if (!item) { item = db.prepare('SELECT * FROM stock_items WHERE id = ? AND tenant_id = ?').get(l.stock_item_id, tenantId); items.set(l.stock_item_id, item) }
        if (item && !isServiceItem(item)) {
          reserved = resolveLineBaseQty(tenantId, l.stock_item_id, Math.max(0, Number(l.quantity || 0) - Number(l.delivered_qty || 0)), l.unit, l.product_name)
        }
      }
      upd.run(reserved, l.id, tenantId)
      reservedBy.set(l.id, reserved)
    }
  })()

  if (!reserving) return []
  const other = getReservedQtyMap(tenantId, [...items.keys()], { excludeSalesOrderId: soId })
  const left = new Map<string, number>() // available ที่ยังเหลือให้บรรทัดถัดไปของสินค้าเดียวกันใน SO นี้
  const shortfall: ShortfallSummaryItem[] = []
  for (const l of lines) {
    const need = reservedBy.get(l.id) || 0
    const item = items.get(l.stock_item_id)
    if (!(need > 0) || !item) continue
    const onHandQty = roundQty(availableQuantity(item, tenantId))
    const otherReserved = other.get(l.stock_item_id) || 0
    const availableQty = roundQty(onHandQty - otherReserved) // ติดลบได้
    const avail = left.has(l.stock_item_id) ? left.get(l.stock_item_id)! : Math.max(0, availableQty)
    const shortfallQty = Math.max(0, roundQty(need - avail))
    left.set(l.stock_item_id, Math.max(0, roundQty(avail - need)))
    if (shortfallQty > 0) {
      shortfall.push({
        soItemId: l.id, stockItemId: l.stock_item_id, sku: item.sku, itemName: l.product_name || item.name,
        orderedQty: Number(l.quantity || 0), orderedUnit: l.unit || '', requiredBaseQty: need,
        onHandQty, reservedQty: otherReserved, availableQty, shortfallQty, baseUnit: item.base_unit || item.unit || '',
      })
    }
  }
  return shortfall
}

export function releaseReservationsForSO(tenantId: string, soId: string): void {
  db.prepare('UPDATE sales_order_items SET reserved_qty = 0 WHERE sales_order_id = ? AND tenant_id = ?').run(soId, tenantId)
}

/**
 * ยืนยัน SO = เปลี่ยนสถานะ CONFIRMED + จองสต็อกเต็มจำนวนที่ค้างส่ง — ไม่บล็อกด้วยสต็อก ไม่ตัดสต็อก ไม่ลงต้นทุน
 * รับ SO ที่ DRAFT / PENDING_APPROVAL (ผู้อนุมัติ) และที่ยืนยันแล้ว (เรียกซ้ำ = จองใหม่ให้ตรง ไม่ซ้ำ)
 * แปลงหน่วยไม่ได้ → 400 UNCONVERTIBLE_UNIT ทั้งก้อน rollback · SO ที่เคยมี OUT 'SO: x' ค้างอยู่ (ส่งของก่อนยืนยัน)
 * ถูกทำเครื่องหมาย legacy กันตัดซ้ำ
 */
export function confirmAndReserveSalesOrder(tenantId: string, soId: string, actorUserId: string): { salesOrder: any; shortfall: ShortfallSummaryItem[] } {
  let shortfall: ShortfallSummaryItem[] = []
  db.transaction(() => {
    const so = db.prepare('SELECT * FROM sales_orders WHERE id = ? AND tenant_id = ?').get(soId, tenantId) as any
    if (!so) throw new SalesPhase2Error(404, 'SO_NOT_FOUND', 'ไม่พบคำสั่งขาย')
    if (!['DRAFT', 'PENDING_APPROVAL', ...RESERVING_STATUSES].includes(so.status)) {
      throw new SalesPhase2Error(409, 'INVALID_SO_STATUS', `ยืนยันคำสั่งขายสถานะ ${so.status} ไม่ได้`)
    }
    const now = new Date().toISOString()
    if (so.status === 'DRAFT' || so.status === 'PENDING_APPROVAL') {
      db.prepare("UPDATE sales_orders SET status = 'CONFIRMED', updated_at = ? WHERE id = ? AND tenant_id = ?").run(now, soId, tenantId)
    }
    if (!so.legacy_stock_deducted && soStockAlreadyDeducted(tenantId, so.so_number)) {
      db.prepare('UPDATE sales_orders SET legacy_stock_deducted = 1 WHERE id = ? AND tenant_id = ?').run(soId, tenantId)
    }
    shortfall = syncReservationsForSO(tenantId, soId)
  })()
  void actorUserId // ponytail: ไว้ให้ log ผู้ยืนยันทีหลัง ตอนนี้ approval gate บันทึกอยู่แล้ว
  return { salesOrder: db.prepare('SELECT * FROM sales_orders WHERE id = ? AND tenant_id = ?').get(soId, tenantId), shortfall }
}

/**
 * ร่างใบแจ้งหนี้ (ไม่เก็บลงตาราง ไม่กินเลข INV) ของส่วนที่ยังไม่ออกบิล: บรรทัด quantity − invoiced_qty
 * ส่วนลด/ค่าขนส่งหัวบิล = ที่เหลือหลังหักใบแจ้งหนี้ก่อนหน้า (ร่างนี้คือส่วนสุดท้ายเสมอ) · มัดจำตัดแบบ FIFO ตามสูตร §4.2 (อ่านอย่างเดียว)
 */
export function computeDraftInvoicePreview(tenantId: string, soId: string): DraftInvoicePreview {
  const so = db.prepare('SELECT * FROM sales_orders WHERE id = ? AND tenant_id = ?').get(soId, tenantId) as any
  if (!so) throw new SalesPhase2Error(404, 'SO_NOT_FOUND', 'ไม่พบคำสั่งขาย')
  const customer = db.prepare('SELECT id, code, name, tax_id, address FROM customers WHERE id = ? AND tenant_id = ?').get(so.customer_id, tenantId) || null
  const lines = db.prepare(`
    SELECT soi.*, COALESCE(soi.product_name, si.name) AS name, si.sku AS sku
    FROM sales_order_items soi LEFT JOIN stock_items si ON si.id = soi.stock_item_id AND si.tenant_id = soi.tenant_id
    WHERE soi.sales_order_id = ? AND soi.tenant_id = ?
  `).all(soId, tenantId) as any[]

  let raw = 0
  const items = lines.map(l => {
    const qty = Math.max(0, roundQty(Number(l.quantity || 0) - Number(l.invoiced_qty || 0)))
    const total = r2(qty * Number(l.unit_price || 0) * (1 - Number(l.discount_percent || 0) / 100))
    raw += total
    return {
      salesOrderItemId: l.id, stockItemId: l.stock_item_id, productName: l.name || '', sku: l.sku || null, quantity: qty,
      deliveredQty: Number(l.delivered_qty || 0), remainingQty: Math.max(0, roundQty(Number(l.quantity || 0) - Number(l.delivered_qty || 0))),
      unit: l.unit || null, unitPrice: Number(l.unit_price || 0), discountPercent: Number(l.discount_percent || 0), totalPrice: total,
    }
  }).filter(i => i.quantity > 0)

  const prior = db.prepare(`SELECT COALESCE(SUM(discount_amount), 0) AS d, COALESCE(SUM(extra_charge_amount), 0) AS e FROM invoices
    WHERE tenant_id = ? AND sales_order_id = ? AND status != 'CANCELLED'`).get(tenantId, soId) as any
  const hasItems = items.length > 0
  const discountAmount = hasItems ? Math.max(0, r2(Number(so.discount_amount || 0) - r2(prior.d))) : 0
  const extraChargeAmount = hasItems ? Math.max(0, r2(Number(so.extra_charge_amount || 0) - r2(prior.e))) : 0
  const calc = calcVat(raw, { rate: so.tax_rate || 0, discountAmount, inclusive: so.vat_inclusive === 1, extraCharge: extraChargeAmount })

  let need = hasItems ? calc.totalAmount : 0
  let appliedGross = 0, appliedVat = 0, appliedBase = 0
  const advs = db.prepare(`SELECT * FROM advance_receipts WHERE tenant_id = ? AND sales_order_id = ? AND status IN ('ISSUED', 'PARTIAL_APPLIED')
    AND remaining_amount > 0.005 ORDER BY receipt_date ASC, created_at ASC, rowid ASC`).all(tenantId, soId) as any[]
  for (const a of advs) {
    if (need <= 0.005) break
    const takeGross = r2(Math.min(need, a.remaining_amount))
    const exhaust = Math.abs(takeGross - a.remaining_amount) < 0.005
    const takeVat = exhaust ? a.remaining_vat : (a.total_amount > 0 ? Math.min(a.remaining_vat, r2(a.tax_amount * (takeGross / a.total_amount))) : 0)
    appliedGross += takeGross; appliedVat += takeVat; appliedBase += exhaust ? a.remaining_base : r2(takeGross - takeVat)
    need = r2(need - takeGross)
  }
  appliedGross = r2(appliedGross); appliedVat = r2(appliedVat)

  return {
    isDraftPreview: true,
    previewNumber: `DRAFT-${so.so_number}`,
    salesOrderId: so.id,
    soNumber: so.so_number,
    customer,
    items,
    subtotal: hasItems ? calc.subtotal : 0,
    discountAmount,
    extraChargeAmount,
    extraChargeLabel: so.extra_charge_label || null,
    taxRate: so.tax_rate || 0,
    vatInclusive: so.vat_inclusive,
    grossTaxAmount: hasItems ? calc.taxAmount : 0,
    advanceAppliedAmount: appliedGross,
    advanceBaseAmount: r2(appliedBase),
    advanceVatAmount: appliedVat,
    taxAmount: Math.max(0, r2((hasItems ? calc.taxAmount : 0) - appliedVat)),
    totalAmount: hasItems ? calc.totalAmount : 0,
    balanceAmount: Math.max(0, r2((hasItems ? calc.totalAmount : 0) - appliedGross)),
    orderDate: so.order_date,
    deliveryDate: so.delivery_date,
    dueDate: so.due_date,
    notes: so.notes,
  }
}

/** รายการ SO สำหรับ MCP get_sales_orders — เพิ่มยอดจอง (หน่วยฐาน) + มัดจำรับแล้ว + legacy flag */
export function listSalesOrdersForMcp(tenantId: string, opts: { status?: string; limit?: number } = {}): any[] {
  const { status, limit = 20 } = opts
  const args: any[] = [tenantId]
  if (status) args.push(status)
  args.push(limit)
  return db.prepare(`
    SELECT so.id, so.so_number, so.status, so.payment_status, so.order_date, so.delivery_date,
           so.total_amount, so.notes, c.name as customer_name,
           so.advance_received_amount, so.advance_applied_amount, so.legacy_stock_deducted,
           (SELECT COUNT(*) FROM sales_order_items WHERE sales_order_id = so.id AND tenant_id = so.tenant_id) as item_count,
           (SELECT COALESCE(SUM(reserved_qty), 0) FROM sales_order_items WHERE sales_order_id = so.id AND tenant_id = so.tenant_id) as reserved_qty
    FROM sales_orders so
    LEFT JOIN customers c ON so.customer_id = c.id AND c.tenant_id = so.tenant_id
    WHERE so.tenant_id = ? ${status ? 'AND so.status = ?' : ''}
    ORDER BY so.created_at DESC
    LIMIT ?
  `).all(...args)
}
