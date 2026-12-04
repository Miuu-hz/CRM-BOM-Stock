import { Router, Request, Response } from 'express'
import db from '../../db/sqlite'
import { isVatRegistered, rememberContactVatMode } from '../../services/accounting.service'
import { generateId, formatDocumentNumber, parseDueDate, DueDateError } from '../../utils/id'
import { requireRole } from '../../middleware/auth.middleware'
import { convertQuantityBidirectional, normalizeUnit, getUnitDisplayName } from '../../services/unitConversion.service'
import { isServiceItem, serviceSql } from '../../services/stockItem.service'
import { createDeliveryOrderForSO, soStockAlreadyDeducted, findNonSellableLine, findUnconvertibleLine, unconvertibleUnitMessage, findUnknownProductId, UNKNOWN_PRODUCT_MESSAGE, notSellableMessage } from './shared'
import { gateOrCreate, recordAutoAction, findPendingRequest, CreateRequestArgs } from '../../services/approvalGate.service'
import { gateSalesCancel, pendingCancelBody, assertSalesOrderCancellable, cancelSalesOrderNow, SalesCancelError } from '../../services/salesCancel.service'
import { calcVat } from '../../utils/vat'
import { findActiveInvoiceForSO } from '../../services/salesBilling.service'
import { confirmDeliveryOrder } from '../../services/deliveryBilling.service'
import { resolveVatInclusive, vatRateError } from '../../utils/vatSettings'
import { planSalesOrderProduction, produceForSalesOrder } from '../../services/salesOrderProduction.service'
import { confirmAndReserveSalesOrder, computeDraftInvoicePreview } from '../../services/stockReservation.service'
import { submitConfirmedSOEdit, getSalesOrderEditLogs } from '../../services/salesOrderEdit.service'
import { getAdvanceSummaryForSO, settleExcessAdvanceForSO } from '../../services/advancePayment.service'
import { SalesPhase2Error, type ShortfallSummaryItem } from '../../types/salesPhase2'
import { WorkOrderTransitionError } from '../../services/workOrderTransition.service'
import { userCan } from '../../services/rbac.service'
import { WO_PRIVILEGED_ROLES } from '../../services/stockMovement.service'

const router = Router()

function parseCustomerPoNumber(raw: unknown): { value: string | null } | { error: string } {
  if (raw === undefined || raw === null) return { value: null }
  const trimmed = String(raw).trim()
  if (!trimmed) return { value: null }
  if (trimmed.length > 50) return { error: 'เลขที่ PO ลูกค้าต้องไม่เกิน 50 ตัวอักษร' }
  return { value: trimmed }
}

/** SalesPhase2Error → JSON ตามสัญญา (status + code + message ไทย) · อย่างอื่นปล่อยให้ catch เดิมตอบ 500 */
function sendPhase2Error(res: Response, e: unknown): boolean {
  if (!(e instanceof SalesPhase2Error)) return false
  res.status(e.status).json({ success: false, code: e.code, message: e.message, ...(e.details ? { details: e.details } : {}) })
  return true
}

// GET all sales orders
router.get('/', async (req: Request, res: Response) => {
  try {
    const tenantId = req.user!.tenantId
    
    const salesOrders = db.prepare(`
      SELECT so.*, c.name as customer_name, c.code as customer_code,
        q.quotation_number,
        (SELECT COUNT(*) FROM sales_order_items WHERE sales_order_id = so.id AND tenant_id = so.tenant_id) as item_count,
        (SELECT SUM(quantity - delivered_qty) FROM sales_order_items WHERE sales_order_id = so.id AND tenant_id = so.tenant_id AND quantity > delivered_qty) as pending_qty
      FROM sales_orders so
      LEFT JOIN customers c ON so.customer_id = c.id AND c.tenant_id = so.tenant_id
      LEFT JOIN quotations q ON so.quotation_id = q.id AND q.tenant_id = so.tenant_id
      WHERE so.tenant_id = ?
      ORDER BY so.created_at DESC
    `).all(tenantId)

    res.json({ success: true, data: salesOrders })
  } catch (error) {
    console.error('Get sales orders error:', error)
    res.status(500).json({ success: false, message: 'Failed to fetch sales orders' })
  }
})

// GET single sales order
router.get('/:id', async (req: Request, res: Response) => {
  try {
    const tenantId = req.user!.tenantId
    
    const salesOrder = db.prepare(`
      SELECT so.*, c.name as customer_name, c.code as customer_code, c.tax_id as customer_tax_id, c.address as customer_address, c.email as customer_email, c.phone as customer_phone,
        q.quotation_number
      FROM sales_orders so
      LEFT JOIN customers c ON so.customer_id = c.id AND c.tenant_id = so.tenant_id
      LEFT JOIN quotations q ON so.quotation_id = q.id AND q.tenant_id = so.tenant_id
      WHERE so.id = ? AND so.tenant_id = ?
    `).get(req.params.id, tenantId)

    if (!salesOrder) {
      return res.status(404).json({ success: false, message: 'Sales order not found' })
    }

    const items = db.prepare(`
      SELECT soi.*,
        COALESCE(soi.product_name, si.name) as product_name,
        COALESCE(si.sku, si.name) as product_code,
        CASE WHEN ${serviceSql('si.category')} THEN NULL ELSE si.quantity END as stock_qty  -- บริการไม่มีสต็อก → หน้ายืนยันไม่ขึ้น "ของหมด"
      FROM sales_order_items soi
      LEFT JOIN stock_items si ON soi.stock_item_id = si.id AND si.tenant_id = soi.tenant_id
      WHERE soi.sales_order_id = ? AND soi.tenant_id = ?
    `).all(req.params.id, tenantId)

    const workOrders = db.prepare(`
      SELECT id, wo_number, status, quantity, product_name, completed_date
      FROM work_orders
      WHERE sales_order_id = ? AND tenant_id = ?
      ORDER BY created_at ASC
    `).all(req.params.id, tenantId)

    res.json({ success: true, data: { ...salesOrder, items, work_orders: workOrders } })
  } catch (error) {
    console.error('Get sales order error:', error)
    res.status(500).json({ success: false, message: 'Failed to fetch sales order' })
  }
})

// POST create sales order from quotation
router.post('/', async (req: Request, res: Response) => {
  try {
    const tenantId = req.user!.tenantId
    const { quotationId, customerId, deliveryDate, dueDate, customerPoNumber, notes, items, taxRate, discountAmount } = req.body
    
    if (!customerId) {
      return res.status(400).json({ success: false, message: 'Customer is required' })
    }

    const parsedPo = parseCustomerPoNumber(customerPoNumber)
    if ('error' in parsedPo) {
      return res.status(400).json({ success: false, message: parsedPo.error })
    }

    // ตรวจวันครบกำหนดชำระก่อนออกเลขเอกสาร
    const parsedDueDate = parseDueDate(dueDate)

    const cust = db.prepare('SELECT id FROM customers WHERE id = ? AND tenant_id = ?').get(customerId, tenantId)
    if (!cust) {
      return res.status(400).json({ success: false, message: 'ไม่พบข้อมูลลูกค้าในกิจการนี้' })
    }

    // ตรวจสอบความถูกต้องของรายการ ราคา และส่วนลด
    if (items && items.length > 0) {
      const invalid = items.some((item: any) =>
        !(Number(item.quantity) > 0) ||
        Number(item.unitPrice) < 0 ||
        Number(item.discountPercent || 0) < 0 ||
        Number(item.discountPercent || 0) > 100
      )
      if (invalid || Number(discountAmount || 0) < 0 || Number(req.body.extraChargeAmount || 0) < 0) {
        return res.status(400).json({ success: false, message: 'จำนวนต้องมากกว่า 0 และราคา/ส่วนลดต้องไม่ติดลบ (ส่วนลด % ไม่เกิน 100)' })
      }
    } else if (Number(discountAmount || 0) < 0 || Number(req.body.extraChargeAmount || 0) < 0) {
      return res.status(400).json({ success: false, message: 'จำนวนต้องมากกว่า 0 และราคา/ส่วนลดต้องไม่ติดลบ (ส่วนลด % ไม่เกิน 100)' })
    }

    let sourceQuotation: { id: string; vat_inclusive: number | null; due_date: string | null } | undefined
    if (quotationId) {
      sourceQuotation = db.prepare('SELECT id, vat_inclusive, due_date FROM quotations WHERE id = ? AND tenant_id = ?').get(quotationId, tenantId) as any
      if (!sourceQuotation) {
        return res.status(400).json({ success: false, message: 'ใบเสนอราคาไม่ถูกต้องหรือไม่ได้อยู่ในกิจการนี้' })
      }
      const dupSo = db.prepare("SELECT so_number FROM sales_orders WHERE quotation_id = ? AND tenant_id = ? AND status != 'CANCELLED' LIMIT 1")
        .get(quotationId, tenantId) as { so_number: string } | undefined
      if (dupSo) {
        return res.status(409).json({ success: false, message: `ใบเสนอราคานี้ถูกแปลงเป็นใบสั่งขาย ${dupSo.so_number} แล้ว` })
      }
    }

    const vatErr = vatRateError(tenantId, taxRate)
    if (vatErr) {
      return res.status(400).json({ success: false, message: vatErr })
    }

    // ยังไม่จด VAT = ห้ามเก็บ VAT จากลูกค้า (ม.85) · เช็คก่อนออกเลขเอกสาร ไม่งั้นโดนปฏิเสธแล้วเลขที่จองไว้หาย
    if ((Number(taxRate) || 0) > 0 && !isVatRegistered(tenantId)) {
      return res.status(400).json({ success: false, code: 'VAT_NOT_REGISTERED', message: 'กิจการยังไม่จดทะเบียน VAT — ขายแบบมี VAT ไม่ได้ (เปลี่ยนได้ที่ ตั้งค่า > ข้อมูลบริษัท)' })
    }

    // ขายวัตถุดิบไม่ได้ทุกช่องทาง (เจ้าของยืนยัน 2026-10-04) — เช็คก่อนออกเลขเอกสารเสมอ
    if (findUnknownProductId(tenantId, (items || []).map((i: any) => i.productId))) {
      return res.status(400).json({ success: false, code: 'PRODUCT_NOT_FOUND', message: UNKNOWN_PRODUCT_MESSAGE })
    }
    const badLine = findNonSellableLine(tenantId, (items || []).map((i: any) => i.productId))
    if (badLine) {
      return res.status(400).json({ success: false, code: 'ITEM_NOT_SELLABLE', message: notSellableMessage(badLine.name, badLine.category) })
    }
    const badUnit = findUnconvertibleLine(tenantId, (items || []).map((i: any) => ({ stockItemId: i.productId, unit: i.unit, name: i.productName })))
    if (badUnit) {
      return res.status(400).json({ success: false, code: 'UNIT_NOT_CONVERTIBLE', message: unconvertibleUnitMessage(badUnit) })
    }

    const id = generateId()
    let soNumber = ''
    const now = new Date().toISOString()

    // Calculate totals
    let subtotal = 0
    if (items && items.length > 0) {
      subtotal = items.reduce((sum: number, item: any) => {
        const itemTotal = item.quantity * item.unitPrice * (1 - (item.discountPercent || 0) / 100)
        return sum + itemTotal
      }, 0)
    }
    const discount = discountAmount || 0
    const tax = taxRate || 0
    // แปลงมาจากใบเสนอราคา → สืบทอดโหมด VAT และวันครบกำหนดชำระของใบนั้น
    const inheritedInclusive = sourceQuotation?.vat_inclusive ?? undefined
    const inclusive = resolveVatInclusive(tenantId, req.body.vatInclusive ?? inheritedInclusive)
    const finalDueDate = parsedDueDate !== undefined ? parsedDueDate : (sourceQuotation?.due_date ?? null)
    const extraCharge = Math.max(0, Number(req.body.extraChargeAmount) || 0)
    const extraLabel = extraCharge > 0 ? (req.body.extraChargeLabel || 'ค่าขนส่ง') : null
    const calc = calcVat(subtotal, { rate: tax, discountAmount: discount, inclusive: !!inclusive, extraCharge })
    const { taxAmount, totalAmount } = calc
    // โหมดรวม VAT: subtotal ที่เก็บต้องเป็นยอด "ก่อนภาษี" ไม่ใช่ราคาที่กรอก
    // เพราะ journal ใช้ค่านี้เป็นรายได้ตรง ๆ และใบกำกับต้องแสดงฐานภาษี
    subtotal = calc.subtotal

    const transaction = db.transaction(() => {
      // ออกเลขในทรานแซกชันเดียวกับการ insert — ถ้า insert ล้มเหลว (เช่น FK ลูกค้าไม่มีจริง)
      // ตัวนับต้องย้อนกลับไปด้วย ไม่ใช่เสียเลขไปเปล่าๆ
      soNumber = formatDocumentNumber('SO', tenantId, 'SALES_ORDER', new Date().getFullYear(), 5)
      db.prepare(`
        INSERT INTO sales_orders (id, tenant_id, so_number, quotation_id, customer_id, order_date, delivery_date, due_date, customer_po_number,
          subtotal, discount_amount, extra_charge_amount, extra_charge_label, tax_rate, tax_amount, total_amount, vat_inclusive, status, payment_status, notes, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'DRAFT', 'UNPAID', ?, ?, ?)
      `).run(id, tenantId, soNumber, quotationId || null, customerId, now, deliveryDate || null, finalDueDate, parsedPo.value,
        subtotal, discount, extraCharge, extraLabel, tax, taxAmount, totalAmount, inclusive, notes || '', now, now)

      if (items && items.length > 0) {
        const insertItem = db.prepare(`
          INSERT INTO sales_order_items (id, tenant_id, sales_order_id, stock_item_id, product_id, product_name, quotation_item_id, quantity, unit, unit_price, discount_percent, total_price, notes)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        for (const item of items) {
          const itemTotal = item.quantity * item.unitPrice * (1 - (item.discountPercent || 0) / 100)
          insertItem.run(generateId(), tenantId, id,
            item.productId || null, null, item.productName || null,
            item.quotationItemId || null,
            item.quantity, item.unit || '', item.unitPrice, item.discountPercent || 0, itemTotal, item.notes || '')
        }
      }

      // Update quotation status if created from quotation
      if (quotationId) {
        db.prepare("UPDATE quotations SET status = 'ACCEPTED', updated_at = ? WHERE id = ? AND tenant_id = ?")
          .run(now, quotationId, tenantId)
      }
    })

    transaction()

    // จำโหมด VAT ของใบนี้ไว้กับลูกค้ารายนี้ — ใบสั่งขายถัดไปจะ default ให้ถูกโดยไม่ต้องเลือกใหม่
    rememberContactVatMode(tenantId, 'customer', customerId, tax, inclusive)

    const salesOrder = db.prepare('SELECT * FROM sales_orders WHERE id = ? AND tenant_id = ?').get(id, tenantId)
    const salesOrderItems = db.prepare('SELECT * FROM sales_order_items WHERE sales_order_id = ? AND tenant_id = ?').all(id, tenantId)

    res.status(201).json({ success: true, data: { ...salesOrder, items: salesOrderItems } })
  } catch (error) {
    if (error instanceof DueDateError) {
      return res.status(400).json({ success: false, code: 'INVALID_DUE_DATE', message: error.message })
    }
    console.error('Create sales order error:', error)
    res.status(500).json({ success: false, message: 'Failed to create sales order' })
  }
})

// PUT update sales order content (DRAFT only)
router.put('/:id', async (req: Request, res: Response) => {
  try {
    const tenantId = req.user!.tenantId
    const { customerId, deliveryDate, dueDate, customerPoNumber, notes, items, taxRate, discountAmount } = req.body
    const now = new Date().toISOString()

    const hasCustomerPo = Object.prototype.hasOwnProperty.call(req.body, 'customerPoNumber')
    let nextCustomerPoUpdate: string | null | undefined
    if (hasCustomerPo) {
      const parsedPo = parseCustomerPoNumber(customerPoNumber)
      if ('error' in parsedPo) {
        return res.status(400).json({ success: false, message: parsedPo.error })
      }
      nextCustomerPoUpdate = parsedPo.value
    }

    const parsedDueDate = parseDueDate(dueDate)

    const existing = db.prepare('SELECT * FROM sales_orders WHERE id = ? AND tenant_id = ?').get(req.params.id, tenantId) as any
    if (!existing) return res.status(404).json({ success: false, message: 'Sales order not found' })
    if (existing.status !== 'DRAFT') {
      return res.status(400).json({ success: false, message: `ไม่สามารถแก้ไขได้ — สถานะ ${existing.status} (ต้องเป็น DRAFT เท่านั้น)` })
    }

    if (customerId) {
      const cust = db.prepare('SELECT id FROM customers WHERE id = ? AND tenant_id = ?').get(customerId, tenantId)
      if (!cust) return res.status(400).json({ success: false, message: 'ไม่พบข้อมูลลูกค้าในกิจการนี้' })
    }

    // ตรวจสอบความถูกต้องของรายการ ราคา และส่วนลด
    if (items && items.length > 0) {
      const invalid = items.some((item: any) =>
        !(Number(item.quantity) > 0) ||
        Number(item.unitPrice) < 0 ||
        Number(item.discountPercent || 0) < 0 ||
        Number(item.discountPercent || 0) > 100
      )
      if (invalid || (discountAmount !== undefined && Number(discountAmount) < 0) || (req.body.extraChargeAmount !== undefined && Number(req.body.extraChargeAmount) < 0)) {
        return res.status(400).json({ success: false, message: 'จำนวนต้องมากกว่า 0 และราคา/ส่วนลดต้องไม่ติดลบ (ส่วนลด % ไม่เกิน 100)' })
      }
    } else if ((discountAmount !== undefined && Number(discountAmount) < 0) || (req.body.extraChargeAmount !== undefined && Number(req.body.extraChargeAmount) < 0)) {
      return res.status(400).json({ success: false, message: 'จำนวนต้องมากกว่า 0 และราคา/ส่วนลดต้องไม่ติดลบ (ส่วนลด % ไม่เกิน 100)' })
    }

    let subtotal = 0
    if (items && items.length > 0) {
      subtotal = items.reduce((sum: number, item: any) => {
        return sum + item.quantity * item.unitPrice * (1 - (item.discountPercent || 0) / 100)
      }, 0)
    }
    const discount = discountAmount !== undefined ? (Number(discountAmount) || 0) : (existing.discount_amount || 0)
    const vatErr = vatRateError(tenantId, taxRate)
    if (vatErr) {
      return res.status(400).json({ success: false, message: vatErr })
    }
    const tax = taxRate ?? existing.tax_rate ?? 0
    // ยังไม่จด VAT = ห้ามเก็บ VAT จากลูกค้า (ม.85) — หน้าเว็บล็อกปุ่มไว้แล้ว ตรงนี้กันทาง API/MCP
    if (tax > 0 && !isVatRegistered(tenantId)) {
      return res.status(400).json({ success: false, code: 'VAT_NOT_REGISTERED', message: 'กิจการยังไม่จดทะเบียน VAT — ขายแบบมี VAT ไม่ได้ (เปลี่ยนได้ที่ ตั้งค่า > ข้อมูลบริษัท)' })
    }
    const inclusive = req.body.vatInclusive !== undefined
      ? resolveVatInclusive(tenantId, req.body.vatInclusive)
      : (existing.vat_inclusive === 1 ? 1 : 0)
    const extraCharge = req.body.extraChargeAmount !== undefined
      ? Math.max(0, Number(req.body.extraChargeAmount) || 0)
      : (existing.extra_charge_amount || 0)
    const extraLabel = extraCharge > 0 ? (req.body.extraChargeLabel ?? existing.extra_charge_label ?? 'ค่าขนส่ง') : null

    const calc = calcVat(subtotal, { rate: tax, discountAmount: discount, inclusive: !!inclusive, extraCharge })
    const { taxAmount, totalAmount } = calc
    subtotal = calc.subtotal

    if (findUnknownProductId(tenantId, (items || []).map((i: any) => i.productId))) {
      return res.status(400).json({ success: false, code: 'PRODUCT_NOT_FOUND', message: UNKNOWN_PRODUCT_MESSAGE })
    }
    const badLineUpd = findNonSellableLine(tenantId, (items || []).map((i: any) => i.productId))
    if (badLineUpd) {
      return res.status(400).json({ success: false, code: 'ITEM_NOT_SELLABLE', message: notSellableMessage(badLineUpd.name, badLineUpd.category) })
    }
    const badUpdUnit = findUnconvertibleLine(tenantId, (items || []).map((i: any) => ({ stockItemId: i.productId, unit: i.unit, name: i.productName })))
    if (badUpdUnit) {
      return res.status(400).json({ success: false, code: 'UNIT_NOT_CONVERTIBLE', message: unconvertibleUnitMessage(badUpdUnit) })
    }

    const nextDueDate = parsedDueDate !== undefined ? parsedDueDate : (existing.due_date ?? null)
    const nextCustomerPo = hasCustomerPo ? nextCustomerPoUpdate! : (existing.customer_po_number ?? null)

    const transaction = db.transaction(() => {
      db.prepare(`
        UPDATE sales_orders
        SET customer_id = COALESCE(?, customer_id), delivery_date = ?, due_date = ?, customer_po_number = ?,
            subtotal = ?, discount_amount = ?, extra_charge_amount = ?, extra_charge_label = ?,
            tax_rate = ?, tax_amount = ?, total_amount = ?, vat_inclusive = ?,
            notes = COALESCE(?, notes), updated_at = ?
        WHERE id = ? AND tenant_id = ?
      `).run(customerId || null, deliveryDate || null, nextDueDate, nextCustomerPo, subtotal, discount, extraCharge, extraLabel, tax, taxAmount, totalAmount, inclusive ? 1 : 0, notes ?? null, now, req.params.id, tenantId)

      if (items) {
        db.prepare('DELETE FROM sales_order_items WHERE sales_order_id = ? AND tenant_id = ?').run(req.params.id, tenantId)
        const ins = db.prepare(`
          INSERT INTO sales_order_items (id, tenant_id, sales_order_id, stock_item_id, product_id, product_name, quantity, unit, unit_price, discount_percent, total_price, notes)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        for (const item of items) {
          const itemTotal = item.quantity * item.unitPrice * (1 - (item.discountPercent || 0) / 100)
          ins.run(generateId(), tenantId, req.params.id,
            item.productId || null, null, item.productName || null,
            item.quantity, item.unit || '', item.unitPrice, item.discountPercent || 0, itemTotal, item.notes || '')
        }
      }
    })
    transaction()

    // จำโหมด VAT ของใบนี้ไว้กับลูกค้ารายนี้ — เอกสารนี้ไม่แก้ vat_inclusive จึงยังใช้ค่าเดิมของใบ
    rememberContactVatMode(tenantId, 'customer', customerId || existing.customer_id, tax, !!inclusive)

    const salesOrder = db.prepare('SELECT * FROM sales_orders WHERE id = ? AND tenant_id = ?').get(req.params.id, tenantId)
    const salesOrderItems = db.prepare('SELECT * FROM sales_order_items WHERE sales_order_id = ? AND tenant_id = ?').all(req.params.id, tenantId)
    res.json({ success: true, data: { ...salesOrder, items: salesOrderItems } })
  } catch (error) {
    if (error instanceof DueDateError) {
      return res.status(400).json({ success: false, code: 'INVALID_DUE_DATE', message: error.message })
    }
    console.error('Update sales order error:', error)
    res.status(500).json({ success: false, message: 'Failed to update sales order' })
  }
})

// สถานะถัดไปที่ยอมให้ไปได้จากสถานะปัจจุบัน — ตรงกับปุ่มที่หน้าเว็บกดจริง (Sales.tsx
// soNextStatus/nextStatus): DRAFT→CONFIRMED→PROCESSING→READY→DELIVERED→COMPLETED ทีละขั้น
// PARTIAL ไม่มีปุ่มกดตรงนี้ (ตั้งผ่าน POST /delivery-orders โดยตรง) แต่เผื่อไว้ให้ไปต่อได้จาก
// CONFIRMED/PROCESSING/READY (ขั้นที่ตัดสต็อกแล้วทั้งนั้น) และจบที่ DELIVERED เสมอ
// ยกเลิกได้จากทุกสถานะที่ยังไม่ COMPLETED — ตรงกับเงื่อนไขปุ่มยกเลิกในหน้าเว็บ
// (PENDING_APPROVAL→CONFIRMED/DRAFT ไม่ผ่านที่นี่ — executor ที่ routes/approval.routes.ts
// เขียนสถานะตรงเองหลังอนุมัติ/ปฏิเสธ จึงไม่ต้องมีอยู่ใน map นี้)
const SO_NEXT_STATUS: Record<string, string[]> = {
  DRAFT: ['CONFIRMED', 'CANCELLED'],
  // PENDING_APPROVAL ไม่มีปุ่มพาไปต่อ (ประตูอนุมัติเป็นคนเปลี่ยนสถานะเองตามคอมเมนต์ด้านบน)
  // แต่ปุ่มยกเลิกในหน้าเว็บโชว์ทุกสถานะที่ไม่ใช่ CANCELLED/COMPLETED (Sales.tsx ~L3607)
  // รวม PENDING_APPROVAL ด้วย — ของเดิมอนุญาต any→CANCELLED (role-gated) ไว้แล้ว
  PENDING_APPROVAL: ['CANCELLED'],
  CONFIRMED: ['PROCESSING', 'PARTIAL', 'CANCELLED'],
  PROCESSING: ['READY', 'PARTIAL', 'CANCELLED'],
  READY: ['DELIVERED', 'PARTIAL', 'CANCELLED'],
  PARTIAL: ['DELIVERED', 'CANCELLED'],
  DELIVERED: ['COMPLETED', 'CANCELLED'],
  COMPLETED: [],
  CANCELLED: [],
}

// PUT update sales order status
router.put('/:id/status', async (req: Request, res: Response) => {
  try {
    const tenantId = req.user!.tenantId
    const { status } = req.body
    const validStatuses = ['DRAFT', 'CONFIRMED', 'PROCESSING', 'READY', 'DELIVERED', 'PARTIAL', 'COMPLETED', 'CANCELLED']
    
    if (!validStatuses.includes(status)) {
      return res.status(400).json({ success: false, message: 'Invalid status' })
    }

    const existing = db.prepare('SELECT * FROM sales_orders WHERE id = ? AND tenant_id = ?').get(req.params.id, tenantId) as any
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Sales order not found' })
    }

    // ยิงสถานะเดิมซ้ำ (ดับเบิลคลิก/retry) ถือเป็น no-op ผ่านได้ — ของจริงกันซ้ำที่การ์ด
    // soStockAlreadyDeducted ด้านล่างอยู่แล้ว ส่วนนี้กันแค่ "ข้ามขั้น" ที่ flow ไม่รองรับ
    if (status !== existing.status && !(SO_NEXT_STATUS[existing.status] || []).includes(status)) {
      return res.status(400).json({
        success: false, code: 'INVALID_STATUS_TRANSITION',
        message: `เปลี่ยนสถานะจาก ${existing.status} ไป ${status} ไม่ได้`,
      })
    }

    // SO ใหม่ส่งของ/ปิดการส่งได้ทางเดียวคือยืนยันใบส่งของ (DO) — ที่นั่นตัดสต็อก ลงต้นทุน ออกใบแจ้งหนี้
    // SO เก่า (ตัดสต็อกไปแล้วตอนยืนยันตามระบบเดิม) ยังกดสถานะเองได้เหมือนเดิม
    if ((status === 'DELIVERED' || status === 'PARTIAL') && status !== existing.status && existing.legacy_stock_deducted !== 1) {
      return res.status(409).json({ success: false, code: 'USE_DELIVERY_ORDER', message: 'กรุณายืนยันใบส่งของ (DO) เพื่อตัดสต็อกและออกใบกำกับภาษี' })
    }

    // ตั้งไว้เฉพาะตอนเข้าเงื่อนไข "ยืนยัน SO ที่ผ่านประตูอนุมัติแบบ bypass" — ใช้บันทึกประวัติ
    // (recordAutoAction) หลังยืนยันสำเร็จด้านล่าง ไม่งั้นเป็น null คือไม่ต้องบันทึก
    let confirmGateArgs: CreateRequestArgs | null = null

    if (status === 'CANCELLED' && !['ADMIN', 'MANAGER', 'MASTER', 'OWNER'].includes(req.user!.role)) {
      return res.status(403).json({ success: false, message: 'ไม่มีสิทธิ์ยกเลิกคำสั่งขาย — ต้องเป็น ADMIN/MANAGER/MASTER' })
    }

    // ── ยกเลิก SO: ห้ามยกเลิกใบขายนอกจากการขออนุญาต (หมวด sales_cancel ต้องอนุมัติเสมอ) ──────────
    // SO ที่ยังเป็น DRAFT ยังไม่ตัดสต็อก/ไม่มีผลบัญชี (ลบทิ้งได้อยู่แล้วด้วย DELETE) จึงยกเลิกได้เลย
    // มีใบแจ้งหนี้ที่ยังไม่ยกเลิก → 409 (ยกเลิกใบแจ้งหนี้ก่อน) · เปลี่ยนสถานะ+คืนสต็อกอยู่ใน cancelSalesOrderNow
    if (status === 'CANCELLED' && existing.status !== 'CANCELLED') {
      assertSalesOrderCancellable(tenantId, existing)
      if (db.prepare("SELECT 1 FROM delivery_orders WHERE tenant_id = ? AND sales_order_id = ? AND status != 'CANCELLED' LIMIT 1").get(tenantId, existing.id)) {
        return res.status(409).json({ success: false, code: 'HAS_ACTIVE_DO', message: 'กรุณายกเลิกใบส่งของที่ผูกอยู่ก่อนยกเลิกคำสั่งขาย' })
      }
      // มัดจำที่ยังไม่ถูกตัดบิล ต้องเลือกคืนเงิน/เก็บเป็นเครดิตลูกค้า (ออกใบลดหนี้มัดจำในทรานแซกชันเดียวกับการยกเลิก)
      const excessAction = req.body.excessAdvanceAction
      if (!excessAction && getAdvanceSummaryForSO(tenantId, existing.id).advanceRemainingAmount > 0.005) {
        return res.status(409).json({ success: false, code: 'ADVANCE_SETTLEMENT_REQUIRED', message: 'คำสั่งขายนี้มีเงินมัดจำคงเหลือ กรุณาเลือกคืนเงินหรือเก็บเป็นเครดิตลูกค้า' })
      }
      let cancelGateArgs: CreateRequestArgs | null = null
      if (existing.status !== 'DRAFT') {
        const { pending, gateArgs } = gateSalesCancel({
          tenantId, user: req.user! as any, kind: 'sales_order', refId: existing.id, docNumber: existing.so_number,
          docDate: existing.order_date || existing.created_at, amount: existing.total_amount, reason: req.body.reason, excessAdvanceAction: excessAction,
        })
        if (pending) return res.status(202).json(pendingCancelBody(pending, existing.so_number))
        cancelGateArgs = gateArgs
      }
      const cancelled = db.transaction(() => {
        const c = cancelSalesOrderNow(tenantId, existing.id)
        settleExcessAdvanceForSO(tenantId, existing.id, 0, { userId: req.user!.userId, role: req.user!.role }, excessAction, `ยกเลิกคำสั่งขาย ${existing.so_number}`)
        return c
      })()
      if (cancelGateArgs) recordAutoAction(cancelGateArgs)
      return res.json({ success: true, data: cancelled })
    }

    // ── Approval gate: CONFIRMED transition ─────────────────────────────────
    // ประตูกลาง (approvalGate.service) จัดการ ADMIN/MASTER ผ่านเสมอ + can_bypass รายคน +
    // เกณฑ์ auto_approve_threshold ให้ครบแล้ว — ไม่ต้อง query approval_settings/
    // user_approval_permissions เองแบบเดิม (เดิมยังตั้งเลขที่เอง 'APR-SO-'+Date.now() ด้วย)
    if (status === 'CONFIRMED' && existing.status === 'DRAFT') {
      const amount = (existing as any).total_amount || 0
      const gateArgs: CreateRequestArgs = {
        tenantId,
        user: req.user! as any,
        category: 'sales_order',
        refType: 'sales_orders',
        refId: req.params.id,
        amount,
        description: 'ขออนุมัติยืนยัน SO ' + (existing as any).so_number + ' ยอด ฿' + amount.toLocaleString(),
      }
      const pending = gateOrCreate(gateArgs)
      if (pending) {
        db.prepare("UPDATE sales_orders SET status = 'PENDING_APPROVAL', updated_at = ? WHERE id = ? AND tenant_id = ?")
          .run(new Date().toISOString(), req.params.id, tenantId)

        return res.status(202).json({
          success: true,
          pending_approval: true,
          message: 'ส่งคำขออนุมัติแล้ว กรุณารอ Approver ยืนยัน (' + (existing as any).so_number + ')'
        })
      }
      // ผ่านเพราะ bypass (ไม่ใช่เพราะหมวดปิดอยู่) — บันทึกประวัติหลังตัดสต็อกสำเร็จด้านล่าง
      confirmGateArgs = gateArgs
    }

    // ยืนยัน SO ไม่บล็อกด้วยสต็อกอีกแล้ว (Sales Phase 2) — จองสต็อกเต็มจำนวนที่ค้างส่ง ไม่ตัดสต็อก ไม่ลงต้นทุน
    // ของไม่พอ → คืน shortfall ให้หน้าเว็บเสนอสั่งผลิต (ข้ามได้) · ตัด/ลงต้นทุนจริงตอนยืนยันใบส่งของ
    // เปลี่ยนสถานะกับจองอยู่ในทรานแซกชันเดียว — แปลงหน่วยไม่ได้ (UNCONVERTIBLE_UNIT) แล้ว SO ไม่ถูกยืนยันค้าง
    const now = new Date().toISOString()
    let shortfall: ShortfallSummaryItem[] = []
    try {
      db.transaction(() => {
        if (status === 'CONFIRMED') {
          shortfall = confirmAndReserveSalesOrder(tenantId, existing.id, req.user!.userId).shortfall
        } else {
          db.prepare("UPDATE sales_orders SET status = ?, updated_at = ? WHERE id = ? AND tenant_id = ?")
            .run(status, now, req.params.id, tenantId)
        }
      })()
    } catch (e: any) {
      if (sendPhase2Error(res, e)) return
      if (status !== 'CONFIRMED') throw e
      return res.status(400).json({ success: false, message: `ยืนยันคำสั่งขายไม่สำเร็จ: ${e?.message || e}` })
    }

    const salesOrder = db.prepare('SELECT * FROM sales_orders WHERE id = ? AND tenant_id = ?').get(req.params.id, tenantId) as any

    // SO เก่า (legacy) กดสถานะ "ส่งของแล้ว" เองได้ — ต้องมีใบส่งของออกมาให้ลูกค้าเซ็นรับ ไม่ใช่แค่เปลี่ยนสีแถบสถานะ
    // SO ใหม่ไม่ผ่านตรงนี้: ส่งของ = สร้าง/ยืนยันใบส่งของจริงเท่านั้น
    if ((status === 'DELIVERED' || status === 'COMPLETED') && salesOrder && salesOrder.legacy_stock_deducted === 1) {
      try {
        createDeliveryOrderForSO(tenantId, salesOrder.id, {
          createdBy: req.user!.userId,
          notes: `ออกอัตโนมัติเมื่อคำสั่งขาย ${salesOrder.so_number} เปลี่ยนเป็น${status === 'COMPLETED' ? 'เสร็จสิ้น' : 'ส่งของแล้ว'}`,
        })
      } catch (e) {
        // ออกใบไม่สำเร็จต้องไม่ทำให้การเปลี่ยนสถานะล้มไปด้วย สถานะสำคัญกว่าตัวเอกสาร
        console.error('auto delivery order failed:', e)
      }
    }

    // ปิดงาน SO = ของถึงมือลูกค้าแล้ว — ใบส่งของที่ออกอัตโนมัติค้าง SHIPPED (รอเซ็นรับ) ต้องปิดตาม
    // ไม่งั้น delivered_qty ไม่เคยขยับ หน้าคำสั่งขายขึ้น "เสร็จสิ้น · ค้างส่ง n" ตลอดไป
    if (status === 'COMPLETED' && salesOrder) closeShippedDeliveryOrders(tenantId, salesOrder)

    // ผ่านเพราะ bypass → จดประวัติ (ไม่มีบัญชีลงตอนยืนยัน: ลงตอนยืนยันใบส่งของ/ออกใบแจ้งหนี้)
    if (status === 'CONFIRMED' && confirmGateArgs) recordAutoAction(confirmGateArgs)

    // คืนสต็อก + เลิกจองตอนยกเลิก SO อยู่ที่ cancelSalesOrderNow → restoreStockForSO (ยกเลิกออกจาก handler ตั้งแต่ด้านบนแล้ว)

    if (status === 'CONFIRMED') return res.json({ success: true, data: salesOrder, shortfall })
    res.json({ success: true, data: salesOrder })
  } catch (error) {
    if (error instanceof SalesCancelError) return res.status(error.status).json({ success: false, message: error.message })
    if (sendPhase2Error(res, error)) return
    console.error('Update sales order status error:', error)
    res.status(500).json({ success: false, message: 'Failed to update status' })
  }
})

// GET production plan for shortfall
router.get('/:id/production-plan', async (req: Request, res: Response) => {
  try {
    const tenantId = req.user!.tenantId
    const plan = planSalesOrderProduction(tenantId, req.params.id)
    res.json({ success: true, data: plan })
  } catch (error: any) {
    if (error instanceof WorkOrderTransitionError) {
      return res.status(error.status).json({ success: false, message: error.message })
    }
    console.error('Get SO production plan error:', error)
    res.status(500).json({ success: false, message: 'Failed to generate production plan' })
  }
})

// POST produce shortfall for this sales order
router.post('/:id/produce-shortfall', async (req: Request, res: Response) => {
  try {
    const isMaster = req.user?.role === 'MASTER'
    const role = req.user?.role || ''
    const canComplete = userCan(req.user!, 'production', 'write')
    if (!isMaster && !canComplete && !WO_PRIVILEGED_ROLES.includes(role)) {
      return res.status(403).json({
        success: false,
        message: `ไม่มีสิทธิ์สั่งผลิต — ต้องอยู่แผนก PRODUCTION หรือเป็น ${WO_PRIVILEGED_ROLES.join('/')}`,
      })
    }

    const tenantId = req.user!.tenantId
    const actor = {
      email: req.user?.email || 'system',
      role,
      isMaster,
      canComplete,
    }

    const result = produceForSalesOrder(tenantId, req.params.id, actor)
    res.json({ success: true, data: result })
  } catch (error: any) {
    if (error instanceof WorkOrderTransitionError) {
      return res.status(error.status).json({ success: false, message: error.message })
    }
    console.error('Produce for SO error:', error)
    res.status(500).json({ success: false, message: error?.message || 'Failed to produce for sales order' })
  }
})

// POST ออกใบส่งของจาก SO — ออกได้หลายใบ (ส่งทยอย) ระบุจำนวนรายบรรทัดได้ ไม่ระบุ = ของค้างส่งทั้งหมด
// ไม่ตัดสต็อกตอนออกใบ (สต็อกถูกจองไว้ที่ SO) — ตัด/ลงต้นทุน/ออกใบแจ้งหนี้ตอนยืนยันใบส่งของ
// autoConfirm = ออกแล้วยืนยันทันที ในทรานแซกชันเดียว (ของไม่พอ → ไม่เหลือใบร่างค้าง)
async function createDeliveryOrderHandler(req: Request, res: Response) {
  try {
    const tenantId = req.user!.tenantId
    const so = db.prepare('SELECT * FROM sales_orders WHERE id = ? AND tenant_id = ?').get(req.params.id, tenantId) as any
    if (!so) {
      return res.status(404).json({ success: false, message: 'Sales order not found' })
    }

    // SO เก่าที่ส่งของ/ปิดไปแล้วยังออกใบส่งของส่วนที่เหลือได้เหมือนเดิม
    const allowedStatuses = ['CONFIRMED', 'PROCESSING', 'READY', 'PARTIAL', ...(so.legacy_stock_deducted === 1 ? ['DELIVERED', 'COMPLETED'] : [])]
    if (!allowedStatuses.includes(so.status)) {
      return res.status(400).json({ success: false, code: 'INVALID_STATUS', message: 'สถานะคำสั่งขายไม่สามารถออกใบส่งของได้' })
    }
    if (findPendingRequest(tenantId, 'doc_edit', 'sales_orders', so.id)) {
      return res.status(409).json({ success: false, code: 'EDIT_PENDING_APPROVAL', message: 'คำสั่งขายนี้มีคำขอแก้ไขรออนุมัติ ไม่สามารถออกใบส่งของได้' })
    }

    const { deliveryDate, driverName, vehiclePlate, shippingAddress, notes, autoConfirm, items } = req.body || {}
    let result: { id: string; doNumber: string } | null = null
    let confirmed: any = null
    db.transaction(() => {
      result = createDeliveryOrderForSO(tenantId, so.id, { createdBy: req.user!.userId, deliveryDate, driverName, vehiclePlate, shippingAddress, notes, items })
      if (result && autoConfirm) {
        confirmed = confirmDeliveryOrder(tenantId, result.id, req.user!.userId)
      }
    })()
    if (!result) {
      return res.status(400).json({ success: false, code: 'EMPTY_DO_LINES', message: 'ไม่มีของค้างส่งให้ออกใบส่งของ' })
    }

    res.status(201).json({ success: true, data: { id: (result as any).id, doNumber: (result as any).doNumber, ...(confirmed ? { confirmed } : {}) } })
  } catch (error) {
    if (sendPhase2Error(res, error)) return
    console.error('Create delivery order for SO error:', error)
    res.status(500).json({ success: false, message: 'Failed to create delivery order' })
  }
}
router.post('/:id/delivery-orders', createDeliveryOrderHandler)
router.post('/:id/delivery-order', createDeliveryOrderHandler) // alias เดิม

// PUT แก้รายการสินค้า SO ที่ยืนยันแล้ว (ก่อนมีใบส่งของ) — ยอดขึ้น/เท่าเดิม MANAGER+ ทำเลย · ยอดลดขออนุมัติ (202) · ปรับยอดจอง + จดประวัติ
router.put('/:id/confirmed-items', async (req: Request, res: Response) => {
  try {
    const u = req.user!
    const result = submitConfirmedSOEdit(u.tenantId, req.params.id,
      { userId: u.userId, email: u.email, role: u.role, departments: u.departments, customPermissions: u.customPermissions }, req.body || {})
    if (result.pending_approval) {
      return res.status(202).json({ success: true, pending_approval: true, request_number: result.request_number, message: result.message })
    }
    res.json({ success: true, data: result.salesOrder, shortfall: result.shortfall })
  } catch (error) {
    if (sendPhase2Error(res, error)) return
    console.error('Edit confirmed sales order error:', error)
    res.status(500).json({ success: false, message: 'Failed to edit confirmed sales order' })
  }
})

router.get('/:id/edit-logs', async (req: Request, res: Response) => {
  try {
    const tenantId = req.user!.tenantId
    if (!db.prepare('SELECT 1 FROM sales_orders WHERE id = ? AND tenant_id = ?').get(req.params.id, tenantId)) {
      return res.status(404).json({ success: false, message: 'Sales order not found' })
    }
    res.json({ success: true, data: getSalesOrderEditLogs(tenantId, req.params.id) })
  } catch (error) {
    console.error('Get SO edit logs error:', error)
    res.status(500).json({ success: false, message: 'Failed to fetch edit logs' })
  }
})

router.get('/:id/draft-invoice', async (req: Request, res: Response) => {
  try {
    res.json({ success: true, data: computeDraftInvoicePreview(req.user!.tenantId, req.params.id) })
  } catch (error) {
    if (sendPhase2Error(res, error)) return
    console.error('Draft invoice preview error:', error)
    res.status(500).json({ success: false, message: 'Failed to build draft invoice' })
  }
})


// PUT update VAT / prices on a confirmed+ sales order (ADMIN/MASTER/OWNER only, blocked if active invoice exists)
router.put('/:id/financials', requireRole('ADMIN', 'MASTER', 'OWNER'), async (req: Request, res: Response) => {
  try {
    const tenantId = req.user!.tenantId
    const { taxRate, vatInclusive, discountAmount, extraChargeAmount, extraChargeLabel, items, reason } = req.body || {}

    const existing = db.prepare('SELECT * FROM sales_orders WHERE id = ? AND tenant_id = ?').get(req.params.id, tenantId) as any
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Sales order not found' })
    }
    if (existing.status === 'CANCELLED' || existing.status === 'PENDING_APPROVAL') {
      return res.status(400).json({
        success: false,
        message: `คำสั่งขายสถานะ ${existing.status} แก้ไข VAT/ราคาไม่ได้`,
      })
    }

    const activeInv = findActiveInvoiceForSO(tenantId, existing.id)
    if (activeInv) {
      return res.status(400).json({
        success: false,
        code: 'ACTIVE_INVOICE_EXISTS',
        message: `แก้ไขไม่ได้ — คำสั่งขาย ${existing.so_number} มีใบแจ้งหนี้ ${activeInv.invoice_number} (${activeInv.status}) อยู่ กรุณายกเลิกใบแจ้งหนี้ก่อน`,
      })
    }

    const vatErr = vatRateError(tenantId, taxRate)
    if (vatErr) {
      return res.status(400).json({ success: false, message: vatErr })
    }
    const nextTaxRate = taxRate !== undefined ? Number(taxRate) : Number(existing.tax_rate || 0)
    if (nextTaxRate > 0 && !isVatRegistered(tenantId)) {
      return res.status(400).json({
        success: false,
        code: 'VAT_NOT_REGISTERED',
        message: 'กิจการยังไม่จดทะเบียน VAT — ขายแบบมี VAT ไม่ได้ (เปลี่ยนได้ที่ ตั้งค่า > ข้อมูลบริษัท)',
      })
    }
    const nextInclusive = vatInclusive !== undefined
      ? resolveVatInclusive(tenantId, vatInclusive)
      : (existing.vat_inclusive === 1 ? 1 : 0)

    const nextDiscount = discountAmount !== undefined ? Number(discountAmount) : Number(existing.discount_amount || 0)
    const nextExtraCharge = extraChargeAmount !== undefined ? Number(extraChargeAmount) : Number(existing.extra_charge_amount || 0)
    if (!Number.isFinite(nextDiscount) || nextDiscount < 0 || !Number.isFinite(nextExtraCharge) || nextExtraCharge < 0) {
      return res.status(400).json({ success: false, message: 'ส่วนลดและค่าใช้จ่ายเพิ่มเติมต้องไม่ติดลบ' })
    }
    const nextExtraLabel = nextExtraCharge > 0
      ? (extraChargeLabel ?? existing.extra_charge_label ?? 'ค่าขนส่ง')
      : null

    const existingItems = db.prepare('SELECT * FROM sales_order_items WHERE sales_order_id = ? AND tenant_id = ?').all(existing.id, tenantId) as any[]
    const itemPatchMap = new Map<string, { unitPrice: number; discountPercent: number }>()
    if (items !== undefined) {
      if (!Array.isArray(items)) {
        return res.status(400).json({ success: false, message: 'รูปแบบรายการสินค้าไม่ถูกต้อง' })
      }
      const existingIds = new Set(existingItems.map(it => it.id))
      for (const patch of items) {
        if (!patch?.id || !existingIds.has(patch.id)) {
          return res.status(400).json({ success: false, message: 'พบรายการสินค้าที่ไม่ได้อยู่ในคำสั่งขายนี้' })
        }
        const unitPrice = Number(patch.unitPrice)
        const discountPercent = patch.discountPercent !== undefined ? Number(patch.discountPercent) : 0
        if (!Number.isFinite(unitPrice) || unitPrice < 0 || !Number.isFinite(discountPercent) || discountPercent < 0 || discountPercent > 100) {
          return res.status(400).json({ success: false, message: 'ราคาต่อหน่วยต้องไม่ติดลบ และส่วนลด % ต้องอยู่ระหว่าง 0-100' })
        }
        itemPatchMap.set(patch.id, { unitPrice, discountPercent })
      }
    }

    let rawSubtotal = 0
    const nextItemTotals = existingItems.map(it => {
      const patch = itemPatchMap.get(it.id)
      const unitPrice = patch ? patch.unitPrice : Number(it.unit_price || 0)
      const discountPercent = patch ? patch.discountPercent : Number(it.discount_percent || 0)
      const totalPrice = Number(it.quantity) * unitPrice * (1 - discountPercent / 100)
      rawSubtotal += totalPrice
      return { id: it.id, unitPrice, discountPercent, totalPrice }
    })

    const calc = calcVat(rawSubtotal, {
      rate: nextTaxRate,
      discountAmount: nextDiscount,
      inclusive: !!nextInclusive,
      extraCharge: nextExtraCharge,
    })

    const now = new Date().toISOString()
    const cleanReason = typeof reason === 'string' ? reason.trim() : ''

    db.transaction(() => {
      if (itemPatchMap.size > 0) {
        const updItem = db.prepare('UPDATE sales_order_items SET unit_price = ?, discount_percent = ?, total_price = ? WHERE id = ? AND tenant_id = ?')
        for (const row of nextItemTotals) {
          if (itemPatchMap.has(row.id)) {
            updItem.run(row.unitPrice, row.discountPercent, row.totalPrice, row.id, tenantId)
          }
        }
      }

      db.prepare(`
        UPDATE sales_orders
        SET subtotal = ?, discount_amount = ?, extra_charge_amount = ?, extra_charge_label = ?,
            tax_rate = ?, tax_amount = ?, total_amount = ?, vat_inclusive = ?, updated_at = ?
        WHERE id = ? AND tenant_id = ?
      `).run(
        calc.subtotal, nextDiscount, nextExtraCharge, nextExtraLabel,
        nextTaxRate, calc.taxAmount, calc.totalAmount, nextInclusive ? 1 : 0, now,
        existing.id, tenantId
      )

      recordAutoAction({
        tenantId,
        user: req.user! as any,
        category: 'doc_edit',
        refType: 'sales_orders',
        refId: existing.id,
        amount: calc.totalAmount,
        description: `แก้ไข VAT/ราคา ${existing.so_number} (${existing.tax_rate}% ฿${Number(existing.total_amount).toLocaleString('th-TH')} → ${nextTaxRate}% ฿${calc.totalAmount.toLocaleString('th-TH')})${cleanReason ? ` · เหตุผล: ${cleanReason}` : ''}`,
        payload: {
          before: {
            tax_rate: existing.tax_rate,
            vat_inclusive: existing.vat_inclusive,
            subtotal: existing.subtotal,
            discount_amount: existing.discount_amount,
            extra_charge_amount: existing.extra_charge_amount,
            tax_amount: existing.tax_amount,
            total_amount: existing.total_amount,
          },
          after: {
            tax_rate: nextTaxRate,
            vat_inclusive: nextInclusive ? 1 : 0,
            subtotal: calc.subtotal,
            discount_amount: nextDiscount,
            extra_charge_amount: nextExtraCharge,
            tax_amount: calc.taxAmount,
            total_amount: calc.totalAmount,
            reason: cleanReason || null,
          },
        },
      })
    })()

    rememberContactVatMode(tenantId, 'customer', existing.customer_id, nextTaxRate, !!nextInclusive)

    const updated = db.prepare('SELECT * FROM sales_orders WHERE id = ? AND tenant_id = ?').get(existing.id, tenantId)
    const updatedItems = db.prepare('SELECT * FROM sales_order_items WHERE sales_order_id = ? AND tenant_id = ?').all(existing.id, tenantId)
    res.json({ success: true, data: { ...updated, items: updatedItems } })
  } catch (error) {
    console.error('Update sales order financials error:', error)
    res.status(500).json({ success: false, message: 'Failed to update sales order financials' })
  }
})

// PUT update sales order payment due date (ไม่แตะบัญชี · อัปเดตใบแจ้งหนี้ค้างรับที่ยังไม่ยกเลิกด้วย)
router.put('/:id/due-date', requireRole('ADMIN', 'MANAGER', 'POWERUSER', 'MASTER', 'OWNER'), async (req: Request, res: Response) => {
  try {
    const tenantId = req.user!.tenantId
    const parsedDueDate = parseDueDate(req.body?.dueDate)

    const existing = db.prepare('SELECT * FROM sales_orders WHERE id = ? AND tenant_id = ?').get(req.params.id, tenantId) as any
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Sales order not found' })
    }
    if (existing.status === 'CANCELLED') {
      return res.status(400).json({ success: false, message: 'คำสั่งขายถูกยกเลิกแล้ว แก้ไขวันครบกำหนดชำระไม่ได้' })
    }

    const nextDueDate = parsedDueDate !== undefined ? parsedDueDate : (existing.due_date ?? null)
    const now = new Date().toISOString()

    db.transaction(() => {
      db.prepare('UPDATE sales_orders SET due_date = ?, updated_at = ? WHERE id = ? AND tenant_id = ?')
        .run(nextDueDate, now, req.params.id, tenantId)
      if (parsedDueDate !== undefined) {
        db.prepare(`
          UPDATE invoices SET due_date = ?, updated_at = ?
          WHERE sales_order_id = ? AND tenant_id = ? AND status != 'CANCELLED' AND balance_amount > 0
        `).run(nextDueDate, now, req.params.id, tenantId)
      }
    })()

    const updated = db.prepare('SELECT * FROM sales_orders WHERE id = ? AND tenant_id = ?').get(req.params.id, tenantId)
    res.json({ success: true, data: updated })
  } catch (error) {
    if (error instanceof DueDateError) {
      return res.status(400).json({ success: false, code: 'INVALID_DUE_DATE', message: error.message })
    }
    console.error('Update sales order due date error:', error)
    res.status(500).json({ success: false, message: 'Failed to update due date' })
  }
})

// PUT update customer PO number (allowed for any status except CANCELLED)
router.put('/:id/customer-po', requireRole('ADMIN', 'MANAGER', 'POWERUSER', 'MASTER', 'OWNER'), async (req: Request, res: Response) => {
  try {
    const tenantId = req.user!.tenantId
    const parsedPo = parseCustomerPoNumber(req.body?.customerPoNumber)
    if ('error' in parsedPo) {
      return res.status(400).json({ success: false, message: parsedPo.error })
    }

    const existing = db.prepare('SELECT * FROM sales_orders WHERE id = ? AND tenant_id = ?').get(req.params.id, tenantId) as any
    if (!existing) {
      return res.status(404).json({ success: false, message: 'Sales order not found' })
    }
    if (existing.status === 'CANCELLED') {
      return res.status(400).json({ success: false, message: 'คำสั่งขายถูกยกเลิกแล้ว แก้ไขเลขที่ PO ลูกค้าไม่ได้' })
    }

    const now = new Date().toISOString()
    db.prepare('UPDATE sales_orders SET customer_po_number = ?, updated_at = ? WHERE id = ? AND tenant_id = ?')
      .run(parsedPo.value, now, req.params.id, tenantId)

    const updated = db.prepare('SELECT * FROM sales_orders WHERE id = ? AND tenant_id = ?').get(req.params.id, tenantId)
    res.json({ success: true, data: updated })
  } catch (error) {
    console.error('Update sales order customer PO error:', error)
    res.status(500).json({ success: false, message: 'Failed to update customer PO number' })
  }
})

// DELETE sales order (DRAFT only)
router.delete('/:id', async (req: Request, res: Response) => {
  try {
    const tenantId = req.user!.tenantId
    const so = db.prepare('SELECT status FROM sales_orders WHERE id = ? AND tenant_id = ?').get(req.params.id, tenantId) as any
    if (!so) {
      return res.status(404).json({ success: false, message: 'Sales order not found' })
    }
    if (so.status !== 'DRAFT') {
      return res.status(400).json({ success: false, message: 'ลบได้เฉพาะ SO สถานะ DRAFT เท่านั้น' })
    }
    const tx = db.transaction(() => {
      db.prepare('DELETE FROM sales_order_items WHERE sales_order_id = ? AND tenant_id = ?').run(req.params.id, tenantId)
      db.prepare('DELETE FROM sales_orders WHERE id = ? AND tenant_id = ?').run(req.params.id, tenantId)
    })
    tx()
    res.json({ success: true, message: 'Sales order deleted' })
  } catch (error) {
    console.error('Delete sales order error:', error)
    res.status(500).json({ success: false, message: 'Failed to delete sales order' })
  }
})

export default router

/**
 * ปิดใบส่งของ SHIPPED ของ SO ที่จบแล้ว: DO → DELIVERED + บวก delivered_qty (ไม่เกินจำนวนสั่ง)
 * ไม่แตะสต็อก เพราะสต็อกถูกตัดไปตั้งแต่ยืนยัน SO (STOCK_DEDUCTED_STATUSES)
 * ถ้า SO มีบรรทัดผูกสต็อกแต่ยังไม่เคยตัด (ข้อมูลเก่า) ปล่อยไว้ให้คนกดรับของที่ใบส่งของ ซึ่งเป็นทางที่ตัดสต็อกให้
 */
export function closeShippedDeliveryOrders(tenantId: string, so: { id: string; so_number: string }) {
  // บรรทัดบริการไม่นับ — ไม่มีวันถูกตัดสต็อก SO ที่มีแต่ค่าขนส่ง/ค่าแพ็คจะค้างตลอด
  const hasStockLine = !!db.prepare(`SELECT 1 FROM sales_order_items soi JOIN stock_items si ON si.id = soi.stock_item_id AND si.tenant_id = soi.tenant_id
    WHERE soi.sales_order_id = ? AND soi.tenant_id = ? AND NOT ${serviceSql('si.category')} LIMIT 1`)
    .get(so.id, tenantId)
  if (hasStockLine && !soStockAlreadyDeducted(tenantId, so.so_number)) return 0
  const dos = db.prepare("SELECT id FROM delivery_orders WHERE sales_order_id = ? AND tenant_id = ? AND status = 'SHIPPED'")
    .all(so.id, tenantId) as { id: string }[]
  const now = new Date().toISOString()
  db.transaction(() => {
    for (const d of dos) {
      db.prepare("UPDATE delivery_orders SET status = 'DELIVERED', updated_at = ? WHERE id = ? AND tenant_id = ?").run(now, d.id, tenantId)
      for (const it of db.prepare('SELECT sales_order_item_id, quantity FROM delivery_order_items WHERE delivery_order_id = ? AND tenant_id = ?').all(d.id, tenantId) as any[]) {
        db.prepare('UPDATE sales_order_items SET delivered_qty = MIN(quantity, delivered_qty + ?) WHERE id = ? AND sales_order_id = ? AND tenant_id = ?')
          .run(it.quantity, it.sales_order_item_id, so.id, tenantId)
      }
    }
  })()
  return dos.length
}
