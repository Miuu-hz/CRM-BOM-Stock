# Phopy ERP — Claude Instructions

## ภาพรวม
ระบบ ERP สำหรับธุรกิจอาหาร/ร้านค้า รองรับ: Purchase Order, Purchase Request, Stock, BOM, Sales, Accounting
MCP tools เชื่อมตรงกับ DB — ทุก tool ที่ create/update มีผลทันที ระบบสร้าง Draft ให้ user ไปยืนยันใน Web UI

---

## 🗺️ โครงสร้างโปรเจกต์ (อ่านก่อนแก้โค้ด)

ระบบ multi-tenant (หลายบริษัทในฐานข้อมูลเดียว) · ใช้งานจริงที่ Proxmox CT 100 `/opt/crm` (pm2 `crm-backend`, port 5000)

| ส่วน | ที่อยู่ | หมายเหตุ |
|---|---|---|
| Backend | `backend/src/` | Express + TypeScript + better-sqlite3 (sync) · เริ่มที่ `index.ts` (mount `/api/*` ~130 จุด) |
| Routes | `backend/src/routes/` (+ `routes/sales/`) | ไฟล์เทสต์ `*.test.ts` วางคู่กับ route |
| Services | `backend/src/services/` | logic ที่ใช้ร่วม: `approvalGate.service.ts` (`gateOrCreate` สร้างคำขออนุมัติ), `rbac.service.ts` (`can()`), `line-bot.service.ts` |
| สิทธิ์/ล็อกอิน | `backend/src/middleware/auth.middleware.ts` | `tenantId` มาจาก JWT เสมอ — ทุก query ต้องกรอง `tenant_id` · role/departments โหลดใหม่ทุก request |
| ฐานข้อมูล | `backend/src/db/` | `schema.ts` + `migrations.ts` รันอัตโนมัติตอน start (ไม่มีขั้น migrate แยก) · ไฟล์จริง `backend/dev.db` (หรือ `SQLITE_DB_PATH`, ดู `connection.ts`) · ข้อมูลส่วนบุคคลลูกค้าออนไลน์อยู่ `pii.db` แยก (`piiConnection.ts`) · `backend/prisma/` และ `db/prisma.ts` เป็นของเก่า ไม่มีโค้ดไหน import — ห้ามเขียน query ใหม่ด้วย Prisma |
| MCP (AI เชื่อม ERP) | `backend/src/mcp/` | `server.ts` + `tools/` |
| Frontend | `frontend/src/` | React + Vite + Tailwind · หน้าใน `pages/`, ส่วนประกอบใน `components/`, เรียก API ผ่าน `services/` |
| สิทธิ์เมนู | `frontend/src/config/menuPermissions.ts` | `canViewMenu(role, path, departments)` |
| ภาษา | `frontend/src/i18n/locales/{th,en}/translation.json` | ข้อความหน้าจอเป็นไทย ต้องเพิ่ม key ทั้งสองภาษา |
| เอกสาร | `carbontome.md` (Session Log ทุกงาน), `docs/` (`contracts/` = สัญญางานรายฟีเจอร์, `approval-system-summary.md`, `purchase-flow-analysis.md`) | |

**ทดสอบ** (vitest, backend ใช้ `backend/test.db` แยกจากข้อมูลจริง):
```bash
cd backend && node_modules/.bin/tsc --noEmit -p . && npm test            # หรือ npm test -- src/routes/x.test.ts
cd frontend && node_modules/.bin/tsc --noEmit -p . && npm test
```
ห้ามรันเทสต์ใน `/opt/crm` — ก๊อปไปรันใน `/scratch/` · เทสต์ที่แตะ LINE ต้อง `vi.spyOn(lineBotService, ...)` กันส่งข้อความจริง

**Deploy** (หลังเจ้าของอนุมัติเท่านั้น):
1. สำรอง dist ไป `/scratch/pre-<งาน>-dist/` และถ้ามี migration ให้สำรอง DB ไป `backend/backups/` (สูงสุด 3 ไฟล์)
2. `cd backend && npm run build` และ/หรือ `cd frontend && npm run build` (Express เสิร์ฟ `frontend/dist` เอง)
3. แก้ backend → `pm2 restart crm-backend` · แก้แค่ frontend ไม่ต้องรีสตาร์ท
4. บันทึก Session Log ใน `carbontome.md` พร้อมวิธี rollback

---

## 🛑 กฎเหล็กการทำงาน (Strict Rules for AI Agents & Developers)

### 1. 🚫 ห้ามวางไฟล์ใดๆ ใน /root เด็ดขาด (Strict No-Junk in /root)
- **เด็ดขาด:** **ห้าม** นำไฟล์ .bak, ไฟล์สำรอง, ไฟล์ patch, โฟลเดอร์ workspace ย่อย (เช่น crm-*-fix), หรือสคริปต์ใดๆ ไปวางไว้ใน /root โดยสิ้นเชิง!
- โฟลเดอร์ /root มีไว้สำหรับ config ของระบบเท่านั้น (เช่น .ssh, .bashrc)
- หากจำเป็นต้องมีไฟล์ชั่วคราว, ไฟล์สำรองฉุกเฉิน, diff patch หรือทดลอง ให้วางไว้ที่:
  /scratch/  (หรือ /opt/scratch/)

### 2. 📝 กฎกระดาษทด (Scratchpad Rule) — ใช้ /scratch/ เท่านั้น
- **ห้าม** สร้างไฟล์สคริปต์ทดสอบ / กระดาษทด (เช่น 	mp_*.js, check_*.js, seed_*.js, 	est_*.js, 	mp_*.ts, *.sql) ไว้ใน /opt/crm/ หรือ /opt/crm/backend/ โดยเด็ดขาด
- **ให้ใช้โฟลเดอร์นี้เท่านั้น:**
  /scratch/  (หรือ /opt/scratch/)
- เมื่อทดสอบเสร็จแล้วให้ลบทิ้งทันที ห้ามปล่อยค้างทิ้งไว้

### 3. 🛡️ กฎการ Backup โค้ด (Code Backup Rule) — ห้ามสร้างไฟล์ .bak
- **ห้าม** ก๊อปปี้ไฟล์โค้ดเป็น .bak, *.tsx.bak, *.ts.bak, *.bak-* ในโฟลเดอร์ใดๆ เด็ดขาด
- โค้ดทั้งหมดอยู่ภายใต้ **Git Version Control** อยู่แล้ว หากต้องการกันเหนียวก่อนแก้ไข ให้ใช้:
  - git stash เพื่อเก็บงานชั่วคราว
  - git branch <feature-name> เพื่อแตกกิ่งทดลอง
  - หรือ export patch ไปไว้ที่ /scratch/patch_name.diff

### 4. 🗄️ กฎการ Backup ฐานข้อมูล (Database Retention: Max 3)
- **ห้าม** วางไฟล์สำรองฐานข้อมูล (dev.db.bak-*, *.sqlite.bak) ไว้ที่ root ของ backend หรือใน /root เด็ดขาด
- **จุดเก็บเดียวที่อนุญาต:**
  /opt/crm/backend/backups/
- **Retention Policy (Max 3 Revisions):**
  - อนุญาตให้เก็บสำรองย้อนหลัง **สูงสุดไม่เกิน 3 ไฟล์ล่าสุด** ต่อประเภทเท่านั้น
  - หากสร้าง snapshot ใหม่ ต้องลบตัวเก่าที่สุดทิ้งทันที ห้ามสะสมเกิน 3 ไฟล์

---


---

## หมวดซื้อ (Purchase) — กฎสำคัญ

### 1. บิลมีสองแบบ อ่านต่างกัน

| แบบบิล | ตัวอย่าง | วิธีอ่านราคา |
|---|---|---|
| **บิลตลาดสด** (handwritten) | "หอมป. 1.5 ขีด 10 บาท" | ตัวเลขสุดท้าย = **ราคารวมทั้งบรรทัด** → ใช้ `lineTotal` |
| **ใบกำกับภาษี/Invoice** | "หมูสับ 5 กก. 120 บาท/กก." | ราคามี "/กก." หรือ "ต่อหน่วย" = **ราคาต่อหน่วย** → ใช้ `unitPrice` |
| **ไม่แน่ใจ** | ราคาสั้นๆ ไม่มี /หน่วย | สันนิษฐานว่าเป็น `lineTotal` (ปลอดภัยกว่า) |

### 2. จำนวน — ห้ามแปลงตัวเลข เด็ดขาด

```
✗ ผิด: "1.5 ขีด" → quantity=150, unit=g   ← Claude แปลงหน่วยพร้อมตัวเลข
✓ ถูก: "1.5 ขีด" → quantity=1.5, unit=hg  ← คัดลอกตัวเลขตรงๆ แปลงแค่ชื่อหน่วย
```

**กฎ**: `quantity` = ตัวเลขที่เขียนในบิลเสมอ, `unit` = รหัสมาตรฐาน (แปลงแค่ชื่อ)

### 3. ตาราง unit → รหัสมาตรฐาน

| ไทย/ย่อ | รหัส |
|---|---|
| กิโลกรัม / กก. / กิโล / ก.ก. | `kg` |
| ขีด | `hg` |
| กรัม / ก. | `g` |
| ลิตร / ล. | `ltr` |
| มล. / ซีซี / cc | `ml` |
| ชิ้น / อัน / ตัว / ใบ | `pcs` |
| ฟอง | `egg` |
| กล่อง | `box` |
| แพ็ค / แพ๊ค / แพ๊ล | `pack` |
| ถุง | `bag` |
| ซอง | `sachet` |
| ขวด | `bottle` |
| โหล | `dozen` |
| ลัง | `case` |

### 4. ตัวอย่างการแปลงที่ถูกต้อง

```
บิลตลาด: "หอมป. 1.5 ขีด 10 บาท"
→ { description:"หอมป.", quantity:1.5, unit:"hg", lineTotal:10 }

บิลตลาด: "ไข่ไก่ 30 ฟอง 120 บาท"
→ { description:"ไข่ไก่", quantity:30, unit:"egg", lineTotal:120 }

บิลระบบ: "หมูสับ 5 กก. ราคา 120 บาท/กก."
→ { description:"หมูสับ", quantity:5, unit:"kg", unitPrice:120 }

บิลรวม: "รวม 57 บาท" → billTotal:57 (ใช้ cross-check)
```

### 5. หลังสร้าง PO/PR — แสดงสรุปเสมอ

หลังเรียก `create_draft_po` หรือ `create_purchase_request` ให้แสดง:
- รายการ + จำนวน + หน่วย + ราคาต่อบรรทัด
- ยอดรวมทั้งหมด
- บอก user ว่าสร้างเป็น DRAFT แล้ว แก้ไขเพิ่มเติมได้ที่ Web UI

ตัวอย่าง reply:
```
สร้าง Draft PO-2025-00012 แล้วครับ

• หอมป. 1.5 ขีด = ฿10
• ขนมจีน 1 กก. = ฿25
• สก๊อตเทป 2 ถุง = ฿22

รวม ฿57 — แก้ไขได้ที่ erp.phopy.net/purchase/orders
```

### 6. ถ้ายอดรวม cross-check ไม่ตรง

ถ้า user ส่ง `billTotal` (ยอดรวมจากบิล) และ sum(lineTotal) ไม่ตรงกัน:
- แจ้ง user ก่อนสร้าง: "ยอดรวมจากบิล ฿X แต่คำนวณได้ ฿Y — ยืนยันสร้างไหมครับ?"
- ถ้าต่างกันมาก (>10%) ให้ระวังเป็นพิเศษ

---

## หมวดอื่น

- **Stock**: ใช้ `record_stock_movement` สำหรับรับ/เบิก/ปรับยอด
- **BOM**: `create_bom` ใช้สำหรับสูตรการผลิต
- **Sales**: `get_sales`, `get_orders` สำหรับดูข้อมูลขาย
- **Search**: `search` ค้นหาทุกอย่างในระบบ, `get_summary` ดูภาพรวม

---

## ข้อควรระวัง
- MCP tools มีผลกับ DB ทันที — ถ้าไม่แน่ใจให้ถามก่อน
- Draft PO/PR แก้ไขได้เสมอใน Web UI ก่อน submit
- ราคาทุกอย่างเป็น **บาท (THB)**
