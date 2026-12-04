import { describe, it, expect } from 'vitest'
import Database from 'better-sqlite3'
import db from './sqlite'
import { applySchema } from './schema'
import { runMigrations } from './migrations'
import { generateId, formatDocumentNumber } from '../utils/id'
import { DOC_NUMBER_TABLES } from '../utils/docSeq'
import { ACC, ACC_META } from '../config/accountCodes'
import { phoneDigits } from '../utils/phone'
import { SalesPhase2Error } from '../types/salesPhase2'

function colNames(conn: any, table: string): string[] {
  return (conn.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map(c => c.name)
}

function createMemoryDb(): any {
  const mem: any = new Database(':memory:')
  mem.pragma('foreign_keys = ON')
  mem.function('phone_digits', { deterministic: true }, (p: unknown) => phoneDigits(p))
  return mem
}

describe('Sales Phase 2+3 schema, migrations, rebuilds & legacy backfill (T0)', () => {
  it('1. creates new tables, columns, indexes, ACC_META entry, doc sequences, and shared error class', () => {
    const tables = (
      db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>
    ).map(r => r.name)
    expect(tables).toContain('sales_order_edit_logs')
    expect(tables).toContain('advance_receipts')
    expect(tables).toContain('advance_applications')
    expect(tables).toContain('_migrations')

    expect(colNames(db, 'sales_orders')).toEqual(
      expect.arrayContaining(['legacy_stock_deducted', 'advance_received_amount', 'advance_applied_amount'])
    )
    expect(colNames(db, 'sales_order_items')).toEqual(
      expect.arrayContaining(['reserved_qty', 'invoiced_qty'])
    )
    expect(colNames(db, 'delivery_order_items')).toEqual(
      expect.arrayContaining(['sales_order_item_id', 'base_qty', 'unit_price', 'discount_percent'])
    )
    expect(colNames(db, 'invoices')).toEqual(
      expect.arrayContaining([
        'delivery_order_id',
        'gross_tax_amount',
        'advance_applied_amount',
        'advance_base_amount',
        'advance_vat_amount',
      ])
    )
    expect(colNames(db, 'invoice_items')).toEqual(
      expect.arrayContaining(['sales_order_item_id', 'delivery_order_item_id'])
    )

    const cnInfo = db.prepare('PRAGMA table_info(credit_notes)').all() as Array<{ name: string; notnull: number }>
    expect(cnInfo.find(c => c.name === 'invoice_id')?.notnull).toBe(0)
    expect(cnInfo.map(c => c.name)).toEqual(
      expect.arrayContaining(['advance_receipt_id', 'sales_order_id', 'settlement_choice'])
    )

    const indexes = (
      db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all() as Array<{ name: string }>
    ).map(r => r.name)
    expect(indexes).toEqual(
      expect.arrayContaining([
        'idx_invoices_active_do',
        'idx_soi_tenant_stock_reserved',
        'idx_so_edit_logs_so',
        'idx_adv_receipts_so',
        'idx_adv_apps_invoice',
        'idx_adv_apps_adv',
      ])
    )

    expect(ACC_META[ACC.DEFERRED_REVENUE]).toEqual({
      name: 'รายได้รับล่วงหน้า',
      type: 'LIABILITY',
      category: 'DEFERRED',
      normalBalance: 'CREDIT',
    })
    expect(ACC_META[ACC.RAW_MATERIAL]?.name).toBe('สต็อกวัตถุดิบ')
    expect(ACC_META[ACC.INVENTORY]?.name).toBe('สต็อกสินค้า')

    expect(DOC_NUMBER_TABLES).toContainEqual(['ADVANCE_RECEIPT', 'advance_receipts'])
    const tenantId = generateId()
    expect(formatDocumentNumber('ADV', tenantId, 'ADVANCE_RECEIPT', 202612, 4)).toBe('ADV-202612-0001')

    const err = new SalesPhase2Error(400, 'DO_STOCK_SHORT', 'ของไม่พอ', { items: [] })
    expect(err.status).toBe(400)
    expect(err.code).toBe('DO_STOCK_SHORT')
    expect(err.message).toBe('ของไม่พอ')
  })

  it('2. running runMigrations() a second time is idempotent (throws nothing and changes nothing)', () => {
    const markerBefore = db
      .prepare("SELECT key, applied_at FROM _migrations WHERE key = 'sales_phase2_legacy_backfill_v1'")
      .get() as { key: string; applied_at: string } | undefined
    expect(markerBefore?.key).toBe('sales_phase2_legacy_backfill_v1')

    const cnColsBefore = db.prepare('PRAGMA table_info(credit_notes)').all()
    const paSqlBefore = (
      db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='payment_attachments'").get() as any
    )?.sql

    expect(() => runMigrations()).not.toThrow()
    expect(() => runMigrations(db)).not.toThrow()

    const markerAfter = db
      .prepare("SELECT key, applied_at FROM _migrations WHERE key = 'sales_phase2_legacy_backfill_v1'")
      .get() as { key: string; applied_at: string } | undefined
    expect(markerAfter).toEqual(markerBefore)
    expect(db.prepare('PRAGMA table_info(credit_notes)').all()).toEqual(cnColsBefore)
    const paSqlAfter = (
      db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='payment_attachments'").get() as any
    )?.sql
    expect(paSqlAfter).toBe(paSqlBefore)
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1)
  })

  it('3. credit_notes & payment_attachments rebuild preserves existing rows, allows advance_receipt_id-only CN, and rejects both NULL', () => {
    const mem = createMemoryDb()
    try {
      applySchema(mem)
      // Simulate pre-Phase-2 schema for credit_notes (invoice_id NOT NULL, no advance_receipt_id)
      // and payment_attachments (without ADVANCE_RECEIPT in ref_type CHECK)
      mem.pragma('foreign_keys = OFF')
      mem.exec(`
        DROP TABLE credit_notes;
        CREATE TABLE credit_notes (
          id TEXT PRIMARY KEY,
          tenant_id TEXT,
          cn_number TEXT NOT NULL,
          invoice_id TEXT NOT NULL,
          customer_id TEXT NOT NULL,
          credit_date TEXT DEFAULT CURRENT_TIMESTAMP,
          reason TEXT NOT NULL,
          reason_code TEXT,
          subtotal REAL DEFAULT 0,
          tax_rate REAL DEFAULT 7,
          tax_amount REAL DEFAULT 0,
          total_amount REAL DEFAULT 0,
          balance_applied REAL,
          status TEXT DEFAULT 'DRAFT',
          notes TEXT,
          created_by TEXT,
          created_at TEXT DEFAULT CURRENT_TIMESTAMP,
          updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY (invoice_id) REFERENCES invoices(id),
          FOREIGN KEY (customer_id) REFERENCES customers(id),
          UNIQUE(tenant_id, cn_number)
        );
        DROP TABLE payment_attachments;
        CREATE TABLE payment_attachments (
          id TEXT PRIMARY KEY,
          tenant_id TEXT NOT NULL,
          ref_type TEXT NOT NULL CHECK(ref_type IN ('RECEIPT', 'SUPPLIER_PAYMENT', 'POS_PAYMENT', 'INVOICE')),
          ref_id TEXT NOT NULL,
          file_path TEXT NOT NULL,
          original_name TEXT NOT NULL,
          file_size INTEGER,
          uploaded_by TEXT,
          created_at TEXT NOT NULL
        );
      `)
      mem.pragma('foreign_keys = ON')

      const tenantId = generateId()
      const customerId = generateId()
      const soId = generateId()
      const invoiceId = generateId()
      const existingCnId = generateId()
      const existingAttId = generateId()

      mem.prepare(`
        INSERT INTO customers (id, code, name, type, contact_name, email, phone, city, tenant_id)
        VALUES (?, 'CUS-001', 'ลูกค้าทดสอบ', 'RETAIL', 'สมชาย', 'c@example.com', '0812345678', 'BKK', ?)
      `).run(customerId, tenantId)

      mem.prepare(`
        INSERT INTO sales_orders (id, tenant_id, so_number, customer_id, total_amount, status)
        VALUES (?, ?, 'SO-PRE-001', ?, 1070, 'CONFIRMED')
      `).run(soId, tenantId, customerId)

      mem.prepare(`
        INSERT INTO invoices (id, tenant_id, invoice_number, sales_order_id, customer_id, subtotal, tax_rate, tax_amount, total_amount, balance_amount, status)
        VALUES (?, ?, 'INV-PRE-001', ?, ?, 1000, 7, 70, 1070, 1070, 'ISSUED')
      `).run(invoiceId, tenantId, soId, customerId)

      mem.prepare(`
        INSERT INTO credit_notes (id, tenant_id, cn_number, invoice_id, customer_id, reason, reason_code, subtotal, tax_rate, tax_amount, total_amount, balance_applied, status)
        VALUES (?, ?, 'CN-PRE-001', ?, ?, 'ลดราคาตามข้อตกลง', 'PRICE_ERROR', 100, 7, 7, 107, 107, 'ISSUED')
      `).run(existingCnId, tenantId, invoiceId, customerId)

      mem.prepare(`
        INSERT INTO payment_attachments (id, tenant_id, ref_type, ref_id, file_path, original_name, file_size, created_at)
        VALUES (?, ?, 'RECEIPT', 'rc-1', 'slip.jpg', 'slip.jpg', 1024, datetime('now'))
      `).run(existingAttId, tenantId)

      runMigrations(mem)

      expect(mem.pragma('foreign_keys', { simple: true })).toBe(1)

      // Existing credit_notes row survives rebuild with all columns intact
      const survivedCn = mem.prepare('SELECT * FROM credit_notes WHERE id = ?').get(existingCnId) as any
      expect(survivedCn).toBeTruthy()
      expect(survivedCn.invoice_id).toBe(invoiceId)
      expect(survivedCn.advance_receipt_id).toBeNull()
      expect(survivedCn.cn_number).toBe('CN-PRE-001')
      expect(survivedCn.reason_code).toBe('PRICE_ERROR')
      expect(survivedCn.total_amount).toBe(107)
      expect(survivedCn.balance_applied).toBe(107)

      // Existing payment_attachments row survives and ADVANCE_RECEIPT is now allowed
      const survivedAtt = mem.prepare('SELECT * FROM payment_attachments WHERE id = ?').get(existingAttId) as any
      expect(survivedAtt?.original_name).toBe('slip.jpg')

      const advId = generateId()
      mem.prepare(`
        INSERT INTO advance_receipts (
          id, tenant_id, advance_number, sales_order_id, customer_id, receipt_date,
          payment_method, subtotal_amount, tax_rate, vat_inclusive, tax_amount,
          total_amount, remaining_amount, remaining_base, remaining_vat, status
        ) VALUES (?, ?, 'ADV-202612-0001', ?, ?, '2026-12-01', 'TRANSFER', 500, 7, 1, 35, 535, 535, 500, 35, 'ISSUED')
      `).run(advId, tenantId, soId, customerId)

      expect(() =>
        mem.prepare(`
          INSERT INTO payment_attachments (id, tenant_id, ref_type, ref_id, file_path, original_name, file_size, created_at)
          VALUES (?, ?, 'ADVANCE_RECEIPT', ?, 'adv-slip.jpg', 'adv-slip.jpg', 2048, datetime('now'))
        `).run(generateId(), tenantId, advId)
      ).not.toThrow()

      // Row with invoice_id NULL and advance_receipt_id set inserts fine
      const advCnId = generateId()
      expect(() =>
        mem.prepare(`
          INSERT INTO credit_notes (
            id, tenant_id, cn_number, invoice_id, advance_receipt_id, sales_order_id, settlement_choice,
            customer_id, reason, reason_code, subtotal, tax_rate, tax_amount, total_amount, status
          ) VALUES (?, ?, 'CN-ADV-001', NULL, ?, ?, 'CUSTOMER_CREDIT', ?, 'ลดยอดมัดจำ', 'AGREED_RETURN', 100, 7, 7, 107, 'ISSUED')
        `).run(advCnId, tenantId, advId, soId, customerId)
      ).not.toThrow()

      const advCn = mem.prepare('SELECT * FROM credit_notes WHERE id = ?').get(advCnId) as any
      expect(advCn.invoice_id).toBeNull()
      expect(advCn.advance_receipt_id).toBe(advId)
      expect(advCn.settlement_choice).toBe('CUSTOMER_CREDIT')

      // Row with BOTH invoice_id NULL and advance_receipt_id NULL is rejected
      expect(() =>
        mem.prepare(`
          INSERT INTO credit_notes (
            id, tenant_id, cn_number, invoice_id, advance_receipt_id, customer_id, reason, subtotal, tax_rate, tax_amount, total_amount, status
          ) VALUES (?, ?, 'CN-BAD-001', NULL, NULL, ?, 'ผิดกฎ', 100, 7, 7, 107, 'DRAFT')
        `).run(generateId(), tenantId, customerId)
      ).toThrow()

      expect(mem.prepare('PRAGMA foreign_key_check').all()).toEqual([])
    } finally {
      mem.close()
    }
  })

  it('4. legacy backfill marks every pre-deploy confirmed SO (with or without movements) as legacy_stock_deducted = 1, reserved_qty = 0, once', () => {
    const tenantId = generateId()
    const customerId = generateId()
    const stockItemId = generateId()
    const legacySoId = generateId()
    const legacySoNumber = 'SO-LEG-' + legacySoId.slice(0, 8)
    const legacyLineId = generateId()
    const openSoId = generateId()
    const openSoNumber = 'SO-OPEN-' + openSoId.slice(0, 8)
    const openLineId = generateId()

    db.prepare(`
      INSERT INTO customers (id, code, name, type, contact_name, email, phone, city, tenant_id)
      VALUES (?, ?, 'ลูกค้าเก่า', 'RETAIL', 'ก', 'leg@example.com', '0890000000', 'BKK', ?)
    `).run(customerId, 'CUS-' + customerId.slice(0, 8), tenantId)

    db.prepare(`
      INSERT INTO stock_items (id, tenant_id, sku, name, category, quantity, unit, base_unit, sale_unit, display_unit, location, status)
      VALUES (?, ?, ?, 'ที่นอน 6 ฟุต', 'FINISHED', 10, 'pcs', 'pcs', 'pcs', 'pcs', 'WH-1', 'ACTIVE')
    `).run(stockItemId, tenantId, 'SKU-' + stockItemId.slice(0, 8))

    // Pre-deploy CONFIRMED SO that already deducted stock at confirm time
    db.prepare(`
      INSERT INTO sales_orders (id, tenant_id, so_number, customer_id, total_amount, status, legacy_stock_deducted)
      VALUES (?, ?, ?, ?, 5000, 'CONFIRMED', 0)
    `).run(legacySoId, tenantId, legacySoNumber, customerId)

    db.prepare(`
      INSERT INTO sales_order_items (id, tenant_id, sales_order_id, stock_item_id, product_name, quantity, delivered_qty, reserved_qty, unit, unit_price, total_price)
      VALUES (?, ?, ?, ?, 'ที่นอน 6 ฟุต', 5, 0, 5, 'pcs', 1000, 5000)
    `).run(legacyLineId, tenantId, legacySoId, stockItemId)

    db.prepare(`
      INSERT INTO stock_movements (id, tenant_id, stock_item_id, type, quantity, source_line_id, reference, notes, created_by)
      VALUES (?, ?, ?, 'OUT', 5, ?, ?, 'ขายสินค้า SO', 'system')
    `).run(generateId(), tenantId, stockItemId, legacyLineId, `SO: ${legacySoNumber}`)

    // Pre-deploy CONFIRMED SO without stock_movements (old rule still counts it as deducted → legacy)
    db.prepare(`
      INSERT INTO sales_orders (id, tenant_id, so_number, customer_id, total_amount, status, legacy_stock_deducted)
      VALUES (?, ?, ?, ?, 2400, 'CONFIRMED', 0)
    `).run(openSoId, tenantId, openSoNumber, customerId)

    db.prepare(`
      INSERT INTO sales_order_items (id, tenant_id, sales_order_id, stock_item_id, product_name, quantity, delivered_qty, reserved_qty, unit, unit_price, total_price)
      VALUES (?, ?, ?, ?, 'ที่นอน 6 ฟุต', 2, 0, 0, 'dozen', 1200, 2400)
    `).run(openLineId, tenantId, openSoId, stockItemId)

    // Remove the backfill marker to simulate first boot on pre-deploy rows
    db.prepare("DELETE FROM _migrations WHERE key = 'sales_phase2_legacy_backfill_v1'").run()
    runMigrations()

    const legacySo = db.prepare('SELECT legacy_stock_deducted FROM sales_orders WHERE id = ?').get(legacySoId) as any
    const legacyLine = db.prepare('SELECT reserved_qty FROM sales_order_items WHERE id = ?').get(legacyLineId) as any
    expect(legacySo.legacy_stock_deducted).toBe(1)
    expect(legacyLine.reserved_qty).toBe(0)

    const openSo = db.prepare('SELECT legacy_stock_deducted FROM sales_orders WHERE id = ?').get(openSoId) as any
    const openLine = db.prepare('SELECT reserved_qty FROM sales_order_items WHERE id = ?').get(openLineId) as any
    // Old rule treated every confirmed SO as deducted — even with no movement row (seeded data)
    expect(openSo.legacy_stock_deducted).toBe(1)
    expect(openLine.reserved_qty).toBe(0)

    // Guarded by _migrations marker: changing reserved_qty manually and running runMigrations() again does NOT overwrite
    db.prepare('UPDATE sales_order_items SET reserved_qty = 10 WHERE id = ?').run(openLineId)
    runMigrations()
    const afterSecondRun = db.prepare('SELECT reserved_qty FROM sales_order_items WHERE id = ?').get(openLineId) as any
    expect(afterSecondRun.reserved_qty).toBe(10)
  })

  it('5. PRAGMA foreign_key_check returns 0 rows', () => {
    const violations = db.prepare('PRAGMA foreign_key_check').all()
    expect(violations).toEqual([])
  })
})
