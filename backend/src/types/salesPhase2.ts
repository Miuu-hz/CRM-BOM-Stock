// Shared types & error class for Sales Phase 2 (Stock Reservation + Billing at DO)
// and Phase 3 (Advance Payment). Types and SalesPhase2Error only — no runtime logic.

export class SalesPhase2Error extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public details?: any
  ) {
    super(message)
    this.name = 'SalesPhase2Error'
  }
}

export type AdvanceSettlementChoice = 'REFUND' | 'CUSTOMER_CREDIT'
export type CreditNoteSettlementChoice = 'AR_OFFSET' | 'CUSTOMER_CREDIT' | 'REFUND'
export type AdvanceReceiptPaymentMethod =
  | 'CASH'
  | 'TRANSFER'
  | 'BANK_TRANSFER'
  | 'CHEQUE'
  | 'CREDIT_CARD'
  | 'QR'
  | 'PROMPTPAY'
export type AdvanceReceiptStatus =
  | 'ISSUED'
  | 'PARTIAL_APPLIED'
  | 'APPLIED'
  | 'CREDITED'
  | 'CANCELLED'
export type SOEditChangeDirection = 'UP' | 'DOWN' | 'SAME'

export interface ShortfallSummaryItem {
  soItemId: string
  stockItemId: string
  sku: string
  itemName: string
  orderedQty: number
  orderedUnit: string
  requiredBaseQty: number
  onHandQty: number
  reservedQty: number
  availableQty: number
  shortfallQty: number
  baseUnit: string
}

export interface StockAvailabilityRow {
  stockItemId: string
  sku?: string
  name?: string
  baseUnit: string
  onHandQty: number
  reservedQty: number
  availableQty: number
}

export interface ExcessAdvanceAction {
  settlementChoice: AdvanceSettlementChoice
  paymentMethod?: string
  bankAccountId?: string | null
  paymentReference?: string | null
  creditDate?: string
  notes?: string | null
}

export interface ConfirmedSOEditItemInput {
  id?: string
  stockItemId?: string | null
  productId?: string | null
  itemCode?: string
  productName?: string
  description?: string
  quantity: number
  unit?: string
  unitPrice: number
  discountPercent?: number
  notes?: string | null
}

export interface ConfirmedSOEditPayload {
  deliveryDate?: string | null
  dueDate?: string | null
  customerPoNumber?: string | null
  taxRate?: number
  vatInclusive?: boolean | number
  discountAmount?: number
  extraChargeAmount?: number
  extraChargeLabel?: string | null
  notes?: string | null
  reason: string
  items: ConfirmedSOEditItemInput[]
  excessAdvanceAction?: ExcessAdvanceAction
}

export interface ConfirmedSOEditResult {
  pending_approval?: boolean
  request_number?: string
  approvalRequestId?: string | null
  message?: string
  salesOrder?: any
  data?: any
  shortfall?: ShortfallSummaryItem[]
  editLogId?: string
  advanceCreditNotes?: any[]
}

export interface DraftInvoicePreviewItem {
  salesOrderItemId?: string
  stockItemId?: string | null
  productName: string
  sku?: string | null
  quantity: number
  deliveredQty?: number
  remainingQty?: number
  unit?: string | null
  unitPrice: number
  discountPercent?: number
  totalPrice: number
}

export interface DraftInvoicePreview {
  isDraftPreview: true
  previewNumber: string
  salesOrderId: string
  soNumber: string
  customer: any
  items: DraftInvoicePreviewItem[]
  subtotal: number
  discountAmount: number
  extraChargeAmount: number
  extraChargeLabel?: string | null
  taxRate?: number
  vatInclusive?: boolean | number
  grossTaxAmount: number
  advanceAppliedAmount: number
  advanceBaseAmount?: number
  advanceVatAmount: number
  taxAmount: number
  totalAmount: number
  balanceAmount: number
  orderDate?: string
  deliveryDate?: string | null
  dueDate?: string | null
  notes?: string | null
}

export interface CreateDOLineInput {
  salesOrderItemId: string
  quantity: number
}

export interface CreateDOPayload {
  deliveryDate?: string
  driverName?: string
  vehiclePlate?: string
  shippingAddress?: string
  deliveryAddress?: string
  notes?: string
  autoConfirm?: boolean
  items?: CreateDOLineInput[]
}

export interface ConfirmDOLineInput {
  deliveryOrderItemId?: string
  salesOrderItemId?: string
  quantity: number
}

export interface ConfirmDOPayload {
  deliveryDate?: string
  driverName?: string
  vehiclePlate?: string
  notes?: string
  createBackorder?: boolean
  items?: ConfirmDOLineInput[]
}

export interface DOStockShortageItem {
  stockItemId: string
  sku: string
  itemName: string
  needBaseQty: number
  onHandQty: number
  shortQty: number
  baseUnit: string
}

export interface ConfirmDOResult {
  deliveryOrder: any
  invoice: any | null
  advanceAppliedAmount: number
  alreadyInvoicedLegacy?: boolean
}

export interface CreateAdvanceReceiptPayload {
  amount: number
  receiptDate?: string
  paymentMethod: string
  bankAccountId?: string | null
  paymentReference?: string | null
  notes?: string | null
}

export interface AdvanceApplicationRow {
  id: string
  tenant_id: string
  advance_receipt_id: string
  sales_order_id: string
  invoice_id: string
  applied_base: number
  applied_vat: number
  applied_total: number
  journal_entry_id?: string | null
  status: 'ACTIVE' | 'REVERSED'
  reversed_at?: string | null
  created_at?: string
  advance_number?: string
  invoice_number?: string
}

export interface AdvanceReceiptRow {
  id: string
  tenant_id: string
  advance_number: string
  sales_order_id: string
  customer_id: string
  receipt_date: string
  payment_method: AdvanceReceiptPaymentMethod | string
  payment_reference?: string | null
  bank_account_id?: string | null
  subtotal_amount: number
  tax_rate: number
  vat_inclusive: number
  tax_amount: number
  total_amount: number
  applied_amount: number
  credited_amount: number
  remaining_amount: number
  remaining_base: number
  remaining_vat: number
  status: AdvanceReceiptStatus
  journal_entry_id?: string | null
  cancel_reason?: string | null
  cancelled_at?: string | null
  cancelled_by?: string | null
  notes?: string | null
  created_by?: string | null
  created_at?: string
  updated_at?: string
  so_number?: string
  customer_name?: string
  customer_code?: string
  customer_tax_id?: string | null
  customer_address?: string | null
  bank_name?: string | null
  bank_account_number?: string | null
  applications?: AdvanceApplicationRow[]
}

export interface AdvanceApplicationSummary {
  orderedAmount: number
  invoicedAmount: number
  unbilledAmount: number
  advanceReceivedAmount: number
  advanceAppliedAmount: number
  advanceRemainingAmount: number
  maxReceivableAdvance: number
}

export interface CreateAdvanceCreditNotePayload {
  amount: number
  creditDate?: string
  reasonCode: string
  reason: string
  settlementChoice: AdvanceSettlementChoice
  paymentMethod?: string
  bankAccountId?: string | null
  paymentReference?: string | null
  notes?: string | null
}

export interface SalesOrderEditLogEntry {
  id: string
  editedBy: string
  editedByName?: string | null
  editedAt: string
  approvalRequestId?: string | null
  changeDirection: SOEditChangeDirection
  oldTotal: number
  newTotal: number
  reason?: string | null
  before: { header: any; items: any[] }
  after: { header: any; items: any[] }
}
