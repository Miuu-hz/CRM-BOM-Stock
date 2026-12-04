import db from '../../db/sqlite'
import { generateId, formatDocumentNumber } from '../../utils/id'
import { isValidImageFile, sanitizeFilename } from '../../utils/upload'
import { convertQuantityBidirectional, autoUnpackIfNeeded, normalizeUnit, getUnitDisplayName } from '../../services/unitConversion.service'
import { roundQty } from '../../utils/qty'
import { ACC, ACC_META, resolveBankAccountGL } from '../../config/accountCodes'
import { SalesPhase2Error } from '../../types/salesPhase2'
import path from 'path'
import fs from 'fs'

// ─── Invoice Attachments Setup ────────────────────────────────────────────────
// ที่เก็บไฟล์แนบ/สลิปที่เดียวของระบบ (multer หน้าเว็บ, MCP image_base64 และ route เสิร์ฟไฟล์ใช้ตัวนี้ร่วมกัน)
// อิง __dirname ไม่ใช่ cwd → backend/storage/payment-attachments ทั้งตอนรันจาก src และ dist
// ATTACHMENT_STORAGE_DIR ใช้ย้ายไปที่อื่นได้ (เทสต์ชี้ไป /tmp จะได้ไม่เขียนลงโฟลเดอร์จริง)
export const invoiceUploadDir = process.env.ATTACHMENT_STORAGE_DIR || path.join(__dirname, '..', '..', '..', 'storage', 'payment-attachments')
if (!fs.existsSync(invoiceUploadDir)) fs.mkdirSync(invoiceUploadDir, { recursive: true })

// Create invoice_attachments table if not exists
db.prepare(`CREATE TABLE IF NOT EXISTS invoice_attachments (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  invoice_id TEXT NOT NULL,
  file_path TEXT NOT NULL,
  original_name TEXT NOT NULL,
  file_size INTEGER,
  created_at TEXT NOT NULL
)`).run()

// ─── Accounting helpers ────────────────────────────────────────────────────────

// ตัวจริงอยู่ที่ services/accounting.service — re-export ไว้เพราะ sales/index.ts
// กับ sales/creditNotes.ts import ผ่าน './shared' อยู่เดิม
import { getOrCreateAccount, postJournal, postingAccountId } from '../../services/accounting.service'
import { isServiceItem, isSellableItem, normName, rememberAlias, serviceSql } from '../../services/stockItem.service'
export { getOrCreateAccount }

// ── Sellable guard (ขายได้แค่ FINISHED/WIP/SERVICE) ─────────────────────────────
// เจ้าของยืนยัน 2026-10-04: ไม่มีร้านไหนตั้งใจขายวัตถุดิบ (raw) — ก่อนหน้านี้ไม่มี guard
// เลยสักช่องทาง (REST ขาย / MCP ขาย) ใช้ร่วมกันที่นี่ที่เดียวกันหย่อนไม่เท่ากัน
// (ดู [[project_erp_mcp_parity]]) — ตัวที่จริงอยู่ที่ services/stockItem.service.ts (isSellableItem)
export function findNonSellableLine(
  tenantId: string,
  stockItemIds: Array<string | null | undefined>
): { name: string; category: string } | null {
  for (const id of stockItemIds) {
    if (!id) continue   // บรรทัด free text / บริการไม่ผูกสินค้า ผ่านเหมือนเดิม
    const item = db.prepare('SELECT name, category FROM stock_items WHERE id = ? AND tenant_id = ?').get(id, tenantId) as any
    if (item && !isSellableItem(item)) return { name: item.name, category: item.category }
  }
  return null
}

/**
 * บรรทัดที่ลงหน่วยซึ่งแปลงกลับหน่วยฐานของสินค้าไม่ได้ (เช่น Polyester ฐาน กก. แต่ลง "ชิ้น")
 * เคยหลุดเข้าไปเงียบๆ ทั้ง REST และ MCP แล้วไปพังตอนยืนยัน/ตัดสต็อก — กันตั้งแต่สร้าง/แก้เอกสาร
 * ไม่ส่งหน่วย = ใช้หน่วยของสินค้าเอง ผ่าน · บริการไม่แตะสต็อก หน่วยไม่มีผล ผ่าน
 */
export function findUnconvertibleLine(
  tenantId: string,
  lines: Array<{ stockItemId?: string | null; unit?: string | null; name?: string | null }>
): { name: string; unit: string; baseUnit: string } | null {
  for (const l of lines) {
    if (!l.stockItemId || !l.unit || !String(l.unit).trim()) continue
    const item = db.prepare('SELECT name, category, base_unit, unit FROM stock_items WHERE id = ? AND tenant_id = ?').get(l.stockItemId, tenantId) as any
    if (!item || isServiceItem(item)) continue
    const unit = normalizeUnit(l.unit)
    const baseUnit = normalizeUnit(item.base_unit || item.unit)
    if (!baseUnit || unit === baseUnit) continue
    if (!convertQuantityBidirectional(1, unit, baseUnit, tenantId, l.stockItemId, l.name ?? undefined)) {
      return { name: item.name, unit, baseUnit }
    }
  }
  return null
}

export const unconvertibleUnitMessage = (b: { name: string; unit: string; baseUnit: string }): string =>
  `"${b.name}" นับเป็น ${getUnitDisplayName(b.baseUnit)} — ลงเป็น ${getUnitDisplayName(b.unit)} ไม่ได้เพราะไม่มีกฎแปลงหน่วย ให้เปลี่ยนหน่วยเป็น ${getUnitDisplayName(b.baseUnit)} หรือเพิ่มกฎแปลงหน่วยก่อน`

/** productId ของบรรทัดที่ไม่ใช่ stock_items ของ tenant นี้ (รวมของบริษัทอื่น/id มั่ว) — null = ผ่าน · ไม่ส่ง productId = บรรทัด free text ผ่านเหมือนเดิม */
export function findUnknownProductId(tenantId: string, ids: Array<string | null | undefined>): string | null {
  for (const id of ids) {
    if (id && !db.prepare('SELECT 1 FROM stock_items WHERE id = ? AND tenant_id = ?').get(id, tenantId)) return id
  }
  return null
}

export const UNKNOWN_PRODUCT_MESSAGE = 'ไม่พบสินค้าในรายการนี้ในกิจการนี้ — เลือกสินค้าใหม่อีกครั้ง'

export const notSellableMessage = (name: string, category: string): string =>
  `"${name}" เป็นสินค้าหมวด ${category} ขายไม่ได้ — ขายได้เฉพาะสินค้าสำเร็จรูป/กึ่งสำเร็จรูป/บริการ`

// account_balances ถูกถอดออกจากระบบ 2026-09-14 — ตรวจแล้วไม่มีโค้ดไหนอ่านตารางนี้เลย
// (งบการเงิน/ผังบัญชีรวมยอดจาก journal_lines ตรง ๆ) การคอยเขียนให้มันจึงเป็นการเลี้ยงยอดคงเหลือ
// ชุดที่ 2 ที่ไม่มีวันตรงกับ journal — ถ้าวันไหนต้องการยอดตามงวดจริง ให้คำนวณจาก journal_lines

/**
 * สัดส่วนยอดของใบแจ้งหนี้ที่เป็นรายการบริการ (หมวด SERVICE) 0..1 — ใช้แบ่งรายได้ไป 4201 รายได้ค่าบริการ
 * ตามสัดส่วนยอดบรรทัด ส่วนลดหัวใบ/VAT จึงกระจายตามกันเองโดยไม่ต้องคิดใหม่
 */
export function invoiceServiceShare(tenantId: string, invoiceId: string): number {
  const r = db.prepare(`SELECT SUM(ii.total_price) AS total,
      SUM(CASE WHEN ${serviceSql('si.category')} THEN ii.total_price ELSE 0 END) AS svc
    FROM invoice_items ii LEFT JOIN stock_items si ON si.id = ii.stock_item_id AND si.tenant_id = ii.tenant_id
    WHERE ii.invoice_id = ? AND ii.tenant_id = ?`).get(invoiceId, tenantId) as any
  return Number(r?.total) > 0 ? Math.min(1, Math.max(0, Number(r.svc) / Number(r.total))) : 0
}

export function createSalesJournal(
  tenantId: string, referenceType: string, referenceId: string,
  description: string, totalAmount: number, taxAmount: number,
  paymentMethod?: string, sourceNumber?: string, soNumber?: string, bankAccountId?: string | null,
  /** วันที่ของเอกสาร (YYYY-MM-DD ไทย) — ใบเสร็จรับเงินต้องลงบัญชีวันที่เงินเข้าจริง ไม่ใช่วันที่กดบันทึก
   *  (กระทบยอดกับ statement รายเดือนไม่ได้ถ้าวันที่เพี้ยน) · ไม่ส่ง = วันนี้แบบเดิม */
  docDate?: string
) {
    const now = new Date().toISOString()
    const dateStr = docDate ? docDate.substring(0, 10) : now.split('T')[0]
    const yr = Number(dateStr.substring(0, 4))
    const jvNumber = formatDocumentNumber('JV', tenantId, 'JOURNAL', yr, 5, dateStr)

    // Accounts — using standardized codes from ACC constants
    const arMeta = ACC_META[ACC.AR]!
    const revMeta = ACC_META[ACC.REVENUE_PRODUCT]!
    const vatMeta = ACC_META[ACC.OUTPUT_VAT]!
    const cashMeta = ACC_META[ACC.CASH]!

    const arId   = getOrCreateAccount(tenantId, ACC.AR, arMeta.name, arMeta.type, arMeta.category, arMeta.normalBalance)
    const revId  = getOrCreateAccount(tenantId, ACC.REVENUE_PRODUCT, revMeta.name, revMeta.type, revMeta.category, revMeta.normalBalance)
    const vatId  = getOrCreateAccount(tenantId, ACC.OUTPUT_VAT, vatMeta.name, vatMeta.type, vatMeta.category, vatMeta.normalBalance)
    const cashId = getOrCreateAccount(tenantId, ACC.CASH, cashMeta.name, cashMeta.type, cashMeta.category, cashMeta.normalBalance)
    // ไม่ได้เลือกบัญชีธนาคาร → บัญชีธนาคารค่าเริ่มต้น/บัญชีเดียวที่มี ไม่ลง 1102 หัว (postingAccountId)
    const bankId = postingAccountId(tenantId, ACC.BANK)

    const entryId = generateId()
    const netRevenue = totalAmount - taxAmount

    if (referenceType === 'INVOICE') {
      // ต้นทุนขาย/ลดสต็อกย้ายไปลงตอนตัดสต็อกแล้ว (deductStockForSO → journal referenceType SO_COGS)
      // เพราะ unit_cost ตอนออกใบแจ้งหนี้อาจไม่ใช่ราคาที่ตัดจริงตอนยืนยัน SO แล้ว (ต้นทุนขยับได้ตลอด
      // จากรับของเข้าใหม่) ลง COGS ซ้ำที่นี่จะทำให้ต้นทุนขายถูกนับสองรอบ
      // DR ลูกหนี้การค้า / CR รายได้ขาย + CR ภาษีขาย
      db.prepare(`INSERT INTO journal_entries (id, tenant_id, entry_number, date, reference_type, reference_id, source_number, so_number, description, total_debit, total_credit, is_auto_generated, is_posted, created_by, created_at, updated_at, business_unit)
        VALUES (?, ?, ?, ?, 'INVOICE', ?, ?, ?, ?, ?, ?, 1, 1, 'system', ?, ?, 'WHOLESALE')`)
        .run(entryId, tenantId, jvNumber, dateStr, referenceId, sourceNumber || null, soNumber || null, description, totalAmount, totalAmount, now, now)

      let lineNum = 1
      db.prepare(`INSERT INTO journal_lines (id, tenant_id, journal_entry_id, account_id, line_number, description, debit, credit) VALUES (?, ?, ?, ?, ?, ?, ?, 0)`)
        .run(generateId(), tenantId, entryId, arId, lineNum++, description, totalAmount)
      // ค่าขนส่ง/ค่าแพ็ค (หมวด SERVICE) ลง 4201 รายได้ค่าบริการ ส่วนที่เหลือ 4101 รายได้ขายสินค้า
      const serviceRevenue = Math.round(netRevenue * invoiceServiceShare(tenantId, referenceId) * 100) / 100
      if (netRevenue - serviceRevenue !== 0 || serviceRevenue === 0) {
        db.prepare(`INSERT INTO journal_lines (id, tenant_id, journal_entry_id, account_id, line_number, description, debit, credit) VALUES (?, ?, ?, ?, ?, ?, 0, ?)`)
          .run(generateId(), tenantId, entryId, revId, lineNum++, description, netRevenue - serviceRevenue)
      }
      if (serviceRevenue !== 0) {
        const svcMeta = ACC_META[ACC.REVENUE_SERVICE]!
        const svcId = getOrCreateAccount(tenantId, ACC.REVENUE_SERVICE, svcMeta.name, svcMeta.type, svcMeta.category, svcMeta.normalBalance)
        db.prepare(`INSERT INTO journal_lines (id, tenant_id, journal_entry_id, account_id, line_number, description, debit, credit) VALUES (?, ?, ?, ?, ?, ?, 0, ?)`)
          .run(generateId(), tenantId, entryId, svcId, lineNum++, `${description} (ค่าบริการ)`, serviceRevenue)
      }
      if (taxAmount > 0) {
        db.prepare(`INSERT INTO journal_lines (id, tenant_id, journal_entry_id, account_id, line_number, description, debit, credit) VALUES (?, ?, ?, ?, ?, ?, 0, ?)`)
          .run(generateId(), tenantId, entryId, vatId, lineNum++, 'ภาษีขาย', taxAmount)
      }

    } else if (referenceType === 'RECEIPT') {
      // DR เงินสด/ธนาคาร (บัญชีย่อยที่ผูกไว้ถ้าเลือกบัญชีธนาคาร) / CR ลูกหนี้การค้า
      const linkedAccountId = resolveBankAccountGL(tenantId, bankAccountId)
      // Allowlist: only CASH posts to the cash account. Everything else (TRANSFER,
      // CHEQUE, CREDIT_CARD, QR_CODE, and any future method) posts to bank, matching
      // the purchase side (purchase.routes.ts) and avoiding new methods silently
      // falling through to cash.
      const cashAccId = linkedAccountId || (paymentMethod === 'CASH' ? cashId : bankId)
      db.prepare(`INSERT INTO journal_entries (id, tenant_id, entry_number, date, reference_type, reference_id, source_number, so_number, description, total_debit, total_credit, is_auto_generated, is_posted, created_by, created_at, updated_at, business_unit)
        VALUES (?, ?, ?, ?, 'PAYMENT', ?, ?, ?, ?, ?, ?, 1, 1, 'system', ?, ?, 'WHOLESALE')`)
        .run(entryId, tenantId, jvNumber, dateStr, referenceId, sourceNumber || null, soNumber || null, description, totalAmount, totalAmount, now, now)

      let lineNum = 1
      db.prepare(`INSERT INTO journal_lines (id, tenant_id, journal_entry_id, account_id, line_number, description, debit, credit) VALUES (?, ?, ?, ?, ?, ?, ?, 0)`)
        .run(generateId(), tenantId, entryId, cashAccId, lineNum++, description, totalAmount)
      db.prepare(`INSERT INTO journal_lines (id, tenant_id, journal_entry_id, account_id, line_number, description, debit, credit) VALUES (?, ?, ?, ?, ?, ?, 0, ?)`)
        .run(generateId(), tenantId, entryId, arId, lineNum++, description, totalAmount)

    }
}

export function deductStockForSO(tenantId: string, soId: string, soNumber: string) {
  const items = db.prepare('SELECT * FROM sales_order_items WHERE sales_order_id = ?').all(soId) as any[]

  // When enabled, confirming an SO is allowed to push stock negative instead of
  // throwing "Insufficient stock" and blocking confirmation.
  const setting = db.prepare('SELECT allow_negative_stock FROM company_settings WHERE tenant_id = ?').get(tenantId) as any
  const allowNegativeStock = !!setting && setting.allow_negative_stock === 1

  const deduct = db.transaction(() => {
    let totalCogsValue = 0
    // ส่วนที่ใบส่งของตัดไปแล้วต่อบรรทัด (ส่งของก่อนยืนยัน SO) — ยืนยันทีหลังตัดแค่ส่วนที่เหลือ ไม่ตัด/ไม่ลงต้นทุนซ้ำ
    const alreadyOut = lineNetMovements(tenantId, items.map(i => i.id))
    for (const item of items) {
      const stockItemId = item.stock_item_id
      if (!stockItemId) continue
      let qty = Number(item.quantity || 0)
      if (qty <= 0) continue

      // Re-read stock inside the transaction so the deduction is atomic
      const stockItem = db.prepare('SELECT * FROM stock_items WHERE id = ? AND tenant_id = ?').get(stockItemId, tenantId) as any
      if (!stockItem) continue
      if (isServiceItem(stockItem)) continue   // ค่าขนส่ง/ค่าแพ็ค ไม่มีของให้ตัด

      const soUnit = item.unit || ''
      // stock_items.quantity is always stored in base_unit — `unit` is the legacy
      // column copied over during the base/sale/display migration and can differ
      // from base_unit (23/456 items today, e.g. shrimp: unit=kg, base_unit=g).
      // Deducting against `unit` silently deducted the wrong amount (5kg sold only
      // took 5g off stock). Fall back to `unit` only when base_unit is empty.
      const stockUnit = stockItem.base_unit || stockItem.unit || ''
      if (soUnit && stockUnit && normalizeUnit(soUnit) !== normalizeUnit(stockUnit)) {
        const converted = convertQuantityBidirectional(qty, soUnit, stockUnit, tenantId, stockItemId, item.product_name)
        if (!converted) {
          // Never deduct the raw SO-unit number: for g -> kg that would take 500 kg
          // off stock for a 500 g line.
          throw new Error(`ไม่พบการแปลงหน่วย ${soUnit} → ${stockUnit} สำหรับ "${stockItem.name || stockItemId}" กรุณาตั้งค่า Unit Conversion ก่อน`)
        }
        qty = converted.converted
      }

      const prevOut = Math.max(0, alreadyOut.get(item.id)?.qty || 0)
      const deductQty = roundQty(qty - prevOut)
      if (deductQty <= 0) continue
      const lineQtyNow = Number(item.quantity) * deductQty / qty   // จำนวนในหน่วยบรรทัดที่ตัดรอบนี้

      // Open sealed packs on demand, the way delivery orders and production
      // already do. Without this, confirming an order failed with "insufficient
      // stock" while full unopened packs sat in the warehouse.
      let availableQty = stockItem.quantity
      if (availableQty < deductQty && (stockItem.sealed_qty ?? 0) > 0) {
        const unpack = autoUnpackIfNeeded(stockItem, deductQty, tenantId)
        if (unpack && unpack.unpackedPacks > 0) {
          const released = roundQty(unpack.unpackedPacks * unpack.packFactor)
          db.prepare('UPDATE stock_items SET quantity = ?, sealed_qty = ?, updated_at = ? WHERE id = ? AND tenant_id = ?')
            .run(unpack.quantity, unpack.sealed_qty, new Date().toISOString(), stockItemId, tenantId)
          // movement_unit/movement_quantity = หน่วย/จำนวนแพ็คที่ user มองเห็น ให้ตรงกับ
          // แกะแพ็คด้วยมือ (stock.routes.ts POST /:id/unpack) เพื่อ reconcile รายงานได้
          db.prepare(`INSERT INTO stock_movements (id, tenant_id, stock_item_id, type, quantity, movement_unit, movement_quantity, reference, notes, created_at, created_by)
            VALUES (?, ?, ?, 'UNPACK', ?, ?, ?, ?, ?, ?, 'system')`).run(
            generateId(), tenantId, stockItemId, released, stockItem.display_unit || null, unpack.unpackedPacks, `SO: ${soNumber}`,
            `แกะอัตโนมัติ ${unpack.unpackedPacks} ${stockItem.display_unit || ''} → +${released} ${stockUnit}`,
            new Date().toISOString())
          availableQty = unpack.quantity
        }
      }

      if (availableQty < deductQty && !allowNegativeStock) {
        // Say why the packs could not help, so the fix (set the pack rate) is
        // obvious instead of looking like a plain shortage.
        const sealed = stockItem.sealed_qty ?? 0
        const sealedNote = sealed > 0
          ? ` — มีในแพ็คอีก ${sealed} ${stockItem.display_unit || ''} แต่แกะไม่ได้ ยังไม่ได้ตั้งอัตราแปลงหน่วย ${stockItem.display_unit || ''} → ${stockUnit}`
          : ''
        throw new Error(`Insufficient stock for ${stockItem.name || stockItemId}: need ${deductQty} ${stockUnit}, have ${availableQty}${sealedNote}`)
      }

      // ขายด้วยชื่อที่ไม่ตรง SKU (ชื่อเรียกแทน เช่น "น้ำดื่มสิงห์" ของ SKU "น้ำดื่ม") → จำเป็นชื่อรอง
      // แบบเดียวกับฝั่งรับของ + จดชื่อที่ขายไว้ใน stock log (ระบบไม่รู้ว่าของที่ออกจริงยี่ห้อไหน แค่จดชื่อ)
      const lineName = String(item.product_name || '').trim()
      const soldAs = lineName && normName(lineName) !== normName(stockItem.name)
        && rememberAlias(tenantId, lineName, stockItemId, soNumber, 'system', { onlyIfAbsent: true }) ? `ขาย "${lineName}" · ` : ''

      db.prepare('UPDATE stock_items SET quantity = quantity - ?, updated_at = ? WHERE id = ? AND tenant_id = ?')
        .run(deductQty, new Date().toISOString(), stockItemId, tenantId)
      // source_line_id + movement_quantity/unit (จำนวนในหน่วยของบรรทัด) → ใบลดหนี้/ยกเลิกคืนตามตัวคูณจริงรายบรรทัดได้
      db.prepare(`INSERT INTO stock_movements (id, tenant_id, stock_item_id, type, quantity, movement_unit, movement_quantity, source_line_id, reference, notes, created_at, created_by)
        VALUES (?, ?, ?, 'OUT', ?, ?, ?, ?, ?, ?, ?, 'system')`).run(
        generateId(), tenantId, stockItemId, deductQty, soUnit || null, lineQtyNow, item.id, `SO: ${soNumber}`, `${soldAs}ขายสินค้า SO ${soNumber}${soUnit !== stockUnit ? ` (แปลง: ${roundQty(lineQtyNow)} ${soUnit} → ${deductQty} ${stockUnit})` : ''}${prevOut > 0 ? ` · ใบส่งของตัดไปก่อนแล้ว ${prevOut} ${stockUnit}` : ''}`, new Date().toISOString())

      // เก็บต้นทุนต่อหน่วยฐาน ณ วินาทีตัดสต็อกจริงไว้ที่บรรทัด SO — stock_items.unit_cost เปลี่ยนได้
      // ตลอดเวลา (รับของเข้าใหม่ราคาไม่เท่าเดิม) ถ้ารอไปอ่านตอนออกใบแจ้งหนี้ทีหลังจะได้ต้นทุนผิดตัว
      // ไม่ตรงกับของที่ถูกตัดออกจากคลังจริง ณ วินาทีนี้
      const unitCost = Number(stockItem.unit_cost || 0)
      blendIssuedUnitCost(item.id, prevOut, deductQty, unitCost)
      totalCogsValue += deductQty * unitCost
    }

    // Dr ต้นทุนขาย / Cr สต็อกสินค้า ในทรานแซกชันเดียวกับการตัดของ — กันช่วงเวลาที่สต็อกในงบสูงเกินจริง
    // ระหว่างตอนตัดของกับตอนออกใบแจ้งหนี้ (ต้นทุนอาจขยับไปแล้วตอนนั้น) · ลงเท่ามูลค่าที่ตัดจริงรอบนี้เสมอ
    // (เดิมข้ามถ้า SO_COGS ยังค้าง — ใบส่งของลงต้นทุนส่วนของมันไปก่อน แล้วยืนยัน SO ส่วนที่เหลือจะไม่มีต้นทุน
    // กันเรียกซ้ำอยู่ที่ผู้เรียก (soStockAlreadyDeducted) และของที่ออกไปแล้วถูกหักด้วย alreadyOut ข้างบน)
    postSoCogs(tenantId, soId, soNumber, totalCogsValue, `ต้นทุนขาย SO ${soNumber}`, soNumber)
  })

  deduct()
}

/**
 * ต้นทุนต่อหน่วยฐาน ณ วินาทีตัดสต็อกจริงของบรรทัด SO — ตัดหลายรอบ (ใบส่งของทยอยส่ง / ส่งก่อนแล้วยืนยันส่วนที่เหลือ)
 * ต้นทุนแต่ละรอบไม่เท่ากัน → เก็บถัวเฉลี่ยถ่วงตามจำนวนที่ออกไปแล้ว (prevQty = หน่วยฐานสุทธิก่อนรอบนี้)
 * ยกเลิก/ใบลดหนี้คืนครบด้วยต้นทุนนี้ = กลับรายการพอดีกับที่ลงไป
 */
export function blendIssuedUnitCost(soItemId: string, prevQty: number, addQty: number, cost: number) {
  const row = db.prepare('SELECT issued_unit_cost FROM sales_order_items WHERE id = ?').get(soItemId) as any
  const prevCost = Number(row?.issued_unit_cost || 0)
  const blended = prevQty > 0 ? (prevQty * prevCost + addQty * cost) / (prevQty + addQty) : cost
  db.prepare('UPDATE sales_order_items SET issued_unit_cost = ? WHERE id = ?').run(blended, soItemId)
}

/**
 * Dr ต้นทุนขาย / Cr สต็อก ของ SO — ทั้งตอนยืนยัน SO และตอนใบส่งของตัดสต็อก ลงเป็น SO_COGS อ้าง SO เดียวกัน
 * ให้ netSoCogs / ยกเลิก SO / ใบลดหนี้ เห็นต้นทุนก้อนเดียวกันหมด · ต้นทุน 0 (ยังไม่ตั้งราคาทุน) ไม่ลงอะไร
 * ponytail: ลงวันที่วันนี้เหมือนฝั่งยืนยัน SO — ระบบยังไม่มีล็อกงวดฝั่งขาย ถ้ามีเมื่อไรเช็คที่นี่ที่เดียว
 */
export function postSoCogs(tenantId: string, soId: string, soNumber: string, amount: number, description: string, sourceNumber: string) {
  if (!(amount > 0.005)) return
  postJournal({
    tenantId,
    date: new Date().toISOString().substring(0, 10),
    referenceType: 'SO_COGS',
    referenceId: soId,
    description,
    lines: [
      { code: ACC.COGS_PRODUCT, description: `ต้นทุนขาย - ${sourceNumber}`, debit: amount },
      // ตัดจาก 1107 ให้ตรงกับขาที่รับของเข้า (goodsReceipt/purchaseBilling ลง 1107)
      { code: ACC.RAW_MATERIAL, description: `ลดสต็อก - ${sourceNumber}`, credit: amount },
    ],
    createdBy: 'system',
    businessUnit: 'WHOLESALE',
    sourceNumber,
    soNumber,
  })
}

/** movement ที่เป็นของ SO นี้: ตัดตอนยืนยัน (SO: x) หรือตัดตอนส่งของ (DO: y ของ SO นี้) */
function soOutRefs(tenantId: string, soId: string, soNumber: string): string[] {
  const dos = db.prepare('SELECT do_number FROM delivery_orders WHERE sales_order_id = ? AND tenant_id = ?').all(soId, tenantId) as any[]
  return [`SO: ${soNumber}`, ...dos.map(d => `DO: ${d.do_number}`)]
}

/** คืนแล้วเท่าไร: ยกเลิก SO ครั้งก่อน (SO: x) + ใบลดหนี้รับคืนของจากใบแจ้งหนี้ของ SO นี้ (CN: z) */
function soReturnRefs(tenantId: string, soId: string, soNumber: string): string[] {
  const cns = db.prepare(`SELECT cn.cn_number FROM credit_notes cn JOIN invoices i ON i.id = cn.invoice_id AND i.tenant_id = cn.tenant_id
    WHERE i.sales_order_id = ? AND cn.tenant_id = ? AND cn.status != 'CANCELLED'`).all(soId, tenantId) as any[] // ใบที่ยกเลิกแล้ว เอาของที่รับคืนออกไปแล้ว (CN-CANCEL)
  // ใบส่งของที่ยกเลิกหลังยืนยัน (RETURN 'DO: x') ก็คือของที่คืนแล้ว — ไม่นับ = ยกเลิก SO คืนสต็อกซ้ำ
  const dos = db.prepare('SELECT do_number FROM delivery_orders WHERE sales_order_id = ? AND tenant_id = ?').all(soId, tenantId) as any[]
  return [`SO: ${soNumber}`, ...cns.map(c => `CN: ${c.cn_number}`), ...dos.map(d => `DO: ${d.do_number}`)]
}

function sumMovementsByItem(tenantId: string, type: 'OUT' | 'RETURN', refs: string[]): Map<string, number> {
  const rows = db.prepare(`SELECT stock_item_id, SUM(quantity) AS q FROM stock_movements
    WHERE tenant_id = ? AND type = ? AND reference IN (${refs.map(() => '?').join(',')}) GROUP BY stock_item_id`)
    .all(tenantId, type, ...refs) as any[]
  return new Map(rows.map(r => [r.stock_item_id, Number(r.q) || 0]))
}

/**
 * ยอดสุทธิรายบรรทัด SO จาก movement ที่ผูก source_line_id ไว้ (OUT − RETURN) — qty = หน่วยฐาน, mq = หน่วยของบรรทัด
 * movement เก่าก่อนมีคอลัมน์นี้ (source_line_id NULL) ไม่ถูกนับ ผู้เรียกต้องมีทางสำรองเอง
 */
export function lineNetMovements(tenantId: string, lineIds: string[]): Map<string, { qty: number; mq: number }> {
  if (lineIds.length === 0) return new Map()
  const rows = db.prepare(`SELECT source_line_id,
      SUM(CASE WHEN type = 'OUT' THEN quantity ELSE -quantity END) AS q,
      SUM(CASE WHEN type = 'OUT' THEN COALESCE(movement_quantity, 0) ELSE -COALESCE(movement_quantity, 0) END) AS mq
    FROM stock_movements WHERE tenant_id = ? AND type IN ('OUT', 'RETURN')
      AND source_line_id IN (${lineIds.map(() => '?').join(',')}) GROUP BY source_line_id`)
    .all(tenantId, ...lineIds) as any[]
  return new Map(rows.map(r => [r.source_line_id, { qty: Number(r.q) || 0, mq: Number(r.mq) || 0 }]))
}

/**
 * หน่วยฐานที่ตัดออกจริงต่อ 1 หน่วยของบรรทัด SO — ใบลดหนี้รับคืนบางส่วนใช้ตัวคูณเดิมตอนขาย ไม่ใช่ตัวคูณปัจจุบัน
 * (แก้ตัวคูณชื่อเรียกแทน/กฎแปลงหน่วยทีหลังแล้วของคืนไม่เพี้ยน)
 * ทางหลัก: movement ที่ผูกบรรทัดนี้ (ตัดตอนยืนยัน SO หรือตอนส่งของผ่าน DO) สุทธิหลังหักที่คืนแล้ว
 *   = หน่วยฐานสุทธิ ÷ จำนวนในหน่วยบรรทัดสุทธิ — หารด้วยจำนวนที่ออกจริง ไม่ใช่จำนวนบรรทัด (DO ส่งบางส่วนก็ถูก)
 * ทางสำรอง (movement เก่าไม่มี line id): ใช้ OUT 'SO: x' ของสินค้านั้น ได้เฉพาะเมื่อมีบรรทัดเดียวของสินค้านี้ใน SO
 * null = หาไม่ได้แน่ชัด → ผู้เรียกแปลงแบบเดิม
 */
export function issuedBasePerUnit(tenantId: string, soItemId: string): number | null {
  const tagged = lineNetMovements(tenantId, [soItemId]).get(soItemId)
  if (tagged) return tagged.qty > 0.000001 && tagged.mq > 0.000001 ? tagged.qty / tagged.mq : null // คืนครบแล้ว = แปลงแบบเดิม
  const line = db.prepare(`SELECT soi.sales_order_id, soi.stock_item_id, soi.quantity, so.so_number FROM sales_order_items soi
    JOIN sales_orders so ON so.id = soi.sales_order_id WHERE soi.id = ? AND so.tenant_id = ?`).get(soItemId, tenantId) as any
  if (!line?.stock_item_id || !(Number(line.quantity) > 0)) return null
  const siblings = db.prepare('SELECT COUNT(*) AS n FROM sales_order_items WHERE sales_order_id = ? AND stock_item_id = ?')
    .get(line.sales_order_id, line.stock_item_id) as any
  if (Number(siblings?.n) !== 1) return null // movement เก่าไม่มี line id แยกบรรทัดพี่น้องไม่ได้ — ใช้แปลงแบบเดิม
  // หักที่ยกเลิก SO คืนไปแล้ว (RETURN 'SO: x') — ยืนยัน→ยกเลิก→ยืนยันใหม่ OUT สะสม 2 รอบ ถ้าไม่หักตัวคูณจะเบิ้ล
  const ref = [`SO: ${line.so_number}`]
  const out = sumMovementsByItem(tenantId, 'OUT', ref).get(line.stock_item_id) || 0
  const net = out - (sumMovementsByItem(tenantId, 'RETURN', ref).get(line.stock_item_id) || 0)
  return net > 0.000001 ? net / Number(line.quantity) : null // คืนครบ/คืนเกิน = ไม่สอดคล้อง → แปลงแบบเดิม
}

/**
 * ต้นทุนขายของ SO ที่ยังค้างอยู่ = SO_COGS ทุกรอบ − SO_COGS_CANCEL ทุกรอบ (ยืนยัน/ยกเลิกได้หลายรอบ หลายแถวต่อ ref เดียวกัน)
 * ไม่หัก CREDIT_NOTE_COGS — ส่วนนั้นถูกหักไว้ที่ปริมาณคืนแล้ว (restoreQty ไม่รวมของที่ใบลดหนี้รับคืน)
 */
function netSoCogs(tenantId: string, soId: string): number {
  const row = db.prepare(`SELECT
      COALESCE(SUM(CASE WHEN reference_type = 'SO_COGS' THEN total_debit ELSE 0 END), 0)
      - COALESCE(SUM(CASE WHEN reference_type = 'SO_COGS_CANCEL' THEN total_debit ELSE 0 END), 0) AS net
    FROM journal_entries WHERE tenant_id = ? AND reference_id = ? AND reference_type IN ('SO_COGS', 'SO_COGS_CANCEL')`)
    .get(tenantId, soId) as any
  return Math.round((Number(row?.net) || 0) * 100) / 100
}

/** ต้นทุนขายที่ใบลดหนี้รับคืนของ SO นี้กลับไปแล้ว (CREDIT_NOTE_COGS ของ CN ที่ออกจากใบแจ้งหนี้ของ SO) */
function creditNoteCogsForSO(tenantId: string, soId: string): number {
  const row = db.prepare(`SELECT COALESCE(SUM(je.total_debit), 0) AS amt FROM journal_entries je
    JOIN credit_notes cn ON cn.id = je.reference_id AND cn.tenant_id = je.tenant_id
    JOIN invoices i ON i.id = cn.invoice_id AND i.tenant_id = cn.tenant_id
    WHERE je.tenant_id = ? AND je.reference_type = 'CREDIT_NOTE_COGS' AND i.sales_order_id = ? AND cn.status != 'CANCELLED'`).get(tenantId, soId) as any
  return Math.round((Number(row?.amt) || 0) * 100) / 100
}

/**
 * กลับรายการต้นทุนขายเฉพาะส่วนที่ยกเลิกแล้วคืนเข้าสต็อกจริง (restoreQty × ต้นทุน ณ ตอนขาย) — ไม่ mirror SO_COGS ทั้งก้อน
 * เพราะส่วนที่ใบลดหนี้รับคืนไปก่อนแล้วถูกกลับด้วย CREDIT_NOTE_COGS ไปแล้ว กลับซ้ำ = สต็อกในงบสูงกว่าสต็อกจริง
 * ไม่เคยลง SO_COGS (ตัดผ่านใบส่งของ/เอกสารเก่า) หรือกลับครบแล้ว (ยกเลิกซ้ำ) → ยอดค้างเป็นศูนย์ ไม่ทำอะไร
 */
export function reverseSoCogsForRestored(tenantId: string, soId: string, soNumber: string, restoreCost: number) {
  const amount = Math.min(restoreCost, netSoCogs(tenantId, soId)) // ไม่กลับเกินยอดที่ยังค้างอยู่
  if (amount <= 0.005) return
  postJournal({
    tenantId,
    date: new Date().toISOString().substring(0, 10),
    referenceType: 'SO_COGS_CANCEL',
    referenceId: soId,
    description: `กลับรายการต้นทุนขาย (ยกเลิก SO) - ${soNumber}`,
    lines: [
      { code: ACC.RAW_MATERIAL, description: `คืนสต็อก (ยกเลิก SO) - ${soNumber}`, debit: amount },
      { code: ACC.COGS_PRODUCT, description: `กลับรายการต้นทุนขาย - ${soNumber}`, credit: amount },
    ],
    createdBy: 'system',
    businessUnit: 'WHOLESALE',
    sourceNumber: soNumber,
    soNumber,
  })
}

/**
 * ยกเลิก SO → คืนสต็อกตาม movement OUT ที่บันทึกไว้จริง (หน่วยฐานที่ตัดไปจริง) ไม่ใช่แปลงใหม่ด้วยตัวคูณปัจจุบัน
 * — แก้ตัวคูณชื่อเรียกแทน (แพ็คสิงห์ 15 → 12) หรือลบชื่อเรียกแทนระหว่างทาง ของต้องกลับเท่าที่ออกไป
 * หักที่คืนไปแล้ว (ยกเลิกซ้ำ / ใบลดหนี้รับคืน) → ไม่คืนซ้ำไม่คืนเกิน · ส่งของบางส่วนผ่าน DO = คืนเท่าที่ DO ตัดจริง
 * เอกสารเก่าที่ไม่มี movement OUT เลย → แปลงหน่วยแบบเดิมทีละบรรทัด
 */
export function restoreStockForSO(tenantId: string, soId: string, soNumber: string) {
  const items = db.prepare('SELECT * FROM sales_order_items WHERE sales_order_id = ?').all(soId) as any[]
  // ยกเลิก SO = เลิกจองด้วยเสมอ (Sales Phase 2: ยืนยัน SO จองสต็อกไม่ได้ตัด)
  db.prepare('UPDATE sales_order_items SET reserved_qty = 0 WHERE sales_order_id = ? AND tenant_id = ?').run(soId, tenantId)
  // SO ใหม่ (ไม่ legacy) ที่ยังไม่มี OUT เลย = ไม่เคยตัดสต็อก → ไม่มีอะไรให้คืน · ห้ามตกไปแตกแบบ "เอกสารเก่า" ด้านล่างที่เติมสต็อกให้ทุกบรรทัด
  const soRow = db.prepare('SELECT legacy_stock_deducted FROM sales_orders WHERE id = ? AND tenant_id = ?').get(soId, tenantId) as any
  if (soRow && !soRow.legacy_stock_deducted && !soHasOut(tenantId, soId, soNumber)) return

  const insertReturn = db.prepare(`INSERT INTO stock_movements (id, tenant_id, stock_item_id, type, quantity, movement_unit, movement_quantity, source_line_id, reference, notes, created_at, created_by)
    VALUES (?, ?, ?, 'RETURN', ?, ?, ?, ?, ?, ?, ?, 'system')`)

  const restore = db.transaction(() => {
    const now = new Date().toISOString()
    const returnedByItem = sumMovementsByItem(tenantId, 'RETURN', soReturnRefs(tenantId, soId, soNumber))
    const outByItem = sumMovementsByItem(tenantId, 'OUT', soOutRefs(tenantId, soId, soNumber))
    if (outByItem.size > 0) {
      const lineNet = lineNetMovements(tenantId, items.map(i => i.id))
      let restoreCost = 0
      for (const [stockItemId, out] of outByItem) {
        const restoreQty = roundQty(out - (returnedByItem.get(stockItemId) || 0))
        if (restoreQty <= 0) continue
        const stockItem = db.prepare('SELECT base_unit, unit FROM stock_items WHERE id = ? AND tenant_id = ?').get(stockItemId, tenantId) as any
        if (!stockItem) continue
        const baseUnit = stockItem.base_unit || stockItem.unit || ''
        const note = `ยกเลิก SO ${soNumber} - คืนสต็อกตามที่ตัดไปจริง`
        // แตกคืนรายบรรทัดตาม movement ที่ผูกบรรทัดไว้ (ต้นทุนตามบรรทัด + ใบลดหนี้ทีหลังหาตัวคูณรายบรรทัดได้)
        // ส่วนที่เหลือ = movement เก่าไม่มี line id → คืนเป็นแถวรวมของสินค้าแบบเดิม
        let left = restoreQty
        const lines = items.filter(i => i.stock_item_id === stockItemId)
        for (const line of lines) {
          const n = lineNet.get(line.id)
          if (!n || n.qty <= 0 || left <= 0) continue
          const q = roundQty(Math.min(n.qty, left))
          insertReturn.run(generateId(), tenantId, stockItemId, q, line.unit || null, n.mq * q / n.qty, line.id, `SO: ${soNumber}`, `${note} ${q} ${baseUnit}`, now)
          restoreCost += q * Number(line.issued_unit_cost || 0)
          left = roundQty(left - q)
        }
        if (left > 0) {
          insertReturn.run(generateId(), tenantId, stockItemId, left, null, null, null, `SO: ${soNumber}`, `${note} ${left} ${baseUnit}`, now)
          restoreCost += left * Number(lines.find(l => l.issued_unit_cost != null)?.issued_unit_cost || 0)
        }
        db.prepare('UPDATE stock_items SET quantity = quantity + ?, updated_at = ? WHERE id = ? AND tenant_id = ?')
          .run(restoreQty, now, stockItemId, tenantId)
      }
      reverseSoCogsForRestored(tenantId, soId, soNumber, restoreCost)
      return
    }

    // เอกสารเก่า (ไม่มี movement OUT ให้อ้างอิง) — แปลงหน่วยใหม่ทีละบรรทัดแบบเดิม
    // แต่หักที่ใบลดหนี้/ยกเลิกครั้งก่อนคืนไปแล้ว (RETURN ของ SO นี้) ไม่งั้นของที่ CN รับคืนแล้วถูกคืนซ้ำ
    const returnedLeft = new Map(returnedByItem)
    for (const item of items) {
      const stockItemId = item.stock_item_id
      if (!stockItemId) continue
      let qty = Number(item.quantity || 0)
      if (qty <= 0) continue

      // Re-read stock inside the transaction so the restoration is atomic
      const stockItem = db.prepare('SELECT * FROM stock_items WHERE id = ? AND tenant_id = ?').get(stockItemId, tenantId) as any
      if (!stockItem) continue
      if (isServiceItem(stockItem)) continue   // ค่าขนส่ง/ค่าแพ็ค ไม่มีของให้ตัด

      const soUnit = item.unit || ''
      // Must mirror deductStockForSO's target-unit choice exactly (base_unit first,
      // `unit` fallback) — otherwise a confirm-then-cancel round trip restores stock
      // in a different unit than it was deducted in and the quantity doesn't match.
      const stockUnit = stockItem.base_unit || stockItem.unit || ''
      if (soUnit && stockUnit && normalizeUnit(soUnit) !== normalizeUnit(stockUnit)) {
        const converted = convertQuantityBidirectional(qty, soUnit, stockUnit, tenantId, stockItemId, item.product_name)
        if (!converted) {
          throw new Error(`ไม่พบการแปลงหน่วย ${soUnit} → ${stockUnit} สำหรับ "${stockItem.name || stockItemId}" จึงคืนสต็อกไม่ได้ กรุณาตั้งค่า Unit Conversion กลับคืนก่อน`)
        }
        qty = converted.converted
      }

      // Mirror deductStockForSO's rounding so the restored quantity exactly
      // matches what was originally deducted for this line.
      const lineQty = roundQty(qty)
      const already = Math.min(lineQty, returnedLeft.get(stockItemId) || 0)
      returnedLeft.set(stockItemId, roundQty((returnedLeft.get(stockItemId) || 0) - already))
      const restoreQty = roundQty(lineQty - already)
      if (restoreQty <= 0) continue

      db.prepare('UPDATE stock_items SET quantity = quantity + ?, updated_at = ? WHERE id = ? AND tenant_id = ?')
        .run(restoreQty, now, stockItemId, tenantId)
      insertReturn.run(generateId(), tenantId, stockItemId, restoreQty, soUnit || null, Number(item.quantity) * restoreQty / lineQty, item.id,
        `SO: ${soNumber}`, `ยกเลิก SO ${soNumber} - คืนสต็อก${soUnit !== stockUnit ? ` (แปลง: ${item.quantity} ${soUnit} → ${lineQty} ${stockUnit})` : ''}${already > 0 ? ` หักที่คืนไปแล้ว ${already}` : ''}`, now)
    }

    // กลับรายการต้นทุนขายที่ deductStockForSO ลงไว้ (ถ้ามี) เท่าที่ยังค้างจริง = SO_COGS สุทธิ − ที่ใบลดหนี้กลับไปแล้ว
    // (CREDIT_NOTE_COGS) — เดิม mirror SO_COGS ทั้งก้อน ส่วนที่ CN กลับไปแล้วถูกกลับซ้ำ สต็อกในงบสูงกว่าจริง
    // ไม่เคยลง SO_COGS / กลับครบแล้ว → ยอดค้างเป็นศูนย์ ไม่ทำอะไร
    reverseSoCogsForRestored(tenantId, soId, soNumber, netSoCogs(tenantId, soId) - creditNoteCogsForSO(tenantId, soId))
  })

  restore()
}

// Reverses the sales journal originally posted by createSalesJournal() for an
// INVOICE (Dr AR/COGS, Cr Revenue/VAT/Inventory) by inserting a mirror-image
// journal entry with every line's debit/credit swapped, and applying the same
// swap to account_balances so the net effect nets to zero.
//
// Idempotent: if no original 'INVOICE' journal exists (invoice was never
// posted, e.g. cancelled while still DRAFT) this is a no-op. If a reversal
// (reference_type = 'INVOICE_CANCEL') already exists for this invoice, this
// is also a no-op — guards against double-reversal on repeated cancel calls.
export function reverseSalesJournal(tenantId: string, invoiceId: string, invoiceNumber: string, soNumber?: string): boolean {
  try {
    const original = db.prepare(
      "SELECT * FROM journal_entries WHERE tenant_id = ? AND reference_type = 'INVOICE' AND reference_id = ?"
    ).get(tenantId, invoiceId) as any
    if (!original) return false // nothing was ever posted for this invoice — nothing to reverse

    const alreadyReversed = db.prepare(
      "SELECT id FROM journal_entries WHERE tenant_id = ? AND reference_type = 'INVOICE_CANCEL' AND reference_id = ?"
    ).get(tenantId, invoiceId)
    if (alreadyReversed) return false // already reversed — guard against double reversal

    const originalLines = db.prepare('SELECT * FROM journal_lines WHERE journal_entry_id = ? AND tenant_id = ?').all(original.id, tenantId) as any[]
    if (originalLines.length === 0) return false

    const now = new Date().toISOString()
    const dateStr = now.split('T')[0]
    const yr = new Date().getFullYear()
    const jvNumber = formatDocumentNumber('JV', tenantId, 'JOURNAL', yr, 5, dateStr)
    const entryId = generateId()

    const tx = db.transaction(() => {
      db.prepare(`INSERT INTO journal_entries (id, tenant_id, entry_number, date, reference_type, reference_id, source_number, so_number, description, total_debit, total_credit, is_auto_generated, is_posted, created_by, created_at, updated_at, business_unit)
        VALUES (?, ?, ?, ?, 'INVOICE_CANCEL', ?, ?, ?, ?, ?, ?, 1, 1, 'system', ?, ?, ?)`)
        .run(entryId, tenantId, jvNumber, dateStr, invoiceId, original.source_number || invoiceNumber || null, original.so_number || soNumber || null,
          `กลับรายการ (ยกเลิกใบแจ้งหนี้) - ${invoiceNumber}`, original.total_credit, original.total_debit, now, now, original.business_unit || 'WHOLESALE')

      for (const line of originalLines) {
        db.prepare(`INSERT INTO journal_lines (id, tenant_id, journal_entry_id, account_id, line_number, description, debit, credit)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(generateId(), tenantId, entryId, line.account_id, line.line_number, `กลับรายการ: ${line.description || ''}`, line.credit || 0, line.debit || 0)
      }
    })
    tx()
    return true
  } catch (err) {
    console.error('\u26a0\ufe0f reverseSalesJournal error:', err)
    return false
  }
}

// Generic reversal for any sales-side journal (e.g. RECEIPT). Mirrors
// reverseSalesJournal but parameterised on the reference_type so it can back
// out receipt (customer payment) postings too. Idempotent; updates account_balances.
export function reverseSalesJournalByRef(tenantId: string, originalRefType: string, cancelRefType: string, refId: string, description: string): boolean {
  try {
    const original = db.prepare(
      "SELECT * FROM journal_entries WHERE tenant_id = ? AND reference_type = ? AND reference_id = ?"
    ).get(tenantId, originalRefType, refId) as any
    if (!original) return false
    const alreadyReversed = db.prepare(
      "SELECT id FROM journal_entries WHERE tenant_id = ? AND reference_type = ? AND reference_id = ?"
    ).get(tenantId, cancelRefType, refId)
    if (alreadyReversed) return false
    const originalLines = db.prepare('SELECT * FROM journal_lines WHERE journal_entry_id = ? AND tenant_id = ?').all(original.id, tenantId) as any[]
    if (originalLines.length === 0) return false

    const now = new Date().toISOString()
    const dateStr = now.split('T')[0]
    const yr = new Date().getFullYear()
    const jvNumber = formatDocumentNumber('JV', tenantId, 'JOURNAL', yr, 5, dateStr)
    const entryId = generateId()

    db.prepare(`INSERT INTO journal_entries (id, tenant_id, entry_number, date, reference_type, reference_id, source_number, so_number, description, total_debit, total_credit, is_auto_generated, is_posted, created_by, created_at, updated_at, business_unit)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1, 'system', ?, ?, ?)`)
      .run(entryId, tenantId, jvNumber, dateStr, cancelRefType, refId, original.source_number || null, original.so_number || null,
        description, original.total_credit, original.total_debit, now, now, original.business_unit || 'WHOLESALE')

    for (const line of originalLines) {
      db.prepare(`INSERT INTO journal_lines (id, tenant_id, journal_entry_id, account_id, line_number, description, debit, credit)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(generateId(), tenantId, entryId, line.account_id, line.line_number, `กลับรายการ: ${line.description || ''}`, line.credit || 0, line.debit || 0)
    }
    return true
  } catch (err) {
    console.error('reverseSalesJournalByRef error:', err)
    return false
  }
}

// Voids a receipt (customer payment): reverses its RECEIPT journal, restores the
// invoice paid/balance/status and the SO payment_status, then deletes the receipt.
// Caller must wrap in a db.transaction.
export function voidReceipt(tenantId: string, receipt: any): void {
  reverseSalesJournalByRef(tenantId, 'PAYMENT', 'PAYMENT_CANCEL', receipt.id, `กลับรายการรับชำระ ${receipt.receipt_number}`)
  const now = new Date().toISOString()
  const invoice = db.prepare('SELECT * FROM invoices WHERE id = ? AND tenant_id = ?').get(receipt.invoice_id, tenantId) as any
  if (invoice) {
    const newPaid = Math.max(0, Math.round(((invoice.paid_amount || 0) - receipt.amount) * 100) / 100)
    // คืนยอดเข้า balance เดิม (ไม่ใช่ total − paid) เพื่อไม่ลบล้างยอดใบลดหนี้ที่หักไปแล้ว
    const newBalance = Math.min(invoice.total_amount, Math.round(((invoice.balance_amount || 0) + receipt.amount) * 100) / 100)
    const paymentStatus = newPaid <= 0 ? 'UNPAID' : 'PARTIAL'
    const newStatus = invoice.status === 'CANCELLED' ? 'CANCELLED' : (newPaid <= 0 ? 'ISSUED' : 'PARTIAL')
    db.prepare('UPDATE invoices SET paid_amount = ?, balance_amount = ?, payment_status = ?, status = ?, updated_at = ? WHERE id = ? AND tenant_id = ?')
      .run(newPaid, newBalance, paymentStatus, newStatus, now, invoice.id, tenantId)
    if (invoice.sales_order_id) {
      db.prepare("UPDATE sales_orders SET payment_status = ?, updated_at = ? WHERE id = ? AND tenant_id = ?")
        .run(paymentStatus, now, invoice.sales_order_id, tenantId)
    }
  }
  db.prepare('DELETE FROM receipts WHERE id = ? AND tenant_id = ?').run(receipt.id, tenantId)
}

export { isValidImageFile, sanitizeFilename }

/**
 * สต็อกของคำสั่งขายใบนี้ถูกตัดไปแล้วหรือยัง
 *
 * ดูจากหลักฐานจริงคือ stock_movements ที่ deductStockForSO เขียนไว้ ไม่ใช่เดาจาก
 * สถานะของ SO — สถานะถูกแก้มือได้หลายทาง (เช่น POST /delivery-orders ดัน SO เป็น
 * PARTIAL ทั้งที่ยังไม่เคยยืนยัน) แต่รายการเคลื่อนไหวโกหกไม่ได้
 */
/**
 * สถานะที่ "ผ่าน deductStockForSO() มาแล้ว" — ใช้ตัดสินว่าตอนยกเลิกต้องคืนสต็อกไหม
 * อยู่ที่นี่ที่เดียวเพราะทั้ง REST (routes/sales/salesOrders.ts) และ MCP (mcp/tools/sales.ts)
 * ต้องใช้ลิสต์เดียวกัน — เคยเป็นสำเนา 2 ชุด ซึ่งคือต้นเหตุของบั๊ก REST/MCP ไม่เท่ากันทั้งชุด
 */
export const STOCK_DEDUCTED_STATUSES = ['CONFIRMED', 'PROCESSING', 'READY', 'DELIVERED', 'PARTIAL', 'COMPLETED']

// นับสุทธิ OUT − RETURN ของ 'SO: x' — ยกเลิก SO แล้วคืนสต็อก (RETURN) ต้องไม่ถือว่ายัง "ตัดอยู่"
// ไม่งั้นใบส่งของของ SO ที่ยกเลิกแล้วกด DELIVERED จะไม่ตัดสต็อกแต่ดัน delivered_qty
export function soStockAlreadyDeducted(tenantId: string, soNumber: string): boolean {
  const r = db.prepare(`SELECT COALESCE(SUM(CASE WHEN type = 'OUT' THEN quantity WHEN type = 'RETURN' THEN -quantity ELSE 0 END), 0) AS net
    FROM stock_movements WHERE tenant_id = ? AND type IN ('OUT', 'RETURN') AND reference = ?`)
    .get(tenantId, `SO: ${soNumber}`) as any
  return Number(r?.net) > 0.0001
}

/** SO นี้เคยมี OUT จริงไหม (ตอนยืนยัน SO หรือผ่านใบส่งของ) — ใช้ตอนยกเลิก SO ที่สถานะไม่อยู่ใน STOCK_DEDUCTED_STATUSES (เช่น DRAFT ที่ส่งของไปแล้ว) */
export function soHasOut(tenantId: string, soId: string, soNumber: string): boolean {
  const refs = soOutRefs(tenantId, soId, soNumber)
  return !!db.prepare(`SELECT 1 FROM stock_movements WHERE tenant_id = ? AND type = 'OUT'
    AND reference IN (${refs.map(() => '?').join(',')}) LIMIT 1`).get(tenantId, ...refs)
}

/**
 * ออกใบส่งของจากคำสั่งขาย — ได้หลายใบต่อ SO (ส่งทยอย): เอาเฉพาะของที่ยังไม่ได้ส่งและยังไม่ถูกใบส่งของอื่นที่ยังเปิดอยู่จองไว้
 * remaining = quantity − delivered_qty − จำนวนในใบส่งของสถานะ DRAFT/READY/SHIPPED (กันใบร่างหลายใบรวมกันเกินจำนวนสั่ง)
 *
 * ไม่แตะสต็อก/ไม่ลงบัญชีเลย — ตัดสต็อก ต้นทุน ออกใบแจ้งหนี้ ทำตอนยืนยันใบส่งของ (DELIVERED) · สต็อกถูกจองที่ SO แล้ว
 * ตั้งสถานะเริ่มต้นเป็น SHIPPED (ไม่ใช่ DELIVERED) ให้หน้างานกดยืนยันเอง
 *
 * opts.items = ระบุจำนวนรายบรรทัด (salesOrderItemId + quantity) — เกินค้างส่ง → SalesPhase2Error 400 EXCEEDS_REMAINING_QTY,
 * ส่ง [] → 400 EMPTY_DO_LINES · ไม่ระบุ = ทุกบรรทัดเท่าที่ค้าง · คืน null เมื่อไม่มีของค้างให้ออก (เรียกซ้ำได้ปลอดภัย)
 */
export function createDeliveryOrderForSO(
  tenantId: string,
  soId: string,
  opts: {
    createdBy?: string | null; status?: string; notes?: string; deliveryDate?: string; shippingAddress?: string
    driverName?: string; vehiclePlate?: string; items?: Array<{ salesOrderItemId: string; quantity: number }>
  } = {}
): { id: string; doNumber: string; do_number: string } | null {
  const so = db.prepare('SELECT * FROM sales_orders WHERE id = ? AND tenant_id = ?').get(soId, tenantId) as any
  if (!so) return null

  const open = db.prepare(`SELECT doi.sales_order_item_id AS id, SUM(doi.quantity) AS q FROM delivery_order_items doi
    JOIN delivery_orders d ON d.id = doi.delivery_order_id AND d.tenant_id = doi.tenant_id
    WHERE d.tenant_id = ? AND d.sales_order_id = ? AND d.status IN ('DRAFT', 'READY', 'SHIPPED') GROUP BY doi.sales_order_item_id`)
    .all(tenantId, soId) as any[]
  const openByLine = new Map(open.map(o => [o.id, Number(o.q) || 0]))
  const lines = (db.prepare('SELECT * FROM sales_order_items WHERE sales_order_id = ? AND tenant_id = ?').all(soId, tenantId) as any[])
    .map(i => ({ ...i, remaining: roundQty(Number(i.quantity || 0) - Number(i.delivered_qty || 0) - (openByLine.get(i.id) || 0)) }))

  let items: Array<{ line: any; qty: number }>
  if (opts.items) {
    if (opts.items.length === 0) throw new SalesPhase2Error(400, 'EMPTY_DO_LINES', 'กรุณาระบุจำนวนสินค้าที่ต้องการส่งอย่างน้อย 1 รายการ')
    items = opts.items.filter(i => Number(i.quantity) > 0).map(i => {
      const line = lines.find(l => l.id === i.salesOrderItemId)
      if (!line) throw new SalesPhase2Error(400, 'INVALID_SO_ITEM', 'พบรายการที่ไม่ได้อยู่ในคำสั่งขายนี้')
      const qty = roundQty(Number(i.quantity))
      if (qty > line.remaining + 1e-6) {
        throw new SalesPhase2Error(400, 'EXCEEDS_REMAINING_QTY', `จำนวนส่งเกินจำนวนค้างส่งของรายการ ${line.product_name || ''} (ค้างส่ง ${Math.max(0, line.remaining)} ${line.unit || ''})`)
      }
      return { line, qty }
    })
    if (items.length === 0) throw new SalesPhase2Error(400, 'EMPTY_DO_LINES', 'กรุณาระบุจำนวนสินค้าที่ต้องการส่งอย่างน้อย 1 รายการ')
  } else {
    items = lines.filter(l => l.remaining > 0).map(l => ({ line: l, qty: l.remaining }))
    if (items.length === 0) return null
  }

  // sales_orders ไม่มีที่อยู่จัดส่งของตัวเอง ใช้ที่อยู่ลูกค้าเป็นค่าเริ่มต้นให้แก้ทีหลังได้
  const cust = db.prepare('SELECT address FROM customers WHERE id = ? AND tenant_id = ?').get(so.customer_id, tenantId) as any

  const id = generateId()
  const now = new Date().toISOString()
  let doNumber = ''

  db.transaction(() => {
    // ออกเลขในทรานแซกชันเดียวกับการ insert — ถ้า insert ล้มเหลว ตัวนับต้องย้อนกลับไปด้วย
    // ไม่ใช่เสียเลขไปเปล่าๆ (ponytail ของเดิม: ออกเลขไว้ก่อนนอกทรานแซกชัน)
    const deliveryDate = opts.deliveryDate || so.delivery_date || now
    doNumber = formatDocumentNumber('DO', tenantId, 'DELIVERY_ORDER', new Date().getFullYear(), 5, deliveryDate)
    db.prepare(`
      INSERT INTO delivery_orders (id, tenant_id, do_number, sales_order_id, customer_id, delivery_date,
        delivery_address, driver_name, vehicle_plate, status, notes, created_by, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(id, tenantId, doNumber, soId, so.customer_id, deliveryDate,
      opts.shippingAddress || cust?.address || '', opts.driverName || '', opts.vehiclePlate || '', opts.status || 'SHIPPED',
      opts.notes || '', opts.createdBy || 'system', now, now)

    const insertItem = db.prepare(`
      INSERT INTO delivery_order_items (id, tenant_id, delivery_order_id, sales_order_item_id, product_id, quantity, unit_price, discount_percent, notes)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, '')
    `)
    for (const { line, qty } of items) {
      // product_id ว่างได้ ตัวสินค้าจริงตามไปจาก sales_order_item_id -> stock_item_id
      insertItem.run(generateId(), tenantId, id, line.id, line.product_id || null, qty, Number(line.unit_price || 0), Number(line.discount_percent || 0))
    }
  })()

  return { id, doNumber, do_number: doNumber }
}
