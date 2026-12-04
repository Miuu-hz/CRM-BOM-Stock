import { describe, it, expect } from 'vitest'
// อ่านซอร์สเป็นข้อความด้วย ?raw — Sales.tsx 4,400+ บรรทัดผูกกับ api/auth/i18n เต็มไปหมด
// render ทั้งหน้าในเทสต์แพงเกินคุ้ม บั๊กชุดนี้ (สถานะ PARTIAL ทางตัน, filter sellable) อ่านจากซอร์สจับได้ตรงกว่า
// แบบแผนเดียวกับ src/pages/Stock.guards.test.ts และ Purchase.guards.test.ts
import SalesSource from './Sales.tsx?raw'
import SalesServiceSource from '../services/sales.service.ts?raw'

const SRC: string = SalesSource
const slice = (from: string, to: string) => {
  const a = SRC.indexOf(from), b = SRC.indexOf(to, a < 0 ? 0 : a)
  // หมุดหาย = ขอบเขตผิด ต้องล้มเสียงดัง ไม่ใช่เงียบแล้วตัดไปจนจบไฟล์ (เหมือน Stock.guards.test.ts)
  if (a < 0) throw new Error('หาหมุดหัวไม่เจอ: ' + from)
  if (b < 0) throw new Error('หาหมุดท้ายไม่เจอ: ' + to)
  return SRC.slice(a, b)
}

describe('Sales.tsx — SO status PARTIAL ต้องไม่เป็นทางตัน (Sales audit 2026-10-04)', () => {
  it('soNextStatus (ปุ่มเดินสถานะในแถว/การ์ด) ต้องมีทางออกจาก PARTIAL', () => {
    const block = slice('const soNextStatus', '\n    }')
    expect(block).toMatch(/PARTIAL:\s*\{\s*status:\s*'DELIVERED'/)
  })

  it('โมดัลรายละเอียด SO: PARTIAL ต้องมีทางออก — SO ใหม่ออก DO ส่วนที่เหลือ, SO เก่า (legacy) เดินสถานะ DELIVERED เองได้', () => {
    // Sales Phase 2: สถานะส่งของขับด้วยการยืนยัน DO เท่านั้น — ปุ่มเดินสถานะมือเหลือไว้ให้ SO legacy
    expect(SRC).toMatch(/if \(legacySO\) \{ nextStatus\.READY = 'DELIVERED'; nextStatus\.PARTIAL = 'DELIVERED' \}/)
    expect(SRC).toMatch(/const nextLabel: Record<string, string> = \{[^}]*PARTIAL:/)
    expect(SRC).toMatch(/const canCreateDO = [^\n]*'PARTIAL'[^\n]*remainingToDeliver > 0/)
  })

  it('ปุ่ม "สร้างใบแจ้งหนี้" ต้องเปิดให้ SO สถานะ PARTIAL ด้วย ไม่ใช่แค่ READY/DELIVERED', () => {
    // 4 จุด: แถวตาราง + การ์ด (OrdersContent) + ปุ่มในโมดัลรายละเอียด SO
    const matches = SRC.match(/\[('CONFIRMED',\s*'PROCESSING',\s*'READY',\s*'PARTIAL',\s*'DELIVERED',\s*'COMPLETED')\]\.includes/g) || []
    expect(matches.length).toBeGreaterThanOrEqual(3)
  })
})

describe('Sales.tsx — ปุ่ม "ออกใบส่งของ" ในโมดัลรายละเอียด SO', () => {
  it('ออก DO ได้หลายใบต่อ SO (ส่งบางส่วน) — เสนอปุ่มเฉพาะเมื่อยังมีของค้างส่ง ผ่านโมดัล CreateOrConfirmDOModal', () => {
    expect(SRC).toContain('<CreateOrConfirmDOModal mode="create"')
    expect(SRC).toMatch(/const remainingToDeliver = /)
    expect(SRC).toMatch(/\{canCreateDO && \(/)
  })
})

describe('Sales.tsx — ราคา × หน่วย ในตัวแก้ไขรายการสินค้า (shared: QT/SO)', () => {
  const EDITOR = slice('function LineItemsEditor', '// ─── Shared: Totals Summary')

  it('เลือกสินค้าแล้วรีไพรซ์ด้วย factor จาก backend (endpoint เดียวกับ BOMModal ใช้)', () => {
    expect(EDITOR).toContain('/materials/unit-conversions/convert')
    expect(EDITOR).toContain('repriceRow')
  })

  it('พิมพ์ราคาเองต้องตั้ง priceEdited กันการเปลี่ยนหน่วยทับราคา', () => {
    expect(EDITOR).toContain('priceEdited: true')
    expect(EDITOR).toMatch(/!item\.priceEdited/)
  })
})

describe('sales.service.ts — ตัวเลือกสินค้าในหน้าขาย ต้องขอเฉพาะของที่ขายได้ (sellable=1)', () => {
  it('getProducts ต้องเรียก /stock?...sellable=1 ไม่ใช่ is_pos_enabled=false เดิม', () => {
    expect(SalesServiceSource).toContain('sellable=1')
    expect(SalesServiceSource).not.toContain('is_pos_enabled=false')
  })
})
