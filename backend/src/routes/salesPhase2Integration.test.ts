import { describe, it, expect } from 'vitest'
import express from 'express'
import request from 'supertest'
import db from '../db/sqlite'
import { generateId } from '../utils/id'
import { authenticate } from '../middleware/auth.middleware'
import { createTestUser } from '../test/testAuth'
import salesOrdersRouter from './sales/salesOrders'
import deliveryOrdersRouter from './sales/deliveryOrders'
import invoicesRouter from './sales/invoices'
import receiptsRouter from './sales/receipts'
import advanceReceiptsRouter from './sales/advanceReceipts'
import approvalRouter from './approval.routes'
import taxRouter from './tax.routes'
import receivablesRouter from './receivables.routes'
import journalSourceRouter from './journalSource.routes'
import type { Role } from '../config/roles'

/**
 * Sales Phase 2+3 integration (T4): จอง → มัดจำ → ส่งของทยอย → ใบแจ้งหนี้ตัดมัดจำ → VAT นับครั้งเดียว,
 * ยกเลิก DO/มัดจำ/แก้ลดยอดผ่านด่านอนุมัติ, ยืนยัน SO ผ่านอนุมัติไม่บล็อกเมื่อของไม่พอ — ผ่าน REST จริงทั้งสาย
 */
const app = express()
app.use(express.json())
app.use('/api', authenticate, advanceReceiptsRouter) // ก่อน /api/sales-orders (เหมือน sales/index.ts)
app.use('/api/sales-orders', authenticate, salesOrdersRouter)
app.use('/api/delivery-orders', authenticate, deliveryOrdersRouter)
app.use('/api/invoices', authenticate, invoicesRouter)
app.use('/api/receipts', authenticate, receiptsRouter)
app.use('/api/approval', approvalRouter)
app.use('/api/tax', taxRouter)
app.use('/api/receivables', receivablesRouter)
app.use('/api/journal', authenticate, journalSourceRouter)

const auth = (token: string) => ({ Authorization: `Bearer ${token}` })
const r2 = (n: number) => Math.round(n * 100) / 100

function tenant(stockQty = 100) {
  const master = createTestUser({ role: 'MASTER' })
  const t = master.tenantId
  db.prepare('INSERT INTO company_settings (tenant_id, name, allow_negative_stock, pos_bom_deduct, vat_registered) VALUES (?, ?, 0, 0, 1)').run(t, 'test')
  const user = (role: Role, depts: string[] = ['SALES']) => {
    const u = createTestUser({ role, tenantId: t })
    db.prepare('UPDATE users SET departments = ? WHERE id = ?').run(JSON.stringify(depts), u.userId)
    return u
  }
  const customerId = generateId()
  db.prepare(`INSERT INTO customers (id, tenant_id, code, name, type, contact_name, email, phone, city)
    VALUES (?, ?, ?, 'ลูกค้า', 'RETAIL', '-', '-', '-', '-')`).run(customerId, t, 'C-' + customerId.slice(0, 6))
  const stockId = generateId()
  db.prepare(`INSERT INTO stock_items (id, tenant_id, sku, name, category, quantity, unit, base_unit, unit_cost, location, status)
    VALUES (?, ?, ?, 'สินค้า', 'FINISHED', ?, 'pcs', 'pcs', 6, 'MAIN', 'ACTIVE')`).run(stockId, t, 'SKU-' + stockId.slice(0, 8), stockQty)
  return { t, master, user, customerId, stockId }
}
type T = ReturnType<typeof tenant>

/** SO 10 ชิ้น × 10 = 100 + VAT 7 = 107 (ราคาไม่รวม VAT) */
function seedSO(s: T, status = 'DRAFT') {
  const soId = generateId()
  db.prepare(`INSERT INTO sales_orders (id, tenant_id, so_number, customer_id, subtotal, tax_rate, tax_amount, total_amount, vat_inclusive, status)
    VALUES (?, ?, ?, ?, 100, 7, 7, 107, 0, ?)`).run(soId, s.t, 'SO-P2-' + soId.slice(0, 8), s.customerId, status)
  const soItemId = generateId()
  db.prepare(`INSERT INTO sales_order_items (id, tenant_id, sales_order_id, stock_item_id, product_name, quantity, unit, unit_price, total_price)
    VALUES (?, ?, ?, ?, 'สินค้า', 10, 'pcs', 10, 100)`).run(soItemId, s.t, soId, s.stockId)
  return { soId, soItemId }
}

async function confirmedSO(s: T) {
  const so = seedSO(s)
  const res = await request(app).put(`/api/sales-orders/${so.soId}/status`).set(auth(s.master.token)).send({ status: 'CONFIRMED' })
  expect(res.status, JSON.stringify(res.body)).toBe(200)
  return so
}

const advance = (s: T, soId: string, amount: number) =>
  request(app).post(`/api/sales-orders/${soId}/advance-receipts`).set(auth(s.master.token)).send({ amount, paymentMethod: 'CASH' })

async function deliver(s: T, so: { soId: string; soItemId: string }, qty: number) {
  // ponytail: ไม่ใช้ autoConfirm — handler โหลด deliveryBilling ด้วย require() ซึ่ง vitest(ESM) หาไฟล์ .ts ไม่เจอ (ของจริงรันผ่าน dist)
  const res = await request(app).post(`/api/sales-orders/${so.soId}/delivery-orders`).set(auth(s.master.token))
    .send({ items: [{ salesOrderItemId: so.soItemId, quantity: qty }] })
  expect(res.status, JSON.stringify(res.body)).toBe(201)
  const doId = res.body.data.id as string
  const c = await request(app).post(`/api/delivery-orders/${doId}/confirm`).set(auth(s.master.token)).send({})
  expect(c.status, JSON.stringify(c.body)).toBe(200)
  return doId
}

const decide = (token: string, reqId: string, decision = 'APPROVED') =>
  request(app).put(`/api/approval/requests/${reqId}/decision`).set(auth(token)).send({ decision })
const pendingOf = (refId: string) => db.prepare("SELECT * FROM approval_requests WHERE reference_id = ? AND status = 'PENDING'").get(refId) as any
const qtyOf = (id: string) => (db.prepare('SELECT quantity FROM stock_items WHERE id = ?').get(id) as any).quantity
const one = (sql: string, ...a: any[]) => db.prepare(sql).get(...a) as any
const vatSum = (t: string) => one(`SELECT COALESCE(SUM(vat_amount),0) v, COALESCE(SUM(base_amount),0) b FROM vat_entries WHERE tenant_id = ? AND is_output_vat = 1`, t)
const txSum = (t: string) => one(`SELECT COALESCE(SUM(tax_amount),0) v, COALESCE(SUM(base_amount),0) b FROM tax_transactions WHERE tenant_id = ? AND transaction_type = 'VAT_OUTPUT'`, t)

describe('Sales Phase 2+3 integration', () => {
  it('1) จอง → มัดจำ 50% → DO1 ตัดมัดจำ → DO2 → รับส่วนที่เหลือ: VAT นับครั้งเดียว + /tax/sync ตรง vat_entries', async () => {
    const s = tenant()
    const so = await confirmedSO(s)
    expect(one('SELECT reserved_qty FROM sales_order_items WHERE id = ?', so.soItemId).reserved_qty).toBe(10)
    expect(qtyOf(s.stockId)).toBe(100) // ยืนยัน = จอง ไม่ตัดสต็อก

    const adv = await advance(s, so.soId, 53.5)
    expect(adv.status, JSON.stringify(adv.body)).toBe(201)

    await deliver(s, so, 5) // DO1 → INV1 ตัดมัดจำทั้งก้อน
    const inv1 = one("SELECT * FROM invoices WHERE sales_order_id = ? AND status != 'CANCELLED'", so.soId)
    expect(inv1.advance_applied_amount).toBe(53.5)
    expect(inv1.gross_tax_amount).toBe(3.5)
    expect(inv1.tax_amount).toBe(0) // VAT เก็บไปแล้วตอนรับมัดจำ
    expect(inv1.balance_amount).toBe(0)

    await deliver(s, so, 5) // DO2 → INV2 เก็บเงินที่เหลือ
    const inv2 = one("SELECT * FROM invoices WHERE sales_order_id = ? AND status != 'CANCELLED' AND id != ?", so.soId, inv1.id)
    expect(inv2.tax_amount).toBe(3.5)
    expect(inv2.balance_amount).toBe(53.5)
    const rc = await request(app).post('/api/receipts').set(auth(s.master.token))
      .send({ invoiceId: inv2.id, amount: 53.5, paymentMethod: 'CASH' })
    expect(rc.status, JSON.stringify(rc.body)).toBe(201)

    const so1 = one('SELECT status, payment_status FROM sales_orders WHERE id = ?', so.soId)
    expect(so1.payment_status).toBe('PAID')
    expect(['DELIVERED', 'COMPLETED']).toContain(so1.status)
    expect(qtyOf(s.stockId)).toBe(90)

    // VAT นับครั้งเดียว: มัดจำ 3.50 + INV2 3.50 = 7.00 (INV1 ไม่มี VAT สุทธิ)
    expect(r2(vatSum(s.t).v)).toBe(7)
    expect((await request(app).post('/api/tax/sync').set(auth(s.master.token))).status).toBe(200)
    expect(r2(txSum(s.t).v)).toBe(r2(vatSum(s.t).v))
    expect(r2(txSum(s.t).b)).toBe(r2(vatSum(s.t).b))
    expect(r2(txSum(s.t).b)).toBe(100)
    expect(one("SELECT COUNT(*) c FROM tax_transactions WHERE tenant_id = ? AND source_type = 'ADVANCE_RECEIPT'", s.t).c).toBe(1)
    // sync ซ้ำไม่ทำให้ยอดเปลี่ยน
    await request(app).post('/api/tax/sync').set(auth(s.master.token))
    expect(r2(txSum(s.t).v)).toBe(7)

    // deal timeline: มีด่าน advance, หลาย DO/INV, ยอดค้างสุทธิ 0
    const tl = await request(app).get(`/api/receivables/deal-timeline/${so.soId}`).set(auth(s.master.token))
    expect(tl.status, JSON.stringify(tl.body)).toBe(200)
    const st = (k: string) => tl.body.data.stages.find((x: any) => x.key === k)
    expect(st('advance').done).toBe(true)
    expect(st('delivery').count).toBe(2)
    expect(st('invoice').count).toBe(2)
    expect(tl.body.data.summary.outstandingAmount).toBe(0)

    // สมุดรายวันของมัดจำ/ตัดมัดจำย้อนถึงเอกสารต้นทางได้
    const advRow = one("SELECT id FROM advance_receipts WHERE sales_order_id = ?", so.soId)
    const je = one("SELECT id FROM journal_entries WHERE tenant_id = ? AND reference_type = 'ADVANCE_RECEIPT' AND reference_id = ?", s.t, advRow.id)
    const src = await request(app).get(`/api/journal/${je.id}/source`).set(auth(s.master.token))
    expect(src.body.data.kind).toBe('ADVANCE_RECEIPT')
    const jeApply = one("SELECT id FROM journal_entries WHERE tenant_id = ? AND reference_type = 'ADVANCE_APPLY' AND reference_id = ?", s.t, inv1.id)
    const src2 = await request(app).get(`/api/journal/${jeApply.id}/source`).set(auth(s.master.token))
    expect(src2.body.data.kind).toBe('INVOICE')
    expect(src2.body.data.docNumber).toBe(inv1.invoice_number)
  })

  it('2) MANAGER ยกเลิก DO ที่ส่งแล้ว → 202 · อนุมัติแล้วกลับสต็อก/ใบแจ้งหนี้/VAT', async () => {
    const s = tenant()
    const so = await confirmedSO(s)
    await advance(s, so.soId, 53.5)
    const doId = await deliver(s, so, 10)
    expect(qtyOf(s.stockId)).toBe(90)
    const inv = one("SELECT id FROM invoices WHERE sales_order_id = ? AND status != 'CANCELLED'", so.soId)

    const mgr = s.user('MANAGER')
    const res = await request(app).put(`/api/delivery-orders/${doId}/status`).set(auth(mgr.token)).send({ status: 'CANCELLED', reason: 'ลูกค้าเลื่อนส่ง' })
    expect(res.status, JSON.stringify(res.body)).toBe(202)
    const pending = pendingOf(doId)
    expect(JSON.parse(pending.payload).kind).toBe('delivery_order')

    const ok = await decide(s.master.token, pending.id)
    expect(ok.status, JSON.stringify(ok.body)).toBe(200)
    expect(one('SELECT status FROM delivery_orders WHERE id = ?', doId).status).toBe('CANCELLED')
    expect(one('SELECT status FROM invoices WHERE id = ?', inv.id).status).toBe('CANCELLED')
    expect(qtyOf(s.stockId)).toBe(100)
    // VAT: เหลือเฉพาะของใบรับมัดจำ (ใบแจ้งหนี้ที่ยกเลิกถูกกลับ) และมัดจำกลับมาใช้ตัดได้อีก
    expect(r2(vatSum(s.t).v)).toBe(3.5)
    const adv = one('SELECT remaining_amount, applied_amount FROM advance_receipts WHERE sales_order_id = ?', so.soId)
    expect(adv.applied_amount).toBe(0)
    expect(adv.remaining_amount).toBe(53.5)
    await request(app).post('/api/tax/sync').set(auth(s.master.token))
    expect(r2(txSum(s.t).v)).toBe(3.5) // sync ไม่ปลุกใบที่ยกเลิกกลับมา
  })

  it('3) MANAGER ยกเลิกใบรับมัดจำ → 202 · อนุมัติแล้วยกเลิกจริง + VAT มัดจำถูกกลับ', async () => {
    const s = tenant()
    const so = await confirmedSO(s)
    const adv = await advance(s, so.soId, 53.5)
    const advId = adv.body.data.id as string
    await request(app).post('/api/tax/sync').set(auth(s.master.token))
    expect(r2(txSum(s.t).v)).toBe(3.5)

    const mgr = s.user('MANAGER')
    const res = await request(app).delete(`/api/advance-receipts/${advId}`).set(auth(mgr.token)).send({ reason: 'ลูกค้ายกเลิก' })
    expect(res.status, JSON.stringify(res.body)).toBe(202)
    const pending = pendingOf(advId)
    expect(JSON.parse(pending.payload).kind).toBe('advance_receipt')

    const ok = await decide(s.master.token, pending.id)
    expect(ok.status, JSON.stringify(ok.body)).toBe(200)
    expect(one('SELECT status FROM advance_receipts WHERE id = ?', advId).status).toBe('CANCELLED')
    expect(r2(vatSum(s.t).v)).toBe(0)
    await request(app).post('/api/tax/sync').set(auth(s.master.token))
    expect(r2(txSum(s.t).v)).toBe(0)
  })

  it('4) ลดยอด SO ที่ยืนยันแล้ว → 202 · อนุมัติแล้วแก้รายการ + จดประวัติ', async () => {
    const s = tenant()
    const so = await confirmedSO(s)
    const mgr = s.user('MANAGER')
    db.prepare(`INSERT INTO approval_settings (id, tenant_id, role, module_type, approval_required, auto_approve_threshold)
      VALUES (?, ?, 'MANAGER', 'doc_edit', 1, 0)`).run(generateId(), s.t)
    const body = {
      reason: 'ลูกค้าลดจำนวน',
      items: [{ id: so.soItemId, stockItemId: s.stockId, productName: 'สินค้า', quantity: 5, unit: 'pcs', unitPrice: 10 }],
    }
    const res = await request(app).put(`/api/sales-orders/${so.soId}/confirmed-items`).set(auth(mgr.token)).send(body)
    expect(res.status, JSON.stringify(res.body)).toBe(202)
    expect(one('SELECT total_amount FROM sales_orders WHERE id = ?', so.soId).total_amount).toBe(107) // ยังไม่แก้จนกว่าอนุมัติ
    const pending = pendingOf(so.soId)
    expect(pending.module_type).toBe('doc_edit')

    const ok = await decide(s.master.token, pending.id)
    expect(ok.status, JSON.stringify(ok.body)).toBe(200)
    expect(one('SELECT total_amount FROM sales_orders WHERE id = ?', so.soId).total_amount).toBe(53.5)
    expect(one('SELECT quantity, reserved_qty FROM sales_order_items WHERE id = ?', so.soItemId)).toMatchObject({ quantity: 5, reserved_qty: 5 })
    const log = one('SELECT * FROM sales_order_edit_logs WHERE sales_order_id = ?', so.soId)
    expect(log.approval_request_id).toBe(pending.id)
    expect(log.change_direction).toBe('DOWN')
    expect(one('SELECT status FROM approval_requests WHERE id = ?', pending.id).status).toBe('EXECUTED')
  })

  it('5) ยืนยัน SO ผ่านอนุมัติ ไม่บล็อกเมื่อของไม่พอ ไม่ตัดสต็อก และคืน shortfall', async () => {
    const s = tenant(0) // on_hand = 0
    const user = s.user('USER')
    db.prepare(`INSERT INTO approval_settings (id, tenant_id, role, module_type, approval_required, auto_approve_threshold)
      VALUES (?, ?, 'USER', 'sales_order', 1, 0)`).run(generateId(), s.t)
    const so = seedSO(s)
    const res = await request(app).put(`/api/sales-orders/${so.soId}/status`).set(auth(user.token)).send({ status: 'CONFIRMED' })
    expect(res.status, JSON.stringify(res.body)).toBe(202)
    expect(one('SELECT status FROM sales_orders WHERE id = ?', so.soId).status).toBe('PENDING_APPROVAL')

    const ok = await decide(s.master.token, pendingOf(so.soId).id)
    expect(ok.status, JSON.stringify(ok.body)).toBe(200)
    expect(one('SELECT status FROM sales_orders WHERE id = ?', so.soId).status).toBe('CONFIRMED')
    expect(qtyOf(s.stockId)).toBe(0)
    expect(one("SELECT COUNT(*) c FROM stock_movements WHERE tenant_id = ? AND reference LIKE 'SO:%'", s.t).c).toBe(0)
    expect(one('SELECT reserved_qty FROM sales_order_items WHERE id = ?', so.soItemId).reserved_qty).toBe(10)
    expect(Array.isArray(ok.body.shortfall)).toBe(true)
    expect(ok.body.shortfall.length).toBe(1)
    expect(ok.body.shortfall[0].stockItemId).toBe(s.stockId)
  })
})
