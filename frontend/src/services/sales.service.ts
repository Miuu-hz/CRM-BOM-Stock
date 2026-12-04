import api from './api'
import { normalizeUnit } from '../utils/unitNormalize'
import type {
  ExcessAdvanceAction, DraftInvoicePreview, ConfirmedSOEditPayload, ConfirmedSOEditResult,
  SalesOrderEditLogEntry, CreateDOPayload, ConfirmDOPayload, ConfirmDOResult, AdvanceReceiptRow,
  AdvanceApplicationSummary, CreateAdvanceReceiptPayload, CreateAdvanceCreditNotePayload,
} from '../types/salesPhase2'

// ─── Types ────────────────────────────────────────────────────────────────────

export interface Customer {
  id: string
  code: string
  name: string
  phone?: string
  email?: string
  address?: string
  /** โหมด VAT ล่าสุดที่ใช้กับลูกค้ารายนี้ — backend อัปเดตอัตโนมัติจากเอกสารล่าสุด, แก้มือได้ที่ฟอร์มลูกค้า */
  vat_mode?: 'NONE' | 'INCLUSIVE' | 'EXCLUSIVE' | null
  /** แคมเปญของลูกค้ารายนี้ — ใบเสนอราคาใหม่ใช้เป็นค่าเริ่มต้นถ้าไม่ระบุเอง */
  campaign?: string | null
}

export interface Product {
  id: string
  code: string
  name: string
  unit?: string
  /** หน่วยฐาน/หน่วยสต็อกจริงของสินค้า (stock_items.base_unit, fallback = unit) */
  base_unit?: string
  /** หน่วยที่ตั้งไว้ให้ขาย (stock_items.sale_unit) — ถ้ามี ให้ใช้เป็นค่าเริ่มต้นก่อน unit */
  sale_unit?: string
  sell_price?: number
  /** แถวนี้คือ "ชื่อเรียกแทน" ของสินค้า id เดียวกัน (ชื่อ SKU จริง) — ไม่มี = สินค้าจริง */
  alias_of?: string
  /** หน่วยที่ผูกกับชื่อเรียกแทน + จำนวนหน่วยฐานต่อ 1 หน่วยนั้น (เช่น แพ็ค = 15 ขวด) */
  alias_unit?: string
  alias_factor?: number
}

/** ชื่อเรียกแทน SKU จาก GET /stock/aliases — ปิดฟีเจอร์ที่ ตั้งค่า = backend คืนว่าง (ไม่ต้องเช็คเอง) */
export interface StockAlias {
  id: string
  name: string
  stock_item_id: string
  stock_item_name: string
  /** หน่วยที่ผูก (normalize แล้ว) + จำนวนหน่วยฐานต่อ 1 หน่วยนั้น — ไม่ผูก = undefined */
  unit?: string
  factor?: number
}

/** ใช้ร่วมกันทั้งหน้าขาย (Sales) และหน้าซื้อ (Purchase) · โหลดไม่ได้ = ไม่มีชื่อเรียกแทน (ไม่บล็อกหน้า) */
export async function fetchStockAliases(): Promise<StockAlias[]> {
  try {
    const { data } = await api.get('/stock/aliases')
    return (data?.data || []).map((a: any) => ({
      id: a.id, name: a.name, stock_item_id: a.stock_item_id, stock_item_name: a.stock_item_name,
      unit: a.unit && Number(a.factor) > 0 ? normalizeUnit(a.unit) : undefined,
      factor: a.unit && Number(a.factor) > 0 ? Number(a.factor) : undefined,
    }))
  } catch {
    return []
  }
}

export interface QuotationItem {
  productId?: string
  productName?: string
  quantity: number
  unitPrice: number
  discountPercent?: number
  unit?: string
  notes?: string
}

export interface CreateQuotationPayload {
  customerId: string
  expiryDate?: string
  dueDate?: string | null
  taxRate?: number
  vatInclusive?: boolean
  extraChargeAmount?: number
  extraChargeLabel?: string
  discountAmount?: number
  notes?: string
  /** แคมเปญที่ผูกดีลนี้ไว้ — ไม่ส่งมา = backend เอาแคมเปญของลูกค้าเป็นค่าเริ่มต้นให้ */
  campaign?: string
  items: QuotationItem[]
}

export interface SOItem {
  productId?: string
  productName?: string
  quantity: number
  unitPrice: number
  discountPercent?: number
  quotationItemId?: string
  unit?: string
  notes?: string
}

export interface CreateSOPayload {
  customerId: string
  quotationId?: string
  deliveryDate?: string
  dueDate?: string | null
  customerPoNumber?: string | null
  taxRate?: number
  vatInclusive?: boolean
  extraChargeAmount?: number
  extraChargeLabel?: string
  discountAmount?: number
  notes?: string
  items: SOItem[]
}

export type CollectionKind = 'INVOICE' | 'SALES_ORDER' | 'QUOTATION'
export type FollowChannel = 'CALL' | 'EMAIL' | 'MEETING' | 'NOTE'

export interface CollectionItem {
  kind: CollectionKind
  id: string
  number: string
  customer_id: string
  customer_name: string
  customer_phone?: string | null
  due_date: string | null
  next_follow_date: string | null
  follow_date: string | null
  days_left: number | null
  amount: number
  last_follow: {
    note: string
    type: FollowChannel | string
    created_at: string
    created_by?: string | null
  } | null
}

export interface CollectionsSummaryBucket {
  count: number
  amount?: number
}

export interface CollectionsResponse {
  items: CollectionItem[]
  summary: {
    overdue: CollectionsSummaryBucket
    today: CollectionsSummaryBucket | number
    soon: CollectionsSummaryBucket | number
  }
}

/** สิทธิ์ดูติดตามบิลและแก้ไขวันครบกำหนดชำระ — ตรงกับ backend */
export const COLLECTION_ROLES = new Set(['ADMIN', 'MANAGER', 'POWERUSER', 'MASTER', 'OWNER'])
export const canManageCollections = (role?: string | null): boolean =>
  !!role && COLLECTION_ROLES.has(role.toUpperCase())

/** สิทธิ์จัดการเครดิตลูกค้า / รับซื้อคืน / หักกลบ — ตรงกับ backend (ADMIN, MANAGER, MASTER, OWNER) */
export const CREDIT_ROLES = new Set(['ADMIN', 'MANAGER', 'MASTER', 'OWNER'])
export const canManageCustomerCredits = (role?: string | null): boolean =>
  !!role && CREDIT_ROLES.has(role.toUpperCase())

/** เหตุผลการออกใบลดหนี้ตามกฎหมาย (ม.82/10) */
export const CN_REASON_CODES = [
  { value: 'DEFECTIVE', label: 'สินค้าชำรุด/บกพร่อง' },
  { value: 'NOT_AS_AGREED', label: 'ไม่ตรงตามที่ตกลง/ตัวอย่าง' },
  { value: 'AGREED_RETURN', label: 'คืนตามข้อตกลงทางการค้า' },
  { value: 'PRICE_ERROR', label: 'คำนวณราคาสูงกว่าความจริง' },
  { value: 'SHORT_DELIVERY', label: 'ส่งขาดจำนวน' },
  { value: 'OTHER_LEGAL', label: 'เหตุอื่นตาม ม.82/10' },
] as const

export function cnReasonLabel(code?: string | null): string {
  if (!code) return ''
  return CN_REASON_CODES.find(r => r.value === code)?.label || ''
}

export interface CustomerCredit {
  id: string
  customer_id: string
  source_type: 'BUYBACK' | 'CREDIT_NOTE'
  source_id: string
  source_number: string
  amount: number
  balance: number
  created_at: string
}

export interface CustomerBuyback {
  id: string
  bb_number: string
  customer_id: string
  buyback_date: string
  seller_vat: number | boolean
  tax_invoice_number?: string | null
  tax_invoice_date?: string | null
  subtotal: number
  tax_rate: number
  tax_amount: number
  total_amount: number
  status: 'POSTED' | 'CANCELLED'
  approved_by?: string | null
  seller_id_doc?: string | null
  notes?: string | null
  created_by?: string | null
  created_at: string
}

export interface CustomerOffsetLine {
  id?: string
  offset_id?: string
  invoice_id: string
  invoice_number?: string
  amount: number
}

export interface CustomerOffset {
  id: string
  offset_number: string
  customer_id: string
  offset_date: string
  credit_id: string
  source_type?: 'BUYBACK' | 'CREDIT_NOTE'
  source_number?: string
  kind: 'APPLY' | 'REFUND'
  total_amount: number
  payment_method?: string | null
  bank_account_id?: string | null
  status: 'POSTED' | 'CANCELLED'
  notes?: string | null
  cancelled_reason?: string | null
  created_by?: string | null
  created_at: string
  lines?: CustomerOffsetLine[]
}

export interface OpenInvoice {
  id: string
  invoice_number: string
  invoice_date: string
  due_date?: string | null
  total_amount: number
  balance_amount: number
  paid_amount?: number
  status: string
  payment_status: string
}

export interface CustomerCreditsOverview {
  credits: CustomerCredit[]
  offsets: CustomerOffset[]
  buybacks: CustomerBuyback[]
  openInvoices: OpenInvoice[]
}

export interface CreateBuybackPayload {
  customerId: string
  date: string
  sellerVat: boolean
  taxInvoiceNumber?: string
  taxInvoiceDate?: string
  taxRate?: number
  vatInclusive?: boolean
  approvedBy?: string
  sellerIdDoc?: string
  notes?: string
  items: Array<{
    stockItemId: string
    quantity: number
    unit: string
    unitPrice: number
    condition: 'GOOD' | 'DAMAGED'
  }>
  applyTo?: Array<{ invoiceId: string; amount: number }>
}

export interface ProductionPlanItem {
  soItemId: string
  stockItemId: string
  name: string
  unit: string
  orderedQty: number
  stockQty: number
  shortQty: number
  produceQty: number
  bomId: string | null
  problem: string | null
}

export interface ProductionPlanMaterial {
  materialId: string
  name: string
  unit: string
  requiredQty: number
  stockQty: number
  shortQty: number
  problem: string | null
}

export interface ProductionPlan {
  ok: boolean
  allowNegativeStock: boolean
  items: ProductionPlanItem[]
  materials: ProductionPlanMaterial[]
  blockers: string[]
}

export interface ProduceShortfallResult {
  workOrders: Array<{
    id: string
    wo_number: string
    product_name?: string
    quantity?: number
    status?: string
  }>
}

// ─── Service ──────────────────────────────────────────────────────────────────

const salesService = {
  // Customers
  getCustomer: async (id: string): Promise<Customer | null> => {
    const { data } = await api.get(`/customers/${encodeURIComponent(id)}`)
    return data.data || null
  },

  searchCustomers: async (q: string): Promise<Customer[]> => {
    const { data } = await api.get(`/customers/search?q=${encodeURIComponent(q)}&limit=20`)
    return data.data || []
  },

  createCustomer: async (payload: {
    code: string; name: string; type: string
    contactName: string; phone: string; email?: string
    vatMode?: 'NONE' | 'INCLUSIVE' | 'EXCLUSIVE' | null
  }): Promise<Customer> => {
    const { data } = await api.post('/customers', payload)
    return data.data
  },

  // Products (stock_items with sell price) — เฉพาะที่ขายได้ (FINISHED/WIP/SERVICE) ไม่ใช่วัตถุดิบ
  // + ชื่อเรียกแทน SKU (ต่อท้าย สินค้าจริงมาก่อนเสมอ — find ตาม id จะได้ตัวจริง) ปิดฟีเจอร์ = backend คืนว่าง
  getProducts: async (): Promise<Product[]> => {
    const [{ data }, aliasRows] = await Promise.all([
      api.get('/stock?limit=500&sellable=1'),
      fetchStockAliases(),
    ])
    const products: Product[] = (data.data || []).map((p: any) => ({
      id: p.id,
      code: p.sku || p.code,
      name: p.name,
      unit: normalizeUnit(p.unit),
      base_unit: p.base_unit ? normalizeUnit(p.base_unit) : undefined,
      sale_unit: p.sale_unit ? normalizeUnit(p.sale_unit) : undefined,
      sell_price: p.unit_price || p.unitCost || 0,
    }))
    const byId = new Map(products.map(p => [p.id, p]))
    const aliases: Product[] = aliasRows
      .filter(a => byId.has(a.stock_item_id)) // เฉพาะปลายทางที่ขายได้ (อยู่ในรายการด้านบน)
      .map(a => ({
        ...byId.get(a.stock_item_id)!,
        name: a.name,
        alias_of: a.stock_item_name,
        alias_unit: a.unit,
        alias_factor: a.factor,
      }))
    return [...products, ...aliases]
  },

  // Quotations
  getQuotation: async (id: string) => {
    const { data } = await api.get(`/sales/quotations/${id}`)
    return data
  },

  createQuotation: async (payload: CreateQuotationPayload) => {
    const { data } = await api.post('/sales/quotations', payload)
    return data
  },

  updateQuotationStatus: async (id: string, status: string) => {
    const { data } = await api.put(`/sales/quotations/${id}/status`, { status })
    return data
  },

  updateQuotation: async (id: string, payload: CreateQuotationPayload) => {
    const { data } = await api.put(`/sales/quotations/${id}`, payload)
    return data
  },

  // Sales Orders
  getSalesOrder: async (id: string) => {
    const { data } = await api.get(`/sales/sales-orders/${id}`)
    return data
  },

  createSalesOrder: async (payload: CreateSOPayload) => {
    const { data } = await api.post('/sales/sales-orders', payload)
    return data
  },

  /** extra = { reason?, excessAdvanceAction? } (ยกเลิก SO ที่มีมัดจำคงเหลือ) */
  updateSOStatus: async (id: string, status: string, extra?: { reason?: string; excessAdvanceAction?: ExcessAdvanceAction }) => {
    const { data } = await api.put(`/sales/sales-orders/${id}/status`, { status, ...extra })
    return data
  },

  // ── Sales Phase 2/3 — คืนค่า data ที่แกะแล้ว (ยกเว้น 202 รออนุมัติ คืน body ทั้งก้อน) ──
  getDraftInvoice: async (soId: string): Promise<DraftInvoicePreview> => {
    const { data } = await api.get(`/sales/sales-orders/${soId}/draft-invoice`)
    return data.data
  },

  updateConfirmedItems: async (soId: string, payload: ConfirmedSOEditPayload): Promise<ConfirmedSOEditResult> => {
    const { data } = await api.put(`/sales/sales-orders/${soId}/confirmed-items`, payload)
    return data // ponytail: คืนทั้ง body เพราะ shortfall/pending_approval อยู่ระดับเดียวกับ data
  },

  getSOEditLogs: async (soId: string): Promise<SalesOrderEditLogEntry[]> => {
    const { data } = await api.get(`/sales/sales-orders/${soId}/edit-logs`)
    return data.data || []
  },

  createDeliveryOrder: async (soId: string, payload: CreateDOPayload) => {
    const { data } = await api.post(`/sales/sales-orders/${soId}/delivery-orders`, payload)
    return data.data
  },

  confirmDeliveryOrder: async (doId: string, payload: ConfirmDOPayload = {}): Promise<ConfirmDOResult> => {
    const { data } = await api.post(`/sales/delivery-orders/${doId}/confirm`, payload)
    return data.data
  },

  listAdvanceReceipts: async (soId: string): Promise<{ receipts: AdvanceReceiptRow[]; summary: AdvanceApplicationSummary }> => {
    const { data } = await api.get(`/sales/sales-orders/${soId}/advance-receipts`)
    return data.data
  },

  createAdvanceReceipt: async (soId: string, payload: CreateAdvanceReceiptPayload): Promise<AdvanceReceiptRow> => {
    const { data } = await api.post(`/sales/sales-orders/${soId}/advance-receipts`, payload)
    return data.data
  },

  /** 200 = ยกเลิกแล้ว · 202 = ส่งขออนุมัติ (pending_approval) — คืน body ทั้งก้อนให้ผู้เรียกเช็ค */
  voidAdvanceReceipt: async (advId: string, reason: string) => {
    const { data } = await api.delete(`/sales/advance-receipts/${advId}`, { data: { reason } })
    return data
  },

  createAdvanceCreditNote: async (advId: string, payload: CreateAdvanceCreditNotePayload) => {
    const { data } = await api.post(`/sales/advance-receipts/${advId}/credit-note`, payload)
    return data.data
  },

  updateSalesOrder: async (id: string, payload: CreateSOPayload) => {
    const { data } = await api.put(`/sales/sales-orders/${id}`, payload)
    return data
  },

  updateSODueDate: async (id: string, dueDate: string | null) => {
    const { data } = await api.put(`/sales/sales-orders/${id}/due-date`, { dueDate })
    return data
  },

  updateSalesOrderCustomerPo: async (id: string, customerPoNumber: string | null) => {
    const { data } = await api.put(`/sales/sales-orders/${id}/customer-po`, { customerPoNumber })
    return data
  },

  updateSOFinancials: async (
    id: string,
    payload: {
      taxRate: number
      vatInclusive: boolean
      discountAmount?: number
      extraChargeAmount?: number
      extraChargeLabel?: string | null
      items?: { id: string; unitPrice: number; discountPercent?: number }[]
      reason?: string
    }
  ) => {
    const { data } = await api.put(`/sales/sales-orders/${id}/financials`, payload)
    return data
  },

  getProductionPlan: async (id: string): Promise<ProductionPlan> => {
    const { data } = await api.get(`/sales/sales-orders/${id}/production-plan`)
    return data.data
  },

  produceShortfall: async (id: string): Promise<ProduceShortfallResult> => {
    const { data } = await api.post(`/sales/sales-orders/${id}/produce-shortfall`)
    return data.data
  },

  // Invoices
  getInvoice: async (id: string) => {
    const { data } = await api.get(`/sales/invoices/${id}`)
    return data
  },

  createInvoice: async (salesOrderId: string, dueDate?: string, notes?: string) => {
    const { data } = await api.post('/sales/invoices', { salesOrderId, dueDate, notes })
    return data
  },

  updateInvoiceDueDate: async (id: string, dueDate: string | null) => {
    const { data } = await api.put(`/sales/invoices/${id}/due-date`, { dueDate })
    return data
  },

  getCollections: async (customerId?: string): Promise<CollectionsResponse> => {
    const { data } = await api.get('/sales/collections', {
      params: customerId ? { customerId } : undefined,
    })
    const payload = data?.data ?? data ?? {}
    return {
      items: Array.isArray(payload.items) ? payload.items : [],
      summary: {
        overdue: payload.summary?.overdue ?? { count: 0, amount: 0 },
        today: payload.summary?.today ?? { count: 0, amount: 0 },
        soon: payload.summary?.soon ?? { count: 0, amount: 0 },
      },
    }
  },

  recordPayment: async (invoiceId: string, payload: {
    amount: number
    paymentMethod: string
    receiptDate: string
    paymentReference?: string
    notes?: string
  }) => {
    const { data } = await api.post('/sales/receipts', { invoiceId, ...payload })
    return data
  },

  // Credit Notes
  createCreditNote: async (payload: {
    invoiceId: string; reasonCode: string; reason: string; creditDate?: string
    /** โหมด "ลดราคา": ยอดลดหนี้ (ฐานเดียวกับราคาบนใบแจ้งหนี้) */
    amount?: number
    /** ระบุเมื่อโหมด "รับคืนสินค้า" เท่านั้น — ไม่ส่ง = โหมด "ลดราคา/ส่วนลด" (ไม่แตะสต็อก) */
    items?: { invoiceItemId: string; productId?: string; quantity: number; unitPrice: number; reason?: string }[]
  }) => {
    const { data } = await api.post('/sales/credit-notes', payload)
    return data
  },

  // Customer Credits, Buy-backs & Offsets
  getCustomerCredits: async (customerId: string, all = false): Promise<CustomerCreditsOverview> => {
    const { data } = await api.get('/sales/customer-credits', {
      params: { customerId, ...(all ? { all: 1 } : {}) },
    })
    const payload = data?.data ?? data ?? {}
    return {
      credits: Array.isArray(payload.credits) ? payload.credits : [],
      offsets: Array.isArray(payload.offsets) ? payload.offsets : [],
      buybacks: Array.isArray(payload.buybacks) ? payload.buybacks : [],
      openInvoices: Array.isArray(payload.openInvoices) ? payload.openInvoices : [],
    }
  },

  createBuyback: async (payload: CreateBuybackPayload) => {
    const { data } = await api.post('/sales/buybacks', payload)
    return data
  },

  getBuyback: async (id: string) => {
    const { data } = await api.get(`/sales/buybacks/${encodeURIComponent(id)}`)
    return data?.data ?? data
  },

  cancelBuyback: async (id: string, reason: string) => {
    const { data } = await api.post(`/sales/buybacks/${encodeURIComponent(id)}/cancel`, { reason })
    return data
  },

  applyCustomerOffset: async (payload: {
    creditId: string
    date: string
    lines: Array<{ invoiceId: string; amount: number }>
    notes?: string
  }) => {
    const { data } = await api.post('/sales/customer-credits/offsets', payload)
    return data
  },

  refundCustomerCredit: async (payload: {
    creditId: string
    date: string
    amount: number
    paymentMethod: string
    bankAccountId?: string
    notes?: string
  }) => {
    const { data } = await api.post('/sales/customer-credits/refunds', payload)
    return data
  },

  getCustomerOffset: async (id: string) => {
    const { data } = await api.get(`/sales/customer-credits/offsets/${encodeURIComponent(id)}`)
    return data?.data ?? data
  },

  cancelCustomerOffset: async (id: string, reason: string) => {
    const { data } = await api.post(`/sales/customer-credits/offsets/${encodeURIComponent(id)}/cancel`, { reason })
    return data
  },
}

export default salesService
