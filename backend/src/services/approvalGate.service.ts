import db from '../db/sqlite'
import { generateId, formatDocumentNumber } from '../utils/id'
import { can, Role, Department } from './rbac.service'

/**
 * ประตูกลางของระบบอนุมัติ — ทุกจุดที่ต้องขออนุมัติเรียกผ่านไฟล์นี้ที่เดียว
 *
 * เดิมตรรกะ "ต้องอนุมัติมั้ย + สร้างคำขอ" ถูก copy ไว้ 4 ที่ (purchaseOrder.routes.ts,
 * purchase-request.routes.ts, sales/salesOrders.ts, mcp/tools/shared.ts) การเพิ่มหมวดใหม่
 * ต้องไม่เพิ่มสำเนาที่ 5
 *
 * โหมดเดียว (A) — กดปุ่ม → บล็อก + เก็บ payload ไว้ → อนุมัติแล้วระบบรัน action ให้
 * (โหมด B "ปลดล็อกแล้วแก้เอง" ถูกถอดออกแล้ว — doc_edit ตอนนี้เป็น draft แบบเดียวกับหมวดอื่น
 * คอลัมน์ consumed_at/expires_at ยังอยู่ในตาราง เผื่อใครอ้างอิงอยู่ แต่โค้ดฝั่งนี้ไม่เขียนแล้ว)
 */

export type GateCategory = 'stock_adjust' | 'pos_void' | 'doc_edit' | 'sales_order' | 'pos_invoice'
  // หมวดบันทึกความเคลื่อนไหว POS — pos_discount มีเพดานใน approval_settings, ที่เหลือเป็น log อย่างเดียว
  | 'pos_discount' | 'pos_item_void' | 'pos_cash_move' | 'pos_shift_close'
  // ปรับราคาขายรายรายการหน้า POS — log อย่างเดียว ไม่ต้องอนุมัติ (AUTO)
  | 'pos_price_override'
  // ค่าใช้จ่ายเงินสดที่แคชเชียร์ลงตอนปิดกะ — log อย่างเดียว ไม่ต้องอนุมัติ แต่ต้องเห็นทุกรายการ (+ LINE)
  | 'pos_shift_expense'
  // ยกเลิก/void เอกสารขาย (SO, ใบแจ้งหนี้, ใบเสร็จ, ใบลดหนี้) — ต้องขออนุมัติเสมอ ไม่ขึ้นกับ approval_settings
  | 'sales_cancel'
  // ยกเลิก/void เอกสารซื้อ (PO, ใบรับสินค้า, ใบแจ้งหนี้ซื้อ, ใบจ่ายเงิน, ใบคืนสินค้า) โดยคนที่ไม่มีสิทธิ์แผนก — ต้องขออนุมัติเสมอ
  | 'purchase_cancel'
  // รายการปรับปรุงปิดเดือน (AI ส่งมาเป็นร่างทาง MCP) — post ได้หลังคนอนุมัติเท่านั้น ไม่ขึ้นกับ approval_settings
  | 'close_adjust'
  // คำขอลาของพนักงาน (HR Phase 4) — อนุมัติแล้ว leave_requests → APPROVED ใน executeApprovedAction
  | 'leave'
  // คำขอเบิกล่วงหน้า/เงินยืม (HR Phase 6) — อนุมัติแล้ว employee_advances → APPROVED รอฝ่ายบุคคลจ่ายเงิน
  | 'advance'
  // คำขอแลกกะ (HR Phase 7) — เพื่อนตกลงแล้ว รออนุมัติ → สลับกะใน shift_assignments
  | 'shift_swap'
  // คำขอทำงานนอกสถานที่ — อนุมัติแล้ว offsite_requests → APPROVED วันนั้นเช็คอินได้ทุกที่
  | 'offsite'
  // แก้ทะเบียนลูกค้า/คู่ค้า — พนักงานแก้ = ร่างรออนุมัติเสมอ, ADMIN/MASTER/OWNER/MANAGER/GM แก้ได้เลยและอนุมัติร่างได้
  | 'master_edit'

/** ระดับความร้ายแรงในบันทึกความเคลื่อนไหว — เก็บใน payload.severity หน้า /approvals ใช้เลือกอีโมจิ */
export type Severity = 'high' | 'medium' | 'low' | 'info'

export interface GateUser {
  userId: string
  email: string
  role: string
  /** สำหรับเช็คระบบสิทธิ์เดิม (rbac.service.can) — ไม่ใส่มาก็ได้ ถือว่าไม่มีแผนก/ไม่มี custom */
  departments?: Department[]
  customPermissions?: Record<string, boolean>
}

const APPROVER_ROLES = new Set(['ADMIN', 'MASTER', 'OWNER'])

/**
 * หมวดที่ "ต้องขออนุมัติเสมอ" — เจ้าของสั่ง: ห้ามยกเลิกใบขายนอกจากการขออนุญาต
 * ไม่อ่าน approval_settings (ปิดไม่ได้) และไม่มี bypass รายคน/ตามแผนก — ข้ามได้เฉพาะ ADMIN/MASTER/OWNER
 * (ผู้เรียกต้อง recordAutoAction เองหลังทำสำเร็จ เหมือนหมวดอื่น)
 */
const ALWAYS_REQUIRED = new Set<GateCategory>(['sales_cancel', 'purchase_cancel', 'close_adjust', 'master_edit'])

// หมวดอนุมัติ → resource ในระบบสิทธิ์เดิม (Settings > สิทธิ์การใช้งาน) ที่ถือว่า "ผูกกัน"
const CATEGORY_RESOURCE: Record<GateCategory, string> = {
  stock_adjust: 'stock',
  pos_void: 'orders',
  doc_edit: 'purchase',
  sales_order: 'orders',
  pos_invoice: 'orders',
  pos_discount: 'orders',
  pos_item_void: 'orders',
  pos_cash_move: 'orders',
  pos_shift_close: 'orders',
  pos_shift_expense: 'orders',
  pos_price_override: 'orders',
  sales_cancel: 'orders',
  purchase_cancel: 'purchase',
  close_adjust: 'accounting',
  leave: 'hr',
  advance: 'hr',
  shift_swap: 'hr',
  offsite: 'hr',
  master_edit: 'customers',
}

/** GM ตามที่เจ้าของกำหนด (2026-10-24) = ADMIN/MASTER/OWNER หรือแผนก CEO */
export function isGm(user: GateUser): boolean {
  return APPROVER_ROLES.has(user.role) || !!user.departments?.includes('CEO')
}

/** หมวดแก้ทะเบียนลูกค้า/คู่ค้า: MANAGER แก้เองได้และอนุมัติร่างของคนอื่นได้ (เจ้าของสั่ง 2026-12-09: admin หรือ manager) */
export function managerActsOn(user: GateUser, category?: string): boolean {
  return category === 'master_edit' && user.role === 'MANAGER'
}

/** หมวดที่ต้องอนุมัติเสมอ (ยกเลิกเอกสารขาย/ซื้อ): GM ทำเองได้เลย และอนุมัติคำขอคนอื่นได้ไม่ต้องมอบสิทธิ์/ไม่ติดเพดาน 5,000 */
export function gmActsOn(user: GateUser, category?: string): boolean {
  return !!category && ALWAYS_REQUIRED.has(category as GateCategory) && isGm(user)
}

/**
 * หัวหน้าแผนกตรง (org_units.manager_employee_id) ของพนักงานที่ขอลา — ห้ามอนุมัติใบลาของตัวเอง
 * ponytail: เช็คเฉพาะแผนกตรง (e.org_unit_id) ไม่ไล่ขึ้นแผนกแม่ (parent_id) — ถ้ามีหลายชั้นค่อยใช้ recursive CTE
 */
export function isLeaveManagerFor(tenantId: string, userId: string, leaveRequestId: string, moduleType: string = 'leave'): boolean {
  if (!tenantId || !userId || !leaveRequestId) return false
  // shift_swap: หัวหน้าแผนกตรงของคนขอแลก (ทั้งสองคนควรอยู่แผนกเดียวกันอยู่แล้ว)
  const source = moduleType === 'shift_swap'
    ? '(SELECT id, tenant_id, requester_employee_id AS employee_id FROM shift_swaps)'
    : moduleType === 'offsite' ? 'offsite_requests' : 'leave_requests'
  const row = db.prepare(`
    SELECT 1
    FROM ${source} lr
    JOIN employees e ON e.id = lr.employee_id AND e.tenant_id = lr.tenant_id
    JOIN org_units ou ON ou.id = e.org_unit_id AND ou.tenant_id = lr.tenant_id
    JOIN employees m ON m.id = ou.manager_employee_id AND m.tenant_id = lr.tenant_id
    WHERE lr.tenant_id = ? AND lr.id = ?
      AND m.user_id = ?
      AND e.id <> m.id
      AND COALESCE(e.user_id, '') <> ?
    LIMIT 1
  `).get(tenantId, leaveRequestId, userId, userId)
  return !!row
}

/** ADMIN/MASTER/OWNER อนุมัติได้เสมอ นอกนั้นต้องถูกมอบสิทธิ์รายคน และไม่เกิน 5,000 บาท (หมวด leave เพิ่มหัวหน้าแผนกตรง) */
export function canApprove(tenantId: string, user: GateUser, moduleType?: string, amount = 0, referenceId?: string): boolean {
  if (APPROVER_ROLES.has(user.role) || gmActsOn(user, moduleType) || managerActsOn(user, moduleType)) return true
  if ((moduleType === 'leave' || moduleType === 'shift_swap' || moduleType === 'offsite') && referenceId && isLeaveManagerFor(tenantId, user.userId, referenceId, moduleType)) return true
  // Non-admins capped at 5,000 THB max
  if (amount > 5000) return false

  let query = 'SELECT 1 FROM user_approval_permissions WHERE tenant_id = ? AND user_id = ? AND can_approve = 1'
  const params: any[] = [tenantId, user.userId]
  if (moduleType) {
    query += ' AND (module_type = ? OR module_type IS NULL)'
    params.push(moduleType)
  }
  const perm = db.prepare(query + ' LIMIT 1').get(...params)
  return !!perm
}

/**
 * หมวดนี้เปิดใช้การอนุมัติกับ role นี้อยู่หรือเปล่า
 * ไม่มีแถวใน approval_settings = ไม่ต้องขออนุมัติ (ตรงกับคำอธิบายในหน้าตั้งค่าเดิม)
 */
export function isApprovalRequired(
  tenantId: string,
  user: GateUser,
  category: GateCategory,
  amount = 0
): boolean {
  if (APPROVER_ROLES.has(user.role) || gmActsOn(user, category) || managerActsOn(user, category)) return false
  if (ALWAYS_REQUIRED.has(category)) return true

  const setting = db.prepare(
    'SELECT approval_required, auto_approve_threshold FROM approval_settings WHERE tenant_id = ? AND role = ? AND module_type = ?'
  ).get(tenantId, user.role, category) as any

  if (!setting || setting.approval_required !== 1) return false
  if (setting.auto_approve_threshold > 0 && amount <= setting.auto_approve_threshold) return false
  return true
}

/** ส่วนลด POS เกินกี่ % ของยอดก่อนลดต้องขออนุมัติเสมอ — ตั้งที่ Settings → การอนุมัติ (แถว USER/pos_discount) ไม่ตั้ง = 40 */
export function posDiscountApprovalPct(tenantId: string): number {
  const row = db.prepare(
    "SELECT max_discount_pct FROM approval_settings WHERE tenant_id = ? AND role = 'USER' AND module_type = 'pos_discount'"
  ).get(tenantId) as any
  return row?.max_discount_pct ?? 40
}

/**
 * สิทธิ์ "ทำเลยไม่ต้องขออนุมัติ" — เป็นจริงถ้าเข้าเงื่อนไขข้อใดข้อหนึ่ง:
 *   (a) admin ให้สิทธิ์ can_bypass รายคน/รายหมวดไว้ตรงๆ (ตารางใหม่ที่ทำในงานนี้), หรือ
 *   (b) ระบบสิทธิ์เดิม (Settings > สิทธิ์การใช้งาน, rbac.service.can) ให้ action 'approve'
 *       บน resource ที่หมวดนี้ผูกไว้อยู่แล้ว (role+department หรือ customPermissions รายคน)
 * ต่างจาก canApprove (สิทธิ์อนุมัติ "คำขอของคนอื่น") ตรงนี้คือสิทธิ์ทำ action ของตัวเองได้เลย
 * ADMIN/MASTER ถือว่ามี bypass ทุกหมวดอยู่แล้วโดยธรรมชาติ (can() คืน true ให้อยู่แล้วเช่นกัน
 * แต่เช็คลัดตรงนี้ก่อนเพื่อไม่ต้องพึ่งพา departments/customPermissions ที่อาจไม่ได้ส่งมา)
 */
export function hasBypass(tenantId: string, user: GateUser, category: GateCategory): boolean {
  if (APPROVER_ROLES.has(user.role) || gmActsOn(user, category) || managerActsOn(user, category)) return true
  if (ALWAYS_REQUIRED.has(category)) return false

  const perm = db.prepare(
    'SELECT 1 FROM user_approval_permissions WHERE tenant_id = ? AND user_id = ? AND module_type = ? AND can_bypass = 1 LIMIT 1'
  ).get(tenantId, user.userId, category)
  if (perm) return true

  const resource = CATEGORY_RESOURCE[category]
  return can(user.role as Role, user.departments || [], resource, 'approve', user.customPermissions)
}

/**
 * เกณฑ์ "อนุมัติ PR/PO ใบนี้ได้มั้ย" — เดิม copy อยู่ใน POST /approve ของทั้ง 2 โมดูล
 * ส่วนปุ่มที่หน้าเว็บใช้จริง (PUT .../status) ไม่เคยเช็คอะไรเลย user ธรรมดาจึงอนุมัติเองได้
 * คืน null = ผ่าน, คืน string = ข้อความ 403
 */
export function approvalDenyReason(
  tenantId: string,
  user: { userId: string; role: string },
  moduleType: 'purchase_request' | 'purchase_order',
  amount: number,
  label: string
): string | null {
  if (APPROVER_ROLES.has(user.role)) return null

  const setting = db.prepare(
    'SELECT auto_approve_threshold FROM approval_settings WHERE tenant_id = ? AND role = ? AND module_type = ?'
  ).get(tenantId, user.role, moduleType) as any
  if (setting && setting.auto_approve_threshold > 0 && amount <= setting.auto_approve_threshold) return null

  const perm = db.prepare(
    'SELECT * FROM user_approval_permissions WHERE tenant_id = ? AND user_id = ? AND module_type = ?'
  ).get(tenantId, user.userId, moduleType) as any
  if (!perm || perm.can_approve !== 1) return `ไม่มีสิทธิ์อนุมัติ ${label} กรุณาติดต่อ Admin`
  if (perm.can_approve_unlimited !== 1) {
    const limit = Number(perm.approval_limit) || 0
    if (amount > limit) {
      return `วงเงินอนุมัติของคุณไม่เพียงพอ (limit: ${limit.toLocaleString()}, ยอด ${label}: ${amount.toLocaleString()})`
    }
  }
  return null
}

export interface CreateRequestArgs {
  tenantId: string
  user: GateUser
  category: GateCategory
  refType: string
  refId: string
  description: string
  amount?: number
  /** args ที่ต้องใช้ตอน executeApprovedAction รัน action ให้ทีหลัง */
  payload?: unknown
}

export function createRequest(args: CreateRequestArgs) {
  const now = new Date().toISOString()
  const id = generateId()
  // ใช้ตัวออกเลขกลาง (docType 'APPROVAL_REQUEST' seed ไว้แล้วใน document_sequences)
  // แทน 'APR-SO-' + Date.now() แบบที่ salesOrders.ts ทำ ซึ่งไม่เรียงและชนกันได้
  const requestNumber = formatDocumentNumber(
    'APR', args.tenantId, 'APPROVAL_REQUEST', new Date().getFullYear()
  )

  db.prepare(`
    INSERT INTO approval_requests (
      id, tenant_id, request_number, module_type, reference_type, reference_id,
      requester_id, requester_name, requester_role, amount, description, status,
      payload, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'PENDING', ?, ?, ?)
  `).run(
    id, args.tenantId, requestNumber, args.category, args.refType, args.refId,
    args.user.userId, args.user.email, args.user.role, args.amount || 0, args.description,
    args.payload === undefined ? null : JSON.stringify(args.payload),
    now, now
  )

  db.prepare(`
    INSERT INTO approval_logs (id, tenant_id, approval_request_id, action, actor_id, actor_name,
      actor_role, comment, old_status, new_status, created_at)
    VALUES (?, ?, ?, 'CREATE', ?, ?, ?, ?, NULL, 'PENDING', ?)
  `).run(generateId(), args.tenantId, id, args.user.userId, args.user.email, args.user.role,
    args.description, now)

  const created = db.prepare('SELECT * FROM approval_requests WHERE id = ?').get(id) as any
  try {
    const { lineBotService } = require('./line-bot.service')
    lineBotService.notifyApprovalRequest(args.tenantId, created).catch((err: any) => {
      console.error('[approvalGate] notifyApprovalRequest error:', err)
    })
  } catch (err) {
    // silent fail
  }
  return created
}

/**
 * บันทึกความเคลื่อนไหว "ทำไปแล้วโดยไม่ต้องรออนุมัติ" (สถานะ AUTO) — เรียกหลัง action ทำสำเร็จ
 * บันทึกทุกคน: เจ้าของตั้งเพดานให้ลูกน้องทำเองได้ (งานไม่สะดุดตอน admin ไม่อยู่) แต่ต้องเห็นย้อนหลัง
 * ว่าใครทำอะไร ที่หน้า /approvals → บันทึกความเคลื่อนไหว (เดิมบันทึกเฉพาะคนที่มีสิทธิ์ bypass
 * พนักงานยกเลิกบิลใต้เพดานจึงไม่มีร่องรอยเลย)
 * ponytail: ตารางโตตามจำนวน action ที่ผ่านด่าน — ถ้าวันละหลายพันแถวค่อยแยกตาราง log ออก
 *
 * ตั้งใจไม่ throw — ผู้เรียกไม่ต้อง try/catch เอง การ log ประวัติพังต้องไม่ทำให้ action จริงพังตาม
 */
export function recordAutoAction(args: CreateRequestArgs) {
  try {
    const now = new Date().toISOString()
    const id = generateId()
    const requestNumber = formatDocumentNumber(
      'APR', args.tenantId, 'APPROVAL_REQUEST', new Date().getFullYear()
    )

    db.prepare(`
      INSERT INTO approval_requests (
        id, tenant_id, request_number, module_type, reference_type, reference_id,
        requester_id, requester_name, requester_role, amount, description, status,
        payload, final_executor_id, final_executor_name, executed_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'AUTO', ?, ?, ?, ?, ?, ?)
    `).run(
      id, args.tenantId, requestNumber, args.category, args.refType, args.refId,
      args.user.userId, args.user.email, args.user.role, args.amount || 0, args.description,
      args.payload === undefined ? null : JSON.stringify(args.payload),
      args.user.userId, args.user.email, now, now, now
    )

    return db.prepare('SELECT * FROM approval_requests WHERE id = ?').get(id) as any
  } catch (e) {
    console.error('[approvalGate] recordAutoAction failed (ไม่กระทบ action จริง):', e)
    return null
  }
}

/** มีคำขอ PENDING ค้างอยู่แล้วมั้ย — กันกดซ้ำจนคำขอท่วม inbox */
export function findPendingRequest(
  tenantId: string,
  category: GateCategory,
  refType: string,
  refId: string
) {
  return db.prepare(`
    SELECT * FROM approval_requests
    WHERE tenant_id = ? AND module_type = ? AND reference_type = ? AND reference_id = ?
      AND status = 'PENDING'
    ORDER BY created_at DESC LIMIT 1
  `).get(tenantId, category, refType, refId) as any
}

/**
 * ด่านหลัก — เรียกที่หัว handler
 * คืน null = ทำงานต่อได้ (ไม่ต้องอนุมัติ หรือมีสิทธิ์ bypass) / คืนคำขอ = ต้องตอบ 202 แล้วหยุด
 * ผู้เรียกที่ได้ null กลับมาเพราะ bypass ควรเรียก recordAutoAction(args) ต่อหลัง action สำเร็จ
 * เพื่อให้มีร่องรอยในประวัติ (recordAutoAction เช็ค hasBypass ซ้ำเอง เรียกซ้ำได้อย่างปลอดภัย)
 */
export function gateOrCreate(args: CreateRequestArgs) {
  if (!isApprovalRequired(args.tenantId, args.user, args.category, args.amount)) return null
  if (hasBypass(args.tenantId, args.user, args.category)) return null
  return findPendingRequest(args.tenantId, args.category, args.refType, args.refId)
    || createRequest(args)
}
