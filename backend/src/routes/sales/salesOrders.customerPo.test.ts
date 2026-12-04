import { describe, it, expect } from 'vitest'
import express from 'express'
import request from 'supertest'
import db from '../../db/sqlite'
import { generateId } from '../../utils/id'
import { authenticate } from '../../middleware/auth.middleware'
import salesOrdersRouter from './salesOrders'
import { createTestUser } from '../../test/testAuth'

const app = express()
app.use(express.json())
app.use('/api/sales-orders', authenticate, salesOrdersRouter)

function seedCustomer(tenantId: string) {
  const customerId = generateId()
  db.prepare(`
    INSERT INTO customers (id, code, name, type, contact_name, email, phone, city, tenant_id)
    VALUES (?, ?, 'ลูกค้าทดสอบ PO', 'RETAIL', 'x', 'x@example.com', '0800000000', 'BKK', ?)
  `).run(customerId, 'CUS-' + customerId.slice(0, 8), tenantId)
  return customerId
}

function seedSO(tenantId: string, status: string) {
  const customerId = seedCustomer(tenantId)
  const soId = generateId()
  db.prepare(`
    INSERT INTO sales_orders (
      id, tenant_id, so_number, customer_id, subtotal, discount_amount,
      extra_charge_amount, tax_rate, tax_amount, total_amount, vat_inclusive, status
    )
    VALUES (?, ?, ?, ?, 1000, 0, 0, 0, 0, 1000, 0, ?)
  `).run(soId, tenantId, 'SO-PO-' + soId.slice(0, 8), customerId, status)
  return soId
}

describe('Sales Order customer_po_number', () => {
  it('POST /api/sales-orders บันทึก customerPoNumber (และ trim ช่องว่าง)', async () => {
    const admin = createTestUser({ role: 'ADMIN' })
    const customerId = seedCustomer(admin.tenantId)

    const res = await request(app)
      .post('/api/sales-orders')
      .set('Authorization', `Bearer ${admin.token}`)
      .send({
        customerId,
        customerPoNumber: '  PO-CUST-2026-001  ',
        taxRate: 0,
        items: [{ productName: 'สินค้าทดสอบ', quantity: 2, unit: 'pcs', unitPrice: 100 }],
      })

    expect(res.status).toBe(201)
    expect(res.body.success).toBe(true)
    expect(res.body.data.customer_po_number).toBe('PO-CUST-2026-001')
  })

  it('PUT /api/sales-orders/:id/customer-po แก้ไขได้บน SO สถานะ CONFIRMED', async () => {
    const admin = createTestUser({ role: 'ADMIN' })
    const soId = seedSO(admin.tenantId, 'CONFIRMED')

    const res = await request(app)
      .put(`/api/sales-orders/${soId}/customer-po`)
      .set('Authorization', `Bearer ${admin.token}`)
      .send({ customerPoNumber: 'PO-CONFIRMED-99' })

    expect(res.status).toBe(200)
    expect(res.body.success).toBe(true)
    expect(res.body.data.customer_po_number).toBe('PO-CONFIRMED-99')
  })

  it('PUT /api/sales-orders/:id/customer-po บน SO สถานะ CANCELLED คืน 400', async () => {
    const admin = createTestUser({ role: 'ADMIN' })
    const soId = seedSO(admin.tenantId, 'CANCELLED')

    const res = await request(app)
      .put(`/api/sales-orders/${soId}/customer-po`)
      .set('Authorization', `Bearer ${admin.token}`)
      .send({ customerPoNumber: 'PO-123' })

    expect(res.status).toBe(400)
    expect(res.body.success).toBe(false)
  })

  it('customerPoNumber ยาวเกิน 50 ตัวอักษร คืน 400 ทั้ง POST และ PUT /:id/customer-po', async () => {
    const admin = createTestUser({ role: 'ADMIN' })
    const customerId = seedCustomer(admin.tenantId)
    const soId = seedSO(admin.tenantId, 'CONFIRMED')
    const tooLong = 'A'.repeat(51)

    const postRes = await request(app)
      .post('/api/sales-orders')
      .set('Authorization', `Bearer ${admin.token}`)
      .send({
        customerId,
        customerPoNumber: tooLong,
        taxRate: 0,
        items: [{ productName: 'สินค้าทดสอบ', quantity: 1, unit: 'pcs', unitPrice: 100 }],
      })
    expect(postRes.status).toBe(400)

    const putRes = await request(app)
      .put(`/api/sales-orders/${soId}/customer-po`)
      .set('Authorization', `Bearer ${admin.token}`)
      .send({ customerPoNumber: tooLong })
    expect(putRes.status).toBe(400)
  })

  it('ข้าม tenant คืน 404', async () => {
    const tenantA = createTestUser({ role: 'ADMIN' })
    const tenantB = createTestUser({ role: 'ADMIN' })
    const soId = seedSO(tenantA.tenantId, 'CONFIRMED')

    const res = await request(app)
      .put(`/api/sales-orders/${soId}/customer-po`)
      .set('Authorization', `Bearer ${tenantB.token}`)
      .send({ customerPoNumber: 'PO-OTHER' })

    expect(res.status).toBe(404)
  })
})
