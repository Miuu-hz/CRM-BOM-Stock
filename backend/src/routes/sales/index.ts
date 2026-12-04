import { Router } from 'express'
import { authenticate } from '../../middleware/auth.middleware'

// Re-export shared sales helpers so consumers can import from the sales module root.
export {
  invoiceUploadDir,
  createSalesJournal,
  deductStockForSO,
  getOrCreateAccount,
  isValidImageFile,
  sanitizeFilename,
} from './shared'

// Domain routers
import quotationsRouter from './quotations'
import salesOrdersRouter from './salesOrders'
import deliveryOrdersRouter from './deliveryOrders'
import invoicesRouter from './invoices'
import receiptsRouter from './receipts'
import creditNotesRouter from './creditNotes'
import templatesRouter from './templates'
import advanceReceiptsRouter from './advanceReceipts'

// Kept as-is sibling routers
import backordersRouter from './backorders.routes'
import posRouter from './pos.routes'
import summaryRouter from './summary.routes'
import badgeCountsRouter from './badgeCounts.routes'
import collectionsRouter from './collections.routes'
import customerCreditsRouter from './customerCredits.routes'
import buybacksRouter from './buybacks.routes'

const router = Router()

router.use(authenticate)

router.use('/quotations', quotationsRouter)
router.use('/', advanceReceiptsRouter) // ก่อน /sales-orders กัน param ของ sub-router บัง /sales-orders/:id/advance-receipts
router.use('/sales-orders', salesOrdersRouter)
router.use('/delivery-orders', deliveryOrdersRouter)
router.use('/backorders', backordersRouter)
router.use('/invoices', invoicesRouter)
router.use('/credit-notes', creditNotesRouter)
router.use('/receipts', receiptsRouter)
router.use('/quotation-templates', templatesRouter)
router.use('/customer-credits', customerCreditsRouter)
router.use('/buybacks', buybacksRouter)
router.use('/', posRouter)
router.use('/summary', summaryRouter)
router.use('/collections', collectionsRouter)
router.use('/', badgeCountsRouter)

export default router
