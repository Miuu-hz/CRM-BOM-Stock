import db from '../db/sqlite'
import { generateId, formatDocumentNumber, docYear, thaiDateStr } from '../utils/id'
import { ACC, resolveBankAccountGL } from '../config/accountCodes'
import { calcVat } from '../utils/vat'
import { closedPeriodLabel } from '../routes/journal.routes'
import { postJournal, isVatRegistered } from './accounting.service'
import { registerCredit, refundCredit, validateRealDateNotFuture, CustomerCreditError } from './customerCredit.service'
import {
  SalesPhase2Error,
  type AdvanceReceiptRow,
  type AdvanceApplicationSummary,
  type AdvanceApplicationRow,
  type CreateAdvanceReceiptPayload,
  type CreateAdvanceCreditNotePayload,
  type ExcessAdvanceAction,
} from '../types/salesPhase2'

/**
 * Sales Phase 3 — เงินรับล่วงหน้า (ใบรับเงินมัดจำ/ใบกำกับภาษีรับล่วงหน้า, ADV)
 *
 * บัญชี (ทุกก้อนปัด 2 ตำแหน่ง, ใช้ ACC เท่านั้น):
 *   รับมัดจำ   Dr เงินสด/ธนาคาร total / Cr 2108 base / Cr 2104 vat   + vat_entries วันที่รับเงิน (ม.78/1: จุดความรับผิด = วันรับเงิน)
 *   ตัดมัดจำ   Dr 2108 base / Cr 1104 base  (VAT ถูกนำส่งไปแล้วตอนรับ — ใบแจ้งหนี้เก็บ VAT เฉพาะส่วนที่ยังไม่เคยเสีย)
 *   ยกเลิก     กลับรายการเต็ม (บล็อกถ้าถูกตัด/ลดหนี้ไปแล้ว)
 *   ใบลดหนี้   Dr 2108 / Dr 2104 / Cr 1104 → เครดิตลูกค้า (เก็บไว้ใช้ หรือจ่ายคืนเงินทันทีผ่าน refundCredit เดิม)
 */

const r2 = (n: unknown) => Math.round((Number(n) || 0) * 100) / 100
const EPS = 0.005

export const ADVANCE_PAYMENT_METHODS = ['CASH', 'TRANSFER', 'BANK_TRANSFER', 'CHEQUE', 'CREDIT_CARD', 'QR', 'PROMPTPAY']

const err = (status: number, code: string, message: string, details?: any) => new SalesPhase2Error(status, code, message, details)

/** validateRealDateNotFuture โยน CustomerCreditError — แปลงเป็น SalesPhase2Error ให้ route จัดการแบบเดียวกัน */
function ymd(v: unknown, label: string): string {
  try {
    return validateRealDateNotFuture(v, label)
  } catch (e) {
    if (e instanceof CustomerCreditError) throw err(e.status, 'INVALID_DATE', e.message)
    throw e
  }
}

function assertOpenPeriod(tenantId: string, date: string, what: string) {
  const closed = closedPeriodLabel(tenantId, date)
  if (closed) throw err(400, 'PERIOD_CLOSED', `งวด ${closed} ปิดแล้ว ${what}วันที่นี้ไม่ได้`)
}

/** สถานะใบรับเงินล่วงหน้าจากยอดที่เหลือ (ตามสถานะใน contract §3.4) */
function advStatus(a: { applied_amount: number; credited_amount: number; remaining_amount: number }): string {
  if (a.remaining_amount > EPS) return a.applied_amount > EPS || a.credited_amount > EPS ? 'PARTIAL_APPLIED' : 'ISSUED'
  return a.applied_amount > EPS ? 'APPLIED' : 'CREDITED'
}

/** รวมยอดมัดจำลงหัว SO: received = รับสุทธิหลังลดหนี้ (รวมส่วนที่ตัดแล้ว), applied = ตัดใบแจ้งหนี้แล้ว */
function syncSoAdvanceTotals(tenantId: string, soId: string) {
  const t = db.prepare(`
    SELECT COALESCE(SUM(total_amount - credited_amount), 0) AS rec, COALESCE(SUM(applied_amount), 0) AS app
    FROM advance_receipts WHERE tenant_id = ? AND sales_order_id = ? AND status != 'CANCELLED'
  `).get(tenantId, soId) as any
  db.prepare('UPDATE sales_orders SET advance_received_amount = ?, advance_applied_amount = ?, updated_at = ? WHERE id = ? AND tenant_id = ?')
    .run(r2(t.rec), r2(t.app), new Date().toISOString(), soId, tenantId)
}

/**
 * payment_status ของ SO = มัดจำที่ยังไม่ตัด + ยอดที่ใบแจ้งหนี้ถูกชำระ/ตัดมัดจำ/ลดหนี้ไปแล้ว (total − balance)
 * เทียบกับยอด SO · ผู้เรียก (DO confirm / รับชำระ / ยกเลิก) เรียกซ้ำหลังแก้ใบแจ้งหนี้เสร็จทุกครั้ง
 */
export function recomputeSalesOrderPaymentStatus(tenantId: string, soId: string): string {
  const so = db.prepare('SELECT total_amount FROM sales_orders WHERE id = ? AND tenant_id = ?').get(soId, tenantId) as any
  if (!so) throw err(404, 'SO_NOT_FOUND', 'ไม่พบคำสั่งขาย')
  syncSoAdvanceTotals(tenantId, soId)
  const rem = db.prepare(`SELECT COALESCE(SUM(remaining_amount), 0) AS v FROM advance_receipts
    WHERE tenant_id = ? AND sales_order_id = ? AND status != 'CANCELLED'`).get(tenantId, soId) as any
  const inv = db.prepare(`SELECT COALESCE(SUM(total_amount - balance_amount), 0) AS v FROM invoices
    WHERE tenant_id = ? AND sales_order_id = ? AND status != 'CANCELLED'`).get(tenantId, soId) as any
  const settled = r2(rem.v + inv.v)
  const status = settled <= EPS ? 'UNPAID' : settled >= Number(so.total_amount) - EPS ? 'PAID' : 'PARTIAL'
  db.prepare('UPDATE sales_orders SET payment_status = ?, updated_at = ? WHERE id = ? AND tenant_id = ?')
    .run(status, new Date().toISOString(), soId, tenantId)
  return status
}

export function getAdvanceSummaryForSO(tenantId: string, soId: string): AdvanceApplicationSummary {
  const so = db.prepare('SELECT total_amount FROM sales_orders WHERE id = ? AND tenant_id = ?').get(soId, tenantId) as any
  if (!so) throw err(404, 'SO_NOT_FOUND', 'ไม่พบคำสั่งขาย')
  const adv = db.prepare(`
    SELECT COALESCE(SUM(total_amount - credited_amount), 0) AS rec, COALESCE(SUM(applied_amount), 0) AS app,
      COALESCE(SUM(remaining_amount), 0) AS rem
    FROM advance_receipts WHERE tenant_id = ? AND sales_order_id = ? AND status != 'CANCELLED'
  `).get(tenantId, soId) as any
  const inv = db.prepare(`SELECT COALESCE(SUM(total_amount), 0) AS v FROM invoices
    WHERE tenant_id = ? AND sales_order_id = ? AND status != 'CANCELLED'`).get(tenantId, soId) as any
  const ordered = r2(so.total_amount)
  // มัดจำที่ตัดแล้วอยู่ในยอดใบแจ้งหนี้แล้ว จึงหักเฉพาะส่วนที่ยังค้าง (remaining) ออกจากยอดที่ยังออกบิลได้
  const unbilled = Math.max(0, r2(ordered - r2(inv.v) - r2(adv.rem)))
  return {
    orderedAmount: ordered,
    invoicedAmount: r2(inv.v),
    unbilledAmount: unbilled,
    advanceReceivedAmount: r2(adv.rec),
    advanceAppliedAmount: r2(adv.app),
    advanceRemainingAmount: r2(adv.rem),
    maxReceivableAdvance: unbilled,
  }
}

const ADV_SELECT = `
  SELECT ar.*, so.so_number, c.name AS customer_name, c.code AS customer_code,
    c.tax_id AS customer_tax_id, c.address AS customer_address,
    ba.bank_name, ba.account_number AS bank_account_number
  FROM advance_receipts ar
  LEFT JOIN sales_orders so ON so.id = ar.sales_order_id AND so.tenant_id = ar.tenant_id
  LEFT JOIN customers c ON c.id = ar.customer_id AND c.tenant_id = ar.tenant_id
  LEFT JOIN bank_accounts ba ON ba.id = ar.bank_account_id AND ba.tenant_id = ar.tenant_id
`

function applicationsOf(tenantId: string, advId: string): AdvanceApplicationRow[] {
  return db.prepare(`
    SELECT aa.*, i.invoice_number FROM advance_applications aa
    LEFT JOIN invoices i ON i.id = aa.invoice_id AND i.tenant_id = aa.tenant_id
    WHERE aa.tenant_id = ? AND aa.advance_receipt_id = ? ORDER BY aa.created_at, aa.rowid
  `).all(tenantId, advId) as AdvanceApplicationRow[]
}

export function listAdvanceReceiptsForSO(tenantId: string, soId: string): { receipts: AdvanceReceiptRow[]; summary: AdvanceApplicationSummary } {
  const summary = getAdvanceSummaryForSO(tenantId, soId) // 404 ถ้า SO ไม่ใช่ของ tenant นี้
  const receipts = db.prepare(`${ADV_SELECT} WHERE ar.tenant_id = ? AND ar.sales_order_id = ? ORDER BY ar.receipt_date, ar.created_at, ar.rowid`)
    .all(tenantId, soId) as AdvanceReceiptRow[]
  for (const r of receipts) r.applications = applicationsOf(tenantId, r.id)
  return { receipts, summary }
}

export function getAdvanceReceiptById(tenantId: string, advId: string): any {
  const adv = db.prepare(`${ADV_SELECT} WHERE ar.id = ? AND ar.tenant_id = ?`).get(advId, tenantId) as any
  if (!adv) return null
  adv.applications = applicationsOf(tenantId, advId)
  adv.creditNotes = db.prepare('SELECT * FROM credit_notes WHERE tenant_id = ? AND advance_receipt_id = ? ORDER BY created_at')
    .all(tenantId, advId)
  return adv
}

function loadAdv(tenantId: string, advId: string): any {
  const adv = db.prepare('SELECT * FROM advance_receipts WHERE id = ? AND tenant_id = ?').get(advId, tenantId)
  if (!adv) throw err(404, 'ADVANCE_NOT_FOUND', 'ไม่พบใบรับเงินมัดจำ')
  return adv
}

/** แถว vat_entries ภาษีขาย (sign = 1 ปกติ / -1 ใบลดหนี้) — เฉพาะกิจการจด VAT และมี VAT > 0 */
function insertVatEntry(tenantId: string, e: {
  docType: string; docId: string; docNumber: string; date: string; customerId: string
  base: number; rate: number; vat: number; total: number; sign: 1 | -1; journalId: string | null
}) {
  if (!(e.vat > 0) || !isVatRegistered(tenantId)) return
  const c = db.prepare('SELECT name, tax_id FROM customers WHERE id = ? AND tenant_id = ?').get(e.customerId, tenantId) as any
  db.prepare(`
    INSERT INTO vat_entries (id, tenant_id, document_type, document_id, document_number, document_date,
      party_name, party_tax_id, base_amount, vat_rate, vat_amount, total_amount,
      is_input_vat, is_output_vat, journal_entry_id, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 1, ?, ?)
  `).run(generateId(), tenantId, e.docType, e.docId, e.docNumber, e.date, c?.name || 'ลูกค้า', c?.tax_id || null,
    e.sign * r2(e.base), e.rate, e.sign * r2(e.vat), e.sign * r2(e.total), e.journalId, new Date().toISOString())
}

/** กลับรายการสมุดรายวันเดิมแบบสลับ Dr/Cr ทุกบรรทัด ลงวันที่ที่ระบุ — ไม่เจอต้นฉบับ/กลับไปแล้ว = null */
function reverseJournalByRef(tenantId: string, refType: string, refId: string, revType: string, date: string, desc: string, userId: string): string | null {
  const orig = db.prepare('SELECT * FROM journal_entries WHERE tenant_id = ? AND reference_type = ? AND reference_id = ?').get(tenantId, refType, refId) as any
  if (!orig) return null
  if (db.prepare('SELECT 1 FROM journal_entries WHERE tenant_id = ? AND reference_type = ? AND reference_id = ?').get(tenantId, revType, refId)) return null
  const lines = db.prepare('SELECT * FROM journal_lines WHERE journal_entry_id = ? AND tenant_id = ? ORDER BY line_number').all(orig.id, tenantId) as any[]
  return postJournal({
    tenantId, date, referenceType: revType, referenceId: refId, description: desc,
    sourceNumber: orig.source_number, soNumber: orig.so_number, createdBy: userId, businessUnit: orig.business_unit || 'WHOLESALE',
    lines: lines.map(l => ({ accountId: l.account_id, description: `กลับรายการ: ${l.description || ''}`, debit: r2(l.credit), credit: r2(l.debit) })),
  })
}

// ───────────────────────────── รับมัดจำ ─────────────────────────────

export function createAdvanceReceipt(tenantId: string, soId: string, actorUserId: string, payload: CreateAdvanceReceiptPayload): AdvanceReceiptRow {
  // ตรวจทุกอย่างก่อนออกเลขเอกสาร (คำขอที่ถูกปฏิเสธต้องไม่เผาเลข)
  const so = db.prepare('SELECT * FROM sales_orders WHERE id = ? AND tenant_id = ?').get(soId, tenantId) as any
  if (!so) throw err(404, 'SO_NOT_FOUND', 'ไม่พบคำสั่งขาย')
  if (so.status === 'CANCELLED') throw err(400, 'SO_CANCELLED', 'ไม่สามารถรับเงินมัดจำในคำสั่งขายที่ยกเลิกแล้ว')
  if (so.status === 'DRAFT' || so.status === 'PENDING_APPROVAL') throw err(400, 'SO_NOT_CONFIRMED', 'กรุณายืนยันคำสั่งขายก่อนรับเงินมัดจำ')

  const amount = r2(payload?.amount)
  if (!Number.isFinite(amount) || !(amount > 0)) throw err(400, 'INVALID_AMOUNT', 'จำนวนเงินมัดจำต้องมากกว่า 0')
  const method = String(payload?.paymentMethod || '').toUpperCase()
  if (!ADVANCE_PAYMENT_METHODS.includes(method)) throw err(400, 'INVALID_PAYMENT_METHOD', 'วิธีรับเงินไม่ถูกต้อง')
  const receiptDate = ymd(payload?.receiptDate, 'วันที่รับเงิน')
  assertOpenPeriod(tenantId, receiptDate, 'รับเงินมัดจำ')
  const bankAccountId = payload?.bankAccountId || null
  if (bankAccountId && !resolveBankAccountGL(tenantId, bankAccountId)) {
    throw err(400, 'BANK_ACCOUNT_NOT_FOUND', 'ไม่พบบัญชีธนาคารที่เลือกในกิจการนี้')
  }

  const maxReceivable = getAdvanceSummaryForSO(tenantId, soId).maxReceivableAdvance
  if (maxReceivable <= EPS) throw err(409, 'ALREADY_FULLY_INVOICED', 'คำสั่งขายนี้ออกใบแจ้งหนี้หรือรับมัดจำครบยอดแล้ว')
  if (amount > maxReceivable + EPS) {
    throw err(400, 'AMOUNT_EXCEEDS_UNBILLED', `ยอดรับเงินล่วงหน้าเกินยอดค้างออกบิล (รับได้สูงสุด ฿${maxReceivable.toFixed(2)})`, { maxReceivable })
  }

  // ยอดที่รับคือยอดรวม VAT เสมอ → ถอด VAT ออก (ไม่จด VAT = ไม่มีภาษี)
  const rate = isVatRegistered(tenantId) ? (Number(so.tax_rate) || 0) : 0
  const { taxAmount } = calcVat(amount, { rate, inclusive: true })
  const base = r2(amount - taxAmount)

  const id = generateId()
  db.transaction(() => {
    const advNumber = formatDocumentNumber('ADV', tenantId, 'ADVANCE_RECEIPT', Number(receiptDate.slice(0, 7).replace('-', '')), 4, receiptDate)
    // ธนาคาร: บัญชีย่อยที่เลือก → ไม่งั้น CASH = 1101, อื่น ๆ = 1102 (postJournal ผ่าน postingAccountId กัน 1102 หัว)
    const linked = resolveBankAccountGL(tenantId, bankAccountId)
    const jeId = postJournal({
      tenantId, date: receiptDate, referenceType: 'ADVANCE_RECEIPT', referenceId: id, sourceNumber: advNumber, soNumber: so.so_number,
      description: `รับเงินมัดจำ ${advNumber} (${so.so_number})`, createdBy: actorUserId, businessUnit: 'WHOLESALE',
      lines: [
        linked ? { accountId: linked, debit: amount } : { code: method === 'CASH' ? ACC.CASH : ACC.BANK, debit: amount },
        { code: ACC.DEFERRED_REVENUE, description: `รายได้รับล่วงหน้า - ${advNumber}`, credit: base },
        { code: ACC.OUTPUT_VAT, description: `ภาษีขาย (รับล่วงหน้า) - ${advNumber}`, credit: taxAmount },
      ],
    })
    const now = new Date().toISOString()
    db.prepare(`
      INSERT INTO advance_receipts (id, tenant_id, advance_number, sales_order_id, customer_id, receipt_date, payment_method,
        payment_reference, bank_account_id, subtotal_amount, tax_rate, vat_inclusive, tax_amount, total_amount,
        applied_amount, credited_amount, remaining_amount, remaining_base, remaining_vat, status, journal_entry_id,
        notes, created_by, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, 0, 0, ?, ?, ?, 'ISSUED', ?, ?, ?, ?, ?)
    `).run(id, tenantId, advNumber, soId, so.customer_id, receiptDate, method, payload.paymentReference || null, bankAccountId,
      base, rate, taxAmount, amount, amount, base, taxAmount, jeId, payload.notes || null, actorUserId, now, now)
    insertVatEntry(tenantId, { docType: 'ADVANCE_RECEIPT', docId: id, docNumber: advNumber, date: receiptDate, customerId: so.customer_id,
      base, rate, vat: taxAmount, total: amount, sign: 1, journalId: jeId })
    recomputeSalesOrderPaymentStatus(tenantId, soId)
  })()
  return getAdvanceReceiptById(tenantId, id)
}

// ───────────────────────────── ตัดมัดจำเข้าใบแจ้งหนี้ (FIFO) ─────────────────────────────

/**
 * เรียกตอน DO confirm หลังสร้างแถว invoices แล้ว (advance_applications อ้าง invoice_id ด้วย FK)
 * ตัดมัดจำที่เหลือของ SO แบบเก่าสุดก่อน → Dr 2108 / Cr 1104 (เฉพาะส่วน base — VAT เสียไปแล้วตอนรับ)
 * ผู้เรียกต้องเอา netInvoiceVat/unappliedTaxableBase ไปลง tax_amount + vat_entries ของใบแจ้งหนี้ และตั้ง
 * invoices.advance_* กับ balance_amount เอง แล้วเรียก recomputeSalesOrderPaymentStatus อีกรอบ
 * ponytail: ถ้า VAT ของมัดจำเกิน VAT ของใบแจ้งหนี้ (ต่างอัตราภาษี) ไม่ตัดทอน — เพดาน 1 สตางค์จากการปัดเศษ
 */
export function applyRemainingAdvancesToInvoice(tenantId: string, params: {
  salesOrderId: string; invoiceId: string; invoiceNumber: string; invoiceDate: string
  grossGoodsExVat: number; grossVat: number; grossTotal: number; userId: string
}): { appliedBase: number; appliedVat: number; appliedTotal: number; netInvoiceVat: number; unappliedTaxableBase: number; applications: any[] } {
  const { salesOrderId, invoiceId } = params
  const inv = db.prepare('SELECT id, sales_order_id FROM invoices WHERE id = ? AND tenant_id = ?').get(invoiceId, tenantId) as any
  if (!inv || inv.sales_order_id !== salesOrderId) throw err(404, 'INVOICE_NOT_FOUND', 'ไม่พบใบแจ้งหนี้ของคำสั่งขายนี้')
  if (db.prepare("SELECT 1 FROM advance_applications WHERE tenant_id = ? AND invoice_id = ? AND status = 'ACTIVE'").get(tenantId, invoiceId)) {
    throw err(409, 'ADVANCE_ALREADY_APPLIED', 'ใบแจ้งหนี้นี้ตัดมัดจำไปแล้ว')
  }
  const grossVat = r2(params.grossVat)
  const out = { appliedBase: 0, appliedVat: 0, appliedTotal: 0, netInvoiceVat: 0, unappliedTaxableBase: 0, applications: [] as any[] }

  db.transaction(() => {
    const advs = db.prepare(`
      SELECT * FROM advance_receipts WHERE tenant_id = ? AND sales_order_id = ? AND status IN ('ISSUED', 'PARTIAL_APPLIED')
        AND remaining_amount > ? ORDER BY receipt_date ASC, created_at ASC, rowid ASC
    `).all(tenantId, salesOrderId, EPS) as any[]
    let need = r2(params.grossTotal)
    const touched: Array<{ id: string; appId: string }> = []
    for (const adv of advs) {
      if (need <= EPS) break
      const takeGross = r2(Math.min(need, adv.remaining_amount))
      const exhaust = Math.abs(takeGross - adv.remaining_amount) < EPS
      // หมดก้อนนี้ใช้ยอดคงเหลือจริง (ไม่มีเศษค้างใน 2108/2104) · ตัดบางส่วนแบ่ง VAT ตามสัดส่วน
      const takeVat = exhaust ? adv.remaining_vat
        : adv.total_amount > 0 ? Math.min(adv.remaining_vat, r2(adv.tax_amount * (takeGross / adv.total_amount))) : 0
      const takeBase = exhaust ? adv.remaining_base : r2(takeGross - takeVat)

      const applied = r2(adv.applied_amount + takeGross)
      const remaining = exhaust ? 0 : r2(adv.remaining_amount - takeGross)
      db.prepare(`UPDATE advance_receipts SET applied_amount = ?, remaining_amount = ?, remaining_base = ?, remaining_vat = ?,
        status = ?, updated_at = ? WHERE id = ? AND tenant_id = ?`).run(
        applied, remaining, exhaust ? 0 : r2(adv.remaining_base - takeBase), exhaust ? 0 : r2(adv.remaining_vat - takeVat),
        advStatus({ applied_amount: applied, credited_amount: adv.credited_amount, remaining_amount: remaining }),
        new Date().toISOString(), adv.id, tenantId)
      const appId = generateId()
      db.prepare(`INSERT INTO advance_applications (id, tenant_id, advance_receipt_id, sales_order_id, invoice_id,
        applied_base, applied_vat, applied_total, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE')`)
        .run(appId, tenantId, adv.id, salesOrderId, invoiceId, takeBase, takeVat, takeGross)
      touched.push({ id: adv.id, appId })
      out.appliedBase = r2(out.appliedBase + takeBase)
      out.appliedVat = r2(out.appliedVat + takeVat)
      out.appliedTotal = r2(out.appliedTotal + takeGross)
      need = r2(need - takeGross)
    }

    if (out.appliedBase > EPS) {
      const jeId = postJournal({
        tenantId, date: params.invoiceDate.substring(0, 10), referenceType: 'ADVANCE_APPLY', referenceId: invoiceId,
        sourceNumber: params.invoiceNumber, description: `ตัดเงินมัดจำ ${params.invoiceNumber}`, createdBy: params.userId, businessUnit: 'WHOLESALE',
        lines: [
          { code: ACC.DEFERRED_REVENUE, description: `ตัดรายได้รับล่วงหน้า - ${params.invoiceNumber}`, debit: out.appliedBase },
          { code: ACC.AR, description: `ตัดลูกหนี้ด้วยมัดจำ - ${params.invoiceNumber}`, credit: out.appliedBase },
        ],
      })
      for (const t of touched) db.prepare('UPDATE advance_applications SET journal_entry_id = ? WHERE id = ? AND tenant_id = ?').run(jeId, t.appId, tenantId)
    }
    out.netInvoiceVat = Math.max(0, r2(grossVat - out.appliedVat))
    out.unappliedTaxableBase = Math.max(0, r2(params.grossGoodsExVat - out.appliedBase))
    syncSoAdvanceTotals(tenantId, salesOrderId)
    out.applications = db.prepare('SELECT * FROM advance_applications WHERE tenant_id = ? AND invoice_id = ? AND status = ? ORDER BY created_at, rowid')
      .all(tenantId, invoiceId, 'ACTIVE')
  })()
  return out
}

/** ยกเลิกใบแจ้งหนี้/DO → คืนมัดจำที่ตัดไปกลับเข้าใบรับเงินล่วงหน้า + กลับ journal ADVANCE_APPLY · คืนยอดรวม (gross) ที่คืนให้ */
export function reverseAdvanceApplicationsForInvoice(tenantId: string, invoiceId: string, cancelDate: string, userId: string): number {
  const apps = db.prepare("SELECT * FROM advance_applications WHERE tenant_id = ? AND invoice_id = ? AND status = 'ACTIVE'").all(tenantId, invoiceId) as any[]
  if (apps.length === 0) return 0
  let restored = 0
  db.transaction(() => {
    const now = new Date().toISOString()
    const soIds = new Set<string>()
    for (const a of apps) {
      const adv = db.prepare('SELECT * FROM advance_receipts WHERE id = ? AND tenant_id = ?').get(a.advance_receipt_id, tenantId) as any
      const applied = Math.max(0, r2(adv.applied_amount - a.applied_total))
      const remaining = r2(adv.remaining_amount + a.applied_total)
      db.prepare(`UPDATE advance_receipts SET applied_amount = ?, remaining_amount = ?, remaining_base = ?, remaining_vat = ?,
        status = ?, updated_at = ? WHERE id = ? AND tenant_id = ?`).run(applied, remaining, r2(adv.remaining_base + a.applied_base),
        r2(adv.remaining_vat + a.applied_vat), advStatus({ applied_amount: applied, credited_amount: adv.credited_amount, remaining_amount: remaining }),
        now, adv.id, tenantId)
      db.prepare("UPDATE advance_applications SET status = 'REVERSED', reversed_at = ? WHERE id = ? AND tenant_id = ?").run(now, a.id, tenantId)
      restored = r2(restored + a.applied_total)
      soIds.add(a.sales_order_id)
    }
    const invNo = (db.prepare('SELECT invoice_number FROM invoices WHERE id = ? AND tenant_id = ?').get(invoiceId, tenantId) as any)?.invoice_number || invoiceId
    reverseJournalByRef(tenantId, 'ADVANCE_APPLY', invoiceId, 'ADVANCE_APPLY_REV', cancelDate.substring(0, 10), `กลับรายการตัดมัดจำ (ยกเลิกใบแจ้งหนี้) - ${invNo}`, userId)
    for (const s of soIds) syncSoAdvanceTotals(tenantId, s)
  })()
  return restored
}

// ───────────────────────────── ยกเลิกใบรับเงินมัดจำ ─────────────────────────────

function ensureTaxPeriod(tenantId: string, dateYmd: string): string {
  const [y, m] = dateYmd.split('-').map(Number)
  const p = db.prepare('SELECT id FROM tax_periods WHERE tenant_id = ? AND year = ? AND month = ?').get(tenantId, y, m) as any
  if (p) return p.id
  const id = generateId()
  const ym = `${y}-${String(m).padStart(2, '0')}`
  const next = new Date(y, m, 15)
  const nm = `${next.getFullYear()}-${String(next.getMonth() + 1).padStart(2, '0')}`
  db.prepare(`INSERT INTO tax_periods (id, tenant_id, year, month, period_type, start_date, end_date, vat_due_date, wht_due_date, status)
    VALUES (?, ?, ?, ?, 'MONTHLY', ?, ?, ?, ?, 'OPEN')`).run(id, tenantId, y, m, `${ym}-01`, `${ym}-${String(new Date(y, m, 0).getDate()).padStart(2, '0')}`, `${nm}-15`, `${nm}-07`)
  return id
}

/**
 * กลับภาษีขายของใบรับมัดจำที่ยกเลิก (กฎเดียวกับใบลดหนี้): งวดของวันรับเงินยังเปิด → ลบแถว vat_entries/tax_transactions
 * งวดยื่น/ปิดแล้ว → คงแถวเดิม + เพิ่มแถวติดลบ ลงวันที่วันนี้ (document_number = '{เลข}-REV')
 */
export function reverseAdvanceReceiptVat(tenantId: string, adv: any): void {
  const [y, m] = thaiDateStr(adv.receipt_date).split('-').map(Number)
  const period = db.prepare('SELECT status FROM tax_periods WHERE tenant_id = ? AND year = ? AND month = ?').get(tenantId, y, m) as any
  const locked = !!period && period.status !== 'OPEN'
  const today = thaiDateStr()

  const vat = db.prepare("SELECT * FROM vat_entries WHERE tenant_id = ? AND document_type = 'ADVANCE_RECEIPT' AND document_id = ?").get(tenantId, adv.id) as any
  if (vat) {
    if (!locked) db.prepare('DELETE FROM vat_entries WHERE id = ? AND tenant_id = ?').run(vat.id, tenantId)
    else {
      db.prepare(`INSERT INTO vat_entries (id, tenant_id, document_type, document_id, document_number, document_date, party_name, party_tax_id,
        base_amount, vat_rate, vat_amount, total_amount, is_input_vat, is_output_vat, created_at) VALUES (?, ?, 'ADVANCE_RECEIPT_CANCEL', ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 1, ?)`)
        .run(generateId(), tenantId, adv.id, `${adv.advance_number}-REV`, today, vat.party_name, vat.party_tax_id,
          -r2(vat.base_amount), vat.vat_rate, -r2(vat.vat_amount), -r2(vat.total_amount), new Date().toISOString())
    }
  }
  // tax_transactions เป็นตาราง derived (sync สร้างใหม่ได้) แต่ถ้าสร้างไว้แล้วต้องไม่ทิ้งให้ภาษีค้าง
  const tx = db.prepare("SELECT * FROM tax_transactions WHERE tenant_id = ? AND source_type = 'ADVANCE_RECEIPT' AND source_id = ?").get(tenantId, adv.id) as any
  if (tx) {
    if (!locked) db.prepare('DELETE FROM tax_transactions WHERE id = ? AND tenant_id = ?').run(tx.id, tenantId)
    else {
      db.prepare(`INSERT INTO tax_transactions (id, tenant_id, period_id, transaction_type, source_type, source_id, document_number, document_date,
        partner_id, partner_name, partner_tax_id, description, base_amount, tax_amount, total_amount, tax_rate, is_deductible)
        VALUES (?, ?, ?, 'VAT_OUTPUT', 'ADVANCE_RECEIPT_CANCEL', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`)
        .run(generateId(), tenantId, ensureTaxPeriod(tenantId, today), adv.id, `${adv.advance_number}-REV`, today, tx.partner_id, tx.partner_name,
          tx.partner_tax_id, `ปรับลดภาษีขาย ยกเลิกใบรับเงินมัดจำ ${adv.advance_number} (งวดเดิมยื่นแล้ว)`,
          -r2(tx.base_amount), -r2(tx.tax_amount), -r2(tx.total_amount), tx.tax_rate)
    }
  }
}

/** เรียกจาก DELETE route (ADMIN ทำเลย) และจาก executor ตอนอนุมัติ sales_cancel — ตรรกะจริงอยู่ที่นี่ที่เดียว */
export function voidAdvanceReceiptNow(tenantId: string, advId: string, actorUserId: string, reason: string): void {
  const adv = loadAdv(tenantId, advId)
  if (adv.status === 'CANCELLED') throw err(409, 'ALREADY_CANCELLED', `ใบรับเงินมัดจำ ${adv.advance_number} ถูกยกเลิกไปแล้ว`)
  const used = db.prepare("SELECT 1 FROM advance_applications WHERE tenant_id = ? AND advance_receipt_id = ? AND status = 'ACTIVE'").get(tenantId, advId)
  if (used || adv.applied_amount > EPS || adv.credited_amount > EPS) {
    throw err(409, 'ADVANCE_ALREADY_USED', 'ใบรับเงินมัดจำนี้ถูกนำไปตัดใบแจ้งหนี้หรือออกใบลดหนี้แล้ว ไม่สามารถยกเลิกตรงได้ กรุณาออกใบลดหนี้แทน')
  }
  const today = thaiDateStr()
  assertOpenPeriod(tenantId, today, 'ยกเลิกใบรับเงินมัดจำ')
  db.transaction(() => {
    const rev = reverseJournalByRef(tenantId, 'ADVANCE_RECEIPT', advId, 'ADVANCE_RECEIPT_VOID', today, `กลับรายการ (ยกเลิกใบรับเงินมัดจำ) - ${adv.advance_number}`, actorUserId)
    if (!rev) throw err(500, 'JOURNAL_NOT_FOUND', `ไม่พบรายการบัญชีของใบรับเงินมัดจำ ${adv.advance_number}`)
    reverseAdvanceReceiptVat(tenantId, adv)
    const now = new Date().toISOString()
    db.prepare(`UPDATE advance_receipts SET status = 'CANCELLED', cancel_reason = ?, cancelled_at = ?, cancelled_by = ?,
      remaining_amount = 0, remaining_base = 0, remaining_vat = 0, updated_at = ? WHERE id = ? AND tenant_id = ?`)
      .run(String(reason || '').trim() || 'ไม่ระบุเหตุผล', now, actorUserId, now, advId, tenantId)
    recomputeSalesOrderPaymentStatus(tenantId, adv.sales_order_id)
  })()
}

// ───────────────────────────── ใบลดหนี้ของใบรับเงินมัดจำ ─────────────────────────────

/**
 * ลดยอดมัดจำที่ยังไม่ถูกตัด (เจ้าของสั่ง: ยอด SO ต่ำกว่ามัดจำ → เลือกรายครั้งว่าคืนเงินหรือเก็บเป็นเครดิต)
 * ใบลดหนี้ออกเป็น ISSUED ทันที: Dr 2108 / Dr 2104 / Cr 1104 → ลงเครดิตลูกค้า (registerCredit) แล้วถ้า REFUND จ่ายคืนผ่าน refundCredit เดิม
 * สิทธิ์ (MANAGER ขึ้นไป) เช็คที่ route — executor ที่ผ่านด่านอนุมัติแล้วเรียกตรงได้
 */
export function createCreditNoteForAdvance(
  tenantId: string, advId: string, actor: { userId: string; role: string }, payload: CreateAdvanceCreditNotePayload
): { creditNote: any; customerCredit: any; refundOffset: any | null } {
  const adv = loadAdv(tenantId, advId)
  if (adv.status === 'CANCELLED') throw err(409, 'ADVANCE_CANCELLED', `ใบรับเงินมัดจำ ${adv.advance_number} ถูกยกเลิกแล้ว`)
  const amount = r2(payload?.amount)
  if (!Number.isFinite(amount) || !(amount > 0)) throw err(400, 'INVALID_AMOUNT', 'ยอดใบลดหนี้ต้องมากกว่า 0')
  if (amount > adv.remaining_amount + EPS) throw err(400, 'AMOUNT_EXCEEDS_ADVANCE_REMAINING', 'ยอดใบลดหนี้เกินยอดเงินมัดจำคงเหลือ')
  const choice = payload?.settlementChoice
  if (choice !== 'REFUND' && choice !== 'CUSTOMER_CREDIT') throw err(400, 'INVALID_SETTLEMENT', 'กรุณาเลือกคืนเงินหรือเก็บเป็นเครดิตลูกค้า')
  const reason = String(payload?.reason || '').trim()
  if (!reason) throw err(400, 'REASON_REQUIRED', 'กรุณาระบุเหตุผลการออกใบลดหนี้')
  const creditDate = ymd(payload?.creditDate, 'วันที่ใบลดหนี้')
  if (creditDate < thaiDateStr(adv.receipt_date)) throw err(400, 'CREDIT_DATE_BEFORE_RECEIPT', 'วันที่ใบลดหนี้ห้ามก่อนวันที่รับเงินมัดจำ')
  assertOpenPeriod(tenantId, creditDate, 'ออกใบลดหนี้')

  // ลดทั้งก้อนที่เหลือ = ใช้ base/VAT คงเหลือเป๊ะ · ลดบางส่วน = แบ่ง VAT ตามสัดส่วนของใบรับเงิน
  const exhaust = Math.abs(amount - adv.remaining_amount) < EPS
  const vat = exhaust ? adv.remaining_vat
    : adv.total_amount > 0 ? Math.min(adv.remaining_vat, r2(adv.tax_amount * (amount / adv.total_amount))) : 0
  const base = exhaust ? adv.remaining_base : r2(amount - vat)

  const cnId = generateId()
  let refundOffset: any = null
  db.transaction(() => {
    const cnNumber = formatDocumentNumber('CN', tenantId, 'CREDIT_NOTE', docYear(creditDate), 5, creditDate)
    const jeId = postJournal({
      tenantId, date: creditDate, referenceType: 'CREDIT_NOTE', referenceId: cnId, sourceNumber: cnNumber,
      description: `ลดหนี้มัดจำ CN ${cnNumber} (${adv.advance_number})`, createdBy: actor.userId, businessUnit: 'WHOLESALE',
      lines: [
        { code: ACC.DEFERRED_REVENUE, description: `ลดรายได้รับล่วงหน้า - ${cnNumber}`, debit: base },
        { code: ACC.OUTPUT_VAT, description: `ภาษีขาย (ลดหนี้มัดจำ) - ${cnNumber}`, debit: vat },
        { code: ACC.AR, description: `เครดิตลูกค้า (ลดหนี้มัดจำ) - ${cnNumber}`, credit: amount },
      ],
    })
    const now = new Date().toISOString()
    db.prepare(`
      INSERT INTO credit_notes (id, tenant_id, cn_number, invoice_id, advance_receipt_id, sales_order_id, settlement_choice, customer_id,
        credit_date, reason, reason_code, subtotal, tax_rate, tax_amount, total_amount, balance_applied, status, notes, created_by, created_at, updated_at)
      VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'ISSUED', ?, ?, ?, ?)
    `).run(cnId, tenantId, cnNumber, advId, adv.sales_order_id, choice, adv.customer_id, creditDate, reason, payload.reasonCode || null,
      base, adv.tax_rate, vat, amount, payload.notes || '', actor.userId, now, now)
    insertVatEntry(tenantId, { docType: 'CREDIT_NOTE', docId: cnId, docNumber: cnNumber, date: creditDate, customerId: adv.customer_id,
      base, rate: adv.tax_rate, vat, total: amount, sign: -1, journalId: jeId })

    const credited = r2(adv.credited_amount + amount)
    const remaining = exhaust ? 0 : r2(adv.remaining_amount - amount)
    db.prepare(`UPDATE advance_receipts SET credited_amount = ?, remaining_amount = ?, remaining_base = ?, remaining_vat = ?, status = ?, updated_at = ?
      WHERE id = ? AND tenant_id = ?`).run(credited, remaining, exhaust ? 0 : r2(adv.remaining_base - base), exhaust ? 0 : r2(adv.remaining_vat - vat),
      advStatus({ applied_amount: adv.applied_amount, credited_amount: credited, remaining_amount: remaining }), now, advId, tenantId)

    const credit = registerCredit(tenantId, { sourceType: 'CREDIT_NOTE', sourceId: cnId, sourceNumber: cnNumber, customerId: adv.customer_id, amount })
    if (choice === 'REFUND') {
      refundOffset = refundCredit(tenantId, actor.userId, {
        creditId: credit.id, date: creditDate, amount, paymentMethod: payload.paymentMethod || 'CASH',
        bankAccountId: payload.bankAccountId || null, notes: `คืนเงินมัดจำ ${adv.advance_number} (CN ${cnNumber})`,
      })
    }
    recomputeSalesOrderPaymentStatus(tenantId, adv.sales_order_id)
  })()

  return {
    creditNote: db.prepare('SELECT * FROM credit_notes WHERE id = ? AND tenant_id = ?').get(cnId, tenantId),
    customerCredit: db.prepare("SELECT * FROM customer_credits WHERE tenant_id = ? AND source_type = 'CREDIT_NOTE' AND source_id = ?").get(tenantId, cnId),
    refundOffset,
  }
}

/** ยกเลิกใบลดหนี้ของมัดจำ → คืนยอดกลับใบรับเงินล่วงหน้า (เรียกจาก cancelCreditNoteNow ในทรานแซกชันเดียวกัน) */
export function restoreAdvanceForCancelledCreditNote(tenantId: string, cn: any): void {
  if (!cn?.advance_receipt_id) return
  const adv = loadAdv(tenantId, cn.advance_receipt_id)
  const credited = Math.max(0, r2(adv.credited_amount - cn.total_amount))
  const remaining = r2(adv.total_amount - adv.applied_amount - credited)
  db.prepare(`UPDATE advance_receipts SET credited_amount = ?, remaining_amount = ?, remaining_base = ?, remaining_vat = ?, status = ?, updated_at = ?
    WHERE id = ? AND tenant_id = ?`).run(credited, remaining, r2(adv.remaining_base + cn.subtotal), r2(adv.remaining_vat + cn.tax_amount),
    advStatus({ applied_amount: adv.applied_amount, credited_amount: credited, remaining_amount: remaining }), new Date().toISOString(), adv.id, tenantId)
  recomputeSalesOrderPaymentStatus(tenantId, adv.sales_order_id)
}

/**
 * ยอด SO ใหม่ (หรือ 0 ตอนยกเลิก SO) ต่ำกว่ามัดจำที่ถืออยู่ → ออกใบลดหนี้ส่วนเกินตามที่ผู้ใช้เลือก
 * ลดจากใบรับเงินใบใหม่สุดก่อน เพื่อให้ใบเก่ายังถูกตัดแบบ FIFO ตามเดิม · ตัดเกินส่วนที่ยังไม่ถูกตัดไม่ได้
 */
export function settleExcessAdvanceForSO(
  tenantId: string, soId: string, newMaxGrossTotal: number, actor: { userId: string; role: string },
  action: ExcessAdvanceAction | undefined, reason: string
): any[] {
  const sum = getAdvanceSummaryForSO(tenantId, soId)
  const excess = Math.min(r2(sum.advanceReceivedAmount - r2(newMaxGrossTotal)), sum.advanceRemainingAmount)
  if (excess <= EPS) return []
  if (!action || (action.settlementChoice !== 'REFUND' && action.settlementChoice !== 'CUSTOMER_CREDIT')) {
    throw err(409, 'ADVANCE_SETTLEMENT_REQUIRED', 'ยอดคำสั่งขายต่ำกว่าเงินมัดจำที่รับไว้แล้ว กรุณาเลือกคืนเงินหรือเก็บเป็นเครดิตลูกค้า')
  }
  const results: any[] = []
  db.transaction(() => {
    const advs = db.prepare(`SELECT id, remaining_amount FROM advance_receipts WHERE tenant_id = ? AND sales_order_id = ?
      AND status IN ('ISSUED', 'PARTIAL_APPLIED') AND remaining_amount > ? ORDER BY receipt_date DESC, created_at DESC, rowid DESC`)
      .all(tenantId, soId, EPS) as any[]
    let left = excess
    for (const a of advs) {
      if (left <= EPS) break
      const take = r2(Math.min(left, a.remaining_amount))
      results.push(createCreditNoteForAdvance(tenantId, a.id, actor, {
        amount: take, creditDate: action.creditDate, reasonCode: 'AGREED_RETURN', reason, settlementChoice: action.settlementChoice,
        paymentMethod: action.paymentMethod, bankAccountId: action.bankAccountId, paymentReference: action.paymentReference, notes: action.notes,
      }))
      left = r2(left - take)
    }
  })()
  return results
}
