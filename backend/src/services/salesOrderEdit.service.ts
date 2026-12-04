import db from '../db/sqlite'
import { generateId, parseDueDate, DueDateError } from '../utils/id'
import { calcVat } from '../utils/vat'
import { resolveVatInclusive, vatRateError } from '../utils/vatSettings'
import { isVatRegistered } from './accounting.service'
import { gateOrCreate, recordAutoAction, findPendingRequest, type CreateRequestArgs, type GateUser } from './approvalGate.service'
import { syncReservationsForSO } from './stockReservation.service'
import { getAdvanceSummaryForSO, settleExcessAdvanceForSO, recomputeSalesOrderPaymentStatus } from './advancePayment.service'
import {
  findNonSellableLine, findUnconvertibleLine, unconvertibleUnitMessage, findUnknownProductId,
  UNKNOWN_PRODUCT_MESSAGE, notSellableMessage,
} from '../routes/sales/shared'
import {
  SalesPhase2Error,
  type ConfirmedSOEditPayload,
  type ConfirmedSOEditResult,
  type SOEditChangeDirection,
  type SalesOrderEditLogEntry,
} from '../types/salesPhase2'

/**
 * แก้รายการสินค้าของ SO ที่ยืนยันแล้ว (docs/contracts/sales-phase2-3.md §5.2) — ได้เฉพาะตอนยังไม่มีใบส่งของ (ไม่ยกเลิก) สักใบ
 * ยอดขึ้น/เท่าเดิม → MANAGER/ADMIN/MASTER/OWNER ทำเลย · ยอดลด → ผ่านประตู doc_edit (ขออนุมัติ) · ทั้งสองทางปรับยอดจอง + จดประวัติ
 * ไม่บล็อกด้วยสต็อก (คืน shortfall ให้หน้าเว็บเสนอสั่งผลิต) · ยอดใหม่ต่ำกว่ามัดจำที่รับ → ต้องมี excessAdvanceAction (คืนเงิน/เครดิต)
 *
 * payload คำขอใน approval_requests (doc_edit, reference_type sales_orders) = { before, update } ตามแบบ doc_edit เดิม
 *   update = ConfirmedSOEditPayload เต็ม → executor อนุมัติเรียก applyConfirmedSOEdit(tenant, soId, actor, update, request.id)
 */

const EDITABLE = ['CONFIRMED', 'PROCESSING', 'READY']
const EPS = 0.005
const r2 = (n: unknown) => Math.round((Number(n) || 0) * 100) / 100
const err = (status: number, code: string, message: string) => new SalesPhase2Error(status, code, message)
const PRIVILEGED_UP = ['MANAGER', 'ADMIN', 'MASTER', 'OWNER']

type Actor = { userId: string; email?: string; name?: string; role?: string } & Partial<Pick<GateUser, 'departments' | 'customPermissions'>>

function loadSO(tenantId: string, soId: string): any {
  const so = db.prepare('SELECT * FROM sales_orders WHERE id = ? AND tenant_id = ?').get(soId, tenantId)
  if (!so) throw err(404, 'SO_NOT_FOUND', 'ไม่พบคำสั่งขาย')
  return so
}

function assertEditable(tenantId: string, so: any) {
  if (!EDITABLE.includes(so.status)) throw err(400, 'INVALID_SO_STATUS', 'แก้ไขรายการได้เฉพาะคำสั่งขายที่ยืนยันแล้วและยังไม่เริ่มส่งของ')
  if (so.legacy_stock_deducted === 1) {
    // ponytail: SO เก่าตัดสต็อกจริงไปแล้วตามระบบเดิม แก้บรรทัดแล้วสต็อกกับบรรทัดไม่ตรงกัน — ใช้ใบลดหนี้/ยกเลิกแล้วเปิดใหม่แทน
    throw err(409, 'LEGACY_SO_EDIT_LOCKED', 'คำสั่งขายนี้ตัดสต็อกไปแล้วตามระบบเดิม แก้รายการสินค้าไม่ได้ กรุณายกเลิกแล้วเปิดใบใหม่หรือออกใบลดหนี้')
  }
  const dos = db.prepare("SELECT 1 FROM delivery_orders WHERE tenant_id = ? AND sales_order_id = ? AND status != 'CANCELLED' LIMIT 1").get(tenantId, so.id)
  if (dos) throw err(409, 'HAS_DELIVERY_ORDER', 'ไม่สามารถแก้ไขรายการสินค้าได้เนื่องจากมีการออกใบส่งของแล้ว')
}

function snapshot(tenantId: string, so: any) {
  const items = db.prepare('SELECT * FROM sales_order_items WHERE sales_order_id = ? AND tenant_id = ? ORDER BY rowid').all(so.id, tenantId)
  const header = {
    delivery_date: so.delivery_date, due_date: so.due_date, customer_po_number: so.customer_po_number, tax_rate: so.tax_rate,
    vat_inclusive: so.vat_inclusive, discount_amount: so.discount_amount, extra_charge_amount: so.extra_charge_amount,
    extra_charge_label: so.extra_charge_label, subtotal: so.subtotal, tax_amount: so.tax_amount, total_amount: so.total_amount, notes: so.notes,
  }
  return { header, items }
}

/** ตรวจ payload + คิดยอดใหม่ (ใช้ซ้ำทั้งตอนขอและตอนอนุมัติ — ไม่เชื่อยอดที่ client ส่งมา) */
function prepare(tenantId: string, so: any, p: ConfirmedSOEditPayload) {
  const items = Array.isArray(p?.items) ? p.items : []
  if (items.length === 0) throw err(400, 'EMPTY_ITEMS', 'ต้องมีรายการสินค้าอย่างน้อย 1 รายการ')
  for (const i of items) {
    const disc = Number(i.discountPercent || 0)
    if (!(Number(i.quantity) > 0) || !(Number(i.unitPrice) >= 0) || !(disc >= 0 && disc <= 100)) {
      throw err(400, 'INVALID_ITEM', 'จำนวนต้องมากกว่า 0 และราคา/ส่วนลดต้องไม่ติดลบ (ส่วนลด % ไม่เกิน 100)')
    }
  }
  const discount = p.discountAmount !== undefined ? Number(p.discountAmount) : Number(so.discount_amount || 0)
  const extra = p.extraChargeAmount !== undefined ? Number(p.extraChargeAmount) : Number(so.extra_charge_amount || 0)
  if (!(discount >= 0) || !(extra >= 0)) throw err(400, 'INVALID_AMOUNT', 'ส่วนลดและค่าใช้จ่ายเพิ่มเติมต้องไม่ติดลบ')
  const rateErr = vatRateError(tenantId, p.taxRate)
  if (rateErr) throw err(400, 'INVALID_VAT_RATE', rateErr)
  const rate = p.taxRate !== undefined ? Number(p.taxRate) : Number(so.tax_rate || 0)
  if (rate > 0 && !isVatRegistered(tenantId)) throw err(400, 'VAT_NOT_REGISTERED', 'กิจการยังไม่จดทะเบียน VAT — ขายแบบมี VAT ไม่ได้')
  const inclusive = p.vatInclusive !== undefined ? resolveVatInclusive(tenantId, p.vatInclusive) : (so.vat_inclusive === 1 ? 1 : 0)

  const ids = items.map(i => i.stockItemId ?? i.productId)
  if (findUnknownProductId(tenantId, ids)) throw err(400, 'PRODUCT_NOT_FOUND', UNKNOWN_PRODUCT_MESSAGE)
  const bad = findNonSellableLine(tenantId, ids)
  if (bad) throw err(400, 'ITEM_NOT_SELLABLE', notSellableMessage(bad.name, bad.category))
  const badUnit = findUnconvertibleLine(tenantId, items.map(i => ({ stockItemId: i.stockItemId ?? i.productId, unit: i.unit, name: i.productName })))
  if (badUnit) throw err(400, 'UNIT_NOT_CONVERTIBLE', unconvertibleUnitMessage(badUnit))

  let dueDate: string | null = so.due_date ?? null
  try { const d = parseDueDate(p.dueDate); if (d !== undefined) dueDate = d } catch (e) {
    if (e instanceof DueDateError) throw err(400, 'INVALID_DUE_DATE', e.message)
    throw e
  }
  let po: string | null = so.customer_po_number ?? null
  if (p.customerPoNumber !== undefined) {
    po = p.customerPoNumber === null ? null : (String(p.customerPoNumber).trim() || null)
    if (po && po.length > 50) throw err(400, 'INVALID_PO', 'เลขที่ PO ลูกค้าต้องไม่เกิน 50 ตัวอักษร')
  }

  const lines = items.map(i => ({ ...i, total: Number(i.quantity) * Number(i.unitPrice) * (1 - Number(i.discountPercent || 0) / 100) }))
  const calc = calcVat(lines.reduce((s, l) => s + l.total, 0), { rate, discountAmount: discount, inclusive: !!inclusive, extraCharge: extra })
  const oldTotal = r2(so.total_amount)
  const newTotal = r2(calc.totalAmount)
  const direction: SOEditChangeDirection = newTotal > oldTotal + EPS ? 'UP' : newTotal < oldTotal - EPS ? 'DOWN' : 'SAME'
  return {
    lines, calc, rate, inclusive, discount, extra, dueDate, po, oldTotal, newTotal, direction,
    extraLabel: extra > 0 ? (p.extraChargeLabel ?? so.extra_charge_label ?? 'ค่าขนส่ง') : null,
    deliveryDate: p.deliveryDate !== undefined ? (p.deliveryDate || null) : (so.delivery_date ?? null),
    notes: p.notes ?? so.notes ?? '',
  }
}

function assertAdvanceChoice(tenantId: string, soId: string, newTotal: number, p: ConfirmedSOEditPayload) {
  const adv = getAdvanceSummaryForSO(tenantId, soId)
  if (newTotal < adv.advanceReceivedAmount - EPS && !p.excessAdvanceAction) {
    throw err(409, 'ADVANCE_SETTLEMENT_REQUIRED', 'ยอดคำสั่งขายใหม่ต่ำกว่าเงินมัดจำที่รับไว้แล้ว กรุณาเลือกคืนเงินหรือเก็บเป็นเครดิตลูกค้า')
  }
}

/** ด่านรับคำขอแก้ไข: ตรวจสิทธิ์/เงื่อนไข แล้วทำเลยหรือส่งขออนุมัติ (ยอดลด) */
export function submitConfirmedSOEdit(tenantId: string, soId: string, actor: Actor, payload: ConfirmedSOEditPayload): ConfirmedSOEditResult {
  const so = loadSO(tenantId, soId)
  assertEditable(tenantId, so)
  if (findPendingRequest(tenantId, 'doc_edit', 'sales_orders', soId)) {
    throw err(409, 'EDIT_PENDING_APPROVAL', 'มีคำขอแก้ไขคำสั่งขายนี้รออนุมัติอยู่แล้ว')
  }
  if (!String(payload?.reason || '').trim()) throw err(400, 'REASON_REQUIRED', 'กรุณาระบุเหตุผลการแก้ไขรายการคำสั่งขาย')
  const prep = prepare(tenantId, so, payload)

  if (prep.direction !== 'DOWN') {
    if (!PRIVILEGED_UP.includes(String(actor.role))) {
      throw err(403, 'FORBIDDEN_ROLE', 'เฉพาะผู้จัดการหรือผู้ดูแลระบบเท่านั้นที่สามารถแก้ไขเพิ่มยอดคำสั่งขายที่ยืนยันแล้วได้โดยตรง')
    }
    return applyConfirmedSOEdit(tenantId, soId, actor, payload)
  }

  assertAdvanceChoice(tenantId, soId, prep.newTotal, payload)
  const gateArgs: CreateRequestArgs = {
    tenantId,
    user: { userId: actor.userId, email: actor.email || actor.userId, role: String(actor.role), departments: actor.departments, customPermissions: actor.customPermissions },
    category: 'doc_edit',
    refType: 'sales_orders',
    refId: soId,
    amount: prep.newTotal,
    description: `ขอแก้ไขลดยอดคำสั่งขาย ${so.so_number} (฿${prep.oldTotal.toLocaleString('th-TH')} → ฿${prep.newTotal.toLocaleString('th-TH')}) · เหตุผล: ${String(payload.reason).trim()}`,
    payload: { before: snapshot(tenantId, so), update: payload },
  }
  const pending = gateOrCreate(gateArgs)
  if (pending) {
    return { pending_approval: true, request_number: pending.request_number, approvalRequestId: pending.id, message: 'ส่งคำขอแก้ไขลดยอดคำสั่งขายให้ผู้อนุมัติแล้ว' }
  }
  const result = applyConfirmedSOEdit(tenantId, soId, actor, payload)
  recordAutoAction(gateArgs) // ผ่านเพราะ bypass/ไม่ต้องอนุมัติ — จดประวัติ (ไม่ throw)
  return result
}

/**
 * ลงมือแก้จริง (ทรานแซกชันเดียว): หัว + บรรทัด + ยอดจอง + log + คืน/เครดิตมัดจำส่วนเกิน
 * เรียกจาก submitConfirmedSOEdit (ทำเลย) และจาก executor อนุมัติ (approvalRequestId = คำขอที่อนุมัติ)
 * ตรวจสถานะ/ใบส่งของซ้ำทุกครั้ง — คำขอที่ค้างรออนุมัติอาจเจอ SO ที่เปลี่ยนไปแล้ว
 */
export function applyConfirmedSOEdit(
  tenantId: string, soId: string, actor: Actor, payload: ConfirmedSOEditPayload, approvalRequestId?: string | null
): { salesOrder: any; shortfall: any[]; editLogId: string; advanceCreditNotes: any[] } & ConfirmedSOEditResult {
  const so = loadSO(tenantId, soId)
  assertEditable(tenantId, so)
  const prep = prepare(tenantId, so, payload)
  assertAdvanceChoice(tenantId, soId, prep.newTotal, payload)
  const before = snapshot(tenantId, so)
  const now = new Date().toISOString()
  const logId = generateId()
  let shortfall: any[] = []
  let advanceCreditNotes: any[] = []

  db.transaction(() => {
    db.prepare(`UPDATE sales_orders SET delivery_date = ?, due_date = ?, customer_po_number = ?, subtotal = ?, discount_amount = ?,
        extra_charge_amount = ?, extra_charge_label = ?, tax_rate = ?, tax_amount = ?, total_amount = ?, vat_inclusive = ?, notes = ?, updated_at = ?
      WHERE id = ? AND tenant_id = ?`)
      .run(prep.deliveryDate, prep.dueDate, prep.po, prep.calc.subtotal, prep.discount, prep.extra, prep.extraLabel, prep.rate,
        prep.calc.taxAmount, prep.newTotal, prep.inclusive, prep.notes, now, soId, tenantId)

    // บรรทัดเดิม (id ตรง) แก้ที่เดิมเพื่อคง quotation_item_id / issued_unit_cost · ไม่มี id = บรรทัดใหม่ · บรรทัดที่หายไปลบทิ้ง
    const existing = db.prepare('SELECT id FROM sales_order_items WHERE sales_order_id = ? AND tenant_id = ?').all(soId, tenantId) as { id: string }[]
    const existingIds = new Set(existing.map(e => e.id))
    const keep = new Set<string>()
    const upd = db.prepare(`UPDATE sales_order_items SET stock_item_id = ?, product_name = ?, quantity = ?, unit = ?, unit_price = ?,
      discount_percent = ?, total_price = ?, notes = ? WHERE id = ? AND tenant_id = ?`)
    const ins = db.prepare(`INSERT INTO sales_order_items (id, tenant_id, sales_order_id, stock_item_id, product_id, product_name, quantity, unit,
      unit_price, discount_percent, total_price, notes) VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)`)
    for (const l of prep.lines) {
      const stockItemId = l.stockItemId ?? l.productId ?? null
      const args = [l.productName || null, l.quantity, l.unit || '', l.unitPrice, l.discountPercent || 0, l.total, l.notes || '']
      if (l.id && existingIds.has(l.id)) {
        keep.add(l.id)
        upd.run(stockItemId, ...args, l.id, tenantId)
      } else {
        ins.run(generateId(), tenantId, soId, stockItemId, ...args)
      }
    }
    for (const e of existing) {
      if (keep.has(e.id)) continue
      // ใบส่งของที่ยกเลิกแล้ว/ใบค้างส่งยังอ้าง FK อยู่ลบไม่ได้ → ล้างยอดแทน (บรรทัดจำนวน 0 ไม่นับจอง/ไม่นับเงิน)
      const ref = db.prepare(`SELECT 1 FROM delivery_order_items WHERE sales_order_item_id = ? UNION ALL
        SELECT 1 FROM backorder_items WHERE sales_order_item_id = ? LIMIT 1`).get(e.id, e.id)
      if (ref) db.prepare('UPDATE sales_order_items SET quantity = 0, total_price = 0, reserved_qty = 0 WHERE id = ? AND tenant_id = ?').run(e.id, tenantId)
      else db.prepare('DELETE FROM sales_order_items WHERE id = ? AND tenant_id = ?').run(e.id, tenantId)
    }

    shortfall = syncReservationsForSO(tenantId, soId)

    const after = snapshot(tenantId, loadSO(tenantId, soId))
    const actorName = actor.name || actor.email || actor.userId
    db.prepare(`INSERT INTO sales_order_edit_logs (id, tenant_id, sales_order_id, edited_by, edited_by_name, edited_at, approval_request_id,
        change_direction, old_total, new_total, reason, before_json, after_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(logId, tenantId, soId, actor.userId, actorName, now, approvalRequestId || null, prep.direction, prep.oldTotal, prep.newTotal,
        String(payload.reason || '').trim() || null, JSON.stringify(before), JSON.stringify(after))

    advanceCreditNotes = settleExcessAdvanceForSO(tenantId, soId, prep.newTotal,
      { userId: actor.userId, role: String(actor.role || '') }, payload.excessAdvanceAction,
      `แก้ไขรายการคำสั่งขาย ${so.so_number}: ${String(payload.reason || '').trim()}`)
    recomputeSalesOrderPaymentStatus(tenantId, soId)
  })()

  const salesOrder = {
    ...(db.prepare('SELECT * FROM sales_orders WHERE id = ? AND tenant_id = ?').get(soId, tenantId) as any),
    items: db.prepare('SELECT * FROM sales_order_items WHERE sales_order_id = ? AND tenant_id = ? ORDER BY rowid').all(soId, tenantId),
  }
  return { salesOrder, data: salesOrder, shortfall, editLogId: logId, advanceCreditNotes }
}

export function getSalesOrderEditLogs(tenantId: string, soId: string): SalesOrderEditLogEntry[] {
  const rows = db.prepare('SELECT * FROM sales_order_edit_logs WHERE tenant_id = ? AND sales_order_id = ? ORDER BY edited_at DESC, rowid DESC').all(tenantId, soId) as any[]
  return rows.map(r => ({
    id: r.id, editedBy: r.edited_by, editedByName: r.edited_by_name, editedAt: r.edited_at, approvalRequestId: r.approval_request_id,
    changeDirection: r.change_direction, oldTotal: r.old_total, newTotal: r.new_total, reason: r.reason,
    before: JSON.parse(r.before_json), after: JSON.parse(r.after_json),
  }))
}
