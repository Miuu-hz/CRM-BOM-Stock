import { describe, it, expect } from 'vitest'
import express from 'express'
import request from 'supertest'
import db from '../db/sqlite'
import { generateId } from '../utils/id'
import { authenticate } from '../middleware/auth.middleware'
import { createTestUser } from '../test/testAuth'
import advanceReceiptsRouter from '../routes/sales/advanceReceipts'
import { cancelCreditNoteNow } from '../routes/sales/creditNotes'
import {
  createAdvanceReceipt, voidAdvanceReceiptNow, applyRemainingAdvancesToInvoice, reverseAdvanceApplicationsForInvoice,
  createCreditNoteForAdvance, settleExcessAdvanceForSO, getAdvanceSummaryForSO, getAdvanceReceiptById,
} from './advancePayment.service'

const r2 = (n: number) => Math.round(n * 100) / 100

function seedCustomer(tenantId: string) {
  const id = generateId()
  db.prepare(`INSERT INTO customers (id, code, name, type, contact_name, email, phone, city, tenant_id)
    VALUES (?, ?, 'ลูกค้าทดสอบมัดจำ', 'RETAIL', 'x', 'x@example.com', '0800000000', 'BKK', ?)`).run(id, 'CUS-' + id.slice(0, 8), tenantId)
  return id
}

/** SO มาตรฐาน: 10,000 + VAT 7% = 10,700 (แยก VAT) */
function seedSO(tenantId: string, status = 'CONFIRMED') {
  const customerId = seedCustomer(tenantId)
  const soId = generateId()
  db.prepare(`INSERT INTO sales_orders (id, tenant_id, so_number, customer_id, subtotal, discount_amount, extra_charge_amount,
    tax_rate, tax_amount, total_amount, vat_inclusive, status) VALUES (?, ?, ?, ?, 10000, 0, 0, 7, 700, 10700, 0, ?)`)
    .run(soId, tenantId, 'SO-ADV-' + soId.slice(0, 8), customerId, status)
  return { soId, customerId }
}

function seedInvoice(tenantId: string, soId: string, customerId: string, total: number) {
  const id = generateId()
  db.prepare(`INSERT INTO invoices (id, tenant_id, invoice_number, sales_order_id, customer_id, subtotal, tax_rate, tax_amount,
    total_amount, balance_amount, status) VALUES (?, ?, ?, ?, ?, ?, 7, ?, ?, ?, 'ISSUED')`)
    .run(id, tenantId, 'INV-ADV-' + id.slice(0, 8), soId, customerId, r2(total / 1.07), r2(total - total / 1.07), total, total)
  return { id, number: 'INV-ADV-' + id.slice(0, 8) }
}

/** ผลรวมเดบิต/เครดิตของบัญชีรหัสนั้นทั้ง tenant */
function gl(tenantId: string, code: string) {
  const r = db.prepare(`SELECT COALESCE(SUM(jl.debit), 0) AS d, COALESCE(SUM(jl.credit), 0) AS c FROM journal_lines jl
    JOIN accounts a ON a.id = jl.account_id WHERE jl.tenant_id = ? AND a.code = ?`).get(tenantId, code) as any
  return { debit: r2(r.d), credit: r2(r.c), net: r2(r.d - r.c) }
}

/** บรรทัดของ journal ตาม reference แยกตามรหัสบัญชี + เช็คดุลทั้งใบ */
function journalOf(tenantId: string, refType: string, refId: string) {
  const je = db.prepare('SELECT * FROM journal_entries WHERE tenant_id = ? AND reference_type = ? AND reference_id = ?').get(tenantId, refType, refId) as any
  expect(je, `${refType} journal`).toBeTruthy()
  const lines = db.prepare(`SELECT a.code, jl.debit, jl.credit FROM journal_lines jl JOIN accounts a ON a.id = jl.account_id
    WHERE jl.journal_entry_id = ?`).all(je.id) as any[]
  const dr = r2(lines.reduce((s, l) => s + l.debit, 0)), cr = r2(lines.reduce((s, l) => s + l.credit, 0))
  expect(dr).toBe(cr)
  const by = (code: string) => ({ debit: r2(lines.filter(l => l.code === code).reduce((s, l) => s + l.debit, 0)), credit: r2(lines.filter(l => l.code === code).reduce((s, l) => s + l.credit, 0)) })
  return { by, total: dr }
}

const vatRows = (tenantId: string, docId: string) =>
  db.prepare('SELECT * FROM vat_entries WHERE tenant_id = ? AND document_id = ?').all(tenantId, docId) as any[]

const codeOf = (fn: () => unknown): string | null => {
  try { fn() } catch (e: any) { return e.code ?? e.message }
  return null
}

const cash = { paymentMethod: 'CASH' }
const advSeq = (tenantId: string) =>
  db.prepare("SELECT last_number FROM document_sequences WHERE tenant_id = ? AND doc_type = 'ADVANCE_RECEIPT'").get(tenantId) as any

describe('advance receipts (Phase 3)', () => {
  it('1. full advance 10,700: journal balances, 2108/2104 exact, vat_entries row on receipt date', () => {
    const t = generateId()
    const { soId } = seedSO(t)
    const adv = createAdvanceReceipt(t, soId, 'u1', { amount: 10700, ...cash })
    expect(adv.advance_number).toMatch(/^ADV-\d{6}-0001$/)
    expect([adv.subtotal_amount, adv.tax_amount, adv.total_amount]).toEqual([10000, 700, 10700])
    const j = journalOf(t, 'ADVANCE_RECEIPT', adv.id)
    expect(j.by('1101')).toEqual({ debit: 10700, credit: 0 })
    expect(j.by('2108')).toEqual({ debit: 0, credit: 10000 })
    expect(j.by('2104')).toEqual({ debit: 0, credit: 700 })
    const v = vatRows(t, adv.id)
    expect(v).toHaveLength(1)
    expect([v[0].document_type, v[0].document_date, v[0].base_amount, v[0].vat_amount, v[0].total_amount, v[0].is_output_vat])
      .toEqual(['ADVANCE_RECEIPT', adv.receipt_date, 10000, 700, 10700, 1])
    const so = db.prepare('SELECT advance_received_amount, payment_status FROM sales_orders WHERE id = ?').get(soId) as any
    expect(so).toEqual({ advance_received_amount: 10700, payment_status: 'PAID' })
    // เต็มยอดแล้ว รับเพิ่มไม่ได้
    expect(codeOf(() => createAdvanceReceipt(t, soId, 'u1', { amount: 1, ...cash }))).toBe('ALREADY_FULLY_INVOICED')
  })

  it('2. partial deposit 5,350 on 10,700: VAT 350 / base 5,000, remaining room 5,350', () => {
    const t = generateId()
    const { soId } = seedSO(t)
    const adv = createAdvanceReceipt(t, soId, 'u1', { amount: 5350, ...cash })
    expect([adv.subtotal_amount, adv.tax_amount, adv.remaining_amount, adv.remaining_base, adv.remaining_vat, adv.status])
      .toEqual([5000, 350, 5350, 5000, 350, 'ISSUED'])
    const j = journalOf(t, 'ADVANCE_RECEIPT', adv.id)
    expect(j.by('2108').credit).toBe(5000)
    expect(j.by('2104').credit).toBe(350)
    expect(getAdvanceSummaryForSO(t, soId)).toMatchObject({ advanceReceivedAmount: 5350, advanceRemainingAmount: 5350, maxReceivableAdvance: 5350 })
    expect(db.prepare('SELECT payment_status FROM sales_orders WHERE id = ?').get(soId)).toEqual({ payment_status: 'PARTIAL' })
    expect(codeOf(() => createAdvanceReceipt(t, soId, 'u1', { amount: 5350.01, ...cash }))).toBe('AMOUNT_EXCEEDS_UNBILLED')
    createAdvanceReceipt(t, soId, 'u1', { amount: 5350, ...cash }) // อีกครึ่งที่เหลือรับได้พอดี
  })

  it('3. rejects advance on DRAFT/PENDING SO and above SO total, without burning a document number', () => {
    const t = generateId()
    expect(codeOf(() => createAdvanceReceipt(t, seedSO(t, 'DRAFT').soId, 'u1', { amount: 100, ...cash }))).toBe('SO_NOT_CONFIRMED')
    expect(codeOf(() => createAdvanceReceipt(t, seedSO(t, 'PENDING_APPROVAL').soId, 'u1', { amount: 100, ...cash }))).toBe('SO_NOT_CONFIRMED')
    expect(codeOf(() => createAdvanceReceipt(t, seedSO(t, 'CANCELLED').soId, 'u1', { amount: 100, ...cash }))).toBe('SO_CANCELLED')
    const { soId } = seedSO(t)
    expect(codeOf(() => createAdvanceReceipt(t, soId, 'u1', { amount: 10700.01, ...cash }))).toBe('AMOUNT_EXCEEDS_UNBILLED')
    expect(codeOf(() => createAdvanceReceipt(t, soId, 'u1', { amount: 0, ...cash }))).toBe('INVALID_AMOUNT')
    expect(codeOf(() => createAdvanceReceipt(t, soId, 'u1', { amount: 100, paymentMethod: 'BARTER' }))).toBe('INVALID_PAYMENT_METHOD')
    expect(advSeq(t)).toBeUndefined()
    expect(db.prepare('SELECT COUNT(*) AS n FROM advance_receipts WHERE tenant_id = ?').get(t)).toEqual({ n: 0 })
    expect(db.prepare('SELECT COUNT(*) AS n FROM journal_entries WHERE tenant_id = ?').get(t)).toEqual({ n: 0 })
  })

  it('4. FIFO apply: two advances over a smaller first invoice, VAT never taxed twice', () => {
    const t = generateId()
    const { soId, customerId } = seedSO(t)
    const a1 = createAdvanceReceipt(t, soId, 'u1', { amount: 2140, ...cash }) // base 2000 / vat 140
    const a2 = createAdvanceReceipt(t, soId, 'u1', { amount: 3210, ...cash }) // base 3000 / vat 210

    // DO #1: สินค้า 4,000 + VAT 280 = 4,280 (< มัดจำรวม 5,350)
    const inv1 = seedInvoice(t, soId, customerId, 4280)
    const r1 = applyRemainingAdvancesToInvoice(t, { salesOrderId: soId, invoiceId: inv1.id, invoiceNumber: inv1.number,
      invoiceDate: '2026-12-01', grossGoodsExVat: 4000, grossVat: 280, grossTotal: 4280, userId: 'u1' })
    expect([r1.appliedTotal, r1.appliedBase, r1.appliedVat, r1.netInvoiceVat, r1.unappliedTaxableBase]).toEqual([4280, 4000, 280, 0, 0])
    expect(r1.applications).toHaveLength(2)
    const a1x = getAdvanceReceiptById(t, a1.id), a2x = getAdvanceReceiptById(t, a2.id)
    expect([a1x.status, a1x.remaining_amount]).toEqual(['APPLIED', 0]) // เก่าสุดหมดก่อน และไม่เหลือเศษ
    expect([a2x.status, a2x.remaining_amount, a2x.remaining_base, a2x.remaining_vat]).toEqual(['PARTIAL_APPLIED', 1070, 1000, 70])
    const j = journalOf(t, 'ADVANCE_APPLY', inv1.id)
    expect(j.by('2108').debit).toBe(4000)
    expect(j.by('1104').credit).toBe(4000)
    expect(codeOf(() => applyRemainingAdvancesToInvoice(t, { salesOrderId: soId, invoiceId: inv1.id, invoiceNumber: inv1.number,
      invoiceDate: '2026-12-01', grossGoodsExVat: 4000, grossVat: 280, grossTotal: 4280, userId: 'u1' }))).toBe('ADVANCE_ALREADY_APPLIED')

    // DO #2: สินค้า 6,000 + VAT 420 = 6,420 — มัดจำเหลือ 1,070 (VAT 70) → ใบนี้เก็บ VAT ที่เหลือ 350
    const inv2 = seedInvoice(t, soId, customerId, 6420)
    const r2_ = applyRemainingAdvancesToInvoice(t, { salesOrderId: soId, invoiceId: inv2.id, invoiceNumber: inv2.number,
      invoiceDate: '2026-12-02', grossGoodsExVat: 6000, grossVat: 420, grossTotal: 6420, userId: 'u1' })
    expect([r2_.appliedTotal, r2_.appliedBase, r2_.appliedVat, r2_.netInvoiceVat, r2_.unappliedTaxableBase]).toEqual([1070, 1000, 70, 350, 5000])
    expect(getAdvanceReceiptById(t, a2.id)).toMatchObject({ status: 'APPLIED', remaining_amount: 0, remaining_base: 0, remaining_vat: 0 })

    // VAT ทั้งสาย = ADV 350 + INV#1 0 + INV#2 350 = VAT ของ SO 700 พอดี (ไม่ซ้ำ ไม่ขาด)
    const advVat = r2(a1.tax_amount + a2.tax_amount)
    expect(advVat).toBe(350)
    expect(r2(advVat + r1.netInvoiceVat + r2_.netInvoiceVat)).toBe(700)
    // ฐานภาษีทั้งสาย: 5,000 (ADV) + 0 + 5,000 (INV#2) = 10,000
    expect(r2(5000 + r1.unappliedTaxableBase + r2_.unappliedTaxableBase)).toBe(10000)
    // 2108 ล้างหมด (รับ 5,000 / ตัด 4,000 + 1,000)
    expect(gl(t, '2108').net).toBe(0)
    expect(db.prepare('SELECT advance_received_amount, advance_applied_amount FROM sales_orders WHERE id = ?').get(soId))
      .toEqual({ advance_received_amount: 5350, advance_applied_amount: 5350 })
  })

  it('5. cancel: unapplied advance reverses journal + VAT; applied one is blocked until the application is reversed', () => {
    const t = generateId()
    const { soId, customerId } = seedSO(t)
    const adv = createAdvanceReceipt(t, soId, 'u1', { amount: 5350, ...cash })
    voidAdvanceReceiptNow(t, adv.id, 'u1', 'ลูกค้ายกเลิก')
    for (const c of ['1101', '2108', '2104']) expect(gl(t, c).net, c).toBe(0)
    journalOf(t, 'ADVANCE_RECEIPT_VOID', adv.id)
    expect(vatRows(t, adv.id)).toHaveLength(0) // งวดเปิด = ลบแถวทิ้ง
    expect(getAdvanceReceiptById(t, adv.id)).toMatchObject({ status: 'CANCELLED', remaining_amount: 0, cancel_reason: 'ลูกค้ายกเลิก' })
    expect(db.prepare('SELECT advance_received_amount FROM sales_orders WHERE id = ?').get(soId)).toEqual({ advance_received_amount: 0 })
    expect(codeOf(() => voidAdvanceReceiptNow(t, adv.id, 'u1', 'x'))).toBe('ALREADY_CANCELLED')

    const adv2 = createAdvanceReceipt(t, soId, 'u1', { amount: 5350, ...cash })
    const inv = seedInvoice(t, soId, customerId, 4280)
    applyRemainingAdvancesToInvoice(t, { salesOrderId: soId, invoiceId: inv.id, invoiceNumber: inv.number, invoiceDate: '2026-12-01',
      grossGoodsExVat: 4000, grossVat: 280, grossTotal: 4280, userId: 'u1' })
    expect(codeOf(() => voidAdvanceReceiptNow(t, adv2.id, 'u1', 'x'))).toBe('ADVANCE_ALREADY_USED')
    expect(gl(t, '2108').net).toBe(-1000) // เหลือรายได้รับล่วงหน้า 1,000 (5,000 − ตัด 4,000)

    // ยกเลิกใบแจ้งหนี้ → คืนมัดจำครบ กลับเป็น ISSUED และยกเลิกได้ตามปกติ
    expect(reverseAdvanceApplicationsForInvoice(t, inv.id, '2026-12-02', 'u1')).toBe(4280)
    expect(getAdvanceReceiptById(t, adv2.id)).toMatchObject({ status: 'ISSUED', applied_amount: 0, remaining_amount: 5350, remaining_base: 5000, remaining_vat: 350 })
    expect(gl(t, '2108').net).toBe(-5000)
    expect(reverseAdvanceApplicationsForInvoice(t, inv.id, '2026-12-02', 'u1')).toBe(0) // ซ้ำแล้วไม่ทำอะไร
    voidAdvanceReceiptNow(t, adv2.id, 'u1', 'ยกเลิกหลังคืนมัดจำ')
    expect(gl(t, '2108').net).toBe(0)
  })

  it('6. credit note against advance: REFUND and CUSTOMER_CREDIT, then cancel restores the advance', () => {
    const t = generateId()
    const { soId } = seedSO(t)
    const adv = createAdvanceReceipt(t, soId, 'u1', { amount: 5350, ...cash })
    const actor = { userId: 'mgr', role: 'MANAGER' }
    const base = { reasonCode: 'AGREED_RETURN', reason: 'ลดยอดสั่งซื้อ' }

    // REFUND 1,070 = base 1,000 + VAT 70
    const refund = createCreditNoteForAdvance(t, adv.id, actor, { ...base, amount: 1070, settlementChoice: 'REFUND', paymentMethod: 'CASH' })
    expect(refund.creditNote).toMatchObject({ invoice_id: null, advance_receipt_id: adv.id, settlement_choice: 'REFUND', status: 'ISSUED', subtotal: 1000, tax_amount: 70, total_amount: 1070 })
    const j = journalOf(t, 'CREDIT_NOTE', refund.creditNote.id)
    expect([j.by('2108').debit, j.by('2104').debit, j.by('1104').credit]).toEqual([1000, 70, 1070])
    expect(refund.refundOffset).toMatchObject({ kind: 'REFUND', total_amount: 1070 })
    expect(refund.customerCredit.amount).toBe(1070)
    expect((db.prepare('SELECT balance FROM customer_credits WHERE id = ?').get(refund.customerCredit.id) as any).balance).toBe(0)
    expect(gl(t, '1104').net).toBe(0) // เครดิตจาก CN ถูกล้างด้วยเงินคืน
    expect(gl(t, '1101').net).toBe(5350 - 1070)
    const v = vatRows(t, refund.creditNote.id)
    expect(v).toHaveLength(1)
    expect([v[0].base_amount, v[0].vat_amount, v[0].total_amount]).toEqual([-1000, -70, -1070])
    expect(getAdvanceReceiptById(t, adv.id)).toMatchObject({ credited_amount: 1070, remaining_amount: 4280, remaining_base: 4000, remaining_vat: 280, status: 'PARTIAL_APPLIED' })
    // ยกเลิกใบที่คืนเงินไปแล้วไม่ได้ (เครดิตถูกใช้)
    expect(() => cancelCreditNoteNow(t, refund.creditNote.id, 'mgr')).toThrow()

    // CUSTOMER_CREDIT 1,070 — เก็บเป็นเครดิต ไม่มีเงินออก
    const keep = createCreditNoteForAdvance(t, adv.id, actor, { ...base, amount: 1070, settlementChoice: 'CUSTOMER_CREDIT' })
    expect(keep.refundOffset).toBeNull()
    expect(keep.customerCredit).toMatchObject({ amount: 1070, balance: 1070 })
    expect(gl(t, '1104').net).toBe(-1070)
    expect(gl(t, '1101').net).toBe(4280)
    expect(codeOf(() => createCreditNoteForAdvance(t, adv.id, actor, { ...base, amount: 9999, settlementChoice: 'REFUND' }))).toBe('AMOUNT_EXCEEDS_ADVANCE_REMAINING')

    // ยกเลิกใบที่ยังเป็นเครดิต → คืนยอดกลับใบรับเงิน เครดิตหาย บัญชีกลับ
    cancelCreditNoteNow(t, keep.creditNote.id, 'mgr')
    expect(getAdvanceReceiptById(t, adv.id)).toMatchObject({ credited_amount: 1070, remaining_amount: 4280 })
    expect(gl(t, '1104').net).toBe(0)
    expect(db.prepare("SELECT 1 FROM customer_credits WHERE source_id = ?").get(keep.creditNote.id)).toBeUndefined()
    expect(vatRows(t, keep.creditNote.id)).toHaveLength(0)
  })

  it('6b. settleExcessAdvanceForSO issues advance credit notes only for the excess', () => {
    const t = generateId()
    const { soId } = seedSO(t)
    createAdvanceReceipt(t, soId, 'u1', { amount: 5350, ...cash })
    const actor = { userId: 'mgr', role: 'MANAGER' }
    expect(settleExcessAdvanceForSO(t, soId, 10700, actor, undefined, 'x')).toEqual([]) // ไม่เกิน = ไม่ทำอะไร
    expect(codeOf(() => settleExcessAdvanceForSO(t, soId, 4280, actor, undefined, 'แก้ยอดลง'))).toBe('ADVANCE_SETTLEMENT_REQUIRED')
    const res = settleExcessAdvanceForSO(t, soId, 4280, actor, { settlementChoice: 'CUSTOMER_CREDIT' }, 'แก้ยอดลง')
    expect(res).toHaveLength(1)
    expect(res[0].creditNote.total_amount).toBe(1070)
    expect(getAdvanceSummaryForSO(t, soId)).toMatchObject({ advanceReceivedAmount: 4280, advanceRemainingAmount: 4280 })
    // ยกเลิก SO ทั้งใบ (ยอดใหม่ 0) → ลดหนี้ส่วนที่เหลือทั้งหมดแบบคืนเงิน
    const all = settleExcessAdvanceForSO(t, soId, 0, actor, { settlementChoice: 'REFUND', paymentMethod: 'CASH' }, 'ยกเลิก SO')
    expect(all[0].creditNote.total_amount).toBe(4280)
    expect(getAdvanceSummaryForSO(t, soId)).toMatchObject({ advanceReceivedAmount: 0, advanceRemainingAmount: 0 })
    expect(gl(t, '2108').net).toBe(0)
    expect(gl(t, '2104').net).toBe(0)
    expect(gl(t, '1104').net).toBe(-1070) // เหลือเฉพาะเครดิตที่ลูกค้าเก็บไว้
  })

  it('7. cross-tenant access is 404 on every endpoint', async () => {
    const app = express()
    app.use(express.json())
    app.use('/api/sales', authenticate, advanceReceiptsRouter)
    const owner = createTestUser({ role: 'ADMIN' })
    const other = createTestUser({ role: 'ADMIN' })
    const { soId } = seedSO(owner.tenantId)
    const auth = (u: { token: string }) => ({ Authorization: `Bearer ${u.token}` })

    // ทางปกติของเจ้าของใช้ได้ (สร้างผ่าน route จริง)
    const created = await request(app).post(`/api/sales/sales-orders/${soId}/advance-receipts`).set(auth(owner)).send({ amount: 1070, paymentMethod: 'CASH' })
    expect(created.status).toBe(201)
    const advId = created.body.data.id
    expect((await request(app).get(`/api/sales/advance-receipts/${advId}`).set(auth(owner))).status).toBe(200)
    expect((await request(app).get(`/api/sales/sales-orders/${soId}/advance-receipts`).set(auth(owner))).body.data.summary.advanceReceivedAmount).toBe(1070)

    expect((await request(app).get(`/api/sales/advance-receipts/${advId}`).set(auth(other))).status).toBe(404)
    expect((await request(app).get(`/api/sales/sales-orders/${soId}/advance-receipts`).set(auth(other))).status).toBe(404)
    expect((await request(app).post(`/api/sales/sales-orders/${soId}/advance-receipts`).set(auth(other)).send({ amount: 100, paymentMethod: 'CASH' })).status).toBe(404)
    expect((await request(app).delete(`/api/sales/advance-receipts/${advId}`).set(auth(other)).send({ reason: 'x' })).status).toBe(404)
    expect((await request(app).post(`/api/sales/advance-receipts/${advId}/credit-note`).set(auth(other))
      .send({ amount: 100, reasonCode: 'AGREED_RETURN', reason: 'x', settlementChoice: 'CUSTOMER_CREDIT' })).status).toBe(404)
    // ของเจ้าของไม่ถูกแตะ
    expect(getAdvanceReceiptById(owner.tenantId, advId)).toMatchObject({ status: 'ISSUED', remaining_amount: 1070 })

    // เจ้าของยกเลิกผ่าน route ได้ (ADMIN ข้ามด่านอนุมัติ) และบัญชีกลับ
    const del = await request(app).delete(`/api/sales/advance-receipts/${advId}`).set(auth(owner)).send({ reason: 'ทดสอบ' })
    expect(del.status).toBe(200)
    expect(gl(owner.tenantId, '2108').net).toBe(0)
  })
})
