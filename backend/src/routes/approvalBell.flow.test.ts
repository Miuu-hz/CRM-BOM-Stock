import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import express from 'express'
import request from 'supertest'
import db from '../db/sqlite'
import { generateId } from '../utils/id'
import stockRouter from './stock.routes'
import approvalRouter from './approval.routes'
import { createTestUser } from '../test/testAuth'
import { lineBotService } from '../services/line-bot.service'

const app = express()
app.use(express.json())
app.use('/api/stock', stockRouter)
app.use('/api/approval', approvalRouter)

const ISO_Z_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/

const tenantIds: string[] = []

function openStockApproval(tenantId: string, role = 'USER') {
  db.prepare(`
    INSERT INTO approval_settings (id, tenant_id, role, module_type, approval_required, auto_approve_threshold)
    VALUES (?, ?, ?, 'stock_adjust', 1, 0)
    ON CONFLICT(tenant_id, role, module_type) DO UPDATE SET approval_required = 1, auto_approve_threshold = 0
  `).run(generateId(), tenantId, role)
}

function seedStockItem(tenantId: string, quantity = 100) {
  const id = generateId()
  db.prepare(`
    INSERT INTO stock_items (id, tenant_id, sku, name, category, quantity, unit, base_unit, location, status, unit_cost, min_stock)
    VALUES (?, ?, ?, 'สินค้าทดสอบกระดิ่ง', 'RAW', ?, 'ชิ้น', 'ชิ้น', 'WH1', 'ACTIVE', 10, 5)
  `).run(id, tenantId, id, quantity)
  return id
}

function grantStockAdjustApprover(tenantId: string, userId: string) {
  db.prepare(`
    INSERT INTO user_approval_permissions (id, tenant_id, user_id, module_type, can_approve, can_approve_unlimited, approval_limit, can_bypass)
    VALUES (?, ?, ?, 'stock_adjust', 1, 0, 5000, 0)
  `).run(generateId(), tenantId, userId)
}

function cleanupTenant(tenantId: string) {
  db.prepare(
    'DELETE FROM journal_lines WHERE journal_entry_id IN (SELECT id FROM journal_entries WHERE tenant_id = ?)'
  ).run(tenantId)
  const tables = [
    'journal_entries',
    'accounts',
    'stock_adjustments',
    'stock_movements',
    'stock_items',
    'approval_logs',
    'approval_requests',
    'approval_settings',
    'user_approval_permissions',
    'document_sequences',
    'users',
  ]
  for (const table of tables) {
    db.prepare(`DELETE FROM ${table} WHERE tenant_id = ?`).run(tenantId)
  }
}

beforeEach(() => {
  vi.spyOn(lineBotService, 'notifyApprovalRequest').mockResolvedValue(undefined)
  vi.spyOn(lineBotService, 'notifyApprovalDecision').mockResolvedValue(undefined)
})

afterEach(() => {
  vi.restoreAllMocks()
  for (const tenantId of tenantIds) {
    cleanupTenant(tenantId)
  }
  tenantIds.length = 0
})

describe('Approval bell end-to-end API flow', () => {
  it('covers request creation, visibility/tenant isolation, approve & reject with ISO Z updated_at, and duplicate-decision guard', async () => {
    // Seed actors in Tenant A and Tenant B
    const admin = createTestUser({ role: 'ADMIN' })
    const requester = createTestUser({ role: 'USER', tenantId: admin.tenantId })
    db.prepare('UPDATE users SET departments = ? WHERE id = ?').run(
      JSON.stringify(['STOCK']),
      requester.userId
    )
    const otherDeptUser = createTestUser({ role: 'USER', tenantId: admin.tenantId })
    db.prepare('UPDATE users SET departments = ? WHERE id = ?').run(
      JSON.stringify(['SALES']),
      otherDeptUser.userId
    )
    const foreignAdmin = createTestUser({ role: 'ADMIN' })

    tenantIds.push(admin.tenantId, foreignAdmin.tenantId)
    openStockApproval(admin.tenantId, 'USER')
    const item1Id = seedStockItem(admin.tenantId, 100)

    // Stage 1: Real API request creation
    const createRes1 = await request(app)
      .post('/api/stock/movement')
      .set('Authorization', `Bearer ${requester.token}`)
      .send({
        stockItemId: item1Id,
        type: 'ADJUST',
        quantity: 15,
        unit: 'ชิ้น',
        notes: 'ตรวจนับสต็อก',
      })

    expect(createRes1.status).toBe(202)
    expect(createRes1.body.pending_approval).toBe(true)
    expect(createRes1.body.request_number).toBeTruthy()

    // Stage 2: Visibility & tenant/permission isolation
    const adminPending1 = await request(app)
      .get('/api/approval/pending')
      .set('Authorization', `Bearer ${admin.token}`)
    expect(adminPending1.status).toBe(200)
    const req1 = (adminPending1.body.data as any[]).find(
      (r) => r.request_number === createRes1.body.request_number
    )
    expect(req1).toBeTruthy()
    expect(req1.status).toBe('PENDING')
    expect(req1.reference_id).toBe(item1Id)

    const requesterMy1 = await request(app)
      .get('/api/approval/my-requests')
      .set('Authorization', `Bearer ${requester.token}`)
    expect(requesterMy1.status).toBe(200)
    const myReq1 = (requesterMy1.body.data as any[]).find((r) => r.id === req1.id)
    expect(myReq1).toBeTruthy()
    expect(myReq1.status).toBe('PENDING')

    const otherPending = await request(app)
      .get('/api/approval/pending')
      .set('Authorization', `Bearer ${otherDeptUser.token}`)
    expect(otherPending.status).toBe(200)
    expect(otherPending.body.data).toEqual([])
    expect((otherPending.body.data as any[]).some((r) => r.id === req1.id)).toBe(false)

    const otherMy = await request(app)
      .get('/api/approval/my-requests')
      .set('Authorization', `Bearer ${otherDeptUser.token}`)
    expect(otherMy.status).toBe(200)
    expect(otherMy.body.data).toEqual([])

    const foreignPending = await request(app)
      .get('/api/approval/pending')
      .set('Authorization', `Bearer ${foreignAdmin.token}`)
    expect(foreignPending.status).toBe(200)
    expect(foreignPending.body.data).toEqual([])
    expect((foreignPending.body.data as any[]).some((r) => r.id === req1.id)).toBe(false)

    const foreignMy = await request(app)
      .get('/api/approval/my-requests')
      .set('Authorization', `Bearer ${foreignAdmin.token}`)
    expect(foreignMy.status).toBe(200)
    expect(foreignMy.body.data).toEqual([])

    // Stage 3: Approve + ISO 'Z' updated_at + removed from /pending
    const beforeApprove = new Date().toISOString()
    const approveRes = await request(app)
      .put(`/api/approval/requests/${req1.id}/decision`)
      .set('Authorization', `Bearer ${admin.token}`)
      .send({ decision: 'APPROVED', comment: 'อนุมัติตามตรวจนับ' })

    expect(approveRes.status).toBe(200)
    expect(approveRes.body.success).toBe(true)

    const requesterMyAfterApprove = await request(app)
      .get('/api/approval/my-requests')
      .set('Authorization', `Bearer ${requester.token}`)
    expect(requesterMyAfterApprove.status).toBe(200)
    const req1Approved = (requesterMyAfterApprove.body.data as any[]).find((r) => r.id === req1.id)
    expect(req1Approved).toBeTruthy()
    expect(['APPROVED', 'EXECUTED']).toContain(req1Approved.status)
    expect(req1Approved.updated_at).toMatch(ISO_Z_RE)
    expect(Date.parse(req1Approved.updated_at)).toBeGreaterThanOrEqual(Date.parse(beforeApprove))

    const adminPendingAfterApprove = await request(app)
      .get('/api/approval/pending')
      .set('Authorization', `Bearer ${admin.token}`)
    expect(adminPendingAfterApprove.status).toBe(200)
    expect((adminPendingAfterApprove.body.data as any[]).some((r) => r.id === req1.id)).toBe(false)

    // Stage 4: Second request -> Reject with comment + ISO 'Z' updated_at
    const item2Id = seedStockItem(admin.tenantId, 50)
    const createRes2 = await request(app)
      .post('/api/stock/movement')
      .set('Authorization', `Bearer ${requester.token}`)
      .send({
        stockItemId: item2Id,
        type: 'OUT',
        quantity: 5,
        unit: 'ชิ้น',
        notes: 'ขอเบิกทดสอบ',
      })
    expect(createRes2.status).toBe(202)

    const adminPending2 = await request(app)
      .get('/api/approval/pending')
      .set('Authorization', `Bearer ${admin.token}`)
    expect(adminPending2.status).toBe(200)
    const req2 = (adminPending2.body.data as any[]).find(
      (r) => r.request_number === createRes2.body.request_number
    )
    expect(req2).toBeTruthy()

    const beforeReject = new Date().toISOString()
    const rejectRes = await request(app)
      .put(`/api/approval/requests/${req2.id}/decision`)
      .set('Authorization', `Bearer ${admin.token}`)
      .send({ decision: 'REJECTED', comment: 'เอกสารประกอบไม่ครบ' })
    expect(rejectRes.status).toBe(200)

    const requesterMyAfterReject = await request(app)
      .get('/api/approval/my-requests')
      .set('Authorization', `Bearer ${requester.token}`)
    expect(requesterMyAfterReject.status).toBe(200)
    const req2Rejected = (requesterMyAfterReject.body.data as any[]).find((r) => r.id === req2.id)
    expect(req2Rejected).toBeTruthy()
    expect(req2Rejected.status).toBe('REJECTED')
    expect(req2Rejected.approver_2_comment).toBe('เอกสารประกอบไม่ครบ')
    expect(req2Rejected.updated_at).toMatch(ISO_Z_RE)
    expect(Date.parse(req2Rejected.updated_at)).toBeGreaterThanOrEqual(Date.parse(beforeReject))

    const adminPendingAfterReject = await request(app)
      .get('/api/approval/pending')
      .set('Authorization', `Bearer ${admin.token}`)
    expect(adminPendingAfterReject.status).toBe(200)
    expect((adminPendingAfterReject.body.data as any[]).some((r) => r.id === req2.id)).toBe(false)

    // Stage 5: Idempotency / duplicate decision guard
    const dupRes1 = await request(app)
      .put(`/api/approval/requests/${req1.id}/decision`)
      .set('Authorization', `Bearer ${admin.token}`)
      .send({ decision: 'REJECTED', comment: 'เปลี่ยนใจ' })
    expect(dupRes1.status).toBe(400)
    expect(dupRes1.body.success).toBe(false)

    const dupRes2 = await request(app)
      .put(`/api/approval/requests/${req2.id}/decision`)
      .set('Authorization', `Bearer ${admin.token}`)
      .send({ decision: 'APPROVED' })
    expect(dupRes2.status).toBe(400)
    expect(dupRes2.body.success).toBe(false)

    const requesterMyFinal = await request(app)
      .get('/api/approval/my-requests')
      .set('Authorization', `Bearer ${requester.token}`)
    expect(requesterMyFinal.status).toBe(200)
    const req1Final = (requesterMyFinal.body.data as any[]).find((r) => r.id === req1.id)
    const req2Final = (requesterMyFinal.body.data as any[]).find((r) => r.id === req2.id)
    expect(req1Final.status).toBe(req1Approved.status)
    expect(req2Final.status).toBe('REJECTED')
  })

  it('hides a non-admin approver own PENDING request from /pending while showing it to other approvers and ADMIN', async () => {
    // Do not assign STOCK/CEO/IT/CTO departments so rbac.service.ts:can does not grant stock approve bypass
    const admin = createTestUser({ role: 'ADMIN' })
    const manager1 = createTestUser({ role: 'MANAGER', tenantId: admin.tenantId })
    const manager2 = createTestUser({ role: 'MANAGER', tenantId: admin.tenantId })

    tenantIds.push(admin.tenantId)
    openStockApproval(admin.tenantId, 'MANAGER')
    grantStockAdjustApprover(admin.tenantId, manager1.userId)
    grantStockAdjustApprover(admin.tenantId, manager2.userId)
    const itemId = seedStockItem(admin.tenantId, 100)

    // Note: ADMIN's own request via POST /api/stock/movement is skipped because gateOrCreate (approvalGate.service.ts) auto-approves ADMIN.
    const createRes = await request(app)
      .post('/api/stock/movement')
      .set('Authorization', `Bearer ${manager1.token}`)
      .send({
        stockItemId: itemId,
        type: 'ADJUST',
        quantity: 20,
        unit: 'ชิ้น',
        notes: 'ผู้จัดการขอปรับสต็อก',
      })

    expect(createRes.status).toBe(202)
    expect(createRes.body.pending_approval).toBe(true)
    expect(createRes.body.request_number).toBeTruthy()
    const requestNumber = createRes.body.request_number

    const manager1Pending = await request(app)
      .get('/api/approval/pending')
      .set('Authorization', `Bearer ${manager1.token}`)
    expect(manager1Pending.status).toBe(200)
    expect((manager1Pending.body.data as any[]).some((r) => r.request_number === requestNumber)).toBe(false)

    const manager1My = await request(app)
      .get('/api/approval/my-requests')
      .set('Authorization', `Bearer ${manager1.token}`)
    expect(manager1My.status).toBe(200)
    const myReq = (manager1My.body.data as any[]).find((r) => r.request_number === requestNumber)
    expect(myReq).toBeTruthy()
    expect(myReq.status).toBe('PENDING')

    const manager2Pending = await request(app)
      .get('/api/approval/pending')
      .set('Authorization', `Bearer ${manager2.token}`)
    expect(manager2Pending.status).toBe(200)
    const m2Req = (manager2Pending.body.data as any[]).find((r) => r.request_number === requestNumber)
    expect(m2Req).toBeTruthy()
    expect(m2Req.status).toBe('PENDING')

    const adminPending = await request(app)
      .get('/api/approval/pending')
      .set('Authorization', `Bearer ${admin.token}`)
    expect(adminPending.status).toBe(200)
    const adminReq = (adminPending.body.data as any[]).find((r) => r.request_number === requestNumber)
    expect(adminReq).toBeTruthy()
    expect(adminReq.status).toBe('PENDING')
  })
})
