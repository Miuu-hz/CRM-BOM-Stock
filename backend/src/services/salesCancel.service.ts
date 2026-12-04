import db from '../db/sqlite'
import { gateOrCreate, CreateRequestArgs, GateUser } from './approvalGate.service'
import { voidReceipt, reverseSalesJournal, restoreStockForSO, soHasOut, reverseSoCogsForRestored, STOCK_DEDUCTED_STATUSES } from '../routes/sales/shared'
import { thaiDateStr, generateId } from '../utils/id'
import { roundQty } from '../utils/qty'
import { reverseVatEntryOnCancel } from './deliveryBilling.service'
import { reverseAdvanceApplicationsForInvoice, recomputeSalesOrderPaymentStatus, settleExcessAdvanceForSO } from './advancePayment.service'
import { syncReservationsForSO } from './stockReservation.service'
import type { ExcessAdvanceAction } from '../types/salesPhase2'

/**
 * ยกเลิก/void เอกสารขาย — เจ้าของสั่ง 2026-10-22 "ห้ามยกเลิกใบขายนอกจากการขออนุญาต"
 *
 * ทุกทาง (SO, ใบแจ้งหนี้, ใบเสร็จ, ใบลดหนี้) ผ่านประตูหมวด 'sales_cancel' ซึ่งต้องขออนุมัติเสมอ
 * (approvalGate.service ALWAYS_REQUIRED) — ADMIN/MASTER/OWNER ทำได้เลยแต่ถูกบันทึก (recordAutoAction)
 * คนอื่นได้ 202 + คำขอ แล้ว routes/approval.routes.ts เรียก executor ด้านล่างตอนอนุมัติ
 * ตรรกะยกเลิกจริงอยู่ที่นี่ที่เดียว ใช้ทั้งตอนทำเลย (ADMIN) และตอนอนุมัติ — ไม่มีสองชุด
 */

export type SalesCancelKind = 'sales_order' | 'invoice' | 'receipt' | 'credit_note' | 'delivery_order'

/** ยกเลิกไม่ได้ด้วยเหตุทางธุรกิจ — status = HTTP status, message ภาษาไทยส่งถึงหน้าจอตรง ๆ · code (ถ้ามี) ให้หน้าจอแยกกรณี เช่น INVOICE_HAS_PAYMENTS */
export class SalesCancelError extends Error {
  constructor(public status: number, message: string, public code?: string) {
    super(message)
  }
}

const KIND_LABEL: Record<SalesCancelKind, string> = {
  sales_order: 'คำสั่งขาย', invoice: 'ใบแจ้งหนี้', receipt: 'ใบเสร็จรับเงิน', credit_note: 'ใบลดหนี้', delivery_order: 'ใบส่งของ',
}
const KIND_REF_TYPE: Record<SalesCancelKind, string> = {
  sales_order: 'sales_orders', invoice: 'invoices', receipt: 'receipts', credit_note: 'credit_notes', delivery_order: 'delivery_orders',
}

/** งวดภาษีของวันที่เอกสารถูกปิดแล้วหรือยัง — คืน 'เดือน/ปี' ถ้าปิด (ตรรกะเดียวกับ journal.routes closedPeriodLabel) */
export function closedTaxPeriodOf(tenantId: string, date: string | null | undefined): string | null {
  if (!date) return null
  const ymd = String(date).split('T')[0].split(' ')[0]
  const [year, month] = ymd.split('-').map(Number)
  if (!year || !month) return null
  const period = db.prepare('SELECT status FROM tax_periods WHERE tenant_id = ? AND year = ? AND month = ?')
    .get(tenantId, year, month) as { status: string } | undefined
  return period?.status === 'CLOSED' ? `${month}/${year}` : null
}

export interface SalesCancelGateInput {
  tenantId: string
  user: GateUser
  kind: SalesCancelKind
  refId: string
  docNumber: string
  docDate?: string | null
  amount?: number
  reason?: unknown
  /** ยกเลิก SO ที่มีมัดจำค้าง: คืนเงิน/เก็บเป็นเครดิต — เก็บใน payload ให้ผู้อนุมัติ (executor) ปิดมัดจำตอนอนุมัติได้ */
  excessAdvanceAction?: ExcessAdvanceAction | null
}

/**
 * ด่านยกเลิกเอกสารขาย — pending ไม่ใช่ null = ต้องตอบ 202 แล้วหยุด
 * pending = null (ผู้อนุมัติทำเอง) → ยกเลิกเลย แล้ว recordAutoAction(gateArgs)
 * งวดภาษีที่ปิดแล้วไม่มีทางลัด — ไปทางเดียวกัน แต่ผู้อนุมัติเห็นใน payload/คำอธิบาย
 */
export function gateSalesCancel(input: SalesCancelGateInput): { pending: any | null; gateArgs: CreateRequestArgs } {
  const closed = closedTaxPeriodOf(input.tenantId, input.docDate)
  const reason = typeof input.reason === 'string' ? input.reason.trim().slice(0, 500) : ''
  const amount = Math.round(Math.abs(Number(input.amount) || 0) * 100) / 100
  const gateArgs: CreateRequestArgs = {
    tenantId: input.tenantId,
    user: input.user,
    category: 'sales_cancel',
    refType: KIND_REF_TYPE[input.kind],
    refId: input.refId,
    amount,
    description: `ขอยกเลิก${KIND_LABEL[input.kind]} ${input.docNumber} ยอด ฿${amount.toLocaleString()}`
      + (reason ? ` เนื่องจาก ${reason}` : '')
      + (closed ? ` ⚠️ เอกสารอยู่ในงวดภาษีที่ปิดแล้ว (${closed})` : ''),
    payload: {
      kind: input.kind, refId: input.refId, docNumber: input.docNumber, docDate: input.docDate || null,
      reason: reason || null, taxPeriodClosed: !!closed, taxPeriod: closed, severity: 'high',
      ...(input.excessAdvanceAction ? { excessAdvanceAction: input.excessAdvanceAction } : {}),
    },
  }
  return { pending: gateOrCreate(gateArgs), gateArgs }
}

/** body ของคำตอบ 202 — รูปเดียวกับหมวดอื่น (pending_approval + request_number) */
export function pendingCancelBody(pending: any, docNumber: string) {
  return {
    success: true,
    pending_approval: true,
    request_id: pending.id,
    request_number: pending.request_number,
    message: `ส่งคำขออนุมัติแล้ว (${pending.request_number}) — ${docNumber} จะถูกยกเลิกเมื่อผู้อนุมัติยืนยัน`,
  }
}

// ─── คำสั่งขาย ────────────────────────────────────────────────────────────────

/** SO ที่มีใบแจ้งหนี้ (ยังไม่ยกเลิก) ห้ามยกเลิก — คืนสต็อก/ต้นทุนแล้วแต่รายได้ยังค้างในงบ */
export function assertSalesOrderCancellable(tenantId: string, so: any) {
  if (!so) throw new SalesCancelError(404, 'Sales order not found')
  if (so.status === 'CANCELLED') throw new SalesCancelError(409, `คำสั่งขาย ${so.so_number} ถูกยกเลิกไปแล้ว`)
  if (so.status === 'COMPLETED') throw new SalesCancelError(400, `คำสั่งขาย ${so.so_number} เสร็จสิ้นแล้ว ยกเลิกไม่ได้`)
  const inv = db.prepare("SELECT invoice_number FROM invoices WHERE tenant_id = ? AND sales_order_id = ? AND status != 'CANCELLED' LIMIT 1")
    .get(tenantId, so.id) as any
  if (inv) {
    throw new SalesCancelError(409, `คำสั่งขาย ${so.so_number} มีใบแจ้งหนี้ ${inv.invoice_number} อยู่ — ยกเลิกใบแจ้งหนี้ก่อน แล้วจึงยกเลิกคำสั่งขาย`)
  }
}

/**
 * เปลี่ยนสถานะเป็น CANCELLED + คืนสต็อก/ต้นทุน + เลิกจอง ในทรานแซกชันเดียว
 * มีใบส่งของที่ยังไม่ยกเลิก → 409 (ยกเลิกใบส่งของก่อน — ใบที่ส่งแล้วยกเลิกผ่านประตู sales_cancel)
 * opts.excessAdvanceAction = ปิดมัดจำที่ยังไม่ถูกตัด (คืนเงิน/เก็บเป็นเครดิต) ในทรานแซกชันเดียวกัน — ไม่ส่ง = ไม่ปิดให้
 * (ทางตรงใน routes/sales/salesOrders.ts เรียก settleExcessAdvanceForSO เองหลังตัวนี้ ห้ามส่ง opts ซ้ำ ไม่งั้นปิดมัดจำสองรอบ)
 */
export function cancelSalesOrderNow(
  tenantId: string, soId: string,
  opts: { actorUserId?: string; actorRole?: string; reason?: string; excessAdvanceAction?: ExcessAdvanceAction | null } = {}
) {
  const so = db.prepare('SELECT * FROM sales_orders WHERE id = ? AND tenant_id = ?').get(soId, tenantId) as any
  assertSalesOrderCancellable(tenantId, so)
  if (db.prepare("SELECT 1 FROM delivery_orders WHERE tenant_id = ? AND sales_order_id = ? AND status != 'CANCELLED' LIMIT 1").get(tenantId, soId)) {
    throw new SalesCancelError(409, 'กรุณายกเลิกใบส่งของที่ผูกอยู่ก่อนยกเลิกคำสั่งขาย', 'HAS_ACTIVE_DO')
  }
  db.transaction(() => {
    db.prepare("UPDATE sales_orders SET status = 'CANCELLED', updated_at = ? WHERE id = ? AND tenant_id = ?")
      .run(new Date().toISOString(), soId, tenantId)
    // เคยตัดสต็อกแล้ว (สถานะหลังยืนยัน) หรือมี OUT จริงผ่านใบส่งของ → คืน (ไม่คืนของที่ไม่เคยตัด)
    if (STOCK_DEDUCTED_STATUSES.includes(so.status) || soHasOut(tenantId, so.id, so.so_number)) {
      restoreStockForSO(tenantId, so.id, so.so_number)
    }
    syncReservationsForSO(tenantId, soId) // CANCELLED → จอง 0 (idempotent)
    if (opts.excessAdvanceAction) {
      settleExcessAdvanceForSO(tenantId, soId, 0, { userId: opts.actorUserId || 'system', role: opts.actorRole || '' },
        opts.excessAdvanceAction, opts.reason || `ยกเลิกคำสั่งขาย ${so.so_number}`)
    }
  })()
  return db.prepare('SELECT * FROM sales_orders WHERE id = ? AND tenant_id = ?').get(soId, tenantId) as any
}

// ─── ใบแจ้งหนี้ ───────────────────────────────────────────────────────────────

/**
 * ยกเลิกไม่ได้ถ้า: ยกเลิกแล้ว · ชำระครบแล้ว (PAID เป็นสถานะสุดท้าย — ยกเลิกใบเสร็จก่อน; ยกเว้นใบกำกับจากบิล POS
 * ที่เกิดมาเป็น PAID และเป็นเอกสารล้วน) · มีใบลดหนี้ที่ออกแล้ว (journal ใบลดหนี้กลับรายได้ไปแล้วส่วนหนึ่ง
 * ถ้ากลับ journal ใบแจ้งหนี้ทั้งใบซ้ำอีก รายได้ถูกกลับเกินจริง)
 */
export function assertInvoiceCancellable(tenantId: string, inv: any) {
  if (!inv) throw new SalesCancelError(404, 'Invoice not found')
  if (inv.status === 'CANCELLED') throw new SalesCancelError(409, `ใบแจ้งหนี้ ${inv.invoice_number} ถูกยกเลิกไปแล้ว`)
  const offset = db.prepare(`
    SELECT o.offset_number FROM customer_offset_lines ol
    JOIN customer_offsets o ON o.id = ol.offset_id AND o.tenant_id = ol.tenant_id
    WHERE ol.tenant_id = ? AND ol.invoice_id = ? AND o.status = 'POSTED'
    LIMIT 1
  `).get(tenantId, inv.id) as { offset_number: string } | undefined
  if (offset) {
    throw new SalesCancelError(409, `ใบแจ้งหนี้ ${inv.invoice_number} มีใบหักกลบหนี้ ${offset.offset_number} อยู่ — ยกเลิกใบหักกลบหนี้ก่อน`)
  }
  // PAID จากการตัดมัดจำล้วน ๆ (ไม่มีใบเสร็จ paid_amount = 0) ยกเลิกได้ — กลับรายการตัดมัดจำให้เอง
  if (inv.status === 'PAID' && inv.pos_bill_id == null && Number(inv.paid_amount || 0) > 0.005) {
    throw new SalesCancelError(409, `ใบแจ้งหนี้ ${inv.invoice_number} ชำระครบแล้ว ยกเลิกไม่ได้ — ยกเลิกใบเสร็จรับเงินก่อน`)
  }
  const cn = db.prepare("SELECT cn_number FROM credit_notes WHERE tenant_id = ? AND invoice_id = ? AND status NOT IN ('DRAFT', 'CANCELLED') LIMIT 1")
    .get(tenantId, inv.id) as any
  if (cn) {
    throw new SalesCancelError(409, `ใบแจ้งหนี้ ${inv.invoice_number} มีใบลดหนี้ ${cn.cn_number} ที่ออกแล้ว — ยกเลิกใบลดหนี้ก่อน ไม่งั้นรายได้ถูกกลับรายการซ้ำ`)
  }
}

/**
 * ยกเลิกใบแจ้งหนี้: void ใบเสร็จทุกใบ + กลับ journal (เฉพาะใบที่ไม่ได้มาจากบิล POS — ใบ POS เป็นเอกสารล้วน
 * ดูคอมเมนต์เดิมใน invoices.ts) + ยกเลิกใบลดหนี้ DRAFT ที่ค้าง (ยังไม่ลงบัญชี ปล่อยไว้จะออกทีหลังได้)
 */
export function cancelInvoiceNow(tenantId: string, invoiceId: string, actorUserId = 'system') {
  const inv = db.prepare('SELECT * FROM invoices WHERE id = ? AND tenant_id = ?').get(invoiceId, tenantId) as any
  assertInvoiceCancellable(tenantId, inv)
  const now = new Date().toISOString()
  db.transaction(() => {
    // (ย้ายมาจาก invoices.ts PUT /:id/status) reverseSalesJournal() เป็น no-op ถ้าไม่เคยลง journal หรือกลับไปแล้ว
    // ⚠️ ใบที่ออกจากบิล POS (pos_bill_id ไม่เป็น null) เป็น "เอกสารล้วน" ไม่มี journal/vat_entries/
    // การตัดสต็อกของตัวเองเลย — ตอนปิดบิล POS ลงบัญชีไปครบแล้ว (ดู createInvoiceFromPosBill() ใน
    // services/salesBilling.service.ts) ถ้าอนาคตมีใครเผลอไปเพิ่ม journal ให้สายนี้ จะกลับรายการผิดตัวทันที
    // จึง reverse เฉพาะใบที่ไม่ได้มาจากบิล POS เท่านั้น ถ้าลูกค้าต้องคืนเงินจริงสำหรับบิล POS
    // ให้ไปยกเลิกที่บิล POS เอง (cancelPosBill() คืนสต็อก + กลับ journal ครบอยู่แล้ว)
    if (inv.pos_bill_id == null) {
      const so = inv.sales_order_id
        ? (db.prepare('SELECT so_number FROM sales_orders WHERE id = ? AND tenant_id = ?').get(inv.sales_order_id, tenantId) as any)
        : null
      const receiptRows = db.prepare('SELECT * FROM receipts WHERE invoice_id = ? AND tenant_id = ?').all(invoiceId, tenantId) as any[]
      for (const rc of receiptRows) voidReceipt(tenantId, rc)
      reverseSalesJournal(tenantId, invoiceId, inv.invoice_number, so?.so_number)
      // Phase 2: คืนมัดจำที่ตัดไป (กลับ ADVANCE_APPLY) + กลับภาษีขาย (vat_entries/tax_transactions: งวดเปิด = ลบ, งวดยื่นแล้ว = แถวติดลบ)
      reverseAdvanceApplicationsForInvoice(tenantId, invoiceId, thaiDateStr(), actorUserId)
      reverseVatEntryOnCancel(tenantId, 'INVOICE', invoiceId, inv.invoice_number, inv.customer_id, thaiDateStr())
      // คืนยอดที่ออกบิลแล้วรายบรรทัด — ใบที่ผูก DO / ใบ SO เดิม ใช้ invoice_items.sales_order_item_id เหมือนกัน
      const billed = db.prepare('SELECT sales_order_item_id AS id, quantity FROM invoice_items WHERE invoice_id = ? AND tenant_id = ? AND sales_order_item_id IS NOT NULL')
        .all(invoiceId, tenantId) as any[]
      for (const b of billed) {
        db.prepare('UPDATE sales_order_items SET invoiced_qty = MAX(0, invoiced_qty - ?) WHERE id = ? AND tenant_id = ?').run(b.quantity, b.id, tenantId)
      }
    }
    db.prepare("UPDATE credit_notes SET status = 'CANCELLED', updated_at = ? WHERE tenant_id = ? AND invoice_id = ? AND status = 'DRAFT'")
      .run(now, tenantId, invoiceId)
    db.prepare("UPDATE invoices SET status = 'CANCELLED', updated_at = ? WHERE id = ? AND tenant_id = ?").run(now, invoiceId, tenantId)
    if (inv.sales_order_id) recomputeSalesOrderPaymentStatus(tenantId, inv.sales_order_id)
  })()
  return db.prepare('SELECT * FROM invoices WHERE id = ? AND tenant_id = ?').get(invoiceId, tenantId) as any
}

// ─── ใบส่งของ ─────────────────────────────────────────────────────────────────

/** ใบส่งของ → ใบแจ้งหนี้ที่ออกอัตโนมัติ (ยังไม่ยกเลิก) */
function activeInvoiceOfDO(tenantId: string, doId: string): any {
  return db.prepare("SELECT * FROM invoices WHERE tenant_id = ? AND delivery_order_id = ? AND status != 'CANCELLED'").get(tenantId, doId)
}

/**
 * ยกเลิกใบส่งของที่ส่งแล้ว (DELIVERED) ได้ก็ต่อเมื่อใบแจ้งหนี้ของมัน (ถ้ามี) ไม่มีใบเสร็จ/ใบลดหนี้/ใบหักกลบหนี้ที่ยังไม่ยกเลิก
 * — ผู้เรียก (route) เรียกก่อนเข้าประตูอนุมัติ ไม่สร้างคำขอที่อนุมัติไม่ผ่าน
 */
export function assertDeliveryOrderCancellable(tenantId: string, d: any) {
  if (!d) throw new SalesCancelError(404, 'Delivery order not found')
  if (d.status === 'CANCELLED') throw new SalesCancelError(409, `ใบส่งของ ${d.do_number} ถูกยกเลิกไปแล้ว`)
  if (d.status !== 'DELIVERED') return
  const so = db.prepare('SELECT status, so_number FROM sales_orders WHERE id = ? AND tenant_id = ?').get(d.sales_order_id, tenantId) as any
  if (so && (so.status === 'CANCELLED' || so.status === 'COMPLETED')) {
    throw new SalesCancelError(409, `คำสั่งขาย ${so.so_number} สถานะ ${so.status} — ยกเลิกใบส่งของ ${d.do_number} ไม่ได้`)
  }
  const inv = activeInvoiceOfDO(tenantId, d.id)
  if (!inv) return
  const blocked = (db.prepare('SELECT 1 FROM receipts WHERE tenant_id = ? AND invoice_id = ? LIMIT 1').get(tenantId, inv.id)
    || db.prepare("SELECT 1 FROM credit_notes WHERE tenant_id = ? AND invoice_id = ? AND status NOT IN ('DRAFT', 'CANCELLED') LIMIT 1").get(tenantId, inv.id)
    || db.prepare(`SELECT 1 FROM customer_offset_lines ol JOIN customer_offsets o ON o.id = ol.offset_id AND o.tenant_id = ol.tenant_id
         WHERE ol.tenant_id = ? AND ol.invoice_id = ? AND o.status = 'POSTED' LIMIT 1`).get(tenantId, inv.id))
  if (blocked) {
    throw new SalesCancelError(409, `กรุณายกเลิกใบเสร็จรับเงินหรือใบลดหนี้ของใบแจ้งหนี้ ${inv.invoice_number} ก่อนยกเลิกใบส่งของ`, 'INVOICE_HAS_PAYMENTS')
  }
}

/**
 * ยกเลิกใบส่งของ — ยังไม่ส่ง (DRAFT/READY/SHIPPED) เปลี่ยนสถานะเฉย ๆ (ไม่มีผลสต็อก/บัญชี)
 * ส่งแล้ว (DELIVERED): คืนสต็อก (RETURN 'DO: x' ตาม OUT จริง) + กลับต้นทุนขายเท่าที่ DO นี้ลงไว้ + ลด delivered_qty + คืนสถานะ SO + จองใหม่
 * แล้วยกเลิกใบแจ้งหนี้ที่ออกอัตโนมัติต่อ (cancelInvoiceNow: กลับ journal/มัดจำ/VAT/invoiced_qty) — ทั้งหมดทรานแซกชันเดียว
 * ใช้ทั้งตอนผู้อนุมัติกดเอง (route) และตอนอนุมัติคำขอ sales_cancel (kind 'delivery_order')
 */
export function cancelDeliveryOrderNow(tenantId: string, doId: string, actorUserId: string, reason?: string)
  : { id: string; do_number: string; status: 'CANCELLED'; cancelledInvoiceId: string | null } {
  const d = db.prepare('SELECT * FROM delivery_orders WHERE id = ? AND tenant_id = ?').get(doId, tenantId) as any
  assertDeliveryOrderCancellable(tenantId, d)
  const now = new Date().toISOString()
  let cancelledInvoiceId: string | null = null

  db.transaction(() => {
    if (d.status === 'DELIVERED') {
      const so = db.prepare('SELECT * FROM sales_orders WHERE id = ? AND tenant_id = ?').get(d.sales_order_id, tenantId) as any
      const ref = `DO: ${d.do_number}`

      // คืนสต็อกตาม OUT ของใบนี้ที่ยังไม่ถูกคืน (SO เก่าไม่มี OUT ของ DO → ไม่มีอะไรคืน)
      const sums = (type: string) => db.prepare(`SELECT stock_item_id, source_line_id, SUM(quantity) AS q, SUM(COALESCE(movement_quantity, 0)) AS mq
        FROM stock_movements WHERE tenant_id = ? AND type = ? AND reference = ? GROUP BY stock_item_id, source_line_id`).all(tenantId, type, ref) as any[]
      const returned = new Map(sums('RETURN').map(r => [`${r.stock_item_id}|${r.source_line_id}`, Number(r.q) || 0]))
      let restoredAny = false
      for (const o of sums('OUT')) {
        const left = roundQty((Number(o.q) || 0) - (returned.get(`${o.stock_item_id}|${o.source_line_id}`) || 0))
        if (left <= 0) continue
        const soi = o.source_line_id
          ? (db.prepare('SELECT unit FROM sales_order_items WHERE id = ? AND tenant_id = ?').get(o.source_line_id, tenantId) as any) : null
        db.prepare('UPDATE stock_items SET quantity = quantity + ?, updated_at = ? WHERE id = ? AND tenant_id = ?').run(left, now, o.stock_item_id, tenantId)
        db.prepare(`INSERT INTO stock_movements (id, tenant_id, stock_item_id, type, quantity, movement_unit, movement_quantity, source_line_id, reference, notes, created_at, created_by)
          VALUES (?, ?, ?, 'RETURN', ?, ?, ?, ?, ?, ?, ?, ?)`).run(generateId(), tenantId, o.stock_item_id, left, soi?.unit || null,
          o.q > 0 ? (Number(o.mq) || 0) * left / Number(o.q) : null, o.source_line_id || null, ref, `ยกเลิกใบส่งของ ${d.do_number} - คืนสต็อกตามที่ตัดไปจริง`, now, actorUserId)
        restoredAny = true
      }
      if (restoredAny) {
        // กลับเฉพาะต้นทุนที่ DO ใบนี้ลงไว้ (SO_COGS ที่ source_number = เลข DO) — reverseSoCogsForRestored หักไม่เกินยอดค้างของ SO เอง
        const c = db.prepare(`SELECT COALESCE(SUM(total_debit), 0) AS v FROM journal_entries WHERE tenant_id = ? AND reference_type = 'SO_COGS'
          AND reference_id = ? AND source_number = ?`).get(tenantId, so.id, d.do_number) as any
        reverseSoCogsForRestored(tenantId, so.id, so.so_number, Number(c.v) || 0)
      }

      // ponytail: issued_unit_cost ของบรรทัด (ต้นทุนถัวเฉลี่ยตอนตัด) ไม่ถูกถอดค่าของ DO นี้ออก — ส่งซ้ำรอบใหม่จะถัวต่อจากค่าเดิม ถ้าต้องการต้นทุนเป๊ะ เก็บต้นทุนต่อ DO แยกตาราง
      // ลด delivered_qty (ใบแจ้งหนี้ → invoiced_qty ลดใน cancelInvoiceNow)
      for (const l of db.prepare('SELECT sales_order_item_id, quantity FROM delivery_order_items WHERE delivery_order_id = ? AND tenant_id = ?').all(doId, tenantId) as any[]) {
        if (l.sales_order_item_id) {
          db.prepare('UPDATE sales_order_items SET delivered_qty = MAX(0, delivered_qty - ?) WHERE id = ? AND tenant_id = ?').run(l.quantity, l.sales_order_item_id, tenantId)
        }
      }
      db.prepare("UPDATE delivery_orders SET status = 'CANCELLED', notes = ?, updated_at = ? WHERE id = ? AND tenant_id = ?")
        .run([d.notes, reason ? `ยกเลิก: ${reason}` : ''].filter(Boolean).join(' · ') || null, now, doId, tenantId)

      const soLines = db.prepare('SELECT quantity, delivered_qty FROM sales_order_items WHERE sales_order_id = ? AND tenant_id = ?').all(so.id, tenantId) as any[]
      const delivered = soLines.reduce((n, l) => n + Number(l.delivered_qty || 0), 0)
      const all = soLines.every(l => Number(l.delivered_qty) >= Number(l.quantity) - 1e-6)
      db.prepare('UPDATE sales_orders SET status = ?, updated_at = ? WHERE id = ? AND tenant_id = ?')
        .run(all ? 'DELIVERED' : delivered > 1e-6 ? 'PARTIAL' : 'CONFIRMED', now, so.id, tenantId)
      // ส่งไม่ครบอีกแล้ว → ใบค้างส่งที่ปิดไปเพราะส่งครบ ไม่ต้องเปิดคืน (ผู้ใช้ออก DO ใหม่จากของค้างส่งได้เลย)
      syncReservationsForSO(tenantId, so.id)

      const inv = activeInvoiceOfDO(tenantId, doId)
      if (inv) {
        cancelInvoiceNow(tenantId, inv.id, actorUserId)
        cancelledInvoiceId = inv.id
      }
    } else {
      db.prepare("UPDATE delivery_orders SET status = 'CANCELLED', notes = ?, updated_at = ? WHERE id = ? AND tenant_id = ?")
        .run([d.notes, reason ? `ยกเลิก: ${reason}` : ''].filter(Boolean).join(' · ') || null, now, doId, tenantId)
    }
  })()
  return { id: d.id, do_number: d.do_number, status: 'CANCELLED', cancelledInvoiceId }
}

// ─── ใบเสร็จรับเงิน ───────────────────────────────────────────────────────────

export function voidReceiptNow(tenantId: string, receiptId: string) {
  const receipt = db.prepare('SELECT * FROM receipts WHERE id = ? AND tenant_id = ?').get(receiptId, tenantId) as any
  if (!receipt) throw new SalesCancelError(404, 'Receipt not found')
  db.transaction(() => {
    voidReceipt(tenantId, receipt)
    // voidReceipt ตั้ง payment_status จากยอดชำระเงินสดอย่างเดียว — ใบที่ตัดมัดจำไปแล้วต้องเป็น PARTIAL ไม่ใช่ UNPAID · แล้วคิดสถานะ SO ใหม่จากยอดจริง
    const inv = db.prepare('SELECT id, sales_order_id, status, total_amount, balance_amount, advance_applied_amount FROM invoices WHERE id = ? AND tenant_id = ?')
      .get(receipt.invoice_id, tenantId) as any
    if (inv && inv.status !== 'CANCELLED') {
      if (Number(inv.advance_applied_amount || 0) > 0.005 && Number(inv.balance_amount) < Number(inv.total_amount) - 0.005) {
        db.prepare("UPDATE invoices SET payment_status = 'PARTIAL' WHERE id = ? AND tenant_id = ? AND payment_status = 'UNPAID'").run(inv.id, tenantId)
      }
      if (inv.sales_order_id) recomputeSalesOrderPaymentStatus(tenantId, inv.sales_order_id)
    }
  })()
}
