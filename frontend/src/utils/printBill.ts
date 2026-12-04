// ============================================================
// ตัวสั่งพิมพ์เอกสารกลาง — แทนที่ salesPrint.ts + purchasePrint.ts
//
// ของเดิมเขียน template แยกกัน 17 ฟังก์ชันใน 2 ไฟล์ (1,492 บรรทัด) + CSS ก๊อป 2 ชุด
// แก้อะไรทีต้องไล่แก้ทุกใบ ซึ่งเป็นเหตุผลที่เลขภาษีผู้ซื้อไม่เคยถูกใส่ในใบกำกับภาษีเลย
//
// ตัวนี้แปลงข้อมูลดิบจาก API ให้เป็น BillData แล้วเรนเดอร์ <UnifiedBillTemplate/>
// เป็น HTML string ด้วย renderToStaticMarkup — คงลายเซ็นแบบสั่งพิมพ์ไว้เหมือนเดิม
// หน้า Sales/Purchase/Cashier จึงเปลี่ยนแค่ import
// ============================================================

import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import UnifiedBillTemplate from '../components/bill/UnifiedBillTemplate'
import type { BillBranding, BillDocumentSettings } from '../components/bill/UnifiedBillTemplate'
import { BILL_CONFIGS } from '../components/bill/BillContext'
import type { BillType, BillData, BillItem, BillParty } from '../components/bill/BillContext'
import api from '../services/api'
import { getCachedCompanySettings } from '../services/companySettings.service'
import { cnReasonLabel } from '../services/sales.service'
import { paginateBill } from './billPaginate'

export type PrintDocType =
  | 'qt' | 'so' | 'inv' | 'rc' | 'cn' | 'bb' | 'of'
  | 'pr' | 'po' | 'gr' | 'pi' | 'payment' | 'return'
  | 'pos' | 'wo' | 'do' | 'adv'
export type PrintFormat = 'a4' | 'a5' | 'thermal'

// ── ตารางเดียวคุมทุกชนิดเอกสาร แทนการเขียน template แยกกันทีละใบ ──────────
interface DocSpec {
  bill: BillType
  /** ชื่อฟิลด์ที่อาจเก็บเลขที่เอกสาร เรียงตามลำดับที่จะลอง */
  number: string[]
  date: string[]
  /** เอกสารอ้างอิง (ใบเสนอราคาที่มาจาก, PO ที่มาจาก ฯลฯ) */
  ref?: string[]
  /** วันครบกำหนด/วันหมดอายุ/วันส่ง */
  due?: string[]
  /** คู่ค้าอยู่ฝั่งไหน — sales ใช้ customer_*, purchase ใช้ supplier_* */
  party: 'customer' | 'supplier' | 'none'
}

const DOCS: Record<PrintDocType, DocSpec> = {
  qt:      { bill: 'QUOTATION',        number: ['quotation_number'], date: ['quotation_date'], due: ['expiry_date'], party: 'customer' },
  so:      { bill: 'SALE',             number: ['so_number'],        date: ['order_date'],     ref: ['quotation_number'], due: ['delivery_date'], party: 'customer' },
  do:      { bill: 'DELIVERY',         number: ['do_number'],        date: ['delivery_date'],  ref: ['so_number'],        party: 'customer' },
  inv:     { bill: 'INVOICE',          number: ['invoice_number'],   date: ['invoice_date'],   ref: ['so_number'],        due: ['due_date'],      party: 'customer' },
  rc:      { bill: 'RECEIPT',          number: ['receipt_number'],   date: ['receipt_date'],   ref: ['invoice_number', 'so_number'], party: 'customer' },
  cn:      { bill: 'CREDIT_NOTE',      number: ['cn_number'],        date: ['credit_date'],    ref: ['invoice_number'],   party: 'customer' },
  bb:      { bill: 'CUSTOMER_BUYBACK', number: ['bb_number'],        date: ['buyback_date'],   ref: ['tax_invoice_number'], party: 'customer' },
  of:      { bill: 'CUSTOMER_OFFSET',  number: ['offset_number'],    date: ['offset_date'],    ref: ['source_number', 'credit_source_number'], party: 'customer' },
  pr:      { bill: 'PURCHASE_REQUEST', number: ['pr_number'],        date: ['request_date'],   due: ['required_date'],    party: 'none' },
  po:      { bill: 'PURCHASE',         number: ['po_number'],        date: ['order_date'],     ref: ['linked_pr_number'], due: ['expected_date'], party: 'supplier' },
  gr:      { bill: 'GOODS_RECEIPT',    number: ['gr_number'],        date: ['receipt_date'],   ref: ['po_number'],        party: 'supplier' },
  pi:      { bill: 'PURCHASE_INVOICE', number: ['pi_number'],        date: ['invoice_date'],   ref: ['po_number', 'gr_number'], due: ['due_date'], party: 'supplier' },
  payment: { bill: 'PAYMENT',          number: ['payment_number'],   date: ['payment_date'],   ref: ['pi_number', 'supplier_invoice_number'], party: 'supplier' },
  return:  { bill: 'PURCHASE_RETURN',  number: ['return_number', 'rt_number', 'pr_number', 'po_number'], date: ['return_date'], ref: ['po_number', 'pr_number'], party: 'supplier' },
  pos:     { bill: 'RECEIPT',          number: ['bill_number'],      date: ['closed_at', 'created_at'], party: 'customer' },
  // ใบรับเงินล่วงหน้า/ใบกำกับภาษี (มัดจำ) — ใช้แบบ TAX_INVOICE_RECEIPT แล้วเปลี่ยนหัวเอกสารตอนพิมพ์ (resolveBillType/renderAndPrint)
  adv:     { bill: 'TAX_INVOICE_RECEIPT', number: ['advance_number'], date: ['receipt_date'], ref: ['so_number'], party: 'customer' },
  wo:      { bill: 'WORK_ORDER',       number: ['wo_number'],        date: ['created_at'], ref: ['so_number'], due: ['due_date'], party: 'none' },
}

const pick = (d: any, keys?: string[]): string => {
  for (const k of keys || []) {
    const v = d?.[k]
    if (v !== undefined && v !== null && String(v) !== '') return String(v)
  }
  return ''
}
const n = (v: any): number => {
  const x = Number(v)
  return Number.isFinite(x) ? x : 0
}

/** รูปภาพมาจาก DB — ยอมเฉพาะ data:image และ http(s) กัน scheme แปลกปลอมหลุดเข้าหน้าต่างพิมพ์ */
function safeImage(url: unknown): string {
  const s = String(url ?? '').trim()
  if (!s) return ''
  return /^data:image\/[a-z+]+;base64,/i.test(s) || /^https?:\/\//i.test(s) ? s : ''
}

function toItems(raw: any[]): BillItem[] {
  return (raw || []).map((it: any, i: number) => {
    const price = n(it.unit_price ?? it.estimated_unit_price ?? it.price)
    const qty = n(it.quantity ?? it.ordered_qty ?? it.received_qty ?? it.accepted_qty)
    const total = it.total_price ?? it.estimated_total_price ?? it.total
    return {
      id: String(it.id ?? i),
      no: i + 1,
      name: String(it.product_name || it.material_name || it.name || it.description || '-'),
      description: (() => {
        const baseDesc = (it.special_instructions || it.note || it.notes || (it.description && it.description !== it.product_name ? it.description : undefined)) ? String(it.special_instructions || it.note || it.notes || it.description) : ''
        const overrideDesc = (it.original_price != null && Number(it.original_price) !== price && it.price_override_reason) ? `(ปรับราคา: ${it.price_override_reason})` : ''
        const combined = [baseDesc, overrideDesc].filter(Boolean).join(' ')
        return combined || undefined
      })(),
      sku: it.sku || it.code || undefined,
      quantity: qty,
      unit: String(it.unit || ''),
      price,
      discount: n(it.discount_amount ?? it.discount),
      vat: n(it.vat_amount ?? it.vat),
      total: total !== undefined && total !== null ? n(total) : price * qty,
      whtLabel: it.wht_label || undefined,
    }
  })
}

function sellerOf(d: any): BillParty {
  // POS ส่งมาเป็น _shop* ส่วนเอกสารอื่นส่ง _company*
  // ใช้ข้อมูลจริงจาก company_settings เป็นหลักก่อน (ถ้ามี) ป้องกัน fallback แปลกปลอม (เช่น ชื่อ user)
  const co = getCachedCompanySettings()
  const name = co.name || d._company || d._shopName || ''
  const address = co.address || d._companyAddress || d._shopAddress || ''
  const taxId = co.tax_id || d._companyTax || d._shopTaxId || ''
  const tel = co.phone || d._companyPhone || d._shopPhone || ''
  return {
    name: String(name),
    address: String(address),
    taxId: String(taxId),
    tel: String(tel),
    // ใบกำกับภาษีเต็มรูปต้องระบุสาขาของผู้ขายด้วย ไม่ใช่แค่ของผู้ซื้อ (ม.86/4)
    // ยังไม่มีระบบสาขาในระบบ ค่าใน company_settings จึงเป็น 'สำนักงานใหญ่' ให้ทุกกิจการ แก้ได้ในหน้าตั้งค่า
    branch: d._companyBranch || (co as any).tax_branch || undefined,
  }
}

// ข้อมูลที่นำเข้ามาใช้ "-" / "ไม่มี" แทนช่องว่าง และบางรายมี "ไม่มี " ติดหน้าชื่อ — พิมพ์เป็นช่องว่างแทน
// ponytail: ล้างตอนพิมพ์อย่างเดียว ค่าใน customers/suppliers ยังเหมือนเดิม
export const blankish = (v: unknown): string => {
  const t = String(v ?? '').trim().replace(/^ไม่มี\s+/, '')
  return /^(-+|ไม่มี|n\/?a|null|undefined)$/i.test(t) ? '' : t
}

function partyOf(d: any, side: DocSpec['party']): BillParty {
  // เอกสารที่ไม่มีคู่ค้า (ใบขอซื้อ/ใบสั่งผลิต) — ใช้แผนก/สินค้าที่ผลิตแทน ไม่ปล่อยว่าง
  if (side === 'none') return { name: String(d.department || d.product_name || d.wo_product_name || d.requester_name || '-') }
  const p = side === 'customer' ? 'customer' : 'supplier'
  return {
    code: d[`${p}_code`] || undefined,
    // บิล POS ลูกค้าขาจรไม่ได้อยู่ใน CRM — แคชเชียร์ตั้งชื่อบิลเป็นเลขโต๊ะ/ชื่อเล่นไว้ที่ display_name
    name: blankish(d[`${p}_name`]) || blankish(d.display_name),
    address: blankish(d[`${p}_address`]),
    taxId: blankish(d[`${p}_tax_id`]),
    tel: blankish(d[`${p}_phone`]),
    email: blankish(d[`${p}_email`]) || undefined,
    // ใบกำกับภาษีเต็มรูปต้องระบุ "สำนักงานใหญ่ / สาขาที่ ____" ของผู้ซื้อตามกฎหมาย
    branch: d[`${p}_tax_branch`] || undefined,
  }
}

/** ใบสั่งผลิต: รายการ = วัตถุดิบที่ต้องใช้ ไม่มีราคา (สถานะสต็อกมาจาก GET /work-orders/:id) */
function toWoItems(raw: any[]): BillItem[] {
  return (raw || []).map((m: any, i: number) => ({
    id: String(m.id ?? i),
    no: i + 1,
    name: String(m.material_name || '-'),
    description: m.sku || undefined,
    quantity: n(m.required_qty),
    unit: String(m.unit || ''),
    price: 0, discount: 0, vat: 0, total: 0,
    issuedQty: n(m.issued_qty),
    stockQty: m.stockQty,
    stockUnit: m.stockUnit,
    stockStatus: m.stockStatus,
    stockShort: m.shortQty,
  }))
}

function toOffsetItems(d: any): BillItem[] {
  if (d?.kind === 'REFUND' || (!Array.isArray(d?.lines) && !Array.isArray(d?.items))) {
    const amt = n(d?.total_amount ?? d?.amount)
    return [{
      id: 'refund-1',
      no: 1,
      name: `จ่ายคืนเงินเครดิต (${d?.payment_method || 'CASH'})`,
      quantity: 1,
      unit: 'รายการ',
      price: amt,
      discount: 0,
      vat: 0,
      total: amt,
    }]
  }
  const lines = Array.isArray(d.lines) ? d.lines : (d.items || [])
  return lines.map((ln: any, i: number) => {
    const amt = n(ln.amount ?? ln.total_price ?? ln.total)
    return {
      id: String(ln.id ?? i),
      no: i + 1,
      name: `หักกลบใบแจ้งหนี้ ${ln.invoice_number || ln.invoice_id || '-'}`,
      description: ln.invoice_date ? `วันที่บิล ${ln.invoice_date}` : undefined,
      quantity: 1,
      unit: 'ใบ',
      price: amt,
      discount: 0,
      vat: 0,
      total: amt,
    }
  })
}

export function toBillData(type: PrintDocType, d: any): BillData {
  const spec = DOCS[type]
  const items = type === 'wo'
    ? toWoItems(d.materials)
    : type === 'adv'
      // ใบรับเงินล่วงหน้าไม่มีรายการสินค้า — แสดงเป็นบรรทัดเดียว ยอดก่อน VAT (VAT อยู่ที่ vatTotal)
      ? [{ id: 'adv-1', no: 1, name: `เงินรับล่วงหน้า (มัดจำ) ตามคำสั่งขาย ${d.so_number || ''}`.trim(), quantity: 1, unit: '', price: n(d.subtotal_amount), discount: 0, vat: n(d.tax_amount), total: n(d.subtotal_amount) }]
      : type === 'of'
      ? toOffsetItems(d)
      : toItems(d.items)
  // ค่าบริการ/ค่าขนส่งไม่มีแถวของตัวเองในเทมเพลต ถ้าไม่ดันเข้ามาเป็นรายการ
  // ใบจะพิมพ์ออกมา subtotal + VAT − ส่วนลด ไม่เท่า total (ใบกำกับที่ออกจาก ERP ใส่เป็นรายการอยู่แล้ว)
  const serviceAmt = n(d.service_charge_amount)
  const extraAmt = n(d.extra_charge_amount)
  const chargeRow = (name: string, amount: number) =>
    items.push({ id: name, no: items.length + 1, name, quantity: 1, unit: '', price: amount, discount: 0, vat: 0, total: amount })
  if (serviceAmt > 0) chargeRow(`ค่าบริการ ${n(d.service_charge_rate) || ''}%`.trim(), serviceAmt)
  // ใบแจ้งหนี้ที่ออกจาก SO มีบรรทัดค่าขนส่งอยู่ใน invoice_items แล้ว — ห้ามเติมซ้ำจนพิมพ์ออกมา 2 แถว
  const extraName = String(d.extra_charge_label || d._extraChargeLabel || 'ค่าขนส่ง')
  const extraAlreadyListed = items.some(x => x.name === extraName && x.quantity === 1 && Math.abs(x.total - extraAmt) < 0.005)
  if (extraAmt > 0 && !extraAlreadyListed) chargeRow(extraName, extraAmt)
  const subtotal = (d.subtotal !== undefined ? n(d.subtotal) : type === 'adv' ? n(d.subtotal_amount) : 0) + serviceAmt + extraAmt
    || items.reduce((s, x) => s + x.total, 0)
  const total = n(d.total_amount ?? d.net_amount ?? d.amount ?? subtotal)
  const cnReasonCodeText = cnReasonLabel(d.reason_code)
  const cnCombinedReason = [cnReasonCodeText, d.reason].filter(Boolean).join(' — ')
  const refDate = type === 'cn'
    ? (pick(d, ['original_invoice_date', 'invoice_date']) || undefined)
    : type === 'bb'
      ? (pick(d, ['tax_invoice_date']) || undefined)
      : undefined
  const srcType = d.credit_source_type ?? d.source_type
  const creditSourceText = type === 'of'
    ? [srcType === 'BUYBACK' ? 'รับซื้อคืน' : srcType === 'CREDIT_NOTE' ? 'ใบลดหนี้' : '', pick(d, spec.ref)].filter(Boolean).join(' ')
    : pick(d, spec.ref)
  return {
    id: String(d.id ?? ''),
    docNumber: pick(d, spec.number) || '-',
    // ใบเสร็จหน้าร้านไม่มีฟิลด์วันที่ติดมากับบิล (ช่อง "วันที่" เลยพิมพ์ออกมาเป็น "-")
    // เจ้าของยืนยันว่าใช้ "เวลาที่กดพิมพ์" ได้ ไม่ต้องเป็นเวลาที่ออกเลขบิล
    docDate: pick(d, spec.date) || (type === 'pos' ? new Date().toISOString() : ''),
    refNumber: creditSourceText || undefined,
    refDate,
    customerPoNumber: (type === 'so' || type === 'do' || type === 'inv' || type === 'rc')
      ? (pick(d, ['customer_po_number']) || undefined)
      : undefined,
    dueDate: pick(d, spec.due) || undefined,
    paymentDueDate: (type === 'qt' || type === 'so') ? (pick(d, ['due_date']) || undefined) : undefined,
    seller: sellerOf(d),
    buyer: type === 'wo' ? { name: String(d.assigned_to || '-') } : partyOf(d, spec.party),
    ...(type === 'wo' && {
      woProductName: [d.product_name, d.finished_sku && `(${d.finished_sku})`].filter(Boolean).join(' ') || undefined,
      woQty: n(d.quantity),
      woCompletedQty: n(d.produced_qty ?? d.completed_qty),
      woScrapQty: n(d.lot_scrap_qty ?? d.scrap_qty),
      woUnit: String(d.unit || ''),
      woLots: Array.isArray(d.lots) ? d.lots : undefined,
      priority: d.priority,
    }),
    items,
    subtotal,
    discountTotal: n(d.discount_amount ?? d._discountAmount),
    vatTotal: n(d.tax_amount),
    // เอกสารทั่วไปใช้ธงของตัวเอง (vat_inclusive) ส่วนสลิป POS ใช้ค่าจากการตั้งค่าหน้าร้าน
    vatInclusive: !!(d._vatInclusive ?? d.vat_inclusive ?? d.pos_vat_inclusive),
    vatRate: d.tax_rate ?? d._vatRate ?? undefined,
    supersededBy: d._supersededBy || undefined,
    whtTotal: d.withholding_tax !== undefined ? n(d.withholding_tax) : undefined,
    total,
    paymentMethod: d.payment_method || d._paymentMethod || undefined,
    paymentTerms: d.payment_terms || undefined,
    bankName: d._bankName || undefined,
    bankAccountName: d._bankAccountName || undefined,
    bankAccountNumber: d._bankAccountNumber || undefined,
    // A4 ไม่มีแถวสรุปแบบสลิป ข้อความกำกับจึงไปอยู่ในหมายเหตุ
    notes: [d._supersededBy && `ออกใบกำกับภาษีเต็มรูปแทนแล้ว เลขที่ ${d._supersededBy}`, d.notes || d.reason,
      // ponytail: เทมเพลตไม่มีแถว "หักเงินล่วงหน้า" — บอกยอดที่หักไว้ในหมายเหตุ (ยอดสุทธิ total_amount หักแล้วจากหลังบ้าน) ถ้าอยากได้แถวในตาราง ต้องเพิ่ม field ใน BillData/UnifiedBillTemplate
      type === 'inv' && n(d.advance_applied_amount) > 0 && `หักเงินรับล่วงหน้า ฿${n(d.advance_applied_amount).toLocaleString('th-TH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} (รวม VAT ฿${n(d.advance_vat_amount).toLocaleString('th-TH', { minimumFractionDigits: 2, maximumFractionDigits: 2 })})`]
      .filter(Boolean).join(' · ') || undefined,
    status: (type === 'adv' ? (d.status === 'CANCELLED' ? 'CANCELLED' : 'CONFIRMED') : (d.status || 'CONFIRMED')) as BillData['status'],
    // QR โอนเงินของร้าน (อัปโหลดที่ Settings → บัญชีธนาคาร / QR รับเงิน)
    qrCode: safeImage(d._bankQrImage) || undefined,
    // QR ลิงก์ดูใบเสร็จออนไลน์ — คนละตัว คนละหน้าที่ พิมพ์คู่กันได้
    receiptQrCode: safeImage(d.receipt_qr) || undefined,
    createdBy: String(d.created_by || d.requester_name || d.received_by || ''),
    createdAt: String(d.created_at || ''),
    approvedBy: d.approved_by ? String(d.approved_by) : undefined,
    sellerIdDoc: d.seller_id_doc ? String(d.seller_id_doc) : undefined,
    ...(type === 'cn' && {
      cnSummary: {
        originalInvoiceNumber: d.invoice_number || undefined,
        originalInvoiceDate: d.original_invoice_date || d.invoice_date || undefined,
        originalValue: d.original_value != null ? n(d.original_value) : undefined,
        correctValue: d.correct_value != null ? n(d.correct_value) : undefined,
        difference: d.difference != null ? n(d.difference) : (d.subtotal != null ? n(d.subtotal) : undefined),
        vat: d.vat != null ? n(d.vat) : (d.tax_amount != null ? n(d.tax_amount) : undefined),
        reasonLabel: cnCombinedReason || undefined,
      },
    }),
  }
}

// ── ค่าตั้งค่าเอกสารจาก Settings — ดึงครั้งเดียวแล้วจำไว้ ──────────────────
let settingsCache: (BillDocumentSettings & { branding?: BillBranding }) | null = null
let settingsPromise: Promise<void> | null = null

async function loadSettings() {
  if (settingsCache || settingsPromise) return settingsPromise ?? undefined
  settingsPromise = Promise.all([
    api.get('/settings/documents').catch(() => null),
    api.get('/settings/company').catch(() => null),
  ]).then(([docRes, compRes]: any[]) => {
    settingsCache = docRes?.data?.data ?? null
    const compData = compRes?.data?.data
    if (compData && typeof localStorage !== 'undefined') {
      try {
        localStorage.setItem('crm_company_settings', JSON.stringify(compData))
      } catch {}
    }
  }).catch(() => { settingsCache = null })
  return settingsPromise
}

/** ล้างแคชเมื่อผู้ใช้กดบันทึกในหน้า Settings จะได้เห็นผลทันทีโดยไม่ต้อง refresh */
export function invalidateDocumentSettings() {
  settingsCache = null
  settingsPromise = null
}

const SIZE: Record<PrintFormat, 'A4' | 'A5' | 'THERMAL'> = { a4: 'A4', a5: 'A5', thermal: 'THERMAL' }

/**
 * ชื่อเอกสารฝั่งขายตามการเก็บ VAT ของเอกสารใบนั้น (กิจการจด VAT เลือก มี/ไม่มี VAT ได้รายใบ)
 * - ไม่เก็บ VAT → ไม่มีคำว่า "ใบกำกับภาษี" เลย: ใบแจ้งหนี้ / ใบเสร็จรับเงิน
 * - เก็บ VAT → ใบกำกับภาษีได้ใบเดียวต่อการขาย:
 *   ขายเชื่อ = ใบแจ้งหนี้/ใบกำกับภาษี แล้วใบเสร็จรับเงิน · สลิป POS = ใบกำกับภาษีอย่างย่อ (ม.86/6)
 *   ใบเต็มรูปที่ออกจากบิล POS (รับเงินแล้ว) = ใบกำกับภาษี/ใบเสร็จรับเงิน และสลิปเดิมกลับเป็นใบเสร็จธรรมดา
 */
export function resolveBillType(type: PrintDocType, data: any): BillType {
  const vat = n(data?.tax_amount) > 0
  if (type === 'pos') {
    // ออกใบกำกับเต็มรูปแทนไปแล้ว — สลิปใบนี้กลับไปเป็นใบเสร็จรับเงินธรรมดา ไม่ใช่ใบกำกับภาษีอีกต่อไป
    if (data?._supersededBy) return 'RECEIPT'
    return vat ? 'TAX_INVOICE_ABB' : 'RECEIPT_NO_VAT'
  }
  // ใบรับเงินล่วงหน้า: มี VAT = ใบกำกับภาษี/ใบรับเงิน, ไม่มี VAT = ใบเสร็จธรรมดา (หัวเอกสารจริงตั้งใน renderAndPrint)
  if (type === 'adv') return vat ? 'TAX_INVOICE_RECEIPT' : 'RECEIPT_NO_VAT'
  if (type === 'inv') {
    const paidOnIssue = !!data?.pos_bill_id
    if (!vat) return paidOnIssue ? 'RECEIPT_NO_VAT' : 'INVOICE_NO_VAT'
    return paidOnIssue ? 'TAX_INVOICE_RECEIPT' : 'INVOICE'
  }
  // ใบเสร็จรับชำระไม่มียอด VAT ของตัวเอง — ผู้เรียกส่ง invoice_tax_amount ของใบแจ้งหนี้ต้นทางมา (ไม่ส่ง = ถือว่ามี VAT ตามเดิม)
  if (type === 'rc' && data?.invoice_tax_amount != null && n(data.invoice_tax_amount) <= 0) return 'RECEIPT_NO_VAT'
  return DOCS[type].bill
}

// ── อ้างอิงเอกสารต้นสาย (Phase 2) ──────────────────────────────────────────
// เดิมช่อง "อ้างอิง" หยิบเลขได้ตัวเดียวจากข้อมูลที่หน้านั้นส่งมา (GR เห็นแค่ PO ไม่เห็น PR)
// ตอนนี้ถามสายเอกสารจากหลังบ้าน (/journal/source — ตัวเดียวกับหน้าบัญชี) แล้วพิมพ์เลขต้นสายทุกใบ
// ใกล้สุดก่อน เช่น GR → "PO-2026-00031 · PR-2026-00004" · ถามไม่ได้ (ไม่มีแพ็กเกจบัญชี/เน็ตหลุด) = ใช้ช่องเดิม
const CHAIN_KIND: Partial<Record<PrintDocType, string>> = {
  pr: 'PURCHASE_REQUEST', po: 'PURCHASE_ORDER', gr: 'GOODS_RECEIPT', pi: 'PURCHASE_INVOICE', payment: 'SUPPLIER_PAYMENT',
  so: 'SALES_ORDER', inv: 'INVOICE', rc: 'PAYMENT', cn: 'CREDIT_NOTE',
}
const CHAIN_STAGE: Record<string, number> = {
  PURCHASE_REQUEST: 0, PURCHASE_ORDER: 1, GOODS_RECEIPT: 2, PURCHASE_INVOICE: 3, SUPPLIER_PAYMENT: 4,
  SALES_ORDER: 0, POS_SALE: 0, POS_CANCEL: 0, INVOICE: 1, PAYMENT: 2, CREDIT_NOTE: 2,
}
const MAX_REFS = 4

/** เลขเอกสารต้นสาย (ไม่นับใบที่ยกเลิก) · คืน kinds ด้วยเพื่อรู้ว่าปนหลายชนิดไหม */
export function upstreamRefs(kind: string, chain: { kind: string; number: string | null; status: string | null }[]) {
  const me = CHAIN_STAGE[kind]
  if (me === undefined) return null
  const ups = chain
    .filter(c => c.number && c.status !== 'CANCELLED' && (CHAIN_STAGE[c.kind] ?? 99) < me)
    .sort((a, b) => CHAIN_STAGE[b.kind] - CHAIN_STAGE[a.kind])
  const nums = [...new Set(ups.map(c => c.number as string))]
  if (!nums.length) return null
  const text = nums.slice(0, MAX_REFS).join(' · ') + (nums.length > MAX_REFS ? ` +${nums.length - MAX_REFS}` : '')
  return { text, mixedKinds: new Set(ups.map(c => c.kind)).size > 1 }
}

async function chainRefs(type: PrintDocType, d: any) {
  const kind = CHAIN_KIND[type]
  if (!kind || !d?.id) return null
  try {
    const res = await api.get(`/journal/source/${kind}/${d.id}`, { timeout: 4000 })
    return upstreamRefs(kind, res.data?.data?.chain ?? [])
  } catch {
    return null
  }
}

/**
 * สั่งพิมพ์เอกสาร — ลายเซ็นเดียวกับ printSalesDoc()/printDocument() เดิม
 * ไม่ต้อง await ก็ได้ (ผู้เรียกเป็น onClick) แต่ await ได้ถ้าอยากรอ
 * input เป็น Promise ได้ — เปิดหน้าต่างก่อนแล้วค่อยรอโหลด (กัน pop-up ถูกบล็อก) โหลดพลาดปิดหน้าต่างแล้ว throw ให้ผู้เรียก
 */
export async function printBill(type: PrintDocType, input: any, format: PrintFormat = 'a4') {
  const spec = DOCS[type]
  if (!spec) return

  // เปิดหน้าต่างก่อน await ใด ๆ — ถ้ารอโหลดก่อนเปิด เบราว์เซอร์ถือว่าไม่ได้มาจากการคลิกแล้วบล็อก pop-up
  const w = window.open('', '_blank', format === 'thermal' ? 'width=340,height=700' : 'width=900,height=1200')
  if (!w) { alert('กรุณาอนุญาต pop-up เพื่อพิมพ์เอกสาร'); return }
  w.document.write('<!DOCTYPE html><html lang="th"><head><meta charset="utf-8"><title>พิมพ์เอกสาร</title></head><body style="font-family:sans-serif;color:#888;padding:24px">กำลังเตรียมเอกสาร…</body></html>')

  try {
    await renderAndPrint(w, type, await input, format)
  } catch (e) {
    w.close()   // พังตรงไหนก็ไม่ทิ้งหน้าต่าง "กำลังเตรียมเอกสาร…" ค้างไว้
    throw e
  }
}

async function renderAndPrint(w: Window, type: PrintDocType, data: any, format: PrintFormat) {
  if (!data) throw new Error('ไม่พบข้อมูลเอกสารที่จะพิมพ์')
  const billType = resolveBillType(type, data)
  const [, refs] = await Promise.all([loadSettings(), chainRefs(type, data)])
  const s: any = settingsCache || {}
  const size = SIZE[format] || 'A4'

  const branding: BillBranding = {
    logoBase64: safeImage(data?._companyLogo || s?.branding?.logoBase64) || undefined,
    isFreePlan: !!s?.branding?.isFreePlan,
  }

  const baseConfig = (BILL_CONFIGS as any)[billType]
  const billData = toBillData(type, data || {})
  let config = baseConfig
  if (type === 'adv') {
    config = { ...baseConfig, title: { th: n(data?.tax_amount) > 0 ? 'ใบรับเงินล่วงหน้า / ใบกำกับภาษี' : 'ใบรับเงินล่วงหน้า', en: 'ADVANCE RECEIPT' } }
  }
  if (refs) {
    billData.refNumber = refs.text
    // ป้ายเดิมเจาะจงชนิดเดียว ("อ้างอิงใบสั่งซื้อ") — ถ้าเลขปนหลายชนิดให้ใช้คำกลาง
    if (refs.mixedKinds) config = { ...config, labels: { ...baseConfig.labels, refNumber: 'อ้างอิง' } }
  }

  const html = renderToStaticMarkup(
    createElement(UnifiedBillTemplate as any, {
      config,
      data: billData,
      size,
      branding,
      settings: settingsCache || undefined,
      showPrintButton: false,
    })
  )

  if (w.closed) return
  // CSS ติดมากับ output ของ template เองแล้ว (<style>{BILL_CSS}</style>) ไม่ต้องใส่ซ้ำ
  w.document.open()
  w.document.write(`<!DOCTYPE html><html lang="th"><head><meta charset="utf-8"><title>พิมพ์เอกสาร</title></head><body>${html}</body></html>`)
  w.document.close()
  w.focus()
  // รอรูป (โลโก้ร้าน/QR) โหลดเสร็จก่อน — สั่งพิมพ์ก่อนรูปมา = โลโก้ไม่ติด และวัดความสูงบิลได้สั้นกว่าจริง (ท้ายบิลโดนตัด)
  await waitForImages(w.document)
  if (w.closed) return
  // รอฟอนต์/จัดหน้าทุกขนาด — A4 เคยข้ามขั้นนี้ บนมือถือ print() ทำงานก่อนหน้าวาดเสร็จ ได้ PDF หน้าเปล่า
  await waitForLayout(w)
  if (w.closed) return
  // วัดความสูงหลังฟอนต์มาครบเท่านั้น (ทุกขนาด) แต่ไม่รอเกิน 3 วิ เผื่อเน็ตร้านเข้า Google Fonts ไม่ได้
  await Promise.race([w.document.fonts?.ready, new Promise(r => setTimeout(r, 3000))])
  if (w.closed) return
  if (format === 'thermal') fitThermalPage(w.document)
  else {
    // A4/A5: แบ่งหน้าเองให้ทุกแผ่นมีหัวกระดาษ + ลายเซ็นไม่หล่นไปอยู่หน้าเปล่า
    try { paginateBill(w.document) } catch (e) { console.error('paginateBill failed — พิมพ์แบบเดิม', e) }
  }
  w.print()
}

/**
 * หน่วงก่อนสั่งพิมพ์/วัดความสูง ให้ฟอนต์+จัดหน้าเสร็จ — พิมพ์เร็วไปได้หน้าเปล่า (A4 บนมือถือ)
 * ponytail: หน่วงคงที่ 0.8 วิ (user สั่ง 2026-11-20) — แบบวนรอความสูงนิ่ง (6feab6c) ทำให้บน PC ไม่ขึ้นหน้าพิมพ์
 * ถ้าเครื่องช้ามากจนบิลยังวาดไม่เสร็จใน 0.8 วิ ค่อยเพิ่ม ms
 */
export async function waitForLayout(_w: Window, ms = 800): Promise<void> {
  await new Promise(r => setTimeout(r, ms))
}

/** รอทุก <img> โหลด/ถอดรหัสเสร็จ (สำเร็จหรือพังก็ได้) แต่ไม่เกิน timeoutMs กันค้าง */
function waitForImages(doc: Document, timeoutMs = 3000): Promise<void> {
  const loads = Array.from(doc.images).map(img => img.decode().catch(() => undefined))
  const timeout = new Promise<void>(resolve => setTimeout(resolve, timeoutMs))
  return Promise.race([Promise.all(loads).then(() => undefined), timeout])
}

/**
 * เครื่องพิมพ์ใบเสร็จตัดกระดาษทุกครั้งที่ขึ้นหน้าใหม่ — บิลยาวเกินหนึ่งหน้าจึงโดนตัดกลางบิล
 * เดิม @page thermal80 ใน BILL_CSS ใช้ size: 80mm auto ซึ่งเบราว์เซอร์ถือว่าไม่ถูกต้อง (size รับความยาว 1–2 ค่า
 * ไม่รับ auto คู่กับความยาว) จึงทิ้งไปแล้วใช้กระดาษตั้งต้นของเครื่องพิมพ์ ซึ่งสั้นกว่าบิล
 * แก้โดยวัดความสูงจริงของบิลแล้วตั้งหน้ากระดาษให้ยาวเท่าบิลพอดี จะได้เป็นหน้าเดียว ตัดครั้งเดียวท้ายบิล
 * ponytail: วัดตอนจะพิมพ์ (หลังรูปโลโก้/QR โหลดเสร็จในช่วงรอ 600ms) — ถ้ารูปโหลดช้ากว่านั้น บิลอาจยาวกว่าที่วัดได้นิดหน่อย
 */
function fitThermalPage(doc: Document) {
  const paper = doc.querySelector('.unified-bill-paper') as HTMLElement | null
  if (!paper) return
  const heightMm = Math.ceil((paper.scrollHeight * 25.4) / 96) + 4 // +4mm เผื่อปัดเศษ ไม่ให้ล้นไปหน้าที่ 2
  if (heightMm < 40) return // วัดได้สั้นผิดปกติ (ยังไม่ render) — ใช้กระดาษตั้งต้นดีกว่าพิมพ์เศษกระดาษ
  const style = doc.createElement('style')
  style.textContent = `@page thermal80 { size: 80mm ${heightMm}mm; margin: 0; }
@media print { html, body { margin: 0; padding: 0; } .unified-bill-container { padding: 0; } }`
  doc.head.appendChild(style) // ต่อท้าย → ชนะ @page thermal80 ตัวสำรองใน BILL_CSS
}

/** ลายเซ็นเดิมของ printPOSReceipt() — Cashier.tsx เรียกแบบไม่มี type */
export function printPOSReceipt(bill: any, format: PrintFormat = 'thermal') {
  return printBill('pos', bill, format)
}

export default printBill
