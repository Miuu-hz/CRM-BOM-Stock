import { Router, Request, Response } from 'express'
import db from '../../db/sqlite'
import { generateId, formatDocumentNumber } from '../../utils/id'
import { convertQuantityBidirectional, autoUnpackIfNeeded, normalizeUnit } from '../../services/unitConversion.service'
import { isServiceItem, soldAsNote } from '../../services/stockItem.service'
import { roundQty } from '../../utils/qty'
import { soStockAlreadyDeducted, lineNetMovements, blendIssuedUnitCost, postSoCogs } from './shared'

const router = Router()

// สถานะ SO ที่ออกใบส่งของ (POST /) ได้ — ยืนยันแล้ว (ตัดสต็อกแล้ว) และยังส่งไม่ครบ
const DO_ALLOWED_SO_STATUSES = ['CONFIRMED', 'PROCESSING', 'READY', 'PARTIAL']

// GET all delivery orders
router.get('/', async (req: Request, res: Response) => {
  try {
    const tenantId = req.user!.tenantId
    
    const deliveryOrders = db.prepare(`
      SELECT do.*, c.name as customer_name, c.code as customer_code,
        so.so_number, so.customer_po_number, so.total_amount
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

    res.json({ success: true, data: { ...deliveryOrder, items } })
  } catch (error) {
    console.error('Get delivery order error:', error)
    res.status(500).json({ success: false, message: 'Failed to fetch delivery order' })
  }
})

// POST create delivery order (with partial delivery support)
router.post('/', async (req: Request, res: Response) => {
  try {
    const tenantId = req.user!.tenantId
    const { salesOrderId, deliveryDate, deliveryAddress, driverName, vehiclePlate, notes, items, isPartial } = req.body
    
    if (!salesOrderId) {
      return res.status(400).json({ success: false, message: 'Sales order is required' })
    }

    // Get customer from sales order
    const salesOrder = db.prepare('SELECT customer_id, status, so_number FROM sales_orders WHERE id = ? AND tenant_id = ?').get(salesOrderId, tenantId) as any
    if (!salesOrder) {
      return res.status(404).json({ success: false, message: 'Sales order not found' })
    }
    // ออกใบส่งของ (และดัน SO เป็น PARTIAL) ได้เฉพาะ SO ที่ยืนยันแล้วและยังส่งไม่ครบ — เดิม DRAFT/CANCELLED ก็ได้
    // isPartial เคยปลุก SO ที่ยกเลิก/ยังไม่ยืนยันให้กลายเป็น PARTIAL (สถานะ "ตัดสต็อกแล้ว") ทั้งที่ไม่เคยตัด
    if (!DO_ALLOWED_SO_STATUSES.includes(salesOrder.status)) {
      return res.status(400).json({ success: false, message: `ออกใบส่งของไม่ได้ — คำสั่งขาย ${salesOrder.so_number} สถานะ ${salesOrder.status} (ต้องยืนยันแล้วและยังส่งไม่ครบ)` })
    }

    if (items != null && !Array.isArray(items)) {
      return res.status(400).json({ success: false, message: 'รายการส่งมอบไม่ถูกต้อง' })
    }
    if (items && items.length > 0) {
      // ทุกบรรทัดต้องผูกบรรทัด SO และรวมกันไม่เกินที่ยังค้างส่ง (สั่ง − ส่งแล้ว − อยู่ในใบส่งของอื่นที่ยังไม่ส่ง/ไม่ยกเลิก)
      const qtyByLine = new Map<string, number>()
      for (const item of items) {
        const q = Number(item?.quantity)
        if (!Number.isFinite(q) || q <= 0) {
          return res.status(400).json({ success: false, message: 'จำนวนส่งมอบต้องมากกว่า 0' })
        }
        if (!item.salesOrderItemId) {
          return res.status(400).json({ success: false, message: 'ทุกรายการต้องระบุบรรทัดคำสั่งขาย (salesOrderItemId)' })
        }
        qtyByLine.set(item.salesOrderItemId, (qtyByLine.get(item.salesOrderItemId) || 0) + q)
      }
      for (const [soItemId, q] of qtyByLine) {
        const soi = db.prepare('SELECT id, quantity, delivered_qty, product_name FROM sales_order_items WHERE id = ? AND sales_order_id = ? AND tenant_id = ?')
          .get(soItemId, salesOrderId, tenantId) as any
        if (!soi) {
          return res.status(400).json({ success: false, message: 'รายการในคำสั่งขายไม่ถูกต้องหรือไม่ได้อยู่ในกิจการนี้' })
        }
        const pending = db.prepare(`SELECT COALESCE(SUM(doi.quantity), 0) AS q FROM delivery_order_items doi
          JOIN delivery_orders d ON d.id = doi.delivery_order_id AND d.tenant_id = doi.tenant_id
          WHERE doi.sales_order_item_id = ? AND doi.tenant_id = ? AND d.status NOT IN ('DELIVERED', 'CANCELLED')`).get(soItemId, tenantId) as any
        const remaining = Math.round((Number(soi.quantity) - Number(soi.delivered_qty || 0) - Number(pending?.q || 0)) * 10000) / 10000
        if (q > remaining + 1e-9) {
          return res.status(400).json({ success: false, message: `จำนวนส่งมอบ "${soi.product_name || 'สินค้า'}" (${q}) เกินที่ค้างส่ง — ส่งได้อีกไม่เกิน ${Math.max(0, remaining)}` })
        }
      }
    }

    const id = generateId()
    let doNumber = ''
    const now = new Date().toISOString()

    const transaction = db.transaction(() => {
      // ออกเลขในทรานแซกชันเดียวกับการ insert — กันเลขหายถ้า insert ล้มเหลว
      doNumber = formatDocumentNumber('DO', tenantId, 'DELIVERY_ORDER', new Date().getFullYear(), 5, deliveryDate || now)
      db.prepare(`
        INSERT INTO delivery_orders (id, tenant_id, do_number, sales_order_id, customer_id, delivery_date, delivery_address,
          driver_name, vehicle_plate, status, notes, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'DRAFT', ?, ?, ?)
      `).run(id, tenantId, doNumber, salesOrderId, salesOrder.customer_id, deliveryDate || now, 
        deliveryAddress || '', driverName || '', vehiclePlate || '', notes || '', now, now)

      if (items && items.length > 0) {
        const insertItem = db.prepare(`
          INSERT INTO delivery_order_items (id, tenant_id, delivery_order_id, sales_order_item_id, product_id, quantity, notes)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `)
        for (const item of items) {
          insertItem.run(generateId(), tenantId, id, item.salesOrderItemId, item.productId, item.quantity, item.notes || '')
        }
      }

      // If partial delivery, update SO status to PARTIAL
      if (isPartial) {
        db.prepare("UPDATE sales_orders SET status = 'PARTIAL', updated_at = ? WHERE id = ? AND tenant_id = ?")
          .run(now, salesOrderId, tenantId)
      }
    })

    transaction()

    const deliveryOrder = db.prepare('SELECT * FROM delivery_orders WHERE id = ? AND tenant_id = ?').get(id, tenantId)
    const deliveryOrderItems = db.prepare('SELECT * FROM delivery_order_items WHERE delivery_order_id = ? AND tenant_id = ?').all(id, tenantId)

    res.status(201).json({ success: true, data: { ...deliveryOrder, items: deliveryOrderItems } })
  } catch (error) {
    console.error('Create delivery order error:', error)
    res.status(500).json({ success: false, message: 'Failed to create delivery order' })
  }
})

// PUT update delivery order status (and auto update stock)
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

    // ส่งของแล้ว/ยกเลิกแล้ว = จบ ห้ามย้อนสถานะ: เดิมย้อน DELIVERED → อื่น ๆ ได้โดยสต็อกไม่คืน และกด DELIVERED ซ้ำ
    // จะตัดสต็อก + บวก delivered_qty ซ้ำอีกรอบ · ปลุกใบที่ยกเลิกแล้วกลับมาส่งก็ซ้อนกับใบใหม่ที่ออกแทน
    // หน้าเว็บไม่มีปุ่มยกเลิก/ย้อนใบส่งของอยู่แล้ว ทางคืนของที่ออกแบบไว้คือใบลดหนี้ (รับคืนสินค้า) หรือยกเลิกคำสั่งขาย
    // (restoreStockForSO คืนตาม movement ของ DO ให้เอง)
    if ((deliveryOrder.status === 'DELIVERED' || deliveryOrder.status === 'CANCELLED') && status !== deliveryOrder.status) {
      return res.status(409).json({
        success: false,
        message: deliveryOrder.status === 'DELIVERED'
          ? 'ใบส่งของนี้ส่งของถึงลูกค้าแล้ว เปลี่ยนสถานะ/ยกเลิกไม่ได้ — ถ้าลูกค้าคืนของ ให้ออกใบลดหนี้ (รับคืนสินค้า) จากใบแจ้งหนี้ หรือยกเลิกคำสั่งขายเพื่อคืนสต็อก'
          : 'ใบส่งของนี้ถูกยกเลิกแล้ว เปลี่ยนสถานะไม่ได้ — ออกใบส่งของใหม่จากคำสั่งขายแทน',
      })
    }

    const now = new Date().toISOString()

    // สต็อกถูกตัดไปแล้วตั้งแต่ยืนยันคำสั่งขาย (deductStockForSO) ถ้าตัดซ้ำตรงนี้
    // ของจะหายจากคลังสองเท่าของที่ขายจริง — เช็คจากรายการเคลื่อนไหวของ SO แม่
    const parentSO = db.prepare('SELECT so_number, status FROM sales_orders WHERE id = ? AND tenant_id = ?')
      .get(deliveryOrder.sales_order_id, tenantId) as any
    // SO แม่ถูกยกเลิกแล้ว (สต็อกคืนไปแล้ว) → ห้ามส่งของ: ไม่งั้นดัน delivered_qty แล้วปลุก SO กลับเป็น DELIVERED
    if (status === 'DELIVERED' && parentSO?.status === 'CANCELLED') {
      return res.status(409).json({ success: false, message: 'คำสั่งขายของใบส่งของนี้ถูกยกเลิกแล้ว ส่งของไม่ได้ — ออกคำสั่งขายใหม่แทน' })
    }
    const alreadyDeducted = !!parentSO && soStockAlreadyDeducted(tenantId, parentSO.so_number)

    // When delivered, deduct stock
    if (status === 'DELIVERED' && deliveryOrder.status !== 'DELIVERED') {
      const items = db.prepare('SELECT * FROM delivery_order_items WHERE delivery_order_id = ? AND tenant_id = ?').all(req.params.id, tenantId) as any[]

      const transaction = db.transaction(() => {
        db.prepare("UPDATE delivery_orders SET status = ?, updated_at = ? WHERE id = ? AND tenant_id = ?")
          .run(status, now, req.params.id, tenantId)
        let doCogs = 0

        // Update sales order delivered quantity
        for (const item of items) {
          db.prepare('UPDATE sales_order_items SET delivered_qty = delivered_qty + ? WHERE id = ? AND sales_order_id = ? AND tenant_id = ?')
            .run(item.quantity, item.sales_order_item_id, deliveryOrder.sales_order_id, tenantId)

          // Deduct stock (with unit conversion)
          // แถวขายส่วนใหญ่ไม่มี product_id — ของจริงอยู่ที่ sales_order_items.stock_item_id
          const soItem = db.prepare('SELECT unit, stock_item_id, product_name FROM sales_order_items WHERE id = ? AND tenant_id = ?').get(item.sales_order_item_id, tenantId) as any
          const stockItem = db.prepare('SELECT * FROM stock_items WHERE (id = ? OR product_id = ?) AND tenant_id = ?')
            .get(soItem?.stock_item_id || null, item.product_id || null, tenantId) as any
          // ค่าขนส่ง/ค่าแพ็ค ไม่มีของให้ตัด · ตัดไปแล้วตอนยืนยัน SO ก็ไม่ตัดซ้ำ
          if (stockItem && !isServiceItem(stockItem) && !alreadyDeducted) {
            const soUnit = soItem?.unit || ''
            // stock_items.quantity is stored in base_unit, not the legacy `unit` column —
            // fall back to `unit` only when base_unit is empty (old rows).
            const stockUnit = stockItem.base_unit || stockItem.unit || ''
            let deductQty = item.quantity
            let movementNotes = `Delivered to customer`

            if (soUnit && stockUnit && normalizeUnit(soUnit) !== normalizeUnit(stockUnit)) {
              const converted = convertQuantityBidirectional(Number(item.quantity), soUnit, stockUnit, tenantId, stockItem.id, soItem?.product_name)
              if (!converted) {
                throw new Error(`ไม่พบการแปลงหน่วย ${soUnit} → ${stockUnit} สำหรับ "${stockItem.name}" กรุณาตั้งค่า Unit Conversion ก่อน`)
              }
              deductQty = converted.converted
              movementNotes = `Delivered to customer (converted: ${item.quantity} ${soUnit} → ${converted.converted.toFixed(4)} ${stockUnit}, factor: ${converted.factor})`
            }

            const needed = roundQty(Number(deductQty))
            // ขายด้วยชื่อเรียกแทน → จำชื่อรอง + จดชื่อใน stock log แบบเดียวกับยืนยัน SO
            // (ถ้า SO ตัดไปแล้ว ไม่เข้าบล็อกนี้เลย → ไม่จำ/ไม่จดซ้ำ)
            movementNotes = soldAsNote(tenantId, soItem?.product_name, stockItem, deliveryOrder.do_number, req.user!.userId) + movementNotes
            // auto-unpack ถ้า quantity ไม่พอ
            if (stockItem.quantity < needed && (stockItem.sealed_qty ?? 0) > 0) {
              const unpack = autoUnpackIfNeeded(stockItem, needed, tenantId)
              if (unpack && unpack.unpackedPacks > 0) {
                // quantity ของ stock_movements ต้องเป็น base unit (ไม่ใช่จำนวนแพ็ค) —
                // ดู unitConversion.service.ts:autoUnpackIfNeeded และ stock.routes.ts /:id/unpack
                const gained = roundQty(unpack.unpackedPacks * unpack.packFactor)
                db.prepare('UPDATE stock_items SET sealed_qty = ?, quantity = ?, updated_at = ? WHERE id = ? AND tenant_id = ?')
                  .run(unpack.sealed_qty, unpack.quantity, now, stockItem.id, tenantId)
                db.prepare(`INSERT INTO stock_movements (id, tenant_id, stock_item_id, type, quantity, movement_unit, movement_quantity, reference, notes, created_at, created_by)
                  VALUES (?, ?, ?, 'UNPACK', ?, ?, ?, ?, ?, ?, ?)`)
                  .run(generateId(), tenantId, stockItem.id, gained, stockItem.display_unit || null, unpack.unpackedPacks, `DO: ${deliveryOrder.do_number}`,
                    `แกะอัตโนมัติ ${unpack.unpackedPacks} ${stockItem.display_unit} → ${gained} ${stockUnit}`, now, req.user!.userId)
                stockItem.quantity = unpack.quantity
              }
            }

            db.prepare('UPDATE stock_items SET quantity = quantity - ?, updated_at = ? WHERE id = ? AND tenant_id = ?')
              .run(needed, now, stockItem.id, tenantId)

            // ต้นทุน ณ วินาทีตัดจริง เหมือนเส้นยืนยัน SO — เดิมเส้นนี้ไม่ลงต้นทุนขายเลย สต็อกในงบค้างสูงกว่าสต็อกจริง
            // และใบลดหนี้/ยกเลิก SO ไม่มีต้นทุนให้กลับ (issued_unit_cost ว่าง)
            const unitCost = Number(stockItem.unit_cost || 0)
            if (item.sales_order_item_id) {
              const prev = lineNetMovements(tenantId, [item.sales_order_item_id]).get(item.sales_order_item_id)?.qty || 0
              blendIssuedUnitCost(item.sales_order_item_id, Math.max(0, prev), needed, unitCost)
            }
            doCogs += needed * unitCost

            // Record stock movement — ผูกบรรทัด SO + จำนวนในหน่วยของบรรทัด ไว้ให้ใบลดหนี้/ยกเลิก SO คืนตามตัวคูณที่ตัดจริง
            db.prepare(`
              INSERT INTO stock_movements (id, tenant_id, stock_item_id, type, quantity, movement_unit, movement_quantity, source_line_id, reference, notes, created_at, created_by)
              VALUES (?, ?, ?, 'OUT', ?, ?, ?, ?, ?, ?, ?, ?)
            `).run(generateId(), tenantId, stockItem.id, needed, soUnit || null, Number(item.quantity), item.sales_order_item_id || null,
              `DO: ${deliveryOrder.do_number}`, movementNotes, now, req.user!.userId)
          }
        }

        // ลงเป็น SO_COGS ของ SO แม่ (ไม่ใช่ type ใหม่) → ยกเลิก SO / ใบลดหนี้กลับต้นทุนผ่านทางเดิมได้ครบ
        if (parentSO) postSoCogs(tenantId, deliveryOrder.sales_order_id, parentSO.so_number, doCogs,
          `ต้นทุนขาย DO ${deliveryOrder.do_number} (SO ${parentSO.so_number})`, deliveryOrder.do_number)

        // Check if all items delivered and update sales order status
        const salesOrderItems = db.prepare('SELECT * FROM sales_order_items WHERE sales_order_id = ? AND tenant_id = ?').all(deliveryOrder.sales_order_id, tenantId) as any[]
        const allDelivered = salesOrderItems.every((item: any) => item.delivered_qty >= item.quantity)
        if (allDelivered) {
          db.prepare("UPDATE sales_orders SET status = 'DELIVERED', updated_at = ? WHERE id = ? AND tenant_id = ?")
            .run(now, deliveryOrder.sales_order_id, tenantId)

          // ส่งครบแล้ว — ปิดของค้างส่งที่เปิดค้างไว้สำหรับ SO นี้ (ถ้ามี) อัตโนมัติ
          db.prepare("UPDATE backorders SET status = 'FULFILLED', updated_at = ? WHERE sales_order_id = ? AND tenant_id = ? AND status = 'PENDING'")
            .run(now, deliveryOrder.sales_order_id, tenantId)
        } else {
          // ยังส่งไม่ครบ — ออกใบค้างส่งให้เองสำหรับส่วนที่เหลือ ตรงกับข้อความ UI
          // ("ใบค้างส่งสร้างอัตโนมัติจากการส่งของบางส่วน") ไม่แตะสต็อกและไม่แตะ delivered_qty
          // ที่นี่ — ทำไปแล้วในลูปข้างบน จุดนี้แค่บันทึกยอดคงเหลือ
          const remainingItems = salesOrderItems.filter((item: any) => item.delivered_qty < item.quantity)
          if (remainingItems.length > 0) {
            const existingBO = db.prepare("SELECT id FROM backorders WHERE sales_order_id = ? AND tenant_id = ? AND status = 'PENDING'")
              .get(deliveryOrder.sales_order_id, tenantId) as any

            // ponytail: ลบ-สร้างรายการใหม่ทุกครั้งแทนการ diff ทีละแถว — ของค้างส่งมีไม่กี่รายการต่อใบ
            const boId = existingBO ? existingBO.id : generateId()
            if (existingBO) {
              db.prepare('DELETE FROM backorder_items WHERE backorder_id = ? AND tenant_id = ?').run(boId, tenantId)
              db.prepare("UPDATE backorders SET original_do_id = ?, updated_at = ? WHERE id = ? AND tenant_id = ?")
                .run(deliveryOrder.id, now, boId, tenantId)
            } else {
              const boNumber = formatDocumentNumber('BO', tenantId, 'BACKORDER', new Date().getFullYear(), 5)
              db.prepare(`
                INSERT INTO backorders (id, tenant_id, bo_number, sales_order_id, original_do_id, customer_id, status, notes, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, 'PENDING', ?, ?, ?)
              `).run(boId, tenantId, boNumber, deliveryOrder.sales_order_id, deliveryOrder.id, deliveryOrder.customer_id, '', now, now)
            }

            const insertItem = db.prepare(`
              INSERT INTO backorder_items (id, tenant_id, backorder_id, sales_order_item_id, product_id, ordered_qty, delivered_qty, remaining_qty, notes)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            `)
            for (const item of remainingItems) {
              insertItem.run(generateId(), tenantId, boId, item.id, item.product_id || null,
                item.quantity, item.delivered_qty, item.quantity - item.delivered_qty, '')
            }
          }
        }
      })

      transaction()
    } else {
      db.prepare("UPDATE delivery_orders SET status = ?, updated_at = ? WHERE id = ? AND tenant_id = ?")
        .run(status, now, req.params.id, tenantId)
    }

    const updatedDO = db.prepare('SELECT * FROM delivery_orders WHERE id = ? AND tenant_id = ?').get(req.params.id, tenantId)
    res.json({ success: true, data: updatedDO })
  } catch (error) {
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
