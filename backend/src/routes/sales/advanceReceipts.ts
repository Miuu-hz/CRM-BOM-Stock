import { Router, Request, Response } from 'express'
import { SalesPhase2Error } from '../../types/salesPhase2'
import {
  listAdvanceReceiptsForSO, getAdvanceReceiptById, createAdvanceReceipt, voidAdvanceReceiptNow, createCreditNoteForAdvance,
} from '../../services/advancePayment.service'
import { CustomerCreditError } from '../../services/customerCredit.service'
import { JournalError, isHeaderAccountError } from '../../services/accounting.service'
import { canHandleBilling } from '../../services/rbac.service'
import { gateOrCreate, recordAutoAction, type CreateRequestArgs } from '../../services/approvalGate.service'
import { closedTaxPeriodOf, pendingCancelBody } from '../../services/salesCancel.service'
import { LEGAL_REASON_CODES } from './creditNotes'

/**
 * Phase 3 — ใบรับเงินมัดจำ/ใบกำกับภาษีรับล่วงหน้า (ไม่ mount ที่นี่ — sales/index.ts mount ที่ '/')
 * สิทธิ์: ดู = ผู้ใช้ที่ล็อกอิน · รับมัดจำ = ฝ่ายขาย/บัญชี (เหมือนรับชำระ) · ยกเลิก/ออกใบลดหนี้ = MANAGER ขึ้นไป
 */
const router = Router()

const MANAGER_ROLES = ['ADMIN', 'MANAGER', 'MASTER', 'OWNER']
const FORBIDDEN_MANAGER = { success: false, message: 'ไม่มีสิทธิ์ทำรายการนี้ — ต้องเป็น ADMIN/MANAGER' }

function fail(res: Response, e: unknown, label: string) {
  if (e instanceof SalesPhase2Error) return res.status(e.status).json({ success: false, code: e.code, message: e.message, ...(e.details ? { details: e.details } : {}) })
  if (e instanceof CustomerCreditError) return res.status(e.status).json({ success: false, message: e.message })
  if (isHeaderAccountError(e)) return res.status(400).json({ success: false, message: (e as Error).message })
  if (e instanceof JournalError) return res.status(422).json({ success: false, message: e.message })
  console.error(`${label} error:`, e)
  return res.status(500).json({ success: false, message: label })
}

router.get('/sales-orders/:id/advance-receipts', (req: Request, res: Response) => {
  try {
    res.json({ success: true, data: listAdvanceReceiptsForSO(req.user!.tenantId, req.params.id) })
  } catch (e) { fail(res, e, 'Failed to fetch advance receipts') }
})

router.post('/sales-orders/:id/advance-receipts', (req: Request, res: Response) => {
  try {
    if (!canHandleBilling(req.user!, 'sales')) {
      return res.status(403).json({ success: false, message: 'ไม่มีสิทธิ์ทำรายการนี้ — ต้องอยู่ฝ่ายขาย/ฝ่ายบัญชี หรือเป็น ADMIN/MASTER' })
    }
    const { amount, receiptDate, paymentMethod, bankAccountId, paymentReference, notes } = req.body || {}
    const data = createAdvanceReceipt(req.user!.tenantId, req.params.id, req.user!.userId,
      { amount: Number(amount), receiptDate, paymentMethod, bankAccountId, paymentReference, notes })
    res.status(201).json({ success: true, data })
  } catch (e) { fail(res, e, 'Failed to create advance receipt') }
})

router.get('/advance-receipts/:id', (req: Request, res: Response) => {
  try {
    const data = getAdvanceReceiptById(req.user!.tenantId, req.params.id)
    if (!data) return res.status(404).json({ success: false, message: 'ไม่พบใบรับเงินมัดจำ' })
    res.json({ success: true, data })
  } catch (e) { fail(res, e, 'Failed to fetch advance receipt') }
})

// ยกเลิกใบรับเงินมัดจำที่ยังไม่ถูกตัด — ผ่านด่าน sales_cancel (ADMIN/MASTER/OWNER ทำเลยแต่ถูกบันทึก, คนอื่นได้ 202 รออนุมัติ)
router.delete('/advance-receipts/:id', (req: Request, res: Response) => {
  try {
    if (!MANAGER_ROLES.includes(req.user!.role)) return res.status(403).json(FORBIDDEN_MANAGER)
    const tenantId = req.user!.tenantId
    const adv = getAdvanceReceiptById(tenantId, req.params.id)
    if (!adv) return res.status(404).json({ success: false, message: 'ไม่พบใบรับเงินมัดจำ' })
    // บล็อกตั้งแต่ก่อนสร้างคำขออนุมัติ — คำขอที่ทำไม่ได้จริงไม่ควรไปรอใน inbox
    if (adv.applied_amount > 0.005 || adv.credited_amount > 0.005) {
      return res.status(409).json({ success: false, code: 'ADVANCE_ALREADY_USED',
        message: 'ใบรับเงินมัดจำนี้ถูกนำไปตัดใบแจ้งหนี้หรือออกใบลดหนี้แล้ว ไม่สามารถยกเลิกตรงได้ กรุณาออกใบลดหนี้แทน' })
    }
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim().slice(0, 500) : ''
    const closed = closedTaxPeriodOf(tenantId, adv.receipt_date)
    const gateArgs: CreateRequestArgs = {
      tenantId, user: req.user! as any, category: 'sales_cancel', refType: 'advance_receipts', refId: adv.id, amount: adv.total_amount,
      description: `ขอยกเลิกใบรับเงินมัดจำ ${adv.advance_number} ยอด ฿${Number(adv.total_amount).toLocaleString()}`
        + (reason ? ` เนื่องจาก ${reason}` : '') + (closed ? ` ⚠️ เอกสารอยู่ในงวดภาษีที่ปิดแล้ว (${closed})` : ''),
      payload: { kind: 'advance_receipt', refId: adv.id, docNumber: adv.advance_number, docDate: adv.receipt_date,
        reason: reason || null, taxPeriodClosed: !!closed, taxPeriod: closed, severity: 'high' },
    }
    const pending = gateOrCreate(gateArgs)
    if (pending) return res.status(202).json(pendingCancelBody(pending, adv.advance_number))
    voidAdvanceReceiptNow(tenantId, adv.id, req.user!.userId, reason)
    recordAutoAction(gateArgs)
    res.json({ success: true, data: getAdvanceReceiptById(tenantId, adv.id) })
  } catch (e) { fail(res, e, 'Failed to cancel advance receipt') }
})

router.post('/advance-receipts/:id/credit-note', (req: Request, res: Response) => {
  try {
    if (!MANAGER_ROLES.includes(req.user!.role)) return res.status(403).json(FORBIDDEN_MANAGER)
    const { amount, creditDate, reasonCode, reason, settlementChoice, paymentMethod, bankAccountId, paymentReference, notes } = req.body || {}
    if (!reasonCode || typeof reasonCode !== 'string' || !LEGAL_REASON_CODES[reasonCode]) {
      return res.status(400).json({ success: false, message: 'กรุณาเลือกเหตุผลตามกฎหมาย (ม.82/10)' })
    }
    const data = createCreditNoteForAdvance(req.user!.tenantId, req.params.id,
      { userId: req.user!.userId, role: req.user!.role },
      { amount: Number(amount), creditDate, reasonCode, reason, settlementChoice, paymentMethod, bankAccountId, paymentReference, notes })
    res.status(201).json({ success: true, data })
  } catch (e) { fail(res, e, 'Failed to create advance credit note') }
})

export default router
