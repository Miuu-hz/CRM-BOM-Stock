// ═══════════════════════════════════════════════════════════════
// Phopy ERP — Unified Bill Template stylesheet
// SINGLE SOURCE OF TRUTH for print CSS.
//
// UnifiedBillTemplate.tsx renders this as an inline <style> tag so the
// component works both:
//   1) mounted normally in the app (BillViewer / BillPreviewDemo), and
//   2) rendered via ReactDOMServer.renderToStaticMarkup() into a bare
//      print-window HTML string (no bundler CSS, no hydration) — this is
//      how Sales/Purchase/Cashier print buttons will consume it.
//
// Do NOT duplicate this into a separate .css file — that was the exact
// problem this phase was asked to fix (17 hand-written print templates +
// 2 copies of CSS). Edit only here.
// ═══════════════════════════════════════════════════════════════
export const BILL_CSS = `
@import url('https://fonts.googleapis.com/css2?family=Sarabun:wght@400;500;600;700;800&family=IBM+Plex+Mono:wght@400;500&display=swap');

/* ── Screen wrapper ── */
.unified-bill-container {
  padding: 28px;
  background: var(--bg, #F0ECE2);
  min-height: 100vh;
  font-family: 'Sarabun', 'IBM Plex Sans Thai', system-ui, sans-serif;
}

.bill-toolbar {
  display: flex;
  gap: 12px;
  margin-bottom: 24px;
  padding: 14px 18px;
  background: var(--surface, #F8F5EE);
  border-radius: 12px;
  border: 1px solid var(--border, #DEDACF);
  flex-wrap: wrap;
  align-items: center;
}

/* ═══════════════════════════════════
   PAPER BASE
═══════════════════════════════════ */
.unified-bill-paper {
  background: #ffffff;
  color: #1f2430;
  margin: 0 auto;
  box-shadow:
    0 0 0 1px rgba(0, 0, 0, 0.06),
    0 4px 24px rgba(0, 0, 0, 0.10),
    0 12px 48px rgba(0, 0, 0, 0.06);
  font-family: 'Sarabun', 'IBM Plex Sans Thai', system-ui, sans-serif;
  font-size: 13px;
  line-height: 1.55;
  position: relative;
}

.bill-a4 { width: 210mm; min-height: 297mm; padding: 13mm; }
.bill-a5 { width: 148mm; min-height: 210mm; padding: 10mm; }
.bill-thermal {
  width: 80mm;
  padding: 6mm 5mm;
  font-size: 11px;
  box-shadow:
    0 0 0 1px rgba(0, 0, 0, 0.08),
    0 4px 16px rgba(0, 0, 0, 0.12);
}

/* ═══════════════════════════════════
   HEADER — โลโก้ซ้าย / ชื่อเอกสารขวา
═══════════════════════════════════ */
.bill-header {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 20px;
  margin-bottom: 14px;
}

.bill-brand { display: flex; align-items: center; gap: 11px; }
.bill-logo-img,
.bill-logo-box {
  width: 52px;
  height: 52px;
  border-radius: 12px;
  display: block;
  object-fit: contain;
  flex-shrink: 0;
}
.bill-logo-box {
  border: 2px solid var(--theme-color, #3949E5);
  display: flex;
  align-items: center;
  justify-content: center;
  font-weight: 800;
  font-size: 18px;
  color: var(--theme-color, #3949E5);
  background: color-mix(in oklab, var(--theme-color, #3949E5) 7%, white);
}
.bill-brand-text { line-height: 1.3; }
.bill-brand-name { font-weight: 800; font-size: 16px; color: #1f2430; }
.bill-free-tag {
  display: inline-block;
  background: #eef1ff;
  color: #3949E5;
  border: 1px solid #ccd3ff;
  border-radius: 5px;
  padding: 1px 7px;
  font-size: 10px;
  font-weight: 700;
  margin-top: 3px;
}

.bill-title-block { text-align: right; }
.bill-draft-label { color: #7b8394; font-size: 11px; }
.bill-title-th {
  font-size: 26px;
  font-weight: 800;
  letter-spacing: .3px;
  color: var(--theme-color, #3949E5);
  margin-top: 2px;
  white-space: nowrap;
}
.bill-title-en {
  font-size: 10px;
  color: #888888;
  margin-top: 2px;
  text-transform: uppercase;
  letter-spacing: 2px;
}
.bill-status-badge {
  margin-top: 6px;
  padding: 2px 10px;
  border-radius: 20px;
  font-size: 10.5px;
  font-weight: 600;
  display: inline-block;
}
.bill-status-badge[data-status="DRAFT"]       { background: var(--warning-soft); color: var(--warning); }
.bill-status-badge[data-status="CONFIRMED"]   { background: var(--success-soft); color: var(--success); }
.bill-status-badge[data-status="COMPLETED"]   { background: var(--info-soft); color: var(--info); }
.bill-status-badge[data-status="CANCELLED"]   { background: var(--danger-soft); color: var(--danger); }
.bill-status-badge[data-status="PLANNED"]     { background: var(--info-soft); color: var(--info); }
.bill-status-badge[data-status="IN_PROGRESS"] { background: var(--warning-soft); color: var(--warning); }
.bill-status-badge[data-status="ON_HOLD"]     { background: var(--warning-soft); color: var(--warning); }

/* ═══════════════════════════════════
   HEAD GRID — ผู้ขาย | คู่ค้า | ข้อมูลเอกสาร
═══════════════════════════════════ */
.bill-head-grid {
  display: grid;
  grid-template-columns: 1fr 1fr 250px;
  gap: 14px;
  align-items: start;
  margin-bottom: 18px;
}

.bill-party-col { font-size: 12px; }
.bill-party-col .party-row { display: grid; grid-template-columns: 62px 1fr; gap: 6px; margin-bottom: 3px; }
.bill-party-col .k { color: #7b8394; }
.bill-party-col .nm { font-weight: 700; color: #1f2430; }

.bill-meta-col {
  background: #f7f8fb;
  border: 1px solid #e3e6ec;
  border-radius: 10px;
  padding: 11px 13px;
  font-size: 12px;
}
.bill-meta-col .meta-row { display: flex; justify-content: space-between; gap: 10px; margin-bottom: 4px; }
.bill-meta-col .k { color: #7b8394; }
.bill-meta-col .v { font-weight: 600; text-align: right; color: #1f2430; }
.bill-meta-col hr { border: 0; border-top: 1px solid #e3e6ec; margin: 9px 0; }

/* ═══════════════════════════════════
   ITEMS TABLE
═══════════════════════════════════ */
.bill-items-section { margin-bottom: 18px; }

.bill-items-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12.5px;
}

.bill-items-table th {
  padding: 9px 8px;
  text-align: right;
  font-size: 11px;
  font-weight: 600;
  color: #ffffff;
  white-space: nowrap;
  border-bottom: none;
}
.bill-items-table thead tr th:first-child { text-align: left; border-radius: 6px 0 0 6px; }
.bill-items-table thead tr th:last-child  { border-radius: 0 6px 6px 0; }

.bill-items-table td {
  padding: 9px 8px;
  border-bottom: 1px solid #f3f3f3;
  vertical-align: top;
  color: #1a1a1a;
  text-align: right;
}
.bill-items-table td.col-item { text-align: left; }
.bill-items-table tbody tr:nth-child(even) td { background: #fafafa; }
.bill-items-table tbody tr:last-child td   { border-bottom: 2px solid #e5e7eb; }

.col-item  { min-width: 170px; }
.col-qty   { width: 58px; }
.col-unit  { width: 50px; text-align: center !important; }
.col-price, .col-discount, .col-vat, .col-total, .col-wht { width: 84px; }
.col-total { font-weight: 600; }
.col-wht   { width: 60px; }

.item-nm { font-weight: 600; }
.item-desc {
  display: block;
  font-size: 10.5px;
  color: #999999;
  margin-top: 2px;
}

/* ═══════════════════════════════════
   SUMMARY
═══════════════════════════════════ */
.bill-summary-section {
  display: grid;
  grid-template-columns: 1fr 280px;
  gap: 20px;
  margin-bottom: 0;
  align-items: start;
}

.bill-summary-left { font-size: 12px; }
.summary-line { display: grid; grid-template-columns: 1fr auto; gap: 12px; padding: 4px 0; }
.summary-line .lbl { color: #4a5262; }
.summary-line.discount { color: #dc2626; }
.summary-line.words { font-weight: 600; color: #1f2430; }

.bill-notes {
  margin-top: 8px;
  padding: 10px 14px;
  background: #fafafa;
  border-radius: 7px;
  border: 1px solid #eeeeee;
  font-size: 12px;
  color: #444444;
}
.bill-notes-label { font-weight: 700; margin-bottom: 3px; color: #333333; }

.bill-payment-method {
  margin-top: 10px;
  padding: 9px 14px;
  background: #eff6ff;
  border-radius: 7px;
  border-left: 3px solid #3949E5;
  font-size: 12px;
}

.bill-summary-box {
  background: #f7f8fb;
  border: 1px solid #e3e6ec;
  border-radius: 10px;
  padding: 13px 15px;
}
.summary-row {
  display: flex;
  justify-content: space-between;
  align-items: baseline;
  gap: 10px;
  margin-bottom: 6px;
  font-size: 12px;
  color: #4a5262;
}
.summary-row:last-child { margin-bottom: 0; }
.summary-row .big { font-size: 21px; font-weight: 800; }
.summary-row .small { font-size: 12px; color: #4a5262; }
.summary-row.total {
  padding: 8px 10px;
  margin: 6px -10px -6px;
  border-radius: 8px;
  font-size: 15px;
  font-weight: 800;
}

/* ═══════════════════════════════════
   PAYMENT INFO + QR — ใต้ยอดรวม ก่อนหมายเหตุ
═══════════════════════════════════ */
.bill-pay-section {
  display: grid;
  grid-template-columns: 1fr auto;
  align-items: center;
  gap: 16px;
  margin-top: 16px;
  background: #f7f8fb;
  border: 1px solid #e3e6ec;
  border-radius: 10px;
  padding: 13px 15px;
}
.bill-pay-section > div:first-child {
  min-width: 0;
}
.bill-section-heading { font-weight: 700; font-size: 12px; margin-bottom: 7px; color: #1f2430; }
.pay-row { display: flex; align-items: center; gap: 8px; font-size: 12px; margin-bottom: 3px; }
.pay-row .k { color: #7b8394; flex: 0 0 65px; }
.pay-row .v { font-weight: 600; color: #1f2430; flex: 1 1 auto; text-align: left; word-break: break-word; }
.pay-row .pay-account { font-size: 15px; font-weight: 800; letter-spacing: .5px; }

.bill-pay-qr { text-align: center; }
.bill-pay-qr img {
  width: 112px; height: 112px; display: block; margin: 0 auto;
  border: 5px solid #fff; outline: 1px solid #e3e6ec; border-radius: 6px;
}
.qr-box {
  width: 96px; height: 96px;
  border: 2px dashed #d1d5db;
  display: flex; align-items: center; justify-content: center;
  font-size: 20px; color: #aaaaaa; margin: 0 auto; border-radius: 8px;
}
.pay-qr-cap { font-size: 10px; color: #7b8394; margin-top: 4px; }
/* QR โอนเงิน + QR ดูใบเสร็จออนไลน์ วางคู่กัน (มีตัวเดียวก็อยู่กลางเอง) */
.bill-pay-qr-pair { display: flex; justify-content: center; gap: 12px; flex-shrink: 0; }
.bill-pay-qr-pair .bill-pay-qr img { width: 96px; height: 96px; }

/* ═══════════════════════════════════
   NOTES / SIGNATURES
═══════════════════════════════════ */
.bill-notes-block { margin-top: 18px; font-size: 12px; }

.bill-footer { border-top: none; padding-top: 0; margin-top: 18px; font-size: 12px; }
.bill-signatures {
  display: grid;
  gap: 14px;
  margin-top: 10px;
  /* จับหัวกล่อง ไม่ใช่ก้น — ช่องแรกมีบรรทัดวันที่เกินมา ถ้าจับก้นเส้นประจะไม่ตรงกัน */
  align-items: start;
}
.signature-box { text-align: center; }
.signature-line { border-bottom: 1px dotted #aab; height: 40px; margin-bottom: 6px; }
.signature-label { font-size: 11px; color: #7b8394; }
.signature-date  { font-size: 10px; color: #aaaaaa; margin-top: 3px; }

.bill-footer-info {
  text-align: center;
  margin-top: 20px;
  padding-top: 10px;
  border-top: 1px dashed #e0e0e0;
  font-size: 10.5px;
  color: #bbbbbb;
  line-height: 1.8;
}

/* ═══════════════════════════════════
   THERMAL 80mm — RECEIPT LAYOUT (ไม่ใช้ head-grid/table แบบ A4)
═══════════════════════════════════ */
.receipt-center { text-align: center; }
.receipt-logo { width: 44px; height: 44px; border-radius: 10px; margin: 0 auto 5px; display: block; }
.receipt-logo.bill-logo-box { display: flex; }
.receipt-name { font-weight: 800; font-size: 13px; }
.receipt-free-tag { font-size: 9.5px; }
.receipt-divider { border-top: 1px dashed #9aa; margin: 7px 0; }
.receipt-row { display: flex; justify-content: space-between; gap: 8px; }
.receipt-item { margin-bottom: 5px; }
.receipt-item-note { font-size: 10.5px; color: #4b5563; padding-left: 4px; font-style: italic; }
.bill-thermal .receipt-item-note { font-size: 11px; color: #000000; font-weight: 700; font-style: normal; }
.receipt-total-row { font-size: 14px; font-weight: 800; }
.receipt-pay { background: #f2f4f8; border-radius: 6px; padding: 6px 8px; margin: 7px 0; font-size: 10.5px; }
.receipt-qr { width: 96px; height: 96px; display: block; margin: 5px auto 0; }
.receipt-qr-placeholder {
  width: 80px; height: 80px; margin: 5px auto 0;
  border: 2px dashed #d1d5db; display: flex; align-items: center; justify-content: center;
  color: #aaaaaa; font-size: 16px; border-radius: 6px;
}

/* ═══════════════════════════════════
   PRINT MEDIA
═══════════════════════════════════ */
@media print {
  .no-print { display: none !important; }
  .unified-bill-container { padding: 0; background: white; min-height: unset; }
  .unified-bill-paper { box-shadow: none; margin: 0; }
  .bill-a4 { width: 100%; max-width: 210mm; padding: 13mm; }
  @page { size: A4 portrait; margin: 7mm; }
  .bill-items-table tbody tr:nth-child(even) td,
  .summary-row.total,
  .wo-progress-fill,
  .wo-materials-table th,
  .wo-materials-table tbody tr:nth-child(even) td,
  .wo-summary-card.highlight {
    -webkit-print-color-adjust: exact;
    print-color-adjust: exact;
  }
}
/* ความยาวหน้ากระดาษ 80mm ตั้งตอนสั่งพิมพ์ใน utils/printBill.ts → fitThermalPage() ตามความสูงจริงของบิล
   (เดิม size: 80mm auto ไม่ถูกต้องตามสเปก เบราว์เซอร์ทิ้งแล้วใช้ A4 → บิลยาวถูกแบ่งหน้าและโดนตัด) */
@media print and (max-width: 82mm) {
  .unified-bill-paper { width: 80mm; box-shadow: none; }
}

/* ═══════════════════════════════════
   RESPONSIVE (screen preview < 768px)
═══════════════════════════════════ */
/* :not(.is-paged) = หน้าต่างพิมพ์ที่แบ่งหน้าแล้ว (utils/billPaginate.ts) ต้องคงเลย์เอาต์กระดาษ ไม่งั้นวัดความสูงบนมือถือผิด */
@media screen and (max-width: 768px) {
  .unified-bill-container:not(.is-paged) { padding: 12px; }
  .unified-bill-container:not(.is-paged) .bill-a4, .unified-bill-container:not(.is-paged) .bill-a5 { width: 100%; padding: 16px; }
  .unified-bill-container:not(.is-paged) .bill-header { flex-direction: column; gap: 14px; }
  .unified-bill-container:not(.is-paged) .bill-head-grid, .unified-bill-container:not(.is-paged) .bill-summary-section, .unified-bill-container:not(.is-paged) .bill-pay-section { grid-template-columns: 1fr; }
  .unified-bill-container:not(.is-paged) .bill-signatures { grid-template-columns: repeat(2, 1fr) !important; }
}

/* ═══════════════════════════════════════════════════════════════
   ใบสั่งงาน / WORK ORDER — ใช้คู่กับ bill-a4/a5/thermal ตามปกติ
═══════════════════════════════════════════════════════════════ */
.wo-priority {
  display: inline-block; padding: 2px 10px; border-radius: 20px;
  font-size: 10.5px; font-weight: 700; letter-spacing: 0.3px;
}
.wo-priority[data-priority="URGENT"] { background: var(--danger-soft); color: var(--danger); }
.wo-priority[data-priority="HIGH"]   { background: var(--warning-soft); color: var(--warning); }
.wo-priority[data-priority="NORMAL"] { background: var(--info-soft); color: var(--info); }
.wo-priority[data-priority="LOW"]    { background: var(--surface-2); color: var(--fg-3); }

.wo-summary-grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 10px; margin-bottom: 20px; }
.wo-summary-card { padding: 12px 14px; border: 1.5px solid #e5e7eb; border-radius: 8px; text-align: center; background: #fafafa; }
.wo-summary-card.highlight {
  border-color: color-mix(in oklab, var(--theme-color, #3949E5) 30%, white);
  background: color-mix(in oklab, var(--theme-color, #3949E5) 5%, white);
}
.wo-summary-label { font-size: 9.5px; color: #888888; font-weight: 700; text-transform: uppercase; letter-spacing: 0.5px; margin-bottom: 5px; }
.wo-summary-value { font-size: 20px; font-weight: 800; color: var(--theme-color, #3949E5); line-height: 1; }
.wo-summary-unit { font-size: 10.5px; color: #777777; margin-top: 3px; }

.wo-progress-container { margin-bottom: 18px; }
.wo-progress-label { display: flex; justify-content: space-between; font-size: 11px; color: #666666; margin-bottom: 5px; }
.wo-progress-bar { height: 10px; background: var(--surface-2, #e5e7eb); border-radius: 5px; overflow: hidden; }
.wo-progress-fill { height: 100%; border-radius: 5px; background: var(--theme-color, #3949E5); }
.wo-progress-fill[data-complete="true"] { background: var(--success, #16a34a); }

.wo-materials-section { margin-bottom: 20px; }
.wo-materials-section h3 {
  font-size: 11px; font-weight: 700; text-transform: uppercase; letter-spacing: 1px;
  color: var(--theme-color, #3949E5); margin: 0 0 10px 0; padding-bottom: 6px; border-bottom: 1.5px solid #eeeeee;
}
.wo-materials-table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
.wo-materials-table th {
  padding: 8px 10px; font-size: 10.5px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.5px; color: #ffffff; white-space: nowrap;
}
.wo-materials-table thead tr th:first-child { border-radius: 5px 0 0 5px; }
.wo-materials-table thead tr th:last-child  { border-radius: 0 5px 5px 0; }
.wo-materials-table td { padding: 9px 10px; border-bottom: 1px solid #f0f0f0; vertical-align: middle; color: #1a1a1a; }
.wo-materials-table tbody tr:nth-child(even) td { background: #fafafa; }
.wo-materials-table tbody tr:last-child td { border-bottom: 2px solid #e5e7eb; }

.wo-col-no     { width: 32px; text-align: center; }
.wo-col-name   { text-align: left; min-width: 150px; }
.wo-col-req    { width: 80px; text-align: right; }
.wo-col-unit   { width: 56px; text-align: center; }
.wo-col-stock  { width: 96px; text-align: center; }
.wo-col-issued { width: 80px; text-align: center; }
.wo-col-check  { width: 48px; text-align: center; }

.wo-stock-ok       { color: #16a34a; font-weight: 600; }
.wo-stock-short    { color: #dc2626; font-weight: 600; }
.wo-stock-mismatch { color: #d97706; }
.wo-stock-unknown  { color: #9ca3af; }

.wo-check-box { width: 16px; height: 16px; border: 1.5px solid #999999; border-radius: 3px; display: inline-block; vertical-align: middle; }

.wo-instructions {
  padding: 12px 14px; background: #fffbeb; border: 1.5px solid #fcd34d;
  border-left-width: 4px; border-left-color: #f59e0b; border-radius: 8px; margin-bottom: 16px;
}
.wo-instructions-label { font-size: 10px; font-weight: 700; color: #92400e; text-transform: uppercase; letter-spacing: 0.6px; margin-bottom: 5px; }
.wo-instructions-text { font-size: 12.5px; color: #444444; line-height: 1.7; white-space: pre-line; }

/* ── Thermal 80mm overrides for WORK_ORDER fallback (ตารางย่อ ไม่ใช่ receipt layout) ── */
.bill-thermal .bill-header { flex-direction: column; align-items: center; text-align: center; }
.bill-thermal .bill-title-th { font-size: 15px; }
.bill-thermal .bill-head-grid { grid-template-columns: 1fr; }
.bill-thermal .wo-summary-grid { grid-template-columns: repeat(2, 1fr); gap: 6px; margin-bottom: 10px; }
.bill-thermal .wo-summary-card { padding: 7px 9px; border-radius: 5px; border-width: 1px; }
.bill-thermal .wo-summary-value { font-size: 15px; }
.bill-thermal .wo-col-stock, .bill-thermal .wo-col-issued { display: none; }

/* ═══════════════════════════════════════════════════════════════
   THERMAL 80mm — ความเข้ม (รอบ 2: พิมพ์จริงแล้วยังจาง)
   เครื่องพิมพ์ความร้อนจิ้มจุดหรือไม่จิ้มเท่านั้น ไม่มีเฉดเทา
   ตัวอักษรบางหรือสีเทาจะถูก dither เป็นจุดห่าง ๆ = อ่านแทบไม่ออก
   วิธีที่ได้ผลจริงคือ "เพิ่มจำนวนพิกเซลดำต่อตัวอักษร":
     ดำสนิท + ตัวหนา + ตัวใหญ่ขึ้น + ปิด anti-alias + เต็มหน้ากระดาษ
   ใช้เฉพาะ .bill-thermal — A4/A5 ที่พิมพ์เลเซอร์ไม่กระทบ
═══════════════════════════════════════════════════════════════ */
.bill-thermal,
.bill-thermal * {
  color: #000000 !important;
  -webkit-print-color-adjust: exact;
  print-color-adjust: exact;
  /* ปิด anti-alias: ขอบตัวอักษรแบบไล่เฉดเทาคือสิ่งที่ถูก dither จนจาง */
  -webkit-font-smoothing: none;
  -moz-osx-font-smoothing: grayscale;
  text-rendering: geometricPrecision;
}

/* ใช้พื้นที่กระดาษให้เต็ม — ยิ่งตัวใหญ่ ยิ่งมีพิกเซลดำต่อตัวอักษรมาก */
.bill-thermal {
  padding: 3mm 2mm;
  font-size: 13.5px;
  font-weight: 700;
  line-height: 1.45;
  letter-spacing: 0.1px;
}

/* ถมตัวอักษรให้หนาขึ้นอีกด้วยเงาทับตำแหน่งเดิม — ได้ผลกับ print pipeline
   ที่ไม่สน -webkit-text-stroke (ใช้ทั้งคู่เพื่อกินทุกเบราว์เซอร์) */
.bill-thermal * {
  text-shadow: 0 0 0.01px #000000;
  -webkit-text-stroke: 0.28px #000000;
}

.bill-thermal .receipt-name { font-weight: 900; font-size: 17px; letter-spacing: 0.3px; }
.bill-thermal .receipt-row { font-weight: 700; }
.bill-thermal .receipt-item { font-weight: 800; margin-bottom: 6px; }
.bill-thermal .receipt-free-tag { font-weight: 700; font-size: 11px; }

.bill-thermal .receipt-total-row {
  font-weight: 900;
  font-size: 18px;
  -webkit-text-stroke: 0.55px #000000;
  border-top: 3px solid #000000;
  border-bottom: 3px solid #000000;
  padding: 5px 0;
  margin: 7px 0;
}

/* เส้นคั่น: จุดไข่ปลาสีเทาแทบไม่ติดกระดาษ ใช้เส้นทึบดำหนา */
.bill-thermal .receipt-divider {
  border-top: 2.5px solid #000000;
  margin: 8px 0;
}

/* กล่องวิธีชำระเงิน: พื้นเทาอ่อนไม่ติดกระดาษความร้อน ใช้กรอบดำหนาแทน */
.bill-thermal .receipt-pay {
  background: transparent !important;
  border: 2.5px solid #000000;
  border-radius: 3px;
  padding: 6px 8px;
  font-size: 13px;
  font-weight: 800;
}

.bill-thermal .receipt-qr-placeholder { border: 3px solid #000000; font-weight: 800; }
/* QR 2 ตัวเรียงข้างกัน (โอนเงิน + ดูใบเสร็จ) — มีตัวเดียวก็อยู่กลางเอง */
.receipt-qr-pair { display: flex; justify-content: center; gap: 8px; margin-top: 6px; }
.receipt-qr-cell { text-align: center; }
.receipt-qr-label { font-size: 10px; margin-top: 2px; }
.bill-thermal .receipt-qr { width: 126px; height: 126px; margin: 0 auto; }
.bill-thermal .receipt-qr-label { font-size: 11px; font-weight: 800; }
.bill-thermal .receipt-qr-pair { gap: 6px; }
.bill-thermal .receipt-logo { width: 40px; height: 40px; }

/* ══════════════════════════════════════════════════════════════════════
   A5 — เลย์เอาต์ทั้งใบออกแบบไว้สำหรับ A4 (210mm) ไม่เคยมีกฎย่อสำหรับ A5
   หัวเอกสารใช้ grid 1fr 1fr 250px คอลัมน์ขวาคงที่ 66mm ทั้งที่ A5 เหลือ
   พื้นที่แค่ 128mm ของเลยล้นขอบขวาออกไป 25 จุด (วัดจากของจริงในเบราว์เซอร์)
   ══════════════════════════════════════════════════════════════════════ */
.bill-a5 .bill-head-grid { grid-template-columns: 1fr 1fr; gap: 10px; }
.bill-a5 .bill-meta-col  { grid-column: 1 / -1; }
.bill-a5 .bill-items-table { font-size: 9.5px; }
.wo-summary-card p { margin: 0 0 4px; }
.unified-bill-paper:has(.wo-materials-table) .signature-box p,
.unified-bill-paper:has(.wo-materials-table) .bill-footer-info p { margin: 0; }
.bill-a4 .wo-summary-grid { margin-bottom: 12px; }
.bill-a5 .wo-summary-grid { gap: 5px; margin-bottom: 8px; }
.bill-a5 .wo-summary-card { padding: 6px 4px; border-width: 1px; }
.bill-a5 .wo-summary-label { font-size: 8.5px; margin-bottom: 3px; }
.bill-a5 .wo-summary-value { font-size: 12px !important; line-height: 1.25; margin-bottom: 0; }
.bill-a5 .wo-summary-unit { font-size: 9.5px; margin-top: 1px; }
.bill-a5 .wo-progress-container { display: none; }
.bill-a5 .wo-materials-section h3 { font-size: 12px; margin-bottom: 4px; padding-bottom: 3px; }
.bill-a5 .bill-footer-info p { margin: 0; }
/* ใบสั่งผลิต A5 — บีบหัว/ลายเซ็นให้วัตถุดิบมีที่ ไม่ล้นหน้า */
.bill-a5:has(.wo-materials-table) .bill-header { margin-bottom: 6px; padding-bottom: 4px; }
.bill-a5:has(.wo-materials-table) .bill-logo-img { width: 38px; height: 38px; }
.bill-a5:has(.wo-materials-table) .bill-title-th { font-size: 18px; margin-top: 0; line-height: 1.2; }
.bill-a5:has(.wo-materials-table) .bill-title-en { display: none; }
.bill-a5:has(.wo-materials-table) .bill-draft-label { font-size: 9px; }
.bill-a5:has(.wo-materials-table) .bill-status-badge { margin-top: 0; padding: 0; font-size: 9.5px; }
.bill-a5:has(.wo-materials-table) .bill-page-badge { margin-top: 0; font-size: 9.5px; }
.bill-a5:has(.wo-materials-table) .bill-head-grid { grid-template-columns: 1.6fr 1fr; gap: 6px 10px; margin-bottom: 8px; }
.bill-a5:has(.wo-materials-table) .bill-party-col { font-size: 9.5px; line-height: 1.35; }
.bill-a5:has(.wo-materials-table) .bill-party-col .party-row { grid-template-columns: auto 1fr; margin-bottom: 1px; }
.bill-a5:has(.wo-materials-table) .bill-meta-col { display: flex; flex-wrap: wrap; gap: 2px 14px; padding: 5px 8px; font-size: 9.5px; border-radius: 6px; }
.bill-a5:has(.wo-materials-table) .bill-meta-col .meta-row { gap: 5px; margin: 0; }
.bill-a5:has(.wo-materials-table) .bill-footer { margin-top: 6px; padding-top: 4px; font-size: 10px; }
.bill-a5:has(.wo-materials-table) .signature-line { height: 24px; margin-bottom: 3px; }
.bill-a5:has(.wo-materials-table) .signature-box p { margin: 0; font-size: 9px; }
.bill-a5:has(.wo-materials-table) .bill-signatures { gap: 8px; margin-top: 4px; }
.bill-a5:has(.wo-materials-table) .wo-instructions { padding: 6px 8px; margin-bottom: 6px; }
.bill-a5:has(.wo-materials-table) .wo-instructions-text { font-size: 10px; line-height: 1.4; }
.bill-a5 .wo-materials-table { font-size: 10px; table-layout: fixed; }
.bill-a5 .wo-materials-table th,
.bill-a5 .wo-materials-table td { padding: 5px 4px; overflow-wrap: anywhere; }
.bill-a5 .wo-col-no { width: 22px; }
.bill-a5 .wo-col-name { min-width: 0; }
.bill-a5 .wo-col-req { width: 54px; }
.bill-a5 .wo-col-unit { width: 44px; }
.bill-a5 .wo-col-stock { width: 72px; }
.bill-a5 .wo-col-issued { width: 46px; }
.bill-a5 .wo-col-check { width: 40px; }
.bill-a5 .bill-items-table th,
.bill-a5 .bill-items-table td { padding: 5px 3px; width: auto; min-width: 0; }
.bill-a5 .bill-items-table th:first-child { width: 30%; }
.bill-a5 .bill-summary-section,
.bill-a5 .bill-pay-section { gap: 10px; }

/* ══════════════════════════════════════════════════════════════════════
   หน้าต่างพิมพ์ได้รับแค่ BILL_CSS ก้อนนี้ (renderToStaticMarkup แล้วยัดเข้า
   window.open) ไม่มี Tailwind ไม่มี reset ใด ๆ ทั้งสิ้น สองอย่างนี้จึงต้อง
   ประกาศเองที่นี่ ไม่งั้นพังเฉพาะตอนพิมพ์ แต่ดูบนจอปกติดี:

   1. box-sizing — ค่าตั้งต้นของเบราว์เซอร์คือ content-box ทำให้
      .bill-a4 { width: 100%; padding: 13mm } กินพื้นที่ 100% + 26mm
      ล้นขอบกระดาษ ขอบขวาเลยโดนตัดหายไปทั้งแถบ
   2. ยูทิลิตี้ของ Tailwind ที่เทมเพลตเรียกใช้ (flex/items-center/gap/w-h ของไอคอน)
      ถ้าไม่มี .flex แถวข้อมูลธนาคารจะกลับไปใช้ grid ของ .pay-row แล้วไอคอน
      ไปกินช่องแรก ดันค่าตกลงบรรทัดใหม่
   ══════════════════════════════════════════════════════════════════════ */
.unified-bill-container,
.unified-bill-paper,
.unified-bill-paper *,
.unified-bill-paper *::before,
.unified-bill-paper *::after { box-sizing: border-box; }

.unified-bill-paper .flex            { display: flex; }
.unified-bill-paper .items-center    { align-items: center; }
.unified-bill-paper .justify-between { justify-content: space-between; }
.unified-bill-paper .gap-1           { gap: 4px; }
.unified-bill-paper .gap-1\\.5         { gap: 6px; }
.unified-bill-paper .gap-2           { gap: 8px; }
.unified-bill-paper .w-3\\.5           { width: 14px; }
.unified-bill-paper .h-3\\.5           { height: 14px; }
.unified-bill-paper .w-4             { width: 16px; }
.unified-bill-paper .h-4             { height: 16px; }
.unified-bill-paper .w-5             { width: 20px; }
.unified-bill-paper .h-5             { height: 20px; }
.unified-bill-paper .mt-1            { margin-top: 4px; }
.unified-bill-paper .text-success    { color: #16a34a; }
/* ไอคอน lucide ไม่มีคลาสกำหนดขนาดจะกางเป็น 24px ดันเลย์เอาต์ทั้งแถว */
.unified-bill-paper svg              { flex: 0 0 auto; }

/* ── หน้ากระดาษแยกตามชนิดเอกสาร ────────────────────────────────────────
   @page ธรรมดาไม่ผูกกับ class ตัวที่ประกาศท้ายสุดชนะทุกงานพิมพ์ ถ้าตั้ง
   80mm ไว้ลอย ๆ ใบ A4/A5 จะถูกลากไปพิมพ์บนกระดาษ 80mm ด้วย
   จึงต้องตั้งชื่อหน้าแล้วผูกกับ .bill-* ทีละชนิด
   ── */
/* ── เอกสารยาวข้ามหน้า ─────────────────────────────────────────────────
   ไม่เคยมีกฎ page-break เลย ใบแจ้งหนี้ที่รายการเกินหนึ่งหน้าจึงถูกตัดกลางแถว
   และหัวตารางหายตั้งแต่หน้าสอง (อ่านไม่ออกว่าคอลัมน์ไหนคืออะไร)
   ── */
@media print {
  /* หัวตารางซ้ำทุกหน้า — มาตรฐานของเอกสารที่มีรายการยาว */
  .bill-items-table thead,
  .wo-materials-table thead { display: table-header-group; }
  /* ห้ามตัดกลางแถวสินค้า */
  .bill-items-table tr,
  .wo-materials-table tr { break-inside: avoid; page-break-inside: avoid; }
  /* ก้อนสรุปยอด/ช่องจ่ายเงิน/ช่องเซ็น ต้องอยู่ครบก้อน ไม่ใช่หัวอยู่หน้าหนึ่งท้ายอยู่อีกหน้า */
  .bill-summary-section,
  .bill-pay-section,
  .bill-signatures,
  .wo-summary-grid { break-inside: avoid; page-break-inside: avoid; }
  /* หัวเอกสารต้องไม่ค้างท้ายหน้าโดยไม่มีเนื้อหาตาม */
  .bill-header { break-after: avoid; page-break-after: avoid; }
}

@page a4page    { size: A4 portrait; margin: 7mm; }
@page a5page    { size: A5 portrait; margin: 6mm; }
/* 80mm × ความยาวจริงของบิล ตั้งตอนพิมพ์ใน printBill.ts → fitThermalPage() — ค่านี้แค่สำรอง ("80mm auto" ใช้ไม่ได้ เบราว์เซอร์ทิ้ง) */
@page thermal80 { size: 80mm 297mm;  margin: 0; }

@media print {
  .bill-a4      { page: a4page; }
  .bill-a5      { page: a5page; width: 100%; max-width: 148mm; padding: 10mm; }
  .bill-thermal { page: thermal80; box-shadow: none !important; }
}

/* ── แบ่งหน้าเอง (utils/billPaginate.ts): 1 .bill-page = 1 แผ่นกระดาษ หัวกระดาษเต็มทุกแผ่น ── */
.bill-pages { display: flex; flex-direction: column; align-items: center; gap: 18px; }
.bill-page { display: flex; flex-direction: column; box-sizing: border-box; overflow: hidden; margin: 0 auto; }
.bill-page-body { flex: 1 1 auto; min-height: 0; overflow: hidden; display: flex; flex-direction: column; }
.bill-page-body > .bill-items-section, .bill-page-body > .wo-materials-section { margin-bottom: 10px; }
.bill-closing { flex: 1 0 auto; display: flex; flex-direction: column; }
.bill-closing > .bill-footer { margin-top: auto; padding-top: 12px; }   /* ลายเซ็นชิดท้ายหน้าสุดท้ายเสมอ */
.bill-page-badge { margin-top: 4px; font-size: 12px; font-weight: 700; color: var(--theme-color, #3949E5); min-height: 1em; }
.bill-page-foot { display: flex; justify-content: space-between; align-items: flex-end; gap: 12px; margin-top: 6px; }
.bill-page-foot .bill-footer-info { margin: 0; padding-top: 4px; }
.bill-page-no { font-size: 11px; font-weight: 700; color: #1f2430; white-space: nowrap; }
.bill-items-table tr.bill-carry-row td, .wo-materials-table tr.bill-carry-row td {
  background: color-mix(in oklab, var(--theme-color, #3949E5) 10%, white) !important;
  font-weight: 700; color: #1f2430; border-bottom: 1.5px solid #1f2430;
}
.bill-items-table tr.bill-carry-row td:first-child { text-align: right; }
@page a4paged { size: A4 portrait; margin: 0; }
@page a5paged { size: A5 portrait; margin: 0; }
@media print {
  .unified-bill-container.is-paged { padding: 0; }
  .bill-pages { gap: 0; display: block; }
  .bill-page { box-shadow: none !important; break-after: page; page-break-after: always; }
  .bill-page:last-child { break-after: auto; page-break-after: auto; }
  .bill-page.bill-a4 { page: a4paged; }
  .bill-page.bill-a5 { page: a5paged; }
}

/* ── คอนทราสต์สำหรับพิมพ์ขาวดำ (เจ้าของร้านขอ 2026-11-23) ─────────────────
   เดิม: เส้นแถว #f3f3f3 พิมพ์แล้วหาย · หัวตารางพื้นสีตัวอักษรขาว แต่ไม่ได้บังคับพิมพ์สีพื้น
   เบราว์เซอร์จึงทิ้งพื้น เหลือตัวอักษรขาวจาง ๆ — หัวตารางอ่านไม่ออก
   ตอนนี้: บังคับพิมพ์สีทั้งใบ + หัวตารางพื้นอ่อนตัวเข้ม มีเส้นบน/ล่างสีหลัก (ต่อให้ปิดพิมพ์พื้นหลังก็ยังอ่านได้)
   เส้นแถวเทากลาง · ตัวหนังสือรองเข้มขึ้น · ช่องเซ็นเส้นทึบ ── */
.unified-bill-paper, .unified-bill-paper * { -webkit-print-color-adjust: exact; print-color-adjust: exact; }
.bill-items-table thead tr { background: color-mix(in oklab, var(--theme-color, #3949E5) 13%, white) !important; }
.bill-items-table th {
  color: #1f2430; font-weight: 700;
  border-top: 1.5px solid var(--theme-color, #3949E5); border-bottom: 1.5px solid var(--theme-color, #3949E5);
}
.bill-items-table thead tr th:first-child, .bill-items-table thead tr th:last-child { border-radius: 0; }
.bill-items-table td { border-bottom: 1px solid #aeb4c0; }
.bill-items-table tbody tr:nth-child(even) td { background: #f0f2f6; }
.bill-items-table tbody tr:last-child td { border-bottom: 1.5px solid #1f2430; }
.wo-materials-table td { border-bottom-color: #aeb4c0 !important; }
.bill-party-col .k, .bill-meta-col .k, .pay-row .k, .summary-line .lbl, .summary-row .small,
.signature-label, .pay-qr-cap, .bill-title-en, .bill-draft-label, .item-desc { color: #474e5d; }
.bill-meta-col, .bill-pay-section, .bill-summary-box, .bill-notes, .bill-notes-block { border-color: #9ea5b3 !important; }
.bill-meta-col hr { border-top-color: #9ea5b3; }
.signature-line { border-bottom: 1px solid #474e5d; }
.signature-date { color: #5b6272; }
.bill-footer-info { color: #5b6272; border-top-color: #aeb4c0; }
/* ── A4/A5 แบบกระชับ (เจ้าของร้านขอ 2026-12-07: ใบเสนอราคา 5 รายการขึ้นหน้า 2 ทั้งที่หน้าแรกว่างครึ่งแผ่น) ──
   ต้นเหตุ: ก้อนท้าย (ยอดรวม+ชำระเงิน+ลายเซ็น) สูง ~110mm ต้องอยู่หน้าเดียวกับรายการท้าย ≥2 แถว
   และหน้าต่างพิมพ์ไม่มี reset ทุก <p> ได้ margin 1em ของเบราว์เซอร์ (ลายเซ็น/ท้ายกระดาษ/หมายเหตุ)
   ตอนนี้: ตัด margin <p>, หัวกระดาษ/กล่อง/แถว/ช่องเซ็นเตี้ยลง, QR เล็กลง — ไม่แตะ thermal ── */
.bill-a4 p, .bill-a5 p { margin: 0; }
.bill-a4, .bill-a5 { line-height: 1.4; }
.bill-a4 .bill-header, .bill-a5 .bill-header { margin-bottom: 8px; gap: 14px; }
.bill-a4 .bill-logo-img, .bill-a4 .bill-logo-box { width: 42px; height: 42px; border-radius: 9px; }
.bill-a4 .bill-title-th { font-size: 22px; margin-top: 0; line-height: 1.2; }
.bill-a4 .bill-title-en { margin-top: 0; letter-spacing: 1.5px; }
.bill-a4 .bill-draft-label, .bill-a5 .bill-draft-label { line-height: 1.2; }
.bill-a4 .bill-status-badge, .bill-a5 .bill-status-badge { margin-top: 1px; padding: 0 8px; }
.bill-a4 .bill-page-badge, .bill-a5 .bill-page-badge { margin-top: 1px; font-size: 11px; }
.bill-a4 .bill-head-grid { gap: 10px; margin-bottom: 10px; grid-template-columns: 1fr 1fr 230px; }
.bill-a4 .bill-party-col .party-row, .bill-a5 .bill-party-col .party-row { margin-bottom: 1px; gap: 4px; }
.bill-a4 .bill-meta-col, .bill-a5 .bill-meta-col { padding: 6px 10px; border-radius: 8px; }
.bill-a4 .bill-meta-col .meta-row, .bill-a5 .bill-meta-col .meta-row { margin-bottom: 1px; }
.bill-a4 .bill-meta-col hr, .bill-a5 .bill-meta-col hr { margin: 4px 0; }
.bill-a4 .bill-items-section, .bill-a5 .bill-items-section { margin-bottom: 8px; }
.bill-a4 .bill-items-table th { padding: 5px 7px; }
.bill-a4 .bill-items-table td { padding: 4px 7px; }
.bill-a4 .item-desc, .bill-a5 .item-desc { margin-top: 0; }
.bill-a4 .summary-line, .bill-a5 .summary-line { padding: 1px 0; }
.bill-a4 .bill-summary-section { grid-template-columns: 1fr 260px; gap: 14px; }
.bill-a4 .bill-summary-box, .bill-a5 .bill-summary-box { padding: 7px 12px; border-radius: 8px; }
.bill-a4 .summary-row, .bill-a5 .summary-row { margin-bottom: 2px; }
.bill-a4 .summary-row .big { font-size: 18px; }
.bill-a4 .summary-row.total, .bill-a5 .summary-row.total { padding: 4px 10px; margin: 3px -10px -3px; font-size: 14px; }
.bill-a4 .bill-notes, .bill-a5 .bill-notes { margin-top: 4px; padding: 5px 10px; }
.bill-a4 .bill-payment-method, .bill-a5 .bill-payment-method { margin-top: 4px; padding: 5px 10px; }
.bill-a4 .bill-pay-section, .bill-a5 .bill-pay-section { margin-top: 8px; padding: 7px 12px; gap: 12px; border-radius: 8px; }
.bill-a4 .bill-section-heading, .bill-a5 .bill-section-heading { margin-bottom: 3px; }
.bill-a4 .pay-row, .bill-a5 .pay-row { margin-bottom: 0; }
.bill-a4 .pay-row .pay-account { font-size: 14px; }
.bill-a4 .bill-pay-qr img, .bill-a4 .bill-pay-qr-pair .bill-pay-qr img { width: 78px; height: 78px; border-width: 3px; }
.bill-a4 .qr-box { width: 68px; height: 68px; font-size: 16px; }
.bill-a4 .pay-qr-cap { margin-top: 1px; }
.bill-a4 .bill-notes-block, .bill-a5 .bill-notes-block { margin-top: 8px; }
.bill-a4 .bill-signatures { margin-top: 2px; gap: 12px; }
.bill-a4 .signature-line { height: 30px; margin-bottom: 3px; }
.bill-a4 .signature-date { margin-top: 0; }
.bill-a4 .bill-footer-info, .bill-a5 .bill-footer-info { margin-top: 6px; padding-top: 3px; line-height: 1.35; font-size: 10px; }
.bill-closing > .bill-footer { padding-top: 6px; }
.bill-page-foot { margin-top: 3px; }
`
