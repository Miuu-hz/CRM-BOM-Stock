import db from '../db/sqlite'
import { generateId, formatDocumentNumber, docYear, thaiDateStr } from '../utils/id'
import { roundQty } from '../utils/qty'
import { calcVat } from '../utils/vat'
import { closedPeriodLabel } from '../routes/journal.routes'
import { createSalesJournal, soStockAlreadyDeducted, lineNetMovements, blendIssuedUnitCost, postSoCogs } from '../routes/sales/shared'
import { autoUnpackIfNeeded } from './unitConversion.service'
import { availableQuantity } from './stockValue.service'
import { isServiceItem, soldAsNote } from './stockItem.service'
import { isVatRegistered, rememberContactVatMode } from './accounting.service'
import { applyRemainingAdvancesToInvoice, recomputeSalesOrderPaymentStatus } from './advancePayment.service'
import { resolveLineBaseQty, syncReservationsForSO } from './stockReservation.service'
import {
  SalesPhase2Error,
  type ConfirmDOPayload,
  type ConfirmDOResult,
  type DOStockShortageItem,
} from '../types/salesPhase2'

/**
 * Sales Phase 2 — ยืนยันใบส่งของ (DO) = จุดเดียวที่ตัดสต็อก ลงต้นทุน และออกใบกำกับภาษี/ใบแจ้งหนี้ (docs/contracts/sales-phase2-3.md §3.2, §4)
 *
 * ยืนยัน DO ทั้งก้อนอยู่ในทรานแซกชันเดียว (ซ้อนในทรานแซกชันของผู้เรียกได้ = savepoint):
 *   ตรวจทุกอย่างก่อน (สถานะ/จำนวนค้างส่ง/งวดบัญชี/สต็อกจริง) → ตัดสต็อก + COGS (SO ใหม่เท่านั้น) → delivered_qty + สถานะ SO
 *   → คืนจอง → ออกเลข INV (หลัง validate เสมอ — ถูกปฏิเสธต้องไม่เผาเลข) → ตัดมัดจำ FIFO → journal + vat_entries
 * SO เก่า (legacy_stock_deducted = 1 หรือมี OUT 'SO: x' ค้าง) ตัดสต็อก/ลงต้นทุนไปแล้ว → ที่นี่ไม่แตะซ้ำเด็ดขาด (§7.2)
 */

const r2 = (n: unknown) => Math.round((Number(n) || 0) * 100) / 100
const EPS = 0.005
const err = (status: number, code: string, message: string, details?: any) => new SalesPhase2Error(status, code, message, details)

/** สถานะ SO ที่ยืนยัน DO ได้ — SO เก่าที่ปิดไปแล้ว (DELIVERED/COMPLETED) ยังส่งของส่วนที่เหลือได้ */
const SO_DELIVERABLE = ['CONFIRMED', 'PROCESSING', 'READY', 'PARTIAL']
const DO_OPEN = ['DRAFT', 'READY', 'SHIPPED']

function loadDoLines(tenantId: string, doId: string): any[] {
  return db.prepare(`
    SELECT doi.*, soi.stock_item_id, soi.unit AS so_unit, soi.product_name AS so_product_name,
      soi.unit_price AS soi_unit_price, soi.discount_percent AS soi_discount_percent,
      soi.quantity AS ordered_qty, soi.delivered_qty AS soi_delivered_qty
    FROM delivery_order_items doi
    LEFT JOIN sales_order_items soi ON soi.id = doi.sales_order_item_id AND soi.tenant_id = doi.tenant_id
    WHERE doi.delivery_order_id = ? AND doi.tenant_id = ? ORDER BY doi.rowid
  `).all(doId, tenantId) as any[]
}

/** จำนวนที่ใบส่งของอื่นที่ยังเปิดอยู่ (ไม่นับใบนี้) จองไว้กับบรรทัด SO นี้ */
function otherOpenQty(tenantId: string, soItemId: string, exceptDoId: string): number {
  const r = db.prepare(`SELECT COALESCE(SUM(doi.quantity), 0) AS q FROM delivery_order_items doi
    JOIN delivery_orders d ON d.id = doi.delivery_order_id AND d.tenant_id = doi.tenant_id
    WHERE doi.tenant_id = ? AND doi.sales_order_item_id = ? AND d.id != ? AND d.status IN ('DRAFT', 'READY', 'SHIPPED')`)
    .get(tenantId, soItemId, exceptDoId) as any
  return Number(r?.q) || 0
}

function isLegacySO(tenantId: string, so: any): boolean {
  return so.legacy_stock_deducted === 1 || soStockAlreadyDeducted(tenantId, so.so_number)
}

/** ใบแจ้งหนี้ก่อนหน้าของ SO ที่ยังไม่ยกเลิก (ใช้แบ่งส่วนลด/ค่าขนส่ง/VAT ให้ผลรวมทุกใบเท่ายอด SO เป๊ะ) */
function priorInvoices(tenantId: string, soId: string, exceptDoId: string): any[] {
  return db.prepare(`SELECT * FROM invoices WHERE tenant_id = ? AND sales_order_id = ? AND status != 'CANCELLED'
    AND COALESCE(delivery_order_id, '') != ?`).all(tenantId, soId, exceptDoId) as any[]
}

// ───────────────────────────── ยืนยัน DO ─────────────────────────────

export function confirmDeliveryOrder(tenantId: string, doId: string, actorUserId: string, payload: ConfirmDOPayload = {}): ConfirmDOResult {
  return db.transaction((): ConfirmDOResult => {
    const d = db.prepare('SELECT * FROM delivery_orders WHERE id = ? AND tenant_id = ?').get(doId, tenantId) as any
    if (!d) throw err(404, 'DO_NOT_FOUND', 'ไม่พบใบส่งของ')
    if (d.status === 'DELIVERED') throw err(409, 'DO_ALREADY_DELIVERED', `ใบส่งของ ${d.do_number} ยืนยันส่งของแล้ว`)
    if (d.status === 'CANCELLED') throw err(409, 'DO_CANCELLED', `ใบส่งของ ${d.do_number} ถูกยกเลิกแล้ว — ออกใบส่งของใหม่จากคำสั่งขายแทน`)
    const so = db.prepare('SELECT * FROM sales_orders WHERE id = ? AND tenant_id = ?').get(d.sales_order_id, tenantId) as any
    if (!so) throw err(404, 'SO_NOT_FOUND', 'ไม่พบคำสั่งขายของใบส่งของนี้')
    if (so.status === 'CANCELLED') throw err(409, 'SO_CANCELLED', 'คำสั่งขายของใบส่งของนี้ถูกยกเลิกแล้ว ส่งของไม่ได้ — ออกคำสั่งขายใหม่แทน')
    const legacy = isLegacySO(tenantId, so)
    if (!SO_DELIVERABLE.includes(so.status) && !(legacy && ['DELIVERED', 'COMPLETED'].includes(so.status))) {
      throw err(409, 'INVALID_SO_STATUS', `คำสั่งขายสถานะ ${so.status} ยืนยันใบส่งของไม่ได้`)
    }

    // ── 1. ปรับจำนวนรายบรรทัดตอนยืนยัน (ถ้าส่งมา) ──
    const now = new Date().toISOString()
    let lines = loadDoLines(tenantId, doId)
    for (const it of payload.items || []) {
      const row = lines.find(l => (it.deliveryOrderItemId && l.id === it.deliveryOrderItemId) || (it.salesOrderItemId && l.sales_order_item_id === it.salesOrderItemId))
      if (!row) throw err(400, 'INVALID_DO_ITEM', 'พบรายการที่ไม่ได้อยู่ในใบส่งของนี้')
      const q = roundQty(Number(it.quantity))
      if (!Number.isFinite(q) || q < 0) throw err(400, 'INVALID_QTY', 'จำนวนส่งมอบต้องไม่ติดลบ')
      if (q === 0) db.prepare('DELETE FROM delivery_order_items WHERE id = ? AND tenant_id = ?').run(row.id, tenantId)
      else db.prepare('UPDATE delivery_order_items SET quantity = ? WHERE id = ? AND tenant_id = ?').run(q, row.id, tenantId)
    }
    if (payload.items?.length) lines = loadDoLines(tenantId, doId)
    if (lines.length === 0) throw err(400, 'EMPTY_DO_LINES', 'กรุณาระบุจำนวนสินค้าที่ต้องการส่งอย่างน้อย 1 รายการ')

    // ── 2. ตรวจก่อนเขียนอะไรทั้งนั้น ──
    for (const l of lines) {
      if (!l.sales_order_item_id || l.ordered_qty == null) throw err(400, 'DO_LINE_NOT_LINKED', 'ใบส่งของมีบรรทัดที่ไม่ผูกกับรายการในคำสั่งขาย — ยืนยันไม่ได้')
      const qty = Number(l.quantity)
      if (!(qty > 0)) throw err(400, 'INVALID_QTY', 'จำนวนส่งมอบต้องมากกว่า 0')
      const remaining = roundQty(Number(l.ordered_qty) - Number(l.soi_delivered_qty || 0) - otherOpenQty(tenantId, l.sales_order_item_id, doId))
      if (qty > remaining + 1e-6) {
        throw err(400, 'EXCEEDS_REMAINING_QTY', `จำนวนส่งเกินจำนวนค้างส่งของรายการ ${l.so_product_name || ''} (ค้างส่ง ${Math.max(0, remaining)} ${l.so_unit || ''})`)
      }
    }
    const effectiveDate = thaiDateStr(payload.deliveryDate || d.delivery_date)
    const legacyInvoiced = legacy && !!activeLegacyInvoice(tenantId, so.id)
    if (!legacyInvoiced) {
      const closed = closedPeriodLabel(tenantId, effectiveDate)
      if (closed) throw err(400, 'PERIOD_CLOSED', `งวด ${closed} ปิดแล้ว ยืนยันใบส่งของวันที่ ${effectiveDate} ไม่ได้ — เลือกวันที่ในงวดที่ยังเปิด`)
    }

    const setting = db.prepare('SELECT allow_negative_stock FROM company_settings WHERE tenant_id = ?').get(tenantId) as any
    const allowNegative = !!setting && setting.allow_negative_stock === 1
    if (!legacy) assertPhysicalStock(tenantId, lines, allowNegative)

    // ── 3. เขียน ──
    if (payload.deliveryDate || payload.driverName || payload.vehiclePlate || payload.notes) {
      db.prepare(`UPDATE delivery_orders SET delivery_date = COALESCE(?, delivery_date), driver_name = COALESCE(?, driver_name),
        vehicle_plate = COALESCE(?, vehicle_plate), notes = COALESCE(?, notes), updated_at = ? WHERE id = ? AND tenant_id = ?`)
        .run(payload.deliveryDate || null, payload.driverName || null, payload.vehiclePlate || null, payload.notes || null, now, doId, tenantId)
    }
    if (!legacy) {
      const cogs = deductStockForDoLines(tenantId, d, so, lines, allowNegative, actorUserId, now)
      // ลงเป็น SO_COGS ของ SO แม่ อ้างเลข DO — ยกเลิก SO/ใบลดหนี้/ยกเลิก DO กลับต้นทุนผ่านทางเดิมได้ครบ
      postSoCogs(tenantId, so.id, so.so_number, r2(cogs), `ต้นทุนขาย DO ${d.do_number} (SO ${so.so_number})`, d.do_number)
    }

    const upd = db.prepare('UPDATE sales_order_items SET delivered_qty = delivered_qty + ? WHERE id = ? AND sales_order_id = ? AND tenant_id = ?')
    for (const l of lines) upd.run(l.quantity, l.sales_order_item_id, so.id, tenantId)
    db.prepare("UPDATE delivery_orders SET status = 'DELIVERED', updated_at = ? WHERE id = ? AND tenant_id = ?").run(now, doId, tenantId)

    const soLines = db.prepare('SELECT * FROM sales_order_items WHERE sales_order_id = ? AND tenant_id = ?').all(so.id, tenantId) as any[]
    const allDelivered = soLines.every(l => Number(l.delivered_qty) >= Number(l.quantity) - 1e-6)
    db.prepare('UPDATE sales_orders SET status = ?, updated_at = ? WHERE id = ? AND tenant_id = ?')
      .run(so.status === 'COMPLETED' ? 'COMPLETED' : allDelivered ? 'DELIVERED' : 'PARTIAL', now, so.id, tenantId)
    syncBackorder(tenantId, d, soLines, allDelivered, payload.createBackorder !== false, now)
    syncReservationsForSO(tenantId, so.id) // คืนจองเท่าที่ส่งแล้ว (SO เก่า/ส่งครบ → 0)

    const issued = issueInvoice(tenantId, doId, actorUserId, effectiveDate)
    recomputeSalesOrderPaymentStatus(tenantId, so.id)

    return {
      deliveryOrder: db.prepare('SELECT * FROM delivery_orders WHERE id = ? AND tenant_id = ?').get(doId, tenantId),
      invoice: issued.invoice ? db.prepare('SELECT * FROM invoices WHERE id = ? AND tenant_id = ?').get(issued.invoice.id, tenantId) : null,
      advanceAppliedAmount: Number(issued.invoice?.advance_applied_amount) || 0,
      ...(issued.alreadyInvoicedLegacy ? { alreadyInvoicedLegacy: true } : {}),
    }
  })()
}

/** ใบแจ้งหนี้ระดับ SO ก่อน deploy (ไม่ผูก DO) ที่ยังไม่ยกเลิก — มีแล้วไม่ออกซ้ำ (§7.2 Case L-A) */
function activeLegacyInvoice(tenantId: string, soId: string): any {
  return db.prepare(`SELECT * FROM invoices WHERE tenant_id = ? AND sales_order_id = ? AND delivery_order_id IS NULL
    AND pos_bill_id IS NULL AND status != 'CANCELLED' LIMIT 1`).get(tenantId, soId)
}

/** เช็คของจริงในคลังก่อนเขียนอะไร — แปลงหน่วยบรรทัด→หน่วยฐานแล้วรวมต่อสินค้า (เก็บ baseQty ไว้ที่ l.baseQty) */
function assertPhysicalStock(tenantId: string, lines: any[], allowNegative: boolean) {
  const need = new Map<string, { item: any; qty: number }>()
  for (const l of lines) {
    if (!l.stock_item_id) continue
    const item = db.prepare('SELECT * FROM stock_items WHERE id = ? AND tenant_id = ?').get(l.stock_item_id, tenantId) as any
    if (!item || isServiceItem(item)) continue // บริการ (ค่าขนส่ง/ค่าแพ็ค) ไม่มีของให้ตรวจ/ตัด
    l.baseQty = resolveLineBaseQty(tenantId, l.stock_item_id, Number(l.quantity), l.so_unit, l.so_product_name)
    const cur = need.get(item.id) || { item, qty: 0 }
    cur.qty = roundQty(cur.qty + l.baseQty)
    need.set(item.id, cur)
  }
  const items: DOStockShortageItem[] = []
  for (const { item, qty } of need.values()) {
    const onHandQty = roundQty(availableQuantity(item, tenantId))
    if (qty > onHandQty + 1e-6) {
      items.push({ stockItemId: item.id, sku: item.sku, itemName: item.name, needBaseQty: qty, onHandQty, shortQty: roundQty(qty - onHandQty), baseUnit: item.base_unit || item.unit || '' })
    }
  }
  if (items.length > 0 && !allowNegative) {
    throw err(409, 'DO_STOCK_SHORT',
      'สต็อกคงเหลือจริงในคลังไม่พอส่งของ: ' + items.map(s => `${s.itemName} (ต้องการ ${s.needBaseQty} ${s.baseUnit}, มีในคลัง ${s.onHandQty} ${s.baseUnit})`).join(', '),
      { items })
  }
}

/** ตัดสต็อกตามบรรทัดของ DO (OUT 'DO: x' ผูก source_line_id) + เก็บต้นทุน ณ วินาทีตัด · คืนมูลค่าต้นทุนรวม */
function deductStockForDoLines(tenantId: string, d: any, so: any, lines: any[], allowNegative: boolean, actorUserId: string, now: string): number {
  let cogs = 0
  for (const l of lines) {
    if (!l.stock_item_id || !(Number(l.baseQty) > 0)) continue
    const si = db.prepare('SELECT * FROM stock_items WHERE id = ? AND tenant_id = ?').get(l.stock_item_id, tenantId) as any
    if (!si) continue
    const deductQty = roundQty(l.baseQty)
    const stockUnit = si.base_unit || si.unit || ''

    // แกะแพ็คตามต้องการ เหมือนยืนยัน SO/ใบส่งของเดิม (ไม่งั้นของปิดห่อในคลังถูกนับว่าไม่พอ)
    let onShelf = si.quantity
    if (onShelf < deductQty && (si.sealed_qty ?? 0) > 0) {
      const unpack = autoUnpackIfNeeded(si, deductQty, tenantId)
      if (unpack && unpack.unpackedPacks > 0) {
        const released = roundQty(unpack.unpackedPacks * unpack.packFactor)
        db.prepare('UPDATE stock_items SET quantity = ?, sealed_qty = ?, updated_at = ? WHERE id = ? AND tenant_id = ?')
          .run(unpack.quantity, unpack.sealed_qty, now, si.id, tenantId)
        db.prepare(`INSERT INTO stock_movements (id, tenant_id, stock_item_id, type, quantity, movement_unit, movement_quantity, reference, notes, created_at, created_by)
          VALUES (?, ?, ?, 'UNPACK', ?, ?, ?, ?, ?, ?, ?)`).run(generateId(), tenantId, si.id, released, si.display_unit || null, unpack.unpackedPacks,
          `DO: ${d.do_number}`, `แกะอัตโนมัติ ${unpack.unpackedPacks} ${si.display_unit || ''} → ${released} ${stockUnit}`, now, actorUserId)
        onShelf = unpack.quantity
      }
    }
    if (onShelf < deductQty - 1e-6 && !allowNegative) {
      throw err(409, 'DO_STOCK_SHORT', `สต็อกคงเหลือจริงในคลังไม่พอส่งของ: ${si.name} (ต้องการ ${deductQty} ${stockUnit}, มีที่พร้อมใช้ ${onShelf} ${stockUnit} — ของในแพ็คแกะไม่ได้เพราะยังไม่ตั้งอัตราแปลงหน่วย)`,
        { items: [{ stockItemId: si.id, sku: si.sku, itemName: si.name, needBaseQty: deductQty, onHandQty: onShelf, shortQty: roundQty(deductQty - onShelf), baseUnit: stockUnit }] })
    }

    const prev = Math.max(0, lineNetMovements(tenantId, [l.sales_order_item_id]).get(l.sales_order_item_id)?.qty || 0)
    const soldAs = soldAsNote(tenantId, l.so_product_name, si, d.do_number, actorUserId)
    db.prepare('UPDATE stock_items SET quantity = quantity - ?, updated_at = ? WHERE id = ? AND tenant_id = ?').run(deductQty, now, si.id, tenantId)
    db.prepare(`INSERT INTO stock_movements (id, tenant_id, stock_item_id, type, quantity, movement_unit, movement_quantity, source_line_id, reference, notes, created_at, created_by)
      VALUES (?, ?, ?, 'OUT', ?, ?, ?, ?, ?, ?, ?, ?)`).run(generateId(), tenantId, si.id, deductQty, l.so_unit || null, Number(l.quantity), l.sales_order_item_id,
      `DO: ${d.do_number}`, `${soldAs}ส่งของ DO ${d.do_number} (SO ${so.so_number})${l.so_unit && l.so_unit !== stockUnit ? ` (แปลง: ${l.quantity} ${l.so_unit} → ${deductQty} ${stockUnit})` : ''}`, now, actorUserId)

    const unitCost = Number(si.unit_cost || 0)
    blendIssuedUnitCost(l.sales_order_item_id, prev, deductQty, unitCost)
    cogs += deductQty * unitCost
    db.prepare('UPDATE delivery_order_items SET base_qty = ? WHERE id = ? AND tenant_id = ?').run(deductQty, l.id, tenantId)
  }
  return cogs
}

/** ส่งไม่ครบ → ใบค้างส่งของ SO (ลบ-สร้างรายการใหม่ ponytail เดิม: ของค้างส่งมีไม่กี่รายการ) · ส่งครบ → ปิดใบค้างส่ง */
function syncBackorder(tenantId: string, d: any, soLines: any[], allDelivered: boolean, create: boolean, now: string) {
  if (allDelivered) {
    db.prepare("UPDATE backorders SET status = 'FULFILLED', updated_at = ? WHERE sales_order_id = ? AND tenant_id = ? AND status = 'PENDING'")
      .run(now, d.sales_order_id, tenantId)
    return
  }
  if (!create) return
  const remainingItems = soLines.filter(i => Number(i.delivered_qty) < Number(i.quantity))
  if (remainingItems.length === 0) return
  const existing = db.prepare("SELECT id FROM backorders WHERE sales_order_id = ? AND tenant_id = ? AND status = 'PENDING'").get(d.sales_order_id, tenantId) as any
  const boId = existing ? existing.id : generateId()
  if (existing) {
    db.prepare('DELETE FROM backorder_items WHERE backorder_id = ? AND tenant_id = ?').run(boId, tenantId)
    db.prepare('UPDATE backorders SET original_do_id = ?, updated_at = ? WHERE id = ? AND tenant_id = ?').run(d.id, now, boId, tenantId)
  } else {
    const boNumber = formatDocumentNumber('BO', tenantId, 'BACKORDER', new Date().getFullYear(), 5)
    db.prepare(`INSERT INTO backorders (id, tenant_id, bo_number, sales_order_id, original_do_id, customer_id, status, notes, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 'PENDING', '', ?, ?)`).run(boId, tenantId, boNumber, d.sales_order_id, d.id, d.customer_id, now, now)
  }
  const ins = db.prepare(`INSERT INTO backorder_items (id, tenant_id, backorder_id, sales_order_item_id, product_id, ordered_qty, delivered_qty, remaining_qty, notes)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, '')`)
  for (const i of remainingItems) ins.run(generateId(), tenantId, boId, i.id, i.product_id || null, i.quantity, i.delivered_qty, roundQty(i.quantity - i.delivered_qty))
}

// ───────────────────────────── ออกใบแจ้งหนี้ตอนส่งของ ─────────────────────────────

/**
 * ยอดใบแจ้งหนี้ของ DO นี้ (§4.1): ใบสุดท้าย (ทุกบรรทัดส่งครบแล้ว) รับส่วนที่เหลือของ SO ทั้งหมด (ยอดรวม/VAT/ส่วนลด/ค่าขนส่ง/subtotal)
 * → ผลรวมทุกใบ = ยอด SO เป๊ะระดับสตางค์ · ใบก่อนหน้า = ส่วนลดตามสัดส่วนยอดบรรทัด, ค่าขนส่งลงใบแรก, VAT คิดจาก calcVat
 */
function computeDoBilling(tenantId: string, so: any, lines: any[], isFinal: boolean, priors: any[]) {
  const unitPrice = (l: any) => (Number(l.unit_price) > 0 ? Number(l.unit_price) : Number(l.soi_unit_price) || 0)
  const discPct = (l: any) => (Number(l.unit_price) > 0 ? Number(l.discount_percent) || 0 : Number(l.soi_discount_percent) || 0)
  const lineTotal = (l: any) => r2(Number(l.quantity) * unitPrice(l) * (1 - discPct(l) / 100))
  const doRaw = r2(lines.reduce((s, l) => s + lineTotal(l), 0))
  const soRaw = Number((db.prepare('SELECT COALESCE(SUM(total_price), 0) AS v FROM sales_order_items WHERE sales_order_id = ? AND tenant_id = ?')
    .get(so.id, tenantId) as any).v) || 0
  const sum = (k: string) => r2(priors.reduce((s, p) => s + (Number(p[k]) || 0), 0))

  const discount = isFinal ? Math.max(0, r2(Number(so.discount_amount || 0) - sum('discount_amount')))
    : soRaw > 0 ? r2(Number(so.discount_amount || 0) * (doRaw / soRaw)) : 0
  const extra = isFinal ? Math.max(0, r2(Number(so.extra_charge_amount || 0) - sum('extra_charge_amount')))
    : priors.length === 0 ? r2(Number(so.extra_charge_amount || 0)) : 0
  const calc = calcVat(doRaw, { rate: Number(so.tax_rate) || 0, discountAmount: discount, inclusive: so.vat_inclusive === 1, extraCharge: extra })

  let { subtotal, taxAmount: grossVat, totalAmount: grossTotal } = calc
  if (isFinal) {
    grossTotal = Math.max(0, r2(Number(so.total_amount || 0) - sum('total_amount')))
    grossVat = Math.max(0, r2(Number(so.tax_amount || 0) - r2(priors.reduce((s, p) => s + (Number(p.gross_tax_amount ?? p.tax_amount) || 0), 0))))
    subtotal = r2(Number(so.subtotal || 0) - sum('subtotal'))
  }
  return { lineTotal, unitPrice, discPct, subtotal: r2(subtotal), discount, extra, grossVat: r2(grossVat), grossTotal: r2(grossTotal), grossGoodsExVat: r2(grossTotal - grossVat) }
}

function issueInvoice(tenantId: string, doId: string, actorUserId: string, effectiveDate: string): { invoice: any | null; alreadyInvoicedLegacy?: boolean } {
  return db.transaction((): { invoice: any | null; alreadyInvoicedLegacy?: boolean } => {
    const d = db.prepare('SELECT * FROM delivery_orders WHERE id = ? AND tenant_id = ?').get(doId, tenantId) as any
    if (!d) throw err(404, 'DO_NOT_FOUND', 'ไม่พบใบส่งของ')
    const so = db.prepare('SELECT * FROM sales_orders WHERE id = ? AND tenant_id = ?').get(d.sales_order_id, tenantId) as any
    if (!so) throw err(404, 'SO_NOT_FOUND', 'ไม่พบคำสั่งขายของใบส่งของนี้')
    if (db.prepare("SELECT 1 FROM invoices WHERE tenant_id = ? AND delivery_order_id = ? AND status != 'CANCELLED'").get(tenantId, doId)) {
      throw err(409, 'DO_ALREADY_INVOICED', `ใบส่งของ ${d.do_number} ออกใบแจ้งหนี้ไปแล้ว`)
    }
    // SO เก่าที่มีใบแจ้งหนี้ระดับ SO อยู่แล้ว → ไม่ออก/ไม่ลงบัญชีซ้ำ (§7.2 Case L-A)
    if (isLegacySO(tenantId, so) && activeLegacyInvoice(tenantId, so.id)) return { invoice: null, alreadyInvoicedLegacy: true }

    const invDate = thaiDateStr(effectiveDate)
    const closed = closedPeriodLabel(tenantId, invDate)
    if (closed) throw err(400, 'PERIOD_CLOSED', `งวด ${closed} ปิดแล้ว ออกใบแจ้งหนี้วันที่ ${invDate} ไม่ได้`)

    const lines = loadDoLines(tenantId, doId)
    const soLines = db.prepare('SELECT quantity, delivered_qty FROM sales_order_items WHERE sales_order_id = ? AND tenant_id = ?').all(so.id, tenantId) as any[]
    const isFinal = soLines.every(l => Number(l.delivered_qty) >= Number(l.quantity) - 1e-6)
    const b = computeDoBilling(tenantId, so, lines, isFinal, priorInvoices(tenantId, so.id, doId))
    if (!(b.grossTotal > EPS)) return { invoice: null } // ยอด 0 บาท (ของแถม) ไม่มีอะไรให้เรียกเก็บ ponytail: ไม่ออกใบ 0 บาท

    const customer = db.prepare('SELECT name, tax_id FROM customers WHERE id = ? AND tenant_id = ?').get(so.customer_id, tenantId) as any
    const now = new Date().toISOString()
    const id = generateId()
    // เลขออกหลังตรวจครบแล้วเสมอ ในทรานแซกชันเดียวกับ insert — ล้มแล้วตัวนับย้อนกลับ ไม่เผาเลข
    const invoiceNumber = formatDocumentNumber('INV', tenantId, 'INVOICE', docYear(invDate), 5, invDate)

    // 1) แถวใบแจ้งหนี้ก่อน (advance_applications มี FK ชี้มา)
    db.prepare(`
      INSERT INTO invoices (id, tenant_id, invoice_number, sales_order_id, delivery_order_id, customer_id, invoice_date, due_date,
        subtotal, discount_amount, extra_charge_amount, extra_charge_label, tax_rate, vat_inclusive, tax_amount, gross_tax_amount,
        total_amount, paid_amount, balance_amount, status, payment_status, notes, created_by, created_at, updated_at,
        currency_code, exchange_rate, foreign_amount)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 'ISSUED', 'UNPAID', ?, ?, ?, ?, 'THB', 1, NULL)
    `).run(id, tenantId, invoiceNumber, so.id, doId, so.customer_id, invDate, so.due_date ?? null,
      b.subtotal, b.discount, b.extra, b.extra > 0 ? (so.extra_charge_label || null) : null, so.tax_rate, so.vat_inclusive ?? 0, b.grossVat, b.grossVat,
      b.grossTotal, b.grossTotal, `ออกอัตโนมัติจากใบส่งของ ${d.do_number}`, actorUserId, now, now)

    const insertItem = db.prepare(`INSERT INTO invoice_items (id, tenant_id, invoice_id, sales_order_item_id, delivery_order_item_id, stock_item_id, product_id, product_name, quantity, unit_price, total_price)
      VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?)`)
    for (const l of lines) {
      insertItem.run(generateId(), tenantId, id, l.sales_order_item_id, l.id, l.stock_item_id || null, l.so_product_name || null,
        l.quantity, b.unitPrice(l), b.lineTotal(l))
      db.prepare('UPDATE sales_order_items SET invoiced_qty = invoiced_qty + ? WHERE id = ? AND tenant_id = ?').run(l.quantity, l.sales_order_item_id, tenantId)
    }
    // ค่าขนส่ง/ค่าบริการอื่นต้องมีบรรทัดของตัวเองบนใบกำกับ (ม.79) เหมือน createInvoiceFromSO
    if (b.extra > 0) insertItem.run(generateId(), tenantId, id, null, null, null, so.extra_charge_label || 'ค่าขนส่ง', 1, b.extra, b.extra)

    // 2) ตัดมัดจำ FIFO (Dr 2108 / Cr 1104 ส่วน base — VAT เสียไปแล้วตอนรับมัดจำ)
    const adv = applyRemainingAdvancesToInvoice(tenantId, {
      salesOrderId: so.id, invoiceId: id, invoiceNumber, invoiceDate: invDate,
      grossGoodsExVat: b.grossGoodsExVat, grossVat: b.grossVat, grossTotal: b.grossTotal, userId: actorUserId,
    })

    // 3) journal: Dr 1104 = goods + VAT สุทธิ / Cr รายได้ = goods / Cr 2104 = VAT สุทธิ (createSalesJournal แยก 4101/4201 ตามรายการเหมือนเดิม)
    createSalesJournal(tenantId, 'INVOICE', id, `ขายสินค้า INV ${invoiceNumber} (DO ${d.do_number})`,
      r2(b.grossGoodsExVat + adv.netInvoiceVat), adv.netInvoiceVat, undefined, invoiceNumber, so.so_number, null, invDate)
    if (adv.netInvoiceVat > 0 && isVatRegistered(tenantId)) {
      db.prepare(`INSERT INTO vat_entries (id, tenant_id, document_type, document_id, document_number, document_date, party_name, party_tax_id,
        base_amount, vat_rate, vat_amount, total_amount, is_input_vat, is_output_vat, created_at)
        VALUES (?, ?, 'INVOICE', ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 1, ?)`)
        .run(generateId(), tenantId, id, invoiceNumber, invDate, customer?.name || '', customer?.tax_id || null,
          adv.unappliedTaxableBase, so.tax_rate || 7, adv.netInvoiceVat, r2(adv.unappliedTaxableBase + adv.netInvoiceVat), now)
    }

    // 4) ยอดสุดท้ายบนใบ
    const balance = Math.max(0, r2(b.grossTotal - adv.appliedTotal))
    const paid = balance <= EPS
    db.prepare(`UPDATE invoices SET total_amount = ?, gross_tax_amount = ?, tax_amount = ?, advance_applied_amount = ?, advance_base_amount = ?,
      advance_vat_amount = ?, balance_amount = ?, status = ?, payment_status = ?, updated_at = ? WHERE id = ? AND tenant_id = ?`)
      .run(b.grossTotal, b.grossVat, adv.netInvoiceVat, adv.appliedTotal, adv.appliedBase, adv.appliedVat, balance,
        paid ? 'PAID' : 'ISSUED', paid ? 'PAID' : adv.appliedTotal > EPS ? 'PARTIAL' : 'UNPAID', now, id, tenantId)

    // 5) payment_status ของ SO
    recomputeSalesOrderPaymentStatus(tenantId, so.id)
    rememberContactVatMode(tenantId, 'customer', so.customer_id, so.tax_rate, so.vat_inclusive === 1)
    return { invoice: db.prepare('SELECT * FROM invoices WHERE id = ? AND tenant_id = ?').get(id, tenantId) }
  })()
}

/**
 * ออกใบแจ้งหนี้ของ DO ที่ยืนยันส่งแล้ว (confirmDeliveryOrder เรียกให้เองทุกครั้ง) — ใช้ซ้ำได้เฉพาะ DO ที่ไม่มีใบ active
 * ponytail: "ใบสุดท้าย" ตัดสินจาก delivered_qty ปัจจุบันของ SO ไม่ใช่ ณ วินาทีที่ DO นั้นถูกส่ง — ใช้ออกย้อนหลังใบกลางทางจะได้ส่วนเหลือผิด
 */
export function issueInvoiceForDO(tenantId: string, doId: string, actorUserId: string, effectiveDate: string): any | null {
  const d = db.prepare('SELECT status FROM delivery_orders WHERE id = ? AND tenant_id = ?').get(doId, tenantId) as any
  if (!d) throw err(404, 'DO_NOT_FOUND', 'ไม่พบใบส่งของ')
  if (d.status !== 'DELIVERED') throw err(409, 'DO_NOT_DELIVERED', 'ออกใบแจ้งหนี้ได้เฉพาะใบส่งของที่ยืนยันส่งแล้ว')
  return issueInvoice(tenantId, doId, actorUserId, effectiveDate).invoice
}

// ───────────────────────────── กลับภาษีขายตอนยกเลิกเอกสาร ─────────────────────────────

function ensureTaxPeriodId(tenantId: string, dateYmd: string): string {
  const [y, m] = dateYmd.split('-').map(Number)
  const p = db.prepare('SELECT id FROM tax_periods WHERE tenant_id = ? AND year = ? AND month = ?').get(tenantId, y, m) as any
  if (p) return p.id
  const id = generateId()
  const ym = `${y}-${String(m).padStart(2, '0')}`
  const next = new Date(y, m, 15)
  const nm = `${next.getFullYear()}-${String(next.getMonth() + 1).padStart(2, '0')}`
  db.prepare(`INSERT INTO tax_periods (id, tenant_id, year, month, period_type, start_date, end_date, vat_due_date, wht_due_date, status)
    VALUES (?, ?, ?, ?, 'MONTHLY', ?, ?, ?, ?, 'OPEN')`).run(id, tenantId, y, m, `${ym}-01`, `${ym}-${String(new Date(y, m, 0).getDate()).padStart(2, '0')}`, `${nm}-15`, `${nm}-07`)
  return id
}

/**
 * กลับภาษีขายของใบแจ้งหนี้/ใบรับเงินมัดจำที่ยกเลิก — กฎเดียวกับ reverseAdvanceReceiptVat (advancePayment.service):
 * งวดของวันที่เอกสารยังเปิด (ไม่มีงวด หรือ OPEN) → ลบแถว vat_entries/tax_transactions · งวดยื่น/ปิดแล้ว → คงแถวเดิม + แถวติดลบวันที่ยกเลิก ('{เลข}-REV')
 * vat_entries ติดลบ: document_type = '{docType}_CANCEL' · tax_transactions ติดลบ: source_type = 'SALES_INVOICE_CANCEL' / 'ADVANCE_RECEIPT_CANCEL'
 * เรียกซ้ำปลอดภัย (ไม่มีแถวต้นฉบับ/กลับไปแล้ว = ไม่ทำอะไร)
 */
export function reverseVatEntryOnCancel(
  tenantId: string, docType: 'INVOICE' | 'ADVANCE_RECEIPT', docId: string, docNumber: string, customerId: string | null, cancelDate: string
): void {
  const today = thaiDateStr(cancelDate)
  const lockedOn = (dateYmd: string) => {
    const [y, m] = thaiDateStr(dateYmd).split('-').map(Number)
    const p = db.prepare('SELECT status FROM tax_periods WHERE tenant_id = ? AND year = ? AND month = ?').get(tenantId, y, m) as any
    return !!p && p.status !== 'OPEN'
  }
  const now = new Date().toISOString()

  const vat = db.prepare('SELECT * FROM vat_entries WHERE tenant_id = ? AND document_type = ? AND document_id = ?').get(tenantId, docType, docId) as any
  if (vat) {
    if (!lockedOn(vat.document_date)) db.prepare('DELETE FROM vat_entries WHERE id = ? AND tenant_id = ?').run(vat.id, tenantId)
    else if (!db.prepare('SELECT 1 FROM vat_entries WHERE tenant_id = ? AND document_type = ? AND document_id = ?').get(tenantId, `${docType}_CANCEL`, docId)) {
      db.prepare(`INSERT INTO vat_entries (id, tenant_id, document_type, document_id, document_number, document_date, party_name, party_tax_id,
        base_amount, vat_rate, vat_amount, total_amount, is_input_vat, is_output_vat, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 1, ?)`)
        .run(generateId(), tenantId, `${docType}_CANCEL`, docId, `${docNumber}-REV`, today, vat.party_name, vat.party_tax_id,
          -r2(vat.base_amount), vat.vat_rate, -r2(vat.vat_amount), -r2(vat.total_amount), now)
    }
  }

  // tax_transactions เป็นตาราง derived (POST /tax/sync สร้างใหม่) แต่ถ้าสร้างไว้แล้วต้องไม่ทิ้งให้ภาษีค้าง
  const src = docType === 'INVOICE' ? 'SALES_INVOICE' : 'ADVANCE_RECEIPT'
  const tx = db.prepare('SELECT * FROM tax_transactions WHERE tenant_id = ? AND source_type = ? AND source_id = ?').get(tenantId, src, docId) as any
  if (tx) {
    if (!lockedOn(tx.document_date)) db.prepare('DELETE FROM tax_transactions WHERE id = ? AND tenant_id = ?').run(tx.id, tenantId)
    else if (!db.prepare('SELECT 1 FROM tax_transactions WHERE tenant_id = ? AND source_type = ? AND source_id = ?').get(tenantId, `${src}_CANCEL`, docId)) {
      db.prepare(`INSERT INTO tax_transactions (id, tenant_id, period_id, transaction_type, source_type, source_id, document_number, document_date,
        partner_id, partner_name, partner_tax_id, description, base_amount, tax_amount, total_amount, tax_rate, is_deductible)
        VALUES (?, ?, ?, 'VAT_OUTPUT', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`)
        .run(generateId(), tenantId, ensureTaxPeriodId(tenantId, today), `${src}_CANCEL`, docId, `${docNumber}-REV`, today,
          tx.partner_id ?? customerId, tx.partner_name, tx.partner_tax_id, `ปรับลดภาษีขาย ยกเลิก ${docNumber} (งวดเดิมยื่นแล้ว)`,
          -r2(tx.base_amount), -r2(tx.tax_amount), -r2(tx.total_amount), tx.tax_rate)
    }
  }
}
