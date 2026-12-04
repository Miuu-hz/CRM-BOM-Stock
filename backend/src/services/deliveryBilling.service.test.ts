import { describe, it, expect } from 'vitest'
import express from 'express'
import request from 'supertest'
import db from '../db/sqlite'
import { generateId, thaiDateStr } from '../utils/id'
import { authenticate } from '../middleware/auth.middleware'
import { createTestUser } from '../test/testAuth'
import deliveryOrdersRouter from '../routes/sales/deliveryOrders'
import { createDeliveryOrderForSO } from '../routes/sales/shared'
import { syncReservationsForSO } from './stockReservation.service'
import { createAdvanceReceipt } from './advancePayment.service'
import { confirmDeliveryOrder } from './deliveryBilling.service'
import { cancelDeliveryOrderNow, cancelInvoiceNow, SalesCancelError } from './salesCancel.service'
import { createInvoiceFromSO, recordCustomerPayment, SalesBillingError } from './salesBilling.service'

const r2 = (n: number) => Math.round(n * 100) / 100

const app = express()
app.use(express.json())
app.use('/api/delivery-orders', authenticate, deliveryOrdersRouter)

// ───────────── seed (SQL ตรง ๆ) ─────────────

function seedCustomer(t: string) {
  const id = generateId()
  db.prepare(`INSERT INTO customers (id, code, name, type, contact_name, email, phone, city, tenant_id)
    VALUES (?, ?, 'ลูกค้าทดสอบส่งของ', 'RETAIL', 'x', 'x@example.com', '0800000000', 'BKK', ?)`).run(id, 'CUS-' + id.slice(0, 8), t)
  return id
}

function seedItem(t: string, qty: number, cost = 400) {
  const id = generateId()
  db.prepare(`INSERT INTO stock_items (id, tenant_id, sku, name, category, quantity, unit, base_unit, unit_cost, location, status)
    VALUES (?, ?, ?, 'สินค้าทดสอบ', 'FINISHED', ?, 'pcs', 'pcs', ?, 'W', 'ACTIVE')`).run(id, t, 'SKU-' + id.slice(0, 8), qty, cost)
  return id
}

/** SO แยก VAT 7%: ยอด = (บรรทัดรวม + ค่าขนส่ง − ส่วนลด) × 1.07 */
function seedSO(t: string, o: { lines: Array<{ qty: number; price: number; itemId: string }>; discount?: number; extra?: number; legacy?: 0 | 1; status?: string }) {
  const customerId = seedCustomer(t)
  const raw = o.lines.reduce((s, l) => s + l.qty * l.price, 0)
  const discount = o.discount || 0, extra = o.extra || 0
  const base = raw + extra - discount
  const tax = r2(base * 0.07)
  const soId = generateId()
  db.prepare(`INSERT INTO sales_orders (id, tenant_id, so_number, customer_id, subtotal, discount_amount, extra_charge_amount, extra_charge_label,
    tax_rate, tax_amount, total_amount, vat_inclusive, legacy_stock_deducted, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, 7, ?, ?, 0, ?, ?)`)
    .run(soId, t, 'SO-DB-' + soId.slice(0, 8), customerId, raw, discount, extra, extra > 0 ? 'ค่าขนส่ง' : null, tax, r2(base + tax), o.legacy || 0, o.status || 'CONFIRMED')
  const lineIds = o.lines.map(l => {
    const id = generateId()
    db.prepare(`INSERT INTO sales_order_items (id, tenant_id, sales_order_id, stock_item_id, product_name, quantity, unit, unit_price, total_price)
      VALUES (?, ?, ?, ?, 'สินค้าทดสอบ', ?, 'pcs', ?, ?)`).run(id, t, soId, l.itemId, l.qty, l.price, l.qty * l.price)
    return id
  })
  return { soId, customerId, lineIds, total: r2(base + tax), tax }
}

const mkDO = (t: string, soId: string, items?: Array<{ salesOrderItemId: string; quantity: number }>) =>
  createDeliveryOrderForSO(t, soId, { createdBy: 'u1', status: 'SHIPPED', items })!.id

const confirm = (t: string, doId: string) => confirmDeliveryOrder(t, doId, 'u1')

// ───────────── อ่านผล ─────────────

const gl = (t: string, code: string) => {
  const r = db.prepare(`SELECT COALESCE(SUM(jl.debit), 0) AS d, COALESCE(SUM(jl.credit), 0) AS c FROM journal_lines jl
    JOIN accounts a ON a.id = jl.account_id WHERE jl.tenant_id = ? AND a.code = ?`).get(t, code) as any
  return { debit: r2(r.d), credit: r2(r.c), net: r2(r.d - r.c) }
}

function journalOf(t: string, refType: string, refId: string) {
  const je = db.prepare('SELECT * FROM journal_entries WHERE tenant_id = ? AND reference_type = ? AND reference_id = ?').get(t, refType, refId) as any
  expect(je, `${refType} journal`).toBeTruthy()
  const lines = db.prepare(`SELECT a.code, jl.debit, jl.credit FROM journal_lines jl JOIN accounts a ON a.id = jl.account_id
    WHERE jl.journal_entry_id = ?`).all(je.id) as any[]
  expect(r2(lines.reduce((s, l) => s + l.debit, 0))).toBe(r2(lines.reduce((s, l) => s + l.credit, 0)))
  return (code: string) => ({
    debit: r2(lines.filter(l => l.code === code).reduce((s, l) => s + l.debit, 0)),
    credit: r2(lines.filter(l => l.code === code).reduce((s, l) => s + l.credit, 0)),
  })
}

const noJournal = (t: string, refType: string, refId: string) =>
  !db.prepare('SELECT 1 FROM journal_entries WHERE tenant_id = ? AND reference_type = ? AND reference_id = ?').get(t, refType, refId)

const vatRows = (t: string, docId: string) => db.prepare('SELECT * FROM vat_entries WHERE tenant_id = ? AND document_id = ?').all(t, docId) as any[]
const stockQty = (id: string) => (db.prepare('SELECT quantity FROM stock_items WHERE id = ?').get(id) as any).quantity as number
const soRow = (id: string) => db.prepare('SELECT * FROM sales_orders WHERE id = ?').get(id) as any
const lineRow = (id: string) => db.prepare('SELECT * FROM sales_order_items WHERE id = ?').get(id) as any
const invSeq = (t: string) => db.prepare("SELECT last_number FROM document_sequences WHERE tenant_id = ? AND doc_type = 'INVOICE'").get(t) as any
const catchErr = (fn: () => unknown): any => { try { fn() } catch (e) { return e } return null }

describe('ยืนยัน DO → ออกใบแจ้งหนี้ + ตัดมัดจำ (worked checks)', () => {
  it('(a) มัดจำเต็ม 10,700 แล้วส่งทั้งใบ: AR หักล้าง 0, รายได้ 10,000, VAT ลงครั้งเดียวตอนรับมัดจำ, ใบ PAID', () => {
    const t = generateId()
    const item = seedItem(t, 10)
    const so = seedSO(t, { lines: [{ qty: 10, price: 1000, itemId: item }] })
    syncReservationsForSO(t, so.soId)
    createAdvanceReceipt(t, so.soId, 'u1', { amount: 10700, paymentMethod: 'CASH' })

    const res = confirm(t, mkDO(t, so.soId))
    const inv = res.invoice
    expect([inv.total_amount, inv.gross_tax_amount, inv.tax_amount, inv.advance_applied_amount, inv.advance_base_amount, inv.advance_vat_amount, inv.balance_amount])
      .toEqual([10700, 700, 0, 10700, 10000, 700, 0])
    expect([inv.status, inv.payment_status]).toEqual(['PAID', 'PAID'])
    expect(res.advanceAppliedAmount).toBe(10700)

    const j = journalOf(t, 'INVOICE', inv.id)
    expect(j('1104')).toEqual({ debit: 10000, credit: 0 })
    expect(j('4101')).toEqual({ debit: 0, credit: 10000 })
    expect(j('2104')).toEqual({ debit: 0, credit: 0 })
    expect(journalOf(t, 'ADVANCE_APPLY', inv.id)('1104')).toEqual({ debit: 0, credit: 10000 })
    expect(gl(t, '1104').net).toBe(0)
    expect(gl(t, '2108').net).toBe(0)

    expect(vatRows(t, inv.id)).toHaveLength(0) // VAT ลงที่ใบรับมัดจำแล้ว ใบแจ้งหนี้ไม่ลงซ้ำ
    const all = db.prepare("SELECT COUNT(*) AS n, SUM(vat_amount) AS v FROM vat_entries WHERE tenant_id = ?").get(t) as any
    expect([all.n, all.v]).toEqual([1, 700])
    expect(soRow(so.soId).payment_status).toBe('PAID')
  })

  it('(b) มัดจำ 5,350 แล้วใบ 10,700: VAT สุทธิ 350, AR Dr 10,350 / Cr 5,000 = ยอดค้าง 5,350', () => {
    const t = generateId()
    const item = seedItem(t, 10)
    const so = seedSO(t, { lines: [{ qty: 10, price: 1000, itemId: item }] })
    syncReservationsForSO(t, so.soId)
    createAdvanceReceipt(t, so.soId, 'u1', { amount: 5350, paymentMethod: 'CASH' })

    const inv = confirm(t, mkDO(t, so.soId)).invoice
    expect([inv.total_amount, inv.gross_tax_amount, inv.tax_amount, inv.advance_applied_amount, inv.balance_amount]).toEqual([10700, 700, 350, 5350, 5350])
    expect([inv.status, inv.payment_status]).toEqual(['ISSUED', 'PARTIAL'])

    const j = journalOf(t, 'INVOICE', inv.id)
    expect(j('1104')).toEqual({ debit: 10350, credit: 0 })
    expect(j('4101')).toEqual({ debit: 0, credit: 10000 })
    expect(j('2104')).toEqual({ debit: 0, credit: 350 })
    expect(journalOf(t, 'ADVANCE_APPLY', inv.id)('2108')).toEqual({ debit: 5000, credit: 0 })
    expect(gl(t, '1104').net).toBe(inv.balance_amount)

    const v = vatRows(t, inv.id)
    expect(v).toHaveLength(1)
    expect([v[0].base_amount, v[0].vat_amount, v[0].total_amount]).toEqual([5000, 350, 5350])
    expect(soRow(so.soId).payment_status).toBe('PARTIAL')
  })

  it('(c) ไม่มีมัดจำ: ยอด journal/VAT เท่าใบแจ้งหนี้เดิมทุกบาท', () => {
    const t = generateId()
    const item = seedItem(t, 10)
    const so = seedSO(t, { lines: [{ qty: 10, price: 1000, itemId: item }] })
    syncReservationsForSO(t, so.soId)

    const inv = confirm(t, mkDO(t, so.soId)).invoice
    expect([inv.total_amount, inv.tax_amount, inv.advance_applied_amount, inv.balance_amount]).toEqual([10700, 700, 0, 10700])
    expect([inv.status, inv.payment_status]).toEqual(['ISSUED', 'UNPAID'])
    const j = journalOf(t, 'INVOICE', inv.id)
    expect(j('1104')).toEqual({ debit: 10700, credit: 0 })
    expect(j('4101')).toEqual({ debit: 0, credit: 10000 })
    expect(j('2104')).toEqual({ debit: 0, credit: 700 })
    expect(noJournal(t, 'ADVANCE_APPLY', inv.id)).toBe(true)
    const v = vatRows(t, inv.id)
    expect([v[0].base_amount, v[0].vat_amount, v[0].total_amount]).toEqual([10000, 700, 10700])
    expect(inv.invoice_number).toMatch(/^INV-\d{4}-00001$/)
  })
})

describe('DO ทยอยส่ง 2 ใบ + ส่วนลด/ค่าขนส่งหัวบิล', () => {
  it('ผลรวม 2 ใบแจ้งหนี้ = ยอด SO เป๊ะสตางค์, ตัดสต็อกรายใบ, คืนจองรายใบ, SO PARTIAL → DELIVERED', () => {
    const t = generateId()
    const item = seedItem(t, 10, 400)
    const so = seedSO(t, { lines: [{ qty: 10, price: 1000, itemId: item }], discount: 500, extra: 200 })
    expect(so.total).toBe(10379)
    syncReservationsForSO(t, so.soId)
    expect(lineRow(so.lineIds[0]).reserved_qty).toBe(10)

    const do1 = mkDO(t, so.soId, [{ salesOrderItemId: so.lineIds[0], quantity: 4 }])
    const do2 = mkDO(t, so.soId, [{ salesOrderItemId: so.lineIds[0], quantity: 6 }])

    const r1 = confirm(t, do1)
    expect(stockQty(item)).toBe(6)
    expect(lineRow(so.lineIds[0]).reserved_qty).toBe(6)
    expect(lineRow(so.lineIds[0]).delivered_qty).toBe(4)
    expect(lineRow(so.lineIds[0]).invoiced_qty).toBe(4)
    expect(soRow(so.soId).status).toBe('PARTIAL')
    expect([r1.invoice.total_amount, r1.invoice.gross_tax_amount, r1.invoice.discount_amount, r1.invoice.extra_charge_amount]).toEqual([4280, 280, 200, 200])

    const r2_ = confirm(t, do2)
    expect(stockQty(item)).toBe(0)
    expect(lineRow(so.lineIds[0]).reserved_qty).toBe(0)
    expect(soRow(so.soId).status).toBe('DELIVERED')
    expect([r2_.invoice.total_amount, r2_.invoice.gross_tax_amount, r2_.invoice.discount_amount, r2_.invoice.extra_charge_amount]).toEqual([6099, 399, 300, 0])

    const sum = db.prepare(`SELECT SUM(total_amount) AS t, SUM(gross_tax_amount) AS v, SUM(discount_amount) AS d, SUM(extra_charge_amount) AS e, SUM(subtotal) AS s
      FROM invoices WHERE tenant_id = ? AND sales_order_id = ? AND status != 'CANCELLED'`).get(t, so.soId) as any
    expect([r2(sum.t), r2(sum.v), r2(sum.d), r2(sum.e), r2(sum.s)]).toEqual([10379, 679, 500, 200, 10000])

    // OUT ผูกเลข DO + ต้นทุนรายใบ (400/หน่วย) ลง SO_COGS อ้างเลข DO
    const outs = db.prepare("SELECT reference, quantity, source_line_id FROM stock_movements WHERE tenant_id = ? AND type = 'OUT' ORDER BY created_at, rowid").all(t) as any[]
    expect(outs.map(o => o.quantity)).toEqual([4, 6])
    expect(outs.every(o => /^DO: /.test(o.reference) && o.source_line_id === so.lineIds[0])).toBe(true)
    const cogs = db.prepare("SELECT source_number, total_debit FROM journal_entries WHERE tenant_id = ? AND reference_type = 'SO_COGS' ORDER BY rowid").all(t) as any[]
    expect(cogs.map(c => c.total_debit)).toEqual([1600, 2400])
    expect(gl(t, '5101').debit).toBe(4000)
    expect(gl(t, '1107').credit).toBe(4000)
  })
})

describe('DO_STOCK_SHORT', () => {
  it('allow_negative_stock = 0 → 409 ไม่แตะอะไรและไม่เผาเลข INV · = 1 → ผ่านและสต็อกติดลบ', () => {
    const t = generateId()
    db.prepare('INSERT INTO company_settings (tenant_id, name, allow_negative_stock) VALUES (?, ?, 0)').run(t, 'test')
    const item = seedItem(t, 2)
    const so = seedSO(t, { lines: [{ qty: 5, price: 1000, itemId: item }] })
    syncReservationsForSO(t, so.soId)
    const doId = mkDO(t, so.soId)

    const e = catchErr(() => confirm(t, doId))
    expect(e.code).toBe('DO_STOCK_SHORT')
    expect(e.status).toBe(409)
    expect(e.message).toContain('สินค้าทดสอบ')
    expect(e.details.items[0]).toMatchObject({ needBaseQty: 5, onHandQty: 2, shortQty: 3, baseUnit: 'pcs' })
    expect(stockQty(item)).toBe(2)
    expect((db.prepare('SELECT status FROM delivery_orders WHERE id = ?').get(doId) as any).status).toBe('SHIPPED')
    expect(db.prepare('SELECT COUNT(*) AS n FROM invoices WHERE tenant_id = ?').get(t)).toEqual({ n: 0 })
    expect(db.prepare("SELECT COUNT(*) AS n FROM stock_movements WHERE tenant_id = ? AND type = 'OUT'").get(t)).toEqual({ n: 0 })
    expect(invSeq(t)).toBeUndefined() // ถูกปฏิเสธแล้วต้องไม่เผาเลข

    db.prepare('UPDATE company_settings SET allow_negative_stock = 1 WHERE tenant_id = ?').run(t)
    const ok = confirm(t, doId)
    expect(stockQty(item)).toBe(-3)
    expect(ok.invoice.invoice_number).toMatch(/-00001$/)
  })
})

describe('SO เก่า (legacy_stock_deducted = 1)', () => {
  it('ยืนยัน DO ไม่ตัดสต็อก ไม่ลง COGS (Case L-B ออกใบแจ้งหนี้ตามปกติ)', () => {
    const t = generateId()
    db.prepare('INSERT INTO company_settings (tenant_id, name, allow_negative_stock) VALUES (?, ?, 0)').run(t, 'test')
    const item = seedItem(t, 0) // ตัดไปแล้วตอนยืนยัน SO แบบเก่า — ในคลังไม่มีเหลือก็ไม่บล็อก
    const so = seedSO(t, { lines: [{ qty: 10, price: 1000, itemId: item }], legacy: 1 })
    const res = confirm(t, mkDO(t, so.soId))

    expect(stockQty(item)).toBe(0)
    expect(db.prepare('SELECT COUNT(*) AS n FROM stock_movements WHERE tenant_id = ?').get(t)).toEqual({ n: 0 })
    expect(noJournal(t, 'SO_COGS', so.soId)).toBe(true)
    expect(lineRow(so.lineIds[0]).reserved_qty).toBe(0)
    expect(lineRow(so.lineIds[0]).delivered_qty).toBe(10)
    expect(soRow(so.soId).status).toBe('DELIVERED')
    expect([res.invoice.total_amount, res.invoice.tax_amount]).toEqual([10700, 700])
  })

  it('มีใบแจ้งหนี้ระดับ SO อยู่แล้ว (Case L-A) → ไม่ออกซ้ำ ไม่ลง journal/VAT ซ้ำ', () => {
    const t = generateId()
    const item = seedItem(t, 10)
    const so = seedSO(t, { lines: [{ qty: 10, price: 1000, itemId: item }], legacy: 1 })
    const oldInv = generateId()
    db.prepare(`INSERT INTO invoices (id, tenant_id, invoice_number, sales_order_id, customer_id, subtotal, tax_rate, tax_amount, total_amount, balance_amount, status)
      VALUES (?, ?, 'INV-OLD-1', ?, ?, 10000, 7, 700, 10700, 10700, 'ISSUED')`).run(oldInv, t, so.soId, so.customerId)

    const res = confirm(t, mkDO(t, so.soId))
    expect(res.alreadyInvoicedLegacy).toBe(true)
    expect(res.invoice).toBeNull()
    expect(db.prepare("SELECT COUNT(*) AS n FROM invoices WHERE tenant_id = ? AND status != 'CANCELLED'").get(t)).toEqual({ n: 1 })
    expect(noJournal(t, 'INVOICE', oldInv)).toBe(true)
    expect(db.prepare('SELECT COUNT(*) AS n FROM vat_entries WHERE tenant_id = ?').get(t)).toEqual({ n: 0 })
    expect(stockQty(item)).toBe(10)
    expect(soRow(so.soId).status).toBe('DELIVERED')
  })
})

describe('ยกเลิก DO ที่ส่งแล้ว', () => {
  it('คืนสต็อก/ต้นทุน/จำนวนส่ง/จอง/สถานะ SO และยกเลิกใบแจ้งหนี้ (กลับ VAT + มัดจำ)', () => {
    const t = generateId()
    const item = seedItem(t, 10, 400)
    const so = seedSO(t, { lines: [{ qty: 10, price: 1000, itemId: item }] })
    syncReservationsForSO(t, so.soId)
    createAdvanceReceipt(t, so.soId, 'u1', { amount: 5350, paymentMethod: 'CASH' })
    const doId = mkDO(t, so.soId)
    const inv = confirm(t, doId).invoice
    expect(stockQty(item)).toBe(0)
    expect(vatRows(t, inv.id)).toHaveLength(1)

    const out = cancelDeliveryOrderNow(t, doId, 'u1', 'ลูกค้ายกเลิก')
    expect(out).toMatchObject({ id: doId, status: 'CANCELLED', cancelledInvoiceId: inv.id })

    expect(stockQty(item)).toBe(10)
    const doNo = (db.prepare('SELECT do_number FROM delivery_orders WHERE id = ?').get(doId) as any).do_number
    const ret = db.prepare("SELECT quantity FROM stock_movements WHERE tenant_id = ? AND type = 'RETURN' AND reference = ?").all(t, `DO: ${doNo}`) as any[]
    expect(ret.map(r => r.quantity)).toEqual([10])
    expect(gl(t, '5101').net).toBe(0)
    expect(gl(t, '1107').net).toBe(0)
    expect(lineRow(so.lineIds[0])).toMatchObject({ delivered_qty: 0, invoiced_qty: 0, reserved_qty: 10 })
    expect(soRow(so.soId).status).toBe('CONFIRMED')
    expect((db.prepare('SELECT status FROM invoices WHERE id = ?').get(inv.id) as any).status).toBe('CANCELLED')
    expect(noJournal(t, 'INVOICE_CANCEL', inv.id)).toBe(false)
    expect(noJournal(t, 'ADVANCE_APPLY_REV', inv.id)).toBe(false)
    expect(gl(t, '1104').net).toBe(0)
    expect(vatRows(t, inv.id)).toHaveLength(0) // งวดเปิด → ลบแถว
    expect(db.prepare("SELECT COUNT(*) AS n FROM vat_entries WHERE tenant_id = ? AND document_type = 'ADVANCE_RECEIPT'").get(t)).toEqual({ n: 1 })
    expect(db.prepare('SELECT remaining_amount, status FROM advance_receipts WHERE tenant_id = ?').get(t)).toEqual({ remaining_amount: 5350, status: 'ISSUED' })
    expect(soRow(so.soId).payment_status).toBe('PARTIAL') // มัดจำที่ยังไม่ตัดยังนับ

    const again = catchErr(() => cancelDeliveryOrderNow(t, doId, 'u1'))
    expect(again).toBeInstanceOf(SalesCancelError)
    expect(again.status).toBe(409)
  })

  it('ใบแจ้งหนี้มีใบเสร็จรับเงิน → 409 INVOICE_HAS_PAYMENTS ไม่ย้อนอะไรเลย', () => {
    const t = generateId()
    const item = seedItem(t, 10)
    const so = seedSO(t, { lines: [{ qty: 10, price: 1000, itemId: item }] })
    syncReservationsForSO(t, so.soId)
    const doId = mkDO(t, so.soId)
    const inv = confirm(t, doId).invoice
    recordCustomerPayment(t, { invoiceId: inv.id, amount: 1000, paymentMethod: 'CASH' })

    const e = catchErr(() => cancelDeliveryOrderNow(t, doId, 'u1'))
    expect(e).toBeInstanceOf(SalesCancelError)
    expect([e.status, e.code]).toEqual([409, 'INVOICE_HAS_PAYMENTS'])
    expect(e.message).toContain(inv.invoice_number)
    expect(stockQty(item)).toBe(0)
    expect((db.prepare('SELECT status FROM delivery_orders WHERE id = ?').get(doId) as any).status).toBe('DELIVERED')
    expect((db.prepare('SELECT status FROM invoices WHERE id = ?').get(inv.id) as any).status).not.toBe('CANCELLED')
  })
})

describe('ยกเลิกใบแจ้งหนี้ → กลับ vat_entries / tax_transactions', () => {
  function seedConfirmed() {
    const t = generateId()
    const item = seedItem(t, 10)
    const so = seedSO(t, { lines: [{ qty: 10, price: 1000, itemId: item }] })
    syncReservationsForSO(t, so.soId)
    const inv = confirm(t, mkDO(t, so.soId)).invoice
    return { t, so, inv }
  }
  const insertTx = (t: string, inv: any, periodId: string | null) => db.prepare(`INSERT INTO tax_transactions (id, tenant_id, period_id, transaction_type, source_type, source_id,
    document_number, document_date, base_amount, tax_amount, total_amount, tax_rate) VALUES (?, ?, ?, 'VAT_OUTPUT', 'SALES_INVOICE', ?, ?, ?, 10000, 700, 10700, 7)`)
    .run(generateId(), t, periodId, inv.id, inv.invoice_number, thaiDateStr(inv.invoice_date))

  it('งวดเปิด → ลบแถว vat_entries และ tax_transactions', () => {
    const { t, so, inv } = seedConfirmed()
    insertTx(t, inv, null)
    cancelInvoiceNow(t, inv.id, 'u1')
    expect(vatRows(t, inv.id)).toHaveLength(0)
    expect(db.prepare('SELECT COUNT(*) AS n FROM tax_transactions WHERE tenant_id = ? AND source_id = ?').get(t, inv.id)).toEqual({ n: 0 })
    expect(noJournal(t, 'INVOICE_CANCEL', inv.id)).toBe(false)
    expect(lineRow(so.lineIds[0]).invoiced_qty).toBe(0)
    expect(gl(t, '2104').net).toBe(0)
  })

  it('งวดยื่นแล้ว → คงแถวเดิม + แถวติดลบ (-REV) ผลรวมภาษีเป็น 0', () => {
    const { t, inv } = seedConfirmed()
    const [y, m] = thaiDateStr(inv.invoice_date).split('-').map(Number)
    const pid = generateId()
    db.prepare(`INSERT INTO tax_periods (id, tenant_id, year, month, period_type, start_date, end_date, status)
      VALUES (?, ?, ?, ?, 'MONTHLY', ?, ?, 'FILING')`).run(pid, t, y, m, `${y}-${String(m).padStart(2, '0')}-01`, `${y}-${String(m).padStart(2, '0')}-28`)
    insertTx(t, inv, pid)

    cancelInvoiceNow(t, inv.id, 'u1')
    const rows = vatRows(t, inv.id)
    expect(rows).toHaveLength(2)
    expect(r2(rows.reduce((s, r) => s + r.vat_amount, 0))).toBe(0)
    const rev = rows.find(r => r.vat_amount < 0)
    expect(rev).toMatchObject({ document_type: 'INVOICE_CANCEL', document_number: `${inv.invoice_number}-REV`, vat_amount: -700, base_amount: -10000 })
    const txs = db.prepare('SELECT source_type, tax_amount FROM tax_transactions WHERE tenant_id = ? AND source_id = ?').all(t, inv.id) as any[]
    expect(txs.map(x => x.tax_amount).sort((a, b) => a - b)).toEqual([-700, 700])
    expect(txs.find(x => x.tax_amount < 0).source_type).toBe('SALES_INVOICE_CANCEL')
  })
})

describe('ใบแจ้งหนี้มือ (createInvoiceFromSO)', () => {
  it('SO ใหม่ → 409 INVOICE_ISSUED_ON_DELIVERY · SO เก่า (legacy) ยังออกได้ ยอดเท่าเดิม', () => {
    const t = generateId()
    const item = seedItem(t, 10)
    const fresh = seedSO(t, { lines: [{ qty: 10, price: 1000, itemId: item }] })
    const e = catchErr(() => createInvoiceFromSO(t, { salesOrderId: fresh.soId }))
    expect(e).toBeInstanceOf(SalesBillingError)
    expect(e.code).toBe('INVOICE_ISSUED_ON_DELIVERY')
    expect(db.prepare('SELECT COUNT(*) AS n FROM invoices WHERE tenant_id = ?').get(t)).toEqual({ n: 0 })

    const legacy = seedSO(t, { lines: [{ qty: 10, price: 1000, itemId: item }], legacy: 1 })
    const { invoice } = createInvoiceFromSO(t, { salesOrderId: legacy.soId })
    expect([invoice.total_amount, invoice.tax_amount, invoice.gross_tax_amount, invoice.balance_amount]).toEqual([10700, 700, 700, 10700])
    const j = journalOf(t, 'INVOICE', invoice.id)
    expect(j('1104').debit).toBe(10700)
    expect(j('2104').credit).toBe(700)
  })
})

describe('ข้าม tenant', () => {
  it('service และ route ของ tenant อื่นได้ 404', async () => {
    const t = generateId()
    const item = seedItem(t, 10)
    const so = seedSO(t, { lines: [{ qty: 10, price: 1000, itemId: item }] })
    const doId = mkDO(t, so.soId)
    const other = generateId()

    const e1 = catchErr(() => confirm(other, doId))
    expect([e1.status, e1.code]).toEqual([404, 'DO_NOT_FOUND'])
    const e2 = catchErr(() => cancelDeliveryOrderNow(other, doId, 'u1'))
    expect(e2).toBeInstanceOf(SalesCancelError)
    expect(e2.status).toBe(404)

    const u = createTestUser({ role: 'MASTER' })
    const r1 = await request(app).post(`/api/delivery-orders/${doId}/confirm`).set('Authorization', `Bearer ${u.token}`).send({})
    expect(r1.status).toBe(404)
    const r2_ = await request(app).put(`/api/delivery-orders/${doId}/status`).set('Authorization', `Bearer ${u.token}`).send({ status: 'DELIVERED' })
    expect(r2_.status).toBe(404)
    expect((db.prepare('SELECT status FROM delivery_orders WHERE id = ?').get(doId) as any).status).toBe('SHIPPED')
    expect(stockQty(item)).toBe(10)
  })
})
