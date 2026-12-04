import { describe, it, expect } from 'vitest'
import express from 'express'
import request from 'supertest'
import db from '../../db/sqlite'
import { generateId } from '../../utils/id'
import { authenticate } from '../../middleware/auth.middleware'
import salesOrdersRouter from './salesOrders'
import stockRouter from '../stock.routes'
import { createTestUser } from '../../test/testAuth'

const app = express()
app.use(express.json())
app.use('/api/sales-orders', authenticate, salesOrdersRouter)
app.use('/api/stock', stockRouter)

function seedDraftSO(tenantId: string, amount = 1000) {
  const customerId = generateId()
  db.prepare(`
    INSERT INTO customers (id, code, name, type, contact_name, email, phone, city, tenant_id)
    VALUES (?, ?, 'ลูกค้าทดสอบ', 'RETAIL', 'x', 'x@example.com', '0800000000', 'BKK', ?)
  `).run(customerId, 'CUS-' + customerId.slice(0, 8), tenantId)

  const soId = generateId()
  db.prepare(`
    INSERT INTO sales_orders (id, tenant_id, so_number, customer_id, total_amount, status)
    VALUES (?, ?, ?, ?, ?, 'DRAFT')
  `).run(soId, tenantId, 'SO-TEST-' + soId.slice(0, 8), customerId, amount)

  return soId
}

function openSalesOrderApproval(tenantId: string, role = 'USER', threshold = 0) {
  db.prepare(`
    INSERT INTO approval_settings (id, tenant_id, role, module_type, approval_required, auto_approve_threshold)
    VALUES (?, ?, ?, 'sales_order', 1, ?)
  `).run(generateId(), tenantId, role, threshold)
}

/**
 * เดิมตรรกะนี้ query approval_settings/user_approval_permissions ตรงๆ ในไฟล์นี้เอง
 * (ไม่รู้จัก ADMIN/MASTER/can_bypass ของประตูกลาง) — เทสต์นี้ยืนยันว่าย้ายมาเรียก
 * approvalGate.service แล้วพฤติกรรมเดิม (PENDING_APPROVAL + reference_type ที่ executor รู้จัก)
 * ยังอยู่ครบ พร้อมพฤติกรรมใหม่ที่ควรได้ (ADMIN ผ่านเลย, bypass มี log ประวัติ)
 */
describe('ยืนยันคำสั่งขาย (PUT /sales-orders/:id/status → CONFIRMED) ผ่านประตูอนุมัติกลาง', () => {
  it('USER + หมวดเปิด → ถูกบล็อก, SO เป็น PENDING_APPROVAL, เกิดคำขอ module_type=sales_order/reference_type=sales_orders', async () => {
    const user = createTestUser({ role: 'USER' })
    openSalesOrderApproval(user.tenantId, 'USER')
    const soId = seedDraftSO(user.tenantId, 5000)

    const res = await request(app).put(`/api/sales-orders/${soId}/status`)
      .set('Authorization', `Bearer ${user.token}`)
      .send({ status: 'CONFIRMED' })

    expect(res.status).toBe(202)
    expect(res.body.pending_approval).toBe(true)

    const so = db.prepare('SELECT status FROM sales_orders WHERE id = ?').get(soId) as any
    expect(so.status).toBe('PENDING_APPROVAL')

    const reqRow = db.prepare(
      "SELECT * FROM approval_requests WHERE reference_id = ? AND status = 'PENDING'"
    ).get(soId) as any
    expect(reqRow).toBeTruthy()
    expect(reqRow.module_type).toBe('sales_order')
    expect(reqRow.reference_type).toBe('sales_orders')
    expect(reqRow.request_number).toMatch(/^APR/)   // เลขที่ออกจากประตูกลาง ไม่ใช่ 'APR-SO-'+Date.now() แบบเดิม
  })

  it('ADMIN → ผ่านเลย ไม่ถูกบล็อก, SO ถูกยืนยันเป็น CONFIRMED ทันที (ไม่มีคำขอ PENDING ค้าง)', async () => {
    const admin = createTestUser({ role: 'ADMIN' })
    openSalesOrderApproval(admin.tenantId, 'ADMIN')   // แม้หมวดเปิดไว้ก็ต้องผ่าน
    const soId = seedDraftSO(admin.tenantId, 5000)

    const res = await request(app).put(`/api/sales-orders/${soId}/status`)
      .set('Authorization', `Bearer ${admin.token}`)
      .send({ status: 'CONFIRMED' })

    expect(res.status).toBe(200)
    const so = db.prepare('SELECT status FROM sales_orders WHERE id = ?').get(soId) as any
    expect(so.status).toBe('CONFIRMED')

    // ADMIN มี bypass ทุกหมวดโดยธรรมชาติ (hasBypass) → recordAutoAction บันทึกเป็นแถว
    // สถานะ AUTO ให้ (ไม่ใช่ PENDING ที่ต้องรออนุมัติ) เพื่อให้ผู้บริหารมองย้อนได้ว่าใครทำอะไร
    const pendingRow = db.prepare(
      "SELECT COUNT(*) c FROM approval_requests WHERE reference_id = ? AND status = 'PENDING'"
    ).get(soId) as any
    expect(pendingRow.c).toBe(0)

    const autoRow = db.prepare(
      "SELECT * FROM approval_requests WHERE reference_id = ? AND status = 'AUTO'"
    ).get(soId) as any
    expect(autoRow).toBeTruthy()
    expect(autoRow.requester_id).toBe(admin.userId)
  })

  it('USER มีสิทธิ์ can_bypass → ผ่านเลยเหมือน ADMIN แต่มี log ประวัติสถานะ AUTO', async () => {
    const user = createTestUser({ role: 'USER' })
    openSalesOrderApproval(user.tenantId, 'USER')
    db.prepare(`
      INSERT INTO user_approval_permissions (id, tenant_id, user_id, module_type, can_bypass)
      VALUES (?, ?, ?, 'sales_order', 1)
    `).run(generateId(), user.tenantId, user.userId)
    const soId = seedDraftSO(user.tenantId, 5000)

    const res = await request(app).put(`/api/sales-orders/${soId}/status`)
      .set('Authorization', `Bearer ${user.token}`)
      .send({ status: 'CONFIRMED' })

    expect(res.status).toBe(200)
    const so = db.prepare('SELECT status FROM sales_orders WHERE id = ?').get(soId) as any
    expect(so.status).toBe('CONFIRMED')

    const autoRow = db.prepare(
      "SELECT * FROM approval_requests WHERE reference_id = ? AND status = 'AUTO'"
    ).get(soId) as any
    expect(autoRow).toBeTruthy()
    expect(autoRow.requester_id).toBe(user.userId)
    expect(autoRow.module_type).toBe('sales_order')
  })

  it('ยอดต่ำกว่า auto_approve_threshold → ผ่านเลยไม่ต้องรออนุมัติ แต่ลงบันทึกความเคลื่อนไหว (AUTO)', async () => {
    const user = createTestUser({ role: 'USER' })
    openSalesOrderApproval(user.tenantId, 'USER', 10000)   // เกณฑ์ 10,000
    const soId = seedDraftSO(user.tenantId, 3000)          // ยอด 3,000 ต่ำกว่าเกณฑ์

    const res = await request(app).put(`/api/sales-orders/${soId}/status`)
      .set('Authorization', `Bearer ${user.token}`)
      .send({ status: 'CONFIRMED' })

    expect(res.status).toBe(200)
    const rows = db.prepare('SELECT status FROM approval_requests WHERE reference_id = ?').all(soId) as any[]
    expect(rows.map(r => r.status)).toEqual(['AUTO'])
  })
})

/**
 * Sales Phase 2: ยืนยัน SO = จองสต็อก (reserved_qty) ไม่ตัดสต็อก ไม่ลงต้นทุน ไม่บล็อกด้วยสต็อก
 * ตัดสต็อก/ต้นทุนจริงย้ายไปตอนยืนยันใบส่งของ · SO เก่า (legacy_stock_deducted = 1) ไม่จอง ไม่ตัดซ้ำ
 */
function seedStock(tenantId: string, quantity: number, unitCost = 10) {
  const stockId = generateId()
  db.prepare(`INSERT INTO stock_items (id, tenant_id, sku, name, category, quantity, unit, base_unit, unit_cost, location, status)
              VALUES (?, ?, ?, 'สินค้าเทสต์ Phase2', 'FINISHED', ?, 'pcs', 'pcs', ?, 'MAIN', 'ACTIVE')`).run(stockId, tenantId, stockId, quantity, unitCost)
  return stockId
}

/** SO DRAFT ที่มี 1 บรรทัด (qty x price, ไม่มี VAT) — total_amount ตรงกับบรรทัด */
function seedSOWithLine(tenantId: string, stockId: string, qty: number, price = 100) {
  const soId = seedDraftSO(tenantId, qty * price)
  const so = db.prepare('SELECT customer_id, so_number FROM sales_orders WHERE id = ?').get(soId) as any
  const lineId = generateId()
  db.prepare(`INSERT INTO sales_order_items (id, tenant_id, sales_order_id, stock_item_id, product_name, quantity, unit_price, total_price, unit)
              VALUES (?, ?, ?, ?, 'สินค้าเทสต์ Phase2', ?, ?, ?, 'pcs')`).run(lineId, tenantId, soId, stockId, qty, price, qty * price)
  return { soId, lineId, customerId: so.customer_id as string, soNumber: so.so_number as string }
}

const putStatus = (token: string, soId: string, body: any) =>
  request(app).put(`/api/sales-orders/${soId}/status`).set('Authorization', `Bearer ${token}`).send(body)

async function confirmedSO(admin: { tenantId: string; token: string }, stockQty: number, soQty: number) {
  const stockId = seedStock(admin.tenantId, stockQty)
  const so = seedSOWithLine(admin.tenantId, stockId, soQty)
  const res = await putStatus(admin.token, so.soId, { status: 'CONFIRMED' })
  expect(res.status).toBe(200)
  return { stockId, ...so, res }
}

describe('ยืนยัน SO จองสต็อก ไม่ตัดสต็อก ไม่บล็อก (PUT /sales-orders/:id/status → CONFIRMED)', () => {
  it('สต็อกไม่พอก็ยืนยันได้ → จอง 10 ตัว, สต็อกจริงไม่ขยับ, ไม่มี OUT/SO_COGS, คืน shortfall (ขาด 7)', async () => {
    const admin = createTestUser({ role: 'ADMIN' })
    const { stockId, soId, lineId, res } = await confirmedSO(admin, 3, 10)

    expect(res.body.data.status).toBe('CONFIRMED')
    expect(res.body.shortfall).toHaveLength(1)
    expect(res.body.shortfall[0]).toMatchObject({ soItemId: lineId, stockItemId: stockId, requiredBaseQty: 10, onHandQty: 3, reservedQty: 0, availableQty: 3, shortfallQty: 7, baseUnit: 'pcs' })

    expect((db.prepare('SELECT reserved_qty FROM sales_order_items WHERE id = ?').get(lineId) as any).reserved_qty).toBe(10)
    expect((db.prepare('SELECT quantity FROM stock_items WHERE id = ?').get(stockId) as any).quantity).toBe(3)
    expect(db.prepare("SELECT COUNT(*) c FROM stock_movements WHERE stock_item_id = ?").get(stockId)).toMatchObject({ c: 0 })
    expect(db.prepare("SELECT COUNT(*) c FROM journal_entries WHERE tenant_id = ? AND reference_type = 'SO_COGS'").get(admin.tenantId)).toMatchObject({ c: 0 })
  })

  it('สต็อกพอ → shortfall ว่าง · ยิง CONFIRMED ซ้ำ → จองเท่าเดิม ไม่ซ้อน', async () => {
    const admin = createTestUser({ role: 'ADMIN' })
    const { stockId, soId, lineId, res } = await confirmedSO(admin, 50, 10)
    expect(res.body.shortfall).toEqual([])

    const again = await putStatus(admin.token, soId, { status: 'CONFIRMED' })
    expect(again.status).toBe(200)
    expect((db.prepare('SELECT reserved_qty FROM sales_order_items WHERE id = ?').get(lineId) as any).reserved_qty).toBe(10)
    expect((db.prepare('SELECT quantity FROM stock_items WHERE id = ?').get(stockId) as any).quantity).toBe(50)
  })

  it('SO ใหม่กดข้ามไป DELIVERED/PARTIAL เองไม่ได้ → 409 USE_DELIVERY_ORDER', async () => {
    const admin = createTestUser({ role: 'ADMIN' })
    const { soId } = await confirmedSO(admin, 50, 10)
    expect((await putStatus(admin.token, soId, { status: 'PROCESSING' })).status).toBe(200)
    expect((await putStatus(admin.token, soId, { status: 'READY' })).status).toBe(200)
    const res = await putStatus(admin.token, soId, { status: 'DELIVERED' })
    expect(res.status).toBe(409)
    expect(res.body.code).toBe('USE_DELIVERY_ORDER')
  })
})

describe('GET /api/stock: available = on_hand − reserved', () => {
  it('SO ใหม่ 2 ใบจองรวม 13, SO ที่เคยมี OUT ค้าง (legacy) จอง 0 → on_hand 20 / reserved 13 / available 7', async () => {
    const admin = createTestUser({ role: 'ADMIN' })
    const stockId = seedStock(admin.tenantId, 20)
    const a = seedSOWithLine(admin.tenantId, stockId, 5)
    const b = seedSOWithLine(admin.tenantId, stockId, 8)
    const c = seedSOWithLine(admin.tenantId, stockId, 9)
    // c เคยตัดสต็อกไปแล้วตามระบบเดิม (OUT 'SO: x') → ถูกทำเครื่องหมาย legacy ตอนยืนยัน ไม่จอง ไม่ตัดซ้ำ
    db.prepare(`INSERT INTO stock_movements (id, tenant_id, stock_item_id, type, quantity, reference, created_by)
                VALUES (?, ?, ?, 'OUT', 4, ?, 'system')`).run(generateId(), admin.tenantId, stockId, `SO: ${c.soNumber}`)
    for (const so of [a, b, c]) expect((await putStatus(admin.token, so.soId, { status: 'CONFIRMED' })).status).toBe(200)

    expect((db.prepare('SELECT legacy_stock_deducted l FROM sales_orders WHERE id = ?').get(c.soId) as any).l).toBe(1)
    expect((db.prepare('SELECT reserved_qty q FROM sales_order_items WHERE id = ?').get(c.lineId) as any).q).toBe(0)

    const res = await request(app).get('/api/stock').set('Authorization', `Bearer ${admin.token}`)
    expect(res.status).toBe(200)
    const row = res.body.data.find((r: any) => r.id === stockId)
    expect(row).toMatchObject({ onHandQty: 20, reservedQty: 13, availableQty: 7 })
  })

  it('จองเกินของที่มี → availableQty ติดลบ (ต้องผลิตเพิ่ม)', async () => {
    const admin = createTestUser({ role: 'ADMIN' })
    const { stockId } = await confirmedSO(admin, 2, 5)
    const res = await request(app).get('/api/stock').set('Authorization', `Bearer ${admin.token}`)
    expect(res.body.data.find((r: any) => r.id === stockId)).toMatchObject({ onHandQty: 2, reservedQty: 5, availableQty: -3 })
  })
})

describe('ยกเลิก SO ที่ยืนยันแล้ว', () => {
  it('SO ใหม่: เลิกจอง ไม่คืนสต็อก (ไม่เคยตัด) ไม่มี RETURN', async () => {
    const admin = createTestUser({ role: 'ADMIN' })
    const { stockId, soId, lineId } = await confirmedSO(admin, 3, 10)

    const res = await putStatus(admin.token, soId, { status: 'CANCELLED' })
    expect(res.status).toBe(200)
    expect(res.body.data.status).toBe('CANCELLED')
    expect((db.prepare('SELECT reserved_qty FROM sales_order_items WHERE id = ?').get(lineId) as any).reserved_qty).toBe(0)
    expect((db.prepare('SELECT quantity FROM stock_items WHERE id = ?').get(stockId) as any).quantity).toBe(3)
    expect(db.prepare("SELECT COUNT(*) c FROM stock_movements WHERE stock_item_id = ?").get(stockId)).toMatchObject({ c: 0 })
  })

  it('SO เก่า (legacy, ตัดสต็อกไปแล้ว): ยกเลิกคืนสต็อกเหมือนเดิม — OUT 10 → คืน RETURN 10', async () => {
    const admin = createTestUser({ role: 'ADMIN' })
    const stockId = seedStock(admin.tenantId, 40) // หลังตัด 10 แล้ว
    const { soId, lineId, soNumber } = seedSOWithLine(admin.tenantId, stockId, 10)
    db.prepare("UPDATE sales_orders SET status = 'CONFIRMED', legacy_stock_deducted = 1 WHERE id = ?").run(soId)
    db.prepare(`INSERT INTO stock_movements (id, tenant_id, stock_item_id, type, quantity, source_line_id, reference, created_by)
                VALUES (?, ?, ?, 'OUT', 10, ?, ?, 'system')`).run(generateId(), admin.tenantId, stockId, lineId, `SO: ${soNumber}`)

    const res = await putStatus(admin.token, soId, { status: 'CANCELLED' })
    expect(res.status).toBe(200)
    expect((db.prepare('SELECT quantity FROM stock_items WHERE id = ?').get(stockId) as any).quantity).toBe(50)
    expect(db.prepare("SELECT COUNT(*) c FROM stock_movements WHERE stock_item_id = ? AND type = 'RETURN'").get(stockId)).toMatchObject({ c: 1 })
  })

  it('SO เก่าที่ไม่มี movement เลย (ข้อมูล seed): ยังคืนสต็อกแบบเอกสารเก่าเหมือนเดิม', async () => {
    const admin = createTestUser({ role: 'ADMIN' })
    const stockId = seedStock(admin.tenantId, 40)
    const { soId } = seedSOWithLine(admin.tenantId, stockId, 10)
    db.prepare("UPDATE sales_orders SET status = 'CONFIRMED', legacy_stock_deducted = 1 WHERE id = ?").run(soId)

    expect((await putStatus(admin.token, soId, { status: 'CANCELLED' })).status).toBe(200)
    expect((db.prepare('SELECT quantity FROM stock_items WHERE id = ?').get(stockId) as any).quantity).toBe(50)
  })
})

describe('แก้รายการ SO ที่ยืนยันแล้ว (PUT /sales-orders/:id/confirmed-items)', () => {
  const editBody = (c: { stockId: string; lineId: string }, quantity: number, extra: any = {}) => ({
    reason: 'ลูกค้าเปลี่ยนจำนวน',
    items: [{ id: c.lineId, stockItemId: c.stockId, productName: 'สินค้าเทสต์ Phase2', quantity, unit: 'pcs', unitPrice: 100 }],
    ...extra,
  })
  const put = (token: string, soId: string, body: any) =>
    request(app).put(`/api/sales-orders/${soId}/confirmed-items`).set('Authorization', `Bearer ${token}`).send(body)

  it('MANAGER เพิ่มยอด 1,000 → 1,200: ทำเลย, ปรับยอดจอง 12, จดประวัติ UP', async () => {
    const admin = createTestUser({ role: 'ADMIN' })
    const mgr = createTestUser({ role: 'MANAGER', tenantId: admin.tenantId })
    const c = await confirmedSO(admin, 100, 10)

    const res = await put(mgr.token, c.soId, editBody(c, 12))
    expect(res.status).toBe(200)
    expect(res.body.data.total_amount).toBe(1200)
    expect(res.body.shortfall).toEqual([])
    expect((db.prepare('SELECT reserved_qty q, quantity FROM sales_order_items WHERE id = ?').get(c.lineId) as any)).toMatchObject({ q: 12, quantity: 12 })

    const logs = db.prepare('SELECT * FROM sales_order_edit_logs WHERE sales_order_id = ?').all(c.soId) as any[]
    expect(logs).toHaveLength(1)
    expect(logs[0]).toMatchObject({ change_direction: 'UP', old_total: 1000, new_total: 1200, edited_by: mgr.userId, tenant_id: admin.tenantId })
    expect(JSON.parse(logs[0].before_json).items[0].quantity).toBe(10)
    expect(JSON.parse(logs[0].after_json).items[0].quantity).toBe(12)

    const api = await request(app).get(`/api/sales-orders/${c.soId}/edit-logs`).set('Authorization', `Bearer ${mgr.token}`)
    expect(api.body.data[0]).toMatchObject({ changeDirection: 'UP', oldTotal: 1000, newTotal: 1200 })
  })

  it('เพิ่มยอดแล้วของไม่พอ → ยังผ่าน + shortfall บอกส่วนที่ขาด', async () => {
    const admin = createTestUser({ role: 'ADMIN' })
    const c = await confirmedSO(admin, 4, 4)
    const res = await put(admin.token, c.soId, editBody(c, 9))
    expect(res.status).toBe(200)
    expect(res.body.shortfall[0]).toMatchObject({ requiredBaseQty: 9, shortfallQty: 5 })
  })

  it('ลดยอด → สร้างคำขออนุมัติ (202) ยังไม่เปลี่ยนอะไร', async () => {
    const admin = createTestUser({ role: 'ADMIN' })
    const mgr = createTestUser({ role: 'MANAGER', tenantId: admin.tenantId })
    db.prepare(`INSERT INTO approval_settings (id, tenant_id, role, module_type, approval_required, auto_approve_threshold)
                VALUES (?, ?, 'MANAGER', 'doc_edit', 1, 0)`).run(generateId(), admin.tenantId)
    const c = await confirmedSO(admin, 100, 10)

    const res = await put(mgr.token, c.soId, editBody(c, 5))
    expect(res.status).toBe(202)
    expect(res.body.pending_approval).toBe(true)
    expect(res.body.request_number).toMatch(/^APR/)

    const reqRow = db.prepare("SELECT * FROM approval_requests WHERE reference_id = ? AND status = 'PENDING'").get(c.soId) as any
    expect(reqRow).toMatchObject({ module_type: 'doc_edit', reference_type: 'sales_orders' })
    expect(JSON.parse(reqRow.payload).update.items[0].quantity).toBe(5)
    expect((db.prepare('SELECT total_amount FROM sales_orders WHERE id = ?').get(c.soId) as any).total_amount).toBe(1000)
    expect((db.prepare('SELECT reserved_qty q, quantity FROM sales_order_items WHERE id = ?').get(c.lineId) as any)).toMatchObject({ q: 10, quantity: 10 })
    expect(db.prepare('SELECT COUNT(*) c FROM sales_order_edit_logs WHERE sales_order_id = ?').get(c.soId)).toMatchObject({ c: 0 })

    // มีคำขอค้างอยู่ → แก้ซ้ำไม่ได้ และออกใบส่งของไม่ได้
    expect((await put(mgr.token, c.soId, editBody(c, 4))).body.code).toBe('EDIT_PENDING_APPROVAL')
    const doRes = await request(app).post(`/api/sales-orders/${c.soId}/delivery-orders`).set('Authorization', `Bearer ${mgr.token}`).send({})
    expect(doRes.status).toBe(409)
    expect(doRes.body.code).toBe('EDIT_PENDING_APPROVAL')
  })

  it('USER เพิ่มยอดเองไม่ได้ → 403 FORBIDDEN_ROLE, ไม่เปลี่ยนอะไร', async () => {
    const admin = createTestUser({ role: 'ADMIN' })
    const user = createTestUser({ role: 'USER', tenantId: admin.tenantId })
    const c = await confirmedSO(admin, 100, 10)

    const res = await put(user.token, c.soId, editBody(c, 12))
    expect(res.status).toBe(403)
    expect(res.body.code).toBe('FORBIDDEN_ROLE')
    expect((db.prepare('SELECT total_amount FROM sales_orders WHERE id = ?').get(c.soId) as any).total_amount).toBe(1000)
  })

  it('ลดยอดต่ำกว่ามัดจำที่รับไว้โดยไม่เลือกคืนเงิน/เครดิต → 409 ADVANCE_SETTLEMENT_REQUIRED', async () => {
    const admin = createTestUser({ role: 'ADMIN' })
    const c = await confirmedSO(admin, 100, 10)
    db.prepare(`INSERT INTO advance_receipts (id, tenant_id, advance_number, sales_order_id, customer_id, receipt_date, payment_method,
                  subtotal_amount, tax_amount, total_amount, remaining_amount, remaining_base, remaining_vat, status)
                VALUES (?, ?, ?, ?, ?, '2026-12-01', 'CASH', 800, 0, 800, 800, 800, 0, 'ISSUED')`)
      .run(generateId(), admin.tenantId, 'ADV-T-' + c.soId.slice(0, 6), c.soId, c.customerId)

    const res = await put(admin.token, c.soId, editBody(c, 5)) // 500 < มัดจำ 800
    expect(res.status).toBe(409)
    expect(res.body.code).toBe('ADVANCE_SETTLEMENT_REQUIRED')
    expect((db.prepare('SELECT total_amount FROM sales_orders WHERE id = ?').get(c.soId) as any).total_amount).toBe(1000)
  })

  it('ไม่ระบุเหตุผล → 400 REASON_REQUIRED · มีใบส่งของแล้ว → 409 HAS_DELIVERY_ORDER', async () => {
    const admin = createTestUser({ role: 'ADMIN' })
    const c = await confirmedSO(admin, 100, 10)
    const noReason = await put(admin.token, c.soId, { ...editBody(c, 12), reason: ' ' })
    expect(noReason.status).toBe(400)
    expect(noReason.body.code).toBe('REASON_REQUIRED')

    db.prepare(`INSERT INTO delivery_orders (id, tenant_id, do_number, sales_order_id, customer_id, status) VALUES (?, ?, ?, ?, ?, 'SHIPPED')`)
      .run(generateId(), admin.tenantId, 'DO-T-' + c.soId.slice(0, 6), c.soId, c.customerId)
    const res = await put(admin.token, c.soId, editBody(c, 12))
    expect(res.status).toBe(409)
    expect(res.body.code).toBe('HAS_DELIVERY_ORDER')
  })

  it('ออกใบส่งของ 2 ใบต่อ SO ได้ (ส่งทยอย) แต่เกินค้างส่งไม่ได้ · production-plan ไม่นับยอดจองของ SO ตัวเอง', async () => {
    const admin = createTestUser({ role: 'ADMIN' })
    const c = await confirmedSO(admin, 10, 10)
    const post = (items: any) => request(app).post(`/api/sales-orders/${c.soId}/delivery-orders`).set('Authorization', `Bearer ${admin.token}`).send({ items })

    expect((await post([{ salesOrderItemId: c.lineId, quantity: 4 }])).status).toBe(201)
    expect((await post([{ salesOrderItemId: c.lineId, quantity: 6 }])).status).toBe(201)
    const over = await post([{ salesOrderItemId: c.lineId, quantity: 1 }])
    expect(over.status).toBe(400)
    expect(over.body.code).toBe('EXCEEDS_REMAINING_QTY')

    // สต็อก 10 จอง 10 โดย SO นี้เอง → ไม่ขาด (ไม่ใช่ขาด 10 เพราะนับจองตัวเองซ้ำ)
    const plan = await request(app).get(`/api/sales-orders/${c.soId}/production-plan`).set('Authorization', `Bearer ${admin.token}`)
    expect(plan.status).toBe(200)
    expect(plan.body.data.items).toEqual([])
  })
})
