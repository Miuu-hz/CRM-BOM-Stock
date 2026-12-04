import { Router, Request, Response } from 'express'
import { authenticate } from '../middleware/auth.middleware'
import db from '../db/sqlite'
import { randomUUID } from 'crypto'
import { calcWhtBase } from '../utils/wht'
import { isVatRegistered } from '../services/accounting.service'
import { thaiDateStr } from '../utils/id'

const router = Router()
router.use(authenticate)

// Additive schema migration: wht_form ('PND3' | 'PND53') distinguishes which withholding
// tax return a WHT transaction belongs to. Guarded so it only runs once per fresh DB.
function ensureWhtFormColumn() {
  try {
    const columns = db.prepare("PRAGMA table_info(tax_transactions)").all() as { name: string }[]
    if (!columns.some((c) => c.name === 'wht_form')) {
      db.exec('ALTER TABLE tax_transactions ADD COLUMN wht_form TEXT')
    }
  } catch (error) {
    console.error('Failed to ensure wht_form column:', error)
  }
}
ensureWhtFormColumn()

function generateId() {
  return randomUUID().replace(/-/g, '').substring(0, 25)
}

function toYMD(dateValue: string | null | undefined): string | null {
  if (!dateValue) return null
  const str = String(dateValue)
  if (str.includes('T')) return str.split('T')[0]
  return str
}

function parseYMD(dateStr: string) {
  const [year, month, day] = dateStr.split('-').map(Number)
  return { year, month, day: day || 1 }
}

function periodMonthKey(year: number, month: number) {
  return `${year}-${String(month).padStart(2, '0')}`
}

function periodDates(year: number, month: number) {
  const start = `${periodMonthKey(year, month)}-01`
  const lastDay = new Date(year, month, 0).getDate()
  const end = `${periodMonthKey(year, month)}-${String(lastDay).padStart(2, '0')}`
  return { start, end }
}

function vatDueDate(year: number, month: number) {
  const d = new Date(year, month - 1 + 1, 15)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-15`
}

function whtDueDate(year: number, month: number) {
  const d = new Date(year, month - 1 + 1, 7)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-07`
}

export function ensurePeriod(tenantId: string, dateValue: string | null | undefined): string | null {
  const dateStr = toYMD(dateValue)
  if (!dateStr) return null
  const { year, month } = parseYMD(dateStr)

  let period = db.prepare(
    'SELECT id FROM tax_periods WHERE tenant_id = ? AND year = ? AND month = ?'
  ).get(tenantId, year, month) as { id: string } | undefined

  if (!period) {
    const id = generateId()
    const { start, end } = periodDates(year, month)
    db.prepare(
      `INSERT INTO tax_periods (id, tenant_id, year, month, period_type, start_date, end_date, vat_due_date, wht_due_date, status)
       VALUES (?, ?, ?, ?, 'MONTHLY', ?, ?, ?, ?, 'OPEN')`
    ).run(id, tenantId, year, month, start, end, vatDueDate(year, month), whtDueDate(year, month))
    period = { id }
  }

  return period.id
}

function transactionExists(tenantId: string, sourceType: string, sourceId: string): boolean {
  const row = db.prepare(
    'SELECT id FROM tax_transactions WHERE tenant_id = ? AND source_type = ? AND source_id = ?'
  ).get(tenantId, sourceType, sourceId) as { id: string } | undefined
  return !!row
}

// ponytail: suppliers has no entity-type column, only a purchase category (type: RAW_MATERIAL/PACKAGING/SERVICE).
// Thai practice: 13-digit juristic-person tax IDs start with '0'; personal IDs start 1-8.
// Missing/blank tax_id (common for informal vendors in this data) is treated as an individual -> PND3.
function inferWhtForm(taxId: string | null | undefined): 'PND3' | 'PND53' {
  const id = (taxId || '').trim()
  return id.startsWith('0') ? 'PND53' : 'PND3'
}

function syncVatInputFromPurchaseInvoices(tenantId: string) {
  const rows = db.prepare(
    `SELECT pi.id, pi.pi_number, pi.invoice_date, pi.subtotal, pi.tax_amount, pi.total_amount, pi.tax_rate,
            s.id as supplier_id, s.name as supplier_name, s.tax_id as supplier_tax_id
     FROM purchase_invoices pi
     LEFT JOIN suppliers s ON pi.supplier_id = s.id
     WHERE pi.tenant_id = ? AND pi.status != 'CANCELLED' AND pi.tax_amount > 0`
  ).all(tenantId) as any[]

  for (const pi of rows) {
    const periodId = ensurePeriod(tenantId, pi.invoice_date)
    if (!periodId || transactionExists(tenantId, 'PURCHASE_INVOICE', pi.id)) continue

    db.prepare(
      `INSERT INTO tax_transactions (
         id, tenant_id, period_id, transaction_type, source_type, source_id, document_number, document_date,
         partner_id, partner_name, partner_tax_id, description, base_amount, tax_amount, total_amount, tax_rate, is_deductible
       ) VALUES (?, ?, ?, 'VAT_INPUT', 'PURCHASE_INVOICE', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`
    ).run(
      generateId(), tenantId, periodId, pi.id, pi.pi_number, toYMD(pi.invoice_date),
      pi.supplier_id ?? null, pi.supplier_name || 'ผู้ขาย', pi.supplier_tax_id ?? null,
      `ภาษีซื้อจากใบซื้อ ${pi.pi_number}`,
      pi.subtotal ?? 0, pi.tax_amount ?? 0, pi.total_amount ?? 0, pi.tax_rate || 7
    )
  }
}

function syncVatOutputFromPosBills(tenantId: string) {
  const rows = db.prepare(
    `SELECT b.id, b.bill_number, b.opened_at, b.closed_at, b.subtotal, b.tax_amount, b.total_amount, b.tax_rate,
            b.customer_name, b.display_name, b.customer_id, c.tax_id as customer_tax_id,
            (SELECT i.invoice_number FROM invoices i
              WHERE i.pos_bill_id = b.id AND i.tenant_id = b.tenant_id AND i.status != 'CANCELLED' LIMIT 1) AS invoice_number
     FROM pos_running_bills b
     LEFT JOIN customers c ON b.customer_id = c.id
     WHERE b.tenant_id = ? AND b.status = 'PAID' AND b.tax_amount > 0`
  ).all(tenantId) as any[]

  for (const bill of rows) {
    const docDate = toYMD(bill.closed_at) || toYMD(bill.opened_at)
    const periodId = ensurePeriod(tenantId, docDate)
    if (!periodId || transactionExists(tenantId, 'POS_BILL', bill.id)) continue

    db.prepare(
      `INSERT INTO tax_transactions (
         id, tenant_id, period_id, transaction_type, source_type, source_id, document_number, document_date,
         partner_id, partner_name, partner_tax_id, description, base_amount, tax_amount, total_amount, tax_rate, is_deductible
         , tax_invoice_number
       ) VALUES (?, ?, ?, 'VAT_OUTPUT', 'POS_BILL', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`
    ).run(
      generateId(), tenantId, periodId, bill.id, bill.bill_number, docDate,
      bill.customer_id ?? null,
      bill.customer_name || bill.display_name || 'ลูกค้าเงินสด',
      bill.customer_tax_id ?? null,
      `ภาษีขายจากบิล POS ${bill.bill_number}`,
      // ฐานภาษี = ยอดสุทธิ − ภาษี (subtotal ไม่รวมค่าบริการ/ค่าขนส่ง และยังไม่หักส่วนลดท้ายบิล)
      (bill.total_amount ?? 0) - (bill.tax_amount ?? 0), bill.tax_amount ?? 0, bill.total_amount ?? 0, bill.tax_rate || 7,
      // ออกใบกำกับเต็มรูปให้บิลนี้แล้ว เลขที่ยื่นภาษีต้องเป็นเลขใบกำกับ ไม่ใช่เลขบิลหน้าร้าน
      bill.invoice_number ?? null
    )
  }
}

// ใบกำกับภาษีที่ออกจากบิล POS (invoices.pos_bill_id ไม่ใช่ NULL) ถูกนับภาษีขายไปแล้วที่
// syncVatOutputFromPosBills (อ่านจาก pos_running_bills โดยตรง) จึงต้องกันแถวเหล่านั้นออกที่นี่
// ด้วย AND i.pos_bill_id IS NULL ไม่งั้นภาษีขายบิลเดียวกันจะถูกนับซ้ำ 2 รอบ (ยอดนำส่งสรรพากรผิด)
function syncVatOutputFromSalesInvoices(tenantId: string) {
  const rows = db.prepare(
    // tax_amount = ภาษีสุทธิหลังหักส่วนที่เก็บไปแล้วตอนรับมัดจำ (ไม่ใช่ gross_tax_amount — ไม่งั้นนับซ้ำกับใบรับมัดจำ)
    // ฐานภาษีเอาจาก vat_entries ของใบนั้น (= ฐานหลังหักมัดจำ) ใบเก่าที่ไม่มีแถวใช้ subtotal เดิม
    `SELECT i.id, i.invoice_number, i.invoice_date, COALESCE(ve.base_amount, i.subtotal) AS subtotal, i.tax_amount,
            COALESCE(ve.total_amount, i.total_amount) AS total_amount, i.tax_rate,
            i.customer_id, c.name as customer_name, c.tax_id as customer_tax_id
     FROM invoices i
     LEFT JOIN customers c ON i.customer_id = c.id
     LEFT JOIN vat_entries ve ON ve.tenant_id = i.tenant_id AND ve.document_type = 'INVOICE' AND ve.document_id = i.id
     WHERE i.tenant_id = ? AND i.status != 'CANCELLED' AND i.tax_amount > 0 AND i.pos_bill_id IS NULL`
  ).all(tenantId) as any[]

  for (const inv of rows) {
    const docDate = toYMD(inv.invoice_date)
    const periodId = ensurePeriod(tenantId, docDate)
    if (!periodId || transactionExists(tenantId, 'SALES_INVOICE', inv.id)) continue

    db.prepare(
      `INSERT INTO tax_transactions (
         id, tenant_id, period_id, transaction_type, source_type, source_id, document_number, document_date,
         partner_id, partner_name, partner_tax_id, description, base_amount, tax_amount, total_amount, tax_rate, is_deductible
       ) VALUES (?, ?, ?, 'VAT_OUTPUT', 'SALES_INVOICE', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`
    ).run(
      generateId(), tenantId, periodId, inv.id, inv.invoice_number, docDate,
      inv.customer_id ?? null,
      inv.customer_name || 'ลูกค้า',
      inv.customer_tax_id ?? null,
      `ภาษีขายจากใบแจ้งหนี้ ${inv.invoice_number}`,
      inv.subtotal ?? 0, inv.tax_amount ?? 0, inv.total_amount ?? 0, inv.tax_rate || 7
    )
  }
}

// ใบลดหนี้ที่ออกแล้ว (ISSUED/APPLIED) ของใบแจ้งหนี้ที่ไม่ได้มาจาก POS → แถว VAT_OUTPUT ติดลบในงวดของ credit_date
// ใบที่ถูกยกเลิก (CANCELLED): ถ้างวดเดิมยัง OPEN ให้ลบแถวออก ถ้างวดเดิมยื่น/ปิดแล้ว (status != 'OPEN') ให้ลงแถวปรับเพิ่มเป็นบวกในงวดวันนี้
// เฉพาะกิจการที่จดทะเบียน VAT เท่านั้น (ข้อ 4e)
function syncVatOutputFromCreditNotes(tenantId: string) {
  if (!isVatRegistered(tenantId)) return

  const rows = db.prepare(
    `SELECT cn.id, cn.cn_number, cn.credit_date, cn.subtotal, cn.tax_amount, cn.total_amount, cn.tax_rate,
            cn.customer_id, c.name as customer_name, c.tax_id as customer_tax_id
     FROM credit_notes cn
     LEFT JOIN invoices i ON cn.invoice_id = i.id AND i.tenant_id = cn.tenant_id
     LEFT JOIN customers c ON cn.customer_id = c.id AND c.tenant_id = cn.tenant_id
     WHERE cn.tenant_id = ? AND cn.status IN ('ISSUED', 'APPLIED') AND cn.tax_amount > 0 AND i.pos_bill_id IS NULL`
  ).all(tenantId) as any[]

  for (const cn of rows) {
    const docDate = toYMD(cn.credit_date)
    const periodId = ensurePeriod(tenantId, docDate)
    if (!periodId || transactionExists(tenantId, 'CREDIT_NOTE', cn.id)) continue

    db.prepare(
      `INSERT INTO tax_transactions (
         id, tenant_id, period_id, transaction_type, source_type, source_id, document_number, document_date,
         partner_id, partner_name, partner_tax_id, description, base_amount, tax_amount, total_amount, tax_rate, is_deductible
       ) VALUES (?, ?, ?, 'VAT_OUTPUT', 'CREDIT_NOTE', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`
    ).run(
      generateId(), tenantId, periodId, cn.id, cn.cn_number, docDate,
      cn.customer_id ?? null,
      cn.customer_name || 'ลูกค้า',
      cn.customer_tax_id ?? null,
      `ลดหนี้ภาษีขายจากใบลดหนี้ ${cn.cn_number}`,
      -Math.abs(Number(cn.subtotal) || 0),
      -Math.abs(Number(cn.tax_amount) || 0),
      -Math.abs(Number(cn.total_amount) || 0),
      cn.tax_rate || 7
    )
  }

  // จัดการใบลดหนี้ที่ถูกยกเลิกไปแล้วแต่เคยซิงค์เข้า tax_transactions ไว้ก่อนหน้า
  const cancelledTxns = db.prepare(
    `SELECT t.*, p.status AS period_status, cn.cn_number
     FROM tax_transactions t
     JOIN credit_notes cn ON cn.id = t.source_id AND cn.tenant_id = t.tenant_id
     LEFT JOIN tax_periods p ON p.id = t.period_id AND p.tenant_id = t.tenant_id
     WHERE t.tenant_id = ? AND t.source_type = 'CREDIT_NOTE' AND cn.status = 'CANCELLED'`
  ).all(tenantId) as any[]

  const today = thaiDateStr()
  for (const tx of cancelledTxns) {
    if (!tx.period_status || tx.period_status === 'OPEN') {
      db.prepare('DELETE FROM tax_transactions WHERE id = ? AND tenant_id = ?').run(tx.id, tenantId)
      continue
    }
    if (transactionExists(tenantId, 'CREDIT_NOTE_CANCEL', tx.source_id)) continue
    const todayPeriodId = ensurePeriod(tenantId, today)
    if (!todayPeriodId) continue
    db.prepare(
      `INSERT INTO tax_transactions (
         id, tenant_id, period_id, transaction_type, source_type, source_id, document_number, document_date,
         partner_id, partner_name, partner_tax_id, description, base_amount, tax_amount, total_amount, tax_rate, is_deductible
       ) VALUES (?, ?, ?, 'VAT_OUTPUT', 'CREDIT_NOTE_CANCEL', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`
    ).run(
      generateId(), tenantId, todayPeriodId, tx.source_id, tx.document_number, today,
      tx.partner_id, tx.partner_name, tx.partner_tax_id,
      `ปรับเพิ่มภาษีขาย ยกเลิกใบลดหนี้ ${tx.cn_number} (งวดเดิมยื่นแล้ว)`,
      Math.abs(Number(tx.base_amount) || 0),
      Math.abs(Number(tx.tax_amount) || 0),
      Math.abs(Number(tx.total_amount) || 0),
      tx.tax_rate || 7
    )
  }
}

// ใบรับเงินมัดจำ = ภาษีขายวันรับเงิน (ม.78/1) · ใบที่ยกเลิก/ใบแจ้งหนี้ที่ยกเลิกแต่เคยซิงค์ไว้: งวดเดิมยัง OPEN ลบแถว
// งวดยื่น/ปิดแล้ว ลงแถวติดลบวันนี้ (ธรรมเนียมเดียวกับ reverseVatEntryOnCancel) — ไม่ปลุกกลับเพราะ query ด้านบนกรอง CANCELLED
function syncVatOutputFromAdvanceReceipts(tenantId: string) {
  if (!isVatRegistered(tenantId)) return
  const rows = db.prepare(
    `SELECT a.id, a.advance_number, a.receipt_date, a.subtotal_amount, a.tax_amount, a.total_amount, a.tax_rate,
            a.customer_id, c.name as customer_name, c.tax_id as customer_tax_id
     FROM advance_receipts a
     LEFT JOIN customers c ON a.customer_id = c.id AND c.tenant_id = a.tenant_id
     WHERE a.tenant_id = ? AND a.status != 'CANCELLED' AND a.tax_amount > 0`
  ).all(tenantId) as any[]

  for (const a of rows) {
    const docDate = toYMD(a.receipt_date)
    const periodId = ensurePeriod(tenantId, docDate)
    if (!periodId || transactionExists(tenantId, 'ADVANCE_RECEIPT', a.id)) continue
    db.prepare(
      `INSERT INTO tax_transactions (
         id, tenant_id, period_id, transaction_type, source_type, source_id, document_number, document_date,
         partner_id, partner_name, partner_tax_id, description, base_amount, tax_amount, total_amount, tax_rate, is_deductible
       ) VALUES (?, ?, ?, 'VAT_OUTPUT', 'ADVANCE_RECEIPT', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`
    ).run(
      generateId(), tenantId, periodId, a.id, a.advance_number, docDate,
      a.customer_id ?? null, a.customer_name || 'ลูกค้า', a.customer_tax_id ?? null,
      `ภาษีขายจากใบรับเงินมัดจำ ${a.advance_number}`,
      a.subtotal_amount ?? 0, a.tax_amount ?? 0, a.total_amount ?? 0, a.tax_rate || 7
    )
  }
}

function syncCancelledSalesVat(tenantId: string) {
  const today = thaiDateStr()
  for (const [src, table, numCol] of [['SALES_INVOICE', 'invoices', 'invoice_number'], ['ADVANCE_RECEIPT', 'advance_receipts', 'advance_number']]) {
    const cancelled = db.prepare(
      `SELECT t.*, p.status AS period_status, d.${numCol} AS doc_no
       FROM tax_transactions t
       JOIN ${table} d ON d.id = t.source_id AND d.tenant_id = t.tenant_id
       LEFT JOIN tax_periods p ON p.id = t.period_id AND p.tenant_id = t.tenant_id
       WHERE t.tenant_id = ? AND t.source_type = ? AND d.status = 'CANCELLED'`
    ).all(tenantId, src) as any[]
    for (const tx of cancelled) {
      if (!tx.period_status || tx.period_status === 'OPEN') {
        db.prepare('DELETE FROM tax_transactions WHERE id = ? AND tenant_id = ?').run(tx.id, tenantId)
        continue
      }
      if (transactionExists(tenantId, `${src}_CANCEL`, tx.source_id)) continue
      const todayPeriodId = ensurePeriod(tenantId, today)
      if (!todayPeriodId) continue
      db.prepare(
        `INSERT INTO tax_transactions (
           id, tenant_id, period_id, transaction_type, source_type, source_id, document_number, document_date,
           partner_id, partner_name, partner_tax_id, description, base_amount, tax_amount, total_amount, tax_rate, is_deductible
         ) VALUES (?, ?, ?, 'VAT_OUTPUT', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`
      ).run(
        generateId(), tenantId, todayPeriodId, `${src}_CANCEL`, tx.source_id, `${tx.doc_no}-REV`, today,
        tx.partner_id, tx.partner_name, tx.partner_tax_id,
        `ปรับลดภาษีขาย ยกเลิก ${tx.doc_no} (งวดเดิมยื่นแล้ว)`,
        -Math.abs(Number(tx.base_amount) || 0), -Math.abs(Number(tx.tax_amount) || 0), -Math.abs(Number(tx.total_amount) || 0),
        tx.tax_rate || 7
      )
    }
  }
}

// ภาษีซื้อจากการรับซื้อคืนสินค้าจากลูกค้าที่จด VAT (customer_buybacks, POSTED เท่านั้น, is_deductible = 1)
// การยกเลิกใช้กติกาเดียวกับใบลดหนี้: งวดยัง OPEN ลบออก / งวดยื่นหรือปิดแล้วลงแถวกลับรายการติดลบวันนี้ (ข้อ 4e)
function syncVatInputFromCustomerBuybacks(tenantId: string) {
  if (!isVatRegistered(tenantId)) return
  const tableExists = db.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND name='customer_buybacks'"
  ).get()
  if (!tableExists) return

  const rows = db.prepare(
    `SELECT bb.id, bb.bb_number, bb.buyback_date, bb.tax_invoice_number, bb.tax_invoice_date,
            bb.subtotal, bb.tax_amount, bb.total_amount, bb.tax_rate,
            bb.customer_id, c.name as customer_name, c.tax_id as customer_tax_id
     FROM customer_buybacks bb
     LEFT JOIN customers c ON bb.customer_id = c.id AND c.tenant_id = bb.tenant_id
     WHERE bb.tenant_id = ? AND bb.status = 'POSTED' AND bb.seller_vat = 1 AND bb.tax_amount > 0`
  ).all(tenantId) as any[]

  for (const bb of rows) {
    const docDate = toYMD(bb.tax_invoice_date) || toYMD(bb.buyback_date)
    const periodId = ensurePeriod(tenantId, docDate)
    if (!periodId || transactionExists(tenantId, 'CUSTOMER_BUYBACK', bb.id)) continue

    const docNumber = bb.tax_invoice_number || bb.bb_number
    db.prepare(
      `INSERT INTO tax_transactions (
         id, tenant_id, period_id, transaction_type, source_type, source_id, document_number, document_date,
         partner_id, partner_name, partner_tax_id, description, base_amount, tax_amount, total_amount, tax_rate,
         is_deductible, tax_invoice_number, tax_invoice_date
       ) VALUES (?, ?, ?, 'VAT_INPUT', 'CUSTOMER_BUYBACK', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
    ).run(
      generateId(), tenantId, periodId, bb.id, docNumber, docDate,
      bb.customer_id ?? null,
      bb.customer_name || 'ลูกค้า',
      bb.customer_tax_id ?? null,
      `ภาษีซื้อจากใบรับซื้อคืน ${bb.bb_number}`,
      bb.subtotal ?? 0, bb.tax_amount ?? 0, bb.total_amount ?? 0, bb.tax_rate || 7,
      bb.tax_invoice_number ?? null, toYMD(bb.tax_invoice_date)
    )
  }

  // จัดการใบรับซื้อคืนที่ถูกยกเลิกไปแล้วหลังเคยซิงค์เข้า tax_transactions
  const cancelledTxns = db.prepare(
    `SELECT t.*, p.status AS period_status, bb.bb_number
     FROM tax_transactions t
     JOIN customer_buybacks bb ON bb.id = t.source_id AND bb.tenant_id = t.tenant_id
     LEFT JOIN tax_periods p ON p.id = t.period_id AND p.tenant_id = t.tenant_id
     WHERE t.tenant_id = ? AND t.source_type = 'CUSTOMER_BUYBACK' AND bb.status = 'CANCELLED'`
  ).all(tenantId) as any[]

  const today = thaiDateStr()
  for (const tx of cancelledTxns) {
    if (!tx.period_status || tx.period_status === 'OPEN') {
      db.prepare('DELETE FROM tax_transactions WHERE id = ? AND tenant_id = ?').run(tx.id, tenantId)
      continue
    }
    if (transactionExists(tenantId, 'CUSTOMER_BUYBACK_CANCEL', tx.source_id)) continue
    const todayPeriodId = ensurePeriod(tenantId, today)
    if (!todayPeriodId) continue
    db.prepare(
      `INSERT INTO tax_transactions (
         id, tenant_id, period_id, transaction_type, source_type, source_id, document_number, document_date,
         partner_id, partner_name, partner_tax_id, description, base_amount, tax_amount, total_amount, tax_rate,
         is_deductible, tax_invoice_number, tax_invoice_date
       ) VALUES (?, ?, ?, 'VAT_INPUT', 'CUSTOMER_BUYBACK_CANCEL', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`
    ).run(
      generateId(), tenantId, todayPeriodId, tx.source_id, tx.document_number, today,
      tx.partner_id, tx.partner_name, tx.partner_tax_id,
      `ปรับลดภาษีซื้อ ยกเลิกใบรับซื้อคืน ${tx.bb_number} (งวดเดิมยื่นแล้ว)`,
      -Math.abs(Number(tx.base_amount) || 0),
      -Math.abs(Number(tx.tax_amount) || 0),
      -Math.abs(Number(tx.total_amount) || 0),
      tx.tax_rate || 7,
      tx.tax_invoice_number ?? null, tx.tax_invoice_date ?? null
    )
  }
}

export function syncWhtFromSupplierPayments(tenantId: string) {
  const tableExists = db.prepare(
    "SELECT name FROM sqlite_master WHERE type='table' AND name='supplier_payments'"
  ).get() as { name: string } | undefined
  if (!tableExists) return

  const rows = db.prepare(
    `SELECT sp.id, sp.payment_number, sp.payment_date, sp.amount, sp.withholding_tax, sp.net_amount,
            sp.purchase_invoice_id,
            pi.subtotal as invoice_subtotal, pi.tax_amount as invoice_tax_amount, pi.total_amount as invoice_total_amount, pi.tax_rate as invoice_tax_rate,
            s.id as supplier_id, s.name as supplier_name, s.tax_id as supplier_tax_id
     FROM supplier_payments sp
     LEFT JOIN suppliers s ON sp.supplier_id = s.id
     LEFT JOIN purchase_invoices pi ON sp.purchase_invoice_id = pi.id
     WHERE sp.tenant_id = ? AND sp.withholding_tax > 0 AND (sp.status IS NULL OR sp.status != 'CANCELLED')`
  ).all(tenantId) as any[]

  for (const p of rows) {
    const periodId = ensurePeriod(tenantId, p.payment_date)
    if (!periodId || transactionExists(tenantId, 'SUPPLIER_PAYMENT', p.id)) continue

    const baseAmount = calcWhtBase(p.amount ?? 0, p.purchase_invoice_id ? {
      subtotal: p.invoice_subtotal,
      tax_amount: p.invoice_tax_amount,
      total_amount: p.invoice_total_amount,
      tax_rate: p.invoice_tax_rate,
    } : null)
    const whtAmount = p.withholding_tax ?? 0
    const whtRate = baseAmount > 0 ? Math.round((whtAmount / baseAmount) * 1000) / 10 : 0
    const whtForm = inferWhtForm(p.supplier_tax_id)

    db.prepare(
      `INSERT INTO tax_transactions (
         id, tenant_id, period_id, transaction_type, source_type, source_id, document_number, document_date,
         partner_id, partner_name, partner_tax_id, description, base_amount, tax_amount, total_amount,
         tax_rate, wht_rate, wht_form, is_deductible
       ) VALUES (?, ?, ?, 'WHT', 'SUPPLIER_PAYMENT', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`
    ).run(
      generateId(), tenantId, periodId, p.id, p.payment_number, toYMD(p.payment_date),
      p.supplier_id ?? null, p.supplier_name || 'ผู้ขาย', p.supplier_tax_id ?? null,
      `ภาษีหัก ณ ที่จ่ายจากการจ่ายเงิน ${p.payment_number}`,
      baseAmount, whtAmount, p.net_amount ?? (baseAmount - whtAmount),
      whtRate, whtRate, whtForm
    )
  }
}

// Tax that CUSTOMERS withheld from US (a CIT prepayment credit), sourced from the withholding_tax
// table (populated via POST /sales/invoices/:id/withholding-tax) keyed to our AR invoices.
// ponytail: no wht_form here — PND3/PND53 filing is the customer's obligation, not ours; we just hold the certificate.
function syncWhtReceivedFromCustomerWht(tenantId: string) {
  const rows = db.prepare(
    `SELECT wt.id, wt.tax_amount, wt.tax_base, wt.tax_rate, wt.tax_type, wt.created_at,
            i.invoice_number, i.invoice_date, i.customer_id,
            c.name as customer_name
     FROM withholding_tax wt
     JOIN invoices i ON wt.invoice_id = i.id
     LEFT JOIN customers c ON i.customer_id = c.id
     WHERE wt.tenant_id = ? AND wt.tax_amount > 0`
  ).all(tenantId) as any[]

  for (const w of rows) {
    const docDate = toYMD(w.invoice_date) || toYMD(w.created_at)
    const periodId = ensurePeriod(tenantId, docDate)
    if (!periodId || transactionExists(tenantId, 'CUSTOMER_WHT', w.id)) continue

    const baseAmount = w.tax_base ?? 0
    const whtAmount = w.tax_amount ?? 0

    db.prepare(
      `INSERT INTO tax_transactions (
         id, tenant_id, period_id, transaction_type, source_type, source_id, document_number, document_date,
         partner_id, partner_name, description, base_amount, tax_amount, total_amount, tax_rate, wht_rate, is_deductible
       ) VALUES (?, ?, ?, 'WHT_RECEIVED', 'CUSTOMER_WHT', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`
    ).run(
      generateId(), tenantId, periodId, w.id, w.invoice_number, docDate,
      w.customer_id ?? null, w.customer_name || 'ลูกค้า',
      `ภาษีหัก ณ ที่จ่ายที่ถูกลูกค้าหักจากใบแจ้งหนี้ ${w.invoice_number}${w.tax_type ? ` (${w.tax_type})` : ''}`,
      baseAmount, whtAmount, baseAmount - whtAmount, w.tax_rate ?? 0, w.tax_rate ?? 0
    )
  }
}

function syncTaxData(tenantId: string) {
  syncVatInputFromPurchaseInvoices(tenantId)
  syncVatInputFromCustomerBuybacks(tenantId)
  syncVatOutputFromPosBills(tenantId)
  syncVatOutputFromSalesInvoices(tenantId)
  syncVatOutputFromAdvanceReceipts(tenantId)
  syncCancelledSalesVat(tenantId)
  syncVatOutputFromCreditNotes(tenantId)
  syncWhtFromSupplierPayments(tenantId)
  syncWhtReceivedFromCustomerWht(tenantId)
  const payrollPeriods = db
    .prepare("SELECT DISTINCT period FROM payroll_runs WHERE tenant_id = ? AND status IN ('POSTED', 'PAID')")
    .all(tenantId) as { period: string }[]
  for (const r of payrollPeriods) {
    if (r.period) ensurePeriod(tenantId, `${r.period}-01`)
  }
}

function computeCitForPeriod(tenantId: string, startDate: string, endDate: string) {
  const cit = db.prepare(
    `SELECT
       SUM(CASE WHEN a.type = 'REVENUE' THEN jl.credit - jl.debit ELSE 0 END) AS revenue,
       SUM(CASE WHEN a.type IN ('EXPENSE', 'COGS') THEN jl.debit - jl.credit ELSE 0 END) AS expense
     FROM journal_lines jl
     JOIN accounts a ON jl.account_id = a.id
     JOIN journal_entries je ON jl.journal_entry_id = je.id
     WHERE jl.tenant_id = ? AND je.tenant_id = ? AND je.is_posted = 1
       AND (je.is_closing_entry = 0 OR je.is_closing_entry IS NULL)
       AND je.date >= ? AND je.date <= ?`
  ).get(tenantId, tenantId, startDate, endDate) as any

  const revenue = cit?.revenue || 0
  const expense = cit?.expense || 0
  const netProfit = revenue - expense
  const taxRate = 20 // top marginal rate, kept for backward compatibility with old clients
  // ponytail: assumes SME for every tenant (exempt <=300k / 15% up to 3M / 20% above).
  // Wire to a per-tenant company_settings flag if/when non-SME tenants need the flat 20% rate.
  const isSme = true
  const estimatedTax = isSme ? computeSmeCit(netProfit) : Math.max(0, netProfit * (taxRate / 100))
  const effectiveRate = netProfit > 0 ? Math.round((estimatedTax / netProfit) * 1000) / 10 : 0

  return { revenue, expense, netProfit, estimatedTax, taxRate, isSme, effectiveRate }
}

// SME CIT brackets: exempt <= 300,000; 15% from 300,001 - 3,000,000; 20% above 3,000,000
function computeSmeCit(netProfit: number): number {
  if (netProfit <= 0) return 0
  const midBracket = Math.min(Math.max(netProfit - 300000, 0), 2700000) * 0.15
  const topBracket = Math.max(netProfit - 3000000, 0) * 0.2
  return midBracket + topBracket
}

type TaxAlert = { type: 'warning' | 'danger' | 'info'; message: string; action: string }

// Alerts for the selected period plus any still-OPEN periods: overdue filings are danger,
// filings due within 7 days are warnings.
function buildAlerts(tenantId: string, currentPeriodId: string | null | undefined): TaxAlert[] {
  const today = toYMD(new Date().toISOString()) as string
  const soonCutoff = new Date()
  soonCutoff.setDate(soonCutoff.getDate() + 7)
  const soon = toYMD(soonCutoff.toISOString()) as string

  const periods = db.prepare(
    `SELECT id, year, month, vat_due_date, wht_due_date FROM tax_periods
     WHERE tenant_id = ? AND (status = 'OPEN' OR id = ?)`
  ).all(tenantId, currentPeriodId ?? null) as { id: string; year: number; month: number; vat_due_date: string; wht_due_date: string }[]

  const alerts: TaxAlert[] = []

  for (const p of periods) {
    const label = periodMonthKey(p.year, p.month)

    if (p.vat_due_date) {
      if (today > p.vat_due_date) {
        alerts.push({ type: 'danger', message: `เลยกำหนดยื่นภาษีมูลค่าเพิ่ม (ภ.พ.30) งวด ${label} แล้ว`, action: 'ยื่นแบบ ภ.พ.30' })
      } else if (p.vat_due_date <= soon) {
        alerts.push({ type: 'warning', message: `ใกล้ครบกำหนดยื่นภาษีมูลค่าเพิ่ม (ภ.พ.30) งวด ${label} ภายในวันที่ ${p.vat_due_date}`, action: 'ยื่นแบบ ภ.พ.30' })
      }
    }

    if (p.wht_due_date) {
      if (today > p.wht_due_date) {
        alerts.push({ type: 'danger', message: `เลยกำหนดยื่นภาษีหัก ณ ที่จ่าย (ภ.ง.ด.3/53) งวด ${label} แล้ว`, action: 'ยื่นแบบ ภ.ง.ด.3/53' })
      } else if (p.wht_due_date <= soon) {
        alerts.push({ type: 'warning', message: `ใกล้ครบกำหนดยื่นภาษีหัก ณ ที่จ่าย (ภ.ง.ด.3/53) งวด ${label} ภายในวันที่ ${p.wht_due_date}`, action: 'ยื่นแบบ ภ.ง.ด.3/53' })
      }
    }
  }

  return alerts
}

// Force re-sync tax data from source documents
router.post('/sync', async (req: Request, res: Response) => {
  try {
    const tenantId = req.user!.tenantId
    syncTaxData(tenantId)
    res.json({ success: true, message: 'ซิงค์ข้อมูลภาษีเรียบร้อยแล้ว' })
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message })
  }
})

// Get Tax Dashboard
router.get('/dashboard', async (req: Request, res: Response) => {
  try {
    const tenantId = req.user!.tenantId
    syncTaxData(tenantId)

    const { periodId } = req.query
    let currentPeriodId = periodId as string | undefined

    if (!currentPeriodId) {
      const currentPeriod = db.prepare(
        'SELECT id FROM tax_periods WHERE tenant_id = ? ORDER BY year DESC, month DESC LIMIT 1'
      ).get(tenantId) as { id: string } | undefined
      currentPeriodId = currentPeriod?.id
    }

    if (!currentPeriodId) {
      return res.json({
        success: true,
        data: {
          periodId: null,
          vat: { output: 0, input: 0, net: 0, undeductible: 0 },
          wht: { collected: 0, paid: 0, pnd3: 0, pnd53: 0, pnd1: 0 },
          cit: { revenue: 0, expense: 0, netProfit: 0, estimatedTax: 0, taxRate: 20, isSme: true, effectiveRate: 0 },
          alerts: []
        }
      })
    }

    const period = db.prepare(
      'SELECT year, month, start_date, end_date FROM tax_periods WHERE tenant_id = ? AND id = ?'
    ).get(tenantId, currentPeriodId) as { year: number; month: number; start_date: string; end_date: string } | undefined

    const vatSummary = db.prepare(
      `SELECT
         SUM(CASE WHEN transaction_type = 'VAT_OUTPUT' THEN tax_amount ELSE 0 END) AS output_vat,
         SUM(CASE WHEN transaction_type = 'VAT_INPUT' AND is_deductible = 1 THEN tax_amount ELSE 0 END) AS input_vat,
         SUM(CASE WHEN transaction_type = 'VAT_INPUT_UNDEDUCTIBLE' THEN tax_amount ELSE 0 END) AS undeductible_vat
       FROM tax_transactions WHERE tenant_id = ? AND period_id = ?`
    ).get(tenantId, currentPeriodId) as any

    const whtSummary = db.prepare(
      `SELECT
         SUM(CASE WHEN transaction_type = 'WHT' THEN tax_amount ELSE 0 END) AS wht_paid,
         SUM(CASE WHEN transaction_type = 'WHT_RECEIVED' THEN tax_amount ELSE 0 END) AS wht_collected,
         SUM(CASE WHEN transaction_type = 'WHT' AND wht_form = 'PND3' THEN tax_amount ELSE 0 END) AS wht_pnd3,
         SUM(CASE WHEN transaction_type = 'WHT' AND wht_form = 'PND53' THEN tax_amount ELSE 0 END) AS wht_pnd53
       FROM tax_transactions WHERE tenant_id = ? AND period_id = ?`
    ).get(tenantId, currentPeriodId) as any

    const periodYm = period ? periodMonthKey(period.year, period.month) : null
    const pnd1Row = periodYm
      ? (db
          .prepare(
            `SELECT COALESCE(SUM(prl.wht), 0) AS wht_pnd1
             FROM payroll_run_lines prl
             JOIN payroll_runs pr ON pr.id = prl.run_id AND pr.tenant_id = prl.tenant_id
             WHERE pr.tenant_id = ? AND pr.period = ? AND pr.status IN ('POSTED', 'PAID')`
          )
          .get(tenantId, periodYm) as { wht_pnd1: number } | undefined)
      : undefined
    const pnd1 = Math.round(((pnd1Row?.wht_pnd1 || 0) + 1e-9) * 100) / 100

    const cit = period
      ? computeCitForPeriod(tenantId, period.start_date, period.end_date)
      : { revenue: 0, expense: 0, netProfit: 0, estimatedTax: 0, taxRate: 20, isSme: true, effectiveRate: 0 }

    const outputVat = vatSummary?.output_vat || 0
    const inputVat = vatSummary?.input_vat || 0

    res.json({
      success: true,
      data: {
        periodId: currentPeriodId,
        vat: {
          output: outputVat,
          input: inputVat,
          undeductible: vatSummary?.undeductible_vat || 0,
          net: outputVat - inputVat
        },
        wht: {
          paid: whtSummary?.wht_paid || 0,
          collected: whtSummary?.wht_collected || 0,
          pnd3: whtSummary?.wht_pnd3 || 0,
          pnd53: whtSummary?.wht_pnd53 || 0,
          pnd1
        },
        cit,
        alerts: buildAlerts(tenantId, currentPeriodId)
      }
    })
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message })
  }
})

// Get Tax Periods
router.get('/periods', async (req: Request, res: Response) => {
  try {
    const tenantId = req.user!.tenantId
    syncTaxData(tenantId)

    const periods = db.prepare(
      `SELECT p.*,
        COALESCE((SELECT SUM(tax_amount) FROM tax_transactions WHERE tenant_id = p.tenant_id AND period_id = p.id AND transaction_type = 'VAT_OUTPUT'), 0) AS output_vat,
        COALESCE((SELECT SUM(tax_amount) FROM tax_transactions WHERE tenant_id = p.tenant_id AND period_id = p.id AND transaction_type = 'VAT_INPUT' AND is_deductible = 1), 0) AS input_vat,
        COALESCE((SELECT SUM(tax_amount) FROM tax_transactions WHERE tenant_id = p.tenant_id AND period_id = p.id AND transaction_type = 'WHT'), 0) AS wht_amount,
        COALESCE((SELECT SUM(tax_amount) FROM tax_transactions WHERE tenant_id = p.tenant_id AND period_id = p.id AND transaction_type = 'VAT_INPUT_UNDEDUCTIBLE'), 0) AS undeductible_vat
       FROM tax_periods p
       WHERE p.tenant_id = ?
       ORDER BY p.year DESC, p.month DESC`
    ).all(tenantId)

    res.json({ success: true, data: periods })
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message })
  }
})

// Get Tax Transactions
router.get('/transactions', async (req: Request, res: Response) => {
  try {
    const tenantId = req.user!.tenantId
    syncTaxData(tenantId)

    const { type, periodId } = req.query

    let query = 'SELECT * FROM tax_transactions WHERE tenant_id = ?'
    const params: any[] = [tenantId]

    if (type) {
      if (type === 'VAT') {
        query += " AND transaction_type LIKE 'VAT%'"
      } else {
        query += ' AND transaction_type = ?'
        params.push(type)
      }
    }

    if (periodId) {
      query += ' AND period_id = ?'
      params.push(periodId)
    }

    query += ' ORDER BY document_date DESC LIMIT 500'

    const transactions = db.prepare(query).all(...params)
    res.json({ success: true, data: transactions })
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message })
  }
})

// Toggle whether an input-VAT transaction is deductible (e.g. entertainment expenses are not)
router.patch('/transactions/:id/deductible', async (req: Request, res: Response) => {
  try {
    const tenantId = req.user!.tenantId
    const { isDeductible } = req.body

    if (typeof isDeductible !== 'boolean') {
      return res.status(400).json({ success: false, message: 'isDeductible ต้องเป็นค่า true หรือ false' })
    }

    const txn = db.prepare(
      'SELECT id, transaction_type FROM tax_transactions WHERE tenant_id = ? AND id = ?'
    ).get(tenantId, req.params.id) as { id: string; transaction_type: string } | undefined

    if (!txn || !txn.transaction_type.startsWith('VAT_INPUT')) {
      return res.status(404).json({ success: false, message: 'ไม่พบรายการภาษีซื้อที่ต้องการแก้ไข' })
    }

    const newType = isDeductible ? 'VAT_INPUT' : 'VAT_INPUT_UNDEDUCTIBLE'

    db.prepare(
      `UPDATE tax_transactions SET transaction_type = ?, is_deductible = ?, updated_at = datetime('now')
       WHERE tenant_id = ? AND id = ?`
    ).run(newType, isDeductible ? 1 : 0, tenantId, req.params.id)

    const updated = db.prepare('SELECT * FROM tax_transactions WHERE tenant_id = ? AND id = ?').get(tenantId, req.params.id)
    res.json({ success: true, data: updated })
  } catch (error: any) {
    res.status(500).json({ success: false, message: error.message })
  }
})

export default router
