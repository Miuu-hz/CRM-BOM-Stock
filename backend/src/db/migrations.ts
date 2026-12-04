import defaultDb from './connection'
// docSeq.ts ไม่ import อะไรเลย จึงไม่โดนกับดัก require วงกลมของ db/sqlite ที่อธิบายไว้ด้านล่าง
import { docSeqOf, MAX_DOC_SEQ, DOC_NUMBER_TABLES } from '../utils/docSeq'
// vat.ts และ qty.ts เป็นฟังก์ชันล้วน ไม่ import db/sqlite เลย จึงไม่โดนกับดัก require วงกลมเหมือน docSeq.ts ข้างบน
import { vatModeOf } from '../utils/vat'
export function runMigrations(db: any = defaultDb): void {
  try {
    const cols = (db.prepare("PRAGMA table_info(pos_running_bills)").all() as any[]).map((c: any) => c.name)
    if (!cols.includes('discount_reason')) {
      db.exec('ALTER TABLE pos_running_bills ADD COLUMN discount_reason TEXT')
      console.log('✅ Migration: pos_running_bills.discount_reason added')
    }
  } catch (err) {
    console.warn('Migration pos_running_bills.discount_reason skipped:', err)
  }
  // FK ที่ชี้ตาราง products — products เป็นแคตตาล็อกตาย 12 แถว ของจริงอยู่ที่ stock_items
  // FK พวกนี้ทำ feature ตายเงียบมาแล้ว 4 ตาราง (credit_note_items / delivery_order_items /
  // backorder_items / purchase_invoice_items) ล้างที่เหลือทิ้งก่อนมีคนเปิดใช้แล้วเจอหน้าเดิม
  for (const tbl of ['order_items', 'product_variants', 'quotation_template_items']) {
    try {
      const cur = (db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(tbl) as any)?.sql || ''
      if (!/FOREIGN KEY\s*\(product_id\)\s*REFERENCES\s+products/i.test(cur)) continue

      const newDdl = cur
        .replace(/CREATE TABLE\s+"?\w+"?/i, `CREATE TABLE ${tbl}_new`)
        .replace(/,?\s*FOREIGN KEY\s*\(product_id\)\s*REFERENCES\s+products\s*\([^)]*\)(\s+ON DELETE \w+)?/i, '')
      const cols = (db.prepare(`PRAGMA table_info(${tbl})`).all() as any[]).map((c: any) => c.name).join(', ')

      db.exec('PRAGMA foreign_keys=OFF')
      const rebuild = db.transaction(() => {
        db.exec(newDdl)
        db.exec(`INSERT INTO ${tbl}_new (${cols}) SELECT ${cols} FROM ${tbl}`)
        db.exec(`DROP TABLE ${tbl}`)
        db.exec(`ALTER TABLE ${tbl}_new RENAME TO ${tbl}`)
      })
      rebuild()
      db.exec('PRAGMA foreign_keys=ON')
      const left = db.prepare(`PRAGMA foreign_key_check(${tbl})`).all() as any[]
      if (left.length > 0) console.error(`⚠️ ${tbl} rebuild เหลือ FK กำพร้า:`, left)
      else console.log(`✅ Migration: ${tbl}.product_id ไม่มี FK ชี้ products แล้ว`)
    } catch (e) {
      console.error(`⚠️ ${tbl} product_id FK migration error:`, e)
      try { db.exec('PRAGMA foreign_keys=ON') } catch {}
    }
  }

  // (ลบ migration "ล้าง FK ของ material_id" ออก 2026-09-16)
  // เหตุผลเดิม: material_id เป็น polymorphic ชี้ได้ทั้ง stock_items และ materials
  // FK ตายตัวจึงบล็อกค่าที่ถูกต้อง — พอยุบ materials เข้ากับ stock_items แล้ว ความกำกวมหายไป
  // FK กลับมาเป็นระบบตรวจการกรอกได้ตามเดิม (ดู migration ท้ายไฟล์)

  // purchase_invoice_items.material_id: FK ชี้ materials(id) แต่ค่าจริงเป็น stock_items(id)
  // เขียนค่าจริงลงไม่ได้เลยสักแถว (FK เด้ง) จนต้องปล่อย NULL ทุกแถว — โรคเดียวกับ
  // delivery_order_items / backorder_items · คอลัมน์นี้เป็น polymorphic ต้องไม่มี FK
  try {
    const piiSql = (db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='purchase_invoice_items'").get() as any)?.sql || ''
    if (piiSql.includes('REFERENCES materials(id)')) {
      db.exec('PRAGMA foreign_keys=OFF')
      const rebuild = db.transaction(() => {
        db.exec(`
          CREATE TABLE purchase_invoice_items_new (
            id TEXT PRIMARY KEY,
            tenant_id TEXT,
            purchase_invoice_id TEXT NOT NULL,
            purchase_order_item_id TEXT NOT NULL,
            material_id TEXT,
            quantity REAL DEFAULT 0,
            unit_price REAL DEFAULT 0,
            total_price REAL DEFAULT 0,
            FOREIGN KEY (purchase_invoice_id) REFERENCES purchase_invoices(id) ON DELETE CASCADE,
            FOREIGN KEY (purchase_order_item_id) REFERENCES purchase_order_items(id)
          )
        `)
        db.exec(`
          INSERT INTO purchase_invoice_items_new (id, tenant_id, purchase_invoice_id, purchase_order_item_id, material_id, quantity, unit_price, total_price)
          SELECT id, tenant_id, purchase_invoice_id, purchase_order_item_id, material_id, quantity, unit_price, total_price
          FROM purchase_invoice_items
        `)
        db.exec('DROP TABLE purchase_invoice_items')
        db.exec('ALTER TABLE purchase_invoice_items_new RENAME TO purchase_invoice_items')
      })
      rebuild()
      db.exec('PRAGMA foreign_keys=ON')
      const left = db.prepare('PRAGMA foreign_key_check(purchase_invoice_items)').all() as any[]
      if (left.length > 0) console.error('⚠️ purchase_invoice_items rebuild เหลือ FK กำพร้า:', left)
      else console.log('✅ Migration: purchase_invoice_items.material_id ไม่มี FK ผิดตารางแล้ว')
    }
  } catch (e) {
    console.error('⚠️ purchase_invoice_items FK migration error:', e)
    try { db.exec('PRAGMA foreign_keys=ON') } catch {}
  }

  // customers.code เคยเป็น UNIQUE ทั้งระบบ — บริษัทหนึ่งจองรหัสไว้ อีกบริษัทใช้รหัสนั้นไม่ได้
  // (เจอตอนให้ AI สร้างลูกค้าใหม่: tenant ที่สองชนทันทีเพราะตัวนับเลขเป็นราย tenant)
  // ต้องเป็น UNIQUE(tenant_id, code) — ข้อมูลลูกค้าเป็นของใครของมัน ไม่แชร์ข้ามบริษัท
  try {
    const custSql = (db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='customers'").get() as any)?.sql || ''
    if (custSql.includes('code TEXT UNIQUE')) {
      const dupes = db.prepare(`
        SELECT tenant_id, code, COUNT(*) n FROM customers GROUP BY tenant_id, code HAVING n > 1
      `).all() as any[]
      if (dupes.length > 0) {
        console.error('⚠️ customers: มีรหัสซ้ำภายใน tenant เดียวกัน ข้ามการ rebuild:', dupes)
      } else {
        db.exec('PRAGMA foreign_keys=OFF')
        const cols = (db.prepare('PRAGMA table_info(customers)').all() as any[]).map((c: any) => c.name)
        const colList = cols.join(', ')
        const rebuild = db.transaction(() => {
          db.exec(`
            CREATE TABLE customers_new (
              id TEXT PRIMARY KEY,
              code TEXT NOT NULL,
              name TEXT NOT NULL,
              type TEXT NOT NULL,
              contact_name TEXT NOT NULL,
              email TEXT NOT NULL,
              phone TEXT NOT NULL,
              address TEXT,
              city TEXT NOT NULL,
              credit_limit REAL DEFAULT 0,
              status TEXT DEFAULT 'ACTIVE',
              tenant_id TEXT,
              created_at TEXT DEFAULT CURRENT_TIMESTAMP,
              updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
              loyalty_points REAL DEFAULT 0,
              total_spent REAL DEFAULT 0,
              tax_id TEXT,
              UNIQUE(tenant_id, code)
            )
          `)
          db.exec(`INSERT INTO customers_new (${colList}) SELECT ${colList} FROM customers`)
          db.exec('DROP TABLE customers')
          db.exec('ALTER TABLE customers_new RENAME TO customers')
        })
        rebuild()
        db.exec('PRAGMA foreign_keys=ON')
        const left = db.prepare('PRAGMA foreign_key_check(customers)').all() as any[]
        if (left.length > 0) console.error('⚠️ customers rebuild เหลือ FK กำพร้า:', left)
        else console.log('✅ Migration: customers.code เป็น UNIQUE(tenant_id, code) แล้ว')
      }
    }
  } catch (e) {
    console.error('⚠️ customers UNIQUE migration error:', e)
    try { db.exec('PRAGMA foreign_keys=ON') } catch {}
  }

  // supplier_payments.status — ยกเลิกการจ่ายเงินต้องเป็น soft-cancel ไม่ใช่ DELETE
  // (เดิมลบแถวทิ้ง ทำให้ journal ที่ reference_id ชี้มาที่แถวนั้นกลายเป็นกำพร้า ตามรอยไม่ได้)
  try {
    const spCols = db.prepare(`PRAGMA table_info(supplier_payments)`).all() as any[]
    if (spCols.length > 0 && !spCols.some((c: any) => c.name === 'status')) {
      db.exec(`ALTER TABLE supplier_payments ADD COLUMN status TEXT DEFAULT 'ACTIVE'`)
      db.exec(`UPDATE supplier_payments SET status = 'ACTIVE' WHERE status IS NULL`)
      console.log('✅ Migration: supplier_payments.status ready (soft-cancel)')
    }
  } catch (e) {
    console.error('⚠️ supplier_payments.status migration error:', e)
  }

  // credit_notes.balance_applied — ยอดที่ใบลดหนี้นี้หักออกจาก invoices.balance_amount ไปแล้วจริง
  // ใบใหม่: 0 ตอนสร้าง (DRAFT) → ตั้งเป็นยอดที่หักตอน ISSUED → กลับเป็น 0 ตอนยกเลิก (คืนยอด)
  // NULL = แถวเก่าก่อนมีคอลัมน์นี้ — โค้ดเดิมหักยอดตั้งแต่ตอนสร้าง จึงถือว่าหักไปแล้ว = total_amount
  // (ไม่ต้อง backfill: ใบเก่าทุกสถานะหักไปแล้วทั้งนั้น)
  try {
    const cnCols = db.prepare(`PRAGMA table_info(credit_notes)`).all() as any[]
    if (cnCols.length > 0 && !cnCols.some((c: any) => c.name === 'balance_applied')) {
      db.exec(`ALTER TABLE credit_notes ADD COLUMN balance_applied REAL`)
      console.log('✅ Migration: credit_notes.balance_applied ready')
    }
  } catch (e) {
    console.error('⚠️ credit_notes.balance_applied migration error:', e)
  }

  // ==================== MIGRATIONS ====================
  // Add bom_id column to pos_menu_configs (for existing databases)
  try {
    const tableInfo = db.prepare(`PRAGMA table_info(pos_menu_configs)`).all() as any[]
    const hasBomId = tableInfo.some(col => col.name === 'bom_id')

    if (!hasBomId) {
      db.exec(`ALTER TABLE pos_menu_configs ADD COLUMN bom_id TEXT REFERENCES boms(id) ON DELETE SET NULL`)
      console.log('✅ Migration: Added bom_id column to pos_menu_configs')
    }

    // Create index for bom_id after column exists
    try {
      db.exec(`CREATE INDEX IF NOT EXISTS idx_pos_menu_bom ON pos_menu_configs(bom_id)`)
    } catch (indexError) {
      // Index might already exist or column doesn't exist yet
    }
  } catch (error) {
    console.log('ℹ️ Migration check skipped (table may not exist yet)')
  }

  // Add gs1_barcode and is_pos_enabled columns to stock_items (for existing databases)
  try {
    const stockTableInfo = db.prepare(`PRAGMA table_info(stock_items)`).all() as any[]
    const hasGs1Barcode = stockTableInfo.some(col => col.name === 'gs1_barcode')
    const hasPosEnabled = stockTableInfo.some(col => col.name === 'is_pos_enabled')

    if (!hasGs1Barcode) {
      db.exec(`ALTER TABLE stock_items ADD COLUMN gs1_barcode TEXT`)
      console.log('✅ Migration: Added gs1_barcode column to stock_items')
    }

    if (!hasPosEnabled) {
      db.exec(`ALTER TABLE stock_items ADD COLUMN is_pos_enabled BOOLEAN DEFAULT 0`)
      console.log('✅ Migration: Added is_pos_enabled column to stock_items')
    }

    // Create indexes after columns exist
    try {
      db.exec(`CREATE INDEX IF NOT EXISTS idx_stock_items_gs1 ON stock_items(gs1_barcode)`)
      db.exec(`CREATE INDEX IF NOT EXISTS idx_stock_items_pos ON stock_items(tenant_id, is_pos_enabled) WHERE is_pos_enabled = 1`)
    } catch (indexError) {
      // Index might already exist
    }
  } catch (error) {
    console.error('ℹ️ Stock items migration error:', error)
  }

  // Fix work_order_materials FK: change from REFERENCES materials(id) to REFERENCES stock_items(id)
  try {
    const womSQL = db.prepare(`SELECT sql FROM sqlite_master WHERE type='table' AND name='work_order_materials'`).get() as any
    if (womSQL && womSQL.sql && womSQL.sql.includes('REFERENCES materials(id)')) {
      db.pragma('foreign_keys = OFF')
      db.exec(`
        CREATE TABLE work_order_materials_new (
          id TEXT PRIMARY KEY,
          tenant_id TEXT,
          work_order_id TEXT NOT NULL,
          material_id TEXT,
          material_name TEXT,
          required_qty REAL DEFAULT 0,
          issued_qty REAL DEFAULT 0,
          status TEXT DEFAULT 'PENDING',
          FOREIGN KEY (work_order_id) REFERENCES work_orders(id) ON DELETE CASCADE,
          FOREIGN KEY (material_id) REFERENCES stock_items(id)
        );
        INSERT INTO work_order_materials_new SELECT id, tenant_id, work_order_id, material_id, material_name, required_qty, issued_qty, status FROM work_order_materials;
        DROP TABLE work_order_materials;
        ALTER TABLE work_order_materials_new RENAME TO work_order_materials;
      `)
      db.pragma('foreign_keys = ON')
      console.log('✅ Migration: Fixed work_order_materials FK to reference stock_items')
    }
  } catch (error) {
    console.error('⚠️ work_order_materials migration error:', error)
    db.pragma('foreign_keys = ON')
  }

  // Fix pos_menu_configs FK: change from REFERENCES products(id) to REFERENCES stock_items(id)
  try {
    const pmcSQL = db.prepare(`SELECT sql FROM sqlite_master WHERE type='table' AND name='pos_menu_configs'`).get() as any
    if (pmcSQL && pmcSQL.sql && pmcSQL.sql.includes('REFERENCES products(id)')) {
      db.pragma('foreign_keys = OFF')
      db.exec(`
        DROP TABLE IF EXISTS pos_menu_configs_new;
        CREATE TABLE pos_menu_configs_new (
          id TEXT PRIMARY KEY,
          tenant_id TEXT,
          product_id TEXT NOT NULL,
          bom_id TEXT,
          category_id TEXT,
          pos_price REAL NOT NULL,
          cost_price REAL DEFAULT 0,
          is_available BOOLEAN DEFAULT 1,
          is_pos_enabled BOOLEAN DEFAULT 1,
          display_order INTEGER DEFAULT 0,
          quick_code TEXT,
          image_url TEXT,
          preparation_time INTEGER DEFAULT 10,
          description TEXT,
          created_at TEXT DEFAULT CURRENT_TIMESTAMP,
          updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
          FOREIGN KEY (product_id) REFERENCES stock_items(id) ON DELETE CASCADE,
          FOREIGN KEY (bom_id) REFERENCES boms(id) ON DELETE SET NULL,
          FOREIGN KEY (category_id) REFERENCES pos_categories(id),
          UNIQUE(tenant_id, product_id)
        );
        INSERT OR IGNORE INTO pos_menu_configs_new
          (id, tenant_id, product_id, bom_id, category_id, pos_price, cost_price, is_available, is_pos_enabled, display_order, quick_code, image_url, preparation_time, description, created_at, updated_at)
          SELECT id, tenant_id, product_id, bom_id, category_id, pos_price, cost_price, is_available, is_pos_enabled, display_order, quick_code, image_url, preparation_time, description, created_at, updated_at
          FROM pos_menu_configs;
        DROP TABLE pos_menu_configs;
        ALTER TABLE pos_menu_configs_new RENAME TO pos_menu_configs;
      `)
      db.pragma('foreign_keys = ON')
      console.log('✅ Migration: Fixed pos_menu_configs FK to reference stock_items')
    }
  } catch (error) {
    console.error('⚠️ pos_menu_configs migration error:', error)
    db.pragma('foreign_keys = ON')
  }

  // Migration: add sent_to_kds to pos_bill_items
  try {
    const cols = db.prepare(`PRAGMA table_info(pos_bill_items)`).all() as any[]
    if (!cols.some(c => c.name === 'sent_to_kds')) {
      db.exec(`ALTER TABLE pos_bill_items ADD COLUMN sent_to_kds BOOLEAN DEFAULT 0`)
      console.log('✅ Migration: added sent_to_kds to pos_bill_items')
    }
  } catch (e) { console.error('⚠️ sent_to_kds migration error:', e) }

  // Migration: add image_url to stock_items
  try {
    const cols = db.prepare(`PRAGMA table_info(stock_items)`).all() as any[]
    if (!cols.some((c: any) => c.name === 'image_url')) {
      db.exec(`ALTER TABLE stock_items ADD COLUMN image_url TEXT`)
      console.log('✅ Migration: added image_url to stock_items')
    }
  } catch (e) { console.error('⚠️ image_url migration error:', e) }

  // Migration: add unit_price (selling price) to stock_items
  try {
    const cols = db.prepare(`PRAGMA table_info(stock_items)`).all() as any[]
    if (!cols.some((c: any) => c.name === 'unit_price')) {
      db.exec(`ALTER TABLE stock_items ADD COLUMN unit_price REAL DEFAULT 0`)
      console.log('✅ Migration: added unit_price to stock_items')
    }
  } catch (e) { console.error('⚠️ unit_price migration error:', e) }

  // Migration: create pos_shifts table
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS pos_shifts (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        shift_number TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'OPEN',
        opened_at TEXT NOT NULL,
        closed_at TEXT,
        opening_cash REAL NOT NULL DEFAULT 0,
        closing_cash_counted REAL,
        expected_cash REAL,
        cash_difference REAL,
        total_revenue REAL DEFAULT 0,
        cash_revenue REAL DEFAULT 0,
        bank_revenue REAL DEFAULT 0,
        bill_count INTEGER DEFAULT 0,
        opened_by TEXT,
        closed_by TEXT,
        notes TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      )
    `)
    console.log('✅ Migration: pos_shifts table ready')
  } catch (e) { console.error('⚠️ pos_shifts migration error:', e) }

  // Migration: CRM Loyalty Points system
  try {
    db.exec(`ALTER TABLE customers ADD COLUMN loyalty_points REAL DEFAULT 0`)
    console.log('✅ Migration: added loyalty_points to customers')
  } catch (e) { /* already exists */ }

  try {
    db.exec(`ALTER TABLE customers ADD COLUMN total_spent REAL DEFAULT 0`)
    console.log('✅ Migration: added total_spent to customers')
  } catch (e) { /* already exists */ }

  try {
    db.exec(`ALTER TABLE pos_running_bills ADD COLUMN customer_id TEXT`)
    console.log('✅ Migration: added customer_id to pos_running_bills')
  } catch (e) { /* already exists */ }

  // ทิ้งตารางแต้มชุดที่สอง — ระบบมีตารางแต้ม 2 ชุดที่ไม่รู้จักกัน: ตัวนี้ POS เขียนฝ่ายเดียว
  // ไม่มีหน้าไหนอ่านเลย ส่วน loyalty_transactions คือตัวที่แท็บแต้มสะสมในหน้า CRM อ่านจริง
  // (มี 332 แถว) แต้มที่ลูกค้าได้จากการซื้อหน้าร้านเลยไม่เคยโผล่ในประวัติของตัวเอง
  // ย้าย POS ไปเขียน loyalty_transactions แล้ว เหลือตารางนี้ไว้เปล่า ๆ จะเป็นกับดักให้
  // คนถัดไปเขียนผิดตารางอีก — ลบทิ้งเฉพาะตอนที่ไม่มีข้อมูลจริงอยู่ข้างใน
  try {
    const leftover = db.prepare(
      "SELECT COUNT(*) c FROM sqlite_master WHERE type = 'table' AND name = 'crm_points_transactions'"
    ).get() as any
    if (leftover.c > 0) {
      const rows = db.prepare('SELECT COUNT(*) c FROM crm_points_transactions').get() as any
      if (rows.c === 0) {
        db.exec('DROP TABLE crm_points_transactions')
        console.log('✅ Migration: dropped unused crm_points_transactions (ใช้ loyalty_transactions ตัวเดียว)')
      } else {
        console.warn('⚠️ crm_points_transactions ยังมี ' + rows.c + ' แถว ไม่ลบ — ต้องย้ายข้อมูลเข้า loyalty_transactions ก่อน')
      }
    }
  } catch (e) { console.error('⚠️ crm_points_transactions drop error:', e) }

  // Migration: add over/short tracking to pos_clearing_transfers
  try {
    db.exec(`ALTER TABLE pos_clearing_transfers ADD COLUMN original_clearing_amount REAL DEFAULT 0`)
    console.log('✅ Migration: added original_clearing_amount to pos_clearing_transfers')
  } catch (e) { /* column already exists */ }

  try {
    db.exec(`ALTER TABLE pos_clearing_transfers ADD COLUMN cash_difference REAL DEFAULT 0`)
    console.log('✅ Migration: added cash_difference to pos_clearing_transfers')
  } catch (e) { /* column already exists */ }

  // Migration: add VOID support note (pos_running_bills.status already TEXT, VOID is just a new value)
  // No schema change needed — status field accepts any TEXT value

  // Migration: add linked_pr_id to purchase_orders
  try {
    const cols = db.prepare(`PRAGMA table_info(purchase_orders)`).all() as any[]
    if (!cols.some((c: any) => c.name === 'linked_pr_id')) {
      db.exec(`ALTER TABLE purchase_orders ADD COLUMN linked_pr_id TEXT`)
      console.log('✅ Migration: added linked_pr_id to purchase_orders')
    }
  } catch (e) { console.error('⚠️ linked_pr_id migration error:', e) }

  // Migration: Fix purchase_order_items FK — change material_id from REFERENCES materials(id) to REFERENCES stock_items(id)
  // Needed because stock is stored as standalone stock_items (materials table is empty)
  try {
    const poiSQL = db.prepare(`SELECT sql FROM sqlite_master WHERE type='table' AND name='purchase_order_items'`).get() as any
    if (poiSQL && poiSQL.sql && poiSQL.sql.includes('REFERENCES materials(id)')) {
      db.pragma('foreign_keys = OFF')
      db.exec(`
        CREATE TABLE purchase_order_items_new (
          id TEXT PRIMARY KEY,
          tenant_id TEXT,
          purchase_order_id TEXT NOT NULL,
          material_id TEXT,
          description TEXT,
          quantity REAL DEFAULT 0,
          unit_price REAL DEFAULT 0,
          total_price REAL DEFAULT 0,
          received_qty REAL DEFAULT 0,
          notes TEXT,
          FOREIGN KEY (purchase_order_id) REFERENCES purchase_orders(id) ON DELETE CASCADE,
          FOREIGN KEY (material_id) REFERENCES stock_items(id)
        );
        INSERT OR IGNORE INTO purchase_order_items_new SELECT id, tenant_id, purchase_order_id, material_id, description, quantity, unit_price, total_price, received_qty, notes FROM purchase_order_items;
        DROP TABLE purchase_order_items;
        ALTER TABLE purchase_order_items_new RENAME TO purchase_order_items;
      `)
      db.pragma('foreign_keys = ON')
      console.log('✅ Migration: Fixed purchase_order_items FK to reference stock_items')
    }
  } catch (error) {
    console.error('⚠️ purchase_order_items migration error:', error)
    db.pragma('foreign_keys = ON')
  }

  // Migration: Fix goods_receipt_items FK — material_id from REFERENCES materials(id) to REFERENCES stock_items(id)
  try {
    const griSQL = db.prepare(`SELECT sql FROM sqlite_master WHERE type='table' AND name='goods_receipt_items'`).get() as any
    if (griSQL && griSQL.sql && griSQL.sql.includes('REFERENCES materials(id)')) {
      db.pragma('foreign_keys = OFF')
      db.exec(`
        CREATE TABLE goods_receipt_items_new (
          id TEXT PRIMARY KEY,
          tenant_id TEXT,
          goods_receipt_id TEXT NOT NULL,
          purchase_order_item_id TEXT NOT NULL,
          material_id TEXT,
          ordered_qty REAL DEFAULT 0,
          received_qty REAL DEFAULT 0,
          accepted_qty REAL DEFAULT 0,
          rejected_qty REAL DEFAULT 0,
          lot_number TEXT,
          location TEXT,
          notes TEXT,
          FOREIGN KEY (goods_receipt_id) REFERENCES goods_receipts(id) ON DELETE CASCADE,
          FOREIGN KEY (purchase_order_item_id) REFERENCES purchase_order_items(id),
          FOREIGN KEY (material_id) REFERENCES stock_items(id)
        );
        INSERT OR IGNORE INTO goods_receipt_items_new
          SELECT id, tenant_id, goods_receipt_id, purchase_order_item_id, material_id,
                 ordered_qty, received_qty, accepted_qty, rejected_qty, NULL, NULL, notes
          FROM goods_receipt_items;
        DROP TABLE goods_receipt_items;
        ALTER TABLE goods_receipt_items_new RENAME TO goods_receipt_items;
      `)
      db.pragma('foreign_keys = ON')
      console.log('✅ Migration: Fixed goods_receipt_items FK + added lot_number, location')
    } else {
      // Table already fixed — just add columns if missing
      const cols = db.prepare(`PRAGMA table_info(goods_receipt_items)`).all() as any[]
      if (!cols.some((c: any) => c.name === 'lot_number')) {
        db.exec(`ALTER TABLE goods_receipt_items ADD COLUMN lot_number TEXT`)
        console.log('✅ Migration: added lot_number to goods_receipt_items')
      }
      if (!cols.some((c: any) => c.name === 'location')) {
        db.exec(`ALTER TABLE goods_receipt_items ADD COLUMN location TEXT`)
        console.log('✅ Migration: added location to goods_receipt_items')
      }
    }
  } catch (error) {
    console.error('⚠️ goods_receipt_items migration error:', error)
    db.pragma('foreign_keys = ON')
  }

  // Migration: add delivery_note_no to goods_receipts
  try {
    const cols = db.prepare(`PRAGMA table_info(goods_receipts)`).all() as any[]
    if (!cols.some((c: any) => c.name === 'delivery_note_no')) {
      db.exec(`ALTER TABLE goods_receipts ADD COLUMN delivery_note_no TEXT`)
      console.log('✅ Migration: added delivery_note_no to goods_receipts')
    }
  } catch (e) { console.error('⚠️ delivery_note_no migration error:', e) }

  // Migration: add goods_receipt_ids (JSON array) to purchase_invoices for multi-GR reference
  try {
    const cols = db.prepare(`PRAGMA table_info(purchase_invoices)`).all() as any[]
    if (!cols.some((c: any) => c.name === 'goods_receipt_ids')) {
      db.exec(`ALTER TABLE purchase_invoices ADD COLUMN goods_receipt_ids TEXT DEFAULT '[]'`)
      console.log('✅ Migration: added goods_receipt_ids to purchase_invoices')
    }
  } catch (e) { console.error('⚠️ goods_receipt_ids migration error:', e) }

  // Migration: fix quotation_items — make product_id nullable, add product_name + stock_item_id
  try {
    const cols = db.prepare(`PRAGMA table_info(quotation_items)`).all() as any[]
    const hasProductName = cols.some((c: any) => c.name === 'product_name')
    const hasStockItemId = cols.some((c: any) => c.name === 'stock_item_id')
    const productIdNotNull = cols.find((c: any) => c.name === 'product_id')?.notnull === 1

    if (!hasProductName || !hasStockItemId || productIdNotNull) {
      db.pragma('foreign_keys = OFF')
      db.exec(`
        CREATE TABLE IF NOT EXISTS quotation_items_new (
          id TEXT PRIMARY KEY,
          tenant_id TEXT,
          quotation_id TEXT NOT NULL,
          stock_item_id TEXT,
          product_id TEXT,
          product_name TEXT,
          quantity REAL DEFAULT 0,
          unit_price REAL DEFAULT 0,
          discount_percent REAL DEFAULT 0,
          total_price REAL DEFAULT 0,
          notes TEXT,
          FOREIGN KEY (quotation_id) REFERENCES quotations(id) ON DELETE CASCADE,
          FOREIGN KEY (stock_item_id) REFERENCES stock_items(id)
        );
        INSERT INTO quotation_items_new (id, tenant_id, quotation_id, stock_item_id, product_id, product_name, quantity, unit_price, discount_percent, total_price, notes)
          SELECT id, tenant_id, quotation_id, NULL, product_id, NULL, quantity, unit_price, discount_percent, total_price, notes FROM quotation_items;
        DROP TABLE quotation_items;
        ALTER TABLE quotation_items_new RENAME TO quotation_items;
      `)
      db.pragma('foreign_keys = ON')
      console.log('✅ Migration: rebuilt quotation_items with nullable product_id + product_name + stock_item_id')
    }
  } catch (error) {
    console.error('⚠️ quotation_items migration error:', error)
    db.pragma('foreign_keys = ON')
  }

  // Migration: fix invoice_items — make product_id + sales_order_item_id nullable, add stock_item_id + product_name
  try {
    const cols = db.prepare(`PRAGMA table_info(invoice_items)`).all() as any[]
    const hasProductName = cols.some((c: any) => c.name === 'product_name')
    const hasStockItemId = cols.some((c: any) => c.name === 'stock_item_id')
    const productIdNotNull = cols.find((c: any) => c.name === 'product_id')?.notnull === 1
    const soItemNotNull = cols.find((c: any) => c.name === 'sales_order_item_id')?.notnull === 1

    if (!hasProductName || !hasStockItemId || productIdNotNull || soItemNotNull) {
      db.pragma('foreign_keys = OFF')
      db.exec(`
        CREATE TABLE IF NOT EXISTS invoice_items_new (
          id TEXT PRIMARY KEY,
          tenant_id TEXT,
          invoice_id TEXT NOT NULL,
          sales_order_item_id TEXT,
          stock_item_id TEXT,
          product_id TEXT,
          product_name TEXT,
          quantity REAL DEFAULT 0,
          unit_price REAL DEFAULT 0,
          total_price REAL DEFAULT 0,
          FOREIGN KEY (invoice_id) REFERENCES invoices(id) ON DELETE CASCADE,
          FOREIGN KEY (sales_order_item_id) REFERENCES sales_order_items(id),
          FOREIGN KEY (stock_item_id) REFERENCES stock_items(id)
        );
        INSERT INTO invoice_items_new (id, tenant_id, invoice_id, sales_order_item_id, stock_item_id, product_id, product_name, quantity, unit_price, total_price)
          SELECT id, tenant_id, invoice_id, sales_order_item_id, NULL, product_id, NULL, quantity, unit_price, total_price FROM invoice_items;
        DROP TABLE invoice_items;
        ALTER TABLE invoice_items_new RENAME TO invoice_items;
      `)
      db.pragma('foreign_keys = ON')
      console.log('✅ Migration: rebuilt invoice_items with nullable product_id + stock_item_id + product_name')
    }
  } catch (error) {
    console.error('⚠️ invoice_items migration error:', error)
    db.pragma('foreign_keys = ON')
  }

  // Migration: fix sales_order_items — make product_id nullable, add product_name + stock_item_id
  try {
    const cols = db.prepare(`PRAGMA table_info(sales_order_items)`).all() as any[]
    const hasProductName = cols.some((c: any) => c.name === 'product_name')
    const hasStockItemId = cols.some((c: any) => c.name === 'stock_item_id')
    const productIdNotNull = cols.find((c: any) => c.name === 'product_id')?.notnull === 1

    if (!hasProductName || !hasStockItemId || productIdNotNull) {
      db.pragma('foreign_keys = OFF')
      db.exec(`
        CREATE TABLE IF NOT EXISTS sales_order_items_new (
          id TEXT PRIMARY KEY,
          tenant_id TEXT,
          sales_order_id TEXT NOT NULL,
          stock_item_id TEXT,
          product_id TEXT,
          product_name TEXT,
          quotation_item_id TEXT,
          quantity REAL DEFAULT 0,
          delivered_qty REAL DEFAULT 0,
          unit_price REAL DEFAULT 0,
          discount_percent REAL DEFAULT 0,
          total_price REAL DEFAULT 0,
          notes TEXT,
          FOREIGN KEY (sales_order_id) REFERENCES sales_orders(id) ON DELETE CASCADE,
          FOREIGN KEY (stock_item_id) REFERENCES stock_items(id),
          FOREIGN KEY (quotation_item_id) REFERENCES quotation_items(id)
        );
        INSERT INTO sales_order_items_new (id, tenant_id, sales_order_id, stock_item_id, product_id, product_name, quotation_item_id, quantity, delivered_qty, unit_price, discount_percent, total_price, notes)
          SELECT id, tenant_id, sales_order_id, NULL, product_id, NULL, quotation_item_id, quantity, delivered_qty, unit_price, discount_percent, total_price, notes FROM sales_order_items;
        DROP TABLE sales_order_items;
        ALTER TABLE sales_order_items_new RENAME TO sales_order_items;
      `)
      db.pragma('foreign_keys = ON')
      console.log('✅ Migration: rebuilt sales_order_items with nullable product_id + product_name + stock_item_id')
    }
  } catch (error) {
    console.error('⚠️ sales_order_items migration error:', error)
    db.pragma('foreign_keys = ON')
  }

  // Migration: add source_number + so_number to journal_entries for cross-reference with Sales
  try {
    db.exec(`ALTER TABLE journal_entries ADD COLUMN source_number TEXT`)
    console.log('✅ Migration: added source_number to journal_entries')
  } catch (e) { /* already exists */ }

  try {
    db.exec(`ALTER TABLE journal_entries ADD COLUMN so_number TEXT`)
    console.log('✅ Migration: added so_number to journal_entries')
  } catch (e) { /* already exists */ }

  // Migration: create company_settings table
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS company_settings (
        tenant_id TEXT PRIMARY KEY,
        name      TEXT,
        address   TEXT,
        phone     TEXT,
        email     TEXT,
        tax_id    TEXT,
        logo_base64 TEXT,
        updated_at TEXT DEFAULT (datetime('now'))
      )
    `)
    console.log('✅ Migration: company_settings table ready')
  } catch (e) { console.error('⚠️ company_settings migration error:', e) }

  // Migration: add pos_bom_deduct to company_settings (default 1 = enabled)
  try {
    db.exec(`ALTER TABLE company_settings ADD COLUMN pos_bom_deduct INTEGER DEFAULT 1`)
    console.log('✅ Migration: company_settings.pos_bom_deduct added')
  } catch { /* column already exists */ }

  // จดทะเบียน VAT แล้วหรือยัง — แยกจากเลขผู้เสียภาษี (นิติบุคคลทุกแห่งมีเลข แม้ไม่ได้จด VAT)
  // ค่าเริ่มต้น 1 = พฤติกรรมเดิม · 0 = ภาษีซื้อขอคืนไม่ได้ รวมเป็นต้นทุน และห้ามเก็บ VAT ที่ POS
  try {
    db.exec(`ALTER TABLE company_settings ADD COLUMN vat_registered INTEGER DEFAULT 1`)
    console.log('✅ Migration: company_settings.vat_registered added')
  } catch { /* column already exists */ }

  // Migration: add POS billing settings to company_settings
  try {
    db.exec(`ALTER TABLE company_settings ADD COLUMN pos_vat_enabled INTEGER`)
    console.log('✅ Migration: company_settings.pos_vat_enabled added')
  } catch { /* column already exists */ }

  try {
    db.exec(`ALTER TABLE company_settings ADD COLUMN pos_vat_rate REAL`)
    console.log('✅ Migration: company_settings.pos_vat_rate added')
  } catch { /* column already exists */ }

  // แจ้งค่าใช้จ่ายตอนปิดกะเข้ากลุ่ม LINE ด้วย (ค่าตั้งต้นปิด = ส่งเฉพาะ admin/manager รายคน)
  try {
    db.exec(`ALTER TABLE company_settings ADD COLUMN line_shift_expense_groups INTEGER DEFAULT 0`)
    console.log('✅ Migration: company_settings.line_shift_expense_groups added')
  } catch { /* column already exists */ }

  try {
    db.exec(`ALTER TABLE company_settings ADD COLUMN pos_service_enabled INTEGER`)
    console.log('✅ Migration: company_settings.pos_service_enabled added')
  } catch { /* column already exists */ }

  try {
    db.exec(`ALTER TABLE company_settings ADD COLUMN pos_service_rate REAL`)
    console.log('✅ Migration: company_settings.pos_service_rate added')
  } catch { /* column already exists */ }

  // Migration: fix accounts with NULL is_active (manually created accounts missed the column)
  try {
    db.exec(`UPDATE accounts SET is_active = 1 WHERE is_active IS NULL`)
    console.log('✅ Migration: accounts is_active NULL → 1')
  } catch { /* ignore */ }

  // Migration: Purchase Requests (PR) — created from LINE, filled on web
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS purchase_requests (
        id                    TEXT PRIMARY KEY,
        tenant_id             TEXT NOT NULL,
        pr_number             TEXT NOT NULL,
        supplier_name         TEXT NOT NULL,       -- ชื่อที่พิมพ์มาจาก LINE
        supplier_id           TEXT,                -- FK ที่ map บน web (optional)
        status                TEXT DEFAULT 'DRAFT', -- DRAFT | PENDING | APPROVED | REJECTED | CONVERTED
        source                TEXT DEFAULT 'LINE',  -- LINE | WEB
        requester_line_user_id TEXT,               -- LINE userId ของคนสร้าง
        requester_name        TEXT,               -- ชื่อจาก LINE profile
        source_group_id       TEXT,               -- groupId ถ้าสร้างจากกลุ่ม
        notes                 TEXT,
        approved_by           TEXT,               -- userId ใน system ที่อนุมัติ
        approved_at           TEXT,
        rejection_reason      TEXT,
        created_at            TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at            TEXT DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(tenant_id, pr_number),
        FOREIGN KEY (tenant_id) REFERENCES tenants(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_pr_tenant_status ON purchase_requests(tenant_id, status);

      CREATE TABLE IF NOT EXISTS purchase_request_items (
        id            TEXT PRIMARY KEY,
        pr_id         TEXT NOT NULL,
        item_name     TEXT NOT NULL,    -- ชื่อจาก LINE (free text)
        material_id   TEXT,            -- map กับ materials/stock_items บน web
        quantity      REAL,            -- กรอกบน web
        unit          TEXT,            -- กรอกบน web
        unit_price    REAL,            -- กรอกบน web
        total_price   REAL GENERATED ALWAYS AS (COALESCE(quantity,0) * COALESCE(unit_price,0)) VIRTUAL,
        sort_order    INTEGER DEFAULT 0,
        FOREIGN KEY (pr_id) REFERENCES purchase_requests(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_pr_items_pr ON purchase_request_items(pr_id);
    `)
    console.log('✅ Migration: purchase_requests tables ready')
  } catch (e) { /* already exists */ }

  // Migration: Add LINE-specific columns to existing purchase_requests table
  ;[
    "ALTER TABLE purchase_requests ADD COLUMN supplier_name TEXT",
    "ALTER TABLE purchase_requests ADD COLUMN source TEXT DEFAULT 'WEB'",
    "ALTER TABLE purchase_requests ADD COLUMN requester_line_user_id TEXT",
    "ALTER TABLE purchase_requests ADD COLUMN source_group_id TEXT",
    "ALTER TABLE purchase_requests ADD COLUMN rejection_reason TEXT",
    "ALTER TABLE purchase_requests ADD COLUMN approved_at TEXT",
  ].forEach(sql => { try { db.exec(sql) } catch { /* column already exists */ } })

  // Migration: Add LINE-specific columns to existing purchase_request_items table
  ;[
    "ALTER TABLE purchase_request_items ADD COLUMN pr_id TEXT",
    "ALTER TABLE purchase_request_items ADD COLUMN item_name TEXT",
    "ALTER TABLE purchase_request_items ADD COLUMN sort_order INTEGER DEFAULT 0",
    "ALTER TABLE purchase_request_items ADD COLUMN unit_price REAL",
  ].forEach(sql => { try { db.exec(sql) } catch { /* column already exists */ } })

  // Migration: schema drift — คอลัมน์ที่เคย ALTER ด้วยมือบน production แต่ไม่เคยเข้าระบบ
  // migration และไม่มีใน schema.ts ด้วย auth.middleware.ts อ่าน users.departments /
  // users.custom_permissions และ purchaseOrder.routes.ts เขียน purchase_orders.approved_at /
  // rejection_reason ดังนั้น DB ที่ migrate ขึ้นมาใหม่จะไม่มีคอลัมน์เหล่านี้ ทำให้ทุก request
  // ที่ผ่าน authenticate ตอบ 401 และ approve/reject PO พัง (พบตอน agent1 เขียน test suite)
  ;[
    "ALTER TABLE users ADD COLUMN departments TEXT",
    "ALTER TABLE users ADD COLUMN custom_permissions TEXT",
    "ALTER TABLE purchase_orders ADD COLUMN approved_at TEXT",
    "ALTER TABLE purchase_orders ADD COLUMN rejection_reason TEXT",
    "ALTER TABLE purchase_orders ADD COLUMN payment_method TEXT",
    "ALTER TABLE purchase_orders ADD COLUMN payment_reference TEXT",
    "ALTER TABLE purchase_orders ADD COLUMN bank_account_id TEXT",
    "ALTER TABLE purchase_orders ADD COLUMN is_paid INTEGER DEFAULT 0",
    "ALTER TABLE purchase_orders ADD COLUMN paid_amount REAL DEFAULT 0",
  ].forEach(sql => { try { db.exec(sql) } catch { /* column already exists */ } })
  console.log('✅ Migration: schema drift columns (users/purchase_orders) ready')

  console.log('✅ Migration: purchase_requests LINE columns ready')

  // Migration: LINE group mappings — track LINE groups per tenant for push notifications
  // Recreate without FK on tenant_id (no tenants table in this schema)
  try {
    const grpSchema = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='line_group_mappings'").get() as any
    if (!grpSchema) {
      db.exec(`
        CREATE TABLE line_group_mappings (
          id         TEXT PRIMARY KEY,
          tenant_id  TEXT NOT NULL,
          group_id   TEXT NOT NULL,
          group_name TEXT,
          is_active  INTEGER DEFAULT 1,
          joined_at  TEXT DEFAULT CURRENT_TIMESTAMP,
          UNIQUE(tenant_id, group_id)
        );
        CREATE INDEX IF NOT EXISTS idx_line_groups_tenant ON line_group_mappings(tenant_id, is_active);
      `)
      console.log('✅ Migration: line_group_mappings table created')
    } else if (grpSchema.sql?.includes('REFERENCES tenants')) {
      db.pragma('foreign_keys = OFF')
      db.exec(`
        CREATE TABLE line_group_mappings_new (
          id         TEXT PRIMARY KEY,
          tenant_id  TEXT NOT NULL,
          group_id   TEXT NOT NULL,
          group_name TEXT,
          is_active  INTEGER DEFAULT 1,
          joined_at  TEXT DEFAULT CURRENT_TIMESTAMP,
          UNIQUE(tenant_id, group_id)
        );
        INSERT OR IGNORE INTO line_group_mappings_new SELECT * FROM line_group_mappings;
        DROP TABLE line_group_mappings;
        ALTER TABLE line_group_mappings_new RENAME TO line_group_mappings;
        CREATE INDEX IF NOT EXISTS idx_line_groups_tenant ON line_group_mappings(tenant_id, is_active);
      `)
      db.pragma('foreign_keys = ON')
      console.log('✅ Migration: line_group_mappings FK removed')
    }
  } catch (e) { console.error('line_group_mappings migration error:', e) }

  // pos_daily = 1: Master ผูกด้วย /ผูก pos → คนในกลุ่มพิมพ์ /สรุป ดูยอด POS ได้ (ผูกด้วยรหัส 6 หลัก = 0) · ไม่มีการ push เข้ากลุ่มแล้ว ชื่อคอลัมน์ตามที่ขึ้นระบบไปก่อน
  try {
    const grpCols = (db.prepare('PRAGMA table_info(line_group_mappings)').all() as any[]).map((c: any) => c.name)
    if (grpCols.length && !grpCols.includes('pos_daily')) db.exec('ALTER TABLE line_group_mappings ADD COLUMN pos_daily INTEGER NOT NULL DEFAULT 0')
  } catch (e) { console.warn('Migration line_group_mappings.pos_daily skipped:', e) }

  // Migration: LINE link tokens — temporary codes for linking LINE userId to system user
  // No FK on user_id: master accounts use synthetic IDs (master_${email}) not in users table
  try {
    db.exec(`
      DROP TABLE IF EXISTS line_link_tokens;
      CREATE TABLE line_link_tokens (
        id         TEXT PRIMARY KEY,
        tenant_id  TEXT NOT NULL,
        user_id    TEXT NOT NULL,
        token      TEXT UNIQUE NOT NULL,
        expires_at TEXT NOT NULL,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_line_link_tokens_token ON line_link_tokens(token);
    `)
    console.log('✅ Migration: line_link_tokens table ready')
  } catch (e) { console.error('line_link_tokens migration error:', e) }

  // Migration: Remove FK from line_user_mappings (master accounts use synthetic IDs not in users table)
  try {
    const schema = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='line_user_mappings'").get() as any
    if (schema?.sql?.includes('REFERENCES users')) {
      db.pragma('foreign_keys = OFF')
      db.exec(`
        CREATE TABLE line_user_mappings_new (
          id TEXT PRIMARY KEY,
          tenant_id TEXT NOT NULL,
          user_id TEXT NOT NULL,
          line_user_id TEXT NOT NULL,
          role TEXT NOT NULL,
          notify_events TEXT DEFAULT '[]',
          linked_at TEXT DEFAULT CURRENT_TIMESTAMP,
          UNIQUE(tenant_id, user_id),
          UNIQUE(tenant_id, line_user_id)
        );
        INSERT OR IGNORE INTO line_user_mappings_new SELECT * FROM line_user_mappings;
        DROP TABLE line_user_mappings;
        ALTER TABLE line_user_mappings_new RENAME TO line_user_mappings;
      `)
      db.pragma('foreign_keys = ON')
      console.log('✅ Migration: line_user_mappings FK removed')
    }
  } catch (e) { console.error('line_user_mappings migration error:', e) }

  // Migration: pending LINE tasks awaiting user confirmation
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS line_pending_tasks (
        id          TEXT PRIMARY KEY,
        tenant_id   TEXT NOT NULL,
        line_user_id TEXT NOT NULL,
        type        TEXT NOT NULL DEFAULT 'task',  -- 'task' | 'menu'
        title       TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        stock_context TEXT,
        expires_at  TEXT NOT NULL,
        created_at  TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_pending_tasks_user
        ON line_pending_tasks(tenant_id, line_user_id);
    `)
    // Clean up expired pending tasks on startup
    db.prepare("DELETE FROM line_pending_tasks WHERE expires_at < datetime('now')").run()
    console.log('✅ Migration: line_pending_tasks table ready')
  } catch (e) { console.error('line_pending_tasks migration error:', e) }

  // Migration: Unit Conversions — แปลงหน่วยระหว่างหน่วยนับ (เช่น 1 แพ็ค = 24 ชิ้น)
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS unit_conversions (
        id TEXT PRIMARY KEY,
        tenant_id TEXT,
        material_id TEXT,                   -- NULL = ใช้ได้กับทุก material (global)
        from_unit TEXT NOT NULL,            -- หน่วยต้นทาง เช่น 'pack'
        to_unit TEXT NOT NULL,              -- หน่วยปลายทาง/base เช่น 'pcs'
        conversion_factor REAL NOT NULL,    -- ตัวคูณ: 1 from_unit = X to_unit
        is_global INTEGER DEFAULT 0,        -- 1 = มาตรฐานสากล (ล็อคแก้ไขไม่ได้)
        notes TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(tenant_id, material_id, from_unit, to_unit),
        FOREIGN KEY (material_id) REFERENCES stock_items(id)
      );
      CREATE INDEX IF NOT EXISTS idx_unit_conversions_material
        ON unit_conversions(tenant_id, material_id);
    `)
    console.log('✅ Migration: unit_conversions table ready')
  } catch (e) { console.error('unit_conversions migration error:', e) }

  // Migration: add base_unit to materials (หน่วยนับหลักที่ใช้ตัดสต็อก)
  try {
    const cols = db.prepare(`PRAGMA table_info(materials)`).all() as any[]
    if (cols.length > 0 && !cols.some((c: any) => c.name === 'base_unit')) {
      db.exec(`ALTER TABLE materials ADD COLUMN base_unit TEXT`)
      console.log('✅ Migration: added base_unit to materials')
    }
  } catch (e) { console.error('⚠️ base_unit migration error:', e) }

  // Migration: Calculator presets (was previously in-memory from mockData.ts)
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS calculator_presets (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        name TEXT NOT NULL,
        description TEXT,
        operating_cost REAL DEFAULT 0,
        scrap_value REAL DEFAULT 0,
        total_cost REAL DEFAULT 0,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE IF NOT EXISTS calculator_preset_materials (
        id TEXT PRIMARY KEY,
        preset_id TEXT NOT NULL,
        name TEXT NOT NULL,
        quantity REAL NOT NULL,
        unit_price REAL NOT NULL,
        unit TEXT NOT NULL,
        sort_order INTEGER DEFAULT 0,
        FOREIGN KEY (preset_id) REFERENCES calculator_presets(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_calc_preset_tenant ON calculator_presets(tenant_id);
      CREATE INDEX IF NOT EXISTS idx_calc_preset_materials_preset ON calculator_preset_materials(preset_id);
    `)
    console.log('✅ Migration: calculator_presets table ready')
  } catch (e) { console.error('calculator_presets migration error:', e) }

  // Migration: Paperclip company mapping + agent job queue
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS paperclip_companies (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL UNIQUE,
        paperclip_company_id TEXT NOT NULL UNIQUE,
        paperclip_api_key TEXT NOT NULL,
        webhook_secret TEXT NOT NULL,
        is_active INTEGER DEFAULT 1,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE IF NOT EXISTS agent_jobs (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        command TEXT NOT NULL,
        payload TEXT,
        paperclip_company_id TEXT,
        paperclip_issue_id TEXT,
        status TEXT DEFAULT 'pending',
        result TEXT,
        error TEXT,
        attempts INTEGER DEFAULT 0,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_agent_jobs_status ON agent_jobs(status, created_at);
    `)
    console.log('✅ Migration: paperclip_companies + agent_jobs ready')
  } catch (e) { console.error('agent_jobs migration error:', e) }

  // Migration: add unit column to bom_items
   try {
     const cols = db.prepare(`PRAGMA table_info(bom_items)`).all() as any[]
     if (!cols.some((c: any) => c.name === 'unit')) {
       db.exec(`ALTER TABLE bom_items ADD COLUMN unit TEXT`)
       console.log('✅ Migration: added unit to bom_items')
     }
   } catch (e) { console.error('⚠️ bom_items unit migration error:', e) }
   
   // Migration: add unit column to work_order_materials
   try {
     const cols = db.prepare(`PRAGMA table_info(work_order_materials)`).all() as any[]
     if (!cols.some((c: any) => c.name === 'unit')) {
       db.exec(`ALTER TABLE work_order_materials ADD COLUMN unit TEXT`)
       console.log('✅ Migration: added unit to work_order_materials')
     }
   } catch (e) { console.error('⚠️ work_order_materials unit migration error:', e) }
   
   // Migration: add unit column to purchase_order_items
   try {
     const cols = db.prepare(`PRAGMA table_info(purchase_order_items)`).all() as any[]
     if (!cols.some((c: any) => c.name === 'unit')) {
       db.exec(`ALTER TABLE purchase_order_items ADD COLUMN unit TEXT`)
       console.log('✅ Migration: added unit to purchase_order_items')
     }
   } catch (e) { console.error('⚠️ purchase_order_items unit migration error:', e) }

   // Migration: add unit column to quotation_items
   try {
     const cols = db.prepare(`PRAGMA table_info(quotation_items)`).all() as any[]
     if (!cols.some((c: any) => c.name === 'unit')) {
       db.exec(`ALTER TABLE quotation_items ADD COLUMN unit TEXT`)
       console.log('✅ Migration: added unit to quotation_items')
     }
   } catch (e) { console.error('⚠️ quotation_items unit migration error:', e) }

   // Migration: add unit column to sales_order_items
   try {
     const cols = db.prepare(`PRAGMA table_info(sales_order_items)`).all() as any[]
     if (!cols.some((c: any) => c.name === 'unit')) {
       db.exec(`ALTER TABLE sales_order_items ADD COLUMN unit TEXT`)
       console.log('✅ Migration: added unit to sales_order_items')
     }
   } catch (e) { console.error('⚠️ sales_order_items unit migration error:', e) }

   // Migration: add base_unit, sale_unit, display_unit to stock_items
   try {
     const cols = db.prepare(`PRAGMA table_info(stock_items)`).all() as any[]
     if (!cols.some((c: any) => c.name === 'base_unit')) {
       db.exec(`ALTER TABLE stock_items ADD COLUMN base_unit TEXT`)
       console.log('✅ Migration: added base_unit to stock_items')
     }
     if (!cols.some((c: any) => c.name === 'sale_unit')) {
       db.exec(`ALTER TABLE stock_items ADD COLUMN sale_unit TEXT`)
       console.log('✅ Migration: added sale_unit to stock_items')
     }
     if (!cols.some((c: any) => c.name === 'display_unit')) {
       db.exec(`ALTER TABLE stock_items ADD COLUMN display_unit TEXT`)
       console.log('✅ Migration: added display_unit to stock_items')
     }
   } catch (e) { console.error('⚠️ stock_items base_unit migration error:', e) }

   // Migration: add movement_unit, movement_quantity to stock_movements
   try {
     const cols = db.prepare(`PRAGMA table_info(stock_movements)`).all() as any[]
     if (!cols.some((c: any) => c.name === 'movement_unit')) {
       db.exec(`ALTER TABLE stock_movements ADD COLUMN movement_unit TEXT`)
       console.log('✅ Migration: added movement_unit to stock_movements')
     }
     if (!cols.some((c: any) => c.name === 'movement_quantity')) {
       db.exec(`ALTER TABLE stock_movements ADD COLUMN movement_quantity REAL`)
       console.log('✅ Migration: added movement_quantity to stock_movements')
     }
   } catch (e) { console.error('⚠️ stock_movements movement_unit migration error:', e) }

   // Migration: auto-set base_unit and display_unit for existing stock_items
   try {
     const updated = db.prepare(`
       UPDATE stock_items
       SET base_unit = COALESCE(base_unit, unit),
           display_unit = COALESCE(display_unit, unit),
           sale_unit = COALESCE(sale_unit, unit)
       WHERE base_unit IS NULL OR display_unit IS NULL OR sale_unit IS NULL
     `).run()
     if (updated.changes > 0) {
       console.log(`✅ Migration: auto-set base_unit/display_unit/sale_unit for ${updated.changes} stock_items`)
     }
   } catch (e) { console.error('⚠️ stock_items auto-set base_unit migration error:', e) }

   // Migration: add sale_unit to pos_menu_configs
   try {
     const cols = db.prepare(`PRAGMA table_info(pos_menu_configs)`).all() as any[]
     if (!cols.some((c: any) => c.name === 'sale_unit')) {
       db.exec(`ALTER TABLE pos_menu_configs ADD COLUMN sale_unit TEXT`)
       console.log('✅ Migration: added sale_unit to pos_menu_configs')
     }
   } catch (e) { console.error('⚠️ pos_menu_configs sale_unit migration error:', e) }

   // Migration: auto-set sale_unit for existing pos_menu_configs
   try {
     const updated = db.prepare(`
       UPDATE pos_menu_configs
       SET sale_unit = COALESCE(sale_unit, (SELECT base_unit FROM stock_items si WHERE si.id = pos_menu_configs.product_id AND si.tenant_id = pos_menu_configs.tenant_id), 'pcs')
       WHERE sale_unit IS NULL
     `).run()
     if (updated.changes > 0) {
       console.log(`✅ Migration: auto-set sale_unit for ${updated.changes} pos_menu_configs`)
     }
   } catch (e) { console.error('⚠️ pos_menu_configs auto-set sale_unit migration error:', e) }

  // Migration: add sealed_qty to stock_items
  try {
    const cols = db.prepare(`PRAGMA table_info(stock_items)`).all() as any[]
    if (!cols.some((c: any) => c.name === 'sealed_qty')) {
      db.exec(`ALTER TABLE stock_items ADD COLUMN sealed_qty INTEGER DEFAULT 0`)
      console.log('✅ Migration: added sealed_qty to stock_items')
    }
  } catch (e) { console.error('⚠️ stock_items sealed_qty migration error:', e) }

  // Migration: per-user MCP API key (linked to login account, not tenant)
  try {
    const cols = db.prepare(`PRAGMA table_info(users)`).all() as any[]
    if (!cols.some((c: any) => c.name === 'mcp_api_key')) {
      db.exec(`ALTER TABLE users ADD COLUMN mcp_api_key TEXT`)
      console.log('✅ Migration: users.mcp_api_key added')
    }
  } catch (e) { console.error('⚠️ users.mcp_api_key migration error:', e) }

  // Migration: make purchase_orders.supplier_id nullable (needed for AI-generated draft POs)
  try {
    if (makePoSupplierNullable(db)) console.log('✅ Migration: purchase_orders.supplier_id is now nullable')
  } catch (e) {
    console.error('⚠️ purchase_orders supplier_id nullable migration error:', e)
  }

  // Migration: add department column and normalize legacy roles
  try {
    const userCols = db.prepare(`PRAGMA table_info(users)`).all() as any[]
    if (!userCols.some((c: any) => c.name === 'department')) {
      db.exec(`ALTER TABLE users ADD COLUMN department TEXT`)
      console.log('✅ Migration: users.department added')
    }
    db.prepare(`UPDATE users SET role = 'ADMIN' WHERE role = 'MASTER'`).run()
    db.prepare(`UPDATE users SET role = 'USER' WHERE role NOT IN ('ADMIN', 'POWERUSER', 'USER')`).run()
    console.log('✅ Migration: legacy roles normalized')
  } catch (e) {
    console.error('⚠️ users role/department migration error:', e)
  }

  // Migration: atomic document number sequences
  // ponytail: one-row-per-(tenant,doc_type,year) counter replaces COUNT(*)+1,
  // eliminating duplicate document numbers under concurrent inserts.
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS document_sequences (
        tenant_id TEXT NOT NULL,
        doc_type TEXT NOT NULL,
        year INTEGER NOT NULL DEFAULT 0,
        last_number INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (tenant_id, doc_type, year)
      );
      CREATE INDEX IF NOT EXISTS idx_document_sequences_tenant ON document_sequences(tenant_id);
    `)
    // Seed counters from existing document tables so the first atomic number
    // continues after the existing highest sequence, avoiding collisions on upgrade.
    // ponytail: seeded as total per tenant/year=0; this is safe because the new
    // atomic sequence will always exceed the prior COUNT(*)+1 generated numbers.
    const seedMap = DOC_NUMBER_TABLES
    for (const [docType, table] of seedMap) {
      try {
        const cols = db.prepare(`PRAGMA table_info(${table})`).all() as any[]
        if (!cols.some((c: any) => c.name === 'tenant_id')) {
          console.log(`⚠️ document_sequences seed skipped for ${table}: no tenant_id column`)
          continue
        }
        // ponytail: seed from MAX numeric tail of the document number, not COUNT(*).
        // COUNT drifts below MAX when documents are deleted, causing duplicate
        // numbers after restart. Never decrease an existing counter.
        const numCol = cols.find((c: any) => c.name.endsWith('_number'))
        if (!numCol) {
          console.log(`⚠️ document_sequences seed skipped for ${table}: no *_number column`)
          continue
        }
        const rows = db.prepare(`SELECT tenant_id, ${numCol.name} AS num FROM ${table}`).all() as any[]
        const maxByTenant = new Map<string, number>()
        for (const r of rows) {
          const tail = docSeqOf(r.num)
          if (tail === null) continue
          const cur = maxByTenant.get(r.tenant_id) || 0
          if (tail > cur) maxByTenant.set(r.tenant_id, tail)
        }
        const upsert = db.prepare(`
          INSERT INTO document_sequences (tenant_id, doc_type, year, last_number, updated_at)
          VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
          ON CONFLICT(tenant_id, doc_type, year) DO UPDATE SET
            -- ตัวนับ >= MAX_DOC_SEQ = โดนบั๊กเก่าอ่านวันที่เป็นลำดับ (180926) → ซ่อมลงมาเป็นค่าจริง
            last_number = CASE WHEN last_number >= ${MAX_DOC_SEQ} THEN excluded.last_number
                               ELSE MAX(last_number, excluded.last_number) END,
            updated_at = CURRENT_TIMESTAMP
        `)
        // ponytail: generateNumber() call sites are split — some pass no year segment
        // (bucket year=0: PO, WORK_ORDER, SUBCONTRACT family) and most pass the current
        // calendar year (bucket year=<current year>: GOODS_RECEIPT, INVOICE, JOURNAL,
        // QUOTATION, SALES_ORDER, PURCHASE_REQUEST, etc). Seeding only year=0 left the
        // year-bucket counter unsynced with real data, so it could fall behind and
        // collide with existing numbers (e.g. after a direct-SQL data seed). Sync both
        // buckets so whichever one a given doc type actually reads stays ahead of MAX.
        const currentYear = new Date().getFullYear()
        for (const [tenantId, maxNum] of maxByTenant) {
          upsert.run(tenantId, docType, 0, maxNum)
          upsert.run(tenantId, docType, currentYear, maxNum)
        }
      } catch (seedErr) {
        console.error(`⚠️ document_sequences seed error for ${table}:`, seedErr)
      }
    }
    console.log('✅ Migration: document_sequences table ready')
  } catch (e) {
    console.error('⚠️ document_sequences migration error:', e)
  }

  // Migration: configurable document number formats (Settings → เลขที่เอกสาร)
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS document_number_formats (
        tenant_id TEXT NOT NULL,
        doc_type TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        prefix TEXT NOT NULL,
        padding INTEGER NOT NULL DEFAULT 3,
        date_format TEXT NOT NULL DEFAULT 'DDMMYY',
        separator TEXT NOT NULL DEFAULT '-',
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (tenant_id, doc_type)
      );
    `)
    // เริ่มเลข 001 ใหม่ทุก YEAR/MONTH/DAY — ค่าเดิม YEAR = ต่อเนื่องทั้งปีเหมือนก่อนมีคอลัมน์นี้
    const dnfCols = db.prepare("PRAGMA table_info(document_number_formats)").all() as any[]
    if (!dnfCols.some(c => c.name === 'reset_period')) {
      db.exec("ALTER TABLE document_number_formats ADD COLUMN reset_period TEXT NOT NULL DEFAULT 'YEAR'")
    }
    console.log('✅ Migration: document_number_formats table ready')
  } catch (e) {
    console.error('⚠️ document_number_formats migration error:', e)
  }

  // ตั๋วครัว: ลด/ลบรายการหลังส่งครัวต้องเห็นบนจอ KDS (เดิมตั๋วเก็บจำนวนตอนส่ง แล้วไม่เคยเปลี่ยนตาม)
  try {
    const kdsCols = db.prepare('PRAGMA table_info(pos_kds_ticket_items)').all() as any[]
    if (kdsCols.length && !kdsCols.some(c => c.name === 'void_qty')) {
      db.exec('ALTER TABLE pos_kds_ticket_items ADD COLUMN void_qty INTEGER NOT NULL DEFAULT 0')
      db.exec('ALTER TABLE pos_kds_ticket_items ADD COLUMN void_reason TEXT')
    }
    console.log('✅ Migration: pos_kds_ticket_items void columns ready')
  } catch (e) {
    console.error('⚠️ pos_kds_ticket_items void columns migration error:', e)
  }

  // Migration: document settings for print layout (Settings -> ตั้งค่าหน้ากระดาษ/เอกสาร). One JSON blob per
  // tenant so the Settings page can read/write it whole and add new keys later without
  // a migration (see GET/PUT /api/settings/documents in settings.routes.ts).
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS document_settings (
        tenant_id TEXT PRIMARY KEY,
        settings_json TEXT NOT NULL,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP
      );
    `)
    console.log('✅ Migration: document_settings table ready')
  } catch (e) {
    console.error('⚠️ document_settings migration error:', e)
  }

  // Migration: QC ↔ Work Order integration (Phase 1)
  // Links qc_inspections to a work_order and tracks inspected/passed/rejected qty
  // so work order completion can be gated on QC results and use QC-verified quantities.
  try {
    const cols = db.prepare(`PRAGMA table_info(qc_inspections)`).all() as any[]
    if (!cols.some((c: any) => c.name === 'work_order_id')) {
      db.exec(`ALTER TABLE qc_inspections ADD COLUMN work_order_id TEXT`)
      console.log('✅ Migration: added work_order_id to qc_inspections')
    }
    if (!cols.some((c: any) => c.name === 'inspected_qty')) {
      db.exec(`ALTER TABLE qc_inspections ADD COLUMN inspected_qty INTEGER DEFAULT 0`)
      console.log('✅ Migration: added inspected_qty to qc_inspections')
    }
    if (!cols.some((c: any) => c.name === 'passed_qty')) {
      db.exec(`ALTER TABLE qc_inspections ADD COLUMN passed_qty INTEGER DEFAULT 0`)
      console.log('✅ Migration: added passed_qty to qc_inspections')
    }
    if (!cols.some((c: any) => c.name === 'rejected_qty')) {
      db.exec(`ALTER TABLE qc_inspections ADD COLUMN rejected_qty INTEGER DEFAULT 0`)
      console.log('✅ Migration: added rejected_qty to qc_inspections')
    }
    db.exec(`CREATE INDEX IF NOT EXISTS idx_qc_inspections_wo ON qc_inspections(work_order_id)`)
    console.log('✅ Migration: qc_inspections work_order columns/index ready')
  } catch (e) {
    console.error('⚠️ qc_inspections work_order migration error:', e)
  }

  // Migration: QC gate toggle on company_settings (default 0 = disabled → preserves existing behavior)
  try {
    db.exec(`ALTER TABLE company_settings ADD COLUMN qc_gate_enabled INTEGER DEFAULT 0`)
    console.log('✅ Migration: company_settings.qc_gate_enabled added')
  } catch { /* column already exists */ }

  // Migration: Phase 2 — Subcontract piece-rate labor (wo_subcontracts)
  // Table is also created via CREATE TABLE IF NOT EXISTS in schema.ts (applySchema runs on
  // every boot); repeated here for parity with the other table migrations in this file and
  // as a safety net in case applySchema and runMigrations ever diverge.
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS wo_subcontracts (
        id TEXT PRIMARY KEY,
        tenant_id TEXT,
        contract_number TEXT,
        work_order_id TEXT NOT NULL,
        supplier_id TEXT NOT NULL,
        supplier_name TEXT,
        contract_type TEXT DEFAULT 'PIECE_RATE',
        purchase_order_id TEXT,
        rate_per_unit REAL DEFAULT 0,
        agreed_qty INTEGER DEFAULT 0,
        received_qty INTEGER DEFAULT 0,
        billed_qty INTEGER DEFAULT 0,
        labor_amount REAL DEFAULT 0,
        wht_rate REAL DEFAULT 3,
        paid_amount REAL DEFAULT 0,
        status TEXT DEFAULT 'OPEN',
        due_date TEXT, notes TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(tenant_id, contract_number)
      );
      CREATE INDEX IF NOT EXISTS idx_wo_subcontracts_wo ON wo_subcontracts(work_order_id);
    `)
    console.log('✅ Migration: wo_subcontracts table ready')
  } catch (e) {
    console.error('⚠️ wo_subcontracts migration error:', e)
  }

  // Migration: Phase 3 — Outsource material issue/receipt + off-site stock ledger
  // Tables are also created via CREATE TABLE IF NOT EXISTS in schema.ts (applySchema runs on
  // every boot); repeated here for parity with the other table migrations in this file and
  // as a safety net in case applySchema and runMigrations ever diverge.
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS subcon_material_issues (
        id TEXT PRIMARY KEY,
        tenant_id TEXT,
        issue_number TEXT,
        subcontract_id TEXT NOT NULL,
        stock_item_id TEXT NOT NULL,
        item_name TEXT, quantity REAL, unit TEXT,
        unit_cost REAL DEFAULT 0,
        total_value REAL DEFAULT 0,
        issued_at TEXT DEFAULT CURRENT_TIMESTAMP, issued_by TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_smi_contract ON subcon_material_issues(subcontract_id);

      CREATE TABLE IF NOT EXISTS subcon_receipts (
        id TEXT PRIMARY KEY,
        tenant_id TEXT,
        receipt_number TEXT,
        subcontract_id TEXT NOT NULL,
        received_qty INTEGER DEFAULT 0,
        scrap_qty INTEGER DEFAULT 0,
        shortage_qty INTEGER DEFAULT 0,
        qc_inspection_id TEXT,
        material_reconcile TEXT DEFAULT '[]',
        notes TEXT,
        received_at TEXT DEFAULT CURRENT_TIMESTAMP, received_by TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_src_contract ON subcon_receipts(subcontract_id);

      CREATE TABLE IF NOT EXISTS subcon_stock (
        id TEXT PRIMARY KEY,
        tenant_id TEXT,
        supplier_id TEXT NOT NULL, supplier_name TEXT,
        stock_item_id TEXT NOT NULL, item_name TEXT, unit TEXT,
        quantity REAL DEFAULT 0,
        total_value REAL DEFAULT 0,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(tenant_id, supplier_id, stock_item_id)
      );
    `)
    console.log('✅ Migration: subcon_material_issues / subcon_receipts / subcon_stock tables ready')
  } catch (e) {
    console.error('⚠️ subcon outsource tables migration error:', e)
  }

  // Migration: toggle for "subcon stock value" stat card on Stock page (default 1 = shown → preserves existing behavior)
  try {
    db.exec(`ALTER TABLE company_settings ADD COLUMN show_subcon_stock_widget INTEGER DEFAULT 1`)
    console.log('✅ Migration: company_settings.show_subcon_stock_widget added')
  } catch { /* column already exists */ }

  // Migration: password_changed_at — lets /auth/refresh reject refresh tokens
  // issued before the user's last password change (session revocation).
  try {
    db.exec(`ALTER TABLE users ADD COLUMN password_changed_at TEXT`)
    console.log('✅ Migration: users.password_changed_at added')
  } catch { /* column already exists */ }

  // Migration: business_unit on journal_entries — attributes each JE to
  // RETAIL (POS) / WHOLESALE (sales orders/invoices) / ONLINE (platform ads) / OTHER.
  // Set at creation time by each JE-creating source; backfilled here for existing rows.
  try {
    db.exec(`ALTER TABLE journal_entries ADD COLUMN business_unit TEXT`)
    console.log('✅ Migration: journal_entries.business_unit added')
  } catch { /* column already exists */ }

  try {
    // ponytail: heuristic backfill from reference_type — the only signal old rows carry.
    // Idempotent (only touches rows still missing business_unit), safe to run every boot.
    const backfilled = db.prepare(`
      UPDATE journal_entries
      SET business_unit = CASE
        WHEN reference_type IN ('POS_SALE','POS_COGS','POS_CANCEL','POS_VOID') THEN 'RETAIL'
        WHEN reference_type IN ('INVOICE','PAYMENT') THEN 'WHOLESALE'
        WHEN reference_type = 'AD_SPEND' THEN 'ONLINE'
        ELSE 'OTHER'
      END
      WHERE business_unit IS NULL
    `).run()
    if (backfilled.changes > 0) {
      console.log(`✅ Migration: backfilled business_unit on ${backfilled.changes} journal_entries`)
    }
  } catch (e) { console.error('⚠️ business_unit backfill error:', e) }

  // ==================== SUBSCRIPTION PLANS SEED + TENANT BACKFILL ====================
  // 4 แพ็กเกจตามตารางราคา — INSERT OR IGNORE จึง idempotent, MASTER แก้ผ่าน /api/master/plans ทีหลังได้
  try {
    const insertPlan = db.prepare(`
      INSERT OR IGNORE INTO subscription_plans
        (id, code, name, description, price_monthly, price_yearly, max_users, max_products, max_pos_shifts, features, sort_order)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `)
    const plans: any[][] = [
      ['plan_free', 'free', 'Free', 'ซื้อขายพื้นฐาน ไม่มีวันหมดอายุ', 0, 0, 1, 100, 1,
        JSON.stringify(['stock', 'sales', 'purchase', 'pos']), 1],
      ['plan_starter', 'starter', 'Starter', 'สำหรับร้านค้าเริ่มต้น', 990, 9900, 3, null, 1,
        JSON.stringify(['stock', 'sales', 'crm', 'pos', 'reports']), 2],
      ['plan_business', 'business', 'Business', 'ครบทั้งผลิตและบัญชี', 2490, 24900, 15, null, null,
        JSON.stringify(['stock', 'sales', 'crm', 'pos', 'reports', 'bom', 'work_orders', 'purchase', 'kds', 'accounting', 'tax', 'ai']), 3],
    ]
    for (const p of plans) insertPlan.run(...p)
    console.log('✅ Migration: subscription plans seeded')
  } catch (e) { console.error('⚠️ subscription plans seed error:', e) }

  // Backfill tenant เดิม (จาก company_settings) ที่ยังไม่มี subscription → ACTIVE/enterprise_ai
  // grandfather ไว้ไม่ให้ฟีเจอร์หาย — MASTER ค่อยปรับแพ็กเกจทีหลัง
  try {
    const backfill = db.prepare(`
      INSERT OR IGNORE INTO tenant_subscriptions
        (id, tenant_id, plan_code, status, current_period_start, current_period_end)
      SELECT lower(hex(randomblob(8))), cs.tenant_id, 'enterprise_ai', 'ACTIVE',
             datetime('now'), datetime('now', '+100 years')
      FROM company_settings cs
    `).run()
    if (backfill.changes > 0) {
      console.log(`✅ Migration: backfilled ${backfill.changes} tenant subscription(s) as ACTIVE/enterprise_ai`)
    }
  } catch (e) { console.error('⚠️ tenant subscription backfill error:', e) }

  // ==================== SUBSCRIPTION PLANS v2 (Base + Pack + Add-on) — 2026-10-12 ====================
  // packs/addons ต่อ tenant (ดู PACK_FEATURES/ADDON_FEATURES ใน subscription.service.ts)
  // stripe_* ไว้ผูกกับ Stripe subscription ในเฟสถัดไป
  for (const [col, def] of [
    ['packs', `TEXT DEFAULT '[]'`],
    ['addons', `TEXT DEFAULT '{}'`],
    ['stripe_customer_id', 'TEXT'],
    ['stripe_subscription_id', 'TEXT'],
    ['pending_change', 'TEXT'], // JSON Selection + effectiveAt: ลดแพ็กที่ตั้งเวลาไว้ (มีผลวันครบรอบ)
    ['cancel_at', 'TEXT'],      // กดยกเลิกใน Stripe Portal แล้ว ใช้ได้ถึงวันนี้
    ['trial_used', 'INTEGER DEFAULT 0'], // 1 = ห้ามทดลองฟรี (เบอร์โทรผู้สมัครเคยใช้สิทธิ์แล้ว)
  ] as const) {
    try { db.exec(`ALTER TABLE tenant_subscriptions ADD COLUMN ${col} ${def}`) } catch { /* มีแล้ว */ }
  }

  // ราคาตาม Phopy_Price.xlsx ชีต "แพ็กเกจ v2" — รันครั้งเดียว (เช็คจาก solo) ไม่งั้นทุกครั้งที่ boot
  // จะเขียนทับราคาที่ MASTER แก้ผ่าน /api/master/plans
  // starter/enterprise เดิมเก็บไว้ (is_active=0) เพราะลูกค้าเก่ายังอยู่บนแพ็กนั้น
  try {
    const hasV2 = db.prepare(`SELECT 1 FROM subscription_plans WHERE code = 'solo'`).get()
    if (!hasV2) {
      const base = ['stock', 'sales', 'purchase', 'pos', 'crm', 'reports']
      const allPacks = ['kds', 'platform_settlement', 'bom', 'work_orders', 'accounting', 'tax']
      // free/business มีแถวเดิมอยู่แล้ว (id + code ชนทั้งคู่) → UPDATE ก่อน ไม่มีค่อย INSERT
      const update = db.prepare(`
        UPDATE subscription_plans SET
          name = ?, description = ?, price_monthly = ?, price_yearly = ?, max_users = ?, max_products = ?,
          max_pos_shifts = ?, features = ?, is_active = 1, sort_order = ?, updated_at = CURRENT_TIMESTAMP
        WHERE code = ?
      `)
      const insert = db.prepare(`
        INSERT INTO subscription_plans
          (id, code, name, description, price_monthly, price_yearly, max_users, max_products, max_pos_shifts, features, is_active, sort_order)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
      `)
      const upsert = {
        run: (id: string, code: string, name: string, desc: string, pm: number, py: number,
              users: number | null, products: number | null, shifts: number | null, features: string, sort: number) => {
          const r = update.run(name, desc, pm, py, users, products, shifts, features, sort, code)
          if (r.changes === 0) insert.run(id, code, name, desc, pm, py, users, products, shifts, features, sort)
        },
      }
      const v2: any[][] = [
        ['plan_free', 'free', 'Free', 'ขาย สต็อก ซื้อ POS พื้นฐาน ไม่มีวันหมดอายุ', 0, 0, 1, 100, 1, base, 1],
        ['plan_solo', 'solo', 'Solo', 'ร้านเดี่ยว สินค้าไม่จำกัด', 299, 2990, 1, null, 1, base, 2],
        ['plan_business', 'business', 'Business', '3 ผู้ใช้ + เลือก 1 Pack', 690, 6900, 3, null, 1, base, 3],
        ['plan_business_plus', 'business_plus', 'Business+', '5 ผู้ใช้ + เลือก 2 Pack', 950, 9500, 5, null, 1, base, 4],
        ['plan_pro', 'pro', 'Pro', '8 ผู้ใช้ ครบ 4 Pack + Smart Unit + Backup', 1950, 19500, 8, null, null,
          [...base, ...allPacks, 'ai', 'smart_unit', 'backup'], 5],
        ['plan_enterprise_ai', 'enterprise_ai', 'Enterprise AI', '20 ผู้ใช้ ครบทุกโมดูล + AI + API', 3490, 34900, 20, null, null,
          [...base, ...allPacks, 'ai', 'smart_unit', 'backup', 'multi_currency', 'subcontract', 'api_access', 'hr'], 6],
      ]
      db.transaction(() => {
        for (const [id, code, name, desc, pm, py, users, products, shifts, features, sort] of v2) {
          upsert.run(id, code, name, desc, pm, py, users, products, shifts, JSON.stringify(features), sort)
        }
        db.prepare(`UPDATE subscription_plans SET is_active = 0, sort_order = 90 WHERE code = 'starter'`).run()
      })()
      console.log('✅ Migration: subscription plans v2 seeded (free/solo/business/business_plus/pro/enterprise_ai)')
    }
  } catch (e) { console.error('⚠️ subscription plans v2 seed error:', e) }

  // 2026-11-02: เลิกแพ็ก Enterprise เก่า (5,990) ใช้ Enterprise AI ตัวเดียว — ลบเฉพาะเมื่อไม่มี tenant ค้างอยู่บนแพ็กนั้น
  try {
    db.prepare(`DELETE FROM subscription_plans WHERE code = 'enterprise'
      AND NOT EXISTS (SELECT 1 FROM tenant_subscriptions WHERE plan_code = 'enterprise')`).run()
  } catch (e) { console.error('⚠️ drop legacy enterprise plan error:', e) }

  // 2026-10-13: Business ได้ 2 Pack (เดิม 1), Business+ ได้ 3 Pack (เดิม 2) — จำนวนจริงอยู่ที่ billing.catalog.ts
  // แก้เฉพาะคำอธิบายที่ยังเป็นข้อความเดิม (ถ้า MASTER แก้เองแล้วไม่ทับ)
  try {
    const fix = db.prepare('UPDATE subscription_plans SET description = ? WHERE code = ? AND description = ?')
    fix.run('3 ผู้ใช้ + เลือก 2 Pack', 'business', '3 ผู้ใช้ + เลือก 1 Pack')
    fix.run('5 ผู้ใช้ + เลือก 3 Pack', 'business_plus', '5 ผู้ใช้ + เลือก 2 Pack')
  } catch (e) { console.error('⚠️ plan pack description update error:', e) }

  // signup_requests — self-service signup awaiting Master approval (no tenant until approved)
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS signup_requests (
        id TEXT PRIMARY KEY,
        business_name TEXT NOT NULL,
        admin_name TEXT NOT NULL,
        email TEXT NOT NULL,
        password_hash TEXT NOT NULL,
        phone TEXT,
        status TEXT NOT NULL DEFAULT 'pending',
        tenant_id TEXT,
        reject_reason TEXT,
        reviewed_by TEXT,
        reviewed_at TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      )
    `)
    db.exec(`CREATE INDEX IF NOT EXISTS idx_signup_requests_status ON signup_requests(status)`)
    db.exec(`CREATE INDEX IF NOT EXISTS idx_signup_requests_email ON signup_requests(email)`)
    console.log('✅ Migration: signup_requests table ready')
  } catch (e) { console.error('⚠️ signup_requests migration error:', e) }

  // bank_accounts — QR รับเงิน + ผูกบัญชี GL (บัญชีย่อยใต้ 1102)
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS bank_accounts (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        bank_name TEXT NOT NULL,
        account_name TEXT NOT NULL,
        account_number TEXT NOT NULL,
        qr_code_base64 TEXT,
        account_id TEXT NOT NULL,
        is_default BOOLEAN DEFAULT 0,
        is_active BOOLEAN DEFAULT 1,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (account_id) REFERENCES accounts(id)
      )
    `)
    console.log('✅ Migration: bank_accounts table ready')
  } catch (e) { console.error('⚠️ bank_accounts migration error:', e) }

  // Link receipts / supplier_payments / pos_payments to the bank account used, so
  // journal posting can resolve the correct linked GL sub-account per payment.
  try {
    db.exec(`ALTER TABLE receipts ADD COLUMN bank_account_id TEXT`)
    console.log('✅ Migration: receipts.bank_account_id added')
  } catch { /* column already exists */ }

  try {
    db.exec(`ALTER TABLE supplier_payments ADD COLUMN bank_account_id TEXT`)
    console.log('✅ Migration: supplier_payments.bank_account_id added')
  } catch { /* column already exists */ }

  try {
    db.exec(`ALTER TABLE pos_payments ADD COLUMN bank_account_id TEXT`)
    console.log('✅ Migration: pos_payments.bank_account_id added')
  } catch { /* column already exists */ }

  // Migration: schema drift — company_settings.mcp_api_key / mcp_user_limit exist on
  // production but were missing from schema.ts's company_settings table def. Must run
  // BEFORE the idx_company_settings_mcp_api_key unique index below, or index creation
  // silently fails on a fresh DB.
  ;[
    "ALTER TABLE company_settings ADD COLUMN mcp_api_key TEXT",
    "ALTER TABLE company_settings ADD COLUMN mcp_user_limit INTEGER DEFAULT 1",
  ].forEach(sql => { try { db.exec(sql) } catch { /* column already exists */ } })

  // MCP API key ต้องไม่ซ้ำข้ามบริษัท — resolveTenant() ใช้ LIMIT 1 ถ้าคีย์ซ้ำจะ route ไป tenant ไหนก็ได้
  try {
    db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_users_mcp_api_key
      ON users(mcp_api_key) WHERE mcp_api_key IS NOT NULL AND mcp_api_key != ''
    `)
    db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_company_settings_mcp_api_key
      ON company_settings(mcp_api_key) WHERE mcp_api_key IS NOT NULL AND mcp_api_key != ''
    `)
    console.log('✅ Migration: unique index on mcp_api_key ready')
  } catch (e) { console.error('⚠️ mcp_api_key unique index migration error:', e) }

  // Goods receipts: remember exactly what was written to stock at confirm time so
  // cancelling a receipt can reverse the identical amount instead of re-deriving it
  // from unit-conversion rules that may have been edited or deleted since.
  // (goods_receipt_items.stock_qty)
  for (const col of [
    'stock_item_id TEXT',
    'stock_qty REAL',
    'stock_sealed_qty REAL',
    'stock_factor REAL',
  ]) {
    try {
      db.exec(`ALTER TABLE goods_receipt_items ADD COLUMN ${col}`)
      console.log(`✅ Migration: goods_receipt_items.${col.split(' ')[0]} added`)
    } catch { /* column already exists */ }
  }

  // BOM output qty/unit: ก่อนหน้านี้ BOM 1 ใบสมมติว่าผลิตได้ 1 หน่วยเสมอ ทำให้กรณี
  // ผลิตแบบ "ซื้อผ้ามาเป็นม้วน → ตัดแบ่งเป็นเมตร (คนละ SKU)" คำนวณต้นทุนต่อหน่วยผิด
  // และปิดใบสั่งงานแล้วไม่รู้ว่า 1 รอบผลิตได้กี่หน่วยผลผลิตจริง — ต้องเก็บ output_qty/
  // output_unit ต่อ BOM แทนการ hardcode = 1. บาก backfill output_qty = 1 ให้แถวเดิม
  // เพื่อไม่ให้ต้นทุนของ BOM ที่มีอยู่แล้วเปลี่ยนค่า (totalCost / 1 = totalCost เท่าเดิม)
  try {
    const cols = db.prepare(`PRAGMA table_info(boms)`).all() as any[]
    if (!cols.some((c: any) => c.name === 'output_qty')) {
      db.exec(`ALTER TABLE boms ADD COLUMN output_qty REAL DEFAULT 1`)
      db.exec(`UPDATE boms SET output_qty = 1 WHERE output_qty IS NULL`)
      console.log('✅ Migration: added output_qty to boms (backfilled = 1)')
    }
    if (!cols.some((c: any) => c.name === 'output_unit')) {
      db.exec(`ALTER TABLE boms ADD COLUMN output_unit TEXT`)
      console.log('✅ Migration: added output_unit to boms (NULL = ใช้ base_unit ของ product)')
    }
  } catch (e) { console.error('⚠️ boms output_qty/output_unit migration error:', e) }

  // Work order unit: ปิดใบสั่งงาน (COMPLETED) ต้องรู้ว่า completed_qty กรอกมาเป็นหน่วยไหน
  // ก่อนจะแปลงเข้าหน่วยฐานของสินค้าสำเร็จรูป (ดู workOrder.routes.ts status === 'COMPLETED')
  // NULL = ใช้หน่วยของสินค้าตาม BOM เหมือนพฤติกรรมเดิม (ไม่ต้องแปลง)
  try {
    const cols = db.prepare(`PRAGMA table_info(work_orders)`).all() as any[]
    if (!cols.some((c: any) => c.name === 'unit')) {
      db.exec(`ALTER TABLE work_orders ADD COLUMN unit TEXT`)
      console.log('✅ Migration: added unit to work_orders')
    }
  } catch (e) { console.error('⚠️ work_orders unit migration error:', e) }

  // Goods receipt invoicing dedup: once a GR is pulled into a purchase invoice it must
  // not be selectable for another invoice (was previously unenforced — same GR/PO could
  // be invoiced twice). invoiced_at is separate from status (DRAFT/CONFIRMED/CANCELLED)
  // which tracks stock receipt, not billing.
  try {
    const grCols = db.prepare(`PRAGMA table_info(goods_receipts)`).all() as any[]
    if (!grCols.some((c: any) => c.name === 'invoiced_at')) {
      db.exec(`ALTER TABLE goods_receipts ADD COLUMN invoiced_at TEXT`)
      console.log('✅ Migration: added invoiced_at to goods_receipts')
    }
  } catch (e) { console.error('⚠️ goods_receipts invoiced_at migration error:', e) }

  // ==================== SUBSCRIPTION PLANS v2.1 — Phopy_Price.xlsx 2026-10-13 ====================
  // Business 2 Pack + Multi-Currency, Business+ ฿990 3 Pack + Smart Unit/Multi-Currency/Backup,
  // Pro + Multi-Currency/Subcontract. เพิ่มฟีเจอร์แบบ set (รันซ้ำได้) และแก้ราคาเฉพาะถ้ายังเป็นค่าเดิม
  // ไม่งั้นจะทับราคาที่ MASTER แก้ผ่าน /api/master/plans
  try {
    const add: Record<string, string[]> = {
      business: ['multi_currency'],
      business_plus: ['smart_unit', 'multi_currency', 'backup'],
      pro: ['multi_currency', 'subcontract'],
    }
    const get = db.prepare(`SELECT features FROM subscription_plans WHERE code = ?`)
    const setF = db.prepare(`UPDATE subscription_plans SET features = ?, updated_at = CURRENT_TIMESTAMP WHERE code = ?`)
    db.transaction(() => {
      for (const [code, feats] of Object.entries(add)) {
        const row = get.get(code) as any
        if (!row) continue
        const f = new Set<string>(JSON.parse(row.features || '[]'))
        const before = f.size
        feats.forEach(x => f.add(x))
        if (f.size !== before) setF.run(JSON.stringify([...f]), code)
      }
      db.prepare(`UPDATE subscription_plans SET price_monthly = 990, price_yearly = 9900, description = '5 ผู้ใช้ + เลือก 3 Pack'
                  WHERE code = 'business_plus' AND price_monthly = 950`).run()
      db.prepare(`UPDATE subscription_plans SET description = '3 ผู้ใช้ + เลือก 2 Pack' WHERE code = 'business' AND description = '3 ผู้ใช้ + เลือก 1 Pack'`).run()
    })()
  } catch (e) { console.error('⚠️ subscription plans v2.1 error:', e) }

  // ==================== purchase_price / purchase_unit (stock_items) ====================
  // Shop owners only know what they PAID per purchased unit ("1 pack of eggs = 133 บาท"),
  // never the derived price-per-base-unit ("4.4333 บาท/ฟอง") — the UI label said "ต่อ แพ็ค"
  // but the field underneath stored/showed a per-base-unit number, so owners kept typing
  // the pack price into a field that meant something else and got silently wrong stock
  // costs. purchase_price/purchase_unit store what the owner actually knows; unit_cost
  // KEEPS its existing meaning (price per 1 base_unit) and is now DERIVED from these two:
  //   unit_cost = purchase_price / factor(purchase_unit → base_unit)
  // See priceToBaseUnitCost() in stock.routes.ts / purchase.routes.ts for the write side.
  //
  // Standard-units table duplicated (not imported) from unitConversion.service.ts on
  // purpose: that service does `import db from '../db/sqlite'`, and this migration runs
  // synchronously INSIDE db/sqlite.ts's own module init, before its `export default db`
  // line executes — importing the service here would read `db` as undefined and crash
  // the very first query it runs. Keeping this file import-free (as it already was)
  // avoids that circular-require trap entirely.
  const BACKFILL_STANDARD_FACTORS: Record<string, number> = {
    'kg->g': 1000, 'g->kg': 0.001, 'kg->mg': 1_000_000, 'mg->g': 0.001, 'g->mg': 1000,
    'lb->kg': 0.453592, 'kg->lb': 2.20462, 'oz->g': 28.3495, 'g->oz': 0.035274,
    'hg->g': 100, 'g->hg': 0.01, 'hg->kg': 0.1, 'kg->hg': 10,
    'inch->cm': 2.54, 'cm->inch': 0.393701, 'inch->mm': 25.4, 'mm->inch': 0.0393701,
    'm->cm': 100, 'cm->m': 0.01, 'm->mm': 1000, 'mm->m': 0.001, 'km->m': 1000, 'm->km': 0.001,
    'ft->m': 0.3048, 'm->ft': 3.28084, 'yard->m': 0.9144, 'm->yard': 1.09361,
    'yard->cm': 91.44, 'cm->yard': 0.0109361,
    'l->ml': 1000, 'ml->l': 0.001, 'gallon->l': 3.78541, 'l->gallon': 0.264172,
    'fl_oz->ml': 29.5735, 'ml->fl_oz': 0.033814,
    'm2->cm2': 10000, 'cm2->m2': 0.0001,
    'dozen->pcs': 12, 'pcs->dozen': 0.083333, 'gross->pcs': 144, 'pcs->gross': 0.006944,
    'gross->dozen': 12, 'dozen->gross': 0.083333, 'pair->pcs': 2, 'pcs->pair': 0.5,
  }

  // Best-effort SINGLE-HOP resolver (no multi-hop graph search like the real
  // unitConversion.service.ts) — good enough for a one-time backfill sanity check.
  // Returns null when the factor can't be determined this way; callers must treat
  // that as "unknown / can't verify", never as "mismatch".
  function resolveFactorForBackfillCheck(
    db: any,
    tenantId: string,
    fromUnit: string,
    toUnit: string,
    materialId: string | null
  ): number | null {
    const from = String(fromUnit || '').trim().toLowerCase()
    const to = String(toUnit || '').trim().toLowerCase()
    if (!from || !to) return null
    if (from === to) return 1

    try {
      if (materialId) {
        const rows = db.prepare(
          `SELECT from_unit, to_unit, conversion_factor FROM unit_conversions WHERE material_id = ? AND tenant_id = ?`
        ).all(materialId, tenantId) as any[]
        for (const r of rows) {
          const rf = String(r.from_unit).trim().toLowerCase()
          const rt = String(r.to_unit).trim().toLowerCase()
          if (rf === from && rt === to) return Number(r.conversion_factor)
          if (rf === to && rt === from && Number(r.conversion_factor) > 0) return 1 / Number(r.conversion_factor)
        }
      }
      const gRows = db.prepare(
        `SELECT from_unit, to_unit, conversion_factor FROM unit_conversions WHERE tenant_id = ? AND material_id IS NULL`
      ).all(tenantId) as any[]
      for (const r of gRows) {
        const rf = String(r.from_unit).trim().toLowerCase()
        const rt = String(r.to_unit).trim().toLowerCase()
        if (rf === from && rt === to) return Number(r.conversion_factor)
        if (rf === to && rt === from && Number(r.conversion_factor) > 0) return 1 / Number(r.conversion_factor)
      }
    } catch {
      // unit_conversions table may not exist yet on a brand-new db — treat as unresolved
    }

    const key = `${from}->${to}`
    if (BACKFILL_STANDARD_FACTORS[key] !== undefined) return BACKFILL_STANDARD_FACTORS[key]
    const revKey = `${to}->${from}`
    if (BACKFILL_STANDARD_FACTORS[revKey] !== undefined && BACKFILL_STANDARD_FACTORS[revKey] > 0) {
      return 1 / BACKFILL_STANDARD_FACTORS[revKey]
    }
    return null
  }

  try {
    const stockCols = db.prepare(`PRAGMA table_info(stock_items)`).all() as any[]
    const hasPurchasePrice = stockCols.some((c: any) => c.name === 'purchase_price')
    const hasPurchaseUnit = stockCols.some((c: any) => c.name === 'purchase_unit')

    if (!hasPurchasePrice) {
      db.exec(`ALTER TABLE stock_items ADD COLUMN purchase_price REAL`)
      console.log('✅ Migration: added purchase_price to stock_items')
    }
    if (!hasPurchaseUnit) {
      db.exec(`ALTER TABLE stock_items ADD COLUMN purchase_unit TEXT`)
      console.log('✅ Migration: added purchase_unit to stock_items')
    }

    // Backfill only runs the moment either column is first created — never again — so a
    // shop owner's later manual edits to purchase_price/purchase_unit can't be silently
    // overwritten by re-running this migration on every server start. unit_cost is NEVER
    // written here — its current value is assumed correct already.
    if (!hasPurchasePrice || !hasPurchaseUnit) {
      const items = db.prepare(`SELECT id, tenant_id, sku, name, material_id, base_unit, unit, unit_cost FROM stock_items`).all() as any[]
      const mismatches: string[] = []
      let unresolvedCount = 0
      let filledFromHistory = 0
      let filledFromBaseUnit = 0

      for (const item of items) {
        const baseUnit = item.base_unit || item.unit
        let purchasePrice: number
        let purchaseUnit: string

        // Latest PO history for this item: purchase_order_items.material_id has been
        // used inconsistently across the app (sometimes it's stock_items.material_id —
        // the BOM-linked `materials` row — sometimes it's stock_items.id directly for
        // standalone stock, see the same OR-fallback pattern in purchase.routes.ts's
        // goods-receipt-confirm handler) so check both.
        const hist = db.prepare(`
          SELECT poi.unit_price as unit_price, poi.unit as unit
          FROM purchase_order_items poi
          JOIN purchase_orders po ON po.id = poi.purchase_order_id
          WHERE (poi.material_id = ? OR poi.material_id = ?)
            AND poi.unit IS NOT NULL AND poi.unit != ''
            AND poi.unit_price > 0
          ORDER BY po.created_at DESC, poi.rowid DESC
          LIMIT 1
        `).get(item.material_id, item.id) as any

        if (hist) {
          purchasePrice = Number(hist.unit_price)
          purchaseUnit = String(hist.unit)
          filledFromHistory++
        } else {
          purchasePrice = Number(item.unit_cost) || 0
          purchaseUnit = baseUnit
          filledFromBaseUnit++
        }

        db.prepare(`UPDATE stock_items SET purchase_price = ?, purchase_unit = ? WHERE id = ?`)
          .run(purchasePrice, purchaseUnit, item.id)

        // Sanity check only — never touches unit_cost. Flag rows where the formula
        // doesn't hold so a human can look at that specific item (this is EXPECTED for
        // rows whose only PO history predates the pricing fix and recorded a price in
        // the wrong unit).
        const factor = resolveFactorForBackfillCheck(db, item.tenant_id, purchaseUnit, baseUnit, item.id)
        if (factor === null) {
          unresolvedCount++
        } else {
          const expected = purchasePrice / factor
          const actual = Number(item.unit_cost) || 0
          const tolerance = Math.max(0.01, Math.abs(actual) * 0.01) // 1% or 0.01 บาท, whichever is bigger
          if (Math.abs(expected - actual) > tolerance) {
            mismatches.push(
              `   - [${item.sku}] ${item.name} (id=${item.id}): purchase_price=${purchasePrice} purchase_unit=${purchaseUnit} base_unit=${baseUnit} factor=${factor} ` +
              `→ purchase_price/factor=${expected.toFixed(4)} but unit_cost=${actual} (unit_cost left untouched)`
            )
          }
        }
      }

      console.log(`✅ Migration: backfilled purchase_price/purchase_unit for ${items.length} stock_items (${filledFromHistory} from PO history, ${filledFromBaseUnit} from base_unit fallback)`)
      if (unresolvedCount > 0) {
        console.log(`ℹ️ Migration purchase_price backfill: ${unresolvedCount} rows skipped formula check (no known unit conversion rule to verify against)`)
      }
      if (mismatches.length > 0) {
        console.warn(`⚠️ Migration purchase_price backfill: ${mismatches.length} rows where purchase_price/factor != unit_cost (unit_cost NOT modified, needs human review):`)
        for (const m of mismatches) console.warn(m)
      }
    }
  } catch (e) {
    console.error('⚠️ stock_items purchase_price/purchase_unit migration error:', e)
  }

  // Migration: allow_negative_stock — global toggle to permit selling/consuming
  // past zero (POS payment, sales order confirm, work order material issue) when
  // stock or BOM materials run short. Default 0 = keep the strict "no stock, no
  // sale" behaviour that was already in place.
  try {
    db.exec(`ALTER TABLE company_settings ADD COLUMN allow_negative_stock INTEGER DEFAULT 0`)
    console.log('✅ Migration: company_settings.allow_negative_stock added')
  } catch { /* column already exists */ }

  // Migration: require_pos_shift — global toggle to force cashiers to open a
  // POS shift before a bill can be paid. Default 0 = keep the existing
  // behaviour (sell without opening a shift) so existing tenants are not
  // suddenly blocked from selling.
  try {
    db.exec(`ALTER TABLE company_settings ADD COLUMN require_pos_shift INTEGER DEFAULT 0`)
    console.log('✅ Migration: company_settings.require_pos_shift added')
  } catch { /* column already exists */ }

  // Migration: pos_running_bills.shift_id — attributes a running bill to the
  // POS shift that was open when it was created, so shift close can sum
  // sales by shift_id instead of guessing from a time range. NULL for bills
  // created before this migration or while no shift was open.
  try {
    db.exec(`ALTER TABLE pos_running_bills ADD COLUMN shift_id TEXT`)
    db.exec(`CREATE INDEX IF NOT EXISTS idx_pos_bills_shift ON pos_running_bills(shift_id)`)
    console.log('✅ Migration: pos_running_bills.shift_id added')
  } catch { /* column already exists */ }

  // Migration: pos_shift_cash_movements — petty cash in/out of the POS
  // drawer during an open shift (paid-out for expenses, cash-in top-ups).
  // Each row also posts a GL entry immediately (see pos.routes.ts).
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS pos_shift_cash_movements (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        shift_id TEXT NOT NULL,
        type TEXT NOT NULL,              -- PAID_OUT | CASH_IN
        amount REAL NOT NULL,
        reason TEXT,
        account_id TEXT NOT NULL,        -- expense/source account chosen by the user
        created_by TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      );
      CREATE INDEX IF NOT EXISTS idx_pos_shift_cash_mv_shift ON pos_shift_cash_movements(shift_id);
    `)
    console.log('✅ Migration: pos_shift_cash_movements table ready')
  } catch (e) {
    console.error('⚠️ pos_shift_cash_movements migration error:', e)
  }

  // Migration: ใบจ่ายเงินผู้ขายที่จ่ายด้วย "เงินจาก POS" — ผูกกลับไปหารายการเงินออกจากลิ้นชัก
  // (pos_shift_cash_movements ที่ลงบัญชี 1182) ยอดคงเหลือรอจับคู่คำนวณสดจากผลรวมใบจ่ายที่ไม่ถูกยกเลิก
  try {
    db.exec(`ALTER TABLE supplier_payments ADD COLUMN pos_cash_movement_id TEXT`)
    console.log('✅ Migration: supplier_payments.pos_cash_movement_id added')
  } catch { /* column already exists */ }
  // ใบแจ้งหนี้ซื้อที่ฝั่ง Cr จับคู่กับเงินจาก POS โดยตรง (Dr ของ/2109 · Cr 1182) — ไม่ผ่านเจ้าหนี้
  try {
    db.exec(`ALTER TABLE purchase_invoices ADD COLUMN pos_cash_movement_id TEXT`)
    console.log('✅ Migration: purchase_invoices.pos_cash_movement_id added')
  } catch { /* column already exists */ }

  // Migration: purchase_return_items.material_id FK rebuild — it pointed at
  // materials(id), but every writer of this column (the return-modal's
  // MaterialSearchInput, backed by stockService.getAll() the same way
  // purchase_order_items.material_id / goods_receipt_items.material_id are
  // populated — both verified to match stock_items.id, not materials.id)
  // actually stores a stock_items.id there. materials only has ~42 rows vs
  // ~492 in stock_items, so the stale FK rejected essentially every insert
  // with "FOREIGN KEY constraint failed", meaning POST /purchase/returns
  // always 500'd and purchase_returns stayed permanently empty.
  // Rebuild via the standard SQLite recipe (FK off → new table → copy →
  // drop → rename → FK on → integrity check). Idempotent: skipped once the
  // FK already targets stock_items.
  try {
    const returnFkList = db.prepare(`PRAGMA foreign_key_list(purchase_return_items)`).all() as any[]
    const materialFk = returnFkList.find((fk: any) => fk.from === 'material_id')
    if (materialFk && materialFk.table !== 'stock_items') {
      db.exec(`PRAGMA foreign_keys=OFF`)
      const rebuild = db.transaction(() => {
        db.exec(`
          CREATE TABLE purchase_return_items_new (
            id TEXT PRIMARY KEY,
            tenant_id TEXT,
            purchase_return_id TEXT NOT NULL,
            goods_receipt_item_id TEXT,
            material_id TEXT,
            quantity REAL DEFAULT 0,
            unit_price REAL DEFAULT 0,
            reason TEXT,
            total_price REAL DEFAULT 0,
            FOREIGN KEY (purchase_return_id) REFERENCES purchase_returns(id) ON DELETE CASCADE,
            FOREIGN KEY (goods_receipt_item_id) REFERENCES goods_receipt_items(id),
            FOREIGN KEY (material_id) REFERENCES stock_items(id)
          )
        `)
        db.exec(`
          INSERT INTO purchase_return_items_new (id, tenant_id, purchase_return_id, goods_receipt_item_id, material_id, quantity, unit_price, reason, total_price)
          SELECT id, tenant_id, purchase_return_id, goods_receipt_item_id, material_id, quantity, unit_price, reason, total_price
          FROM purchase_return_items
        `)
        db.exec(`DROP TABLE purchase_return_items`)
        db.exec(`ALTER TABLE purchase_return_items_new RENAME TO purchase_return_items`)
      })
      rebuild()
      db.exec(`PRAGMA foreign_keys=ON`)
      const violations = db.prepare(`PRAGMA foreign_key_check(purchase_return_items)`).all()
      if (violations.length > 0) {
        console.error('⚠️ Migration: purchase_return_items FK rebuild left orphaned rows (needs manual review):', violations)
      } else {
        console.log('✅ Migration: purchase_return_items.material_id FK now points to stock_items(id)')
      }
    }
  } catch (e) {
    console.error('⚠️ purchase_return_items FK rebuild migration error:', e)
    try { db.exec(`PRAGMA foreign_keys=ON`) } catch {}
  }

  // Migration: add unit to purchase_return_items — หน้าคืนสินค้าให้ผู้ใช้เลือกหน่วยผ่าน
  // UnitPicker ได้ (คืนเป็น "ลัง"/"กล่อง" ไม่ใช่หน่วยฐานของสต็อกเสมอไป) แต่ตารางนี้ไม่มีคอลัมน์
  // เก็บหน่วยเลย ตอนยืนยันคืนของ (confirm) จึงตัด stock_items.quantity ด้วยเลขดิบที่ผู้ใช้กรอก
  // โดยไม่แปลงหน่วย — คืน 1 ลัง (12 ขวด) หักสต็อกออกไปแค่ 1 ขวด สต็อกเพี้ยนทันที
  try {
    const cols = db.prepare(`PRAGMA table_info(purchase_return_items)`).all() as any[]
    if (!cols.some((c: any) => c.name === 'unit')) {
      db.exec(`ALTER TABLE purchase_return_items ADD COLUMN unit TEXT`)
      console.log('✅ Migration: added unit to purchase_return_items')
    }
  } catch (e) { console.error('⚠️ purchase_return_items unit migration error:', e) }

  // Migration: credit_note_items.product_id NOT NULL + FK rebuild — same defect
  // class as purchase_return_items.material_id above. product_id was declared
  // NOT NULL REFERENCES products(id), but nothing in the real sales pipeline ever
  // populates a products.id here: invoice_items.product_id is NULL on every real
  // row (18/18) and stock_items.product_id is NULL on every real row (492/492).
  // products is a disconnected 12-row catalog, unrelated to what's actually sold.
  // Net effect: POST /sales/credit-notes with return-mode items always threw
  // "FOREIGN KEY constraint failed", so credit_note_items stayed permanently
  // empty (0 rows) and restoreCreditNoteStock() never had anything to restore.
  // Fix: make product_id nullable with no FK — creditNotes.ts already resolves
  // the actual stock item via invoice_item_id -> invoice_items.stock_item_id,
  // never via product_id, so nothing downstream depends on this constraint.
  // Same rebuild recipe as purchase_return_items. Idempotent: skipped once
  // product_id is already nullable.
  try {
    const cniCols = db.prepare(`PRAGMA table_info(credit_note_items)`).all() as any[]
    const productIdCol = cniCols.find((c: any) => c.name === 'product_id')
    if (productIdCol && productIdCol.notnull === 1) {
      db.exec(`PRAGMA foreign_keys=OFF`)
      const rebuild = db.transaction(() => {
        db.exec(`
          CREATE TABLE credit_note_items_new (
            id TEXT PRIMARY KEY,
            tenant_id TEXT,
            credit_note_id TEXT NOT NULL,
            invoice_item_id TEXT NOT NULL,
            product_id TEXT,
            quantity REAL DEFAULT 0,
            unit_price REAL DEFAULT 0,
            reason TEXT,
            total_price REAL DEFAULT 0,
            FOREIGN KEY (credit_note_id) REFERENCES credit_notes(id) ON DELETE CASCADE,
            FOREIGN KEY (invoice_item_id) REFERENCES invoice_items(id)
          )
        `)
        db.exec(`
          INSERT INTO credit_note_items_new (id, tenant_id, credit_note_id, invoice_item_id, product_id, quantity, unit_price, reason, total_price)
          SELECT id, tenant_id, credit_note_id, invoice_item_id, product_id, quantity, unit_price, reason, total_price
          FROM credit_note_items
        `)
        db.exec(`DROP TABLE credit_note_items`)
        db.exec(`ALTER TABLE credit_note_items_new RENAME TO credit_note_items`)
      })
      rebuild()
      db.exec(`PRAGMA foreign_keys=ON`)
      const violations = db.prepare(`PRAGMA foreign_key_check(credit_note_items)`).all()
      if (violations.length > 0) {
        console.error('⚠️ Migration: credit_note_items FK rebuild left orphaned rows (needs manual review):', violations)
      } else {
        console.log('✅ Migration: credit_note_items.product_id is now nullable with no FK to products')
      }
    }
  } catch (e) {
    console.error('⚠️ credit_note_items FK rebuild migration error:', e)
    try { db.exec(`PRAGMA foreign_keys=ON`) } catch {}
  }

  // Migration: delivery_order_items.product_id NOT NULL + FK — โรคเดียวกับ credit_note_items
  // ข้างบนเป๊ะ ๆ ประกาศไว้ว่า NOT NULL REFERENCES products(id) แต่สายขายจริงไม่เคยใส่
  // products.id ลงไปเลย (sales_order_items.product_id เป็น NULL 661/685 แถว, products
  // เป็นแค่แคตตาล็อกลอย 12 แถว) ผลคือสร้างใบส่งของแล้วเด้ง "FOREIGN KEY constraint failed"
  // ทุกครั้ง ทั้งระบบจึงมีใบส่งของ 0 ใบ ตัวสินค้าหาจาก sales_order_item_id ->
  // sales_order_items.stock_item_id อยู่แล้ว ไม่มีใครพึ่ง FK ตัวนี้
  try {
    const doiCols = db.prepare(`PRAGMA table_info(delivery_order_items)`).all() as any[]
    const productIdCol = doiCols.find((c: any) => c.name === 'product_id')
    if (productIdCol && productIdCol.notnull === 1) {
      db.exec(`PRAGMA foreign_keys=OFF`)
      const rebuild = db.transaction(() => {
        db.exec(`
          CREATE TABLE delivery_order_items_new (
            id TEXT PRIMARY KEY,
            tenant_id TEXT,
            delivery_order_id TEXT NOT NULL,
            sales_order_item_id TEXT NOT NULL,
            product_id TEXT,
            quantity REAL DEFAULT 0,
            notes TEXT,
            FOREIGN KEY (delivery_order_id) REFERENCES delivery_orders(id) ON DELETE CASCADE,
            FOREIGN KEY (sales_order_item_id) REFERENCES sales_order_items(id)
          )
        `)
        db.exec(`
          INSERT INTO delivery_order_items_new (id, tenant_id, delivery_order_id, sales_order_item_id, product_id, quantity, notes)
          SELECT id, tenant_id, delivery_order_id, sales_order_item_id, product_id, quantity, notes
          FROM delivery_order_items
        `)
        db.exec(`DROP TABLE delivery_order_items`)
        db.exec(`ALTER TABLE delivery_order_items_new RENAME TO delivery_order_items`)
      })
      rebuild()
      db.exec(`PRAGMA foreign_keys=ON`)
      const violations = db.prepare(`PRAGMA foreign_key_check(delivery_order_items)`).all()
      if (violations.length > 0) {
        console.error('⚠️ Migration: delivery_order_items FK rebuild left orphaned rows (needs manual review):', violations)
      } else {
        console.log('✅ Migration: delivery_order_items.product_id is now nullable with no FK to products')
      }
    }
  } catch (e) {
    console.error('⚠️ delivery_order_items FK rebuild migration error:', e)
    try { db.exec(`PRAGMA foreign_keys=ON`) } catch {}
  }

  // Migration: backorder_items.product_id NOT NULL + FK — โรคเดียวกับ delivery_order_items
  // (backorders ทั้งระบบมี 0 แถวเพราะ INSERT เด้ง FK เสมอ ตัวสินค้าจริงหาจาก
  // sales_order_item_id -> sales_order_items.stock_item_id ไม่มีใครพึ่ง FK ตัวนี้)
  try {
    const boiCols = db.prepare(`PRAGMA table_info(backorder_items)`).all() as any[]
    const boiProductIdCol = boiCols.find((c: any) => c.name === 'product_id')
    if (boiProductIdCol && boiProductIdCol.notnull === 1) {
      db.exec(`PRAGMA foreign_keys=OFF`)
      const rebuild = db.transaction(() => {
        db.exec(`
          CREATE TABLE backorder_items_new (
            id TEXT PRIMARY KEY,
            tenant_id TEXT,
            backorder_id TEXT NOT NULL,
            sales_order_item_id TEXT NOT NULL,
            product_id TEXT,
            ordered_qty REAL DEFAULT 0,
            delivered_qty REAL DEFAULT 0,
            remaining_qty REAL DEFAULT 0,
            notes TEXT,
            FOREIGN KEY (backorder_id) REFERENCES backorders(id) ON DELETE CASCADE,
            FOREIGN KEY (sales_order_item_id) REFERENCES sales_order_items(id)
          )
        `)
        db.exec(`
          INSERT INTO backorder_items_new (id, tenant_id, backorder_id, sales_order_item_id, product_id, ordered_qty, delivered_qty, remaining_qty, notes)
          SELECT id, tenant_id, backorder_id, sales_order_item_id, product_id, ordered_qty, delivered_qty, remaining_qty, notes
          FROM backorder_items
        `)
        db.exec(`DROP TABLE backorder_items`)
        db.exec(`ALTER TABLE backorder_items_new RENAME TO backorder_items`)
      })
      rebuild()
      db.exec(`PRAGMA foreign_keys=ON`)
      const boiViolations = db.prepare(`PRAGMA foreign_key_check(backorder_items)`).all()
      if (boiViolations.length > 0) {
        console.error('⚠️ Migration: backorder_items FK rebuild left orphaned rows (needs manual review):', boiViolations)
      } else {
        console.log('✅ Migration: backorder_items.product_id is now nullable with no FK to products')
      }
    }
  } catch (e) {
    console.error('⚠️ backorder_items FK rebuild migration error:', e)
    try { db.exec(`PRAGMA foreign_keys=ON`) } catch {}
  }

  // Migration: schema drift — restored 2026-08-29. Columns exist on production but
  // were missing from schema.ts, so a fresh migrate never created them.
  ;[
    "ALTER TABLE invoices ADD COLUMN currency_code TEXT DEFAULT 'THB'",
    "ALTER TABLE invoices ADD COLUMN exchange_rate REAL DEFAULT 1",
    "ALTER TABLE invoices ADD COLUMN foreign_amount REAL",
    "ALTER TABLE journal_entries ADD COLUMN is_closing_entry INTEGER DEFAULT 0",
    "ALTER TABLE tax_transactions ADD COLUMN wht_form TEXT",
    // เลขประจำตัวผู้เสียภาษีของลูกค้า — จำเป็นตอนออกใบกำกับภาษี แต่เดิมมีแค่ฝั่ง suppliers
    "ALTER TABLE customers ADD COLUMN tax_id TEXT",
    // ระบบอนุมัติ: payload = args ของ action ที่รอรันหลังอนุมัติ (โหมด "อนุมัติแล้วทำให้เลย"),
    // consumed_at/expires_at = สิทธิ์ปลดล็อกให้แก้เอกสาร ใช้ได้ครั้งเดียวและมีอายุ
    "ALTER TABLE approval_requests ADD COLUMN payload TEXT",
    "ALTER TABLE approval_requests ADD COLUMN consumed_at TEXT",
    "ALTER TABLE approval_requests ADD COLUMN expires_at TEXT",
    // สิทธิ์ "ทำเลยไม่ต้องขออนุมัติ" ที่ admin มอบให้เป็นรายคน/รายหมวด (ดู approvalGate.service.ts hasBypass)
    "ALTER TABLE user_approval_permissions ADD COLUMN can_bypass INTEGER DEFAULT 0",
    // ส่วนลด POS เกินกี่ % ต้องขออนุมัติ (เดิม hard-code 40) — ใช้แถว USER/pos_discount, NULL = 40
    "ALTER TABLE approval_settings ADD COLUMN max_discount_pct REAL",
    // ใบกำกับภาษีเต็มรูปต้องระบุสาขาของผู้ขาย (ม.86/4) — ยังไม่มีระบบสาขา ทุกที่จึงเป็นสำนักงานใหญ่
    // แก้เป็นชื่อสาขาอื่นได้ในหน้าตั้งค่าบริษัท
    "ALTER TABLE company_settings ADD COLUMN tax_branch TEXT DEFAULT 'สำนักงานใหญ่'",
    // ราคาที่ติดป้ายรวม VAT แล้วหรือยัง (ร้านอาหาร/ค้าปลีกไทยมักรวมแล้ว) — ใช้เฉพาะสาย POS
    "ALTER TABLE company_settings ADD COLUMN pos_vat_inclusive INTEGER DEFAULT 0",
    // ค่าขนส่ง/ค่าบริการอื่นที่แคชเชียร์ใส่หน้าจอ — เดิมไม่เคยถูกบันทึกเลย (ดู recalculateBillTotals)
    "ALTER TABLE pos_running_bills ADD COLUMN extra_charge_amount REAL DEFAULT 0",
    "ALTER TABLE pos_running_bills ADD COLUMN extra_charge_label TEXT",
    // ส่วนลดท้ายบิลฝั่งซื้อ — ฟอร์มมีช่องให้กรอกมาตลอดแต่ไม่เคยมีที่เก็บ ยอดบนจอจึงไม่ตรงกับที่บันทึก
    // (ม.79 ส่วนลดขณะซื้อขายต้องหักออกจากฐานภาษี)
    "ALTER TABLE purchase_orders ADD COLUMN discount_amount REAL DEFAULT 0",
    "ALTER TABLE purchase_invoices ADD COLUMN discount_amount REAL DEFAULT 0",
    // โหมด "ราคาที่กรอกรวม VAT แล้ว" — ค่าตั้งต้นที่ company_settings แล้ว override ได้รายเอกสาร
    // DEFAULT 0 = เอกสารเก่าทุกใบยังเป็นโหมดบวกเพิ่มเหมือนเดิม ยอดไม่ขยับ (ดู src/test/vatGolden.test.ts)
    "ALTER TABLE company_settings ADD COLUMN vat_inclusive INTEGER DEFAULT 0",
    "ALTER TABLE quotations ADD COLUMN vat_inclusive INTEGER DEFAULT 0",
    "ALTER TABLE sales_orders ADD COLUMN vat_inclusive INTEGER DEFAULT 0",
    "ALTER TABLE invoices ADD COLUMN vat_inclusive INTEGER DEFAULT 0",
    "ALTER TABLE purchase_orders ADD COLUMN vat_inclusive INTEGER DEFAULT 0",
    "ALTER TABLE purchase_invoices ADD COLUMN vat_inclusive INTEGER DEFAULT 0",
    // ค่าขนส่ง/ค่าบริการอื่นฝั่งขาย — เดิมมีแค่สาย POS (pos_running_bills)
    // เข้าฐานภาษีเหมือนกัน (ม.79 ค่าขนส่งที่ผู้ขายเรียกเก็บเป็นส่วนหนึ่งของมูลค่าฐานภาษี)
    "ALTER TABLE quotations ADD COLUMN extra_charge_amount REAL DEFAULT 0",
    "ALTER TABLE quotations ADD COLUMN extra_charge_label TEXT",
    "ALTER TABLE sales_orders ADD COLUMN extra_charge_amount REAL DEFAULT 0",
    "ALTER TABLE sales_orders ADD COLUMN extra_charge_label TEXT",
    "ALTER TABLE invoices ADD COLUMN extra_charge_amount REAL DEFAULT 0",
    "ALTER TABLE invoices ADD COLUMN extra_charge_label TEXT",
    // โหมด VAT ล่าสุดที่ใช้กับคู่ค้ารายนี้ (NONE/INCLUSIVE/EXCLUSIVE) — เอกสารใหม่ default ตามนี้
    // NULL = ยังไม่เคยมีเอกสารเลย (ดู backfill ท้ายไฟล์นี้)
    "ALTER TABLE customers ADD COLUMN vat_mode TEXT",
    "ALTER TABLE suppliers ADD COLUMN vat_mode TEXT",
    // บัญชี Dr/Cr ที่ผู้ใช้เลือกตอนออกใบแจ้งหนี้ซื้อ — แก้ไขใบต้องลงบัญชีเดิม และจ่ายเงินต้อง Dr บัญชีหนี้ของใบนั้น (2026-10-24)
    "ALTER TABLE purchase_invoices ADD COLUMN dr_account_id TEXT",
    "ALTER TABLE purchase_invoices ADD COLUMN cr_account_id TEXT",
    // ต้นทุนต่อหน่วยก่อน/หลังยืนยัน GR — ยกเลิก GR คืนต้นทุนเดิมได้ถ้ายังไม่มี GR อื่นมาทับ (2026-10-24)
    "ALTER TABLE goods_receipt_items ADD COLUMN prev_unit_cost REAL",
    "ALTER TABLE goods_receipt_items ADD COLUMN set_unit_cost REAL",
    // คืนสินค้า: จำนวนในหน่วยของ PO (ไว้เทียบกับยอดรับ) + ธงว่าคืนก่อนออกใบแจ้งหนี้ (ลง Dr 2109 แทนเจ้าหนี้)
    "ALTER TABLE purchase_return_items ADD COLUMN po_unit_qty REAL",
    "ALTER TABLE purchase_returns ADD COLUMN grni_return INTEGER DEFAULT 0",
  ].forEach(sql => { try { db.exec(sql) } catch { /* column already exists */ } })

  // ==================== ยุบ materials เข้ากับ stock_items (2026-09-16) ====================
  // เดิมมีทะเบียนของ 2 ชุดทับกัน: วัตถุดิบ 1 ตัวถูกสร้างเป็น materials 1 แถว + stock_items 1 แถว
  // ของชิ้นเดียวกันจึงมี id 2 แบบ แล้วโค้ดคนละเส้นอ้างคนละแบบ — join ไม่เคยแมตช์
  // (ต้นทุน BOM เป็น 0 ทั้ง 233 ใบ, ป้าย "ใช้ใน BOM" เป็น 0 ทั้ง 42 รายการ)
  // ตอนนี้เหลือ stock_items ชุดเดียว material_id ทุกตารางจึงชี้ stock_items(id) ได้แน่นอน
  // และ "ใส่ FK กลับ" ได้ เพราะไม่มีความกำกวมว่าชี้ตารางไหนอีกแล้ว
  try {
    // 1. หมวดหมู่จาก catalog มาอยู่บน stock_items (material_categories ยังเป็น catalog กลาง)
    try {
      db.exec('ALTER TABLE stock_items ADD COLUMN category_id TEXT REFERENCES material_categories(id)')
      db.exec('CREATE INDEX IF NOT EXISTS idx_stock_items_category_id ON stock_items(category_id)')
    } catch { /* มีคอลัมน์อยู่แล้ว */ }
    // materials.routes.ts อ่าน/เขียน material_categories.item_type (raw/wip/finished/service)
    // แต่ไม่เคยมีใน schema/migration — DB ใหม่ GET/POST /materials/categories ตอบ 500
    const mcCols = db.prepare('PRAGMA table_info(material_categories)').all() as any[]
    if (!mcCols.some(c => c.name === 'item_type')) db.exec("ALTER TABLE material_categories ADD COLUMN item_type TEXT DEFAULT 'raw'")

    // 2. ตาราง materials จะถูกลบได้ต่อเมื่อย้ายข้อมูลออกหมดแล้วเท่านั้น
    //    (ห้ามลบข้อมูลของใครทิ้งเงียบ ๆ — ถ้ายังมีแถวค้าง ให้หยุดแล้วฟ้อง)
    const matTable = db.prepare("SELECT COUNT(*) n FROM sqlite_master WHERE type='table' AND name='materials'").get() as any
    const matRows = matTable.n ? (db.prepare('SELECT COUNT(*) n FROM materials').get() as any).n : 0
    if (matRows > 0) {
      console.error(`⚠️ ตาราง materials ยังมี ${matRows} แถว — ข้ามการยุบตาราง ต้องย้ายข้อมูลไป stock_items ก่อน`)
    } else {
      const orphanOf = (t: string) => (db.prepare(`SELECT COUNT(*) n FROM ${t}
        WHERE material_id IS NOT NULL AND material_id <> ''
          AND material_id NOT IN (SELECT id FROM stock_items)`).get() as any).n

      db.exec('PRAGMA foreign_keys=OFF')

      // 2.1 ถอดคอลัมน์ stock_items.material_id (ชี้ตารางที่ไม่มีแล้ว)
      const siCols = db.prepare('PRAGMA table_info(stock_items)').all() as any[]
      if (siCols.some((c: any) => c.name === 'material_id')) {
        const keep = siCols.filter((c: any) => c.name !== 'material_id').map((c: any) => c.name).join(', ')
        const cur = (db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='stock_items'").get() as any).sql
        const ddl = cur
          .replace(/CREATE TABLE\s+"?stock_items"?/i, 'CREATE TABLE stock_items_new')
          .replace(/\n\s*material_id TEXT,?/i, '')
          .replace(/,?\s*FOREIGN KEY\s*\(material_id\)\s*REFERENCES\s+materials\s*\([^)]*\)/i, '')
        const idx = (db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND tbl_name='stock_items' AND sql IS NOT NULL").all() as any[])
          .map((r: any) => r.sql).filter((sql: string) => !/\(material_id\)/.test(sql))
        db.transaction(() => {
          db.exec(ddl)
          db.exec(`INSERT INTO stock_items_new (${keep}) SELECT ${keep} FROM stock_items`)
          db.exec('DROP TABLE stock_items')
          db.exec('ALTER TABLE stock_items_new RENAME TO stock_items')
          for (const sql of idx) db.exec(sql)
        })()
        console.log('✅ Migration: stock_items ถอดคอลัมน์ material_id แล้ว')
      }

      if (matTable.n) { db.exec('DROP TABLE materials'); console.log('✅ Migration: ลบตาราง materials แล้ว') }

      // 2.2 ใส่ FK material_id -> stock_items(id) กลับคืน (ระบบตรวจการกรอก)
      for (const tbl of ['purchase_request_items', 'purchase_order_items', 'goods_receipt_items',
        'purchase_invoice_items', 'purchase_return_items', 'unit_conversions']) {
        const cur = (db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(tbl) as any)?.sql
        if (!cur || /FOREIGN KEY\s*\(material_id\)/i.test(cur)) continue
        const orphan = orphanOf(tbl)
        if (orphan > 0) { console.error(`⚠️ ${tbl}: material_id กำพร้า ${orphan} แถว — ยังใส่ FK ไม่ได้`); continue }
        const cols = (db.prepare(`PRAGMA table_info(${tbl})`).all() as any[]).map((c: any) => c.name).join(', ')
        const close = cur.lastIndexOf(')')
        const ddl = cur.slice(0, close).replace(/,\s*$/, '')
          .replace(/CREATE TABLE\s+"?\w+"?/i, `CREATE TABLE ${tbl}_new`)
          + ',\n  FOREIGN KEY (material_id) REFERENCES stock_items(id)\n)'
        const idx = (db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND tbl_name=? AND sql IS NOT NULL").all(tbl) as any[]).map((r: any) => r.sql)
        db.transaction(() => {
          db.exec(ddl)
          db.exec(`INSERT INTO ${tbl}_new (${cols}) SELECT ${cols} FROM ${tbl}`)
          db.exec(`DROP TABLE ${tbl}`)
          db.exec(`ALTER TABLE ${tbl}_new RENAME TO ${tbl}`)
          for (const sql of idx) db.exec(sql)
        })()
        console.log(`✅ Migration: ${tbl}.material_id -> FK stock_items(id)`)
      }

      db.exec('PRAGMA foreign_keys=ON')
    }
  } catch (e) {
    console.error('⚠️ materials merge migration error:', e)
    try { db.exec('PRAGMA foreign_keys=ON') } catch {}
  }
  // ==================== ธง skip_stock (2026-09-16) ====================
  // บรรทัดใบสั่งซื้อที่ material_id ว่าง มี 2 ความหมายที่แยกไม่ออก:
  // ของที่ตั้งใจไม่นับสต็อก (ปากกา) กับสินค้าจริงที่ลืมผูก — ธงนี้คือตัวแยก
  // ของเก่าตั้งเป็น 1 ทั้งหมด เพื่อไม่ให้พฤติกรรมเดิมพัง ส่วนของใหม่ default 0 (ต้องผูกหรือติ๊กเอง)
  for (const tbl of ['purchase_order_items', 'purchase_request_items']) {
    try {
      const cols = db.prepare(`PRAGMA table_info(${tbl})`).all() as any[]
      if (cols.length > 0 && !cols.some((c: any) => c.name === 'skip_stock')) {
        db.exec(`ALTER TABLE ${tbl} ADD COLUMN skip_stock INTEGER DEFAULT 0`)
        const n = db.prepare(`UPDATE ${tbl} SET skip_stock = 1 WHERE material_id IS NULL`).run().changes
        console.log(`✅ Migration: ${tbl}.skip_stock เพิ่มแล้ว · ตั้งธงให้ของเก่า ${n} แถว`)
      }
    } catch (e) { console.error(`⚠️ ${tbl} skip_stock migration error:`, e) }
  }
  // ==================== แนบรูปให้เอกสารจัดซื้อ (2026-09-16) ====================
  // CHECK เดิมอนุญาตแค่ 4 ชนิดฝั่งขาย/จ่ายเงิน ทำให้แนบรูปใน PR/PO/GR/ใบแจ้งหนี้ซื้อไม่ได้เลย
  // SQLite แก้ CHECK ตรง ๆ ไม่ได้ ต้อง rebuild ตาราง (สูตรเดียวกับที่ใช้มาแล้วหลายตาราง)
  try {
    const cur = (db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='payment_attachments'").get() as any)?.sql || ''
    if (cur && !cur.includes('PURCHASE_ORDER')) {
      const cols = (db.prepare('PRAGMA table_info(payment_attachments)').all() as any[]).map((c: any) => c.name).join(', ')
      const ddl = cur
        .replace(/CREATE TABLE\s+"?payment_attachments"?/i, 'CREATE TABLE payment_attachments_new')
        .replace(/CHECK\s*\(\s*ref_type\s+IN\s*\([^)]*\)\s*\)/i,
          "CHECK(ref_type IN ('RECEIPT','SUPPLIER_PAYMENT','POS_PAYMENT','INVOICE','PURCHASE_REQUEST','PURCHASE_ORDER','GOODS_RECEIPT','PURCHASE_INVOICE'))")
      const idx = (db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND tbl_name='payment_attachments' AND sql IS NOT NULL").all() as any[]).map((r: any) => r.sql)
      db.exec('PRAGMA foreign_keys=OFF')
      db.transaction(() => {
        db.exec(ddl)
        db.exec(`INSERT INTO payment_attachments_new (${cols}) SELECT ${cols} FROM payment_attachments`)
        db.exec('DROP TABLE payment_attachments')
        db.exec('ALTER TABLE payment_attachments_new RENAME TO payment_attachments')
        for (const sql of idx) db.exec(sql)
      })()
      db.exec('PRAGMA foreign_keys=ON')
      console.log('✅ Migration: payment_attachments รองรับเอกสารจัดซื้อแล้ว')
    }
  } catch (e) {
    console.error('⚠️ payment_attachments ref_type migration error:', e)
    try { db.exec('PRAGMA foreign_keys=ON') } catch {}
  }
  // ==================== ใบแจ้งหนี้ซื้อรวมหลาย PO (2026-09-16) ====================
  // เดิมผูกได้ใบเดียวผ่าน purchase_order_id — ผู้ขายรายเดียวส่งของหลายใบสั่งซื้อแล้ว
  // วางบิลรวมครั้งเดียวเป็นเรื่องปกติ · เก็บเป็น JSON array เหมือน goods_receipt_ids
  // purchase_order_id ตัวเดิมยังอยู่ (= ใบแรกในลิสต์) เพื่อไม่ให้โค้ด/รายงานเก่าพัง
  try {
    const cols = db.prepare('PRAGMA table_info(purchase_invoices)').all() as any[]
    if (cols.length > 0 && !cols.some((c: any) => c.name === 'purchase_order_ids')) {
      db.exec('ALTER TABLE purchase_invoices ADD COLUMN purchase_order_ids TEXT')
      const n = db.prepare(
        `UPDATE purchase_invoices SET purchase_order_ids = '["' || purchase_order_id || '"]' WHERE purchase_order_id IS NOT NULL`
      ).run().changes
      console.log(`✅ Migration: purchase_invoices.purchase_order_ids เพิ่มแล้ว · เติมของเก่า ${n} แถว`)
    }
  } catch (e) { console.error('⚠️ purchase_order_ids migration error:', e) }
  // ==================== แนบรูปในใบปรับสต็อก (2026-09-18) ====================
  // CHECK เดิมไม่รับ STOCK_ADJUSTMENT ทำให้แนบรูปของจริงตอนนับไม่ได้
  // SQLite แก้ CHECK ตรง ๆ ไม่ได้ ต้อง rebuild ตาราง (สูตรเดียวกับรอบเอกสารจัดซื้อ)
  try {
    const cur = (db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='payment_attachments'").get() as any)?.sql || ''
    if (cur && !cur.includes('STOCK_ADJUSTMENT')) {
      const cols = (db.prepare('PRAGMA table_info(payment_attachments)').all() as any[]).map((c: any) => c.name).join(', ')
      const ddl = cur
        .replace(/CREATE TABLE\s+"?payment_attachments"?/i, 'CREATE TABLE payment_attachments_new')
        .replace(/CHECK\s*\(\s*ref_type\s+IN\s*\([^)]*\)\s*\)/i,
          "CHECK(ref_type IN ('RECEIPT','SUPPLIER_PAYMENT','POS_PAYMENT','INVOICE','PURCHASE_REQUEST','PURCHASE_ORDER','GOODS_RECEIPT','PURCHASE_INVOICE','STOCK_ADJUSTMENT'))")
      const idx = (db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND tbl_name='payment_attachments' AND sql IS NOT NULL").all() as any[]).map((r: any) => r.sql)
      db.exec('PRAGMA foreign_keys=OFF')
      db.transaction(() => {
        db.exec(ddl)
        db.exec(`INSERT INTO payment_attachments_new (${cols}) SELECT ${cols} FROM payment_attachments`)
        db.exec('DROP TABLE payment_attachments')
        db.exec('ALTER TABLE payment_attachments_new RENAME TO payment_attachments')
        for (const sql of idx) db.exec(sql)
      })()
      db.exec('PRAGMA foreign_keys=ON')
      console.log('✅ Migration: payment_attachments รองรับใบปรับสต็อกแล้ว')
    }
  } catch (e) {
    console.error('⚠️ payment_attachments STOCK_ADJUSTMENT migration error:', e)
    try { db.exec('PRAGMA foreign_keys=ON') } catch {}
  }

  // ==================== ต้นทุนขายลงตอนตัดสต็อก ไม่ใช่ตอนออกใบแจ้งหนี้ (2026-09-19) ====================
  // เดิมต้นทุนขายคำนวณจาก stock_items.unit_cost ณ วินาทีออกใบแจ้งหนี้ ซึ่งอาจเปลี่ยนไปแล้วจากตอน
  // ตัดสต็อกจริง (ยืนยัน SO) — เก็บ snapshot ต้นทุนต่อหน่วยฐาน ณ วินาทีตัดสต็อกไว้ที่นี่ เพื่อให้
  // journal ต้นทุนขายอิงราคาที่ตัดจริง ไม่ใช่ราคาที่ลอยไปแล้วตอนออกบิล
  try {
    const cols = db.prepare(`PRAGMA table_info(sales_order_items)`).all() as any[]
    if (cols.length > 0 && !cols.some((c: any) => c.name === 'issued_unit_cost')) {
      db.exec(`ALTER TABLE sales_order_items ADD COLUMN issued_unit_cost REAL`)
      console.log('✅ Migration: added issued_unit_cost to sales_order_items')
    }
  } catch (e) { console.error('⚠️ sales_order_items issued_unit_cost migration error:', e) }

  // ==================== stock_movements ผูกบรรทัด SO (2026-10-06) ====================
  // เดิม movement ขาย/ส่งของ/คืนผูกแค่เลขเอกสาร (SO:/DO:/CN:) — SO ที่มีสินค้าเดียวกันหลายบรรทัด (ชื่อเรียกแทนคนละขนาดแพ็ค)
  // หรือตัดผ่านใบส่งของ แยกไม่ออกว่าบรรทัดไหนออกไปกี่หน่วยฐาน ใบลดหนี้เลยต้องเดาด้วยตัวคูณปัจจุบัน
  // แถวเก่าเป็น NULL → โค้ดถอยไปใช้วิธีเดิมเอง
  try {
    const cols = db.prepare(`PRAGMA table_info(stock_movements)`).all() as any[]
    if (cols.length > 0 && !cols.some((c: any) => c.name === 'source_line_id')) {
      db.exec(`ALTER TABLE stock_movements ADD COLUMN source_line_id TEXT`)
      console.log('✅ Migration: added source_line_id to stock_movements')
    }
    if (cols.length > 0) db.exec(`CREATE INDEX IF NOT EXISTS idx_stock_movements_source_line ON stock_movements(source_line_id)`)
  } catch (e) { console.error('⚠️ stock_movements source_line_id migration error:', e) }

  // ==================== บัญชีขายผ่านแพลตฟอร์ม Shopee/Lazada/TikTok (2026-09-19) ====================
  // ยังไม่มีไฟล์ settlement จริงจากแพลตฟอร์มไหนเลย โครงคอลัมน์ของแต่ละเจ้าไม่เหมือนกันและเรายังไม่เห็น
  // ของจริง — เก็บ "คอลัมน์ไหนแปลว่าอะไร/ลงบัญชีไหน" เป็นข้อมูลในตาราง ไม่ใช่ผูกไว้ในโค้ด พอได้ไฟล์จริง
  // มาก็แค่เพิ่มชื่อ alias ในนี้ ไม่ต้องแก้ตรรกะบัญชีเลย · seed ให้เดาได้ปลอดภัยทำแบบ lazy ต่อ tenant
  // ใน platformSettlement.service.ts (ensureDefaultFeeMappings) แทนที่จะ loop ทุก tenant ตรงนี้ เพื่อให้
  // tenant ที่สมัครทีหลัง migration นี้ก็ได้ default เดียวกันโดยอัตโนมัติ
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS platform_fee_mappings (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      target_field TEXT NOT NULL,
      fee_type TEXT,
      account_code TEXT,
      label TEXT NOT NULL,
      column_aliases TEXT NOT NULL DEFAULT '[]',
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(tenant_id, target_field, fee_type)
    )`)
    console.log('✅ Migration: platform_fee_mappings พร้อมใช้งาน')
  } catch (e) { console.error('⚠️ platform_fee_mappings migration error:', e) }

  // เก็บรอบ settlement ที่ยืนยันแล้ว กันลงซ้ำ (UNIQUE ต่อ platform+ช่วงวันที่) และไล่ย้อนได้ว่าลง journal ใบไหนไปแล้ว
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS platform_settlements (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      platform TEXT NOT NULL,
      period_start TEXT NOT NULL,
      period_end TEXT NOT NULL,
      gross_sales REAL NOT NULL,
      vat_amount REAL NOT NULL DEFAULT 0,
      cogs_amount REAL NOT NULL DEFAULT 0,
      fees_json TEXT NOT NULL DEFAULT '[]',
      payout_amount REAL,
      status TEXT NOT NULL DEFAULT 'PENDING_PAYOUT',
      je_sales_id TEXT,
      je_fees_id TEXT,
      je_payout_id TEXT,
      source_filename TEXT,
      created_by TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(tenant_id, platform, period_start, period_end)
    )`)
    console.log('✅ Migration: platform_settlements พร้อมใช้งาน')
  } catch (e) { console.error('⚠️ platform_settlements migration error:', e) }

  // ==================== เก็บซากสาย import แพลตฟอร์มเก่าทิ้ง (2026-09-22) ====================
  // เคยมี 2 สายทำงานเดียวกัน: /marketing/platform/* (ตัดสต็อกจากรายงาน ads + ตั้ง JE ค่าโฆษณารออนุมัติ)
  // กับ /platform-settlement/* (ลงบัญชี 3 ขั้นครบวงจร) — ตกลงเหลือสายหลังสายเดียว
  // ตารางชุดนี้ไม่เคยมีข้อมูลเลยสักแถว (ยืนยันก่อนลบ) และโค้ดที่สร้าง/อ่านมันถูกลบไปแล้ว
  try {
    db.exec(`
      DROP TABLE IF EXISTS platform_import_items;
      DROP TABLE IF EXISTS platform_imports;
      DROP TABLE IF EXISTS sku_mappings;
      DROP TABLE IF EXISTS platform_pending_je;
      DROP TABLE IF EXISTS ad_spends;
    `)
    console.log('✅ Migration: ลบตารางสาย import แพลตฟอร์มเก่าเรียบร้อย')
  } catch (e) { console.error('⚠️ drop legacy platform import tables error:', e) }

  // ==================== invoices รับใบกำกับจากบิล POS ได้ (2026-09-22) ====================
  // sales_order_id TEXT NOT NULL REFERENCES sales_orders(id) + PRAGMA foreign_keys=ON มาตลอด
  // → ออกใบแจ้งหนี้/ใบกำกับภาษีจากบิล POS (ไม่มี sales_order) ไม่ได้เลยในระดับ DB
  // รื้อเป็น nullable + เพิ่ม pos_bill_id ผูกกลับ pos_running_bills และกำกับด้วย CHECK ว่าต้องมีอย่างใดอย่างหนึ่ง
  try {
    const invCols = db.prepare(`PRAGMA table_info(invoices)`).all() as any[]
    const hasPosBillId = invCols.some((c: any) => c.name === 'pos_bill_id')
    const soIdNotNull = invCols.find((c: any) => c.name === 'sales_order_id')?.notnull === 1

    if (!hasPosBillId || soIdNotNull) {
      db.pragma('foreign_keys = OFF')
      db.exec(`
        CREATE TABLE IF NOT EXISTS invoices_new (
          id TEXT PRIMARY KEY,
          tenant_id TEXT,
          invoice_number TEXT NOT NULL,
          sales_order_id TEXT,
          pos_bill_id TEXT,
          customer_id TEXT NOT NULL,
          invoice_date TEXT DEFAULT CURRENT_TIMESTAMP,
          due_date TEXT,
          subtotal REAL DEFAULT 0,
          discount_amount REAL DEFAULT 0,
          tax_rate REAL DEFAULT 7,
          tax_amount REAL DEFAULT 0,
          total_amount REAL DEFAULT 0,
          paid_amount REAL DEFAULT 0,
          balance_amount REAL DEFAULT 0,
          status TEXT DEFAULT 'DRAFT',
          payment_status TEXT DEFAULT 'UNPAID',
          notes TEXT,
          created_by TEXT,
          created_at TEXT DEFAULT CURRENT_TIMESTAMP,
          updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
          currency_code TEXT DEFAULT 'THB',
          exchange_rate REAL DEFAULT 1,
          foreign_amount REAL,
          FOREIGN KEY (sales_order_id) REFERENCES sales_orders(id),
          FOREIGN KEY (pos_bill_id) REFERENCES pos_running_bills(id),
          FOREIGN KEY (customer_id) REFERENCES customers(id),
          UNIQUE(tenant_id, invoice_number),
          CHECK (sales_order_id IS NOT NULL OR pos_bill_id IS NOT NULL)
        );
        INSERT INTO invoices_new (id, tenant_id, invoice_number, sales_order_id, pos_bill_id, customer_id, invoice_date, due_date, subtotal, discount_amount, tax_rate, tax_amount, total_amount, paid_amount, balance_amount, status, payment_status, notes, created_by, created_at, updated_at, currency_code, exchange_rate, foreign_amount)
          SELECT id, tenant_id, invoice_number, sales_order_id, NULL, customer_id, invoice_date, due_date, subtotal, discount_amount, tax_rate, tax_amount, total_amount, paid_amount, balance_amount, status, payment_status, notes, created_by, created_at, updated_at, currency_code, exchange_rate, foreign_amount FROM invoices;
        DROP TABLE invoices;
        ALTER TABLE invoices_new RENAME TO invoices;
      `)
      db.pragma('foreign_keys = ON')
      const left = db.prepare('PRAGMA foreign_key_check(invoices)').all() as any[]
      if (left.length > 0) console.error('⚠️ invoices rebuild เหลือ FK กำพร้า:', left)
      else console.log('✅ Migration: rebuilt invoices ให้ sales_order_id nullable + เพิ่ม pos_bill_id (ออกใบจากบิล POS ได้)')
    }
  } catch (error) {
    console.error('⚠️ invoices migration error:', error)
    db.pragma('foreign_keys = ON')
  }

  // DROP TABLE invoices ข้างบนพา index 3 ตัวหายไปด้วย (idx_invoices_so/customer/status)
  // ตัวจริงถูกนิยามไว้ที่ schema.ts ซึ่ง applySchema() รัน "ก่อน" runMigrations() เสมอ
  // → รอบบูตที่รื้อตาราง ฐานจะไม่มี index เลยจนกว่าจะ restart อีกรอบ สร้างคืนตรงนี้ให้จบในรอบเดียว
  try {
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_invoices_so ON invoices(sales_order_id);
      CREATE INDEX IF NOT EXISTS idx_invoices_customer ON invoices(customer_id);
      CREATE INDEX IF NOT EXISTS idx_invoices_status ON invoices(status);
    `)
  } catch (e) { console.error('⚠️ invoices index rebuild error:', e) }

  // กันออกใบแจ้งหนี้ซ้ำต่อบิล POS ใบเดียวกัน (ยกเว้นใบที่ยกเลิกแล้ว) สร้างนอก guard ข้างบน เผื่อฐานที่ rebuild ไปแล้วแต่ index หาย ปลอดภัยเพราะมี IF NOT EXISTS
  try {
    db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS ux_invoices_pos_bill
        ON invoices(tenant_id, pos_bill_id)
        WHERE pos_bill_id IS NOT NULL AND status != 'CANCELLED'
    `)
    console.log('✅ Migration: ux_invoices_pos_bill พร้อมใช้งาน')
  } catch (e) { console.error('⚠️ ux_invoices_pos_bill migration error:', e) }

  // customers ไม่มีช่องสำนักงานใหญ่/สาขาเลย แต่ใบกำกับภาษีเต็มรูปต้องระบุตามกฎหมาย
  try {
    const custCols = db.prepare(`PRAGMA table_info(customers)`).all() as any[]
    if (!custCols.some((c: any) => c.name === 'tax_branch')) {
      db.exec(`ALTER TABLE customers ADD COLUMN tax_branch TEXT DEFAULT 'สำนักงานใหญ่'`)
      console.log('✅ Migration: added tax_branch to customers')
    }
  } catch (e) { console.error('⚠️ tax_branch migration error:', e) }

  // ชื่อรองของสินค้า (ยี่ห้อ B ใช้แทน SKU ยี่ห้อ A) — จำตอนยืนยันใบรับของ ให้ PR/PO ครั้งหน้าผูกเอง
  // ดู services/stockItem.service.ts (findAliasTarget / rememberAlias)
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS stock_item_aliases (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      name_norm TEXT NOT NULL,
      name TEXT NOT NULL,
      stock_item_id TEXT NOT NULL REFERENCES stock_items(id) ON DELETE CASCADE,
      source_ref TEXT,
      created_by TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE (tenant_id, name_norm)
    )`)
    console.log('✅ Migration: stock_item_aliases พร้อมใช้งาน')
  } catch (e) { console.error('⚠️ stock_item_aliases migration error:', e) }

  // ชื่อรองผูกหน่วยได้ (2026-10-06): "น้ำดื่มสิงห์" 1 แพ็ค = 15 ขวด แต่ "น้ำดื่มทั่วไป" 1 แพ็ค = 12 ขวด
  // ทั้งคู่ชี้ SKU เดียวกัน — unit = หน่วยที่ผูก (code), factor = จำนวนหน่วยฐานต่อ 1 unit · NULL = ไม่ผูกหน่วย
  // + สวิตช์ระดับบริษัท company_settings.stock_alias_enabled (ค่าเริ่มต้น 1 = เปิด ตามพฤติกรรมเดิมฝั่งซื้อ)
  try {
    const aliasCols = db.prepare(`PRAGMA table_info(stock_item_aliases)`).all() as any[]
    if (!aliasCols.some((c: any) => c.name === 'unit')) db.exec(`ALTER TABLE stock_item_aliases ADD COLUMN unit TEXT`)
    if (!aliasCols.some((c: any) => c.name === 'factor')) db.exec(`ALTER TABLE stock_item_aliases ADD COLUMN factor REAL`)
    const csCols = db.prepare(`PRAGMA table_info(company_settings)`).all() as any[]
    if (!csCols.some((c: any) => c.name === 'stock_alias_enabled')) {
      db.exec(`ALTER TABLE company_settings ADD COLUMN stock_alias_enabled INTEGER DEFAULT 1`)
      console.log('✅ Migration: company_settings.stock_alias_enabled added')
    }
  } catch (e) { console.error('⚠️ stock_item_aliases unit/toggle migration error:', e) }

  // ==================== backfill customers/suppliers.vat_mode (2026-09-29) ====================
  // one-time: เติมโหมด VAT ให้คู่ค้าที่ยังเป็น NULL จากเอกสารล่าสุดของเขา (ไม่แตะแถวที่ตั้งมาแล้ว)
  // คู่ค้าที่ไม่มีเอกสารเลยปล่อย NULL ไว้ต่อไป (ยังไม่มีข้อมูลให้เดา)
  try {
    const customersToFill = db.prepare(`SELECT id, tenant_id FROM customers WHERE vat_mode IS NULL`).all() as any[]
    const latestCustomerDoc = db.prepare(`
      SELECT tax_rate, vat_inclusive FROM (
        SELECT tax_rate, vat_inclusive, created_at FROM quotations WHERE customer_id = ? AND tenant_id = ? AND status != 'CANCELLED'
        UNION ALL
        SELECT tax_rate, vat_inclusive, created_at FROM sales_orders WHERE customer_id = ? AND tenant_id = ? AND status != 'CANCELLED'
        UNION ALL
        SELECT tax_rate, vat_inclusive, created_at FROM invoices WHERE customer_id = ? AND tenant_id = ? AND status != 'CANCELLED'
      ) ORDER BY created_at DESC LIMIT 1
    `)
    const setCustomerVatMode = db.prepare('UPDATE customers SET vat_mode = ? WHERE id = ?')
    const customerCountByTenant: Record<string, number> = {}
    for (const c of customersToFill) {
      const doc = latestCustomerDoc.get(c.id, c.tenant_id, c.id, c.tenant_id, c.id, c.tenant_id) as any
      if (!doc) continue
      setCustomerVatMode.run(vatModeOf(doc.tax_rate, doc.vat_inclusive === 1), c.id)
      customerCountByTenant[c.tenant_id] = (customerCountByTenant[c.tenant_id] || 0) + 1
    }
    console.log('✅ Migration: backfill customers.vat_mode ต่อ tenant:', customerCountByTenant)
  } catch (e) { console.error('⚠️ customers.vat_mode backfill error:', e) }

  try {
    const suppliersToFill = db.prepare(`SELECT id, tenant_id FROM suppliers WHERE vat_mode IS NULL`).all() as any[]
    const latestSupplierDoc = db.prepare(`
      SELECT tax_rate, vat_inclusive FROM purchase_orders
      WHERE supplier_id = ? AND tenant_id = ? AND status != 'CANCELLED'
      ORDER BY created_at DESC LIMIT 1
    `)
    const setSupplierVatMode = db.prepare('UPDATE suppliers SET vat_mode = ? WHERE id = ?')
    const supplierCountByTenant: Record<string, number> = {}
    for (const sup of suppliersToFill) {
      const doc = latestSupplierDoc.get(sup.id, sup.tenant_id) as any
      if (!doc) continue
      setSupplierVatMode.run(vatModeOf(doc.tax_rate, doc.vat_inclusive === 1), sup.id)
      supplierCountByTenant[sup.tenant_id] = (supplierCountByTenant[sup.tenant_id] || 0) + 1
    }
    console.log('✅ Migration: backfill suppliers.vat_mode ต่อ tenant:', supplierCountByTenant)
  } catch (e) { console.error('⚠️ suppliers.vat_mode backfill error:', e) }

  // Migration: Lead-source/Campaign attribution สำหรับ CRM — ตอบคำถาม "ลีดจากแคมเปญไหนปิดการขายได้ดีที่สุด"
  // ponytail: free text + ไม่มีตาราง campaigns (ไม่มีงบ/วันที่ให้ผูก) — เพิ่มตารางทีหลังถ้าต้องเก็บงบ/ช่วงเวลาแคมเปญ
  ;[
    "ALTER TABLE customers ADD COLUMN lead_source TEXT",
    "ALTER TABLE customers ADD COLUMN campaign TEXT",
    "ALTER TABLE quotations ADD COLUMN campaign TEXT",
  ].forEach(sql => { try { db.exec(sql); console.log('✅ Migration:', sql) } catch { /* column already exists */ } })

  // Migration: บัญชีค่าใช้จ่ายต่อบรรทัด (2026-10-12) — บรรทัด skip_stock (ของไม่นับสต็อก) เลือกบัญชีค่าใช้จ่าย
  // ได้เองต่อบรรทัด (เช่นน้ำมัน → ค่าใช้จ่ายเดินทาง, กล่อง → บรรจุภัณฑ์) แทนลง 5403 รวมกันหมดทุกบรรทัด
  // ของเก่า NULL ทั้งหมด = fallback ไป 5403 เหมือนพฤติกรรมเดิม ไม่ต้อง backfill
  ;["ALTER TABLE purchase_order_items ADD COLUMN expense_account_id TEXT"]
    .forEach(sql => { try { db.exec(sql); console.log('✅ Migration:', sql) } catch { /* column already exists */ } })

  // Migration: per-user MCP scope — 'full' (ค่าเริ่มต้น) หรือ 'readonly' (ตรวจสอบ/audit อย่างเดียว)
  // บังคับจริงที่ mcp/tools.ts registerTools() — ชั้นเดียว ครอบคลุมทุก transport (SSE/streamable/test)
  try {
    const cols = db.prepare(`PRAGMA table_info(users)`).all() as any[]
    if (!cols.some((c: any) => c.name === 'mcp_scope')) {
      db.exec(`ALTER TABLE users ADD COLUMN mcp_scope TEXT DEFAULT 'full'`)
      console.log('✅ Migration: users.mcp_scope added')
    }
  } catch (e) { console.error('⚠️ users.mcp_scope migration error:', e) }

  // กันเปิดกะซ้อนระดับฐานข้อมูล: 1 tenant มีกะ OPEN ได้ครั้งละกะเดียว (คู่กับเช็คใน /pos-shifts/open)
  // ข้ามถ้ามี tenant ที่มีกะ OPEN ค้างเกิน 1 อยู่แล้ว — ต้องเคลียร์ข้อมูลก่อน index ถึงจะสร้างได้
  try {
    const dup = db.prepare(`SELECT tenant_id, COUNT(*) c FROM pos_shifts WHERE status = 'OPEN' GROUP BY tenant_id HAVING c > 1`).all() as any[]
    if (dup.length > 0) {
      console.warn(`⚠️ ข้าม idx_pos_shifts_one_open: มี ${dup.length} tenant ที่มีกะ OPEN มากกว่า 1 กะ (${dup.map(d => d.tenant_id).join(', ')})`)
    } else {
      db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_pos_shifts_one_open ON pos_shifts(tenant_id) WHERE status = 'OPEN'`)
    }
  } catch (e) { console.error('⚠️ idx_pos_shifts_one_open migration error:', e) }

  // ==================== ช่องทางขายแพลตฟอร์ม (Shopee/Lazada) รอบเดือน — เฟส 1 (2026-10-13) ====================
  // ชื่อตาราง generic (platform_* ไม่ใช่ shopee_*) เพราะ Lazada จะตามมาทีหลัง
  // platform_months 1 แถว/ร้าน/เดือน เก็บ 5 ไฟล์ที่ส่งผ่าน MCP (income/balance/ads/stats เป็น JSON,
  // products แยกไปอยู่ตาราง platform_month_products เพราะเป็นรายแถวต่อสินค้า/ตัวเลือก)
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS platform_months (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        platform TEXT NOT NULL,
        shop_key TEXT NOT NULL,
        month TEXT NOT NULL,
        period_start TEXT,
        period_end TEXT,
        income_json TEXT,
        balance_json TEXT,
        ads_json TEXT,
        stats_json TEXT,
        products_received INTEGER DEFAULT 0,
        status TEXT DEFAULT 'COLLECTING',
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(tenant_id, platform, shop_key, month)
      );

      CREATE TABLE IF NOT EXISTS platform_month_products (
        id TEXT PRIMARY KEY,
        month_id TEXT NOT NULL REFERENCES platform_months(id),
        tenant_id TEXT NOT NULL,
        product_id TEXT,
        variant_id TEXT,
        level TEXT NOT NULL DEFAULT 'parent',
        product_name TEXT,
        variant_name TEXT,
        sales_all REAL DEFAULT 0,
        sales_confirmed REAL DEFAULT 0,
        orders_all REAL DEFAULT 0,
        orders_confirmed REAL DEFAULT 0,
        qty_all REAL DEFAULT 0,
        qty_confirmed REAL DEFAULT 0,
        visitors REAL DEFAULT 0,
        cart_visitors REAL DEFAULT 0,
        buyers_confirmed REAL DEFAULT 0,
        clicks REAL DEFAULT 0,
        impressions REAL DEFAULT 0,
        repeat_rate REAL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_platform_month_products_month ON platform_month_products(month_id);

      CREATE TABLE IF NOT EXISTS platform_days (
        id TEXT PRIMARY KEY,
        month_id TEXT NOT NULL REFERENCES platform_months(id),
        tenant_id TEXT NOT NULL,
        date TEXT NOT NULL,
        sales_all REAL DEFAULT 0,
        orders_all REAL DEFAULT 0,
        sales_confirmed REAL DEFAULT 0,
        orders_confirmed REAL DEFAULT 0,
        visitors REAL DEFAULT 0,
        clicks REAL DEFAULT 0,
        cancelled_orders REAL DEFAULT 0,
        cancelled_sales REAL DEFAULT 0,
        buyers REAL DEFAULT 0,
        new_buyers REAL DEFAULT 0,
        existing_buyers REAL DEFAULT 0,
        potential_buyers REAL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_platform_days_month ON platform_days(month_id);
    `)
    console.log('✅ Migration: platform_months / platform_month_products / platform_days created')
  } catch (e) { console.error('⚠️ platform_months migration error:', e) }

  // ==================== เฟส 2: จับคู่ SKU + ยืนยันการขาย (2026-10-13) ====================
  // ใช้ stock_item_aliases ตัวเดิม (ชื่อรอง) ผูก source_ref = '<PLATFORM>:<variant_id>' หรือ
  // '<PLATFORM>:P<product_id>' (สินค้าไม่มีตัวเลือก) — ดู stockItem.service.ts findPlatformAlias/upsertPlatformAlias
  // ไม่ผ่าน aliasEnabled() ตั้งใจ (toggle นั้นคุมแค่การผูกอัตโนมัติฝั่งซื้อ)
  // platform_sku_proposals = ข้อเสนอจาก MCP เท่านั้น (ยังไม่ผูกจริง) รอคนยืนยันที่หน้าเว็บ
  try {
    const pmCols = db.prepare(`PRAGMA table_info(platform_months)`).all() as any[]
    ;[
      ['cogs_amount', 'REAL DEFAULT 0'],
      ['cogs_breakdown', 'TEXT'],
      ['sale_confirmed_at', 'TEXT'],
      ['sale_confirmed_by', 'TEXT'],
    ].forEach(([col, type]) => {
      if (!pmCols.some((c: any) => c.name === col)) db.exec(`ALTER TABLE platform_months ADD COLUMN ${col} ${type}`)
    })

    db.exec(`
      CREATE TABLE IF NOT EXISTS platform_sku_proposals (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        source_ref TEXT NOT NULL,
        stock_item_id TEXT NOT NULL REFERENCES stock_items(id) ON DELETE CASCADE,
        factor REAL NOT NULL DEFAULT 1,
        created_by TEXT,
        created_at TEXT NOT NULL,
        UNIQUE (tenant_id, source_ref)
      )
    `)
    console.log('✅ Migration: platform_months เฟส 2 (cogs/sale_confirmed) + platform_sku_proposals created')
  } catch (e) { console.error('⚠️ platform_months phase2 migration error:', e) }

  // ==================== เฟส 3: ลงบัญชีรอบเดือนแพลตฟอร์ม (2026-10-13) ====================
  // journal_ids = รายการ id journal_entries ที่ลงไปตอน POSTED (ไว้โชว์/อ้างอิง — ตอน unpost ใช้
  // reverseJournalEntryForReference ไล่จาก reference_type/reference_id จริง ไม่ได้อ่านคอลัมน์นี้)
  //
  // vat_claimable: รายจ่าย = ขอคืนภาษีซื้อได้ไหม (มีใบกำกับ) / SHIPPING_REVENUE = มีภาษีขายไหม
  // ค่าเริ่มต้น 0 สำหรับทุกแถวที่มีอยู่แล้ว (Shopee ยังไม่ออกใบกำกับค่าธรรมเนียมให้ร้าน 2026-10-13)
  // แถวใหม่ (รวม SHIPPING_REVENUE) ได้ค่าเริ่มต้นที่ถูกต้องจาก ensureDefaultFeeMappings ตอน insert
  // อยู่แล้ว ไม่ต้อง backfill เพิ่ม
  try {
    const pmCols3 = db.prepare(`PRAGMA table_info(platform_months)`).all() as any[]
    ;[
      ['journal_ids', 'TEXT'],
      ['posted_at', 'TEXT'],
      ['posted_by', 'TEXT'],
    ].forEach(([col, type]) => {
      if (!pmCols3.some((c: any) => c.name === col)) db.exec(`ALTER TABLE platform_months ADD COLUMN ${col} ${type}`)
    })

    const feeMapCols = db.prepare(`PRAGMA table_info(platform_fee_mappings)`).all() as any[]
    if (!feeMapCols.some((c: any) => c.name === 'vat_claimable')) {
      db.exec(`ALTER TABLE platform_fee_mappings ADD COLUMN vat_claimable INTEGER NOT NULL DEFAULT 0`)
    }
    console.log('✅ Migration: platform_months เฟส 3 (journal_ids/posted) + platform_fee_mappings.vat_claimable')
  } catch (e) { console.error('⚠️ platform_months phase3 migration error:', e) }

  // ==================== เฟส 5: ไฟล์ orders (คำสั่งซื้อ) (2026-10-14) ====================
  // Shopee ยอด "ยืนยันแล้ว" (sales_confirmed/qty_confirmed) ยังรวมออเดอร์ที่ถูกยกเลิกหลังยืนยัน + คืนสินค้า
  // ไฟล์ orders (ส่งออกจาก Seller Centre > คำสั่งซื้อของฉัน ทุกสถานะ) จับคู่ด้วยชื่อ (ไม่มี SKU/variant_id
  // ในไฟล์นี้) แล้วคำนวณ qty_net/sales_net ต่อแถวของ platform_month_products — ดู submitFile ใน
  // platformMonth.service.ts (applyOrdersDerivation) confirmSale ใช้ qty_net ตัดสต็อก ไม่ใช่ qty_confirmed แล้ว
  try {
    const pmCols5 = db.prepare(`PRAGMA table_info(platform_months)`).all() as any[]
    if (!pmCols5.some((c: any) => c.name === 'orders_json')) {
      db.exec(`ALTER TABLE platform_months ADD COLUMN orders_json TEXT`)
    }
    const pmpCols5 = db.prepare(`PRAGMA table_info(platform_month_products)`).all() as any[]
    ;[['qty_net', 'REAL'], ['sales_net', 'REAL']].forEach(([col, type]) => {
      if (!pmpCols5.some((c: any) => c.name === col)) db.exec(`ALTER TABLE platform_month_products ADD COLUMN ${col} ${type}`)
    })
    console.log('✅ Migration: platform_months.orders_json + platform_month_products.qty_net/sales_net created')
  } catch (e) { console.error('⚠️ platform_months phase5 (orders) migration error:', e) }

  // ==================== เงินเดือนรายคน (2026-10-21) ====================
  // ฟอร์มบันทึกเงินเดือนในสมุดรายวันลง JE PAYROLL ก้อนเดียว — ตารางนี้เก็บยอดรายคนแบบมีโครงสร้าง
  // ไว้ทำ autocomplete ชื่อ + เตือน "งวดนี้จ่ายคนนี้ไปแล้ว" · ลบ JE (วิธียกเลิกของระบบ) แล้วแถวหายตาม CASCADE
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS payroll_lines (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        journal_entry_id TEXT NOT NULL REFERENCES journal_entries(id) ON DELETE CASCADE,
        period TEXT NOT NULL,
        pay_date TEXT NOT NULL,
        employee_name TEXT NOT NULL,
        gross REAL NOT NULL DEFAULT 0,
        sso_employee REAL NOT NULL DEFAULT 0,
        wht REAL NOT NULL DEFAULT 0,
        other_deduction REAL NOT NULL DEFAULT 0,
        net REAL NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_payroll_lines_employee ON payroll_lines(tenant_id, employee_name);
      CREATE INDEX IF NOT EXISTS idx_payroll_lines_je ON payroll_lines(journal_entry_id);
    `)
  } catch (e) { console.error('⚠️ payroll_lines migration error:', e) }

  // ริชเมนู LINE ตามตำแหน่ง (HR Phase 8, 2026-10-27): {version, ids:{guest,staff,manager,exec}}
  try {
    const lcCols = db.prepare("PRAGMA table_info(line_channels)").all() as any[]
    if (!lcCols.some((c: any) => c.name === 'rich_menus')) db.exec('ALTER TABLE line_channels ADD COLUMN rich_menus TEXT')
  } catch (e) { console.error('⚠️ line_channels.rich_menus migration error:', e) }

  // OA กลาง: LINE เดียวผูกหลายร้าน — active_at บอกร้านที่ใช้อยู่ (ว่าง = ใช้ linked_at)
  try {
    const lumCols = db.prepare("PRAGMA table_info(line_user_mappings)").all() as any[]
    if (!lumCols.some((c: any) => c.name === 'active_at')) db.exec('ALTER TABLE line_user_mappings ADD COLUMN active_at TEXT')
  } catch (e) { console.error('⚠️ line_user_mappings.active_at migration error:', e) }

  // บัญชี "LINE อย่างเดียว" ของพนักงานที่ไม่มีบัญชี ERP: ล็อกอินรหัสผ่านไม่ได้ ไม่นับที่นั่ง
  try {
    const uCols = db.prepare("PRAGMA table_info(users)").all() as any[]
    if (!uCols.some((c: any) => c.name === 'line_only')) db.exec('ALTER TABLE users ADD COLUMN line_only INTEGER NOT NULL DEFAULT 0')
  } catch (e) { console.error('⚠️ users.line_only migration error:', e) }

  // ประกาศตารางกะทาง LINE: 1 แถวต่อ (บริษัท, สัปดาห์) กันยิงซ้ำ — โควตา push ใช้ร่วมทุกบริษัท
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS hr_roster_publishes (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, week_start TEXT NOT NULL,
        published_by TEXT, published_at TEXT, sent INTEGER NOT NULL DEFAULT 0,
        forced_at TEXT, UNIQUE(tenant_id, week_start)
      )
    `)
  } catch (e) { console.error('⚠️ hr_roster_publishes migration error:', e) }

  // เพดานข้อความ push แบบส่งทีละหลายคน (ประกาศกะ/สลิป/สรุปหมดอายุ) ต่อบริษัทต่อเดือน — OA กลางมีโควตารวม 300/เดือน
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS line_push_counts (
      tenant_id TEXT NOT NULL, month TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (tenant_id, month)
    )`)
  } catch (e) { console.error('⚠️ line_push_counts migration error:', e) }

  // กันส่ง digest เอกสารใกล้หมดอายุซ้ำ (1 แถว/บริษัท/วัน) — โควตา LINE push จำกัด
  try {
    db.exec(`CREATE TABLE IF NOT EXISTS hr_expiry_digest_runs (
      tenant_id TEXT NOT NULL, run_date TEXT NOT NULL, pushes INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (tenant_id, run_date)
    )`)
  } catch (e) { console.error('⚠️ hr_expiry_digest_runs migration error:', e) }

  // ลิงก์เข้าหน้า "ของฉัน" จาก LINE: ใช้ครั้งเดียว อายุ 5 นาที เก็บแค่ hash
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS line_login_tokens (
        token_hash TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, user_id TEXT NOT NULL,
        expires_at TEXT NOT NULL, used_at TEXT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP
      )
    `)
  } catch (e) { console.error('⚠️ line_login_tokens migration error:', e) }

  // Migration: add sales_order_id to work_orders (Make-To-Order linking)
  try {
    const woCols = (db.prepare(`PRAGMA table_info(work_orders)`).all() as any[]).map((c: any) => c.name)
    if (woCols.length > 0 && !woCols.includes('sales_order_id')) {
      db.exec(`ALTER TABLE work_orders ADD COLUMN sales_order_id TEXT`)
      console.log('✅ Migration: work_orders.sales_order_id added')
    }
    db.exec(`CREATE INDEX IF NOT EXISTS idx_wo_sales_order ON work_orders(sales_order_id)`)
  } catch (e) {
    console.error('⚠️ work_orders.sales_order_id migration error:', e)
  }

  runMonthCloseMigrations(db)

  // ==================== Sales Phase 2 + 3 (Stock Reservation, DO Billing & Advance Receipts) ====================
  for (const sql of [
    // 1. sales_orders
    'ALTER TABLE sales_orders ADD COLUMN legacy_stock_deducted INTEGER NOT NULL DEFAULT 0',
    'ALTER TABLE sales_orders ADD COLUMN advance_received_amount REAL NOT NULL DEFAULT 0',
    'ALTER TABLE sales_orders ADD COLUMN advance_applied_amount REAL NOT NULL DEFAULT 0',
    // 2. sales_order_items
    'ALTER TABLE sales_order_items ADD COLUMN reserved_qty REAL NOT NULL DEFAULT 0',
    'ALTER TABLE sales_order_items ADD COLUMN invoiced_qty REAL NOT NULL DEFAULT 0',
    // 3. delivery_order_items
    'ALTER TABLE delivery_order_items ADD COLUMN sales_order_item_id TEXT',
    'ALTER TABLE delivery_order_items ADD COLUMN base_qty REAL',
    'ALTER TABLE delivery_order_items ADD COLUMN unit_price REAL DEFAULT 0',
    'ALTER TABLE delivery_order_items ADD COLUMN discount_percent REAL DEFAULT 0',
    // 4. invoices
    'ALTER TABLE invoices ADD COLUMN delivery_order_id TEXT',
    'ALTER TABLE invoices ADD COLUMN gross_tax_amount REAL',
    'ALTER TABLE invoices ADD COLUMN advance_applied_amount REAL NOT NULL DEFAULT 0',
    'ALTER TABLE invoices ADD COLUMN advance_base_amount REAL NOT NULL DEFAULT 0',
    'ALTER TABLE invoices ADD COLUMN advance_vat_amount REAL NOT NULL DEFAULT 0',
    // 5. invoice_items
    'ALTER TABLE invoice_items ADD COLUMN sales_order_item_id TEXT',
    'ALTER TABLE invoice_items ADD COLUMN delivery_order_item_id TEXT',
  ]) {
    try { db.exec(sql) } catch { /* column already exists */ }
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS _migrations (
      key TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS sales_order_edit_logs (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      sales_order_id TEXT NOT NULL,
      edited_by TEXT NOT NULL,
      edited_by_name TEXT,
      edited_at TEXT NOT NULL DEFAULT (datetime('now')),
      approval_request_id TEXT,
      change_direction TEXT NOT NULL CHECK (change_direction IN ('UP', 'DOWN', 'SAME')),
      old_total REAL NOT NULL,
      new_total REAL NOT NULL,
      reason TEXT,
      before_json TEXT NOT NULL,
      after_json TEXT NOT NULL,
      FOREIGN KEY (sales_order_id) REFERENCES sales_orders(id) ON DELETE CASCADE
    );
    CREATE INDEX IF NOT EXISTS idx_so_edit_logs_so
      ON sales_order_edit_logs(tenant_id, sales_order_id, edited_at DESC);

    CREATE TABLE IF NOT EXISTS advance_receipts (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      advance_number TEXT NOT NULL,
      sales_order_id TEXT NOT NULL,
      customer_id TEXT NOT NULL,
      receipt_date TEXT NOT NULL,
      payment_method TEXT NOT NULL CHECK (payment_method IN ('CASH', 'TRANSFER', 'BANK_TRANSFER', 'CHEQUE', 'CREDIT_CARD', 'QR', 'PROMPTPAY')),
      payment_reference TEXT,
      bank_account_id TEXT,
      subtotal_amount REAL NOT NULL,
      tax_rate REAL NOT NULL DEFAULT 7,
      vat_inclusive INTEGER NOT NULL DEFAULT 1,
      tax_amount REAL NOT NULL DEFAULT 0,
      total_amount REAL NOT NULL,
      applied_amount REAL NOT NULL DEFAULT 0,
      credited_amount REAL NOT NULL DEFAULT 0,
      remaining_amount REAL NOT NULL,
      remaining_base REAL NOT NULL,
      remaining_vat REAL NOT NULL,
      status TEXT NOT NULL DEFAULT 'ISSUED'
        CHECK (status IN ('ISSUED', 'PARTIAL_APPLIED', 'APPLIED', 'CREDITED', 'CANCELLED')),
      journal_entry_id TEXT,
      cancel_reason TEXT,
      cancelled_at TEXT,
      cancelled_by TEXT,
      notes TEXT,
      created_by TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now')),
      UNIQUE(tenant_id, advance_number),
      FOREIGN KEY (sales_order_id) REFERENCES sales_orders(id),
      FOREIGN KEY (customer_id) REFERENCES customers(id)
    );
    CREATE INDEX IF NOT EXISTS idx_adv_receipts_so
      ON advance_receipts(tenant_id, sales_order_id, status);

    CREATE TABLE IF NOT EXISTS advance_applications (
      id TEXT PRIMARY KEY,
      tenant_id TEXT NOT NULL,
      advance_receipt_id TEXT NOT NULL,
      sales_order_id TEXT NOT NULL,
      invoice_id TEXT NOT NULL,
      applied_base REAL NOT NULL,
      applied_vat REAL NOT NULL,
      applied_total REAL NOT NULL,
      journal_entry_id TEXT,
      status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'REVERSED')),
      reversed_at TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      FOREIGN KEY (advance_receipt_id) REFERENCES advance_receipts(id),
      FOREIGN KEY (invoice_id) REFERENCES invoices(id)
    );
    CREATE INDEX IF NOT EXISTS idx_adv_apps_invoice ON advance_applications(tenant_id, invoice_id, status);
    CREATE INDEX IF NOT EXISTS idx_adv_apps_adv ON advance_applications(tenant_id, advance_receipt_id, status);

    CREATE UNIQUE INDEX IF NOT EXISTS idx_invoices_active_do
      ON invoices(tenant_id, delivery_order_id)
      WHERE delivery_order_id IS NOT NULL AND status != 'CANCELLED';

    CREATE INDEX IF NOT EXISTS idx_soi_tenant_stock_reserved
      ON sales_order_items(tenant_id, stock_item_id)
      WHERE reserved_qty > 0;
  `)

  rebuildCreditNotesForAdvanceReceipts(db)
  rebuildPaymentAttachmentsForAdvanceReceipts(db)
  backfillSalesPhase2LegacyRows(db)
}

/**
 * ปิดบัญชีรายเดือน + audit ในตัว (2026-10-26) — รันซ้ำได้ทุกครั้งที่ server start
 * แยกฟังก์ชันไว้ให้เทสต์เรียกตรงได้
 */
export function runMonthCloseMigrations(db: any): void {
  // ── รูปแบบกิจการ: NULL = ยังไม่ระบุ (รายการปรับปรุงประเภท OWNER_* ถูกปฏิเสธจนกว่าจะตั้ง) ──
  try {
    const cols = db.prepare('PRAGMA table_info(company_settings)').all() as any[]
    if (cols.length > 0 && !cols.some((c: any) => c.name === 'entity_type')) {
      db.exec(`ALTER TABLE company_settings ADD COLUMN entity_type TEXT CHECK (entity_type IN ('INDIVIDUAL', 'PARTNERSHIP', 'COMPANY'))`)
      console.log('✅ Migration: company_settings.entity_type')
    }
  } catch (e) { console.error('⚠️ entity_type migration error:', e) }

  // ── ห้ามลงบัญชีหัว (บัญชีที่มีบัญชีย่อย) ──
  // INSERT INTO journal_lines กระจายอยู่ ~30 จุดใน 12 ไฟล์ (REST, MCP, service อัตโนมัติ) ไม่มีฟังก์ชันกลางที่ทุกทางผ่าน
  // trigger จึงเป็นจุดเดียวที่กันได้ครบ · ยอมให้ลงได้เฉพาะรายการที่ "ย้ายยอดเดิมออก" (ทิศตรงข้ามยอดคงเหลือและไม่เกินยอด)
  // เพื่อให้กลับรายการเก่า / ย้าย 1102 → 1102-01 / ปิดบัญชีสิ้นปีของบัญชีหัวที่มียอดค้างจากก่อนมีกฎนี้ ยังทำได้
  // ponytail: กันแค่ INSERT — ไม่มีโค้ดไหน UPDATE journal_lines.account_id (grep แล้ว 2026-10-26) ถ้าเพิ่มเมื่อไรต้องเพิ่ม trigger UPDATE
  try {
    db.exec(`DROP TRIGGER IF EXISTS trg_journal_lines_no_header`)
    db.exec(`
      CREATE TRIGGER trg_journal_lines_no_header
      BEFORE INSERT ON journal_lines
      WHEN (COALESCE(NEW.debit, 0) <> 0 OR COALESCE(NEW.credit, 0) <> 0)
        AND EXISTS (SELECT 1 FROM accounts c WHERE c.parent_id = NEW.account_id)
        AND NOT (
          (SELECT COALESCE(SUM(debit - credit), 0) FROM journal_lines WHERE account_id = NEW.account_id)
            * (COALESCE(NEW.debit, 0) - COALESCE(NEW.credit, 0)) < 0
          AND ABS(COALESCE(NEW.debit, 0) - COALESCE(NEW.credit, 0))
            <= ABS((SELECT COALESCE(SUM(debit - credit), 0) FROM journal_lines WHERE account_id = NEW.account_id)) + 0.005
        )
      BEGIN
        SELECT RAISE(ABORT, '${HEADER_ACCOUNT_ERROR}');
      END
    `)
  } catch (e) { console.error('⚠️ no-header trigger migration error:', e) }

  // ── ประวัติการถอยรายการ (unpost) — ไม่ผูก FK กับ journal_entries เพราะหลังถอยแล้วลบ JE ได้ ประวัติต้องอยู่ต่อ ──
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS journal_unposts (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        journal_entry_id TEXT NOT NULL,
        entry_number TEXT,
        entry_date TEXT,
        total_debit REAL,
        total_credit REAL,
        posted_at TEXT,
        posted_by TEXT,
        lines_json TEXT,
        reason TEXT NOT NULL,
        unposted_by TEXT NOT NULL,
        unposted_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_journal_unposts_tenant ON journal_unposts(tenant_id, entry_date);
    `)
  } catch (e) { console.error('⚠️ journal_unposts migration error:', e) }

  // ── รอบกระทบยอดเงินสด/ธนาคารกับ statement (1 แถว / บัญชี / งวด) + รายการปรับปรุงรายบรรทัดที่ AI ส่งมา ──
  // กันซ้ำด้วย dedupe_key (บัญชี + วันที่ + ยอด + เลขอ้างอิง + ลำดับบรรทัดใน statement) เฉพาะแถวที่ยังไม่ถูกทิ้ง
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS bank_reconciliations (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        period TEXT NOT NULL,
        account_id TEXT NOT NULL,
        statement_closing_balance REAL NOT NULL,
        statement_hash TEXT,
        submitted_by TEXT,
        submitted_by_name TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE (tenant_id, period, account_id)
      );
      CREATE TABLE IF NOT EXISTS bank_reconciliation_records (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        reconciliation_id TEXT NOT NULL REFERENCES bank_reconciliations(id),
        dedupe_key TEXT NOT NULL,
        type TEXT NOT NULL,
        line_date TEXT NOT NULL,
        amount REAL NOT NULL,
        effect REAL NOT NULL DEFAULT 0,
        direction TEXT,
        statement_ref TEXT,
        statement_line_no INTEGER,
        description TEXT,
        account_code TEXT,
        counter_account_code TEXT,
        ref_line_id TEXT,
        source_doc_type TEXT,
        source_doc_id TEXT,
        reason TEXT,
        confidence REAL,
        statement_hash TEXT,
        journal_entry_id TEXT,
        status TEXT NOT NULL DEFAULT 'DRAFT',
        submitted_by TEXT,
        submitted_by_name TEXT,
        approval_request_id TEXT,
        posted_by TEXT,
        posted_at TEXT,
        discarded_by TEXT,
        discard_reason TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS uq_bank_recon_records_key
        ON bank_reconciliation_records(tenant_id, dedupe_key) WHERE status <> 'DISCARDED';
      CREATE INDEX IF NOT EXISTS idx_bank_recon_records_recon ON bank_reconciliation_records(reconciliation_id, status);
      CREATE INDEX IF NOT EXISTS idx_bank_recon_records_ref ON bank_reconciliation_records(tenant_id, ref_line_id);
    `)
  } catch (e) { console.error('⚠️ bank_reconciliations migration error:', e) }

  // ── แนบไฟล์กับรายการบัญชี (JOURNAL_ENTRY) และงวด (TAX_PERIOD: statement / ชุดปิดเดือน) ──
  // SQLite แก้ CHECK ตรง ๆ ไม่ได้ → rebuild ตาราง (สูตรเดียวกับรอบ STOCK_ADJUSTMENT ด้านบน)
  try {
    const cur = (db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='payment_attachments'").get() as any)?.sql || ''
    if (cur && !cur.includes('TAX_PERIOD')) {
      const cols = (db.prepare('PRAGMA table_info(payment_attachments)').all() as any[]).map((c: any) => c.name).join(', ')
      const ddl = cur
        .replace(/CREATE TABLE\s+"?payment_attachments"?/i, 'CREATE TABLE payment_attachments_new')
        .replace(/CHECK\s*\(\s*ref_type\s+IN\s*\([^)]*\)\s*\)/i,
          "CHECK(ref_type IN ('RECEIPT','SUPPLIER_PAYMENT','POS_PAYMENT','INVOICE','PURCHASE_REQUEST','PURCHASE_ORDER','GOODS_RECEIPT','PURCHASE_INVOICE','STOCK_ADJUSTMENT','JOURNAL_ENTRY','TAX_PERIOD'))")
      const idx = (db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND tbl_name='payment_attachments' AND sql IS NOT NULL").all() as any[]).map((r: any) => r.sql)
      db.exec('PRAGMA foreign_keys=OFF')
      db.transaction(() => {
        db.exec(ddl)
        db.exec(`INSERT INTO payment_attachments_new (${cols}) SELECT ${cols} FROM payment_attachments`)
        db.exec('DROP TABLE payment_attachments')
        db.exec('ALTER TABLE payment_attachments_new RENAME TO payment_attachments')
        for (const sql of idx) db.exec(sql)
      })()
      db.exec('PRAGMA foreign_keys=ON')
      console.log('✅ Migration: payment_attachments รองรับรายการบัญชีและงวดแล้ว')
    }
  } catch (e) {
    console.error('⚠️ payment_attachments JOURNAL_ENTRY/TAX_PERIOD migration error:', e)
    try { db.exec('PRAGMA foreign_keys=ON') } catch {}
  }

  // ── HR Phase 1: org_units + employees + payroll_lines.employee_id + enterprise_ai feature 'hr' ──
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS org_units (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        name TEXT NOT NULL,
        parent_id TEXT NULL REFERENCES org_units(id),
        manager_employee_id TEXT NULL,
        business_unit TEXT NULL,
        is_active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT,
        updated_at TEXT,
        UNIQUE(tenant_id, name)
      );
      CREATE TABLE IF NOT EXISTS employees (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        code TEXT NOT NULL,
        first_name TEXT NOT NULL,
        last_name TEXT,
        nickname TEXT,
        org_unit_id TEXT NULL REFERENCES org_units(id),
        position TEXT,
        employment_type TEXT NOT NULL CHECK (employment_type IN ('MONTHLY','DAILY','HOURLY')),
        base_wage REAL NOT NULL DEFAULT 0 CHECK (base_wage >= 0),
        start_date TEXT NOT NULL,
        end_date TEXT NULL,
        status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','RESIGNED','TERMINATED')),
        national_id TEXT,
        bank_name TEXT,
        bank_account TEXT,
        phone TEXT,
        email TEXT,
        address TEXT,
        sso_enrolled INTEGER NOT NULL DEFAULT 1,
        tax_allowances TEXT NOT NULL DEFAULT '{}',
        user_id TEXT NULL,
        device_pin TEXT NULL,
        notes TEXT,
        created_at TEXT,
        updated_at TEXT,
        UNIQUE(tenant_id, code)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS uq_employees_tenant_user
        ON employees(tenant_id, user_id) WHERE user_id IS NOT NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS uq_employees_tenant_device_pin
        ON employees(tenant_id, device_pin) WHERE device_pin IS NOT NULL;
    `)
    // ponytail: payroll_lines has 0 rows in every tenant, so no backfill needed
    try {
      db.exec(`ALTER TABLE payroll_lines ADD COLUMN employee_id TEXT NULL`)
    } catch { /* column already exists */ }

    const entAi = db.prepare(`SELECT features FROM subscription_plans WHERE code = 'enterprise_ai'`).get() as any
    if (entAi) {
      const f = new Set<string>(JSON.parse(entAi.features || '[]'))
      if (!f.has('hr')) {
        f.add('hr')
        db.prepare(`UPDATE subscription_plans SET features = ? WHERE code = 'enterprise_ai'`).run(JSON.stringify([...f]))
      }
    }
  } catch (e) { console.error('⚠️ HR Phase 1 migration error:', e) }

  // ── HR Phase 3b: shifts, attendance_logs, attendance_imports ────────────────
  // ponytail: Labour Act s.114 requires wage/time records kept >= 2 years — never delete attendance_logs when an employee leaves; purge-after-retention (>2y cron/job) is deferred.
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS shifts (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        name TEXT NOT NULL,
        start_time TEXT NOT NULL,
        end_time TEXT NOT NULL,
        grace_minutes INTEGER NOT NULL DEFAULT 0,
        break_minutes INTEGER NOT NULL DEFAULT 60,
        is_active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT,
        UNIQUE(tenant_id, name)
      );

      CREATE TABLE IF NOT EXISTS attendance_logs (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        device_pin TEXT NOT NULL,
        punched_at TEXT NOT NULL,
        source TEXT NOT NULL CHECK (source IN ('FILE','MCP','WEB','DEVICE')),
        import_id TEXT,
        created_at TEXT,
        UNIQUE(tenant_id, device_pin, punched_at)
      );
      CREATE INDEX IF NOT EXISTS idx_attendance_logs_tenant_punched
        ON attendance_logs(tenant_id, punched_at);

      CREATE TABLE IF NOT EXISTS attendance_imports (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        filename TEXT,
        source TEXT,
        total INTEGER,
        inserted INTEGER,
        duplicates INTEGER,
        skipped INTEGER,
        created_by TEXT,
        created_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_attendance_imports_tenant_created
        ON attendance_imports(tenant_id, created_at);
    `)
    try {
      db.exec(`ALTER TABLE employees ADD COLUMN shift_id TEXT NULL`)
    } catch { /* column already exists */ }
  } catch (e) { console.error('⚠️ HR Phase 3b migration error:', e) }

  // ── HR Phase 2b: ตั้งค่าเงินเดือน, สวัสดิการ/เงินได้เพิ่มเติม, และรอบจ่ายเงินเดือน ──
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS hr_settings (
        tenant_id TEXT PRIMARY KEY,
        settings TEXT NOT NULL DEFAULT '{}',
        updated_at TEXT
      );
      CREATE TABLE IF NOT EXISTS pay_items (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        name TEXT NOT NULL,
        taxable INTEGER NOT NULL DEFAULT 1,
        ssoable INTEGER NOT NULL DEFAULT 0,
        calc TEXT NOT NULL DEFAULT 'FIXED' CHECK (calc IN ('FIXED','PER_DAY')),
        default_amount REAL NOT NULL DEFAULT 0,
        is_active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT,
        UNIQUE(tenant_id, name)
      );
      CREATE TABLE IF NOT EXISTS employee_pay_items (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        employee_id TEXT NOT NULL,
        pay_item_id TEXT NOT NULL,
        amount REAL NULL,
        UNIQUE(employee_id, pay_item_id)
      );
      CREATE TABLE IF NOT EXISTS payroll_runs (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        period TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('DRAFT','APPROVED','POSTED','PAID','VOID')),
        pay_date TEXT,
        pay_account_id TEXT,
        other_deduction_account_id TEXT,
        accrual_je_ids TEXT,
        payment_je_id TEXT,
        created_by TEXT,
        approved_by TEXT,
        approved_at TEXT,
        posted_at TEXT,
        created_at TEXT,
        updated_at TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS uq_payroll_runs_tenant_period
        ON payroll_runs(tenant_id, period) WHERE status <> 'VOID';
      CREATE TABLE IF NOT EXISTS payroll_run_lines (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        run_id TEXT NOT NULL REFERENCES payroll_runs(id) ON DELETE CASCADE,
        employee_id TEXT NOT NULL,
        inputs TEXT NOT NULL,
        result TEXT NOT NULL,
        gross REAL,
        late REAL,
        sso_employee REAL,
        sso_employer REAL,
        wht REAL,
        other_deduction REAL,
        net REAL,
        UNIQUE(run_id, employee_id)
      );
    `)
  } catch (e) { console.error('⚠️ HR Phase 2b migration error:', e) }

  // ==================== HR Phase 4 — การลา / วันหยุด / เช็คอินเว็บ (สัญญากลาง docs/contracts/hr-phase4.md) ====================
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS leave_types (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        code TEXT NOT NULL,
        name TEXT NOT NULL,
        paid INTEGER NOT NULL DEFAULT 1,
        days_per_year REAL NULL,
        is_active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT,
        UNIQUE(tenant_id, code)
      );
      CREATE TABLE IF NOT EXISTS leave_requests (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        employee_id TEXT NOT NULL,
        leave_type_id TEXT NOT NULL,
        start_date TEXT NOT NULL,
        end_date TEXT NOT NULL,
        days REAL NOT NULL,
        reason TEXT,
        status TEXT NOT NULL CHECK (status IN ('PENDING','APPROVED','REJECTED','CANCELLED')),
        approval_request_id TEXT,
        requested_by TEXT,
        decided_by TEXT,
        decided_at TEXT,
        created_at TEXT,
        updated_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_leave_requests_tenant_emp ON leave_requests(tenant_id, employee_id, start_date);
      CREATE TABLE IF NOT EXISTS public_holidays (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        date TEXT NOT NULL,
        name TEXT NOT NULL,
        created_at TEXT,
        UNIQUE(tenant_id, date)
      );
      CREATE TABLE IF NOT EXISTS hr_checkin_locations (
        tenant_id TEXT PRIMARY KEY,
        lat REAL NOT NULL,
        lng REAL NOT NULL,
        radius_m INTEGER NOT NULL DEFAULT 150,
        updated_at TEXT
      );
    `)
    for (const [col, def] of [['lat', 'REAL'], ['lng', 'REAL'], ['distance_m', 'REAL']] as const) {
      try { db.exec(`ALTER TABLE attendance_logs ADD COLUMN ${col} ${def}`) } catch { /* มีแล้ว */ }
    }
    try { db.exec(`ALTER TABLE employees ADD COLUMN checkin_pin_hash TEXT`) } catch { /* มีแล้ว */ }
  } catch (e) { console.error('⚠️ HR Phase 4 migration error:', e) }

  // ==================== HR Phase 5-6 — อบรม / เบิกล่วงหน้า-เงินกู้ (สัญญากลาง docs/contracts/hr-phase5-6.md) ====================
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS training_courses (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        name TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'INTERNAL' CHECK (kind IN ('INTERNAL','EXTERNAL')),
        mandatory INTEGER NOT NULL DEFAULT 0,
        validity_months INTEGER NULL,
        is_active INTEGER NOT NULL DEFAULT 1,
        created_at TEXT,
        UNIQUE(tenant_id, name)
      );
      CREATE TABLE IF NOT EXISTS training_records (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        course_id TEXT NOT NULL,
        employee_id TEXT NOT NULL,
        trained_on TEXT NOT NULL,
        expires_on TEXT NULL,
        provider TEXT,
        notes TEXT,
        created_by TEXT,
        created_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_training_records_tenant_emp ON training_records(tenant_id, employee_id, course_id);
      CREATE TABLE IF NOT EXISTS employee_advances (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        employee_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('ADVANCE','LOAN')),
        amount REAL NOT NULL,
        installments INTEGER NOT NULL DEFAULT 1,
        installment_amount REAL NOT NULL,
        start_period TEXT NOT NULL,
        reason TEXT,
        status TEXT NOT NULL CHECK (status IN ('PENDING','APPROVED','REJECTED','CANCELLED','ACTIVE','CLOSED')),
        approval_request_id TEXT,
        requested_by TEXT,
        decided_by TEXT,
        decided_at TEXT,
        disbursed_on TEXT,
        pay_account_id TEXT,
        disburse_je_id TEXT,
        created_at TEXT,
        updated_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_employee_advances_tenant_emp ON employee_advances(tenant_id, employee_id, status);
      CREATE TABLE IF NOT EXISTS advance_repayments (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        advance_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        period TEXT NOT NULL,
        amount REAL NOT NULL,
        created_at TEXT,
        UNIQUE(advance_id, run_id)
      );
    `)
  } catch (e) { console.error('⚠️ HR Phase 5-6 migration error:', e) }
  // ใบรับรองอบรมใช้ระบบแนบไฟล์กลาง → ต้องเพิ่ม TRAINING_RECORD ใน CHECK (rebuild แบบเดียวกับรอบ TAX_PERIOD)
  try {
    const cur = (db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='payment_attachments'").get() as any)?.sql || ''
    if (cur && !cur.includes('TRAINING_RECORD')) {
      const cols = (db.prepare('PRAGMA table_info(payment_attachments)').all() as any[]).map((c: any) => c.name).join(', ')
      const ddl = cur
        .replace(/CREATE TABLE\s+"?payment_attachments"?/i, 'CREATE TABLE payment_attachments_new')
        .replace(/CHECK\s*\(\s*ref_type\s+IN\s*\([^)]*\)\s*\)/i,
          "CHECK(ref_type IN ('RECEIPT','SUPPLIER_PAYMENT','POS_PAYMENT','INVOICE','PURCHASE_REQUEST','PURCHASE_ORDER','GOODS_RECEIPT','PURCHASE_INVOICE','STOCK_ADJUSTMENT','JOURNAL_ENTRY','TAX_PERIOD','TRAINING_RECORD'))")
      const idx = (db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND tbl_name='payment_attachments' AND sql IS NOT NULL").all() as any[]).map((r: any) => r.sql)
      db.exec('PRAGMA foreign_keys=OFF')
      db.transaction(() => {
        db.exec(ddl)
        db.exec(`INSERT INTO payment_attachments_new (${cols}) SELECT ${cols} FROM payment_attachments`)
        db.exec('DROP TABLE payment_attachments')
        db.exec('ALTER TABLE payment_attachments_new RENAME TO payment_attachments')
        for (const sql of idx) db.exec(sql)
      })()
      db.exec('PRAGMA foreign_keys=ON')
      console.log('✅ Migration: payment_attachments รองรับใบรับรองอบรมแล้ว')
    }
  } catch (e) {
    console.error('⚠️ payment_attachments TRAINING_RECORD migration error:', e)
    try { db.exec('PRAGMA foreign_keys=ON') } catch {}
  }

  // ==================== HR Phase 7 — ตารางกะรายวัน / แลกกะ + ดอกเบี้ยเงินยืม/รับคืนเงินสด (สัญญากลาง docs/contracts/hr-phase7.md) ====================
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS shift_assignments (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        employee_id TEXT NOT NULL,
        work_date TEXT NOT NULL,
        shift_id TEXT NULL,
        created_by TEXT,
        created_at TEXT,
        updated_at TEXT,
        UNIQUE(tenant_id, employee_id, work_date)
      );
      CREATE INDEX IF NOT EXISTS idx_shift_assignments_tenant_date ON shift_assignments(tenant_id, work_date);
      CREATE TABLE IF NOT EXISTS shift_swaps (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        work_date TEXT NOT NULL,
        requester_employee_id TEXT NOT NULL,
        target_employee_id TEXT NOT NULL,
        reason TEXT,
        status TEXT NOT NULL DEFAULT 'PEER_PENDING' CHECK (status IN ('PEER_PENDING','PENDING','APPROVED','REJECTED','DECLINED','CANCELLED')),
        approval_request_id TEXT,
        requested_by TEXT,
        peer_decided_at TEXT,
        decided_by TEXT,
        decided_at TEXT,
        created_at TEXT,
        updated_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_shift_swaps_tenant_status ON shift_swaps(tenant_id, status);
    `)
    for (const sql of [
      'ALTER TABLE employee_advances ADD COLUMN interest_rate REAL NOT NULL DEFAULT 0',
      'ALTER TABLE employee_advances ADD COLUMN interest_amount REAL NOT NULL DEFAULT 0',
      'ALTER TABLE advance_repayments ADD COLUMN interest REAL NOT NULL DEFAULT 0',
      // ponytail: run_id NOT NULL เดิม — แถวรับคืนเงินสด (source CASH) เก็บ id ของ JE รับเงินไว้ใน run_id แทนการ rebuild ตาราง
      "ALTER TABLE advance_repayments ADD COLUMN source TEXT NOT NULL DEFAULT 'PAYROLL'",
    ]) { try { db.exec(sql) } catch { /* column already exists */ } }
  } catch (e) { console.error('⚠️ HR Phase 7 migration error:', e) }

  // ==================== HR Phase 9-11 — เข้า-ออกงาน/ทรัพย์สิน · เอกสาร/วินัย · รับสมัคร (สัญญากลาง docs/contracts/hr-phase9-11.md) ====================
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS hr_checklist_templates (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('ONBOARD','OFFBOARD')),
        org_unit_id TEXT NULL, title TEXT NOT NULL, sort_order INTEGER NOT NULL DEFAULT 0,
        auto_action TEXT NULL CHECK (auto_action IS NULL OR auto_action IN ('DISABLE_USER','UNLINK_LINE')),
        is_active INTEGER NOT NULL DEFAULT 1, created_at TEXT
      );
      CREATE TABLE IF NOT EXISTS hr_checklist_items (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, employee_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('ONBOARD','OFFBOARD')),
        title TEXT NOT NULL, auto_action TEXT NULL, sort_order INTEGER NOT NULL DEFAULT 0,
        done_at TEXT NULL, done_by TEXT NULL, note TEXT, created_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_hr_checklist_items_emp ON hr_checklist_items(tenant_id, employee_id, kind);
      CREATE TABLE IF NOT EXISTS hr_assets (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, code TEXT NOT NULL, name TEXT NOT NULL, category TEXT,
        status TEXT NOT NULL DEFAULT 'AVAILABLE' CHECK (status IN ('AVAILABLE','LOANED','RETIRED')),
        notes TEXT, created_at TEXT, UNIQUE(tenant_id, code)
      );
      CREATE TABLE IF NOT EXISTS hr_asset_loans (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, asset_id TEXT NOT NULL, employee_id TEXT NOT NULL,
        loaned_on TEXT NOT NULL, returned_on TEXT NULL, note TEXT, created_by TEXT, created_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_hr_asset_loans_emp ON hr_asset_loans(tenant_id, employee_id);
      -- ของชิ้นหนึ่งมีรายการยืมที่ยังไม่คืนได้รายการเดียว (กันกดยืมซ้อน)
      CREATE UNIQUE INDEX IF NOT EXISTS uq_hr_asset_loans_open ON hr_asset_loans(asset_id) WHERE returned_on IS NULL;
      CREATE TABLE IF NOT EXISTS hr_employee_documents (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, employee_id TEXT NOT NULL,
        doc_type TEXT NOT NULL CHECK (doc_type IN ('CONTRACT','PROBATION','WORK_PERMIT','CERTIFICATE','OTHER')),
        title TEXT NOT NULL, issued_on TEXT, expires_on TEXT NULL, notes TEXT, created_by TEXT, created_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_hr_employee_documents_exp ON hr_employee_documents(tenant_id, expires_on);
      CREATE TABLE IF NOT EXISTS hr_doc_templates (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN ('CONTRACT','PROBATION','WARNING','CERTIFICATE')),
        name TEXT NOT NULL, body TEXT NOT NULL DEFAULT '', created_at TEXT, updated_at TEXT
      );
      CREATE TABLE IF NOT EXISTS hr_work_rules (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, clause_no TEXT NOT NULL, title TEXT NOT NULL, body TEXT,
        announced_on TEXT, is_active INTEGER NOT NULL DEFAULT 1, created_at TEXT
      );
      CREATE TABLE IF NOT EXISTS hr_disciplinary_records (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, employee_id TEXT NOT NULL,
        incident_date TEXT NOT NULL, category TEXT NOT NULL, detail TEXT NOT NULL,
        level TEXT NOT NULL CHECK (level IN ('VERBAL','WRITTEN')),
        work_rule_id TEXT NULL, expires_on TEXT NOT NULL,
        acknowledged_at TEXT NULL, acknowledged_via TEXT NULL CHECK (acknowledged_via IS NULL OR acknowledged_via IN ('SELF','WITNESS')),
        witness_name TEXT, created_by TEXT, created_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_hr_disciplinary_emp ON hr_disciplinary_records(tenant_id, employee_id);
      CREATE TABLE IF NOT EXISTS hr_job_postings (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, title TEXT NOT NULL, org_unit_id TEXT NULL, description TEXT,
        public_token TEXT NOT NULL UNIQUE, is_open INTEGER NOT NULL DEFAULT 1, created_at TEXT
      );
      CREATE TABLE IF NOT EXISTS hr_applicants (
        id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, posting_id TEXT NOT NULL,
        full_name TEXT NOT NULL, phone TEXT NOT NULL, email TEXT, note TEXT, source TEXT,
        stage TEXT NOT NULL DEFAULT 'APPLIED' CHECK (stage IN ('APPLIED','INTERVIEW','TRIAL','HIRED','REJECTED')),
        interview_at TEXT NULL, interview_note TEXT, consent_at TEXT NOT NULL, purge_after TEXT NOT NULL,
        employee_id TEXT NULL, created_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_hr_applicants_posting ON hr_applicants(tenant_id, posting_id, stage);
    `)
  } catch (e) { console.error('⚠️ HR Phase 9-11 migration error:', e) }
  // ไฟล์แนบของ HR Phase 9-10 ใช้ระบบแนบไฟล์กลาง → เพิ่ม ref_type ใน CHECK (rebuild แบบเดียวกับ TRAINING_RECORD)
  try {
    const cur = (db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='payment_attachments'").get() as any)?.sql || ''
    if (cur && !cur.includes('DISCIPLINARY_RECORD')) {
      const cols = (db.prepare('PRAGMA table_info(payment_attachments)').all() as any[]).map((c: any) => c.name).join(', ')
      const ddl = cur
        .replace(/CREATE TABLE\s+"?payment_attachments"?/i, 'CREATE TABLE payment_attachments_new')
        .replace(/CHECK\s*\(\s*ref_type\s+IN\s*\([^)]*\)\s*\)/i, "CHECK(ref_type IN ('RECEIPT','SUPPLIER_PAYMENT','POS_PAYMENT','INVOICE','PURCHASE_REQUEST','PURCHASE_ORDER','GOODS_RECEIPT','PURCHASE_INVOICE','STOCK_ADJUSTMENT','JOURNAL_ENTRY','TAX_PERIOD','TRAINING_RECORD','ASSET_LOAN','EMPLOYEE_DOCUMENT','DISCIPLINARY_RECORD'))")
      const idx = (db.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND tbl_name='payment_attachments' AND sql IS NOT NULL").all() as any[]).map((r: any) => r.sql)
      db.exec('PRAGMA foreign_keys=OFF')
      db.transaction(() => {
        db.exec(ddl)
        db.exec(`INSERT INTO payment_attachments_new (${cols}) SELECT ${cols} FROM payment_attachments`)
        db.exec('DROP TABLE payment_attachments')
        db.exec('ALTER TABLE payment_attachments_new RENAME TO payment_attachments')
        for (const sql of idx) db.exec(sql)
      })()
      db.exec('PRAGMA foreign_keys=ON')
      console.log('✅ Migration: payment_attachments รองรับไฟล์แนบ HR Phase 9-10 แล้ว')
    }
  } catch (e) {
    console.error('⚠️ payment_attachments HR Phase 9-10 migration error:', e)
    try { db.exec('PRAGMA foreign_keys=ON') } catch {}
  }

  // ==================== HR Face Enrollments (Biometrics / PDPA) ====================
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS hr_face_enrollments (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        employee_id TEXT NOT NULL,
        descriptor_enc TEXT NOT NULL,
        consent_at TEXT NOT NULL,
        consent_version TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(tenant_id, employee_id)
      );
      CREATE INDEX IF NOT EXISTS idx_hr_face_enrollments_emp ON hr_face_enrollments(tenant_id, employee_id);
    `)
  } catch (e) {
    console.error('⚠️ HR Face Enrollments migration error:', e)
  }

  // LINE demo mode: MASTER ดูบอทเป็นตำแหน่งที่ต่ำกว่า (ต่อบริษัท) — ค่าว่าง = ใช้ role จริง
  try {
    const lumCols = (db.prepare('PRAGMA table_info(line_user_mappings)').all() as any[]).map((c: any) => c.name)
    if (lumCols.length && !lumCols.includes('demo_role')) db.exec('ALTER TABLE line_user_mappings ADD COLUMN demo_role TEXT')
  } catch (e) { console.warn('Migration line_user_mappings.demo_role skipped:', e) }

  // ==================== กล่องรับบิลผ่าน LINE (สัญญากลาง docs/contracts/bill-inbox.md) ====================
  // รูปบิลที่พนักงานส่งเข้า LINE OA รอ AI (MCP) อ่านแล้วแนบเข้าเอกสาร · ไฟล์อยู่โฟลเดอร์เดียวกับ payment_attachments
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS bill_inbox (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        line_message_id TEXT NOT NULL UNIQUE,
        line_user_id TEXT NOT NULL,
        user_id TEXT,
        file_path TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        file_size INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'PENDING' CHECK(status IN ('PENDING', 'ATTACHED', 'DISCARDED')),
        ref_type TEXT,
        ref_id TEXT,
        attachment_id TEXT,
        discard_reason TEXT,
        processed_by TEXT,
        processed_at TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_bill_inbox_tenant_status ON bill_inbox(tenant_id, status, created_at);
    `)
  } catch (e) { console.error('⚠️ bill_inbox migration error:', e) }

  // ==================== บันทึกการทำงานของ LINE OA (ขาเข้าจาก webhook + ขาออก reply/push) ====================
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS line_event_logs (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL DEFAULT '',
        direction TEXT NOT NULL CHECK(direction IN ('IN', 'OUT')),
        kind TEXT NOT NULL,
        source_type TEXT,
        target TEXT,
        summary TEXT,
        status TEXT NOT NULL DEFAULT 'OK' CHECK(status IN ('OK', 'ERROR')),
        error TEXT,
        duration_ms INTEGER,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_line_event_logs_tenant_time ON line_event_logs(tenant_id, created_at);
    `)
  } catch (e) { console.error('⚠️ line_event_logs migration error:', e) }

  // ==================== ขอทำงานนอกสถานที่ (สัญญากลาง docs/contracts/hr-offsite.md) ====================
  // อนุมัติแล้ว → วันในช่วงนั้นเช็คอินได้ทุกที่ แถว attendance_logs ติด offsite_request_id
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS offsite_requests (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        employee_id TEXT NOT NULL,
        start_date TEXT NOT NULL,
        end_date TEXT NOT NULL,
        place TEXT NOT NULL,
        reason TEXT,
        status TEXT NOT NULL DEFAULT 'PENDING' CHECK(status IN ('PENDING', 'APPROVED', 'REJECTED', 'CANCELLED')),
        approval_request_id TEXT,
        requested_by TEXT,
        decided_by TEXT,
        decided_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_offsite_requests_emp ON offsite_requests(tenant_id, employee_id, start_date);
    `)
    try { db.exec('ALTER TABLE attendance_logs ADD COLUMN offsite_request_id TEXT') } catch { /* มีแล้ว */ }
  } catch (e) { console.error('⚠️ offsite_requests migration error:', e) }

  // LINE ของ Master "ลอย" ไม่ผูกบริษัท: ตารางลิงก์ + แจ้งเตือนรายบริษัท + dedupe แจ้งเตือนรายวัน · ย้ายแถว master_* ออกจาก line_user_mappings (รันซ้ำได้)
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS line_master_links (
        line_user_id TEXT PRIMARY KEY,
        master_id TEXT NOT NULL,
        view_tenant_id TEXT,
        demo_role TEXT,
        as_member INTEGER NOT NULL DEFAULT 0,
        linked_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );
      CREATE TABLE IF NOT EXISTS line_master_notify (
        line_user_id TEXT NOT NULL,
        tenant_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        PRIMARY KEY (line_user_id, tenant_id, kind)
      );
      CREATE TABLE IF NOT EXISTS line_master_alerts (
        key TEXT PRIMARY KEY,
        sent_at TEXT NOT NULL
      );
    `)
    db.transaction(() => {
      // เรียงเก่า → ใหม่ แถวที่ใหม่สุดของแต่ละ LINE เขียนทับท้ายสุด
      const rows = db.prepare(`SELECT line_user_id, user_id, tenant_id, demo_role, linked_at FROM line_user_mappings WHERE user_id LIKE 'master_%' ORDER BY COALESCE(active_at, linked_at), linked_at`).all() as any[]
      const ins = db.prepare('INSERT OR REPLACE INTO line_master_links (line_user_id, master_id, view_tenant_id, demo_role, linked_at) VALUES (?, ?, ?, ?, COALESCE(?, CURRENT_TIMESTAMP))')
      for (const r of rows) ins.run(r.line_user_id, r.user_id, r.tenant_id, r.demo_role ?? null, r.linked_at)
      db.prepare(`DELETE FROM line_user_mappings WHERE user_id LIKE 'master_%'`).run()
    })()
  } catch (e) { console.error('⚠️ line_master_links migration error:', e) }

  // ==================== ออเดอร์ออนไลน์รายออเดอร์ (docs/contracts/online-orders.md) ====================
  // เก็บเฉพาะค่ามาสก์ในฐานหลัก (PII ดิบอยู่ใน pii.db แยกไฟล์) · ไม่ลงบัญชี ไม่ตัดสต็อก ยกเว้นรับคืนข้ามเดือน
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS online_orders (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        platform TEXT NOT NULL,
        shop_key TEXT NOT NULL,
        order_no TEXT NOT NULL,
        order_time TEXT,
        order_date TEXT NOT NULL,
        month TEXT NOT NULL,
        status_raw TEXT,
        status_group TEXT NOT NULL,
        province TEXT,
        district TEXT,
        postal_code TEXT,
        payment_method TEXT,
        shipping_option TEXT,
        tracking_no TEXT,
        buyer_name_masked TEXT,
        buyer_phone_masked TEXT,
        address_masked TEXT,
        first_seen_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        last_batch_id TEXT,
        UNIQUE(tenant_id, platform, shop_key, order_no)
      );
      CREATE INDEX IF NOT EXISTS idx_online_orders_date ON online_orders(tenant_id, order_date);
      CREATE INDEX IF NOT EXISTS idx_online_orders_geo ON online_orders(tenant_id, province, district);
      CREATE INDEX IF NOT EXISTS idx_online_orders_status ON online_orders(tenant_id, status_group);

      CREATE TABLE IF NOT EXISTS online_order_lines (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        order_id TEXT NOT NULL REFERENCES online_orders(id) ON DELETE CASCADE,
        line_no INTEGER NOT NULL,
        product_name TEXT NOT NULL,
        variant_name TEXT,
        qty REAL NOT NULL,
        qty_returned REAL NOT NULL DEFAULT 0,
        list_price REAL,
        net_price REAL NOT NULL,
        source_ref TEXT,
        UNIQUE(order_id, line_no)
      );
      CREATE INDEX IF NOT EXISTS idx_online_order_lines_prod ON online_order_lines(tenant_id, product_name, variant_name);
      CREATE INDEX IF NOT EXISTS idx_online_order_lines_ref ON online_order_lines(tenant_id, source_ref);

      CREATE TABLE IF NOT EXISTS online_import_batches (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        platform TEXT NOT NULL,
        shop_key TEXT NOT NULL,
        rows_received INTEGER NOT NULL DEFAULT 0,
        orders_inserted INTEGER NOT NULL DEFAULT 0,
        orders_updated INTEGER NOT NULL DEFAULT 0,
        lines_unlinked INTEGER NOT NULL DEFAULT 0,
        created_by TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_online_import_batches_tenant ON online_import_batches(tenant_id, created_at);

      CREATE TABLE IF NOT EXISTS online_return_events (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        platform TEXT NOT NULL,
        shop_key TEXT NOT NULL,
        order_no TEXT NOT NULL,
        order_month TEXT NOT NULL,
        product_name TEXT NOT NULL,
        variant_name TEXT,
        source_ref TEXT,
        qty_delta REAL NOT NULL,
        status TEXT NOT NULL DEFAULT 'PENDING',
        detected_at TEXT NOT NULL,
        resolved_at TEXT,
        resolved_by TEXT,
        stock_movement_id TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_online_return_events_status ON online_return_events(tenant_id, status);
    `)
    console.log('✅ Migration: online_orders / online_order_lines / online_import_batches / online_return_events ready')
  } catch (e) { console.error('⚠️ online_orders migration error:', e) }

  // รับคืนข้ามเดือนลงบัญชีต้นทุนกลับ (docs/contracts/online-orders.md ข้อ 6 — 2026-11-23)
  try {
    const cols = db.prepare(`PRAGMA table_info(online_return_events)`).all() as any[]
    if (cols.length > 0 && !cols.some((c: any) => c.name === 'journal_entry_id')) {
      db.exec(`ALTER TABLE online_return_events ADD COLUMN journal_entry_id TEXT`)
      console.log('✅ Migration: online_return_events.journal_entry_id added')
    }
  } catch (e) { console.error('⚠️ online_return_events.journal_entry_id migration error:', e) }

  // ── work_orders.product_id — ใบสั่งงานที่ไม่มี BOM ต้องรู้ว่าของที่ผลิตเข้าสต็อกตัวไหน ──
  try {
    const woCols = db.prepare(`PRAGMA table_info(work_orders)`).all() as any[]
    if (!woCols.some((c: any) => c.name === 'product_id')) {
      db.exec(`ALTER TABLE work_orders ADD COLUMN product_id TEXT`)
      console.log('✅ Migration: added product_id to work_orders')
    }
  } catch (e) { console.error('⚠️ work_orders product_id migration error:', e) }

  // ── HR Car Trips (LINE Staff Car Trips & Company Vehicles) ──
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS hr_vehicles (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        plate_no TEXT NOT NULL,
        label TEXT,
        is_active INTEGER NOT NULL DEFAULT 1,
        notes TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(tenant_id, plate_no)
      );
      CREATE INDEX IF NOT EXISTS idx_hr_vehicles_tenant ON hr_vehicles(tenant_id, is_active);

      CREATE TABLE IF NOT EXISTS hr_trip_consents (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        employee_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        consent_version TEXT NOT NULL,
        accepted_at TEXT NOT NULL,
        UNIQUE(tenant_id, employee_id, consent_version)
      );
      CREATE INDEX IF NOT EXISTS idx_hr_trip_consents_emp ON hr_trip_consents(tenant_id, employee_id);

      CREATE TABLE IF NOT EXISTS hr_car_trips (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        employee_id TEXT NOT NULL,
        vehicle_id TEXT NULL,
        car_type TEXT NOT NULL CHECK (car_type IN ('COMPANY', 'PRIVATE')),
        plate_no TEXT NOT NULL,
        vehicle_label TEXT,
        purpose TEXT,
        status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN', 'COMPLETED', 'INCOMPLETE')),
        started_at TEXT NOT NULL,
        start_odometer REAL NOT NULL,
        start_lat REAL NOT NULL,
        start_lng REAL NOT NULL,
        start_accuracy_m REAL,
        prev_vehicle_end_odometer REAL,
        ended_at TEXT,
        end_odometer REAL,
        end_lat REAL,
        end_lng REAL,
        end_accuracy_m REAL,
        odometer_km REAL,
        duration_sec INTEGER,
        map_distance_m INTEGER,
        map_distance_km REAL,
        map_duration_sec INTEGER,
        route_status TEXT NOT NULL DEFAULT 'NONE' CHECK (route_status IN ('NONE', 'PENDING', 'OK', 'FAILED', 'UNAVAILABLE', 'SKIPPED')),
        route_error TEXT,
        route_fetched_at TEXT,
        flags_json TEXT NOT NULL DEFAULT '[]',
        close_reason TEXT,
        auto_closed_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS uq_hr_car_trips_open_emp
        ON hr_car_trips(tenant_id, employee_id) WHERE status = 'OPEN';
      CREATE INDEX IF NOT EXISTS idx_hr_car_trips_tenant_started
        ON hr_car_trips(tenant_id, started_at DESC);
      CREATE INDEX IF NOT EXISTS idx_hr_car_trips_emp
        ON hr_car_trips(tenant_id, employee_id, started_at DESC);
      CREATE INDEX IF NOT EXISTS idx_hr_car_trips_vehicle
        ON hr_car_trips(tenant_id, vehicle_id, status, ended_at DESC);

      CREATE TABLE IF NOT EXISTS hr_car_trip_stops (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        trip_id TEXT NOT NULL REFERENCES hr_car_trips(id),
        seq INTEGER NOT NULL,
        lat REAL NOT NULL,
        lng REAL NOT NULL,
        accuracy_m REAL,
        note TEXT,
        recorded_at TEXT NOT NULL,
        UNIQUE(trip_id, seq)
      );
      CREATE INDEX IF NOT EXISTS idx_hr_car_trip_stops_trip ON hr_car_trip_stops(tenant_id, trip_id, seq);
    `)
    console.log('✅ Migration: hr_vehicles / hr_trip_consents / hr_car_trips / hr_car_trip_stops ready')
  } catch (e) { console.error('⚠️ HR Car Trips migration error:', e) }

  // ── Work Order Lots (แบ่งบันทึกรับผลผลิต/ตัดวัตถุดิบทีละล็อต) ──
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS work_order_lots (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        work_order_id TEXT NOT NULL,
        lot_number TEXT NOT NULL,
        good_qty REAL NOT NULL DEFAULT 0,
        scrap_qty REAL NOT NULL DEFAULT 0,
        material_cost REAL NOT NULL DEFAULT 0,
        unit_cost REAL NOT NULL DEFAULT 0,
        notes TEXT DEFAULT '',
        recorded_by TEXT DEFAULT '',
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (work_order_id) REFERENCES work_orders(id) ON DELETE CASCADE,
        UNIQUE(tenant_id, work_order_id, lot_number)
      );
      CREATE INDEX IF NOT EXISTS idx_wo_lots_wo ON work_order_lots(tenant_id, work_order_id);
    `)
    console.log('✅ Migration: work_order_lots ready')
  } catch (e) { console.error('⚠️ work_order_lots migration error:', e) }

  // วันครบกำหนดชำระบน QT/SO และติดตามบิลใน activity_logs
  ;[
    'ALTER TABLE quotations ADD COLUMN due_date TEXT',
    'ALTER TABLE sales_orders ADD COLUMN due_date TEXT',
    'ALTER TABLE sales_orders ADD COLUMN customer_po_number TEXT',
    'ALTER TABLE activity_logs ADD COLUMN doc_type TEXT',
    'ALTER TABLE activity_logs ADD COLUMN doc_id TEXT',
    'ALTER TABLE activity_logs ADD COLUMN next_follow_date TEXT',
    'CREATE INDEX IF NOT EXISTS idx_activity_doc ON activity_logs(tenant_id, doc_type, doc_id)',
  ].forEach(sql => { try { db.exec(sql) } catch { /* คอลัมน์มีอยู่แล้ว */ } })

  // ── รับซื้อคืนสินค้าจากลูกค้า + เครดิตลูกค้า + ใบหักกลบลบหนี้ + เหตุผลใบลดหนี้ตามกฎหมาย ──
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS customer_buybacks (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        bb_number TEXT NOT NULL,
        customer_id TEXT NOT NULL,
        buyback_date TEXT NOT NULL,
        seller_vat INTEGER DEFAULT 0,
        tax_invoice_number TEXT,
        tax_invoice_date TEXT,
        subtotal REAL DEFAULT 0,
        tax_rate REAL DEFAULT 0,
        tax_amount REAL DEFAULT 0,
        total_amount REAL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'POSTED',
        approved_by TEXT,
        seller_id_doc TEXT,
        notes TEXT,
        created_by TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(tenant_id, bb_number)
      );
      CREATE INDEX IF NOT EXISTS idx_customer_buybacks_cust ON customer_buybacks(tenant_id, customer_id);

      CREATE TABLE IF NOT EXISTS customer_buyback_items (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        buyback_id TEXT NOT NULL,
        stock_item_id TEXT NOT NULL,
        product_name TEXT,
        quantity REAL DEFAULT 0,
        unit TEXT,
        unit_price REAL DEFAULT 0,
        total_price REAL DEFAULT 0,
        condition TEXT NOT NULL DEFAULT 'GOOD',
        base_qty REAL DEFAULT 0,
        cost_value REAL DEFAULT 0,
        FOREIGN KEY (buyback_id) REFERENCES customer_buybacks(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_customer_buyback_items_bb ON customer_buyback_items(tenant_id, buyback_id);
      CREATE INDEX IF NOT EXISTS idx_customer_buyback_items_stock ON customer_buyback_items(tenant_id, stock_item_id);

      CREATE TABLE IF NOT EXISTS customer_credits (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        customer_id TEXT NOT NULL,
        source_type TEXT NOT NULL,
        source_id TEXT NOT NULL,
        source_number TEXT,
        amount REAL DEFAULT 0,
        balance REAL DEFAULT 0,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(tenant_id, source_type, source_id)
      );
      CREATE INDEX IF NOT EXISTS idx_customer_credits_cust ON customer_credits(tenant_id, customer_id);

      CREATE TABLE IF NOT EXISTS customer_offsets (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        offset_number TEXT NOT NULL,
        customer_id TEXT NOT NULL,
        offset_date TEXT NOT NULL,
        credit_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        total_amount REAL DEFAULT 0,
        payment_method TEXT,
        bank_account_id TEXT,
        status TEXT NOT NULL DEFAULT 'POSTED',
        notes TEXT,
        created_by TEXT,
        cancelled_reason TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
        UNIQUE(tenant_id, offset_number)
      );
      CREATE INDEX IF NOT EXISTS idx_customer_offsets_cust ON customer_offsets(tenant_id, customer_id);
      CREATE INDEX IF NOT EXISTS idx_customer_offsets_credit ON customer_offsets(tenant_id, credit_id);

      CREATE TABLE IF NOT EXISTS customer_offset_lines (
        id TEXT PRIMARY KEY,
        tenant_id TEXT NOT NULL,
        offset_id TEXT NOT NULL,
        invoice_id TEXT NOT NULL,
        amount REAL DEFAULT 0,
        FOREIGN KEY (offset_id) REFERENCES customer_offsets(id) ON DELETE CASCADE
      );
      CREATE INDEX IF NOT EXISTS idx_customer_offset_lines_offset ON customer_offset_lines(tenant_id, offset_id);
      CREATE INDEX IF NOT EXISTS idx_customer_offset_lines_inv ON customer_offset_lines(tenant_id, invoice_id);
    `)
    try { db.exec('ALTER TABLE credit_notes ADD COLUMN reason_code TEXT') } catch { /* คอลัมน์มีอยู่แล้ว */ }
  } catch (e) { console.error('⚠️ customer_buybacks/customer_credits migration error:', e) }
}

/** ข้อความจาก trigger ห้ามลงบัญชีหัว — routes ใช้จับเป็น 400 (ห้ามมี ' เพราะฝังใน SQL literal) */
export const HEADER_ACCOUNT_ERROR =
  'ลงบัญชีหัวไม่ได้: บัญชีที่เลือกมีบัญชีย่อยอยู่ (เช่น 1102 เงินฝากธนาคาร มีบัญชีของแต่ละธนาคารอยู่ข้างใต้) กรุณาเลือกบัญชีย่อยแทน · บัญชีหัวรับได้เฉพาะรายการที่ย้ายยอดเดิมออกจากบัญชีหัว'

/**
 * สร้าง purchase_orders ใหม่ให้ supplier_id เป็น NULL ได้ (PO ร่างจาก AI ยังไม่รู้ผู้ขาย) — ทำเฉพาะตอนยังเป็น NOT NULL
 * ทั้งก้อนอยู่ในทรานแซกชันเดียว พังกลางทาง = rollback ตารางเดิมไม่หาย · PRAGMA foreign_keys ต้องตั้งนอกทรานแซกชัน
 * (ข้างในเป็น no-op) · DROP TABLE ทิ้ง index ไปด้วย ต้องสร้างคืนให้ตรง schema.ts
 * คืน true = rebuild แล้ว
 */
export function makePoSupplierNullable(db: any): boolean {
  const poSQL = db.prepare(`SELECT sql FROM sqlite_master WHERE type='table' AND name='purchase_orders'`).get() as any
  if (!poSQL?.sql || !/supplier_id\s+TEXT\s+NOT\s+NULL/i.test(poSQL.sql)) return false
  const cols = db.prepare(`PRAGMA table_info(purchase_orders)`).all() as any[]
  // พกคอลัมน์ที่เพิ่มด้วย ALTER มาก่อนหน้านี้ไปด้วยทุกตัว — เดิมพกแค่ linked_pr_id
  // DB ใหม่เลยเสีย approved_at / payment_method / is_paid ฯลฯ ที่ migration schema drift
  // เพิ่งเพิ่ม (สร้าง PO ครั้งแรกพัง "no column named payment_method" จนกว่าจะรีสตาร์ตรอบสอง)
  const baseCols = ['id', 'tenant_id', 'po_number', 'supplier_id', 'status', 'order_date', 'expected_date', 'received_date', 'subtotal', 'tax_rate', 'tax_amount', 'total_amount', 'notes', 'created_by', 'approved_by', 'created_at', 'updated_at']
  const extraCols = cols.filter((c: any) => !baseCols.includes(c.name))
  const allColsCsv = [...baseCols, ...extraCols.map((c: any) => c.name)].join(', ')
  const extraColDefs = extraCols
    .map((c: any) => `${c.name} ${c.type || ''}${c.dflt_value != null ? ` DEFAULT ${c.dflt_value}` : ''},`)
    .join(' ')
  const rebuild = db.transaction(() => {
    db.exec(`
      DROP TABLE IF EXISTS purchase_orders_new;
      CREATE TABLE purchase_orders_new (
        id TEXT PRIMARY KEY,
        tenant_id TEXT,
        po_number TEXT NOT NULL,
        supplier_id TEXT,
        status TEXT DEFAULT 'DRAFT',
        order_date TEXT DEFAULT CURRENT_TIMESTAMP,
        expected_date TEXT,
        received_date TEXT,
        subtotal REAL DEFAULT 0,
        tax_rate REAL DEFAULT 0,
        tax_amount REAL DEFAULT 0,
        total_amount REAL DEFAULT 0,
        notes TEXT,
        created_by TEXT,
        approved_by TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
        ${extraColDefs}
        FOREIGN KEY (supplier_id) REFERENCES suppliers(id),
        UNIQUE(tenant_id, po_number)
      );
      INSERT OR IGNORE INTO purchase_orders_new (${allColsCsv})
        SELECT ${allColsCsv} FROM purchase_orders;
      DROP TABLE purchase_orders;
      ALTER TABLE purchase_orders_new RENAME TO purchase_orders;
      CREATE INDEX IF NOT EXISTS idx_po_supplier ON purchase_orders(supplier_id);
      CREATE INDEX IF NOT EXISTS idx_po_status ON purchase_orders(status);
    `)
  })
  db.pragma('foreign_keys = OFF')
  try {
    rebuild()
  } finally {
    db.pragma('foreign_keys = ON')
  }
  return true
}

/**
 * Rebuild credit_notes so invoice_id is nullable and advance_receipt_id / sales_order_id /
 * settlement_choice exist with CHECK (invoice_id IS NOT NULL OR advance_receipt_id IS NOT NULL).
 * Idempotent: returns immediately once the columns and constraint are already in place.
 */
export function rebuildCreditNotesForAdvanceReceipts(db: any = defaultDb): void {
  const cols = db.prepare(`PRAGMA table_info(credit_notes)`).all() as any[]
  if (cols.length === 0) return
  const tableRow = db.prepare(`SELECT sql FROM sqlite_master WHERE type='table' AND name='credit_notes'`).get() as any
  const curSql = String(tableRow?.sql || '')

  const invoiceIdNotNull = cols.find((c: any) => c.name === 'invoice_id')?.notnull === 1
  const hasAdvanceReceiptId = cols.some((c: any) => c.name === 'advance_receipt_id')
  const hasSalesOrderId = cols.some((c: any) => c.name === 'sales_order_id')
  const hasSettlementChoice = cols.some((c: any) => c.name === 'settlement_choice')
  const hasEitherCheck = /invoice_id\s+IS\s+NOT\s+NULL\s+OR\s+advance_receipt_id\s+IS\s+NOT\s+NULL/i.test(curSql)

  if (!invoiceIdNotNull && hasAdvanceReceiptId && hasSalesOrderId && hasSettlementChoice && hasEitherCheck) {
    return
  }

  const baseCols = [
    'id', 'tenant_id', 'cn_number', 'invoice_id', 'advance_receipt_id', 'sales_order_id', 'settlement_choice',
    'customer_id', 'credit_date', 'reason', 'reason_code', 'subtotal', 'tax_rate', 'tax_amount', 'total_amount',
    'balance_applied', 'status', 'notes', 'created_by', 'created_at', 'updated_at',
  ]
  const extraCols = cols.filter((c: any) => !baseCols.includes(c.name))
  const extraColDefs = extraCols
    .map((c: any) => `${c.name} ${c.type || ''}${c.notnull ? ' NOT NULL' : ''}${c.dflt_value != null ? ` DEFAULT ${c.dflt_value}` : ''},`)
    .join('\n        ')
  const copyColsCsv = cols.map((c: any) => c.name).join(', ')
  const existingIndexes = (db.prepare(
    `SELECT sql FROM sqlite_master WHERE type='index' AND tbl_name='credit_notes' AND sql IS NOT NULL`
  ).all() as any[]).map((r: any) => r.sql as string)

  const prevFk = db.pragma('foreign_keys', { simple: true })
  const rebuild = db.transaction(() => {
    db.exec(`
      DROP TABLE IF EXISTS credit_notes_new;
      CREATE TABLE credit_notes_new (
        id TEXT PRIMARY KEY,
        tenant_id TEXT,
        cn_number TEXT NOT NULL,
        invoice_id TEXT,
        advance_receipt_id TEXT,
        sales_order_id TEXT,
        settlement_choice TEXT CHECK (settlement_choice IS NULL OR settlement_choice IN ('AR_OFFSET', 'CUSTOMER_CREDIT', 'REFUND')),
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
        ${extraColDefs}
        FOREIGN KEY (invoice_id) REFERENCES invoices(id),
        FOREIGN KEY (advance_receipt_id) REFERENCES advance_receipts(id),
        FOREIGN KEY (customer_id) REFERENCES customers(id),
        UNIQUE(tenant_id, cn_number),
        CHECK (invoice_id IS NOT NULL OR advance_receipt_id IS NOT NULL)
      );
      INSERT INTO credit_notes_new (${copyColsCsv})
        SELECT ${copyColsCsv} FROM credit_notes;
      DROP TABLE credit_notes;
      ALTER TABLE credit_notes_new RENAME TO credit_notes;
    `)
    for (const idxSql of existingIndexes) {
      const safeSql = idxSql.replace(/^CREATE\s+(UNIQUE\s+)?INDEX\s+(?!IF\s+NOT\s+EXISTS)/i, 'CREATE $1INDEX IF NOT EXISTS ')
      db.exec(safeSql)
    }
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_credit_notes_invoice ON credit_notes(invoice_id);
      CREATE INDEX IF NOT EXISTS idx_credit_notes_advance ON credit_notes(advance_receipt_id);
    `)
  })

  db.pragma('foreign_keys = OFF')
  try {
    rebuild()
  } finally {
    db.pragma(`foreign_keys = ${prevFk ? 'ON' : 'OFF'}`)
  }
}

/**
 * Widen payment_attachments.ref_type CHECK constraint to include ADVANCE_RECEIPT while
 * preserving every existing ref_type, row, column, and index. Idempotent.
 */
export function rebuildPaymentAttachmentsForAdvanceReceipts(db: any = defaultDb): void {
  const cur = String((db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='payment_attachments'").get() as any)?.sql || '')
  if (!cur || cur.includes('ADVANCE_RECEIPT')) return

  const cols = (db.prepare('PRAGMA table_info(payment_attachments)').all() as any[]).map((c: any) => c.name).join(', ')
  const match = /CHECK\s*\(\s*ref_type\s+IN\s*\(([^)]*)\)\s*\)/i.exec(cur)
  const existingTypes = match
    ? Array.from(match[1].matchAll(/'([^']+)'/g)).map(m => m[1])
    : [
        'RECEIPT', 'SUPPLIER_PAYMENT', 'POS_PAYMENT', 'INVOICE',
        'PURCHASE_REQUEST', 'PURCHASE_ORDER', 'GOODS_RECEIPT', 'PURCHASE_INVOICE',
        'STOCK_ADJUSTMENT', 'JOURNAL_ENTRY', 'TAX_PERIOD', 'TRAINING_RECORD',
        'ASSET_LOAN', 'EMPLOYEE_DOCUMENT', 'DISCIPLINARY_RECORD',
      ]
  const merged = Array.from(new Set([
    ...existingTypes,
    'RECEIPT', 'AP_PAYMENT', 'INVOICE', 'BILL', 'POS_SALE', 'ADVANCE_RECEIPT',
  ]))
  const checkClause = `CHECK(ref_type IN (${merged.map(t => `'${t}'`).join(',')}))`
  const ddl = cur
    .replace(/CREATE TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?"?payment_attachments"?/i, 'CREATE TABLE payment_attachments_new')
    .replace(/CHECK\s*\(\s*ref_type\s+IN\s*\([^)]*\)\s*\)/i, checkClause)
  const idx = (db.prepare(
    "SELECT sql FROM sqlite_master WHERE type='index' AND tbl_name='payment_attachments' AND sql IS NOT NULL"
  ).all() as any[]).map((r: any) => r.sql as string)

  const prevFk = db.pragma('foreign_keys', { simple: true })
  const rebuild = db.transaction(() => {
    db.exec('DROP TABLE IF EXISTS payment_attachments_new')
    db.exec(ddl)
    db.exec(`INSERT INTO payment_attachments_new (${cols}) SELECT ${cols} FROM payment_attachments`)
    db.exec('DROP TABLE payment_attachments')
    db.exec('ALTER TABLE payment_attachments_new RENAME TO payment_attachments')
    for (const sql of idx) {
      const safeSql = sql.replace(/^CREATE\s+(UNIQUE\s+)?INDEX\s+(?!IF\s+NOT\s+EXISTS)/i, 'CREATE $1INDEX IF NOT EXISTS ')
      db.exec(safeSql)
    }
  })

  db.pragma('foreign_keys = OFF')
  try {
    rebuild()
  } finally {
    db.pragma(`foreign_keys = ${prevFk ? 'ON' : 'OFF'}`)
  }
}

/**
 * One-time Sales Phase 2 legacy backfill (Section 7.1), guarded by _migrations
 * key 'sales_phase2_legacy_backfill_v1'.
 */
export function backfillSalesPhase2LegacyRows(db: any = defaultDb): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS _migrations (
      key TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `)
  const alreadyApplied = db.prepare(
    `SELECT 1 FROM _migrations WHERE key = 'sales_phase2_legacy_backfill_v1'`
  ).get()
  if (alreadyApplied) return

  db.transaction(() => {
    // 1. Mark legacy_stock_deducted = 1 on every SO that the OLD rule treated as deducted:
    //    any SO already in a post-confirm status at deploy time (old STOCK_DEDUCTED_STATUSES),
    //    plus any SO with a net SO OUT movement. Status alone matters: Testshop had 63 open
    //    SOs with stock lines but no movements (seeded) — reserving/deducting them on DO confirm
    //    would invent stock moves the old flow never expected. Under-deducting legacy rows
    //    is the safe side; double-deducting is not.
    db.exec(`
      UPDATE sales_orders
      SET legacy_stock_deducted = 1
      WHERE status IN ('CONFIRMED', 'PROCESSING', 'READY', 'DELIVERED', 'PARTIAL', 'COMPLETED')
         OR COALESCE((
        SELECT SUM(CASE WHEN sm.type = 'OUT' THEN sm.quantity WHEN sm.type = 'RETURN' THEN -sm.quantity ELSE 0 END)
        FROM stock_movements sm
        WHERE COALESCE(sm.tenant_id, '') = COALESCE(sales_orders.tenant_id, '')
          AND sm.type IN ('OUT', 'RETURN')
          AND (sm.reference = 'SO: ' || sales_orders.so_number OR sm.reference = sales_orders.so_number)
      ), 0) > 0.0001;

      UPDATE sales_order_items
      SET reserved_qty = 0
      WHERE sales_order_id IN (
        SELECT id FROM sales_orders
        WHERE legacy_stock_deducted = 1
           OR status NOT IN ('CONFIRMED', 'PROCESSING', 'READY', 'PARTIAL')
      );
    `)

    // 3. Backfill sales_order_items.invoiced_qty & invoices.gross_tax_amount
    db.exec(`
      UPDATE sales_order_items
      SET invoiced_qty = COALESCE(quantity, 0)
      WHERE EXISTS (
        SELECT 1 FROM invoices inv
        WHERE inv.sales_order_id = sales_order_items.sales_order_id
          AND inv.delivery_order_id IS NULL
          AND inv.status != 'CANCELLED'
      );

      UPDATE invoices
      SET gross_tax_amount = COALESCE(tax_amount, 0)
      WHERE gross_tax_amount IS NULL;
    `)

    // 4. Backfill delivery_order_items.sales_order_item_id & pricing snapshot
    const doiCols = (db.prepare(`PRAGMA table_info(delivery_order_items)`).all() as any[]).map((c: any) => c.name)
    const hasDoiStockItem = doiCols.includes('stock_item_id')
    const hasDoiProductName = doiCols.includes('product_name')
    const unlinkedDoi = db.prepare(`
      SELECT doi.id, doi.product_id${hasDoiStockItem ? ', doi.stock_item_id' : ''}${hasDoiProductName ? ', doi.product_name' : ''},
             d.sales_order_id
      FROM delivery_order_items doi
      JOIN delivery_orders d ON d.id = doi.delivery_order_id
      WHERE doi.sales_order_item_id IS NULL OR doi.sales_order_item_id = ''
    `).all() as any[]
    const setDoiSoItem = db.prepare(`UPDATE delivery_order_items SET sales_order_item_id = ? WHERE id = ?`)
    for (const row of unlinkedDoi) {
      const soLines = db.prepare(
        `SELECT id, stock_item_id, product_id, product_name FROM sales_order_items WHERE sales_order_id = ?`
      ).all(row.sales_order_id) as any[]
      const stockKey = row.stock_item_id || row.product_id || null
      const nameKey = String(row.product_name || '').trim().toLowerCase()
      const matched =
        (stockKey && soLines.find(l => l.stock_item_id === stockKey || l.product_id === stockKey)) ||
        (nameKey && soLines.find(l => String(l.product_name || '').trim().toLowerCase() === nameKey)) ||
        (soLines.length === 1 ? soLines[0] : null)
      if (matched) setDoiSoItem.run(matched.id, row.id)
    }

    db.exec(`
      UPDATE delivery_order_items
      SET unit_price = COALESCE((SELECT soi.unit_price FROM sales_order_items soi WHERE soi.id = delivery_order_items.sales_order_item_id), 0),
          discount_percent = COALESCE((SELECT soi.discount_percent FROM sales_order_items soi WHERE soi.id = delivery_order_items.sales_order_item_id), 0)
      WHERE sales_order_item_id IS NOT NULL AND COALESCE(unit_price, 0) = 0;

      INSERT INTO _migrations (key, applied_at) VALUES ('sales_phase2_legacy_backfill_v1', datetime('now'));
    `)
  })()
}
