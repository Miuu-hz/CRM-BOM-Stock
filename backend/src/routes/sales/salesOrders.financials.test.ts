import { describe, it, expect } from 'vitest'
import express from 'express'
import request from 'supertest'
import db from '../../db/sqlite'
import { generateId } from '../../utils/id'
import { authenticate } from '../../middleware/auth.middleware'
import salesOrdersRouter from './salesOrders'
import invoicesRouter from './invoices'
import { createTestUser } from '../../test/testAuth'

const app = express()
app.use(express.json())
app.use('/api/sales-orders', authenticate, salesOrdersRouter)
app.use('/api/sales/invoices', authenticate, invoicesRouter)

function seedCompletedSO(tenantId: string, opts?: { withActiveInvoice?: boolean; withCancelledInvoice?: boolean; withCogsJournal?: boolean }) {
  db.prepare('UPDATE company_settings SET vat_registered = 1, tax_id = ? WHERE tenant_id = ?').run('0105561234567', tenantId)

  const customerId = generateId()
  db.prepare(`
    INSERT INTO customers (id, code, name, type, contact_name, email, phone, city, tenant_id)
    VALUES (?, ?, 'ลูกค้าทดสอบ', 'RETAIL', 'x', 'x@example.com', '0800000000', 'BKK', ?)
  `).run(customerId, 'CUS-' + customerId.slice(0, 8), tenantId)

  const soId = generateId()
  db.prepare(`
    INSERT INTO sales_orders (
      id, tenant_id, so_number, customer_id, subtotal, discount_amount,
      extra_charge_amount, extra_charge_label, tax_rate, tax_amount, total_amount,
      vat_inclusive, status
    )
    VALUES (?, ?, ?, ?, 1000, 0, 100, 'ค่าขนส่ง', 7, 77, 1177, 0, 'COMPLETED')
  `).run(soId, tenantId, 'SO-FIN-' + soId.slice(0, 8), customerId)

  const itemId = generateId()
  db.prepare(`
    INSERT INTO sales_order_items (
      id, tenant_id, sales_order_id, product_name, quantity, unit, unit_price, discount_percent, total_price
    )
    VALUES (?, ?, ?, 'หมอนหนุนทดสอบ', 10, 'pcs', 100, 0, 1000)
  `).run(itemId, tenantId, soId)

  if (opts?.withCogsJournal) {
    const jvId = generateId()
    db.prepare(`
      INSERT INTO journal_entries (id, tenant_id, entry_number, date, description, reference_type, reference_id, total_debit, total_credit, is_posted)
      VALUES (?, ?, ?, '2026-12-01', 'ต้นทุนขาย SO', 'SO_COGS', ?, 500, 500, 1)
    `).run(jvId, tenantId, 'JV-COGS-' + soId.slice(0, 6), soId)
  }

  if (opts?.withActiveInvoice) {
    db.prepare(`
      INSERT INTO invoices (
        id, tenant_id, invoice_number, sales_order_id, customer_id, invoice_date,
        subtotal, tax_rate, tax_amount, total_amount, balance_amount, status, payment_status
      )
      VALUES (?, ?, ?, ?, ?, ?, 1100, 7, 77, 1177, 1177, 'ISSUED', 'UNPAID')
    `).run(generateId(), tenantId, 'INV-ACT-' + soId.slice(0, 6), soId, customerId, new Date().toISOString())
  }

  if (opts?.withCancelledInvoice) {
    db.prepare(`
      INSERT INTO invoices (
        id, tenant_id, invoice_number, sales_order_id, customer_id, invoice_date,
        subtotal, tax_rate, tax_amount, total_amount, balance_amount, status, payment_status
      )
      VALUES (?, ?, ?, ?, ?, ?, 1100, 7, 77, 1177, 1177, 'CANCELLED', 'UNPAID')
    `).run(generateId(), tenantId, 'INV-CXL-' + soId.slice(0, 6), soId, customerId, new Date().toISOString())
  }

  return { soId, itemId }
}

describe('PUT /api/sales-orders/:id/financials (แก้ไข VAT/ราคาหลังยืนยัน)', () => {
  it('ปฏิเสธ 401 เมื่อไม่มี Token และปฏิเสธ 403 สำหรับทุก Role ที่ไม่ใช่ ADMIN/MASTER/OWNER (USER, POWERUSER, MANAGER — แม้มีแผนก SALES/ACCOUNTING)', async () => {
    const admin = createTestUser({ role: 'ADMIN' })
    const { soId } = seedCompletedSO(admin.tenantId)

    // ไม่มี Token -> 401
    const resNoAuth = await request(app)
      .put(`/api/sales-orders/${soId}/financials`)
      .send({ taxRate: 0, vatInclusive: false })
    expect(resNoAuth.status).toBe(401)

    // ทดสอบทุก Role ที่ห้ามเข้าถึง: USER, POWERUSER, MANAGER
    const deniedRoles = ['USER', 'POWERUSER', 'MANAGER'] as const
    for (const role of deniedRoles) {
      const actor = createTestUser({ role, tenantId: admin.tenantId })
      db.prepare('UPDATE users SET departments = ? WHERE id = ?').run(JSON.stringify(['SALES', 'ACCOUNTING']), actor.userId)

      const res = await request(app)
        .put(`/api/sales-orders/${soId}/financials`)
        .set('Authorization', `Bearer ${actor.token}`)
        .send({ taxRate: 0, vatInclusive: false })
      expect(res.status, `role ${role} should be 403`).toBe(403)
    }

    // ทดสอบ Role ที่อนุญาต: ADMIN, MASTER, OWNER
    const allowedRoles = ['ADMIN', 'MASTER', 'OWNER'] as const
    for (const role of allowedRoles) {
      const actor = role === 'ADMIN' ? admin : createTestUser({ role: role as any, tenantId: admin.tenantId })
      const res = await request(app)
        .put(`/api/sales-orders/${soId}/financials`)
        .set('Authorization', `Bearer ${actor.token}`)
        .send({ taxRate: 0, vatInclusive: false })
      expect(res.status, `role ${role} should be 200`).toBe(200)
    }
  })

  it('บล็อก 400 ACTIVE_INVOICE_EXISTS เมื่อมีใบแจ้งหนี้ที่ยังไม่ยกเลิกผูกอยู่', async () => {
    const admin = createTestUser({ role: 'ADMIN' })
    const { soId } = seedCompletedSO(admin.tenantId, { withActiveInvoice: true })

    const res = await request(app)
      .put(`/api/sales-orders/${soId}/financials`)
      .set('Authorization', `Bearer ${admin.token}`)
      .send({ taxRate: 0, vatInclusive: false })

    expect(res.status).toBe(400)
    expect(res.body.code).toBe('ACTIVE_INVOICE_EXISTS')
  })

  it('ADMIN แก้ไข VAT 7% → 0% และแก้ราคาต่อหน่วยได้ เมื่อ INV เดิมถูก CANCELLED แล้ว', async () => {
    const admin = createTestUser({ role: 'ADMIN' })
    const { soId, itemId } = seedCompletedSO(admin.tenantId, { withCancelledInvoice: true })

    const res = await request(app)
      .put(`/api/sales-orders/${soId}/financials`)
      .set('Authorization', `Bearer ${admin.token}`)
      .send({
        taxRate: 0,
        vatInclusive: false,
        extraChargeAmount: 100,
        items: [{ id: itemId, unitPrice: 90, discountPercent: 0 }],
        reason: 'ลูกค้าไม่ต้องการ VAT',
      })

    expect(res.status).toBe(200)
    expect(res.body.success).toBe(true)
    expect(res.body.data.tax_rate).toBe(0)
    expect(res.body.data.tax_amount).toBe(0)
    expect(res.body.data.subtotal).toBe(900)
    expect(res.body.data.total_amount).toBe(1000) // 900 + 100
    expect(res.body.data.items[0].quantity).toBe(10) // จำนวนคงเดิม ไม่กระทบสต็อก
    expect(res.body.data.items[0].unit_price).toBe(90)

    const logRow = db.prepare(
      "SELECT * FROM approval_requests WHERE tenant_id = ? AND reference_id = ? AND module_type = 'doc_edit' AND status = 'AUTO'"
    ).get(admin.tenantId, soId) as any
    expect(logRow).toBeTruthy()
    expect(logRow.description).toContain('ลูกค้าไม่ต้องการ VAT')
  })

  it('รองรับโหมดรวม VAT (vatInclusive = true) อย่างถูกต้อง', async () => {
    const owner = createTestUser({ role: 'OWNER' })
    const { soId } = seedCompletedSO(owner.tenantId)

    const res = await request(app)
      .put(`/api/sales-orders/${soId}/financials`)
      .set('Authorization', `Bearer ${owner.token}`)
      .send({ taxRate: 7, vatInclusive: true, extraChargeAmount: 0 })

    expect(res.status).toBe(200)
    expect(res.body.data.vat_inclusive).toBe(1)
    expect(res.body.data.tax_amount).toBe(65.42)
    expect(res.body.data.subtotal).toBe(934.58)
    expect(res.body.data.total_amount).toBe(1000)
  })

  it('ผลกระทบต่อระบบบัญชี: ไม่แตะ SO_COGS เดิม และออกใบแจ้งหนี้ใหม่ได้สมุดรายวันตรงตาม VAT ใหม่ (0% และ Inclusive)', async () => {
    const admin = createTestUser({ role: 'ADMIN' })
    const { soId } = seedCompletedSO(admin.tenantId, { withCogsJournal: true, withCancelledInvoice: true })
    // Sales Phase 2: SO นี้จำลองเอกสารเก่า (ตัดสต็อก/ลง SO_COGS ตอนยืนยันมาก่อน deploy) — ออกใบแจ้งหนี้มือจาก SO ได้เฉพาะ legacy
    db.prepare('UPDATE sales_orders SET legacy_stock_deducted = 1 WHERE id = ?').run(soId)

    // 1) แก้ไข VAT จาก 7% → 0%
    const editRes = await request(app)
      .put(`/api/sales-orders/${soId}/financials`)
      .set('Authorization', `Bearer ${admin.token}`)
      .send({ taxRate: 0, vatInclusive: false, extraChargeAmount: 0, reason: 'ทดสอบผลบัญชี 0%' })
    expect(editRes.status).toBe(200)

    // 1a) ตรวจ SO_COGS เดิมไม่ถูกแก้/สร้างซ้ำ
    const cogsAfterEdit = db.prepare(
      "SELECT * FROM journal_entries WHERE tenant_id = ? AND reference_id = ? AND reference_type = 'SO_COGS'"
    ).all(admin.tenantId, soId) as any[]
    expect(cogsAfterEdit).toHaveLength(1)
    expect(cogsAfterEdit[0].total_debit).toBe(500)

    // 1b) ออกใบแจ้งหนี้ใหม่ + ISSUED → ตรวจบัญชีขาย Dr 1104 = 1000 / Cr 4101 = 1000, ไม่มี 2104 (ภาษีขาย)
    const invCreate = await request(app)
      .post('/api/sales/invoices')
      .set('Authorization', `Bearer ${admin.token}`)
      .send({ salesOrderId: soId })
    expect(invCreate.status).toBe(201)
    const invId = invCreate.body.data.id
    expect(invCreate.body.data.tax_rate).toBe(0)
    expect(invCreate.body.data.tax_amount).toBe(0)
    expect(invCreate.body.data.total_amount).toBe(1000)

    const invIssue = await request(app)
      .put(`/api/sales/invoices/${invId}/status`)
      .set('Authorization', `Bearer ${admin.token}`)
      .send({ status: 'ISSUED' })
    expect(invIssue.status).toBe(200)

    const jv = db.prepare(
      "SELECT * FROM journal_entries WHERE tenant_id = ? AND reference_id = ? AND reference_type = 'INVOICE'"
    ).get(admin.tenantId, invId) as any
    expect(jv).toBeTruthy()
    expect(jv.total_debit).toBe(1000)
    expect(jv.total_credit).toBe(1000)

    const lines = db.prepare(`
      SELECT a.code, jl.debit, jl.credit
      FROM journal_lines jl
      JOIN accounts a ON jl.account_id = a.id
      WHERE jl.journal_entry_id = ?
    `).all(jv.id) as any[]
    const vatLine = lines.find(l => l.code === '2104')
    expect(vatLine).toBeUndefined()
    expect(lines.find(l => l.code === '1104')?.debit).toBe(1000)
    expect(lines.find(l => l.code === '4101')?.credit).toBe(1000)
  })
})
