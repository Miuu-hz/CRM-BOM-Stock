import { useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { FileText } from 'lucide-react'
import { DocModal, DocBand, DocSection, FieldGrid, ItemsTable, TotalsBox, DocFooter, btnClose } from '../common/DocModal'
import type { DraftInvoicePreview } from '../../types/salesPhase2'

/** api = ฟังก์ชันที่ T8 ต่อให้ (GET /sales/sales-orders/:id/draft-invoice) */
export interface DraftInvoiceApi {
  getDraftInvoice: (salesOrderId: string) => Promise<DraftInvoicePreview>
}

const d10 = (s?: string | null) => (s ? String(s).slice(0, 10) : '')

export function DraftInvoicePreviewModal({ salesOrderId, onClose, api }: {
  salesOrderId: string
  onClose: () => void
  api: DraftInvoiceApi
}) {
  const { t } = useTranslation()
  const [data, setData] = useState<DraftInvoicePreview | null>(null)
  const [error, setError] = useState('')

  useEffect(() => {
    let alive = true
    api.getDraftInvoice(salesOrderId)
      .then(r => { if (alive) setData(r) })
      .catch((e: any) => { if (alive) setError(e?.response?.data?.message || e?.message || t('sales.draftInvoice.loadFailed', 'โหลดร่างใบแจ้งหนี้ไม่สำเร็จ')) })
    return () => { alive = false }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [salesOrderId])

  return (
    <DocModal
      title={t('sales.draftInvoice.title', 'ร่างใบแจ้งหนี้')}
      onClose={onClose}
      footer={<DocFooter left={<button type="button" onClick={onClose} className={btnClose}>{t('common.close', 'ปิด')}</button>} />}
    >
      {/* ป้ายร่าง: ชัดเจนว่าไม่ใช่ใบกำกับภาษี และไม่แสดงเลขที่ภาษีใด ๆ */}
      <div role="note" className="rounded-xl border-2 border-dashed border-warning/60 bg-[var(--warning)]/10 px-4 py-3 text-center">
        <p className="text-sm font-bold text-[var(--fg-1)]">{t('sales.draftInvoice.badge', 'ร่าง ยังไม่ใช่ใบกำกับภาษี')}</p>
        <p className="text-xs text-[var(--fg-3)] mt-0.5">{t('sales.draftInvoice.hint', 'ใบแจ้งหนี้จริงจะออกอัตโนมัติเมื่อยืนยันส่งของ (DO)')}</p>
      </div>

      {error ? (
        <p className="text-sm text-danger text-center py-6">{error}</p>
      ) : !data ? (
        <p className="text-xs text-[var(--fg-4)] text-center py-6">{t('common.loading', 'กำลังโหลด...')}</p>
      ) : (
        <>
          <DocBand icon={FileText} number={data.soNumber} party={data.customer?.name || data.customer?.customer_name} />
          <FieldGrid fields={[
            { label: t('sales.draftInvoice.orderDate', 'วันที่สั่งซื้อ'), value: d10(data.orderDate) },
            { label: t('sales.draftInvoice.deliveryDate', 'กำหนดส่ง'), value: d10(data.deliveryDate) },
            { label: t('sales.draftInvoice.dueDate', 'ครบกำหนดชำระ'), value: d10(data.dueDate) },
            { label: t('sales.draftInvoice.previewNo', 'เลขที่ร่าง'), value: data.previewNumber },
          ]} />
          <DocSection title={t('sales.draftInvoice.items', 'รายการ')}>
            <ItemsTable
              rows={data.items.map(i => ({
                name: i.productName,
                sub: i.sku || undefined,
                qty: i.quantity,
                unit: i.unit || undefined,
                price: i.unitPrice,
                discount: i.discountPercent ? `${i.discountPercent}%` : '-',
                amount: i.totalPrice,
              }))}
              labels={{
                no: '#', item: t('sales.draftInvoice.col.item', 'รายการ'), qty: t('sales.draftInvoice.col.qty', 'จำนวน'),
                unit: t('sales.draftInvoice.col.unit', 'หน่วย'), price: t('sales.draftInvoice.col.price', 'ราคา/หน่วย'),
                discount: t('sales.draftInvoice.col.discount', 'ส่วนลด'), amount: t('sales.draftInvoice.col.amount', 'จำนวนเงิน'),
                empty: t('sales.draftInvoice.empty', 'ไม่มีรายการ'),
              }}
            />
          </DocSection>
          <TotalsBox
            rows={[
              { label: t('sales.draftInvoice.subtotal', 'รวมก่อนภาษี'), value: data.subtotal },
              ...(data.discountAmount > 0 ? [{ label: t('sales.draftInvoice.discount', 'ส่วนลด'), value: data.discountAmount, sign: '-' as const }] : []),
              ...(data.extraChargeAmount > 0 ? [{ label: data.extraChargeLabel || t('sales.draftInvoice.extra', 'ค่าขนส่ง/อื่น ๆ'), value: data.extraChargeAmount }] : []),
              { label: t('sales.draftInvoice.vat', 'ภาษีมูลค่าเพิ่ม'), value: data.grossTaxAmount },
              { label: t('sales.draftInvoice.total', 'ยอดรวม'), value: data.totalAmount },
              ...(data.advanceAppliedAmount > 0 ? [{ label: t('sales.draftInvoice.advance', 'หักเงินรับล่วงหน้า'), value: data.advanceAppliedAmount, sign: '-' as const }] : []),
            ]}
            grand={{ label: t('sales.draftInvoice.balance', 'คงเหลือต้องชำระ'), value: data.balanceAmount }}
          />
          {data.notes && <p className="text-xs text-[var(--fg-3)]">{data.notes}</p>}
        </>
      )}
    </DocModal>
  )
}

export default DraftInvoicePreviewModal
