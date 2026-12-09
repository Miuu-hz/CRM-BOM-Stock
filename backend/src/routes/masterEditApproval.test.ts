import { describe, it, expect } from 'vitest'
import express from 'express'
import request from 'supertest'
import db from '../db/sqlite'
import { generateId } from '../utils/id'
import customerRouter from './customer.routes'
import supplierRouter from './supplier.routes'
import approvalRouter from './approval.routes'
import { createTestUser } from '../test/testAuth'

const app = express()
app.use(express.json())
app.use('/api/customers', customerRouter)
app.use('/api/suppliers', supplierRouter)
app.use('/api/approval', approvalRouter)

function seedCustomer(tenantId: string) {
  const id = generateId()
  db.prepare(`INSERT INTO customers (id, tenant_id, code, name, type, contact_name, city, phone, email, credit_limit, created_at, updated_at)
    VALUES (?, ?, ?, 'ร้านเดิม', 'RETAIL', 'คุณเอ', 'กทม', '0811111111', 'old@x.com', 1000, datetime('now'), datetime('now'))`).run(id, tenantId, id)
  return id
}
function seedSupplier(tenantId: string) {
  const id = generateId()
  db.prepare(`INSERT INTO suppliers (id, tenant_id, code, name, contact_name) VALUES (?, ?, ?, 'ผู้ขายเดิม', 'A')`).run(id, tenantId, id)
  return id
}
const customer = (id: string) => db.prepare('SELECT * FROM customers WHERE id = ?').get(id) as any
const supplier = (id: string) => db.prepare('SELECT * FROM suppliers WHERE id = ?').get(id) as any
const pendingOf = (id: string) =>
  db.prepare("SELECT * FROM approval_requests WHERE reference_id = ? AND status = 'PENDING'").get(id) as any
const decide = (token: string, reqId: string, decision: string) =>
  request(app).put(`/api/approval/requests/${reqId}/decision`).set('Authorization', `Bearer ${token}`).send({ decision })

describe('ร่างแก้ลูกค้า/คู่ค้ารออนุมัติ (master_edit)', () => {
  it('พนักงานแก้ลูกค้า → ร่าง 202 เก็บเฉพาะช่องที่เปลี่ยน ของจริงยังไม่เปลี่ยน', async () => {
    const admin = createTestUser({ role: 'ADMIN' })
    const user = createTestUser({ role: 'USER', tenantId: admin.tenantId })
    const id = seedCustomer(admin.tenantId)

    const res = await request(app).put(`/api/customers/${id}`).set('Authorization', `Bearer ${user.token}`)
      .send({ name: 'ร้านใหม่', phone: '0811111111', email: 'old@x.com', creditLimit: 5000 })

    expect(res.status).toBe(202)
    expect(res.body.pending_approval).toBe(true)
    expect(customer(id).name).toBe('ร้านเดิม')
    const stored = JSON.parse(pendingOf(id).payload)
    expect(stored.update).toEqual({ name: 'ร้านใหม่', creditLimit: 5000 })
    expect(stored.before).toEqual({ name: 'ร้านเดิม', creditLimit: 1000 })
  })

  it('MANAGER อนุมัติร่าง → เขียนเฉพาะช่องที่ขอ ช่องที่คนอื่นแก้ระหว่างรอไม่โดนทับ', async () => {
    const manager = createTestUser({ role: 'MANAGER' })
    const user = createTestUser({ role: 'USER', tenantId: manager.tenantId })
    const id = seedCustomer(manager.tenantId)
    await request(app).put(`/api/customers/${id}`).set('Authorization', `Bearer ${user.token}`).send({ name: 'ร้านใหม่' })
    db.prepare("UPDATE customers SET email = 'changed@x.com' WHERE id = ?").run(id)

    const inbox = await request(app).get('/api/approval/pending').set('Authorization', `Bearer ${manager.token}`)
    expect(inbox.body.data.some((r: any) => r.reference_id === id)).toBe(true)

    const res = await decide(manager.token, pendingOf(id).id, 'APPROVED')
    expect(res.status).toBe(200)
    expect(customer(id).name).toBe('ร้านใหม่')
    expect(customer(id).email).toBe('changed@x.com')
  })

  it('ปฏิเสธร่าง → ข้อมูลไม่เปลี่ยน', async () => {
    const admin = createTestUser({ role: 'ADMIN' })
    const user = createTestUser({ role: 'USER', tenantId: admin.tenantId })
    const id = seedCustomer(admin.tenantId)
    await request(app).put(`/api/customers/${id}`).set('Authorization', `Bearer ${user.token}`).send({ name: 'ร้านใหม่' })
    await decide(admin.token, pendingOf(id).id, 'REJECTED')
    expect(customer(id).name).toBe('ร้านเดิม')
  })

  it('มีร่างค้างอยู่แล้ว แก้ซ้ำ → 409 บอกเลขคำขอเดิม ไม่สร้างคำขอใหม่', async () => {
    const admin = createTestUser({ role: 'ADMIN' })
    const user = createTestUser({ role: 'USER', tenantId: admin.tenantId })
    const id = seedCustomer(admin.tenantId)
    await request(app).put(`/api/customers/${id}`).set('Authorization', `Bearer ${user.token}`).send({ name: 'A' })
    const second = await request(app).put(`/api/customers/${id}`).set('Authorization', `Bearer ${user.token}`).send({ name: 'B' })
    expect(second.status).toBe(409)
    const n = db.prepare('SELECT COUNT(*) c FROM approval_requests WHERE reference_id = ?').get(id) as any
    expect(n.c).toBe(1)
  })

  it('ADMIN / MANAGER แก้ได้ทันที (บันทึก AUTO ไว้ดูย้อนหลัง)', async () => {
    for (const role of ['ADMIN', 'MANAGER'] as const) {
      const u = createTestUser({ role })
      const id = seedCustomer(u.tenantId)
      const res = await request(app).put(`/api/customers/${id}`).set('Authorization', `Bearer ${u.token}`).send({ phone: '0899999999' })
      expect(res.status).toBe(200)
      expect(customer(id).phone).toBe('0899999999')
      const auto = db.prepare("SELECT status FROM approval_requests WHERE reference_id = ?").get(id) as any
      expect(auto.status).toBe('AUTO')
    }
  })

  it('ค่าไม่ผ่านตรวจ (เลขภาษีไม่ครบ 13 หลัก) → 400 ไม่สร้างร่าง', async () => {
    const admin = createTestUser({ role: 'ADMIN' })
    const user = createTestUser({ role: 'USER', tenantId: admin.tenantId })
    const id = seedCustomer(admin.tenantId)
    const res = await request(app).put(`/api/customers/${id}`).set('Authorization', `Bearer ${user.token}`).send({ taxId: '123' })
    expect(res.status).toBe(400)
    expect(pendingOf(id)).toBeFalsy()
  })

  it('คู่ค้า: พนักงานแก้ → ร่าง, ADMIN อนุมัติ → เปลี่ยนจริง', async () => {
    const admin = createTestUser({ role: 'ADMIN' })
    const user = createTestUser({ role: 'POWERUSER', tenantId: admin.tenantId })
    const id = seedSupplier(admin.tenantId)
    const res = await request(app).put(`/api/suppliers/${id}`).set('Authorization', `Bearer ${user.token}`).send({ name: 'ผู้ขายใหม่' })
    expect(res.status).toBe(202)
    expect(supplier(id).name).toBe('ผู้ขายเดิม')
    await decide(admin.token, pendingOf(id).id, 'APPROVED')
    expect(supplier(id).name).toBe('ผู้ขายใหม่')
  })

  it('พนักงานอนุมัติร่างตัวเอง/ของคนอื่นไม่ได้', async () => {
    const admin = createTestUser({ role: 'ADMIN' })
    const user = createTestUser({ role: 'USER', tenantId: admin.tenantId })
    const other = createTestUser({ role: 'USER', tenantId: admin.tenantId })
    const id = seedCustomer(admin.tenantId)
    await request(app).put(`/api/customers/${id}`).set('Authorization', `Bearer ${user.token}`).send({ name: 'X' })
    const res = await decide(other.token, pendingOf(id).id, 'APPROVED')
    expect(res.status).toBe(403)
    expect(customer(id).name).toBe('ร้านเดิม')
  })
})
