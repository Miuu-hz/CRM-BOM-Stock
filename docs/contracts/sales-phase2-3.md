# Implementation Contract: Sales Phase 2 (Stock Reservation + Billing at DO) & Phase 3 (Advance Payment)

## 1. Scope, Invariants & Explicit Code Conflicts Found

### 1.1 Architectural Invariants
1. **New Document Flow**: `SO (DRAFT → CONFIRMED always reserves stock; never blocks on shortage) → [Optional: Produce Shortfall WOs] → [Optional: Advance Receipt(s) ADV] → [Optional: Draft Invoice Preview] → DO (1..N partial/full deliveries) → DO Confirmed (DELIVERED) checks physical on_hand (DO_STOCK_SHORT unless allow_negative_stock = 1), deducts stock, releases reservation, posts COGS, issues real Tax Invoice/Invoice (INV), applies remaining advance, posts GL + VAT`.
2. **Stock Reservation vs Physical Deduction Rule**:
   - **SO Confirm (`CONFIRMED`) NEVER blocks on stock shortage**: Confirming an SO always reserves the full remaining qty (`sales_order_items.reserved_qty` in `base_unit`), even if `available` (`on_hand - reserved`) goes negative. Negative `available` means **"still to produce"**. When `available` is short for this SO, the `200 OK` confirm response returns a `shortfall` array and the UI opens `ProduceShortfallDialog` as a **non-blocking suggestion** (dismissing it leaves the SO `CONFIRMED` and reserved).
   - **DO Confirm (`DELIVERED`) owns the physical stock gate**: Confirming a DO checks physical `on_hand` (`quantity + sealed_qty * packFactor`) for every non-service stock line on that DO. When `on_hand` is short and `company_settings.allow_negative_stock !== 1` (and the SO is not a pre-deploy legacy-deducted SO), DO confirm rejects with `400 DO_STOCK_SHORT` and a Thai message listing the short items.
3. **Thai VAT Tax Point (ประมวลรัษฎากร ม.78 & ม.82/10)**:
   - Goods sale without prior payment: tax point is **delivery** (`DO` confirmed `DELIVERED` → issues `INV`, writes `vat_entries` on `delivery_date`).
   - Advance payment before delivery: requires a `CONFIRMED` (or later non-cancelled) SO (`400 SO_NOT_CONFIRMED` for `DRAFT` / `PENDING_APPROVAL`). Tax point is **payment receipt** (`ADV` issued → writes `vat_entries` on `receipt_date`). When `DO` later issues `INV`, output VAT on `INV` covers **only** the portion not already taxed by applied `ADV` rows, so VAT is never double-charged.
4. **Account Codes & COGS Rule**:
   - All GL postings MUST import `ACC` from [accountCodes.ts](backend/src/config/accountCodes.ts#L10-L101) (`ACC.AR`, `ACC.DEFERRED_REVENUE`, `ACC.OUTPUT_VAT`, `ACC.SALES_REVENUE`, `ACC.OTHER_INCOME`, `ACC.CASH`, `ACC.BANK`, `ACC.COGS_PRODUCT`, `ACC.RAW_MATERIAL`) and resolve bank sub-accounts via `resolveBankAccountGL` / `postingAccountId` in [accounting.service.ts](backend/src/services/accounting.service.ts#L103-L154) because trigger `trg_journal_lines_no_header` in [migrations.ts](backend/src/db/migrations.ts#L3950-L3965) rejects direct postings to `1102` when bank sub-accounts exist.
   - **COGS Account Unchanged (`1107`)**: DO confirm reuses the existing `blendIssuedUnitCost`, `postSoCogs`, and `reverseSoCogsForRestored` logic in [shared.ts](backend/src/routes/sales/shared.ts#L298-L434) (`Dr ACC.COGS_PRODUCT` `5101` / `Cr ACC.RAW_MATERIAL` `1107`, keyed to `referenceId = soId`, `sourceNumber = doNumber`) as-is, scoped to the DO's lines instead of SO confirm. Credit-note stock returns in [creditNotes.ts](backend/src/routes/sales/creditNotes.ts#L464-L540) keep their existing account logic unchanged.
5. **No New Sidebar Menu**: All UI lives inside existing [Sales.tsx](frontend/src/pages/Sales.tsx#L881-L905), [ApprovalInbox.tsx](frontend/src/pages/ApprovalInbox.tsx#L330-L470), and [Stock.tsx](frontend/src/pages/Stock.tsx#L637-L831).

### 1.2 Explicit Conflicts Between Owner/Advisor Decisions & Existing Code
1. **Conflict #1 — `ACC_META` Missing `ACC.DEFERRED_REVENUE` (`2108`)**:
   - `ACC.DEFERRED_REVENUE = '2108'` exists in [accountCodes.ts](backend/src/config/accountCodes.ts#L31) and in `DEFAULT_CHART_OF_ACCOUNTS` ([chartOfAccounts.ts](backend/src/config/chartOfAccounts.ts#L63)), **but is missing from `ACC_META`** ([accountCodes.ts](backend/src/config/accountCodes.ts#L107-L158)).
   - Without adding it in **T0**, `getOrCreateAccount(tenantId, ACC.DEFERRED_REVENUE)` in [accounting.service.ts](backend/src/services/accounting.service.ts#L47-L51) creates `2108` as `EXPENSE / DEBIT` on unseeded/test tenants. **T0 fixes `ACC_META`.**
2. **Conflict #2 — Existing SO Confirm Blocks on Stock & Existing DO Confirm Ignores `allow_negative_stock`**:
   - **Existing code**: [salesOrders.ts](backend/src/routes/sales/salesOrders.ts#L482-L494) and [approval.routes.ts](backend/src/routes/approval.routes.ts#L225-L246) block SO confirm with `400 INSUFFICIENT_STOCK` via `evaluateSalesOrderStock`, and deduct stock at confirm (`deductStockForSO` at [salesOrders.ts](backend/src/routes/sales/salesOrders.ts#L508)). Meanwhile [deliveryOrders.ts](backend/src/routes/sales/deliveryOrders.ts#L265) deducts `stock_items.quantity` on `DELIVERED` without checking physical `on_hand` or `company_settings.allow_negative_stock`.
   - **Contract Resolution**: Drop the blocking `evaluateSalesOrderStock` check and `deductStockForSO` call from SO confirm in both `salesOrders.ts` and `approval.routes.ts` (replace with unconditional reservation + `shortfall` array in response). Move the physical `on_hand` check to DO confirm, throwing `400 DO_STOCK_SHORT` unless `company_settings.allow_negative_stock = 1`.
3. **Conflict #3 — One-DO-Per-SO Lock & Auto-Shipped DO on Manual SO Status**:
   - **Existing code**: [shared.ts](backend/src/routes/sales/shared.ts#L696-L698) (`createDeliveryOrderForSO`) and [salesOrders.ts](backend/src/routes/sales/salesOrders.ts#L628-L631) block creating a DO if *any* non-cancelled DO already exists for that SO, and [salesOrders.ts](backend/src/routes/sales/salesOrders.ts#L523-L537) auto-creates a `SHIPPED` DO when SO status is manually set to `DELIVERED` / `COMPLETED`.
   - **Contract Resolution**: Remove the 1-DO-per-SO lock; allow creating DOs for remaining undelivered qty per SO line; disallow manual `PUT /sales-orders/:id/status` transitions to `PARTIAL`/`DELIVERED` on non-legacy SOs (`409 USE_DELIVERY_ORDER`).
4. **Conflict #4 — `DELIVERED` DO Cannot Currently Be Cancelled & Invoice Cancel Skips VAT Reversal**:
   - **Existing code**: [deliveryOrders.ts](backend/src/routes/sales/deliveryOrders.ts#L186-L193) returns `409` when cancelling a `DELIVERED` DO, and `cancelInvoiceNow` in [salesCancel.service.ts](backend/src/services/salesCancel.service.ts#L152-L176) reverses the GL journal (`INVOICE_CANCEL`) **but leaves `vat_entries` and `tax_transactions` untouched**.
   - **Contract Resolution**: Allow `DELIVERED` DO cancel through the `sales_cancel` approval gate (reversing DO stock movement, COGS via `reverseSoCogsForRestored`, `delivered_qty`, reservation, SO status, and cascading to its auto-issued invoice when that invoice has no unvoided post-invoice receipts/CNs/offsets), and add open-period delete / locked-period negative reversal for `vat_entries` + `tax_transactions` (matching [creditNotes.ts](backend/src/routes/sales/creditNotes.ts#L318-L401)).
5. **Conflict #5 — `credit_notes.invoice_id` is Currently `NOT NULL`**:
   - **Existing code**: [schema.ts](backend/src/db/schema.ts#L603) defines `credit_notes.invoice_id TEXT NOT NULL`, blocking Credit Notes against an Advance Receipt before delivery.
   - **Contract Resolution**: Rebuild `credit_notes` in [migrations.ts](backend/src/db/migrations.ts) (following the `invoices_new` rebuild pattern at [migrations.ts](backend/src/db/migrations.ts#L758-L785)) so `invoice_id` is nullable, adding `advance_receipt_id TEXT` and `CHECK (invoice_id IS NOT NULL OR advance_receipt_id IS NOT NULL)`.
6. **Conflict #6 — MCP Write Tools Policy ([sales.test.ts](backend/src/mcp/tools/sales.test.ts#L55-L66))**:
   - **Existing code**: [sales.ts](backend/src/mcp/tools/sales.ts#L16-L24) and [sales.test.ts](backend/src/mcp/tools/sales.test.ts#L55-L66) intentionally restrict Sales MCP to `create_quotation` and `get_sales_orders` (blocking AI write access to SO/INV/payments).
   - **Contract Resolution**: Keep the MCP write-tool restriction enforced by `sales.test.ts` intact; wire `get_sales_orders` in [sales.ts](backend/src/mcp/tools/sales.ts#L216-L244) and `search(category="stock")` in [search.ts](backend/src/mcp/tools/search.ts#L36-L82) to call the shared reservation/SO service functions rather than duplicating SQL.

---

## 2. Database Schema, Reservation Model & Migrations

All schema updates go into [schema.ts](backend/src/db/schema.ts) (fresh DBs) and [migrations.ts](backend/src/db/migrations.ts) (existing DBs, using `try { db.exec('ALTER TABLE ...') } catch {}` for columns and idempotent `CREATE TABLE IF NOT EXISTS` / table-rebuild guards).

### 2.1 Stock Reservation Model & Rationale
**Choice**: Store `reserved_qty REAL NOT NULL DEFAULT 0` (converted to `stock_items.base_unit` via `resolveLineBaseQty` in [shared.ts](backend/src/routes/sales/shared.ts#L194-L224)) directly on `sales_order_items`, alongside `invoiced_qty REAL NOT NULL DEFAULT 0`.

**Why `sales_order_items.reserved_qty` beats a separate `stock_reservations` table**:
1. Every reservation in Sales Phase 2 has a strict 1:1 lifecycle with an SO line (`sales_order_items.id`).
2. Because SO lines can be sold in pack/alias units (`unit != stock_items.base_unit`), freezing `reserved_qty` in `base_unit` at confirm/edit time lets `GET /api/stock` compute `reserved` for all SKUs in **one** grouped SQL query (`SUM(soi.reserved_qty)`) with zero N+1 unit-conversion queries and zero drift if conversion factors change later.
3. Partial DO confirmation updates `delivered_qty`, `invoiced_qty`, and `reserved_qty` in one atomic single-row `UPDATE`.

**Canonical Stock & Shortfall Formulas** (centralized in `stockReservation.service.ts` + [stockValue.service.ts](backend/src/services/stockValue.service.ts#L24-L27)):
- `on_hand` (base unit) = `availableQuantity(item, tenantId)` = `item.quantity + (item.sealed_qty || 0) * packFactor`.
- `reserved` (base unit, total across tenant) =
  ```sql
  SELECT COALESCE(SUM(soi.reserved_qty), 0)
  FROM sales_order_items soi
  JOIN sales_orders so ON so.id = soi.sales_order_id AND so.tenant_id = soi.tenant_id
  WHERE soi.tenant_id = ? AND soi.stock_item_id = ?
    AND so.status IN ('CONFIRMED', 'PROCESSING', 'READY', 'PARTIAL')
    AND COALESCE(so.legacy_stock_deducted, 0) = 0
  ```
- `available` (base unit, can be **negative** when make-to-order demand exceeds stock on hand) = `roundQty(on_hand - reserved)`.
- **Line invariant for non-legacy SOs** in `CONFIRMED | PROCESSING | READY | PARTIAL`:
  `reserved_qty = roundQty(resolveLineBaseQty(tenantId, stock_item_id, MAX(0, quantity - delivered_qty), unit))`.
  For `DRAFT | PENDING_APPROVAL | DELIVERED | COMPLETED | CANCELLED`, service items, or when `legacy_stock_deducted = 1`: `reserved_qty = 0`.
- **Per-SO Shortfall Formula (works identically before, during, and after SO confirm)**:
  Because SO confirm immediately sets `this_so.reserved_qty`, evaluating shortfall for `soId` MUST exclude `soId`'s own reservation from `otherReserved`:
  - `otherReservedQty = getReservedQtyMap(tenantId, [stockItemId], { excludeSalesOrderId: soId }).get(stockItemId) || 0`
  - `availableForThisSO = roundQty(on_hand - otherReservedQty)`
  - `requiredBaseQty = roundQty(resolveLineBaseQty(tenantId, stock_item_id, MAX(0, quantity - delivered_qty), unit))`
  - `shortfallQty = Math.max(0, roundQty(requiredBaseQty - Math.max(0, availableForThisSO)))`
  *(Note: `Math.max(0, availableForThisSO)` ensures that if prior SOs already drove `availableForThisSO` negative — e.g., `on_hand = 2`, `SO-1` reserved `5` so `availableForThisSO = -3` — and `SO-2` orders `4`, `SO-2`'s own shortfall is `4`, not `7`, so `SO-2` doesn't double-produce `SO-1`'s deficit!)*

### 2.2 Column Additions (`try/catch ALTER TABLE` in `migrations.ts`)

```sql
-- 1. sales_orders
ALTER TABLE sales_orders ADD COLUMN legacy_stock_deducted INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sales_orders ADD COLUMN advance_received_amount REAL NOT NULL DEFAULT 0;
ALTER TABLE sales_orders ADD COLUMN advance_applied_amount REAL NOT NULL DEFAULT 0;

-- 2. sales_order_items
ALTER TABLE sales_order_items ADD COLUMN reserved_qty REAL NOT NULL DEFAULT 0;
ALTER TABLE sales_order_items ADD COLUMN invoiced_qty REAL NOT NULL DEFAULT 0;

-- 3. delivery_order_items (links partial DO line to exact SO line + freezes deducted base_qty)
ALTER TABLE delivery_order_items ADD COLUMN sales_order_item_id TEXT;
ALTER TABLE delivery_order_items ADD COLUMN base_qty REAL;
ALTER TABLE delivery_order_items ADD COLUMN unit_price REAL DEFAULT 0;
ALTER TABLE delivery_order_items ADD COLUMN discount_percent REAL DEFAULT 0;

-- 4. invoices (1:1 with DO + advance tracking)
ALTER TABLE invoices ADD COLUMN delivery_order_id TEXT;
ALTER TABLE invoices ADD COLUMN gross_tax_amount REAL;
ALTER TABLE invoices ADD COLUMN advance_applied_amount REAL NOT NULL DEFAULT 0;
ALTER TABLE invoices ADD COLUMN advance_base_amount REAL NOT NULL DEFAULT 0;
ALTER TABLE invoices ADD COLUMN advance_vat_amount REAL NOT NULL DEFAULT 0;

-- 5. invoice_items (exact lineage for CN returns)
ALTER TABLE invoice_items ADD COLUMN sales_order_item_id TEXT;
ALTER TABLE invoice_items ADD COLUMN delivery_order_item_id TEXT;
```

**Indexes**:
```sql
CREATE UNIQUE INDEX IF NOT EXISTS idx_invoices_active_do
  ON invoices(tenant_id, delivery_order_id)
  WHERE delivery_order_id IS NOT NULL AND status != 'CANCELLED';

CREATE INDEX IF NOT EXISTS idx_soi_tenant_stock_reserved
  ON sales_order_items(tenant_id, stock_item_id)
  WHERE reserved_qty > 0;
```

### 2.3 New Tables (`CREATE TABLE IF NOT EXISTS` in `migrations.ts` & `schema.ts`)

```sql
-- 1. Audit log of every edit on a confirmed SO (Decision #5)
CREATE TABLE IF NOT EXISTS sales_order_edit_logs (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  sales_order_id TEXT NOT NULL,
  edited_by TEXT NOT NULL,
  edited_by_name TEXT,
  edited_at TEXT NOT NULL DEFAULT (datetime('now')),
  approval_request_id TEXT,
  change_direction TEXT NOT NULL CHECK (change_direction IN ('UP', 'DOWN', 'SAME')),
  old_total REAL NOT NULL,
  new_total REAL NOT NULL,
  reason TEXT,
  before_json TEXT NOT NULL,
  after_json TEXT NOT NULL,
  FOREIGN KEY (sales_order_id) REFERENCES sales_orders(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_so_edit_logs_so
  ON sales_order_edit_logs(tenant_id, sales_order_id, edited_at DESC);

-- 2. Advance Receipt / Tax Invoice (ใบเสร็จรับเงินมัดจำ/ใบกำกับภาษีรับล่วงหน้า — Decision #9)
CREATE TABLE IF NOT EXISTS advance_receipts (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  advance_number TEXT NOT NULL,
  sales_order_id TEXT NOT NULL,
  customer_id TEXT NOT NULL,
  receipt_date TEXT NOT NULL,
  payment_method TEXT NOT NULL CHECK (payment_method IN ('CASH', 'TRANSFER', 'BANK_TRANSFER', 'CHEQUE', 'CREDIT_CARD', 'QR', 'PROMPTPAY')),
  payment_reference TEXT,
  bank_account_id TEXT,
  subtotal_amount REAL NOT NULL,            -- ex-VAT base credited to 2108
  tax_rate REAL NOT NULL DEFAULT 7,
  vat_inclusive INTEGER NOT NULL DEFAULT 1,
  tax_amount REAL NOT NULL DEFAULT 0,       -- output VAT credited to 2104 on receipt_date
  total_amount REAL NOT NULL,               -- gross cash/bank received
  applied_amount REAL NOT NULL DEFAULT 0,   -- gross applied to DO invoices so far
  credited_amount REAL NOT NULL DEFAULT 0,  -- gross reduced via Advance Credit Notes
  remaining_amount REAL NOT NULL,           -- total_amount - applied_amount - credited_amount
  remaining_base REAL NOT NULL,             -- remaining ex-VAT in 2108
  remaining_vat REAL NOT NULL,              -- remaining VAT already remitted on this ADV
  status TEXT NOT NULL DEFAULT 'ISSUED'
    CHECK (status IN ('ISSUED', 'PARTIAL_APPLIED', 'APPLIED', 'CREDITED', 'CANCELLED')),
  journal_entry_id TEXT,
  cancel_reason TEXT,
  cancelled_at TEXT,
  cancelled_by TEXT,
  notes TEXT,
  created_by TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now')),
  UNIQUE(tenant_id, advance_number),
  FOREIGN KEY (sales_order_id) REFERENCES sales_orders(id),
  FOREIGN KEY (customer_id) REFERENCES customers(id)
);
CREATE INDEX IF NOT EXISTS idx_adv_receipts_so
  ON advance_receipts(tenant_id, sales_order_id, status);

-- 3. FIFO Applications of Advance Receipts onto DO Invoices (Decision #10)
CREATE TABLE IF NOT EXISTS advance_applications (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  advance_receipt_id TEXT NOT NULL,
  sales_order_id TEXT NOT NULL,
  invoice_id TEXT NOT NULL,
  applied_base REAL NOT NULL,
  applied_vat REAL NOT NULL,
  applied_total REAL NOT NULL,
  journal_entry_id TEXT,
  status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE', 'REVERSED')),
  reversed_at TEXT,
  created_at TEXT DEFAULT (datetime('now')),
  FOREIGN KEY (advance_receipt_id) REFERENCES advance_receipts(id),
  FOREIGN KEY (invoice_id) REFERENCES invoices(id)
);
CREATE INDEX IF NOT EXISTS idx_adv_apps_invoice ON advance_applications(tenant_id, invoice_id, status);
CREATE INDEX IF NOT EXISTS idx_adv_apps_adv ON advance_applications(tenant_id, advance_receipt_id, status);
```

### 2.4 Table Rebuilds in `migrations.ts`
1. **`credit_notes` rebuild** (`rebuildCreditNotesForAdvanceReceipts()`, guarded by checking `PRAGMA table_info(credit_notes)` where `invoice_id` has `notnull === 1` or `advance_receipt_id` is absent):
   - Make `invoice_id TEXT` nullable.
   - Add `advance_receipt_id TEXT REFERENCES advance_receipts(id)`, `sales_order_id TEXT`, and `settlement_choice TEXT CHECK (settlement_choice IS NULL OR settlement_choice IN ('AR_OFFSET', 'CUSTOMER_CREDIT', 'REFUND'))`.
   - Add table constraint `CHECK (invoice_id IS NOT NULL OR advance_receipt_id IS NOT NULL)`.
2. **`payment_attachments` rebuild** (`rebuildPaymentAttachmentsForAdvanceReceipts()`, guarded by checking `sqlite_master.sql` for `'ADVANCE_RECEIPT'`):
   - Widen `CHECK(ref_type IN ('RECEIPT', 'AP_PAYMENT', 'INVOICE', 'BILL', 'POS_SALE', 'ADVANCE_RECEIPT'))` at [schema.ts](backend/src/db/schema.ts#L570).

### 2.5 Number Sequence Registration
- [docSeq.ts](backend/src/utils/docSeq.ts#L40-L47) `DOC_NUMBER_TABLES`: add `['ADVANCE_RECEIPT', 'advance_receipts']` (default prefix `'ADV'`, format `ADVYYYYMM-XXXX` via `generateDocNumber('ADVANCE_RECEIPT', tenantId, 'ADV')`).
- [id.ts](backend/src/utils/id.ts#L39-L44) `NUMBER_COL_OVERRIDES`: add `advance_receipts: 'advance_number'`.
- Draft Invoice preview (Decision #4): **computed on-the-fly** (`DRAFT-{so_number}`), never persisted in `invoices`, never consumes `INVOICE` sequence.

---

## 3. State Machines (Old vs New & Existing Row Mapping)

### 3.1 Sales Order (`sales_orders.status` & `sales_orders.payment_status`)
- **Old `status`**: `DRAFT → PENDING_APPROVAL → CONFIRMED (blocked on stock, deducted stock + COGS) → PROCESSING → READY → PARTIAL / DELIVERED (auto-created SHIPPED DO) → COMPLETED`, or `CANCELLED`.
- **New `status`**:
  - `DRAFT`: editable freely; `reserved_qty = 0`. Advance payment blocked (`400 SO_NOT_CONFIRMED`).
  - `PENDING_APPROVAL`: awaiting confirm approval (when `sales_order` approval rule is active). `reserved_qty = 0`. Advance payment blocked (`400 SO_NOT_CONFIRMED`). *(Note: when an already-`CONFIRMED` SO has a pending downward item-edit request, its `status` remains `CONFIRMED` with current reservations held, while a pending `doc_edit` row in `approval_requests` blocks creating a DO until decided.)*
  - `CONFIRMED`: **NEVER blocks on stock shortage.** Always reserves full remaining qty (`sales_order_items.reserved_qty` in `base_unit`; zero `stock_movements`, zero `SO_COGS`). Response includes `shortfall` array so UI can offer `ProduceShortfallDialog` as a suggestion. Items are editable via `PUT /api/sales/sales-orders/:id/confirmed-items` **only while zero non-cancelled DOs exist**.
  - `PROCESSING` / `READY`: warehouse prep stages; reservation stays active; DOs and advance payments allowed.
  - `PARTIAL`: set **automatically** on DO confirm/cancel when `0 < SUM(delivered_qty) < SUM(quantity)`. Remaining undelivered qty stays reserved. Item editing locked.
  - `DELIVERED`: set **automatically** on DO confirm when `SUM(delivered_qty) >= SUM(quantity)` across all lines (`reserved_qty = 0`). Direct manual transition `READY/PARTIAL → DELIVERED` via `PUT /:id/status` is **blocked** (`409 USE_DELIVERY_ORDER`) unless `so.legacy_stock_deducted === 1`.
  - `COMPLETED`: manual or auto close after `DELIVERED` and `payment_status === 'PAID'`.
  - `CANCELLED`: sets `reserved_qty = 0`; blocked (`409 HAS_ACTIVE_DO`) if non-cancelled DOs exist; if remaining unapplied advance > 0, settles via Advance Credit Note (refund or customer credit) in the same cancel flow.
- **`payment_status` on `sales_orders`**:
  - Let `totalSettled = advanceRemainingAmount + SUM(activeInvoices.paid_amount + activeInvoices.advance_applied_amount)`:
    - `UNPAID` when `totalSettled <= 0.005`
    - `PARTIAL` when `0.005 < totalSettled < so.total_amount - 0.005`
    - `PAID` when `totalSettled >= so.total_amount - 0.005`
- **Mapping existing `sales_orders` rows**: Status strings unchanged. Pre-deploy rows with `stock_movements` evidence get `legacy_stock_deducted = 1` and `reserved_qty = 0` (Section 7).

### 3.2 Delivery Order (`delivery_orders.status`)
- **Old**: 1 DO per SO; `DRAFT → READY → SHIPPED → DELIVERED` (deducted stock without `allow_negative_stock` check, no COGS, no Invoice; `DELIVERED` could not be cancelled).
- **New**: 1..N DOs per SO; per-line `quantity <= soLine.quantity - soLine.delivered_qty - otherOpenDOQty`.
  - `DRAFT` / `READY` / `SHIPPED`: logistics prep stages. Open DO line quantities count as allocated against the SO line so concurrent draft DOs cannot exceed remaining SO qty, while physical stock is still **only** reserved on the SO. Can be cancelled directly (`PUT /delivery-orders/:id/status { status: 'CANCELLED' }`) with zero GL/stock impact.
  - `DELIVERED` (**Confirm DO** — via `POST /api/sales/delivery-orders/:id/confirm` or `PUT /api/sales/delivery-orders/:id/status { status: 'DELIVERED' }`):
    In a **single `db.transaction`**:
    1. **Physical Stock Check (`DO_STOCK_SHORT`)**: For non-legacy SOs, checks `on_hand` (`stock_items.quantity + sealedInBase`, auto-unpacking sealed packs via `autoUnpackIfNeeded` just like [shared.ts](backend/src/routes/sales/shared.ts#L235-L250)) against required base qty per DO line. If any line is short and `company_settings.allow_negative_stock !== 1`, aborts with `400 DO_STOCK_SHORT` and a Thai message listing every short item.
    2. Deducts `stock_items.quantity`, inserts `OUT` `stock_movements` (`reference = 'DO: ' + doNumber`, `source_line_id = soItemId`), updates `blendIssuedUnitCost`, and calls `postSoCogs(tenantId, so.id, so.so_number, totalDoCogs, ...)` (`Dr 5101 / Cr 1107`) — **skipped** if `so.legacy_stock_deducted === 1`.
    3. Increments `sales_order_items.delivered_qty` & `invoiced_qty`, decrements `reserved_qty`, recomputes `sales_orders.status` (`PARTIAL` or `DELIVERED`), creates/resolves `backorders` if requested.
    4. Auto-issues `invoices` row (`delivery_order_id = do.id`, `invoice_date = delivery_date`) — **skipped** only if `so.legacy_stock_deducted === 1` AND an active legacy SO-level invoice (`delivery_order_id IS NULL`) already covers the SO.
    5. Applies remaining `advance_receipts` on the SO FIFO (`advance_applications`), posts `INVOICE` + `ADVANCE_APPLY` journals, writes `vat_entries` for un-taxed VAT.
  - `CANCELLED` from `DELIVERED`: gated by `sales_cancel`. Blocked (`409 INVOICE_HAS_PAYMENTS`) if the linked Invoice has unvoided post-invoice `receipts`, active `credit_notes`, or active `customer_offsets`. Reverses DO stock (`RETURN` `reference = 'DO: ' + doNumber`), reverses COGS via `reverseSoCogsForRestored`, decrements `delivered_qty` & `invoiced_qty`, restores `reserved_qty` on open SO, recomputes SO status, and cancels the linked Invoice (reversing `ADVANCE_APPLY`, `INVOICE` journal, and `vat_entries`).
- **Mapping existing `delivery_orders` rows**: Existing statuses stay valid; migration backfills `delivery_order_items.sales_order_item_id`.

### 3.3 Invoice (`invoices.status` & `invoices.payment_status`)
- **Draft Invoice Preview**: Returned dynamically by `GET /api/sales/sales-orders/:id/draft-invoice` (`DRAFT-{so_number}`). Never stored in `invoices`.
- **Issued Invoice (`ISSUED` / `PAID` / `OVERDUE` / `CANCELLED`)**:
  - Auto-created 1:1 on DO confirm (`invoices.delivery_order_id = do.id`).
  - Manual `POST /api/sales/invoices` from SO returns `409 INVOICE_ISSUED_ON_DELIVERY` for non-legacy SOs, and remains enabled only for pre-deploy legacy SOs (`legacy_stock_deducted = 1` with no invoice yet).
  - At issuance: `PAID` (`status = 'PAID'`, `payment_status = 'PAID'`, `balance_amount = 0`) if `advance_applied_amount >= total_amount - 0.005`; `PARTIAL` (`status = 'ISSUED'`) if `0 < advance_applied_amount < total_amount - 0.005`; else `UNPAID` (`status = 'ISSUED'`).
- **Mapping existing `invoices` rows**: Existing `ISSUED` / `PAID` / `OVERDUE` / `CANCELLED` / `DRAFT` rows remain valid (`delivery_order_id = NULL`, `advance_applied_amount = 0`, `gross_tax_amount = tax_amount`).

### 3.4 Advance Receipt (`advance_receipts.status`) — New in Phase 3
- `ISSUED` (`applied_amount == 0 && credited_amount == 0`) → `PARTIAL_APPLIED` (`remaining_amount > 0.005`) → `APPLIED` (`remaining_amount <= 0.005 && applied_amount > 0`) or `CREDITED` (`remaining_amount <= 0.005 && applied_amount == 0 && credited_amount > 0`), or `CANCELLED` (voided when `applied_amount == 0 && credited_amount == 0`, gated by `sales_cancel`).

---

## 4. Journal Entries, Pro-Rata Math & `vat_entries` Matrix

### 4.1 Multi-DO Header Discount / Extra Charge Pro-Rata Formula
To guarantee that across $k$ partial DOs `SUM(invoices.total_amount) === so.total_amount` to the satang:
- Let `soRawSubtotal = SUM(soLine.total_price)` and `doRawSubtotal = SUM(doLineTotal)`.
- `isFinalDO = every SO line has (delivered_qty_after_this_do >= quantity - 1e-6)`.
- **Header Discount**: If `isFinalDO`, `doDiscount = MAX(0, r2(so.discount_amount - SUM(priorActiveInvoices.discount_amount)))`; else `doDiscount = soRawSubtotal > 0 ? r2(so.discount_amount * (doRawSubtotal / soRawSubtotal)) : 0`.
- **Header Extra Charge**: Billed on the first DO (`priorActiveInvoices.length === 0 ? r2(so.extra_charge_amount) : 0`), or on `isFinalDO` any unbilled remainder `MAX(0, r2(so.extra_charge_amount - SUM(priorActiveInvoices.extra_charge_amount)))`.
- **VAT Calculation**: `calcVat(doRawSubtotal, { rate: so.tax_rate, discountAmount: doDiscount, inclusive: so.vat_inclusive === 1, extraCharge: doExtraCharge })` from [vat.ts](backend/src/utils/vat.ts#L50-L92), reconciling 1-satang rounding drift on `isFinalDO` against `r2(so.tax_amount - SUM(priorActiveInvoices.gross_tax_amount))`.

### 4.2 Advance Application & Anti-Double-VAT Formula
When a DO Invoice has gross commercial total `invTotal = netGoodsAndExtraExVat + grossVat`:
1. Fetch active `advance_receipts` on `so.id` with `remaining_amount > 0.005` ordered `receipt_date ASC, created_at ASC` (FIFO).
2. For each `adv` while `needGross > 0.005`:
   - `takeGross = r2(Math.min(needGross, adv.remaining_amount))`.
   - If `Math.abs(takeGross - adv.remaining_amount) < 0.005` (exhausting this `adv`): `takeBase = adv.remaining_base`, `takeVat = adv.remaining_vat` (exact remainder — zero rounding residue in `2108` or `2104`).
   - Else: `takeVat = adv.total_amount > 0 ? Math.min(adv.remaining_vat, r2(adv.tax_amount * (takeGross / adv.total_amount))) : 0`, `takeBase = r2(takeGross - takeVat)`.
3. Sum across FIFO rows: `appliedBase = SUM(takeBase)`, `appliedVat = SUM(takeVat)`, `appliedGross = SUM(takeGross)`.
4. **Invoice Tax & Balance**:
   - `gross_tax_amount = grossVat`, `advance_base_amount = appliedBase`, `advance_vat_amount = appliedVat`, `advance_applied_amount = appliedGross`
   - `tax_amount` (net Output VAT on this Invoice) = `MAX(0, r2(grossVat - appliedVat))`
   - `unappliedBase` (taxable base for `vat_entries` on this Invoice) = `MAX(0, r2((netRev + extraCharge) - appliedBase))`
   - `balance_amount = MAX(0, r2(invTotal - appliedGross))`

### 4.3 Complete Journal & `vat_entries` Event Matrix

> **VAT Reversal Rule**: Matches [creditNotes.ts](backend/src/routes/sales/creditNotes.ts#L318-L401): if `tax_period_locks` for `(tenantId, year, month)` is unlocked **and** `monthClose` is open, `DELETE` the `vat_entries` + `tax_transactions` row; if locked, insert a compensating negative `OUTPUT` row dated today (`document_number = '{docNo}-REV'`).

| # | Event | `referenceType` (`referenceId`) | Journal Lines (`ACC.*`) | `vat_entries` Action |
|---|---|---|---|---|
| **E1** | **SO Confirm** (`DRAFT → CONFIRMED`) | None | **None** (sets `sales_order_items.reserved_qty` only) | **None** |
| **E2** | **Receive Advance Payment** (`POST /sales-orders/:id/advance-receipts`) | `ADVANCE_RECEIPT` (`adv.id`) | `Dr` Cash (`ACC.CASH`) or Bank (`resolveBankAccountGL` / `ACC.BANK`) = `total_amount`<br>`Cr` `ACC.DEFERRED_REVENUE` (`2108`) = `subtotal_amount`<br>`Cr` `ACC.OUTPUT_VAT` (`2104`) = `tax_amount` (if `> 0`) | **INSERT** `OUTPUT` on `receipt_date`: `document_type='ADVANCE_RECEIPT'`, `document_id=adv.id`, `document_number=adv.advance_number`, `base_amount=subtotal_amount`, `vat_amount=tax_amount`, `total_amount=total_amount` (when `tax_amount > 0`) |
| **E3** | **Confirm DO (`DELIVERED`) — Stock & COGS** *(reuses `postSoCogs` in [shared.ts](backend/src/routes/sales/shared.ts#L310-L328))* | `SO_COGS` (`so.id`, `sourceNumber = do.do_number`) | `Dr` `ACC.COGS_PRODUCT` (`5101`) = `doCogsTotal`<br>`Cr` `ACC.RAW_MATERIAL` (`1107`) = `doCogsTotal` *(only when `doCogsTotal > 0.005` and `!legacy`)* | **None** |
| **E4** | **Confirm DO (`DELIVERED`) — Auto-Issue Invoice** | `INVOICE` (`inv.id`) | `Dr` `ACC.AR` (`1104`) = `r2(netRev + extraCharge + inv.tax_amount)`<br>`Cr` `ACC.SALES_REVENUE` (`4101`) = `netRev`<br>`Cr` `ACC.OTHER_INCOME` (`4201`) = `extraCharge` (if `> 0`)<br>`Cr` `ACC.OUTPUT_VAT` (`2104`) = `inv.tax_amount` *(net un-taxed VAT, if `> 0`)* | **INSERT** `OUTPUT` on `delivery_date`: `document_type='INVOICE'`, `document_id=inv.id`, `document_number=inv.invoice_number`, `base_amount=unappliedBase`, `vat_amount=inv.tax_amount`, `total_amount=r2(unappliedBase + inv.tax_amount)` *(only when `inv.tax_amount > 0`)* |
| **E5** | **Confirm DO (`DELIVERED`) — Apply Remaining Advance** (when `appliedBase > 0`) | `ADVANCE_APPLY` (`inv.id`) | `Dr` `ACC.DEFERRED_REVENUE` (`2108`) = `advance_base_amount`<br>`Cr` `ACC.AR` (`1104`) = `advance_base_amount` | **None** (VAT was already remitted at E2) |
| **E6** | **Receive Post-Invoice Payment** (`POST /invoices/:id/payments`) | `RECEIPT` (`rc.id`) | `Dr` Cash (`ACC.CASH`) or Bank (`resolveBankAccountGL` / `ACC.BANK`) = `amount`<br>`Cr` `ACC.AR` (`1104`) = `amount` | **None** |
| **E7** | **Void Post-Invoice Receipt** (`DELETE /receipts/:id`) | `RECEIPT_VOID` (`rc.id`) | Exact mirror of E6 (`Cr` Cash/Bank, `Dr` `ACC.AR`) | **None** |
| **E8** | **Cancel Unapplied Advance Receipt** (`DELETE /advance-receipts/:id`) | `ADVANCE_RECEIPT_VOID` (`adv.id`) | Exact mirror of E2 (`Dr` `ACC.DEFERRED_REVENUE`, `Dr` `ACC.OUTPUT_VAT`, `Cr` Cash/Bank) | Open period: **DELETE** `vat_entries` (`document_type='ADVANCE_RECEIPT'`, `document_id=adv.id`). Locked period: **INSERT** negative `OUTPUT` row |
| **E9** | **Cancel DO (`DELIVERED → CANCELLED`) & Linked Invoice** | `SO_COGS_CANCEL` (`so.id`)<br>`ADVANCE_APPLY_REV` (`inv.id`)<br>`INVOICE_CANCEL` (`inv.id`) | 1. `RETURN` stock movement + `reverseSoCogsForRestored` (`Dr ACC.RAW_MATERIAL 1107 / Cr ACC.COGS_PRODUCT 5101`)<br>2. Reverse E5 (`Dr ACC.AR 1104 / Cr ACC.DEFERRED_REVENUE 2108` = `advance_base_amount`) + restore `advance_receipts.remaining_*`<br>3. `reverseSalesJournal` (`Dr 4101`, `Dr 4201`, `Dr 2104`, `Cr 1104`) | Open period: **DELETE** `vat_entries` for `inv.id`. Locked period: **INSERT** negative `OUTPUT` row |
| **E10** | **Issue Credit Note on DO Invoice** *(existing [creditNotes.ts](backend/src/routes/sales/creditNotes.ts#L272-L540) account logic kept)* | `CREDIT_NOTE` (`cn.id`) + `CREDIT_NOTE_COGS` (`cn.id`) | `Dr` `ACC.SALES_REVENUE` (`4101`) = `cn.subtotal`<br>`Dr` `ACC.OUTPUT_VAT` (`2104`) = `cn.vat_amount`<br>`Cr` `ACC.AR` (`1104`) = `cn.total_amount`<br>*(If goods return, unchanged)*: `Dr ACC.RAW_MATERIAL (1107) / Cr ACC.COGS_PRODUCT (5101)` | **INSERT** negative `OUTPUT` row (`-subtotal`, `-vat_amount`, `-total_amount`) on `credit_date` |
| **E11** | **Issue Credit Note on Advance Receipt** (SO edited down or cancelled below advance — Decision #11) | `CREDIT_NOTE` (`cn.id`) [+ `CUSTOMER_REFUND` (`offset.id`) if refunded] | 1. CN: `Dr` `ACC.DEFERRED_REVENUE` (`2108`) = `excessBase`, `Dr` `ACC.OUTPUT_VAT` (`2104`) = `excessVat`, `Cr` `ACC.AR` (`1104`) = `excessGross` + `registerCredit(sourceType='CREDIT_NOTE')`<br>2a. Keep as credit: stays in `customer_credits`<br>2b. Refund now: call `refundCredit()` → `Dr ACC.AR (1104) / Cr Cash or Bank = excessGross` | **INSERT** negative `OUTPUT` row (`-excessBase`, `-excessVat`, `-excessGross`) on `credit_date` |
| **E12** | **Cancel Credit Note** (`PUT /credit-notes/:id/cancel`) | `CREDIT_NOTE_CANCEL` (`cn.id`) | Mirror of E10 or E11 (if Advance CN: restores `advance_receipts.remaining_*`, blocks `409` if `customer_credits` was already offset/refunded) | Open period: **DELETE** CN `vat_entries`. Locked period: **INSERT** positive `OUTPUT` reversal |

### 4.4 Worked Satang-Exact T-Account Proof (Partial Advance 50% → Full Delivery → Final Receipt)
Order: `100.00` ex-VAT + `7.00` VAT = `107.00`.
1. **Advance 50% (`53.50`)**: `Dr Bank 53.50` | `Cr 2108 (50.00)`, `Cr 2104 (3.50)`. `vat_entries`: `+50.00 / +3.50`.
2. **DO 100% (`107.00`)**:
   - `INVOICE`: `Dr 1104 AR 103.50` | `Cr 4101 Revenue 100.00`, `Cr 2104 VAT 3.50`. `vat_entries`: `+50.00 / +3.50`.
   - `ADVANCE_APPLY`: `Dr 2108 (50.00)` | `Cr 1104 AR (50.00)`.
   - Net `1104 AR` on GL = `103.50 - 50.00 = 53.50` === `invoice.balance_amount` (`107.00 - 53.50 = 53.50`).
3. **Receipt (`53.50`)**: `Dr Bank 53.50` | `Cr 1104 AR 53.50`.
- **Final Balances**: `Bank = 107.00 Dr`, `1104 AR = 0.00`, `2108 = 0.00`, `4101 = 100.00 Cr`, `2104 = 7.00 Cr`, total `vat_entries` = `100.00 base / 7.00 VAT`.

---

## 5. Complete REST Endpoints Specification

All Sales endpoints sit under `/api/sales` (authenticated via `authenticate` + `tenantIsolation` in [index.ts](backend/src/index.ts)).

### 5.1 Stock Reservation & Non-Blocking SO Confirm / Shortfall
1. **`GET /api/stock`** ([stock.routes.ts](backend/src/routes/stock.routes.ts#L104-L149)) — Authenticated user with stock view
   - **Response addition per item**: `{ ..., onHandQty: number, reservedQty: number, availableQty: number }` (all in `base_unit`; `availableQty` may be `< 0` when reserved exceeds physical on-hand).
2. **`PUT /api/sales/sales-orders/:id/status`** ([salesOrders.ts](backend/src/routes/sales/salesOrders.ts#L454-L558)) — Authenticated sales user (`sales_order` gate on `CONFIRMED`; `sales_cancel` gate on `CANCELLED`)
   - **Body**: `{ status: string, reason?: string, excessAdvanceAction?: { settlementChoice: 'REFUND' | 'CUSTOMER_CREDIT', paymentMethod?: string, bankAccountId?: string | null, creditDate?: string } }`
   - **Behavior**:
     - `DRAFT → CONFIRMED`: **NEVER blocks on stock shortage.** Validates only unit convertibility (`400 UNCONVERTIBLE_UNIT` — `"ไม่พบการแปลงหน่วย {soUnit} → {baseUnit} สำหรับ {name}"`). Sets `status = 'CONFIRMED'`, writes `sales_order_items.reserved_qty` for all lines (even if `availableQty` becomes negative), writes **zero** `stock_movements` and **zero** `SO_COGS`, and returns:
       `200 { success: true, data: salesOrder, shortfall: ShortfallSummaryItem[] }`
       where each `ShortfallSummaryItem` is `{ soItemId, stockItemId, sku, itemName, orderedQty, orderedUnit, requiredBaseQty, onHandQty, reservedQty, availableQty, shortfallQty, baseUnit }`.
     - `READY/PARTIAL → DELIVERED`: Returns `409 USE_DELIVERY_ORDER` (`"กรุณายืนยันใบส่งของ (DO) เพื่อตัดสต็อกและออกใบกำกับภาษี"`) unless `so.legacy_stock_deducted === 1`.
     - `* → CANCELLED`: Blocked (`409 HAS_ACTIVE_DO` — `"กรุณายกเลิกใบส่งของที่ผูกอยู่ก่อนยกเลิกคำสั่งขาย"`) if non-cancelled DOs exist. If remaining unapplied advance > 0 and `excessAdvanceAction` is omitted, returns `409 ADVANCE_SETTLEMENT_REQUIRED` (`"คำสั่งขายนี้มีเงินมัดจำคงเหลือ กรุณาเลือกคืนเงินหรือเก็บเป็นเครดิตลูกค้า"`); if provided, issues Advance CN + optional refund upon `sales_cancel` execution.
3. **`GET /api/sales/sales-orders/:id/production-plan`** & **`POST /api/sales/sales-orders/:id/produce-shortfall`** ([salesOrders.ts](backend/src/routes/sales/salesOrders.ts#L597-L619), [salesOrderProduction.service.ts](backend/src/services/salesOrderProduction.service.ts#L144-L380))
   - Computes shortfall against `availableForThisSO = onHandQty - otherReservedQty` (excluding `soId`'s own `reserved_qty`), so `ProduceShortfallDialog` works seamlessly after the SO is already `CONFIRMED`!

### 5.2 Confirmed SO Item Editing & Diff History (Decision #5)
4. **`PUT /api/sales/sales-orders/:id/confirmed-items`** — Authenticated sales user (`STAFF+` if total goes DOWN → routed to approval gate; `MANAGER | ADMIN | MASTER | OWNER` required if total goes UP or stays SAME)
   - **Body**:
     ```json
     {
       "deliveryDate": "2026-12-15",
       "dueDate": "2026-12-30",
       "customerPoNumber": "PO-99",
       "taxRate": 7,
       "vatInclusive": false,
       "discountAmount": 0,
       "extraChargeAmount": 0,
       "extraChargeLabel": "ค่าขนส่ง",
       "notes": "...",
       "reason": "ลูกค้าเปลี่ยนขนาดที่นอนจาก 5 ฟุต เป็น 6 ฟุต",
       "items": [
         { "stockItemId": "...", "itemCode": "...", "productName": "...", "description": "...", "quantity": 2, "unit": "หลัง", "unitPrice": 8500, "discountPercent": 0 }
       ],
       "excessAdvanceAction": {
         "settlementChoice": "CUSTOMER_CREDIT",
         "paymentMethod": "TRANSFER",
         "bankAccountId": "bank-1"
       }
     }
     ```
   - **Rules & Error Codes**:
     - SO must be in `CONFIRMED | PROCESSING | READY` (`400 INVALID_SO_STATUS` — `"แก้ไขรายการได้เฉพาะคำสั่งขายที่ยืนยันแล้วและยังไม่เริ่มส่งของ"`).
     - Zero non-cancelled `delivery_orders` (`409 HAS_DELIVERY_ORDER` — `"ไม่สามารถแก้ไขรายการสินค้าได้เนื่องจากมีการออกใบส่งของแล้ว"`).
     - Zero pending `doc_edit` request on this SO (`409 EDIT_PENDING_APPROVAL` — `"มีคำขอแก้ไขคำสั่งขายนี้รออนุมัติอยู่แล้ว"`).
     - `reason` required (`400 REASON_REQUIRED` — `"กรุณาระบุเหตุผลการแก้ไขรายการคำสั่งขาย"`).
     - **Never blocks on stock shortage** (adjusts `reserved_qty` unconditionally, even if `availableQty` goes negative, and returns `shortfall: ShortfallSummaryItem[]` so UI can suggest `ProduceShortfallDialog` if items were added/increased).
     - **Approval Gate**:
       - `newTotal >= oldTotal - 0.005` (`UP` or `SAME`): requires `MANAGER | ADMIN | MASTER | OWNER` (`403 FORBIDDEN_ROLE` — `"เฉพาะผู้จัดการหรือผู้ดูแลระบบเท่านั้นที่สามารถแก้ไขเพิ่มยอดคำสั่งขายที่ยืนยันแล้วได้โดยตรง"`). Applies immediately, updates `reserved_qty`, writes `sales_order_edit_logs`, returns `200 { success: true, data: salesOrder, shortfall }`.
       - `newTotal < oldTotal - 0.005` (`DOWN`): if `newTotal < so.advance_received_amount - 0.005` and `excessAdvanceAction` is missing, returns `409 ADVANCE_SETTLEMENT_REQUIRED` (`"ยอดคำสั่งขายใหม่ต่ำกว่าเงินมัดจำที่รับไว้แล้ว กรุณาเลือกคืนเงินหรือเก็บเป็นเครดิตลูกค้า"`). Routes through `gateOrCreate` (`category: 'doc_edit'`, `refType: 'sales_orders'`); if queued, returns `202 { success: true, pending_approval: true, request_number, message: "ส่งคำขอแก้ไขลดยอดคำสั่งขายให้ผู้อนุมัติแล้ว" }`; if approver bypasses/decides, runs `applyConfirmedSOEdit`, adjusts `reserved_qty`, writes `sales_order_edit_logs`, and settles any excess advance via Advance CN.
5. **`GET /api/sales/sales-orders/:id/edit-logs`** — Authenticated sales user
   - **Response**: `{ success: true, data: Array<{ id, editedBy, editedByName, editedAt, approvalRequestId, changeDirection, oldTotal, newTotal, reason, before: { header, items }, after: { header, items } }> }`.

### 5.3 Draft Invoice Preview & Multi-DO Creation / Confirmation (Decisions #2, #3, #4, #7)
6. **`GET /api/sales/sales-orders/:id/draft-invoice`** — Authenticated sales user
   - **Response**: `{ success: true, data: { isDraftPreview: true, previewNumber: "DRAFT-SO202612-0001", salesOrderId, soNumber, customer, items, subtotal, discountAmount, extraChargeAmount, grossTaxAmount, advanceAppliedAmount, advanceVatAmount, taxAmount, totalAmount, balanceAmount } }`.
7. **`POST /api/sales/sales-orders/:id/delivery-orders`** (keep alias `POST /api/sales/sales-orders/:id/delivery-order`) — Authenticated sales/warehouse user
   - **Body**: `{ deliveryDate?: string, driverName?: string, vehiclePlate?: string, shippingAddress?: string, notes?: string, autoConfirm?: boolean, items?: Array<{ salesOrderItemId: string, quantity: number }> }`
   - **Error Codes**:
     - `409 EDIT_PENDING_APPROVAL`: `"คำสั่งขายนี้มีคำขอแก้ไขรออนุมัติ ไม่สามารถออกใบส่งของได้"`
     - `400 INVALID_STATUS`: `"สถานะคำสั่งขายไม่สามารถออกใบส่งของได้"`
     - `400 EXCEEDS_REMAINING_QTY`: `"จำนวนส่งเกินจำนวนค้างส่งของรายการ {productName} (ค้างส่ง {remaining} {unit})"`
     - `400 EMPTY_DO_LINES`: `"กรุณาระบุจำนวนสินค้าที่ต้องการส่งอย่างน้อย 1 รายการ"`
     - `400 DO_STOCK_SHORT` *(when `autoConfirm: true` and `on_hand` is short with `allow_negative_stock = 0`)*
8. **`POST /api/sales/delivery-orders/:id/confirm`** (and `PUT /api/sales/delivery-orders/:id/status` with `{ status: 'DELIVERED' }`) — Authenticated sales/warehouse user
   - **Body**: `{ deliveryDate?: string, driverName?: string, vehiclePlate?: string, notes?: string, createBackorder?: boolean, items?: Array<{ deliveryOrderItemId?: string, salesOrderItemId?: string, quantity: number }> }`
   - **Physical Stock Gate**:
     - For non-legacy SOs, checks `onHandQty` (`stock_items.quantity + sealedInBase`) against each DO line's base qty. If any line has `onHandQty < needBaseQty` and `company_settings.allow_negative_stock !== 1`:
       Returns `400`:
       ```json
       {
         "success": false,
         "code": "DO_STOCK_SHORT",
         "message": "สต็อกคงเหลือจริงในคลังไม่พอส่งของ: ที่นอนพ็อกเก็ต 6 ฟุต (ต้องการ 3 หลัง, มีในคลัง 1 หลัง)",
         "shortages": [
           { "stockItemId": "...", "sku": "...", "itemName": "ที่นอนพ็อกเก็ต 6 ฟุต", "needBaseQty": 3, "onHandQty": 1, "shortQty": 2, "baseUnit": "หลัง" }
         ]
       }
       ```
   - **Success Response**: `200 { success: true, data: { deliveryOrder, invoice, advanceAppliedAmount } }`.
9. **`PUT /api/sales/delivery-orders/:id/status` with `{ status: 'CANCELLED', reason }`** — `MANAGER | ADMIN | MASTER | OWNER` (via `sales_cancel` gate when `DELIVERED`)
   - Error `409 INVOICE_HAS_PAYMENTS`: `"กรุณายกเลิกใบเสร็จรับเงินหรือใบลดหนี้ของใบแจ้งหนี้ {invNo} ก่อนยกเลิกใบส่งของ"`.

### 5.4 Advance Payments & Advance Credit Notes (Phase 3 — Decisions #9, #10, #11)
10. **`GET /api/sales/sales-orders/:id/advance-receipts`** — Authenticated sales user
    - **Response**: `{ success: true, data: { receipts: AdvanceReceiptRow[], summary: { orderedAmount, invoicedAmount, unbilledAmount, advanceReceivedAmount, advanceAppliedAmount, advanceRemainingAmount, maxReceivableAdvance } } }`.
11. **`POST /api/sales/sales-orders/:id/advance-receipts`** — Authenticated sales/accounting user
    - **Body**: `{ amount: number, receiptDate?: string, paymentMethod: string, bankAccountId?: string | null, paymentReference?: string, notes?: string }`
    - **Error Codes**:
      - `400 SO_NOT_CONFIRMED`: `"กรุณายืนยันคำสั่งขายก่อนรับเงินมัดจำ"` (returned when `so.status` is `DRAFT` or `PENDING_APPROVAL`).
      - `400 SO_CANCELLED`: `"ไม่สามารถรับเงินมัดจำในคำสั่งขายที่ยกเลิกแล้ว"`.
      - `409 ALREADY_FULLY_INVOICED`: `"คำสั่งขายนี้ออกใบแจ้งหนี้หรือรับมัดจำครบยอดแล้ว"`.
      - `400 AMOUNT_EXCEEDS_UNBILLED`: `"ยอดรับเงินล่วงหน้าเกินยอดค้างออกบิล (รับได้สูงสุด ฿{maxReceivable})"`.
    - **Response**: `201 { success: true, data: advanceReceipt }`.
12. **`GET /api/sales/advance-receipts/:id`** — Authenticated sales user.
13. **`DELETE /api/sales/advance-receipts/:id`** — `MANAGER | ADMIN | MASTER | OWNER` (gated by `sales_cancel`)
    - Error `409 ADVANCE_ALREADY_USED`: `"ใบรับเงินมัดจำนี้ถูกนำไปตัดใบแจ้งหนี้หรือออกใบลดหนี้แล้ว ไม่สามารถยกเลิกตรงได้ กรุณาออกใบลดหนี้แทน"`.
14. **`POST /api/sales/advance-receipts/:id/credit-note`** — `MANAGER | ADMIN | MASTER | OWNER`
    - **Body**: `{ amount: number, creditDate?: string, reasonCode: string, reason: string, settlementChoice: 'REFUND' | 'CUSTOMER_CREDIT', paymentMethod?: string, bankAccountId?: string | null, notes?: string }`
    - Error `400 AMOUNT_EXCEEDS_ADVANCE_REMAINING`: `"ยอดใบลดหนี้เกินยอดเงินมัดจำคงเหลือ"`.
    - **Response**: `201 { success: true, data: { creditNote, customerCredit, refundOffset } }`.

---

## 6. Exhaustive Caller Change Map (`file:line`)

| File & Lines | Current Helper / Logic | Required Change in Phase 2 + 3 |
|---|---|---|
| [accountCodes.ts](backend/src/config/accountCodes.ts#L107-L158) | `ACC_META` omits `ACC.DEFERRED_REVENUE` (`2108`) | Add `[ACC.DEFERRED_REVENUE]: ['รายได้รับล่วงหน้า', 'LIABILITY', 'CREDIT', '21']` (keep `1107` COGS untouched). |
| [docSeq.ts](backend/src/utils/docSeq.ts#L40-L47) & [id.ts](backend/src/utils/id.ts#L39-L44) | `DOC_NUMBER_TABLES` & `NUMBER_COL_OVERRIDES` | Register `['ADVANCE_RECEIPT', 'advance_receipts']` and `advance_receipts: 'advance_number'`. |
| [shared.ts](backend/src/routes/sales/shared.ts#L298-L733) | `blendIssuedUnitCost` (`:298`), `postSoCogs` (`:310`), `soReturnRefs` (`:337`), `reverseSoCogsForRestored` (`:416`), `deductStockForSO`, `soStockAlreadyDeducted`, `restoreStockForSO`, `createDeliveryOrderForSO` (`:682`) | 1. Keep `postSoCogs` (`5101` / `1107`), `blendIssuedUnitCost`, `soStockAlreadyDeducted`, and `restoreStockForSO` account logic **as-is**.<br>2. Export `reverseSoCogsForRestored` (`:416`) so DO cancel can call it.<br>3. Add DO numbers (`'DO: ' + d.do_number`) to `soReturnRefs` (`:337`) so cancelled DO `RETURN` movements are counted.<br>4. Update `createDeliveryOrderForSO` (`:682`) to drop the 1-DO-per-SO check (`:696`), accept per-line `items`, validate remaining qty, and write `sales_order_item_id`, `unit_price`, `discount_percent`. |
| [salesOrders.ts](backend/src/routes/sales/salesOrders.ts#L254-L674) | `POST /` deducts stock (`:297`); `PUT /:id/status` blocks on `evaluateSalesOrderStock` (`:482-L494`), calls `deductStockForSO` (`:508`), auto-creates `SHIPPED` DO (`:523-L537`); `POST /:id/delivery-order` blocks multiple DOs (`:628`) | 1. **Drop** the `evaluateSalesOrderStock` block (`:482-L494`) and `deductStockForSO` (`:297, :508`); call `confirmAndReserveSalesOrder` instead and return `shortfall` in `200` JSON.<br>2. Block manual transition to `PARTIAL`/`DELIVERED` (`409 USE_DELIVERY_ORDER`) unless `legacy_stock_deducted = 1`; remove auto-DO creation (`:523-L537`).<br>3. Add `PUT /:id/confirmed-items`, `GET /:id/edit-logs`, `GET /:id/draft-invoice`, `POST /:id/delivery-orders`. |
| [salesOrderProduction.service.ts](backend/src/services/salesOrderProduction.service.ts#L30-L160) | `evaluateSalesOrderStock` (`:30`) uses raw `stock_qty + sealedInBase` | Subtract `otherReservedQty` (`excludeSalesOrderId: soId`) so `ProduceShortfallDialog` computes true `available` shortfall even after SO confirm has already set `this_so.reserved_qty`. |
| [deliveryOrders.ts](backend/src/routes/sales/deliveryOrders.ts#L172-L315) | `PUT /:id/status` blocks `DELIVERED → CANCELLED` (`:186`) and deducts stock without `allow_negative_stock`, COGS, or Invoice (`:263-L280`) | Add `POST /:id/confirm` and delegate `PUT /:id/status` (`DELIVERED`) to `confirmDeliveryOrder` (enforcing `400 DO_STOCK_SHORT`, stock deduct, `postSoCogs`, reservation release, auto-Invoice, advance apply); delegate `DELIVERED → CANCELLED` to `sales_cancel` gate + `cancelDeliveryOrderNow`. |
| [salesBilling.service.ts](backend/src/services/salesBilling.service.ts#L46-L410) | `findActiveInvoiceForSO` & `createInvoiceFromSO` (`:90`); `recordCustomerPayment` (`:265`) | Restrict `createInvoiceFromSO` to legacy SOs (`legacy_stock_deducted = 1`), throwing `409 INVOICE_ISSUED_ON_DELIVERY` on Phase 2 SOs; make `recordCustomerPayment` `advance_applied_amount`-aware and update SO `payment_status`. |
| [invoices.ts](backend/src/routes/sales/invoices.ts#L19-L265) | `GET /`, `GET /:id`, `POST /` | Include `delivery_order_id`, `do_number`, `gross_tax_amount`, `advance_applied_amount`, `advance_base_amount`, `advance_vat_amount`, and `advanceApplications` in `GET` responses. |
| [salesCancel.service.ts](backend/src/services/salesCancel.service.ts#L27-L183) | `recomputeInvoiceFromReceipts`, `cancelSalesOrderNow`, `cancelInvoiceNow` | Make `recomputeInvoiceFromReceipts` include `advance_applied_amount`; make `cancelSalesOrderNow` release `reserved_qty`, call `restoreStockForSO` only for legacy SOs, and settle excess advance; make `cancelInvoiceNow` reverse `advance_applications` + `vat_entries`; add `cancelDeliveryOrderNow`. |
| [creditNotes.ts](backend/src/routes/sales/creditNotes.ts#L464-L900) | `restoreCreditNoteStock` (`:464`), `GET /` (`:547`), `GET /:id` (`:587`), `PUT /:id/cancel` (`:830`) | **Keep `restoreCreditNoteStock` (`1107`) unchanged.** Change `JOIN invoices` to `LEFT JOIN invoices ... LEFT JOIN advance_receipts` on `GET` routes, and restore `advance_receipts` balances when cancelling an Advance CN. |
| [customerCredit.service.ts](backend/src/services/customerCredit.service.ts#L220-L375) | `applyOffset` & `cancelOffset` invoice balance math | Include `COALESCE(inv.advance_applied_amount, 0)` when recomputing `invoices.balance_amount`. |
| [approval.routes.ts](backend/src/routes/approval.routes.ts#L222-L625) | `executeSideEffect` (`:222`): `sales_order` blocks on `evaluateSalesOrderStock` (`:225-L246`) and calls `deductStockForSO` (`:250`) | **Drop** `evaluateSalesOrderStock` block (`:225-L246`) and `deductStockForSO` (`:250`); call `confirmAndReserveSalesOrder` instead. Add `doc_edit` (`sales_orders` → `applyConfirmedSOEdit`) and `sales_cancel` (`delivery_orders` → `cancelDeliveryOrderNow`, `advance_receipts` → `voidAdvanceReceiptNow`), plus `source-document` support (`:558`). |
| [platformMonthSale.service.ts](backend/src/services/platformMonthSale.service.ts#L261-L370) | Synthetic `COMPLETED` monthly platform orders | Set `legacy_stock_deducted = 1`, `reserved_qty = 0` on synthetic completed orders (no B2B DO flow). |
| [collections.service.ts](backend/src/services/collections.service.ts#L76-L140) | Reads `invoices.balance_amount` for `UNPAID/PARTIAL/OVERDUE` | Compatible automatically (draft previews are not stored in `invoices`; `balance_amount` already nets `advance_applied_amount`). |
| [sales/index.ts](backend/src/routes/sales/index.ts#L1-L51), [summary.routes.ts](backend/src/routes/sales/summary.routes.ts#L28-L125), [badgeCounts.routes.ts](backend/src/routes/sales/badgeCounts.routes.ts#L11-L44) | Sub-router mounts, `todayReceived`, `recentActivity`, tab badges | Mount `advanceReceiptsRouter`; include `advance_receipts` in `todayReceived` and `recentActivity` (`kind = 'ADV'`). |
| [receivables.routes.ts](backend/src/routes/receivables.routes.ts#L266-L388) & [journalSource.routes.ts](backend/src/routes/journalSource.routes.ts#L70-L180) | `GET /deal-timeline/:soId` & `GET /journal-source` | Filter `status != 'CANCELLED'`; include `advanceReceipts`, `creditNotes`, `editLogs`, `draftInvoice`, and `ADVANCE_RECEIPT` / `ADVANCE_APPLY` journal source resolution. |
| [tax.routes.ts](backend/src/routes/tax.routes.ts#L430-L530) | `syncTaxData()` | Sync `advance_receipts` (`OUTPUT` VAT), use `unappliedBase` on DO invoices with `advance_vat_amount > 0`, and purge open-period cancelled `INVOICE` / `ADVANCE_RECEIPT` rows. |
| [mcp/tools/sales.ts](backend/src/mcp/tools/sales.ts#L216-L244) & [mcp/tools/search.ts](backend/src/mcp/tools/search.ts#L36-L82) | `get_sales_orders` & `search(category="stock")` | Delegate to `listSalesOrdersForMcp` and `getReservedQtyMap` in `stockReservation.service.ts`; keep write-tool restrictions in `sales.test.ts` intact. |

---

## 7. Legacy / Pre-Deploy SO Migration & Runtime Plan (Decision #6)

### 7.1 Startup Migration Backfill (`backfillSalesPhase2LegacyRows()` in `migrations.ts`)
Guarded by `_migrations` key `'sales_phase2_legacy_backfill_v1'`:
1. **Mark `legacy_stock_deducted = 1`** on every `sales_orders` row where `stock_movements` has net `OUT - RETURN > 0.0001` for `reference = 'SO: ' || so.so_number` (matching `soStockAlreadyDeducted` at [shared.ts](backend/src/routes/sales/shared.ts#L346-L360)). Keep `reserved_qty = 0` on those rows.
2. **Backfill `reserved_qty`** on pre-deploy `CONFIRMED | PROCESSING | READY | PARTIAL` SOs with `legacy_stock_deducted = 0`: `reserved_qty = resolveLineBaseQty(tenant_id, stock_item_id, MAX(0, quantity - COALESCE(delivered_qty, 0)), unit)`.
3. **Backfill `sales_order_items.invoiced_qty` & `invoices.gross_tax_amount`**: set `invoiced_qty = quantity` on SOs with an active pre-deploy invoice, and `gross_tax_amount = tax_amount` on existing `invoices`.
4. **Backfill `delivery_order_items.sales_order_item_id`**: match existing `delivery_order_items` to `sales_order_items` by `(sales_order_id, stock_item_id)` or `(sales_order_id, product_name)`.

### 7.2 Exact Runtime Behavior for Legacy SOs (`legacy_stock_deducted = 1` OR `soStockAlreadyDeducted === true`)
1. **Confirming a DO on a Legacy SO**:
   - **Stock & COGS**: **NEVER** check `DO_STOCK_SHORT`, **NEVER** deduct `stock_items` again, and **NEVER** call `postSoCogs` again. `reserved_qty` stays `0`.
   - **Delivery Progress**: Updates `delivered_qty` and SO `status` (`PARTIAL` / `DELIVERED`).
   - **Invoice**:
     - **Case L-A (Active pre-deploy Invoice with `delivery_order_id IS NULL` already exists on this SO)**: Keep existing invoice untouched; do **not** issue a duplicate invoice or post duplicate journal/VAT (`alreadyInvoicedLegacy: true`).
     - **Case L-B (No active invoice exists yet on this SO)**: Issue the real `INV` for the DO's lines (assigns `INV` number, posts `INVOICE` + `ADVANCE_APPLY` journal, writes `vat_entries`) while skipping stock deduction and COGS.
2. **Cancelling a Legacy SO**: Calls `restoreStockForSO` (restoring physical stock and reversing `1107` / `5101` via `reverseSoCogsForRestored`).

---

## 8. Frontend Specification (Zero New Sidebar Menus)

All modals compose [DocModal.tsx](frontend/src/components/common/DocModal.tsx#L1-L218) (`DocModal`, `DocBand`, `StatusFlow`, `DocSection`, `FieldGrid`, `ItemsTable`, `TotalsBox`) and `useApprovalGate` ([ApprovalGate.tsx](frontend/src/components/common/ApprovalGate.tsx#L19-L90)).

### 8.1 Non-Blocking Shortfall Suggestion Flow
- In [Sales.tsx](frontend/src/pages/Sales.tsx#L1197-L1214) (`handleUpdateSOStatus`) and `SODetailModal` (`updateStatus` at `:3917-3936`):
  - Remove the `err.response.data.code === 'INSUFFICIENT_STOCK'` error branch.
  - On `200 OK` from `PUT /sales-orders/:id/status` (`CONFIRMED`) or `PUT /sales-orders/:id/confirmed-items`: if `result.shortfall?.length > 0`, show `toast.success('ยืนยันคำสั่งขายและจองสต็อกแล้ว — มีสินค้าไม่พอพร้อมขาย')` and open `<ProduceShortfallDialog salesOrderId={id} mode="suggestion" ... />`.
  - In [ProduceShortfallDialog.tsx](frontend/src/components/sales/ProduceShortfallDialog.tsx#L18-L309): update banner copy to clarify the SO is **already confirmed & reserved**, show columns `ในคลัง (On-hand)`, `ติดจองอื่น (Other Reserved)`, `พร้อมขาย (Available)`, `ต้องผลิตเพิ่ม (Shortfall)`, and label the dismiss button `"ข้ามไปก่อน (ยังไม่เปิดใบสั่งผลิต)"`.
  - Inside `SODetailModal`, show a secondary `"สั่งผลิตส่วนที่ขาด"` button whenever the confirmed SO still has unproduced shortfall, so the user can open `ProduceShortfallDialog` later if they skipped it at confirm time.

### 8.2 `SODetailModal` & `OrdersContent` in [Sales.tsx](frontend/src/pages/Sales.tsx#L1737-L1917) & [Sales.tsx](frontend/src/pages/Sales.tsx#L3810-L4250)
- **Money Summary Cards**: `ยอดสั่งซื้อสุทธิ`, `รับมัดจำแล้ว / คงเหลือตัดบิล`, `ออกใบกำกับแล้ว`, `ค้างชำระรวม`.
- **Document Timeline (`DealTimeline`)**: `QT → SO → ADV ×n → DO ×n → INV ×n → RC ×n`, plus clickable lists of Advance Receipts (with Print A4/80mm, `<PaymentAttachments refType="ADVANCE_RECEIPT" />`, Void, and Issue Advance CN), Delivery Orders, Issued Invoices, Draft Invoice Preview button (`ดูร่างใบแจ้งหนี้`), and Edit History (`ดูจุดที่เปลี่ยน` → `SalesOrderCompare`).
- **Action Buttons**:
  - `"รับเงินมัดจำ"` (when `status` is `CONFIRMED+` and `maxReceivableAdvance > 0`).
  - `"ออกใบส่งของ (DO)"` (when `status` in `CONFIRMED | PROCESSING | READY | PARTIAL` and remaining deliverable qty > 0).
  - `"แก้ไขรายการสินค้า"` (when `status` in `CONFIRMED | PROCESSING | READY` and zero active DOs).
  - Hide manual `"สร้างใบแจ้งหนี้"` and manual `READY/PARTIAL → DELIVERED` buttons for non-legacy SOs.

### 8.3 Extracted Modals (`frontend/src/components/sales/` & `approval/`)
1. **`CreateOrConfirmDOModal.tsx`**: Per-line qty input (`0..remainingQty`), driver/plate/date, `"ออกและยืนยันส่งของทันที"` toggle, live preview of auto-issued Invoice + advance deduction, and clear display of `DO_STOCK_SHORT` shortages if physical `on_hand` is insufficient.
2. **`AdvancePaymentModal.tsx`**: `30% / 50% / 100%` chips + custom amount, payment method + bank account selector, live `Dr Cash/Bank / Cr 2108 / Cr 2104` preview, plus exported `ExcessAdvanceSettlementFields` (`CUSTOMER_CREDIT` vs `REFUND`) reused in SO edit-down and SO cancel.
3. **`ConfirmedSOEditModal.tsx` & `SalesOrderCompare.tsx`**: Line editor + mandatory `reason` + `ExcessAdvanceSettlementFields` (when `newTotal < advance_received_amount`) + Step 2 diff confirmation via `<SalesOrderCompare />` (modeled on [PurchaseOrderCompare.tsx](frontend/src/components/approval/PurchaseOrderCompare.tsx#L95-L248), also rendered inside [ApprovalInbox.tsx](frontend/src/pages/ApprovalInbox.tsx#L353-L420)).
4. **`DraftInvoicePreviewModal.tsx`**: Read-only `DocModal` rendering `GET /sales-orders/:id/draft-invoice` with non-tax watermark banner.

### 8.4 Stock Page Columns in [Stock.tsx](frontend/src/pages/Stock.tsx#L637-L749)
- Show **`คงเหลือจริง (On-hand)`** (`onHandQty`), **`ติดจอง SO (Reserved)`** (`reservedQty`), and **`พร้อมขาย (Available)`** (`availableQty`, rendered in `text-danger` with `-` sign when `< 0` to indicate make-to-order backlog).

---

## 9. Disjoint-File-Ownership Task Split & Parallel Execution Plan

### 9.1 Execution Order & Parallel Waves
- **Wave 0 (Sequential prerequisite — Advisor)**: **`T0`** (`carbon`)
- **Wave 1 (Parallel immediately after `T0` — 3 workers)**: **`T2`** (`carbon`) ∥ **`T6`** (`hydrogen`) ∥ **`T7`** (`neon`)
- **Wave 2 (Parallel after Wave 1 — 2 workers)**: **`T1`** (`neon`, after `T2`) ∥ **`T8`** (`neon`, after `T6, T7` — *completes 100% of frontend*)
- **Wave 3 (Parallel after `T1` — 2 workers)**: **`T3`** (`carbon`, after `T1, T2`) ∥ **`T5`** (`hydrogen`, after `T1, T2`)
- **Wave 4 (Final integration after `T3`)**: **`T4`** (`neon`, after `T1, T2, T3`)

### 9.2 Summary Ownership Matrix
| Task | `agy` Level | `Depends on` | Owned Files (Strict Disjoint Set — Zero Overlap) |
|---|---|---|---|
| **T0** | `carbon` | None *(Advisor first)* | `backend/src/db/schema.ts`, `backend/src/db/migrations.ts`, `backend/src/config/accountCodes.ts`, `backend/src/utils/docSeq.ts`, `backend/src/utils/id.ts`, `backend/src/types/salesPhase2.ts` *(new)*, `frontend/src/types/salesPhase2.ts` *(new)* |
| **T1** | `neon` | `T0, T2` | `backend/src/services/stockReservation.service.ts` *(new)*, `backend/src/services/salesOrderEdit.service.ts` *(new)*, `backend/src/routes/sales/shared.ts`, `backend/src/routes/sales/salesOrders.ts`, `backend/src/services/salesOrderProduction.service.ts`, `backend/src/routes/stock.routes.ts`, `backend/src/routes/sales/salesOrders.test.ts` |
| **T2** | `carbon` | `T0` | `backend/src/services/advancePayment.service.ts` *(new)*, `backend/src/routes/sales/advanceReceipts.ts` *(new)*, `backend/src/routes/sales/creditNotes.ts`, `backend/src/services/customerCredit.service.ts`, `backend/src/services/advancePayment.service.test.ts` *(new)* |
| **T3** | `carbon` | `T0, T1, T2` | `backend/src/services/deliveryBilling.service.ts` *(new)*, `backend/src/services/salesBilling.service.ts`, `backend/src/services/salesCancel.service.ts`, `backend/src/routes/sales/deliveryOrders.ts`, `backend/src/routes/sales/invoices.ts`, `backend/src/services/deliveryBilling.service.test.ts` *(new)* |
| **T4** | `neon` | `T0, T1, T2, T3` | `backend/src/routes/tax.routes.ts`, `backend/src/routes/approval.routes.ts`, `backend/src/routes/receivables.routes.ts`, `backend/src/routes/journalSource.routes.ts`, `backend/src/routes/salesPhase2Integration.test.ts` *(new)* |
| **T5** | `hydrogen` | `T0, T1, T2` | `backend/src/routes/sales/index.ts`, `backend/src/routes/sales/summary.routes.ts`, `backend/src/routes/sales/badgeCounts.routes.ts`, `backend/src/mcp/tools/sales.ts`, `backend/src/mcp/tools/search.ts`, `backend/src/mcp/tools/sales.test.ts` |
| **T6** | `hydrogen` | `T0` | `frontend/src/services/stock.ts`, `frontend/src/pages/Stock.tsx`, `frontend/src/components/sales/ProduceShortfallDialog.tsx` |
| **T7** | `neon` | `T0` | `frontend/src/components/sales/CreateOrConfirmDOModal.tsx` *(new)*, `frontend/src/components/sales/AdvancePaymentModal.tsx` *(new)*, `frontend/src/components/sales/ConfirmedSOEditModal.tsx` *(new)*, `frontend/src/components/sales/DraftInvoicePreviewModal.tsx` *(new)*, `frontend/src/components/approval/SalesOrderCompare.tsx` *(new)*, `frontend/src/pages/ApprovalInbox.tsx`, `frontend/src/utils/printBill.ts` |
| **T8** | `neon` | `T0, T6, T7` | `frontend/src/services/sales.service.ts`, `frontend/src/pages/Sales.tsx`, `frontend/src/i18n/locales/th/translation.json`, `frontend/src/i18n/locales/en/translation.json` |

---

### 9.3 Detailed Task Cards

#### T0 — Shared Base: Migrations, `credit_notes` Rebuild, `ACC_META`, Sequences & Shared Types
- **Suggested `agy` level**: `carbon` *(Advisor first)*
- **Depends on**: `None`
- **Files owned**:
  - `backend/src/db/schema.ts`
  - `backend/src/db/migrations.ts`
  - `backend/src/config/accountCodes.ts`
  - `backend/src/utils/docSeq.ts`
  - `backend/src/utils/id.ts`
  - `backend/src/types/salesPhase2.ts` *(new)*
  - `frontend/src/types/salesPhase2.ts` *(new)*
- **Exact Functions / Exports to Add or Change**:
  1. `backend/src/config/accountCodes.ts`: Add `[ACC.DEFERRED_REVENUE]: ['รายได้รับล่วงหน้า', 'LIABILITY', 'CREDIT', '21']` to `ACC_META` (do **not** touch `1106`/`1107`).
  2. `backend/src/utils/docSeq.ts` & `backend/src/utils/id.ts`: Add `['ADVANCE_RECEIPT', 'advance_receipts']` to `DOC_NUMBER_TABLES` and `advance_receipts: 'advance_number'` to `NUMBER_COL_OVERRIDES`.
  3. `backend/src/db/migrations.ts`: Inside `runMigrations(): void`, add `ALTER TABLE` blocks, `CREATE TABLE IF NOT EXISTS` for `sales_order_edit_logs`, `advance_receipts`, `advance_applications`, plus:
     - `function rebuildCreditNotesForAdvanceReceipts(): void` (nullable `invoice_id`, `advance_receipt_id`, `sales_order_id`, `settlement_choice`, `CHECK (invoice_id IS NOT NULL OR advance_receipt_id IS NOT NULL)`)
     - `function rebuildPaymentAttachmentsForAdvanceReceipts(): void` (`'ADVANCE_RECEIPT'` in `ref_type` `CHECK`)
     - `function backfillSalesPhase2LegacyRows(): void` (Section 7.1 backfill guarded by `'sales_phase2_legacy_backfill_v1'`).
  4. `backend/src/types/salesPhase2.ts` & `frontend/src/types/salesPhase2.ts`: Export `class SalesPhase2Error extends Error { constructor(public status: number, public code: string, message: string, public details?: any) }`, `ShortfallSummaryItem`, `StockAvailabilityRow`, `ConfirmedSOEditPayload`, `ConfirmedSOEditResult`, `DraftInvoicePreview`, `CreateDOPayload`, `ConfirmDOPayload`, `ConfirmDOResult`, `DOStockShortageItem`, `CreateAdvanceReceiptPayload`, `AdvanceReceiptRow`, `AdvanceApplicationSummary`, `ExcessAdvanceAction`, `CreateAdvanceCreditNotePayload`.
- **Vitest Verification**: Fresh `schema.ts` + `runMigrations()` + pre-populated legacy `credit_notes` rebuild pass with `PRAGMA foreign_key_check` returning 0 rows.

#### T1 — Stock Reservation, Non-Blocking SO Confirm + Shortfall & Confirmed SO Item Edit
- **Suggested `agy` level**: `neon`
- **Depends on**: `T0, T2`
- **Files owned**:
  - `backend/src/services/stockReservation.service.ts` *(new)*
  - `backend/src/services/salesOrderEdit.service.ts` *(new)*
  - `backend/src/routes/sales/shared.ts`
  - `backend/src/routes/sales/salesOrders.ts`
  - `backend/src/services/salesOrderProduction.service.ts`
  - `backend/src/routes/stock.routes.ts`
  - `backend/src/routes/sales/salesOrders.test.ts`
- **Exact Functions to Add or Change**:
  - `backend/src/services/stockReservation.service.ts` *(new)*:
    - `export function getReservedQtyMap(tenantId: string, stockItemIds?: string[], opts?: { excludeSalesOrderId?: string }): Map<string, number>`
    - `export function getStockAvailability(tenantId: string, stockItemId: string, opts?: { excludeSalesOrderId?: string }): StockAvailabilityRow`
    - `export function syncReservationsForSO(tenantId: string, soId: string): ShortfallSummaryItem[]`
    - `export function releaseReservationsForSO(tenantId: string, soId: string): void`
    - `export function confirmAndReserveSalesOrder(tenantId: string, soId: string, actorUserId: string): { salesOrder: any; shortfall: ShortfallSummaryItem[] }`
    - `export function computeDraftInvoicePreview(tenantId: string, soId: string): DraftInvoicePreview`
    - `export function listSalesOrdersForMcp(tenantId: string, opts: { status?: string; limit?: number }): any[]`
  - `backend/src/services/salesOrderEdit.service.ts` *(new)*:
    - `export function submitConfirmedSOEdit(tenantId: string, soId: string, actor: { userId: string; email: string; name?: string; role: string }, payload: ConfirmedSOEditPayload): ConfirmedSOEditResult`
    - `export function applyConfirmedSOEdit(tenantId: string, soId: string, actor: { userId: string; role?: string; name?: string }, payload: ConfirmedSOEditPayload, approvalRequestId?: string | null): { salesOrder: any; shortfall: ShortfallSummaryItem[]; editLogId: string; advanceCreditNotes: any[] }` *(calls `settleExcessAdvanceForSO` from `advancePayment.service.ts` when `newTotal < so.advance_received_amount - 0.005`)*
    - `export function getSalesOrderEditLogs(tenantId: string, soId: string): any[]`
  - `backend/src/routes/sales/shared.ts`:
    - Export `export function reverseSoCogsForRestored(tenantId: string, soId: string, soNumber: string, restoreCost: number): void` (`shared.ts:416`).
    - Update `function soReturnRefs(tenantId: string, soId: string, soNumber: string): string[]` (`shared.ts:337`) to include `...dos.map(d => 'DO: ' + d.do_number)`.
    - Update `export function createDeliveryOrderForSO(tenantId: string, soId: string, opts?: { createdBy?: string | null; deliveryDate?: string; shippingAddress?: string; driverName?: string; vehiclePlate?: string; notes?: string; items?: Array<{ salesOrderItemId: string; quantity: number }> }): { id: string; doNumber: string } | null` (`shared.ts:682`).
  - `backend/src/services/salesOrderProduction.service.ts`:
    - Update `export function evaluateSalesOrderStock(tenantId: string, soId: string): SalesOrderItemStockCheck[]` (`:30`) to subtract `otherReservedQty` (`excludeSalesOrderId: soId`) and populate `onHandQty` + `reservedQty`.
  - `backend/src/routes/stock.routes.ts`:
    - Update `GET /` handler (`:104`) to call `getReservedQtyMap(tenantId)` and attach `onHandQty`, `reservedQty`, `availableQty`.
  - `backend/src/routes/sales/salesOrders.ts`:
    - Update `POST /` (`:254`) and `PUT /:id/status` (`:454`) to drop the `evaluateSalesOrderStock` block and `deductStockForSO`, call `confirmAndReserveSalesOrder`, and return `{ success: true, data: salesOrder, shortfall }`; add `PUT /:id/confirmed-items`, `GET /:id/edit-logs`, `GET /:id/draft-invoice`, `POST /:id/delivery-orders`.
- **Vitest Tests (`salesOrders.test.ts`, direct SQL)**:
  - Confirming an SO when `on_hand = 0` **succeeds (`200`)**, sets `reserved_qty > 0`, makes `availableQty` negative on `GET /api/stock`, writes zero `stock_movements`, and returns `shortfall` with exact `shortfallQty`.
  - `planSalesOrderProduction` / `produce-shortfall` on an already-`CONFIRMED` SO computes `shortQty` without double-counting `soId`'s own reservation.
  - Confirmed SO edit: `MANAGER` edit-up applies immediately & logs `sales_order_edit_logs`; `STAFF` edit-up gets `403`; edit-down queues `202 pending_approval`; edit-down below `advance_received_amount` requires `excessAdvanceAction` and issues Advance CN when applied; edit blocked `409 HAS_DELIVERY_ORDER` once DO exists.

#### T2 — Advance Receipts, FIFO Advance Applications & Advance Credit Notes (Phase 3)
- **Suggested `agy` level**: `carbon`
- **Depends on**: `T0`
- **Files owned**:
  - `backend/src/services/advancePayment.service.ts` *(new)*
  - `backend/src/routes/sales/advanceReceipts.ts` *(new)*
  - `backend/src/routes/sales/creditNotes.ts`
  - `backend/src/services/customerCredit.service.ts`
  - `backend/src/services/advancePayment.service.test.ts` *(new)*
- **Exact Functions to Add or Change**:
  - `backend/src/services/advancePayment.service.ts` *(new)*:
    - `export function recomputeSalesOrderPaymentStatus(tenantId: string, soId: string): string`
    - `export function getAdvanceSummaryForSO(tenantId: string, soId: string): AdvanceApplicationSummary`
    - `export function listAdvanceReceiptsForSO(tenantId: string, soId: string): { receipts: AdvanceReceiptRow[]; summary: AdvanceApplicationSummary }`
    - `export function getAdvanceReceiptById(tenantId: string, advId: string): any`
    - `export function createAdvanceReceipt(tenantId: string, soId: string, actorUserId: string, payload: CreateAdvanceReceiptPayload): AdvanceReceiptRow`
    - `export function applyRemainingAdvancesToInvoice(tenantId: string, params: { salesOrderId: string; invoiceId: string; invoiceNumber: string; invoiceDate: string; grossGoodsExVat: number; grossVat: number; grossTotal: number; userId: string }): { appliedBase: number; appliedVat: number; appliedTotal: number; netInvoiceVat: number; unappliedTaxableBase: number; applications: any[] }`
    - `export function reverseAdvanceApplicationsForInvoice(tenantId: string, invoiceId: string, cancelDate: string, userId: string): number`
    - `export function voidAdvanceReceiptNow(tenantId: string, advId: string, actorUserId: string, reason: string): void`
    - `export function createCreditNoteForAdvance(tenantId: string, advId: string, actor: { userId: string; role: string }, payload: CreateAdvanceCreditNotePayload): { creditNote: any; customerCredit: any; refundOffset: any | null }`
    - `export function settleExcessAdvanceForSO(tenantId: string, soId: string, newMaxGrossTotal: number, actor: { userId: string; role: string }, action: ExcessAdvanceAction, reason: string): any[]`
  - `backend/src/routes/sales/advanceReceipts.ts` *(new)*:
    - `export default router` defining `GET /sales-orders/:id/advance-receipts`, `POST /sales-orders/:id/advance-receipts`, `GET /advance-receipts/:id`, `DELETE /advance-receipts/:id`, `POST /advance-receipts/:id/credit-note`.
  - `backend/src/routes/sales/creditNotes.ts`:
    - Update `GET /` (`:547`) & `GET /:id` (`:587`) SQL to `LEFT JOIN invoices` + `LEFT JOIN advance_receipts`; update `PUT /:id/cancel` (`:830`) to restore `advance_receipts.credited_amount` & `remaining_*` when `cn.advance_receipt_id` is set. Leave `restoreCreditNoteStock` (`:464`) untouched.
  - `backend/src/services/customerCredit.service.ts`:
    - Update `export function applyOffset(...)` (`:180`) and `export function cancelOffset(...)` (`:330`) to include `COALESCE(inv.advance_applied_amount, 0)` in `balance_amount` recomputation.
- **Vitest Tests (`advancePayment.service.test.ts`, direct SQL)**:
  - Rejects `DRAFT` / `PENDING_APPROVAL` SO with `400 SO_NOT_CONFIRMED`.
  - Full (`107.00`) & partial (`53.50`) advance receipt journals (`1101/1102`, `2108`, `2104`) and `vat_entries` rows.
  - FIFO `applyRemainingAdvancesToInvoice` + `reverseAdvanceApplicationsForInvoice` round-trip to `0.00` satang.
  - `createCreditNoteForAdvance` + `settleExcessAdvanceForSO` for both `CUSTOMER_CREDIT` and `REFUND`.

#### T3 — Multi-DO Confirm (`DO_STOCK_SHORT`), COGS Reuse, Auto-Invoice, Anti-Double-VAT & Cancel Reversals
- **Suggested `agy` level**: `carbon`
- **Depends on**: `T0, T1, T2`
- **Files owned**:
  - `backend/src/services/deliveryBilling.service.ts` *(new)*
  - `backend/src/services/salesBilling.service.ts`
  - `backend/src/services/salesCancel.service.ts`
  - `backend/src/routes/sales/deliveryOrders.ts`
  - `backend/src/routes/sales/invoices.ts`
  - `backend/src/services/deliveryBilling.service.test.ts` *(new)*
- **Exact Functions to Add or Change**:
  - `backend/src/services/deliveryBilling.service.ts` *(new)*:
    - `export function confirmDeliveryOrder(tenantId: string, doId: string, actorUserId: string, payload?: ConfirmDOPayload): ConfirmDOResult` *(checks physical `onHandQty` and throws `SalesPhase2Error(400, 'DO_STOCK_SHORT', ...)` unless `allow_negative_stock = 1` or legacy; deducts `stock_items`, auto-unpacks sealed packs, calls `blendIssuedUnitCost` + `postSoCogs` from `shared.ts`; updates `delivered_qty`, `invoiced_qty`, `reserved_qty`, SO `status`; calls `issueInvoiceForDO`)*
    - `export function issueInvoiceForDO(tenantId: string, doId: string, actorUserId: string, effectiveDate: string): any | null`
    - `export function reverseVatEntryOnCancel(tenantId: string, docType: 'INVOICE' | 'ADVANCE_RECEIPT', docId: string, docNumber: string, customerId: string | null, cancelDate: string): void`
  - `backend/src/services/salesBilling.service.ts`:
    - Update `export function createInvoiceFromSO(tenantId: string, input: CreateInvoiceInput): CreateInvoiceResult` (`:90`): block non-legacy SOs (`409 INVOICE_ISSUED_ON_DELIVERY`).
    - Update `export function recordCustomerPayment(tenantId: string, input: RecordPaymentInput): RecordPaymentResult` (`:265`): include `advance_applied_amount` in balance check and call `recomputeSalesOrderPaymentStatus`.
  - `backend/src/services/salesCancel.service.ts`:
    - Update `export function recomputeInvoiceFromReceipts(tenantId: string, invoiceId: string)` (`:27`): include `advance_applied_amount`.
    - Update `export function cancelSalesOrderNow(tenantId: string, soId: string, opts?: { actorUserId?: string; actorRole?: string; reason?: string; excessAdvanceAction?: ExcessAdvanceAction })` (`:88`).
    - Update `export function cancelInvoiceNow(tenantId: string, invoiceId: string, actorUserId?: string)` (`:138`): call `reverseAdvanceApplicationsForInvoice` + `reverseVatEntryOnCancel`.
    - Add `export function cancelDeliveryOrderNow(tenantId: string, doId: string, actorUserId: string, reason?: string): { id: string; do_number: string; status: 'CANCELLED'; cancelledInvoiceId: string | null }` *(calls `reverseSoCogsForRestored` from `shared.ts` + `syncReservationsForSO` + `cancelInvoiceNow`)*.
  - `backend/src/routes/sales/deliveryOrders.ts` & `invoices.ts`:
    - Add `POST /:id/confirm` & update `PUT /:id/status` in `deliveryOrders.ts`; enrich `GET /` & `GET /:id` in `invoices.ts` with DO & advance fields; support `autoConfirm` on DO creation.
- **Vitest Tests (`deliveryBilling.service.test.ts`, direct SQL)**:
  - Confirming a DO when `on_hand < doQty` and `allow_negative_stock = 0` rejects with `400 DO_STOCK_SHORT` and Thai item list; succeeds when `allow_negative_stock = 1`.
  - 2 partial DOs (`4` + `6` units) deduct stock, post `SO_COGS` (`5101` / `1107`), release reservations `10 → 6 → 0`, issue 2 invoices summing to `so.total_amount`.
  - Advance (`53.50` and `107.00`) + DO confirm: exact anti-double-VAT (`tax_amount = 3.50` / `0.00`), `1104 AR` matches `balance_amount`, `PAID` when fully covered.
  - Legacy SO (`stock_movements` `OUT` exists): DO confirm never deducts stock or COGS twice, and preserves pre-deploy invoice.
  - Cancelling `DELIVERED` DO reverses stock, `1107` COGS, reservation, `ADVANCE_APPLY`, `INVOICE` journal, and `vat_entries`.

#### T4 — VAT Sync, Approval Side-Effects, Deal Timeline & Journal Source
- **Suggested `agy` level**: `neon`
- **Depends on**: `T0, T1, T2, T3`
- **Files owned**:
  - `backend/src/routes/tax.routes.ts`
  - `backend/src/routes/approval.routes.ts`
  - `backend/src/routes/receivables.routes.ts`
  - `backend/src/routes/journalSource.routes.ts`
  - `backend/src/routes/salesPhase2Integration.test.ts` *(new)*
- **Exact Functions to Add or Change**:
  - `backend/src/routes/tax.routes.ts`: Update `function syncTaxData(tenantId: string): void` (`:430`) to sync `advance_receipts`, use `unappliedBase` on DO invoices with `advance_vat_amount > 0`, and delete open-period `tax_transactions` for cancelled `INVOICE` / `ADVANCE_RECEIPT` docs.
  - `backend/src/routes/approval.routes.ts`: Update `function executeSideEffect(reqRow: any, approverId: string, tenantId: string): any` (`:222`) — drop `evaluateSalesOrderStock` block on `sales_order` and call `confirmAndReserveSalesOrder`; add `doc_edit` (`sales_orders` → `applyConfirmedSOEdit`); extend `sales_cancel` (`delivery_orders` → `cancelDeliveryOrderNow`, `advance_receipts` → `voidAdvanceReceiptNow`); extend `GET /:id/source-document` (`:558`).
  - `backend/src/routes/receivables.routes.ts`: Update `GET /deal-timeline/:soId` (`:266`) to filter `status != 'CANCELLED'` and return `advanceReceipts`, `creditNotes`, `editLogs`, `draftInvoice`, and advance summary.
  - `backend/src/routes/journalSource.routes.ts`: Add `'ADVANCE_RECEIPT'`, `'ADVANCE_RECEIPT_VOID'`, `'ADVANCE_APPLY'`, `'ADVANCE_APPLY_REV'` branches in `GET /` (`:70`).
- **Vitest Tests (`salesPhase2Integration.test.ts`, direct SQL)**:
  - Approval of `sales_order` confirm succeeds even when `on_hand = 0`; approval of downward `doc_edit` applies item changes, updates reservations, logs `sales_order_edit_logs`, and settles excess advance; `syncTaxData` produces zero double-counted VAT across `ADV` + `INV` + cancel.

#### T5 — Router Mount, Sales Summary/Badges & MCP Delegation
- **Suggested `agy` level**: `hydrogen`
- **Depends on**: `T0, T1, T2`
- **Files owned**:
  - `backend/src/routes/sales/index.ts`
  - `backend/src/routes/sales/summary.routes.ts`
  - `backend/src/routes/sales/badgeCounts.routes.ts`
  - `backend/src/mcp/tools/sales.ts`
  - `backend/src/mcp/tools/search.ts`
  - `backend/src/mcp/tools/sales.test.ts`
- **Exact Functions to Add or Change**:
  - `backend/src/routes/sales/index.ts`: Mount `router.use('/', advanceReceiptsRouter)`.
  - `backend/src/routes/sales/summary.routes.ts` & `badgeCounts.routes.ts`: Update `GET /` handlers to include `advance_receipts` in `todayReceived` and `recentActivity` (`kind = 'ADV'`).
  - `backend/src/mcp/tools/sales.ts`: In `registerSalesTools` → `get_sales_orders` handler (`:226`), replace inline SQL with `listSalesOrdersForMcp(tenantId, { status, limit })`.
  - `backend/src/mcp/tools/search.ts`: In `registerSearchTool` → `search` handler (`:36-82`), call `getReservedQtyMap(tenantId, itemIds)` to enrich stock search results with `on_hand_qty`, `reserved_qty`, `available_qty`, and filter `low_stock` by `available_qty <= item.min_stock`.
- **Vitest Tests (`mcp/tools/sales.test.ts`)**:
  - `get_sales_orders` and `search(category="stock")` reflect `reserved_qty` / `available_qty` / `advance_received_amount`; existing write-tool ban tests stay green.

#### T6 — Frontend Stock Columns (`On-hand / Reserved / Available`) & Non-Blocking `ProduceShortfallDialog`
- **Suggested `agy` level**: `hydrogen`
- **Depends on**: `T0`
- **Files owned**:
  - `frontend/src/services/stock.ts`
  - `frontend/src/pages/Stock.tsx`
  - `frontend/src/components/sales/ProduceShortfallDialog.tsx`
- **Exact Functions / Components to Add or Change**:
  - `frontend/src/services/stock.ts`: Add `onHandQty?: number; reservedQty?: number; availableQty?: number` to `export interface StockItem` and map them in `stockService.getAll()`.
  - `frontend/src/pages/Stock.tsx`: Add `reserved` and `available` keys in `COLUMN_LABELS`, render `คงเหลือจริง / ติดจอง SO / พร้อมขาย` columns in `Stock` table (`:643-749`, showing negative `availableQty` in red) and in `DetailModal` (`:1348-1376`).
  - `frontend/src/components/sales/ProduceShortfallDialog.tsx`: Extend `export interface ProduceShortfallDialogProps` with `mode?: 'suggestion' | 'manual'`, render `On-hand / Reserved / Available / Shortfall` columns, and update non-blocking dismiss copy.

#### T7 — Frontend New Sales Modals, `SalesOrderCompare`, `ApprovalInbox` & Print Templates
- **Suggested `agy` level**: `neon`
- **Depends on**: `T0`
- **Files owned**:
  - `frontend/src/components/sales/CreateOrConfirmDOModal.tsx` *(new)*
  - `frontend/src/components/sales/AdvancePaymentModal.tsx` *(new)*
  - `frontend/src/components/sales/ConfirmedSOEditModal.tsx` *(new)*
  - `frontend/src/components/sales/DraftInvoicePreviewModal.tsx` *(new)*
  - `frontend/src/components/approval/SalesOrderCompare.tsx` *(new)*
  - `frontend/src/pages/ApprovalInbox.tsx`
  - `frontend/src/utils/printBill.ts`
- **Exact Components / Functions to Add or Change**:
  - `export function CreateOrConfirmDOModal(props: { mode: 'create' | 'confirm'; salesOrder?: any; deliveryOrder?: any; onClose: () => void; onCompleted: (res: ConfirmDOResult) => void }): JSX.Element`
  - `export function AdvancePaymentModal(props: { salesOrder: any; summary: AdvanceApplicationSummary; onClose: () => void; onCreated: (adv: AdvanceReceiptRow) => void }): JSX.Element` + `export function ExcessAdvanceSettlementFields(props: { excessAmount: number; value: ExcessAdvanceAction; onChange: (v: ExcessAdvanceAction) => void }): JSX.Element`
  - `export function ConfirmedSOEditModal(props: { detail: any; products: any[]; onClose: () => void; onSaved: (res: any) => void }): JSX.Element`
  - `export function DraftInvoicePreviewModal(props: { salesOrderId: string; onClose: () => void }): JSX.Element`
  - `export default function SalesOrderCompare(props: { soNumber?: string; before: any; update: any }): JSX.Element` + wire `isSoEdit` branch in `DetailModal` inside `frontend/src/pages/ApprovalInbox.tsx` (`:353-420`).
  - `frontend/src/utils/printBill.ts`: Add `'adv'` document type in `export function printBill(type: 'qt' | 'so' | 'do' | 'inv' | 'rc' | 'cn' | 'adv', doc: any, format?: 'a4' | 'thermal'): void` and render `advance_applied_amount` deduction row on `'inv'`.

#### T8 — Frontend `Sales.tsx` Integration, `sales.service.ts` & i18n
- **Suggested `agy` level**: `neon`
- **Depends on**: `T0, T6, T7`
- **Files owned**:
  - `frontend/src/services/sales.service.ts`
  - `frontend/src/pages/Sales.tsx`
  - `frontend/src/i18n/locales/th/translation.json`
  - `frontend/src/i18n/locales/en/translation.json`
- **Exact Methods / Components to Add or Change**:
  - `frontend/src/services/sales.service.ts`: Add `getDraftInvoice(soId: string)`, `updateConfirmedSOItems(soId: string, payload: ConfirmedSOEditPayload)`, `getSOEditLogs(soId: string)`, `createDeliveryOrder(soId: string, payload: CreateDOPayload)`, `confirmDeliveryOrder(doId: string, payload?: ConfirmDOPayload)`, `listAdvanceReceipts(soId: string)`, `createAdvanceReceipt(soId: string, payload: CreateAdvanceReceiptPayload)`, `voidAdvanceReceipt(advId: string, reason: string)`, `createAdvanceCreditNote(advId: string, payload: CreateAdvanceCreditNotePayload)`.
  - `frontend/src/pages/Sales.tsx`: Update `handleUpdateSOStatus` (`:1197`) and `SODetailModal` (`:3853`) to open `ProduceShortfallDialog` in `'suggestion'` mode when `res.shortfall?.length > 0`, render Money Summary + Advance Receipts + Draft Invoice Preview + Confirmed SO Edit + Edit Diff History + updated `DealTimeline`, wire `CreateOrConfirmDOModal` into `SODetailModal` and `DeliveryOrderDetailModal` (`:5536`), show advance applied on `InvoiceDetailModal` (`:4451`), and support `ADV` ref chip in `CreditNotesContent` (`:2031`).
  - `th.json` & `en.json`: Add translations for reservation, DO confirm, `DO_STOCK_SHORT`, advance payment, and edit diff UI.

---

## 10. Minimal Risks & Out of Scope / Follow-ups

### 10.1 Operational Risks & Mitigations
1. **Concurrent Partial DO Over-Allocation**: Mitigated in T1/T3 by subtracting open (`DRAFT | READY | SHIPPED`) DO line quantities from remaining deliverable SO line qty on DO creation, and wrapping `confirmDeliveryOrder` inside a single SQLite `db.transaction` (`IMMEDIATE` write lock).
2. **Shortfall Calculation After Non-Blocking SO Confirm**: Because SO confirm immediately populates `sales_order_items.reserved_qty`, `evaluateSalesOrderStock(tenantId, soId)` MUST pass `{ excludeSalesOrderId: soId }` into `getReservedQtyMap` (Section 2.1 & T1); otherwise `ProduceShortfallDialog` would double-count the SO's own reservation.

### 10.2 Out of Scope / Follow-ups
- **WO Completion GL Transfer (`1107 → 1106`) & Finished-Goods COGS Account**: Per Advisor decision, Phase 2 + 3 keeps DO COGS and Credit Note stock returns on `ACC.RAW_MATERIAL` (`1107`) via `postSoCogs` / `reverseSoCogsForRestored` in [shared.ts](backend/src/routes/sales/shared.ts#L310-L434) to match Goods Receipts ([goodsReceipt.service.ts](backend/src/services/goodsReceipt.service.ts#L127)). Introducing a Work Order lot-completion journal (`Dr 1106 สินค้าสำเร็จรูป / Cr 1107 วัตถุดิบ`) and migrating finished-goods COGS to `1106` is deferred to a separate Manufacturing Accounting phase.


---
## Advisor amendment (2026-12-04, after T0)
- §7.1 legacy rule changed: `legacy_stock_deducted = 1` for **every SO already in CONFIRMED/PROCESSING/READY/DELIVERED/PARTIAL/COMPLETED at deploy time**, plus any SO with a net `SO: <no>` OUT movement. Reason: prod Testshop has 63 open SOs with stock lines but no movement rows (seed data); the old rule counted them as deducted, so the new DO confirm must not deduct them. Consequence: the migration never back-fills `reserved_qty` (all pre-deploy open SOs are legacy, reserved_qty = 0); reservations start only for SOs confirmed after deploy.
