import { Router, Request, Response } from 'express'
import db from '../../db/sqlite'
import { createDeliveryOrderForSO } from './shared'
import { confirmDeliveryOrder } from '../../services/deliveryBilling.service'
import { gateSalesCancel, pendingCancelBody, assertDeliveryOrderCancellable, cancelDeliveryOrderNow, SalesCancelError } from '../../services/salesCancel.service'
import { recordAutoAction, findPendingRequest } from '../../services/approvalGate.service'
import { SalesPhase2Error } from '../../types/salesPhase2'

const router = Router()

// สถานะ SO ที่ออกใบส่งของ (POST /) ได้ — ยืนยันแล้วและยังส่งไม่ครบ · SO เก่า (ตัดสต็อกก่อน Phase 2) ที่ปิดไปแล้วออกส่วนที่เหลือได้
const DO_ALLOWED_SO_STATUSES = ['CONFIRMED', 'PROCESSING', 'READY', 'PARTIAL']
const CANCEL_ROLES = ['ADMIN', 'MANAGER', 'MASTER', 'OWNER']

/** SalesPhase2Error / SalesCancelError → JSON ตามสัญญา (status + code + ข้อความไทย) · DO_STOCK_SHORT ส่งรายการที่ขาดเป็น shortages ด้วย */
function sendKnownError(res: Response, e: unknown): boolean {
  if (e instanceof SalesPhase2Error) {
    res.status(e.status).json({
      success: false, code: e.code, message: e.message,
      ...(e.code === 'DO_STOCK_SHORT' && e.details?.items ? { shortages: e.details.items } : {}),
      ...(e.details ? { details: e.details } : {}),
    })
    return true
  }
  if (e instanceof SalesCancelError) {
    res.status(e.status).json({ success: false, ...(e.code ? { code: e.code } : {}), message: e.message })
    return true
  }
  return false
}

// GET all delivery orders
router.get('/', async (req: Request, res: Response) => {
  try {
    const tenantId = req.user!.tenantId
    
    const deliveryOrders = db.prepare(`
      SELECT do.*, c.name as customer_name, c.code as customer_code,
        so.so_number, so.customer_po_number, so.total_amount,
        (SELECT i.invoice_number FROM invoices i WHERE i.delivery_order_id = do.id AND i.tenant_id = do.tenant_id AND i.status != 'CANCELLED' LIMIT 1) AS invoice_number
      FROM delivery_orders do
      LEFT JOIN customers c ON do.customer_id = c.id AND c.tenant_id = do.tenant_id
      LEFT JOIN sales_orders so ON do.sales_order_id = so.id AND so.tenant_id = do.tenant_id
      WHERE do.tenant_id = ?
      ORDER BY do.created_at DESC
    `).all(tenantId)

    res.json({ success: true, data: deliveryOrders })
  } catch (error) {
    console.error('Get delivery orders error:', error)
    res.status(500).json({ success: false, message: 'Failed to fetch delivery orders' })
  }
})

// GET single delivery order
router.get('/:id', async (req: Request, res: Response) => {
  try {
    const tenantId = req.user!.tenantId
    
    const deliveryOrder = db.prepare(`
      SELECT do.*, c.name as customer_name, c.code as customer_code,
        so.so_number, so.customer_po_number, so.total_amount
      FROM delivery_orders do
      LEFT JOIN customers c ON do.customer_id = c.id AND c.tenant_id = do.tenant_id
      LEFT JOIN sales_orders so ON do.sales_order_id = so.id AND so.tenant_id = do.tenant_id
      WHERE do.id = ? AND do.tenant_id = ?
    `).get(req.params.id, tenantId)

    if (!deliveryOrder) {
      return res.status(404).json({ success: false, message: 'Delivery order not found' })
    }

    const items = db.prepare(`
      SELECT doi.*, COALESCE(p.name, soi.product_name) as product_name, p.code as product_code,
        soi.quantity as ordered_qty, soi.unit
      FROM delivery_order_items doi
      LEFT JOIN sales_order_items soi ON doi.sales_order_item_id = soi.id AND soi.tenant_id = doi.tenant_id
      LEFT JOIN products p ON doi.product_id = p.id AND p.tenant_id = doi.tenant_id
      WHERE doi.delivery_order_id = ? AND doi.tenant_id = ?
    `).all(req.params.id, tenantId)

    // ใบแจ้งหนี้ที่ออกอัตโนมัติตอนยืนยันส่งของ (ยังไม่ยกเลิก)
    const invoice = db.prepare(`SELECT id, invoice_number, status, payment_status, total_amount, tax_amount, advance_applied_amount, balance_amount
      FROM invoices WHERE delivery_order_id = ? AND tenant_id = ? AND status != 'CANCELLED'`).get(req.params.id, tenantId) || null

    res.json({ success: true, data: { ...deliveryOrder, items, invoice } })
  } catch (error) {
    console.error('Get delivery order error:', error)
    res.status(500).json({ success: false, message: 'Failed to fetch delivery order' })
  }
})

// POST create delivery order — ออกใบส่งของ (DRAFT) ไม่ตัดสต็อก/ไม่ลงบัญชี; autoConfirm = ออกแล้วยืนยันทันทีในทรานแซกชันเดียว
// ไม่ระบุ items = ของค้างส่งทั้งหมด · ตรรกะสร้างอยู่ shared.createDeliveryOrderForSO ตัวเดียวกับ POST /sales-orders/:id/delivery-orders
router.post('/', async (req: Request, res: Response) => {
  try {
    const tenantId = req.user!.tenantId
    const { salesOrderId, deliveryDate, deliveryAddress, shippingAddress, driverName, vehiclePlate, notes, items, autoConfirm } = req.body || {}

    if (!salesOrderId) {
      return res.status(400).json({ success: false, message: 'Sales order is required' })
    }
    const salesOrder = db.prepare('SELECT id, status, so_number, legacy_stock_deducted FROM sales_orders WHERE id = ? AND tenant_id = ?').get(salesOrderId, tenantId) as any
    if (!salesOrder) {
      return res.status(404).json({ success: false, message: 'Sales order not found' })
    }
    const allowed = [...DO_ALLOWED_SO_STATUSES, ...(salesOrder.legacy_stock_deducted === 1 ? ['DELIVERED', 'COMPLETED'] : [])]
    if (!allowed.includes(salesOrder.status)) {
      return res.status(400).json({ success: false, code: 'INVALID_STATUS', message: `ออกใบส่งของไม่ได้ — คำสั่งขาย ${salesOrder.so_number} สถานะ ${salesOrder.status} (ต้องยืนยันแล้วและยังส่งไม่ครบ)` })
    }
    if (findPendingRequest(tenantId, 'doc_edit', 'sales_orders', salesOrder.id)) {
      return res.status(409).json({ success: false, code: 'EDIT_PENDING_APPROVAL', message: 'คำสั่งขายนี้มีคำขอแก้ไขรออนุมัติ ไม่สามารถออกใบส่งของได้' })
    }
    if (items != null && !Array.isArray(items)) {
      return res.status(400).json({ success: false, message: 'รายการส่งมอบไม่ถูกต้อง' })
    }
    for (const it of items || []) {
      if (!it?.salesOrderItemId) return res.status(400).json({ success: false, message: 'ทุกรายการต้องระบุบรรทัดคำสั่งขาย (salesOrderItemId)' })
      if (!Number.isFinite(Number(it.quantity)) || Number(it.quantity) <= 0) return res.status(400).json({ success: false, message: 'จำนวนส่งมอบต้องมากกว่า 0' })
    }

    let created: { id: string; doNumber: string } | null = null
    let confirmed: any = null
    db.transaction(() => {
      created = createDeliveryOrderForSO(tenantId, salesOrderId, {
        createdBy: req.user!.userId, status: 'DRAFT', deliveryDate, shippingAddress: shippingAddress || deliveryAddress,
        driverName, vehiclePlate, notes, items: items?.map((i: any) => ({ salesOrderItemId: i.salesOrderItemId, quantity: Number(i.quantity) })),
      })
      if (created && autoConfirm) confirmed = confirmDeliveryOrder(tenantId, created.id, req.user!.userId)
    })()
    if (!created) {
      return res.status(400).json({ success: false, code: 'EMPTY_DO_LINES', message: 'ไม่มีของค้างส่งให้ออกใบส่งของ' })
    }

    const id = (created as { id: string }).id
    const deliveryOrder = db.prepare('SELECT * FROM delivery_orders WHERE id = ? AND tenant_id = ?').get(id, tenantId)
    const deliveryOrderItems = db.prepare('SELECT * FROM delivery_order_items WHERE delivery_order_id = ? AND tenant_id = ?').all(id, tenantId)

    res.status(201).json({ success: true, data: { ...deliveryOrder, items: deliveryOrderItems, ...(confirmed ? { confirmed } : {}) } })
  } catch (error) {
    if (sendKnownError(res, error)) return
    console.error('Create delivery order error:', error)
    res.status(500).json({ success: false, message: 'Failed to create delivery order' })
  }
})

// POST ยืนยันใบส่งของ (DELIVERED): เช็คของจริงในคลัง → ตัดสต็อก+ต้นทุน → คืนจอง → ออกใบแจ้งหนี้ + ตัดมัดจำ ในทรานแซกชันเดียว
router.post('/:id/confirm', async (req: Request, res: Response) => {
  try {
    const result = confirmDeliveryOrder(req.user!.tenantId, req.params.id, req.user!.userId, req.body || {})
    res.json({ success: true, data: result })
  } catch (error) {
    if (sendKnownError(res, error)) return
    console.error('Confirm delivery order error:', error)
    res.status(500).json({ success: false, message: 'Failed to confirm delivery order' })
  }
})

// PUT update delivery order status
//   DELIVERED = ยืนยันส่งของ (ตัวเดียวกับ POST /:id/confirm) · CANCELLED จาก DELIVERED ต้องผ่านประตู sales_cancel (MANAGER ขึ้นไป)
//   ที่เหลือ (DRAFT/READY/SHIPPED/CANCELLED ก่อนส่ง) เปลี่ยนสถานะเฉย ๆ ไม่มีผลสต็อก/บัญชี
router.put('/:id/status', async (req: Request, res: Response) => {
  try {
    const tenantId = req.user!.tenantId
    const { status } = req.body
    const validStatuses = ['DRAFT', 'READY', 'SHIPPED', 'DELIVERED', 'CANCELLED']
    
    if (!validStatuses.includes(status)) {
      return res.status(400).json({ success: false, message: 'Invalid status' })
    }

    const deliveryOrder = db.prepare('SELECT * FROM delivery_orders WHERE id = ? AND tenant_id = ?').get(req.params.id, tenantId) as any
    if (!deliveryOrder) {
      return res.status(404).json({ success: false, message: 'Delivery order not found' })
    }
    const reload = () => db.prepare('SELECT * FROM delivery_orders WHERE id = ? AND tenant_id = ?').get(req.params.id, tenantId)

    if (status === deliveryOrder.status) return res.json({ success: true, data: deliveryOrder })

    if (status === 'DELIVERED') {
      const result = confirmDeliveryOrder(tenantId, req.params.id, req.user!.userId, req.body || {})
      // data ยังเป็นแถวใบส่งของเหมือนเดิม (+ deliveryOrder/invoice/advanceAppliedAmount ตามสัญญา)
      return res.json({ success: true, data: { ...(result.deliveryOrder as object), ...result } })
    }

    if (status === 'CANCELLED') {
      if (deliveryOrder.status === 'DELIVERED') {
        // ใบที่ส่งแล้ว: กลับสต็อก/ต้นทุน/ใบแจ้งหนี้/มัดจำ/VAT → ต้องขออนุมัติเสมอ (ADMIN/MASTER ทำได้เลยแต่ถูกบันทึก)
        if (!CANCEL_ROLES.includes(req.user!.role)) {
          return res.status(403).json({ success: false, message: 'ไม่มีสิทธิ์ยกเลิกใบส่งของที่ส่งแล้ว — ต้องเป็น ADMIN/MANAGER/MASTER' })
        }
        assertDeliveryOrderCancellable(tenantId, deliveryOrder) // ใบแจ้งหนี้มีใบเสร็จ/ใบลดหนี้ → 409 INVOICE_HAS_PAYMENTS ก่อนสร้างคำขอ
        const inv = db.prepare("SELECT total_amount FROM invoices WHERE tenant_id = ? AND delivery_order_id = ? AND status != 'CANCELLED'").get(tenantId, deliveryOrder.id) as any
        const { pending, gateArgs } = gateSalesCancel({
          tenantId, user: req.user! as any, kind: 'delivery_order', refId: deliveryOrder.id, docNumber: deliveryOrder.do_number,
          docDate: deliveryOrder.delivery_date || deliveryOrder.created_at, amount: inv?.total_amount || 0, reason: req.body.reason,
        })
        if (pending) return res.status(202).json(pendingCancelBody(pending, deliveryOrder.do_number))
        const result = cancelDeliveryOrderNow(tenantId, deliveryOrder.id, req.user!.userId, req.body.reason)
        recordAutoAction(gateArgs)
        return res.json({ success: true, data: { ...(reload() as object), cancelledInvoiceId: result.cancelledInvoiceId } })
      }
      cancelDeliveryOrderNow(tenantId, deliveryOrder.id, req.user!.userId, req.body.reason)
      return res.json({ success: true, data: reload() })
    }

    // DRAFT/READY/SHIPPED — ส่งแล้ว/ยกเลิกแล้วย้อนสถานะไม่ได้ (สต็อก/บัญชีไม่ย้อน) · ถ้าลูกค้าคืนของให้ออกใบลดหนี้ หรือยกเลิกใบส่งของผ่านประตูอนุมัติ
    if (deliveryOrder.status === 'DELIVERED' || deliveryOrder.status === 'CANCELLED') {
      return res.status(409).json({
        success: false,
        message: deliveryOrder.status === 'DELIVERED'
          ? 'ใบส่งของนี้ส่งของถึงลูกค้าแล้ว ย้อนสถานะไม่ได้ — ถ้าต้องการยกเลิกให้ยกเลิกใบส่งของ (ขออนุมัติ) หรือออกใบลดหนี้ (รับคืนสินค้า) จากใบแจ้งหนี้'
          : 'ใบส่งของนี้ถูกยกเลิกแล้ว เปลี่ยนสถานะไม่ได้ — ออกใบส่งของใหม่จากคำสั่งขายแทน',
      })
    }
    db.prepare("UPDATE delivery_orders SET status = ?, updated_at = ? WHERE id = ? AND tenant_id = ?")
      .run(status, new Date().toISOString(), req.params.id, tenantId)
    res.json({ success: true, data: reload() })
  } catch (error) {
    if (sendKnownError(res, error)) return
    console.error('Update delivery order status error:', error)
    res.status(500).json({ success: false, message: 'Failed to update status' })
  }
})

// DELETE delivery order (DRAFT only)
router.delete('/:id', async (req: Request, res: Response) => {
  try {
    const tenantId = req.user!.tenantId
    const doc = db.prepare('SELECT status FROM delivery_orders WHERE id = ? AND tenant_id = ?').get(req.params.id, tenantId) as any
    if (!doc) {
      return res.status(404).json({ success: false, message: 'Delivery order not found' })
    }
    if (doc.status !== 'DRAFT') {
      return res.status(400).json({ success: false, message: 'ลบได้เฉพาะใบส่งของสถานะ DRAFT เท่านั้น' })
    }
    const tx = db.transaction(() => {
      db.prepare('DELETE FROM delivery_order_items WHERE delivery_order_id = ? AND tenant_id = ?').run(req.params.id, tenantId)
      db.prepare('DELETE FROM delivery_orders WHERE id = ? AND tenant_id = ?').run(req.params.id, tenantId)
    })
    tx()
    res.json({ success: true, message: 'Delivery order deleted' })
  } catch (error) {
    console.error('Delete delivery order error:', error)
    res.status(500).json({ success: false, message: 'Failed to delete delivery order' })
  }
})

export default router
