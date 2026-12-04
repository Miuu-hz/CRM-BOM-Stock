import { Router, Request, Response } from 'express'
import { authenticate, requireRole } from '../middleware/auth.middleware'
import db from '../db/sqlite'
import { getLimits } from '../services/subscription.service'
import { randomUUID } from 'crypto'
import { isValidImageFile, isAllowedImageExt, isAllowedImageMimetype, getSafeImageExtension } from '../utils/upload'
import multer from 'multer'
import { compressImage, PRODUCT_IMAGE } from '../utils/compressImage'
import path from 'path'
import fs from 'fs'
import { convertQuantityBidirectional, autoUnpackIfNeeded, normalizeUnit, getUnitDisplayName } from '../services/unitConversion.service'
import { roundQty, isWholeQty } from '../utils/qty'
import { ACC, ACC_META } from '../config/accountCodes'
import { getOrCreateAccount } from '../services/accounting.service'
import { formatDocumentNumber } from '../utils/id'
import { applyStockMovement, applyManualUnpack, priceToBaseUnitCost, movementGateAmount, StockMovementError, SERVICE_NO_STOCK_MESSAGE } from '../services/stockMovement.service'
import { gateOrCreate, recordAutoAction } from '../services/approvalGate.service'
import { getCostBasis, getBuyLog, getSellLog } from '../services/stockCostBasis.service'
import {
  aliasConflictMessage, dropAlias, SELLABLE_CATEGORIES, isServiceItem, aliasEnabled, listAliases, saveAlias, deleteAliasById, StockItemRefError,
} from '../services/stockItem.service'
import { getPackFactor, totalStockValue } from '../services/stockValue.service'
import { getReservedQtyMap } from '../services/stockReservation.service'

// Multer config: store in uploads/stock-images/
const uploadDir = path.join(__dirname, '..', '..', 'uploads', 'stock-images')
if (!fs.existsSync(uploadDir)) fs.mkdirSync(uploadDir, { recursive: true })

const storage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, uploadDir),
  // ห้ามใช้ req.params.id ในชื่อไฟล์: express ถอด %2F เป็น / ให้ → ..%2F.. เขียนไฟล์ออกนอก uploadDir ได้
  filename: (_req, file, cb) => {
    const ext = getSafeImageExtension(file.originalname) || '.jpg'
    cb(null, `${randomUUID()}${ext}`)
  },
})
const upload = multer({
  storage,
  limits: { fileSize: 10 * 1024 * 1024 }, // 10MB
  fileFilter: (_req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase()
    if (isAllowedImageExt(ext) && isAllowedImageMimetype(file.mimetype)) cb(null, true)
    else cb(new Error('Only image files allowed'))
  },
})

const router = Router()

// ทุก Route ต้องมี Authentication
router.use(authenticate)


function generateId() {
  return randomUUID().replace(/-/g, '').substring(0, 25)
}


/**
 * Base units contained in one display (pack) unit — e.g. 30 for a pack of eggs.
 * Returns null when the item has no separate pack unit, or when no conversion
 * rule links the two, which is exactly the case where a pack cannot be opened.
 */
/** Enrich stock item with display quantity computed from base_unit ↔ display_unit */
function enrichStockItem(item: any, tenantId: string) {
  if (!item) return item
  const baseUnit = item.base_unit || item.unit
  const displayUnit = item.display_unit || item.unit
  item.base_unit = baseUnit
  item.display_unit = displayUnit
  item.sealed_qty = item.sealed_qty ?? 0

  if (displayUnit && baseUnit && displayUnit !== baseUnit) {
    const converted = convertQuantityBidirectional(item.quantity, baseUnit, displayUnit, tenantId, item.id)
    if (converted) {
      item.display_quantity = Number(converted.converted.toFixed(4))
    } else {
      item.display_quantity = item.quantity
    }
  } else {
    item.display_quantity = item.quantity
  }

  // Pack awareness: sealed_qty counts unopened packs whose contents are real
  // stock. Anything that looks only at `quantity` reports "out of stock" while
  // full packs sit on the shelf, so expose the pack size and the true total.
  const packFactor = getPackFactor(item, tenantId)
  item.pack_factor = packFactor
  item.available_total = roundQty(item.quantity + (packFactor ? item.sealed_qty * packFactor : 0))
  item.can_unpack = item.sealed_qty > 0 && packFactor !== null

  return item
}

// Get stock statistics
router.get('/stats', async (req: Request, res: Response) => {
  try {
    const tenantId = req.user!.tenantId
    
    const totalItems = (db.prepare('SELECT COUNT(*) as count FROM stock_items WHERE tenant_id = ?').get(tenantId) as any).count
    const stockItems = db.prepare('SELECT * FROM stock_items WHERE tenant_id = ?').all(tenantId) as any[]

    // Count against what is actually usable — loose quantity plus whatever is
    // still sealed in packs — otherwise a shelf full of unopened packs is
    // reported as low stock and the owner reorders what they already have.
    const availableByItem = new Map<string, number>()
    for (const item of stockItems) {
      const packFactor = getPackFactor(item, tenantId)
      availableByItem.set(item.id, item.quantity + (packFactor ? (item.sealed_qty || 0) * packFactor : 0))
    }
    const availableOf = (item: any) => availableByItem.get(item.id) ?? item.quantity

    // บริการ (ค่าขนส่ง/ค่าแพ็ค) ไม่มีสต็อก ไม่นับเป็นของใกล้หมด
    const lowStockCount = stockItems.filter(
      (item: any) => !isServiceItem(item) && availableOf(item) <= item.min_stock
    ).length

    const criticalCount = stockItems.filter(
      (item: any) => !isServiceItem(item) && availableOf(item) <= item.min_stock * 0.3
    ).length

    // ของในสต็อกทุกชิ้นมีต้นทุนอยู่ในแถวของตัวเอง (unit_cost) อยู่แล้ว — ไม่ต้อง join
    // material_id (คอลัมน์นี้ไม่มีอยู่จริงบน stock_items อยู่ดี ของเก่าจึงได้ 0 เสมอ)
    // totalStockValue() คือสูตรเดียวที่นับของที่ยังปิดห่อ (sealed_qty) ด้วย — ที่นี่ต้องตรง
    // กับ analytics/agent/mcp/phopy-board ทุกจุดเสมอ
    const totalValue = totalStockValue(tenantId)

    res.json({
      success: true,
      data: {
        totalItems,
        lowStockCount,
        criticalCount,
        totalValue,
      },
    })
  } catch (error) {
    console.error('Get stock stats error:', error)
    res.status(500).json({ success: false, message: 'Failed to fetch stock stats' })
  }
})

// Get all stock items
// ทะเบียนการปรับสต็อก — เฟส 3 เขียน stock_adjustments ทุกครั้งที่ปรับ แต่ไม่มีทางอ่านกลับเลย
// ต้องประกาศไว้เหนือ '/:id' ไม่งั้น express จับคำว่า adjustments เป็น id
router.get('/adjustments', async (req: Request, res: Response) => {
  try {
    const tenantId = req.user!.tenantId
    const itemId = req.query.itemId ? String(req.query.itemId) : ''
    const from = req.query.from ? String(req.query.from) : ''
    const to = req.query.to ? String(req.query.to) : ''
    const limit = Math.min(Number(req.query.limit) || 200, 500)

    const where: string[] = ['a.tenant_id = ?']
    const args: any[] = [tenantId]
    if (itemId) { where.push('a.stock_item_id = ?'); args.push(itemId) }
    if (from) { where.push('a.created_at >= ?'); args.push(from) }
    if (to) { where.push('a.created_at <= ?'); args.push(to + ' 23:59:59') }

    const rows = db.prepare(`
      SELECT a.id, a.adjustment_number, a.adjustment_type, a.quantity_before, a.quantity_after,
             a.quantity_adjusted, a.unit_cost, a.total_value, a.reason, a.status, a.notes,
             a.created_by, a.created_at, a.stock_item_id,
             si.name as item_name, si.sku as item_sku,
             COALESCE(si.base_unit, si.unit) as base_unit,
             u.name as created_by_name
      FROM stock_adjustments a
      LEFT JOIN stock_items si ON si.id = a.stock_item_id
      LEFT JOIN users u ON u.email = a.created_by AND u.tenant_id = a.tenant_id
      WHERE ${where.join(' AND ')}
      ORDER BY a.created_at DESC
      LIMIT ?
    `).all(...args, limit)

    const totalDown = rows.reduce((sum: number, r: any) => sum + (r.quantity_adjusted < 0 ? Number(r.total_value) || 0 : 0), 0)
    const totalUp = rows.reduce((sum: number, r: any) => sum + (r.quantity_adjusted >= 0 ? Number(r.total_value) || 0 : 0), 0)

    res.json({ success: true, data: rows, summary: { count: rows.length, totalDown, totalUp } })
  } catch (error: any) {
    console.error('List stock adjustments error:', error)
    res.status(500).json({ success: false, message: error.message })
  }
})

router.get('/', async (req: Request, res: Response) => {
  try {
    const q = req.query.tenantId // MASTER แก้ใบสั่งงานข้ามร้าน (role อื่นใช้ร้านตัวเองเสมอ)
    const tenantId = req.user?.role === 'MASTER' && typeof q === 'string' && q && q !== 'all' ? q : req.user!.tenantId

    // sellable=1 (Sales/POS menu product picker) → only items a sale/menu may point at
    // (FINISHED/WIP/SERVICE, isSellableItem's own rule — SELLABLE_CATEGORIES is the one
    // place that rule lives). No param = old behaviour, unchanged for Stock/Purchase pages.
    const sellableOnly = req.query.sellable === '1'
    const sellableFilter = sellableOnly
      ? `AND UPPER(TRIM(si.category)) IN (${SELLABLE_CATEGORIES.map(() => '?').join(',')})`
      : ''

    const stockItems = db.prepare(`
      -- ตัด product_name/product_code ทิ้ง 2026-09-15: si.product_id ว่างทั้ง 1,541 แถว
      -- คอลัมน์จึงเป็น null เสมอ และไม่มีหน้าไหนอ่าน (Stock.tsx ใช้ si.name / si.sku)
      SELECT si.*,
             si.name as material_name, si.sku as material_code, si.unit_cost as material_unit_cost,
             mc.name as category_name
      FROM stock_items si
      -- วัตถุดิบกับสินค้าในคลังเป็นแถวเดียวกันแล้ว ชื่อ/รหัส/ต้นทุนอ่านจาก si ได้ตรง ๆ
      LEFT JOIN material_categories mc ON si.category_id = mc.id
      WHERE si.tenant_id = ?
      ${sellableFilter}
      ORDER BY si.updated_at DESC
    `).all(...(sellableOnly ? [tenantId, ...SELLABLE_CATEGORIES] : [tenantId])) as any[]

    // ยอดจองจาก SO ที่ยืนยันแล้ว (Sales Phase 2) — query เดียวทั้ง tenant · availableQty ติดลบได้ = ต้องผลิตเพิ่ม
    const reservedMap = getReservedQtyMap(tenantId)
    for (const item of stockItems) {
      item.movements = db.prepare(`
        SELECT * FROM stock_movements
        WHERE stock_item_id = ?
        ORDER BY created_at DESC
        LIMIT 5
      `).all(item.id)
      enrichStockItem(item, tenantId)
      item.onHandQty = item.available_total
      item.reservedQty = reservedMap.get(item.id) || 0
      item.availableQty = roundQty(item.onHandQty - item.reservedQty)
    }

    res.json({
      success: true,
      data: stockItems,
    })
  } catch (error) {
    console.error('Get stock items error:', error)
    res.status(500).json({ success: false, message: 'Failed to fetch stock items' })
  }
})

// ── ชื่อเรียกแทน SKU (ชื่อรอง) — ดู services/stockItem.service.ts ──
// วางก่อน GET /:id ไม่งั้น "aliases" ถูกจับเป็น id
router.get('/aliases', (req: Request, res: Response) => {
  try {
    const tenantId = req.user!.tenantId
    const stockItemId = typeof req.query.stockItemId === 'string' ? req.query.stockItemId : undefined
    res.json({ success: true, data: listAliases(tenantId, stockItemId), enabled: aliasEnabled(tenantId) })
  } catch (error) {
    console.error('List stock aliases error:', error)
    res.status(500).json({ success: false, message: 'โหลดชื่อเรียกแทนไม่สำเร็จ' })
  }
})

// สิทธิ์เท่ากับสร้าง/แก้สินค้า (POST/PUT /stock) และกฎแปลงหน่วย — แค่ authenticate (แคชเชียร์โดนกันที่ cashierScope)
// เดิม requireRole('ADMIN','MASTER','MANAGER') ทำให้ POWERUSER/USER ที่แก้สินค้าได้ กลับผูกชื่อเรียกแทนไม่ได้
router.post('/aliases', (req: Request, res: Response) => {
  try {
    const tenantId = req.user!.tenantId
    const { name, stockItemId, unit, factor } = req.body || {}
    if (typeof name !== 'string' || typeof stockItemId !== 'string') {
      return res.status(400).json({ success: false, message: 'ต้องระบุชื่อเรียกแทนและสินค้า' })
    }
    const normUnit = typeof unit === 'string' && unit.trim() ? normalizeUnit(unit) : null
    saveAlias(tenantId, { name, stockItemId, unit: normUnit, factor: factor == null ? null : Number(factor) }, req.user!.userId)
    res.json({ success: true, data: listAliases(tenantId, stockItemId) })
  } catch (error) {
    if (error instanceof StockItemRefError) return res.status(400).json({ success: false, message: error.message })
    console.error('Save stock alias error:', error)
    res.status(500).json({ success: false, message: 'บันทึกชื่อเรียกแทนไม่สำเร็จ' })
  }
})

router.delete('/aliases/:aliasId', (req: Request, res: Response) => {
  try {
    const removed = deleteAliasById(req.user!.tenantId, req.params.aliasId)
    if (!removed) return res.status(404).json({ success: false, message: 'ไม่พบชื่อเรียกแทนนี้' })
    res.json({ success: true })
  } catch (error) {
    console.error('Delete stock alias error:', error)
    res.status(500).json({ success: false, message: 'ลบชื่อเรียกแทนไม่สำเร็จ' })
  }
})

// Get stock item by ID
router.get('/:id', async (req: Request, res: Response) => {
  try {
    const tenantId = req.user!.tenantId
    
    const stock = db.prepare(`
      -- ตัด product_name/product_code ทิ้ง 2026-09-15: si.product_id ว่างทั้ง 1,541 แถว
      -- คอลัมน์จึงเป็น null เสมอ และไม่มีหน้าไหนอ่าน (Stock.tsx ใช้ si.name / si.sku)
      SELECT si.*,
             si.name as material_name, si.sku as material_code, si.unit_cost as material_unit_cost,
             mc.name as category_name
      FROM stock_items si
      -- วัตถุดิบกับสินค้าในคลังเป็นแถวเดียวกันแล้ว ชื่อ/รหัส/ต้นทุนอ่านจาก si ได้ตรง ๆ
      LEFT JOIN material_categories mc ON si.category_id = mc.id
      WHERE si.id = ? AND si.tenant_id = ?
    `).get(req.params.id, tenantId) as any

    if (!stock) {
      return res.status(404).json({
        success: false,
        message: 'Stock item not found',
      })
    }

    stock.movements = db.prepare(`
      SELECT * FROM stock_movements
      WHERE stock_item_id = ?
      ORDER BY created_at DESC
    `).all(stock.id)

    enrichStockItem(stock, tenantId)

    res.json({
      success: true,
      data: stock,
    })
  } catch (error) {
    console.error('Get stock item error:', error)
    res.status(500).json({ success: false, message: 'Failed to fetch stock item' })
  }
})

// Create stock item
router.post('/', async (req: Request, res: Response) => {
  try {
    const tenantId = req.user!.tenantId
    const { sku, gs1Barcode, name, category, unit, baseUnit, saleUnit, displayUnit, location, isPosEnabled = false, unitCost, unitPrice, purchasePrice, purchaseUnit } = req.body
    // บริการไม่มีสต็อก — ยอดยกมา/จุดสั่งซื้อเป็น 0 เสมอ ต่อให้ client ส่งมา
    const { quantity = 0, minStock = 0, maxStock = 100 } = isServiceItem({ category }) ? { quantity: 0, minStock: 0, maxStock: 0 } : req.body

    if (!sku || !name || !unit) {
      return res.status(400).json({ success: false, message: 'SKU, name and unit are required' })
    }

    // ชื่อนี้เป็นชื่อรองของสินค้าอื่นอยู่ (ยี่ห้อ B ที่ผูกเข้า SKU ยี่ห้อ A) → ถามก่อนว่าจะแยกเป็นสินค้าใหม่ไหม
    const aliasMsg = aliasConflictMessage(tenantId, name)
    if (aliasMsg && !req.body.aliasOverride) {
      return res.status(409).json({ success: false, code: 'ALIAS_CONFLICT', message: aliasMsg })
    }

    // Subscription: จำกัดจำนวนสินค้าตามแพ็กเกจ (MASTER bypass)
    // ponytail: gate เฉพาะ create path หลักนี้ — path อื่น (เช่น import) ยังไม่ถูกจำกัด
    if (req.user!.role !== 'MASTER') {
      const { maxProducts } = getLimits(tenantId)
      if (maxProducts !== null) {
        const count = (db.prepare('SELECT COUNT(*) as c FROM stock_items WHERE tenant_id = ?').get(tenantId) as any).c
        if (count >= maxProducts) {
          return res.status(403).json({
            success: false,
            code: 'PRODUCT_LIMIT',
            message: `แพ็กเกจนี้มีสินค้าได้สูงสุด ${maxProducts} รายการ กรุณาอัปเกรดแพ็กเกจ`,
          })
        }
      }
    }

    const id = generateId()
    const now = new Date().toISOString()
    const effectiveBaseUnit = normalizeUnit(baseUnit || unit)
    // `unit` (legacy column) is forced to equal base_unit on every write from now on — even
    // if the caller sent a different `unit` value — so the two columns can never drift apart
    // again (see "เลิกใช้ unit legacy" task). unitCost here is assumed to already be price per
    // base_unit: this is a direct admin form, not a purchase-unit conversion context (no
    // separate "purchased in X, priced per Y" concept exists on this endpoint).
    const normUnit = effectiveBaseUnit
    const effectiveDisplayUnit = normalizeUnit(displayUnit || unit)
    const effectiveSaleUnit = normalizeUnit(saleUnit || effectiveBaseUnit)

    // purchasePrice/purchaseUnit: what the shop owner actually knows ("1 pack = 133 บาท"),
    // as opposed to unitCost which is price-per-base-unit. When sent, this endpoint derives
    // unit_cost from them instead of trusting a caller-supplied unitCost directly. Legacy
    // callers that still send bare unitCost (no purchasePrice) keep working unchanged.
    let finalUnitCost = (unitCost !== undefined && unitCost !== null && unitCost !== '') ? Number(unitCost) : 0
    let finalPurchasePrice: number | null = null
    let finalPurchaseUnit: string | null = null
    // Catch-22: a per-item unit conversion rule can only be created once the item exists
    // (it needs the item's id), but this endpoint used to 400 before the item existed when
    // no rule was found yet. Create the item anyway — unit_cost stays 0 and the caller gets
    // a warning instead of a hard failure — so the owner can add the conversion rule, then
    // PUT the same purchasePrice again (PUT recomputes unit_cost once the rule exists).
    let unitCostWarning: string | null = null

    if (purchasePrice !== undefined && purchasePrice !== null && purchasePrice !== '') {
      const purchasePriceNum = Number(purchasePrice)
      if (!Number.isFinite(purchasePriceNum) || purchasePriceNum < 0) {
        return res.status(400).json({ success: false, message: 'purchasePrice ต้องเป็นตัวเลขมากกว่าหรือเท่ากับ 0' })
      }
      const normPurchaseUnit = normalizeUnit(purchaseUnit || effectiveBaseUnit)
      finalPurchasePrice = purchasePriceNum
      finalPurchaseUnit = normPurchaseUnit

      if (normPurchaseUnit === effectiveBaseUnit) {
        finalUnitCost = purchasePriceNum
      } else {
        const converted = convertQuantityBidirectional(1, normPurchaseUnit, effectiveBaseUnit, tenantId, id)
        if (!converted || !(converted.factor > 0)) {
          finalUnitCost = 0
          unitCostWarning = 'ตั้งกฎแปลงหน่วยแล้วแก้ราคาซื้ออีกครั้งเพื่อคำนวณต้นทุน'
        } else {
          finalUnitCost = priceToBaseUnitCost(purchasePriceNum, converted.factor, `create stock item ${normPurchaseUnit}→${effectiveBaseUnit}`)
        }
      }
    }

    db.prepare(`
      INSERT INTO stock_items (id, tenant_id, sku, gs1_barcode, name, category, quantity, unit, base_unit, sale_unit, display_unit, unit_cost, unit_price, purchase_price, purchase_unit, min_stock, max_stock, location, status, is_pos_enabled, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'ACTIVE', ?, ?, ?)
    `).run(id, tenantId, sku, gs1Barcode || null, name, category, quantity, normUnit, effectiveBaseUnit, effectiveSaleUnit, effectiveDisplayUnit, finalUnitCost, unitPrice ? Number(unitPrice) : 0, finalPurchasePrice, finalPurchaseUnit, minStock, maxStock, location || 'Main Warehouse', isPosEnabled ? 1 : 0, now, now)

    if (aliasMsg) dropAlias(tenantId, name) // ผู้ใช้เลือกแยกเป็นสินค้าใหม่ — ชื่อนี้เลิกเป็นชื่อรอง
    const item = db.prepare('SELECT * FROM stock_items WHERE id = ?').get(id)

    res.status(201).json({
      success: true,
      data: enrichStockItem(item, tenantId),
      ...(unitCostWarning ? { warning: unitCostWarning } : {}),
    })
  } catch (error: any) {
    // รหัสสินค้าซ้ำ (UNIQUE tenant_id+sku) — เดิมตอบ 500 ผู้ใช้เห็นแค่ "บันทึกไม่สำเร็จ" ไม่รู้ว่าต้องเปลี่ยนรหัส
    if (error?.code === 'SQLITE_CONSTRAINT_UNIQUE' && String(error.message).includes('stock_items.sku')) {
      const dup = db.prepare('SELECT name FROM stock_items WHERE tenant_id = ? AND sku = ?').get(req.user!.tenantId, req.body?.sku) as any
      return res.status(409).json({
        success: false, code: 'SKU_DUPLICATE',
        message: `รหัสสินค้า "${req.body?.sku}" ถูกใช้แล้ว${dup?.name ? ` กับ "${dup.name}"` : ''} — เปลี่ยนรหัสแล้วบันทึกใหม่`,
      })
    }
    console.error('Create stock item error:', error)
    res.status(500).json({ success: false, message: 'Failed to create stock item' })
  }
})

// Update stock item
router.put('/:id', async (req: Request, res: Response) => {
  try {
    const tenantId = req.user!.tenantId
    const { name, gs1Barcode, category, unit, baseUnit, saleUnit, displayUnit, minStock, maxStock, location, isPosEnabled, unitCost, unitPrice, purchasePrice, purchaseUnit } = req.body

    let currentItem = db.prepare('SELECT * FROM stock_items WHERE id = ? AND tenant_id = ?').get(req.params.id, tenantId) as any
    // Fallback: if id is a material_id, find the linked stock item
    if (!currentItem) {
      currentItem = db.prepare('SELECT * FROM stock_items WHERE id = ? AND tenant_id = ?').get(req.params.id, tenantId) as any
    }
    if (!currentItem) {
      return res.status(404).json({ success: false, message: 'Stock item not found' })
    }
    // บริการไม่มีจุดสั่งซื้อ (min/max = 0) · เปลี่ยนเป็นบริการทั้งที่ยังมีของ → ของ/มูลค่านั้นค้างในคลังแบบแตะไม่ได้อีก
    const asService = isServiceItem({ category: category ?? currentItem.category })
    if (asService && !isServiceItem(currentItem) && (Number(currentItem.quantity) || Number(currentItem.sealed_qty))) {
      return res.status(400).json({ success: false, message: `"${currentItem.name}" ยังมีสต็อก ${currentItem.quantity} ${currentItem.base_unit || currentItem.unit || ''} — ปรับสต็อกเป็น 0 ก่อนเปลี่ยนเป็นบริการ` })
    }

    const now = new Date().toISOString()

    // Keep `unit` (legacy) and `base_unit` (canonical) in lockstep: whichever of the two the
    // caller sends becomes the value written to BOTH columns — base_unit wins if both are
    // sent, since it's the source of truth going forward (see "เลิกใช้ unit legacy" task).
    // unitCost here is assumed to already be price per base_unit — same as the create
    // endpoint above (direct admin form field, no purchase-unit conversion context).
    const syncedUnit = (baseUnit || unit) ? normalizeUnit(baseUnit || unit) : undefined

    // เจ้าของร้านรู้แค่ราคาที่จ่ายจริงต่อหน่วยที่ซื้อมา ("ไข่ 1 แพ็ค 133 บาท") ไม่ใช่ราคาต่อฟอง
    // จึงเก็บ purchase_price/purchase_unit ตามที่กรอก แล้วหารเป็น unit_cost (ต่อ base_unit)
    // ให้เอง เพราะ BOM/ต้นทุนขายคำนวณจาก unit_cost เท่านั้น
    const effBaseUnit = syncedUnit || currentItem.base_unit || currentItem.unit
    let finalUnitCost: number | undefined = unitCost !== undefined ? Number(unitCost) : undefined
    let finalPurchasePrice: number | undefined = undefined
    let finalPurchaseUnit: string | undefined = undefined

    if (purchasePrice !== undefined && purchasePrice !== null && purchasePrice !== '') {
      const priceNum = Number(purchasePrice)
      if (!Number.isFinite(priceNum) || priceNum < 0) {
        return res.status(400).json({ success: false, message: 'ราคาที่ซื้อมาต้องเป็นตัวเลขตั้งแต่ 0 ขึ้นไป' })
      }
      const normPurchaseUnit = normalizeUnit(purchaseUnit || effBaseUnit)
      finalPurchasePrice = priceNum
      finalPurchaseUnit = normPurchaseUnit

      if (!effBaseUnit || normPurchaseUnit === normalizeUnit(effBaseUnit)) {
        finalUnitCost = priceNum
      } else {
        const converted = convertQuantityBidirectional(1, normPurchaseUnit, effBaseUnit, tenantId, currentItem.id)
        if (!converted || !(converted.factor > 0)) {
          // ห้ามเก็บมั่ว: ถ้าแปลงไม่ได้ ต้นทุนใน BOM จะผิดเงียบๆ แบบที่เคยเจอมาแล้ว
          return res.status(400).json({
            success: false,
            code: 'UNIT_CONVERSION_MISSING',
            message: `ไม่พบอัตราแปลงหน่วย ${getUnitDisplayName(normPurchaseUnit)} → ${getUnitDisplayName(effBaseUnit)} สำหรับ "${currentItem.name}" กรุณาตั้งค่าที่ ตั้งค่า > การแปลงหน่วย ก่อนบันทึกราคา`,
          })
        }
        finalUnitCost = priceToBaseUnitCost(priceNum, converted.factor, `update stock item ${normPurchaseUnit}→${effBaseUnit}`)
      }
    } else {
      // ถ้ามีการเปลี่ยน base_unit แต่ไม่ได้ส่ง purchasePrice มาใหม่
      // ต้องแปลง unit_cost ตามอัตราส่วน ไม่งั้นราคาเดิม (เช่น 255 บาท/ขวด) จะกลายเป็น 255 บาท/กรัม ทันที
      const oldBaseUnit = normalizeUnit(currentItem.base_unit || currentItem.unit || '')
      if (syncedUnit && oldBaseUnit && syncedUnit !== oldBaseUnit && finalUnitCost === undefined) {
        if (currentItem.purchase_price && currentItem.purchase_unit) {
          const normPUnit = normalizeUnit(currentItem.purchase_unit)
          if (normPUnit === syncedUnit) {
            finalUnitCost = Number(currentItem.purchase_price)
          } else {
            const conv = convertQuantityBidirectional(1, normPUnit, syncedUnit, tenantId, currentItem.id)
            if (conv && conv.factor > 0) {
              finalUnitCost = priceToBaseUnitCost(Number(currentItem.purchase_price), conv.factor, `rebase purchase_unit ${normPUnit}→${syncedUnit}`)
            }
          }
        }
        if (finalUnitCost === undefined && currentItem.unit_cost) {
          const conv = convertQuantityBidirectional(1, oldBaseUnit, syncedUnit, tenantId, currentItem.id)
          if (conv && conv.factor > 0) {
            finalUnitCost = priceToBaseUnitCost(Number(currentItem.unit_cost), conv.factor, `rebase unit_cost ${oldBaseUnit}→${syncedUnit}`)
          }
        }
      }
    }

    db.prepare(`
      UPDATE stock_items SET
        name = COALESCE(?, name),
        gs1_barcode = COALESCE(?, gs1_barcode),
        category = COALESCE(?, category),
        unit = COALESCE(?, unit),
        base_unit = COALESCE(?, base_unit),
        sale_unit = COALESCE(?, sale_unit),
        display_unit = COALESCE(?, display_unit),
        unit_cost = COALESCE(?, unit_cost),
        unit_price = COALESCE(?, unit_price),
        purchase_price = COALESCE(?, purchase_price),
        purchase_unit = COALESCE(?, purchase_unit),
        min_stock = COALESCE(?, min_stock),
        max_stock = COALESCE(?, max_stock),
        location = COALESCE(?, location),
        is_pos_enabled = COALESCE(?, is_pos_enabled),
        updated_at = ?
      WHERE id = ? AND tenant_id = ?
    `).run(name, gs1Barcode, category, syncedUnit, syncedUnit, saleUnit ? normalizeUnit(saleUnit) : undefined, displayUnit ? normalizeUnit(displayUnit) : undefined, finalUnitCost, unitPrice !== undefined ? Number(unitPrice) : undefined, finalPurchasePrice, finalPurchaseUnit, asService ? 0 : minStock, asService ? 0 : maxStock, location, isPosEnabled !== undefined ? (isPosEnabled ? 1 : 0) : undefined, now, req.params.id, tenantId)

    // Record price change in movements
    if (finalUnitCost !== undefined && currentItem && Number(finalUnitCost) !== Number(currentItem.unit_cost)) {
      const movId = generateId()
      db.prepare(`
        INSERT INTO stock_movements (id, tenant_id, stock_item_id, type, quantity, reference, notes, created_at, created_by)
        VALUES (?, ?, ?, 'PRICE_CHANGE', 0, '', ?, ?, ?)
      `).run(movId, tenantId, req.params.id, `ราคาเปลี่ยนจาก ฿${currentItem.unit_cost || 0} → ฿${finalUnitCost}`, now, req.user!.email)
    }

    // Always get latest stock item after update
    const stockItem = db.prepare('SELECT * FROM stock_items WHERE id = ?').get(req.params.id) as any
    const posPrice = stockItem?.unit_price || stockItem?.unit_cost || 0
    const costPrice = stockItem?.unit_cost || 0

    // Sync pos_price / cost_price whenever unitPrice or unitCost changes
    if (unitPrice !== undefined || finalUnitCost !== undefined) {
      db.prepare('UPDATE pos_menu_configs SET pos_price = ?, cost_price = ?, updated_at = ? WHERE product_id = ? AND tenant_id = ?')
        .run(posPrice, costPrice, now, req.params.id, tenantId)
    }

    // Sync with pos_menu_configs when POS enabled flag changes
    if (isPosEnabled !== undefined) {
      if (isPosEnabled) {
        // Upsert: create pos_menu_configs entry if not exists
        const existingPOS = db.prepare('SELECT id FROM pos_menu_configs WHERE product_id = ? AND tenant_id = ?').get(req.params.id, tenantId)
        if (!existingPOS) {
          const posId = generateId()
          db.prepare(`
            INSERT INTO pos_menu_configs (id, tenant_id, product_id, pos_price, cost_price, image_url, is_available, is_pos_enabled, display_order, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, 1, 1, 0, ?, ?)
          `).run(posId, tenantId, req.params.id, posPrice, costPrice, stockItem?.image_url || null, now, now)
        } else {
          db.prepare('UPDATE pos_menu_configs SET is_pos_enabled = 1, is_available = 1, pos_price = ?, cost_price = ?, updated_at = ? WHERE product_id = ? AND tenant_id = ?')
            .run(posPrice, costPrice, now, req.params.id, tenantId)
        }
      } else {
        // Disable in pos_menu_configs
        db.prepare('UPDATE pos_menu_configs SET is_pos_enabled = 0, updated_at = ? WHERE product_id = ? AND tenant_id = ?')
          .run(now, req.params.id, tenantId)
      }
    }

    res.json({
      success: true,
      data: enrichStockItem(stockItem, tenantId),
    })
  } catch (error) {
    console.error('Update stock item error:', error)
    res.status(500).json({ success: false, message: 'Failed to update stock item' })
  }
})

// Delete stock item
router.delete('/:id', requireRole('ADMIN', 'MASTER'), async (req: Request, res: Response) => {
  try {
    const tenantId = req.user!.tenantId
    
    const existing = db.prepare('SELECT id, name, sku FROM stock_items WHERE id = ? AND tenant_id = ?').get(req.params.id, tenantId) as any
    if (!existing) {
      return res.status(404).json({ success: false, message: 'ไม่พบสินค้านี้ในคลัง' })
    }

    // ตารางเหล่านี้อ้างถึง stock_items ด้วย foreign key แบบ NO ACTION — ถ้ามีแถวค้างอยู่
    // SQLite จะโยน constraint error ดิบออกมา กลายเป็น HTTP 500 ที่ผู้ใช้อ่านไม่รู้เรื่อง
    // เช็คเองก่อนลบ แล้วบอกให้ชัดว่าติดอยู่ที่ไหน จะได้ไปจัดการถูกที่
    // (stock_movements กับ pos_menu_configs เป็น CASCADE จึงไม่ต้องเช็ค)
    const REFERENCES: Array<{ label: string; sql: string }> = [
      { label: 'สูตรการผลิต (BOM) — เป็นวัตถุดิบ', sql: 'SELECT COUNT(*) c FROM bom_items WHERE material_id = ?' },
      { label: 'สูตรการผลิต (BOM) — เป็นสินค้าที่ผลิต', sql: 'SELECT COUNT(*) c FROM boms WHERE product_id = ?' },
      { label: 'สูตรเมนู POS', sql: 'SELECT COUNT(*) c FROM pos_menu_ingredients WHERE stock_item_id = ?' },
      { label: 'ประวัติตัดสต็อก POS', sql: 'SELECT COUNT(*) c FROM pos_stock_deductions WHERE stock_item_id = ?' },
      { label: 'ใบสั่งขาย', sql: 'SELECT COUNT(*) c FROM sales_order_items WHERE stock_item_id = ?' },
      { label: 'ใบเสนอราคา', sql: 'SELECT COUNT(*) c FROM quotation_items WHERE stock_item_id = ?' },
      { label: 'ใบแจ้งหนี้', sql: 'SELECT COUNT(*) c FROM invoice_items WHERE stock_item_id = ?' },
      { label: 'ใบสั่งซื้อ', sql: 'SELECT COUNT(*) c FROM purchase_order_items WHERE material_id = ?' },
      { label: 'ใบรับของ', sql: 'SELECT COUNT(*) c FROM goods_receipt_items WHERE material_id = ?' },
      { label: 'ใบสั่งผลิต', sql: 'SELECT COUNT(*) c FROM work_order_materials WHERE material_id = ?' },
      { label: 'รายการปรับสต็อก', sql: 'SELECT COUNT(*) c FROM stock_adjustments WHERE stock_item_id = ?' },
    ]

    const blockers: string[] = []
    for (const ref of REFERENCES) {
      try {
        const row = db.prepare(ref.sql).get(req.params.id) as any
        if (row && Number(row.c) > 0) blockers.push(ref.label + ' ' + row.c + ' รายการ')
      } catch (e) { /* ตารางยังไม่ถูก migrate — ข้าม */ }
    }

    if (blockers.length > 0) {
      return res.status(409).json({
        success: false,
        code: 'STOCK_ITEM_IN_USE',
        message:
          'ลบ "' + existing.name + '" ไม่ได้ เพราะถูกใช้งานอยู่ใน ' + blockers.join(', ') +
          ' — ถ้าไม่ใช้แล้ว ให้เปลี่ยนสถานะเป็น "เลิกใช้" แทนการลบ',
        blockers,
      })
    }

    // กฎแปลงหน่วยไม่มี FK จึงต้องเก็บกวาดเอง ไม่งั้นจะค้างเป็นขยะ
    const removeItem = db.transaction(() => {
      db.prepare('DELETE FROM unit_conversions WHERE material_id = ? AND tenant_id = ?').run(req.params.id, tenantId)
      db.prepare('DELETE FROM stock_items WHERE id = ? AND tenant_id = ?').run(req.params.id, tenantId)
    })
    removeItem()

    res.json({ success: true, message: 'ลบ "' + existing.name + '" ออกจากคลังแล้ว' })
  } catch (error: any) {
    console.error('Delete stock item error:', error)
    // กันเหนียว: ถ้ามีตารางอ้างถึงที่เช็คข้างบนไม่ครอบคลุม อย่าโยน 500 ดิบให้ผู้ใช้
    if (String(error?.code || '').indexOf('SQLITE_CONSTRAINT') !== -1) {
      return res.status(409).json({
        success: false,
        code: 'STOCK_ITEM_IN_USE',
        message: 'ลบสินค้านี้ไม่ได้ เพราะยังถูกอ้างถึงจากเอกสารหรือสูตรอื่นอยู่ — ให้เปลี่ยนสถานะเป็น "เลิกใช้" แทน',
      })
    }
    res.status(500).json({ success: false, message: 'ลบสินค้าไม่สำเร็จ' })
  }
})

// Record stock movement — export ให้ POST /materials/:id/stock ใช้ตัวเดียวกัน (วัตถุดิบ = แถว stock_items เดียวกัน)
// จะได้ผ่านแปลงหน่วย/ต้นทุน/บัญชี/ประตูอนุมัติชุดเดียว ไม่มีเส้นปรับสต็อกลัดอีกเส้น
export async function recordStockMovement(req: Request, res: Response) {
  try {
    const tenantId = req.user!.tenantId
    const { stockItemId, type, quantity, unit, reference, notes, unitCost, adjustReason } = req.body

    if (!stockItemId || !type || quantity === undefined || quantity === null) {
      return res.status(400).json({ success: false, message: 'Missing required fields' })
    }
    // type อื่นเคยบันทึก movement แต่ไม่ขยับยอด · quantity ไม่ใช่ตัวเลข/ติดลบ → ยอดกลายเป็น NaN/ผิดทิศ
    if (!['IN', 'OUT', 'ADJUST'].includes(type) || !Number.isFinite(Number(quantity)) || Number(quantity) < 0) {
      return res.status(400).json({ success: false, message: 'ต้องระบุประเภท (IN/OUT/ADJUST) และจำนวนที่ไม่ติดลบ' })
    }

    // ประตูอนุมัติ: ถ้าหมวด "ปรับ/เปลี่ยนสต็อก" ถูกเปิดไว้สำหรับ role นี้ ให้เก็บคำขอไว้
    // แล้วยังไม่ขยับของ — จะขยับจริงตอนเจ้าของกดอนุมัติใน executeApprovedAction()
    const item = db.prepare('SELECT name, category, quantity, unit, base_unit, unit_cost FROM stock_items WHERE id = ? AND tenant_id = ?')
      .get(stockItemId, tenantId) as any
    if (!item) {
      return res.status(404).json({ success: false, message: 'Stock item not found' })
    }
    // เช็คก่อนเข้าประตูอนุมัติ ไม่งั้นได้คำขออนุมัติที่อนุมัติแล้วก็ทำไม่ได้
    if (isServiceItem(item)) return res.status(400).json({ success: false, message: SERVICE_NO_STOCK_MESSAGE(item.name) })

    // ข้อความในลิสต์แจ้งเตือน/ประวัติ ต้องอ่านจบในบรรทัดเดียว: ของอะไร จากเท่าไหร่เป็นเท่าไหร่ เพราะอะไร
    // (ชื่อคนทำไม่ต้องใส่ซ้ำ — หน้าเว็บโชว์ requester_name คู่กับข้อความอยู่แล้ว)
    const qtyText = (n: number) => Number(n).toLocaleString('th-TH', { maximumFractionDigits: 4 })
    const currentQty = Number(item.quantity) || 0
    const entered = Number(quantity) || 0
    const baseUnit = item.base_unit || item.unit || ''
    const enteredUnit = unit || baseUnit
    // เทียบตัวเลขก่อน/หลังได้เฉพาะตอนหน่วยตรงกัน ไม่งั้นต้องแปลงหน่วยก่อนซึ่งยังไม่เกิดตอนนี้
    const sameUnit = String(enteredUnit) === String(baseUnit)
    const reason = String(notes || reference || '').trim()

    let whatChanged: string
    if (type === 'ADJUST') {
      whatChanged = sameUnit
        ? `สินค้า ${item.name} ถูกปรับ ${qtyText(currentQty)} เป็น ${qtyText(entered)} ${baseUnit}`
        : `สินค้า ${item.name} ถูกปรับเป็น ${qtyText(entered)} ${enteredUnit}`
    } else if (type === 'IN') {
      whatChanged = sameUnit
        ? `สินค้า ${item.name} รับเข้า ${qtyText(entered)} ${baseUnit} (${qtyText(currentQty)} → ${qtyText(currentQty + entered)})`
        : `สินค้า ${item.name} รับเข้า ${qtyText(entered)} ${enteredUnit}`
    } else {
      whatChanged = sameUnit
        ? `สินค้า ${item.name} ตัดออก ${qtyText(entered)} ${baseUnit} (${qtyText(currentQty)} → ${qtyText(currentQty - entered)})`
        : `สินค้า ${item.name} ตัดออก ${qtyText(entered)} ${enteredUnit}`
    }
    const stockDescription = reason ? `${whatChanged} เนื่องจาก ${reason}` : whatChanged
    // มูลค่าของที่จะขยับ — ประตูอนุมัติเอาตัวเลขนี้ไปเทียบกับ auto_approve_threshold
    // เดิมไม่เคยส่งเลย amount จึงเป็น 0 ตลอด แปลว่าตั้งวงเงินไว้เท่าไรการปรับสต็อกก็ผ่านหมด
    const gateAmount = movementGateAmount(tenantId, { ...item, id: stockItemId }, type, entered, String(enteredUnit))
    const gateArgs = {
      tenantId,
      user: req.user! as any,
      category: 'stock_adjust' as const,
      amount: gateAmount,
      refType: 'stock_items',
      refId: stockItemId,
      description: stockDescription,
      // adjustReason ต้องอยู่ใน payload ด้วย ไม่งั้นพอผ่านด่านอนุมัติแล้วเหตุผลหายเกลี้ยง
      payload: { stockItemId, type, quantity, unit, reference, notes, unitCost, adjustReason },
    }
    const pending = gateOrCreate(gateArgs)
    if (pending) {
      return res.status(202).json({
        success: true,
        pending_approval: true,
        request_number: pending.request_number,
        message: `ส่งคำขออนุมัติแล้ว (${pending.request_number}) สต๊อกจะเปลี่ยนเมื่อผู้อนุมัติยืนยัน`,
      })
    }

    const updatedItem = applyStockMovement(tenantId, req.user!.email, {
      stockItemId, type, quantity, unit, reference, notes, unitCost, adjustReason,
    })
    recordAutoAction(gateArgs)

    res.json({
      success: true,
      data: enrichStockItem(updatedItem, tenantId),
    })
  } catch (error: any) {
    if (error instanceof StockMovementError) {
      const status = error.code === 'STOCK_ITEM_NOT_FOUND' ? 404 : 400
      return res.status(status).json({ success: false, message: error.message })
    }
    console.error('Record movement error:', error)
    res.status(500).json({ success: false, message: 'Failed to record movement' })
  }
}
router.post('/movement', recordStockMovement)

// Get movements for a stock item
router.get('/:id/movements', async (req: Request, res: Response) => {
  try {
    const tenantId = req.user!.tenantId
    const movements = db.prepare(`
      SELECT * FROM stock_movements
      WHERE stock_item_id = ? AND tenant_id = ?
      ORDER BY created_at DESC
    `).all(req.params.id, tenantId)
    res.json({ success: true, data: movements })
  } catch (error) {
    res.status(500).json({ success: false, message: 'Failed to fetch movements' })
  }
})

// Upload image for stock item
router.post('/:id/image', (req: Request, res: Response, next: any) => {
  upload.single('image')(req, res, (err: any) => {
    if (err?.code === 'LIMIT_FILE_SIZE') {
      return res.status(400).json({ success: false, message: 'ไฟล์ใหญ่เกินไป (สูงสุด 10MB)' })
    }
    if (err) return res.status(400).json({ success: false, message: err.message })
    next()
  })
}, async (req: Request, res: Response) => {
  try {
    const tenantId = req.user!.tenantId
    const file = req.file
    if (!file) return res.status(400).json({ success: false, message: 'No image file provided' })

    // multer เขียนไฟล์ลงดิสก์ไปแล้วก่อนถึงตรงนี้ — ทุกทางที่ไม่รับต้องลบทิ้ง ไม่งั้นไฟล์ที่ยังไม่ตรวจเนื้อในค้างอยู่ใน /uploads (เปิดสาธารณะ)
    const fullPath = path.join(uploadDir, file.filename)
    const existing = db.prepare('SELECT * FROM stock_items WHERE id = ? AND tenant_id = ?').get(req.params.id, tenantId) as any
    if (!existing) {
      try { fs.unlinkSync(fullPath) } catch { /* ignore */ }
      return res.status(404).json({ success: false, message: 'Stock item not found' })
    }

    // Reject files whose content does not match an allowed image type.
    if (!isValidImageFile(fullPath)) {
      try { fs.unlinkSync(fullPath) } catch { /* ignore */ }
      return res.status(400).json({ success: false, message: 'Invalid image file' })
    }

    // รูปจากมือถือ 3-5MB → เหลือ ≤150KB ด้านยาว 800px (ชื่อไฟล์เป็น uuid เปลี่ยนนามสกุลเป็น .jpg ได้เลย)
    const small = await compressImage(fs.readFileSync(fullPath), PRODUCT_IMAGE)
    if (small) {
      const jpgName = path.parse(file.filename).name + small.ext
      fs.writeFileSync(path.join(uploadDir, jpgName), small.buffer)
      if (jpgName !== file.filename) fs.unlinkSync(fullPath)
      file.filename = jpgName
    }

    if (existing.image_url) {
      const baseDir = path.resolve(__dirname, '..', '..', 'uploads')
      const oldPath = path.resolve(baseDir, existing.image_url.replace(/^\//, ''))
      if (oldPath.startsWith(baseDir)) try { fs.unlinkSync(oldPath) } catch { /* file already gone */ }
    }

    const imageUrl = `/uploads/stock-images/${file.filename}`
    const now = new Date().toISOString()

    db.prepare('UPDATE stock_items SET image_url = ?, updated_at = ? WHERE id = ? AND tenant_id = ?')
      .run(imageUrl, now, req.params.id, tenantId)

    // Sync image to pos_menu_configs
    db.prepare('UPDATE pos_menu_configs SET image_url = ?, updated_at = ? WHERE product_id = ? AND tenant_id = ?')
      .run(imageUrl, now, req.params.id, tenantId)

    res.json({ success: true, data: { image_url: imageUrl } })
  } catch (error) {
    console.error('Upload image error:', error)
    res.status(500).json({ success: false, message: 'Failed to upload image' })
  }
})

// Delete image for stock item
router.delete('/:id/image', requireRole('ADMIN', 'MASTER', 'MANAGER'), async (req: Request, res: Response) => {
  try {
    const tenantId = req.user!.tenantId
    const existing = db.prepare('SELECT * FROM stock_items WHERE id = ? AND tenant_id = ?').get(req.params.id, tenantId) as any
    if (!existing) return res.status(404).json({ success: false, message: 'Stock item not found' })

    if (existing.image_url) {
      const baseDir = path.resolve(__dirname, '..', '..', 'uploads')
      const filePath = path.resolve(baseDir, existing.image_url.replace(/^\//, ''))
      if (filePath.startsWith(baseDir)) try { fs.unlinkSync(filePath) } catch { /* file already gone */ }
    }

    const now = new Date().toISOString()
    db.prepare('UPDATE stock_items SET image_url = NULL, updated_at = ? WHERE id = ? AND tenant_id = ?').run(now, req.params.id, tenantId)
    db.prepare('UPDATE pos_menu_configs SET image_url = NULL, updated_at = ? WHERE product_id = ? AND tenant_id = ?')
      .run(now, req.params.id, tenantId)

    res.json({ success: true })
  } catch (error) {
    res.status(500).json({ success: false, message: 'Failed to delete image' })
  }
})

// ===================================================================
// POST /:id/unpack — แกะแพ็คด้วยมือ
// ===================================================================
// sealed_qty holds unopened packs; their contents only become usable stock
// once a pack is opened. Production, delivery and POS unpack automatically,
// but nothing let a human open a pack on purpose — so packs sat untouched
// while the item showed as out of stock.
router.post('/:id/unpack', async (req: Request, res: Response) => {
  try {
    const tenantId = req.user!.tenantId
    const stockItemId = req.params.id
    const packs = Number(req.body?.packs)

    if (!Number.isFinite(packs) || packs <= 0 || !isWholeQty(packs)) {
      return res.status(400).json({ success: false, message: 'จำนวนแพ็คที่จะแกะต้องเป็นจำนวนเต็มมากกว่า 0' })
    }

    const item = db.prepare('SELECT id, name, sealed_qty, display_unit, unit, base_unit, quantity, unit_cost FROM stock_items WHERE id = ? AND tenant_id = ?').get(stockItemId, tenantId) as any
    if (!item) return res.status(404).json({ success: false, message: 'ไม่พบสินค้านี้ในคลัง' })

    // ประตูอนุมัติ: แกะแพ็คคือการขยับตัวเลขสต็อก (sealed_qty → quantity) เหมือน POST /movement
    // เป๊ะๆ จึงใช้หมวดเดียวกัน (stock_adjust) — แต่ refType แยกเป็น 'stock_unpack' เพราะ payload/
    // ฟังก์ชันที่ executeApprovedAction ต้องเรียกตอนอนุมัติเป็นคนละตัวจาก 'stock_items' (movement)
    // ตรวจสิทธิ์/ความถูกต้องของจำนวนแพ็คจริงเกิดตอนรัน applyManualUnpack (ตอนกดตรง หรือตอนอนุมัติ)
    // เดียวกับที่ POST /movement ปล่อยให้ applyStockMovement เป็นคนเช็คตอน execute จริง
    const displayUnit = item.display_unit || item.unit || ''
    const gateArgs = {
      tenantId,
      user: req.user! as any,
      category: 'stock_adjust' as const,
      refType: 'stock_unpack',
      refId: stockItemId,
      // มูลค่าของในแพ็คที่กำลังจะแกะ — ไม่ส่งไปประตูจะเทียบวงเงินกับ 0 แล้วผ่านทุกใบ
      amount: movementGateAmount(tenantId, item, 'OUT', packs, displayUnit),
      description: `แกะแพ็ค ${item.name}: ${packs} ${displayUnit} (ที่ยังไม่แกะเหลือ ${item.sealed_qty || 0} ${displayUnit})`,
      payload: { stockItemId, packs },
    }
    const pending = gateOrCreate(gateArgs)
    if (pending) {
      return res.status(202).json({
        success: true,
        pending_approval: true,
        request_number: pending.request_number,
        message: `ส่งคำขออนุมัติแล้ว (${pending.request_number}) สต๊อกจะเปลี่ยนเมื่อผู้อนุมัติยืนยัน`,
      })
    }

    const { item: updatedItem, packFactor, baseUnit, displayUnit: resultDisplayUnit } =
      applyManualUnpack(tenantId, req.user!.email, { stockItemId, packs })
    recordAutoAction(gateArgs)

    // Re-fetch and run through the same enrichStockItem() the list/detail
    // endpoints use, so the screen can apply this response to its state
    // directly (quantity, sealed_qty, available_total, can_unpack, ...)
    // without a refetch, and never drifts from what GET /stock reports.
    const enriched = enrichStockItem(updatedItem, tenantId)

    res.json({
      success: true,
      data: {
        ...enriched,
        id: stockItemId,
        unpackedPacks: packs,
        packFactor,
        baseUnit,
        baseLabel: getUnitDisplayName(baseUnit),
        displayUnit: resultDisplayUnit,
        displayLabel: getUnitDisplayName(resultDisplayUnit),
      },
    })
  } catch (error: any) {
    if (error instanceof StockMovementError) {
      const status = error.code === 'STOCK_ITEM_NOT_FOUND' ? 404
        : error.code === 'SEALED_CHANGED' ? 409
        : 400
      return res.status(status).json({ success: false, message: error.message })
    }
    console.error('Unpack stock error:', error)
    res.status(500).json({ success: false, message: 'แกะแพ็คไม่สำเร็จ' })
  }
})


// ต้นทุนถ่วงน้ำหนักจากทุกครั้งที่ของชิ้นนี้ถูกซื้อเข้ามา + ที่มาให้ตรวจได้
// ใช้ทั้งในการ์ด "ทุนเฉลี่ย" หน้ารายละเอียด และตอนตีมูลค่าส่วนต่างในหน้าปรับสต็อก
router.get('/:id/cost-basis', (req: Request, res: Response) => {
  try {
    res.json({ success: true, data: getCostBasis(req.user!.tenantId, req.params.id) })
  } catch (error) {
    console.error('Get cost basis error:', error)
    res.status(500).json({ success: false, message: 'Failed to compute cost basis' })
  }
})

// ประวัติราคา แยกฝั่งซื้อ/ขาย
// ฝั่งขายบางแถวไม่มีราคาจริง ๆ (POS เก็บราคาที่ระดับเมนู ไม่ใช่วัตถุดิบ) คืน price = null
// ให้หน้าเว็บอธิบายเอง ดีกว่าเดาตัวเลขมาใส่แล้วคนอ่านเข้าใจผิด
router.get('/:id/price-log', (req: Request, res: Response) => {
  try {
    const tenantId = req.user!.tenantId
    const side = req.query.side === 'sell' ? 'sell' : 'buy'
    const rows = side === 'sell' ? getSellLog(tenantId, req.params.id) : getBuyLog(tenantId, req.params.id)
    res.json({ success: true, data: { side, rows } })
  } catch (error) {
    console.error('Get price log error:', error)
    res.status(500).json({ success: false, message: 'Failed to load price log' })
  }
})

export default router
