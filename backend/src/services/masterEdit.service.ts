import db from '../db/sqlite'
import { isApprovalRequired, findPendingRequest, createRequest, recordAutoAction, type CreateRequestArgs, type GateUser } from './approvalGate.service'

/**
 * แก้ทะเบียนลูกค้า/คู่ค้า (หมวดอนุมัติ master_edit)
 * ฟังก์ชัน apply* ใช้ทั้งตอนผู้มีสิทธิ์แก้เอง (PUT) และตอนผู้อนุมัติกดอนุมัติร่าง (executeApprovedAction)
 * — ตรรกะชุดเดียว ไม่มีสำเนา
 *
 * ร่างเก็บ payload = { before, update } เฉพาะช่องที่เปลี่ยนจริง → หน้า /approvals แสดง diff ได้เลย
 * และตอนอนุมัติจะเขียนทับเฉพาะช่องที่ขอแก้ ช่องที่คนอื่นแก้ระหว่างรอไม่โดนทับ
 */

export class MasterEditError extends Error {
  constructor(message: string, public status = 400) { super(message) }
}

const VALID_VAT_MODES = ['NONE', 'INCLUSIVE', 'EXCLUSIVE']

// ชื่อช่องฝั่ง API (camelCase) → คอลัมน์ในตาราง
const CUSTOMER_FIELDS: Record<string, string> = {
  name: 'name', contactName: 'contact_name', email: 'email', phone: 'phone', city: 'city',
  address: 'address', taxId: 'tax_id', taxBranch: 'tax_branch', creditLimit: 'credit_limit',
  status: 'status', vatMode: 'vat_mode', leadSource: 'lead_source', campaign: 'campaign',
}
const SUPPLIER_FIELDS: Record<string, string> = {
  name: 'name', type: 'type', contactName: 'contact_name', email: 'email', phone: 'phone',
  address: 'address', city: 'city', taxId: 'tax_id', paymentTerms: 'payment_terms',
  rating: 'rating', status: 'status', notes: 'notes', vatMode: 'vat_mode',
}

export type MasterKind = 'customers' | 'suppliers'
const FIELDS: Record<MasterKind, Record<string, string>> = { customers: CUSTOMER_FIELDS, suppliers: SUPPLIER_FIELDS }

const same = (a: unknown, b: unknown) => String(a ?? '') === String(b ?? '')

/** หาเฉพาะช่องที่ต่างจากของเดิม — คืน { before, update } (ว่างทั้งคู่ = ไม่มีอะไรเปลี่ยน) */
export function diffMaster(kind: MasterKind, existing: any, body: any) {
  const input = { ...body }
  // ฟอร์มลูกค้าเก่าบางจุดส่ง companyName แทน name
  if (kind === 'customers' && input.name === undefined && input.companyName !== undefined) input.name = input.companyName
  const before: Record<string, unknown> = {}
  const update: Record<string, unknown> = {}
  for (const [key, col] of Object.entries(FIELDS[kind])) {
    if (input[key] === undefined || same(input[key], existing[col])) continue
    before[key] = existing[col] ?? null
    update[key] = input[key]
  }
  return { before, update }
}

function validate(update: Record<string, unknown>) {
  if (update.taxId && !/^\d{13}$/.test(String(update.taxId))) {
    throw new MasterEditError('เลขผู้เสียภาษีต้องเป็นตัวเลข 13 หลัก')
  }
  if (update.vatMode != null && update.vatMode !== '' && !VALID_VAT_MODES.includes(String(update.vatMode))) {
    throw new MasterEditError(`vatMode ต้องเป็นหนึ่งใน ${VALID_VAT_MODES.join(', ')}`)
  }
  if (update.name !== undefined && !String(update.name ?? '').trim()) {
    throw new MasterEditError('ชื่อห้ามว่าง')
  }
}

export function loadMaster(kind: MasterKind, tenantId: string, id: string) {
  // kind ถูกต่อเป็นชื่อตารางใน SQL — รับแค่ 2 ค่านี้เท่านั้น
  if (!Object.prototype.hasOwnProperty.call(FIELDS, kind)) throw new MasterEditError(`ประเภทข้อมูลไม่ถูกต้อง: ${kind}`)
  return db.prepare(`SELECT * FROM ${kind} WHERE id = ? AND tenant_id = ?`).get(id, tenantId) as any
}

/** ตรวจ + เขียนเฉพาะช่องใน update — ช่องว่าง ('') = ล้างค่า (ยกเว้นสาขาภาษีกลับเป็นสำนักงานใหญ่) */
export function applyMasterUpdate(kind: MasterKind, tenantId: string, id: string, update: Record<string, unknown>) {
  validate(update)
  if (!loadMaster(kind, tenantId, id)) {
    throw new MasterEditError(kind === 'customers' ? 'ไม่พบลูกค้า' : 'ไม่พบผู้ขาย', 404)
  }
  const sets: string[] = []
  const values: unknown[] = []
  for (const [key, col] of Object.entries(FIELDS[kind])) {
    if (!(key in update)) continue
    let v = update[key]
    if (key === 'creditLimit' || key === 'rating') v = Number(v) || 0
    else if (key === 'taxBranch') v = v || 'สำนักงานใหญ่'
    else if (key !== 'name' && v === '') v = null
    sets.push(`${col} = ?`)
    values.push(v)
  }
  if (!sets.length) return
  db.prepare(`UPDATE ${kind} SET ${sets.join(', ')}, updated_at = ? WHERE id = ? AND tenant_id = ?`)
    .run(...values, new Date().toISOString(), id, tenantId)
}

const LABEL: Record<MasterKind, string> = { customers: 'ลูกค้า', suppliers: 'ผู้ขาย' }

/**
 * ทางเข้าเดียวของ PUT /customers/:id และ PUT /suppliers/:id
 * ผู้มีสิทธิ์ (ADMIN/MASTER/OWNER/MANAGER/GM) → แก้เลย + บันทึก AUTO ไว้ดูย้อนหลัง
 * คนอื่น → ร่างรออนุมัติ (202) ของจริงยังไม่เปลี่ยน
 * คืน { status, body } ให้ route ส่งต่อ
 */
export function submitMasterEdit(kind: MasterKind, user: GateUser & { tenantId: string }, id: string, body: any) {
  const tenantId = user.tenantId
  const existing = loadMaster(kind, tenantId, id)
  if (!existing) throw new MasterEditError(`ไม่พบ${LABEL[kind]}`, 404)

  const { before, update } = diffMaster(kind, existing, body)
  if (!Object.keys(update).length) {
    return { status: 200, body: { success: true, data: existing, message: 'ไม่มีข้อมูลเปลี่ยนแปลง' } }
  }
  validate(update)

  const gateArgs: CreateRequestArgs = {
    tenantId, user, category: 'master_edit', refType: kind, refId: id,
    description: `แก้ไขข้อมูล${LABEL[kind]} ${existing.name}`,
    payload: { before, update },
  }

  if (isApprovalRequired(tenantId, user, 'master_edit')) {
    // ไม่ใช้ gateOrCreate ตรงนี้: มันคืนคำขอเก่าเงียบๆ ทำให้คนแก้คิดว่าค่าใหม่ถูกส่งไปแล้ว
    const pending = findPendingRequest(tenantId, 'master_edit', kind, id)
    if (pending) {
      return { status: 409, body: { success: false, message: `มีคำขอแก้ไข${LABEL[kind]}รายนี้รออนุมัติอยู่ (${pending.request_number}) — รอผลก่อนค่อยแก้ใหม่` } }
    }
    const req = createRequest(gateArgs)
    return {
      status: 202,
      body: {
        success: true, pending_approval: true, request_number: req.request_number,
        message: `ส่งคำขออนุมัติแล้ว (${req.request_number}) ข้อมูล${LABEL[kind]}จะเปลี่ยนเมื่อผู้อนุมัติยืนยัน`,
      },
    }
  }

  applyMasterUpdate(kind, tenantId, id, update)
  recordAutoAction(gateArgs)
  return { status: 200, body: { success: true, data: loadMaster(kind, tenantId, id), message: `อัปเดต${LABEL[kind]}สำเร็จ` } }
}
