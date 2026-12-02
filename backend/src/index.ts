import express, { Express, Request, Response } from 'express'


import cors from 'cors'


import dotenv from 'dotenv'


import path from 'path'


import helmet from 'helmet'


import rateLimit from 'express-rate-limit'





// Load environment variables from backend/.env


dotenv.config({ path: path.resolve(__dirname, '..', '.env') })

// Initialize error monitoring as early as possible (right after env vars load, before
// any route/db module runs). Safe no-op when SENTRY_DSN is unset -- see config/sentry.ts.
import { Sentry, sentryEnabled } from './config/sentry'





// Initialize SQLite database


import './db/sqlite'
import { backfillChartOfAccounts } from './config/chartOfAccounts'





// Import routes


import authRoutes from './routes/auth.routes'


import customerRoutes from './routes/customer.routes'


import orderRoutes from './routes/order.routes'


import bomRoutes from './routes/bom.routes'


import materialsRoutes from './routes/materials.routes'


import stockRoutes from './routes/stock.routes'


import dashboardRoutes from './routes/dashboard.routes'
import receivablesRoutes from './routes/receivables.routes'


import calculatorRoutes from './routes/calculator.routes'


import dataRoutes from './routes/data.routes'


import marketingRoutes from './routes/marketing.routes'


import searchRoutes from './routes/search.routes'
import twinRoutes from './routes/twin.routes'


import supplierRoutes from './routes/supplier.routes'


import purchaseOrderRoutes from './routes/purchaseOrder.routes'


import purchaseRoutes from './routes/purchase.routes'


import workOrderRoutes from './routes/workOrder.routes'


import activityRoutes from './routes/activity.routes'


import salesRoutes from './routes/sales'
import attachmentsRoutes from './routes/attachments.routes'


import approvalRoutes from './routes/approval.routes'


import accountsRoutes from './routes/accounts.routes'


import journalRoutes from './routes/journal.routes'
import clearingReconcileRoutes from './routes/clearingReconcile.routes'
import platformSettlementRoutes from './routes/platformSettlement.routes'
import journalSourceRoutes from './routes/journalSource.routes'


import reportsRoutes from './routes/reports.routes'


import importRoutes from './routes/import.routes'


import purchaseRequestRoutes from './routes/purchase-request.routes'


import customerRecommendationsRoutes from './routes/customerRecommendations.routes'


import taxRoutes from './routes/tax.routes'
import periodClosingRoutes from './routes/period-closing.routes'
import monthCloseRoutes from './routes/monthClose.routes'
import whtCertificateRoutes from './routes/wht-certificate.routes'
import budgetRoutes from './routes/budget.routes'
import currencyRoutes from './routes/currency.routes'
import bankAccountsRoutes from './routes/bankAccounts.routes'


import posMenuRoutes from './routes/pos-menu.routes'


import posBillRoutes from './routes/pos-bill.routes'


import receiptRoutes from './routes/receipt.routes'


import posClearingRoutes from './routes/pos-clearing.routes'


import kdsRoutes from './routes/kds.routes'
import posTablesRoutes from './routes/pos-tables.routes'
import qrMarketingRoutes from './routes/qr-marketing.routes'
import qrPublicRoutes from './routes/qr-public.routes'


import lineBotRoutes from './routes/line-bot.routes'
import billingRoutes from './routes/billing.routes'
import subscriptionRoutes from './routes/subscription.routes'


import settingsRoutes from './routes/settings.routes'


import llmProviderRoutes from './routes/llmProvider.routes'


import { agentRoutes, startWorker } from './agent'


import analyticsRoutes from './analytics/routes'


import backupRoutes from './routes/backup.routes'

import phopyBoardRoutes from './routes/phopy-board.routes'
import userRoutes from './routes/user.routes'
import passwordRoutes from './routes/password.routes'
import kanbanSsoRoutes from './routes/kanban-sso.routes'
import kanbanDataRoutes from './routes/kanban-data.routes'


import cookieParser from 'cookie-parser'
import { startBackupScheduler } from './services/backup.scheduler'
import { startHrExpiryScheduler } from './services/hrExpiry.scheduler'
import { startCarTripExpiryScheduler } from './services/hr/carTrip.service'


import qcRoutes from './routes/qc.routes'
import subcontractRoutes from './routes/subcontract.routes'
import hrRoutes from './routes/hr.routes'
import hrAttendanceRoutes from './routes/hr.attendance.routes'
import hrPayrollRoutes from './routes/hr.payroll.routes'
import hrLeaveRoutes from './routes/hr.leave.routes'
import hrCheckinRoutes from './routes/hr.checkin.routes'
import hrTrainingRoutes from './routes/hr.training.routes'
import hrAdvanceRoutes from './routes/hr.advance.routes'
import hrRosterRoutes from './routes/hr.roster.routes'
import hrSwapRoutes from './routes/hr.swap.routes'
import hrOffsiteRoutes from './routes/hr.offsite.routes'
import hrLifecycleRoutes from './routes/hr.lifecycle.routes'
import hrAssetRoutes from './routes/hr.asset.routes'
import hrDocumentRoutes from './routes/hr.document.routes'
import hrDisciplineRoutes from './routes/hr.discipline.routes'
import hrRecruitRoutes from './routes/hr.recruit.routes'
import hrLineInviteRoutes from './routes/hr.lineInvite.routes'
import hrFaceRoutes from './routes/hr.face.routes'
import hrTripRoutes from './routes/hr.trip.routes'
import hrRecruitPublicRoutes from './routes/hr.recruit.public.routes'


import { setupMcpRoutes } from './mcp/server'


import mcpSettingsRoutes from './routes/mcpSettings.routes'
import masterRoutes from './routes/master.routes'
import { authenticate } from './middleware/auth.middleware'
import { subscriptionGate } from './middleware/subscription.middleware'



const app: Express = express()


const PORT = process.env.PORT || 5000





// Trust the first reverse proxy (nginx / Cloudflare).


// Required so express-rate-limit reads the real client IP from X-Forwarded-For


// instead of the proxy's IP. Set to the number of proxies in front of this server.


app.set('trust proxy', 1)





// ── Security headers ────────────────────────────────────────────────────────


app.use(helmet({


  contentSecurityPolicy: {


    directives: {


      defaultSrc: ["'self'"],


      styleSrc: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],


      styleSrcElem: ["'self'", "'unsafe-inline'", "https://fonts.googleapis.com"],


      scriptSrc: ["'self'", "https://static.cloudflareinsights.com"],


      imgSrc: ["'self'", "data:", "blob:", "https://tile.openstreetmap.org"], // แผนที่ปักหมุดจุดเช็คอิน (HR settings)


      connectSrc: ["'self'"],


      fontSrc: ["'self'", "https://fonts.gstatic.com", "data:"],


      objectSrc: ["'none'"],


      upgradeInsecureRequests: [],


    },


  },


  crossOriginEmbedderPolicy: false, // allow loading images from same-origin uploads


}))





// Agent webhook routes must be BEFORE global rate limiter and body parser


// Paperclip sends raw JSON; we parse it inline in the webhook handler.


app.use('/api/agent', express.json({ limit: '1mb' }))


app.use('/api/agent', agentRoutes)





// ── Global rate limiter ─────────────────────────────────────────────────────


// Apply to all API routes. Stricter limits can be added per-route if needed.


const globalLimiter = rateLimit({


  windowMs: 1 * 60 * 1000, // 1 minute


  max: 200,                // 200 requests per minute per IP


  standardHeaders: 'draft-7',


  legacyHeaders: false,


  message: { success: false, message: 'Too many requests, please try again later.' },


  // Skip rate limiting for health checks and agent webhooks


  skip: (req) => req.path === '/api/health' || req.path.startsWith('/api/agent/webhook') || req.path === '/api/billing/webhook',


})


app.use('/api', globalLimiter)





// Serve uploaded files


app.use('/uploads', express.static(path.join(__dirname, '..', 'uploads')))





// Middleware


app.use(cors({


  origin: process.env.CORS_ORIGIN || 'http://localhost:3000',


  credentials: true,


}))


// Webhook needs raw body for LINE signature validation


app.use('/api/line/webhook', express.raw({ type: 'application/json' }))
// Stripe ตรวจลายเซ็นจาก raw body เหมือนกัน
app.use('/api/billing/webhook', express.raw({ type: 'application/json' }))





// Import routes receive parsed Excel/CSV arrays — allow up to 10 MB only for that prefix.


// Must be registered BEFORE the 1 MB global limit so body-parser skips re-parsing.


app.use('/api/import', express.json({ limit: '10mb' }))


app.use('/api/import', express.urlencoded({ extended: true, limit: '10mb' }))





// Image-to-PR: base64 photo can reach ~3–4 MB — allow 5 MB for this specific path.


// (ลบแล้ว 2026-09-16: endpoint /from-image ไม่มีใครเรียก จึงไม่ต้องมี body parser ก้อนใหญ่รออยู่)





// All other routes: 1 MB is more than enough for any normal API payload.


// Keeping this low prevents a single large request from blocking the Node.js event loop.


app.use(cookieParser())
// ponytail: MCP รับรูปบิลเป็น image_base64 (มือถือ ~2-8MB หลัง base64) — 1mb ทำ create_draft_po โดน 413 เงียบ
app.use(['/mcp', '/mcp/*'], express.json({ limit: '15mb' }))
// โลโก้บริษัท (logo_base64) กับรูป QR บัญชีธนาคาร (qr_code_base64) ส่งมาเป็น base64 ใน JSON
// รูปจากมือถือ ~1MB กลายเป็น ~1.4MB หลัง base64 → ชน 1mb แล้ว 413 (เจอใน log 2026-10)
// 21mb ≈ รูปจริง ~15MB (โลโก้ถูกบีบเหลือ ≤100KB ใน settings.routes ก่อนเก็บ)
// เปิด 10mb เฉพาะคำขอที่แนบ Authorization (authenticate อ่านโทเคนจาก header นี้ที่เดียว) — ไม่มี header = ตกไป 1mb ด้านล่าง
// กันคนนอกยิงบอดี้ 10MB ให้ parse ก่อนโดนปฏิเสธ 401 (413 handler ภาษาไทยยังใช้ได้ตามเดิม)
const largeJsonParser = express.json({ limit: '21mb' })
app.use(['/api/settings/company', '/api/bank-accounts'], (req, res, next) => (req.headers.authorization ? largeJsonParser(req, res, next) : next()))
app.use('/api/hr/attendance/import', express.json({ limit: '6mb' }))
app.use('/qr/api', express.json({ limit: '16kb' }))  // หน้าลูกค้า QR ส่งแค่ตะกร้าเล็ก ๆ
app.use(express.json({ limit: '1mb' }))


app.use(express.urlencoded({ extended: true, limit: '1mb' }))





// Register the rest of LINE bot routes (config, test)


app.use('/api/line', lineBotRoutes)





// Health check


app.get('/api/health', (_req: Request, res: Response) => {


  res.json({


    status: 'ok',


    message: 'CRM-BOM-Stock API is running',


    timestamp: new Date().toISOString(),


  })


})





// Public paperless-receipt viewer — QR-code target for POS bills / sales invoices.
// No auth: reached only via an unguessable per-document token. Own rate limiter
// inside receipt.routes.ts (this path is outside /api, so the global limiter above
// does not cover it). Must stay mounted before the SPA catch-all at the bottom.
app.use('/r', receiptRoutes)
// Public QR สั่งที่โต๊ะ — API ของหน้าลูกค้า (frontend/public/qr/) ไม่มี login เข้าด้วย token บน QR
// อยู่นอก /api เหมือน /r: มี rate limit ของตัวเอง ไม่แย่งโควตา 200/นาที/IP กับเครื่องแคชเชียร์ที่ใช้ Wi-Fi เดียวกัน
app.use('/qr/api', qrPublicRoutes)
// ใบสมัครงานสาธารณะ (HR Phase 11) — ไม่ล็อกอิน, rate limit อยู่ใน router
app.use('/api/public/jobs', hrRecruitPublicRoutes)


// API Routes


app.use('/api/auth', authRoutes)
app.use('/api/auth', passwordRoutes)


// ── Subscription gates ───────────────────────────────────────────────
// วางก่อน router mounts ด้านล่าง — expiry gate ทุก mount ธุรกิจของ tenant,
// feature gate เฉพาะ mount ที่ผูกกับ feature ในแพ็กเกจ (ดู subscription.middleware.ts)
// ไม่ gate: /api/auth, /api/master, /api/line, /api/agent, /api/backup (MASTER-only อยู่แล้ว)
app.use('/api/customers', authenticate, subscriptionGate('crm'))
app.use('/api/customer-recommendations', authenticate, subscriptionGate('crm'))
app.use('/api/activities', authenticate, subscriptionGate('crm'))
app.use('/api/orders', authenticate, subscriptionGate('sales'))
app.use('/api/sales', authenticate, subscriptionGate('sales'))
// gate per ref_type (RECEIPT/INVOICE=sales, SUPPLIER_PAYMENT=purchase, POS_PAYMENT=pos)
// handled inside attachments.routes.ts itself — a single static feature here
// would block e.g. purchase-only tenants from attaching supplier payment slips.
app.use('/api/attachments', authenticate)
app.use('/api/stock', authenticate, subscriptionGate('stock'))
app.use('/api/materials', authenticate, subscriptionGate('stock'))
app.use('/api/purchase', authenticate, subscriptionGate('purchase'))
app.use('/api/purchase-orders', authenticate, subscriptionGate('purchase'))
app.use('/api/purchase-requests', authenticate, subscriptionGate('purchase'))
app.use('/api/suppliers', authenticate, subscriptionGate('purchase'))
app.use('/api/pos', authenticate, subscriptionGate('pos'))
// ponytail: request /api/pos/kds ผ่าน gate 'pos' (ด้านบน) แล้วมาเจอ gate 'kds' ซ้อน —
// ไม่เป็นไรเพราะทุกแพ็กเกจที่มี kds มี pos อยู่แล้ว
app.use('/api/pos/kds', authenticate, subscriptionGate('kds'))
// QR สั่งที่โต๊ะอยู่ใน Pack Shop คู่กับ KDS (ดู routes/qr-public.routes.ts)
app.use('/api/pos/tables', authenticate, subscriptionGate('kds'))
app.use('/api/pos/qr-marketing', authenticate, subscriptionGate('kds'))
app.use('/api/bom', authenticate, subscriptionGate('bom'))
app.use('/api/calculator', authenticate, subscriptionGate('bom'))
app.use('/api/work-orders', authenticate, subscriptionGate('work_orders'))
app.use('/api/subcontracts', authenticate, subscriptionGate('subcontract'))
app.use('/api/accounts', authenticate, subscriptionGate('accounting'))
app.use('/api/journal', authenticate, subscriptionGate('accounting'))
app.use('/api/clearing', authenticate, subscriptionGate('accounting'), clearingReconcileRoutes)
app.use('/api/platform-settlement', authenticate, subscriptionGate('platform_settlement'), platformSettlementRoutes)
app.use('/api/period-closing', authenticate, subscriptionGate('accounting'))
app.use('/api/budgets', authenticate, subscriptionGate('accounting'))
app.use('/api/currencies', authenticate, subscriptionGate('multi_currency'))
app.use('/api/bank-accounts', authenticate, subscriptionGate('accounting'))
app.use('/api/tax', authenticate, subscriptionGate('tax'))
app.use('/api/wht-certificates', authenticate, subscriptionGate('tax'))
app.use('/api/llm-providers', authenticate, subscriptionGate('ai'))
app.use('/api/analytics', authenticate, subscriptionGate('ai'))
app.use('/api/reports', authenticate, subscriptionGate('reports'))
app.use('/api/dashboard', authenticate, subscriptionGate('reports'))
app.use('/api/receivables', authenticate, subscriptionGate('reports'))
// expiry-only (ไม่ผูก feature) — mount ธุรกิจที่ไม่มี feature เฉพาะ
app.use('/api/users', authenticate, subscriptionGate())
app.use('/api/settings', authenticate, subscriptionGate())
app.use('/api/data', authenticate, subscriptionGate())
app.use('/api/search', authenticate, subscriptionGate())
app.use('/api/import', authenticate, subscriptionGate())
app.use('/api/mcp-settings', authenticate, subscriptionGate())
app.use('/api/marketing', authenticate, subscriptionGate())
app.use('/api/approval', authenticate, subscriptionGate())
app.use('/api/qc', authenticate, subscriptionGate('work_orders'))
app.use('/api/hr', authenticate, subscriptionGate('hr'))
app.use('/api/phopy-board', authenticate, subscriptionGate())
app.use('/api/kanban', authenticate, subscriptionGate())


app.use('/api/customers', customerRoutes)


app.use('/api/orders', orderRoutes)


app.use('/api/bom', bomRoutes)


app.use('/api/materials', materialsRoutes)


app.use('/api/stock', stockRoutes)


app.use('/api/dashboard', dashboardRoutes)
app.use('/api/receivables', receivablesRoutes)


app.use('/api/calculator', calculatorRoutes)


app.use('/api/data', dataRoutes)


app.use('/api/marketing', marketingRoutes)


app.use('/api/search', searchRoutes)
app.use('/api/twin', authenticate, subscriptionGate(), twinRoutes)


app.use('/api/suppliers', supplierRoutes)


app.use('/api/purchase-orders', purchaseOrderRoutes)


app.use('/api/purchase', purchaseRoutes)


app.use('/api/work-orders', workOrderRoutes)


app.use('/api/activities', activityRoutes)


app.use('/api/sales', salesRoutes)


app.use('/api/attachments', attachmentsRoutes)


app.use('/api/approval', approvalRoutes)


app.use('/api/accounts', accountsRoutes)


app.use('/api/journal', journalRoutes)
// เอกสารต้นทางของรายการสมุดรายวัน — /:id/source ไม่ชนกับ /:id ของ journalRoutes (คนละจำนวน segment)
app.use('/api/journal', journalSourceRoutes)


app.use('/api/reports', reportsRoutes)


app.use('/api/import', importRoutes)


app.use('/api/purchase-requests', purchaseRequestRoutes)


app.use('/api/customer-recommendations', customerRecommendationsRoutes)


app.use('/api/tax', taxRoutes)
app.use('/api/period-closing', periodClosingRoutes)
app.use('/api/month-close', authenticate, subscriptionGate('accounting'), monthCloseRoutes)
app.use('/api/wht-certificates', whtCertificateRoutes)
app.use('/api/budgets', budgetRoutes)
app.use('/api/currencies', currencyRoutes)
app.use('/api/bank-accounts', bankAccountsRoutes)


app.use('/api/pos', posMenuRoutes)


app.use('/api/pos', posBillRoutes)
app.use('/api/pos', posTablesRoutes)
app.use('/api/pos/qr-marketing', qrMarketingRoutes)


app.use('/api/pos', posClearingRoutes)


app.use('/api/pos/kds', kdsRoutes)


app.use('/api/settings', settingsRoutes)


app.use('/api/llm-providers', llmProviderRoutes)


app.use('/api/analytics', analyticsRoutes)


app.use('/api/backup', backupRoutes)

app.use('/api/phopy-board', phopyBoardRoutes)
app.use('/api/users', userRoutes)
app.use('/api/kanban', kanbanSsoRoutes)
app.use('/api/kanban-data', kanbanDataRoutes)   // Phopy Kanban server-to-server, own JWT (no user session)


app.use('/api/qc', qcRoutes)
app.use('/api/subcontracts', subcontractRoutes)
app.use('/api/hr', hrRoutes)
app.use('/api/hr', hrAttendanceRoutes)
app.use('/api/hr', hrPayrollRoutes)
app.use('/api/hr', hrLeaveRoutes)
app.use('/api/hr', hrCheckinRoutes)
app.use('/api/hr', hrTrainingRoutes)
app.use('/api/hr', hrAdvanceRoutes)
app.use('/api/hr', hrRosterRoutes)
app.use('/api/hr', hrSwapRoutes)
app.use('/api/hr', hrOffsiteRoutes)
app.use('/api/hr', hrLifecycleRoutes)
app.use('/api/hr', hrAssetRoutes)
app.use('/api/hr', hrDocumentRoutes)
app.use('/api/hr', hrDisciplineRoutes)
app.use('/api/hr', hrRecruitRoutes)
app.use('/api/hr', hrLineInviteRoutes)
app.use('/api/hr', hrFaceRoutes)
app.use('/api/hr', hrTripRoutes)


app.use('/api/mcp-settings', mcpSettingsRoutes)
app.use('/api/master', masterRoutes)
// ไม่ผ่าน subscriptionGate — แพ็กหมดอายุแล้วก็ต้องเข้ามาต่ออายุได้
app.use('/api/billing', billingRoutes)
app.use('/api/subscription', subscriptionRoutes)
setupMcpRoutes(app as unknown as import('express').Router)






// Serve frontend (production) — must be after all API routes


const frontendDist = path.join(__dirname, '../../frontend/dist')


app.use(express.static(frontendDist, {
  setHeaders: (res, filePath) => {
    if (filePath.includes(`${path.sep}assets${path.sep}`)) {
      res.setHeader('Cache-Control', 'public, max-age=31536000, immutable')
    } else {
      res.setHeader('Cache-Control', 'no-cache')
    }
  }
}))



app.get('*', (_req: Request, res: Response) => {
  // ไฟล์ static ที่หาไม่เจอ ต้องเป็น 404 ตรงไปตรงมา ห้ามตอบ index.html
  // ไม่งั้นหน้าที่เปิดค้างไว้ขอ bundle เก่าที่ถูกลบตอน build ใหม่ จะได้ HTML
  // กลับไปแล้วเอาไปรันเป็น JavaScript เกิด error แปลก ๆ ที่ไล่ต้นเหตุยากมาก
  if (/^\/(assets|brand|icons|sounds)\//.test(_req.path) || /\.[a-z0-9]+$/i.test(_req.path)) {
    if (_req.path.endsWith('.css')) return res.status(404).type('text/css').send('/* 404 Not Found */')
    if (_req.path.endsWith('.js')) return res.status(404).type('application/javascript').send('/* 404 Not Found */')
    return res.status(404).type('text/plain').send('Not found')
  }


  res.sendFile(path.join(frontendDist, 'index.html'))


})





// Report route errors to Sentry (safe no-op when SENTRY_DSN is unset) before our own
// error-handling middleware formats the client response.
if (sentryEnabled) Sentry.setupExpressErrorHandler(app)

// Error handler


app.use((err: any, _req: Request, res: Response, _next: any) => {


  // body ใหญ่เกิน limit ของ express.json — ตอบภาษาไทยแทน "request entity too large"
  if (err?.type === 'entity.too.large') {
    const mb = Math.max(1, Math.round((err.limit || 0) / 1024 / 1024))
    return res.status(413).json({ success: false, code: 'PAYLOAD_TOO_LARGE', message: `ไฟล์หรือข้อมูลใหญ่เกินไป (เกิน ${mb} MB) กรุณาย่อรูปหรือลดขนาดไฟล์แล้วลองใหม่` })
  }
  console.error('Error:', err)


  const status = err.status || 500


  // Only expose err.message for deliberate 4xx errors raised by our own code.


  // Server errors (5xx) must never leak DB schema, constraint names, or stack traces.


  const isClientError = status >= 400 && status < 500


  res.status(status).json({


    success: false,


    message: isClientError ? (err.message || 'Bad request') : 'Internal server error',


  })


})





// Start server


app.listen(PORT, () => {


  console.log(`🚀 Server running on port ${PORT}`)


  console.log(`📊 Environment: ${process.env.NODE_ENV || 'development'}`)


  console.log(`🌐 API URL: http://localhost:${PORT}/api`)


  // เติมผังบัญชีที่ขาดให้ทุก tenant — อยู่ตรงนี้ไม่ใช่ใน migrations.ts เพราะ
  // db/sqlite.ts เรียก runMigrations() ก่อนบรรทัด `export default db` การ import
  // chartOfAccounts (ซึ่ง import db) จากในนั้นจะได้ db เป็น undefined (วงกลม import)
  backfillChartOfAccounts()

  startWorker()


  startBackupScheduler()
  startHrExpiryScheduler()
  startCarTripExpiryScheduler()


})





export default app


