// Phopy Kanban → ERP read-only data feed (2026-12-02).
// Kanban's server calls these with a short-lived HS256 JWT signed with the shared KANBAN_SSO_SECRET:
//   { purpose: 'kanban-data', tenantId } — the tenant comes ONLY from the signed token, never from the query,
// so one business can never read another's data. Read-only, no personal finance fields (wages, bank, national id).
import { Router, Request, Response, NextFunction } from 'express'
import jwt from 'jsonwebtoken'
import db from '../db/sqlite'

const router = Router()
const SECRET = process.env.KANBAN_SSO_SECRET

function requireKanbanToken(req: Request, res: Response, next: NextFunction): void {
  const m = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '')
  if (!SECRET || !m) { res.status(401).json({ success: false, error: 'unauthorized' }); return }
  try {
    const p = jwt.verify(m[1], SECRET, { algorithms: ['HS256'], maxAge: '120s' }) as { purpose?: string; tenantId?: string }
    if (p.purpose !== 'kanban-data' || typeof p.tenantId !== 'string' || !p.tenantId) throw new Error('bad claims')
    res.locals.tenantId = p.tenantId
    next()
  } catch {
    res.status(401).json({ success: false, error: 'unauthorized' })
  }
}

router.use(requireKanbanToken)

// company profile (logo omitted: it can be hundreds of KB; Kanban asks for it separately if ever needed)
router.get('/company', (_req, res) => {
  const row = db.prepare(
    `SELECT tenant_id AS tenantId, name, address, phone, email, tax_id AS taxId, tax_branch AS taxBranch,
            entity_type AS entityType, vat_registered AS vatRegistered, updated_at AS updatedAt
       FROM company_settings WHERE tenant_id = ?`).get(res.locals.tenantId)
  res.json({ success: true, data: row ?? { tenantId: res.locals.tenantId, name: null } })
})

// HR: people, job titles and departments, so Kanban can seed positions/workspaces. No pay, bank or ID data.
router.get('/employees', (_req, res) => {
  const t = res.locals.tenantId
  const employees = db.prepare(
    `SELECT e.id, e.code, e.first_name AS firstName, e.last_name AS lastName, e.nickname, e.position,
            e.org_unit_id AS orgUnitId, u.name AS orgUnitName, e.status, e.user_id AS erpUserId, e.email,
            e.start_date AS startDate, e.end_date AS endDate
       FROM employees e LEFT JOIN org_units u ON u.id = e.org_unit_id AND u.tenant_id = e.tenant_id
      WHERE e.tenant_id = ? ORDER BY e.code`).all(t)
  const orgUnits = db.prepare(
    `SELECT id, name, parent_id AS parentId, manager_employee_id AS managerEmployeeId, is_active AS isActive
       FROM org_units WHERE tenant_id = ? ORDER BY name`).all(t)
  res.json({ success: true, data: { employees, orgUnits } })
})

// Live lookup for linking a card to an ERP record. Always fresh: nothing is copied into Kanban.
// Every type returns the same row shape: id, code, name, sub, amount, unit, status, date.
type Src = { select: string; id: string; match: string; order: string }
const SRC: Record<string, Src> = {
  product: { select: `SELECT id, sku AS code, name, category AS sub, quantity AS amount, unit, status, updated_at AS date FROM stock_items WHERE tenant_id = @t`,
    id: 'id', match: '(name LIKE @q OR sku LIKE @q)', order: 'name' },
  customer: { select: `SELECT id, code, name, phone AS sub, total_spent AS amount, NULL AS unit, status, updated_at AS date FROM customers WHERE tenant_id = @t`,
    id: 'id', match: '(name LIKE @q OR code LIKE @q OR phone LIKE @q)', order: 'name' },
  supplier: { select: `SELECT id, code, name, phone AS sub, NULL AS amount, NULL AS unit, status, updated_at AS date FROM suppliers WHERE tenant_id = @t`,
    id: 'id', match: '(name LIKE @q OR code LIKE @q)', order: 'name' },
  sales_order: { select: `SELECT so.id, so.so_number AS code, c.name, so.payment_status AS sub, so.total_amount AS amount, NULL AS unit, so.status, so.order_date AS date
      FROM sales_orders so LEFT JOIN customers c ON c.id = so.customer_id WHERE so.tenant_id = @t`,
    id: 'so.id', match: '(so.so_number LIKE @q OR c.name LIKE @q)', order: 'so.order_date DESC' },
  invoice: { select: `SELECT i.id, i.invoice_number AS code, c.name, i.payment_status AS sub, i.balance_amount AS amount, NULL AS unit, i.status, i.due_date AS date
      FROM invoices i LEFT JOIN customers c ON c.id = i.customer_id WHERE i.tenant_id = @t`,
    id: 'i.id', match: '(i.invoice_number LIKE @q OR c.name LIKE @q)', order: 'i.invoice_date DESC' },
  purchase_order: { select: `SELECT po.id, po.po_number AS code, s.name, CASE WHEN po.is_paid THEN 'paid' ELSE 'unpaid' END AS sub, po.total_amount AS amount, NULL AS unit, po.status, po.order_date AS date
      FROM purchase_orders po LEFT JOIN suppliers s ON s.id = po.supplier_id WHERE po.tenant_id = @t`,
    id: 'po.id', match: '(po.po_number LIKE @q OR s.name LIKE @q)', order: 'po.order_date DESC' },
}

router.get('/search', (req, res) => {
  const src = SRC[String(req.query.type || '')]
  if (!src) { res.status(400).json({ success: false, error: `type must be one of ${Object.keys(SRC).join(', ')}` }); return }
  const q = `%${String(req.query.q || '').slice(0, 100).replace(/[%_]/g, '')}%`
  res.json({ success: true, data: db.prepare(`${src.select} AND ${src.match} ORDER BY ${src.order} LIMIT 20`).all({ t: res.locals.tenantId, q }) })
})

// one record by id, to refresh a card's linked label
router.get('/record/:type/:id', (req, res) => {
  const src = SRC[req.params.type]
  if (!src) { res.status(400).json({ success: false, error: 'bad type' }); return }
  const row = db.prepare(`${src.select} AND ${src.id} = @id`).get({ t: res.locals.tenantId, id: req.params.id })
  if (!row) { res.status(404).json({ success: false, error: 'not found' }); return }
  res.json({ success: true, data: row })
})

export default router
