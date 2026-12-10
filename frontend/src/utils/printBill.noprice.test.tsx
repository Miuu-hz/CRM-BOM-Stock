import { describe, it, expect } from 'vitest'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import UnifiedBillTemplate from '../components/bill/UnifiedBillTemplate'
import { BILL_CONFIGS } from '../components/bill/BillContext'
import { toBillData } from './printBill'

// ใบส่งของ/ใบรับสินค้าอยู่ในมือคนขับขนส่งภายนอก — ห้ามมีราคา/ยอดเงิน
const items = [{ id: 'i1', product_name: 'หมอนหนุน', quantity: 12, unit: 'pcs', unit_price: 3456.78, total_price: 41481.36, vat_amount: 241.97 }]
const render = (type: 'do' | 'gr' | 'po', bill: keyof typeof BILL_CONFIGS, size: 'A4' | 'THERMAL') =>
  renderToStaticMarkup(createElement(UnifiedBillTemplate as any, {
    config: BILL_CONFIGS[bill], size, showPrintButton: false,
    data: toBillData(type, { do_number: 'DO-1', gr_number: 'GR-1', po_number: 'PO-1', items, total_amount: 41723.33, tax_amount: 241.97 }),
  }))

describe('ใบส่งของ / ใบรับสินค้า ไม่พิมพ์ราคา', () => {
  for (const [type, bill] of [['do', 'DELIVERY'], ['gr', 'GOODS_RECEIPT']] as const) {
    for (const size of ['A4', 'THERMAL'] as const) {
      it(`${bill} ${size}: มีสินค้า/จำนวน ไม่มีราคา/ยอดเงิน`, () => {
        const html = render(type, bill, size)
        expect(html).toContain('หมอนหนุน')
        expect(html).toContain('12')
        for (const t of ['3,456.78', '41,481.36', '41,723.33', 'ราคา/หน่วย', 'จำนวนเงินทั้งสิ้น', 'รวมทั้งสิ้น', 'บาทถ้วน']) expect(html).not.toContain(t)
      })
    }
  }

  it('ใบสั่งซื้อยังพิมพ์ราคาเหมือนเดิม', () => {
    const html = render('po', 'PURCHASE', 'A4')
    expect(html).toContain('3,456.78')
    expect(html).toContain('ราคา/หน่วย')
  })
})
