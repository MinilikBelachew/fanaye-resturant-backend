# Performance & dead-code audit

Scan of Restorch frontend (`fanaye-resturant`) and backend (`fanaye-resturant-backend`) for low-RAM tablets, slow Wi‑Fi, and dead/unused/bad patterns.

**Status:** Top 10 shipped. InventoryBoard partially split (stock/ledger/shared + lazy side panels).

**Why devices feel stuck:** too many fat API responses + constant HTTP polls + heavy client chunks + uncompressed photos.

---

## FRONTEND

### Critical / High

**FE-01 — Front Desk fires 5 room queries on open (no tab skip)**  
- Location: `fanaye-resturant/src/domains/rooms/ui/FrontDeskBoard.tsx:1701–1716`  
- Evidence: Always loads settings, rooms, IN_HOUSE, RESERVED, HISTORY, summary together.  
- Impact: Huge JSON on first paint; RTK keeps multiple fat arrays in RAM.  
- Type: perf / bad  
- Fix hint: `skip: tab !== "history"` on history; defer secondary lists.  
- Status: [x] done — tab above queries; HISTORY / IN_HOUSE / RESERVED gated

**FE-02 — Front Desk JS monster (~2.8k lines) + static folio/camera tree**  
- Location: `FrontDeskBoard.tsx` (~2777 lines); import `StayFolioSheet` at `:78`  
- Evidence: Booking sheet, folio (~1800 lines), payment, camera all in one client chunk. Page uses `LazyFrontDeskBoard` but board itself is not split.  
- Impact: Slow parse/compile on 2–4 GB devices.  
- Type: perf  
- Fix hint: `dynamic(() => import("./StayFolioSheet"))` + split BookingSheet.  
- Status: [x] done — extracted `BookingSheet.tsx`; dynamic folio + booking; manager room page lazy folio

**FE-03 — Waiter nav polls floor every 5s even with socket**  
- Location: `WaiterNavPanel.tsx:38–41`  
- Evidence: `pollingInterval: 5000` hard-coded; ignores `useRealtimePollMs`.  
- Impact: Constant radio use on phones; kills slow Wi‑Fi.  
- Type: perf / bad  
- Status: [x] done — `useRealtimePollMs(12_000)`

**FE-04 — Waiter cash drops poll 5s × 2**  
- Location: `WaiterCashDropPanel.tsx:28–31`  
- Evidence: Summary + drops both at 5000ms.  
- Impact: Battery + bandwidth on waiter phones.  
- Type: perf  
- Status: [x] done — shared `useRealtimePollMs(12_000)`

**FE-05 — Cashier cash queue polls 4s + 6s**  
- Location: `CashierCashDropsQueue.tsx:213, 230`  
- Evidence: Aggressive intervals + `refetchOnFocus`.  
- Impact: Spike when app regains focus on weak network.  
- Type: perf  
- Status: [x] done — pending 8s / history 12s fallbacks; 0 when socket up

**FE-06 — waiter-app polls without socket helper**  
- Location: `waiter-app/page.tsx:210, 225`  
- Evidence: 10s / 8s polls; no `useRealtimePollMs`.  
- Impact: Standalone waiter PWA keeps hammering API.  
- Type: perf  
- Status: [x] done — tables + bill via `useRealtimePollMs`

**FE-07 — Butchery page: 3 polls at 8–10s**  
- Location: `butchery/page.tsx:140, 150, 160`  
- Evidence: Multiple concurrent polls.  
- Impact: Tablet cooks share weak AP → stalls.  
- Type: perf  
- Status: [x] done — one `pollMs` for meat/takeaway/kitchen

**FE-08 — Live table detail: 3 polls (8s/5s/5s)**  
- Location: `LiveTableDetail.tsx:99, 107, 111`  
- Evidence: Stacked intervals on one screen.  
- Impact: Manager tablet can saturate link.  
- Type: perf / bad  
- Status: [x] done — shared `useRealtimePollMs(12_000)`

**FE-09 — BankTransfer: OCR then upload = 2× file send; no compress**  
- Location: `BankTransferCapture.tsx:132–167`  
- Evidence: `extractReceipt(file)` then `uploadReceipt(file)` raw. Waiter panel has compression; this path does not.  
- Impact: 3–12 MB photos freeze UI / fail on slow uplink.  
- Type: perf / bad  
- Status: [x] done — shared `compressImageFile`; same file for OCR + upload

**FE-10 — Guest ID upload uncompressed via menu upload**  
- Location: `FrontDeskBoard.tsx:179–193` (`IdImageField`)  
- Evidence: `upload(file)` raw; menu allows up to 12MB server-side.  
- Impact: Same as above on check-in.  
- Type: perf  
- Status: [x] done — compress before menu upload

**FE-11 — RTK cache TTL only 30s**  
- Location: `context/services/index.ts:108` — `keepUnusedDataFor: 30`  
- Evidence: Leave a tab 30s → full refetch.  
- Impact: Extra traffic on slow networks.  
- Type: perf  
- Status: [x] done — global 60s; Floor/Rooms hot queries 120s

**FE-12 — Socket reconnect invalidates 7 tag groups at once**  
- Location: `useOpsSocket.ts:164–173`  
- Evidence: On reconnect: Station, Floor, Order, Bill, Cash, Approvals, Notifications.  
- Impact: Worst moment (bad Wi‑Fi) triggers refetch storm.  
- Type: perf / bad  
- Status: [x] done — 800ms debounce + role-scoped tags

**FE-13 — Hotel reports not lazy**  
- Location: `receptionist/reports/page.tsx:3`, `manager/rooms/reports/page.tsx:3`, `owner/rooms/reports/page.tsx:3`  
- Evidence: Direct `HotelReportsBoard` import (unlike LazyFrontDesk).  
- Impact: Heavy charts load even to open reports once.  
- Type: perf  
- Status: [x] done — `LazyHotelReportsBoard` on receptionist/manager/owner routes

**FE-14 — InventoryBoard ~3900 lines**  
- Location: `InventoryBoard.tsx`  
- Evidence: Largest UI file; Lazy wrapper helps entry but chunk still huge.  
- Impact: Store-keeper tablets struggle.  
- Type: perf  
- Status: [x] done — extracted Shared/Stock/Ledger; dynamic tab panels (materials/transfers/supply/production); shell still holds ingredients/ops (no UI change)

**FE-15 — AddEditStaffSheet ~3570 lines**  
- Location: `AddEditStaffSheet.tsx`  
- Evidence: Monolith staff editor.  
- Impact: Slow open on manager devices.  
- Type: perf  
- Status: [ ] todo

### Medium — hard-coded polls (not socket-aware)

| Location | Interval | Status |
|----------|----------|--------|
| `meat-tickets/page.tsx:14` | 10s | [ ] |
| `ClaimMeatOrderButton.tsx:29` | 10s | [ ] |
| `LiveFloorBoard.tsx:43` | 8s | [ ] |
| `StationQueueBoard.tsx:387` | 10s | [ ] |
| `InventoryBoard.tsx:786,798` | 15s | [ ] |
| `StoreKeeperDashboard.tsx:213,223` | 15s | [ ] |
| `PurchaserPortalBoard.tsx:91,95` | 15s | [ ] |
| `waiter/shift/page.tsx:145,149` | 5s | [ ] |
| `cashier/shift/page.tsx:123,129` | 8s | [ ] |
| `ActiveShiftsBoard.tsx:53` | 10s | [ ] |
| `CloudSyncSection.tsx:75` | 10s | [ ] |
| `DailyClosePanel.tsx:203,207` | 10s | [ ] |
| Public table menu `:71` | 10s | [ ] |

### Already good (FE)

- `useRealtimePollMs` used in waiter tables, station counter, cashier bills, dispatcher, leave boards, manager dash
- `WaiterTablesBoard.tsx:46` — poll 0 when socket connected
- `LazyFrontDeskBoard`, LazyInventory, LazyCashCustody, LazyStationCounter, etc.
- Waiter payment compression (`WaiterPaymentPanel` `prepareReceiptPhotoDraft`)
- Folio query `skip: !stayId` pattern exists in StayFolioSheet

### Dead / unused / bad (FE)

| Item | Where | Why |
|------|--------|-----|
| Duplicate poll while socket exists | WaiterNav / cash / butchery | Bad pattern vs `useRealtimePollMs` |
| Reports not Lazy | 3 reports pages | Inconsistent with Front Desk |
| `cash/domain/cashApi.ts` | Used only as **types** | Not dead — OK; RTK lives in `context/services/cashApi.ts` |
| Giant sheets not split | FrontDesk / Inventory / Staff | Not unused, but bad maintainability + RAM |

---

## BACKEND

### Critical / High

**BE-01 — `STAY_SUMMARY_INCLUDE` loads full folio+payments+room for every list row**  
- Location: `fanaye-resturant-backend/src/rooms/rooms.service.ts:43–62`  
- Used by: `listInHouseStays:410–414`, `listStays:463–491`, `getSummary:1622–1628`  
- Evidence: `hotelRoom: true`, all non-void charges, all payments, entitlements.  
- Impact: One Front Desk open = multi-MB JSON; Nest + tablet both choke.  
- Type: perf / bad  
- Fix hint: Slim select (amounts only) for lists; full include only for folio.  
- Status: [x] done — `STAY_LIST_INCLUDE` for lists/summary; fat include folio-only

**BE-02 — `listInHouseStays` unbounded**  
- Location: `rooms.service.ts:410–414` — no `take`  
- Impact: Busy hotel → unbounded fat rows.  
- Type: perf  
- Status: [x] done — `take: 200` + slim include

**BE-03 — `listStays` HISTORY take 300 × fat include**  
- Location: `rooms.service.ts:485–491`  
- Impact: History tab alone can stall.  
- Type: perf  
- Status: [x] done — slim include; FE skips until History tab

**BE-04 — `getSummary` uses fat active stays + unbounded all-time CASH payments**  
- Location: `rooms.service.ts:1622–1667`  
- Evidence: Active stays with full include; `allCashPaymentsAgg` no date/`take`; all handovers status rows unbounded.  
- Impact: KPI strip alone is expensive every load.  
- Type: perf / bad  
- Status: [x] done — slim active stays + `groupBy` cash/handovers; handovers `take: 50`

**BE-05 — PIN login: sequential bcrypt up to 64 staff**  
- Location: `identity-context.service.ts:509–543`  
- Evidence: `findMany` take 64 + loop `await bcrypt.compare`.  
- Impact: Multi-second login; Nest event-loop blocks under concurrent tablets.  
- Type: perf / bad  
- Status: [x] done — indexed `pinLookupHash` + legacy backfill on match

**BE-06 — PIN uniqueness: bcrypt ALL tenant staff, no take**  
- Location: `staff-coverage.service.ts:2303–2328` (same in `super-admin.service.ts:3196–3220`)  
- Evidence: Load every membership + credential; compare each.  
- Impact: Staff create/edit freezes API for large rosters.  
- Type: perf / bad  
- Status: [x] done — lookup-key query + bounded legacy bcrypt; written on create/reset

**BE-07 — Floor table list over-fetches relations**  
- Location: `floor.service.ts:1513–1531`  
- Evidence: `location: true`, `assignedWaiter: true`, `primaryWaiter: true`, all open-session `orderItems.state`.  
- Impact: Polled every few seconds by waiter nav → constant waste.  
- Type: perf  
- Status: [x] done — slim `select` (no full assignedWaiter); LiveFloorBoard uses `useRealtimePollMs`

**BE-08 — Menu image upload allows 12MB**  
- Location: `menu.controller.ts` — scan-from-image multer limit  
- Evidence: Was `12 * 1024 * 1024` on memoryStorage.  
- Impact: Memory spike on large raw phone photos.  
- Type: perf / bad  
- Status: [x] done — cap `3MB`

### Medium (BE)

**BE-09 — Folio endpoint wide graph** (`getStayFolio`) — all sessions/items/charges including voids for mapping.  
- Status: [x] done — slim `select`s; skip CLOSED sessions; keep voided charges/payments for UI strikethrough  
**BE-10 — Availability** reloads rooms + conflicts when dates change.  
- Status: [x] done — date-overlap filter in SQL for nested stays  
**BE-11 — Many `findMany` without `take`** across billing/inventory/stations (pattern risk when tables grow).  
- Status: [x] done (hot paths) — bill queue `take:100`, live tables `150`, dispatcher `200`, chef report `2000`, inventory balances `2000`  
**BE-12 — Sync upload buffer up to 15MB** (`sync.service.ts`).  
- Status: [x] done — cap **5MB** (aligned with `/files`)  

### Already good (BE)

- PIN login tenant-scoped + `take: 64` (bounded, still costly)
- `listStays` has `take: 300`
- Summary rooms query uses slim `select: { id, status }`
- Range handovers capped `take: 50`
- Sessions in stay include already slim (`select id/status/version`)

### Dead / unused / bad (BE)

| Item | Where | Notes |
|------|--------|------|
| Fat include reused for list+KPI | `STAY_SUMMARY_INCLUDE` | Bad reuse — not dead, wrong tool for lists |
| Unbounded PIN uniqueness | staff-coverage / super-admin | Bad |
| Duplicate verifyPinUnique logic | two services | Duplicated bad pattern |
| Scripts under `scripts/` (receptionist debug) | local only | Not production dead code; fine if not shipped |

---

## Top 10 — fix order

1. Slim stay list/summary DTOs (`STAY_SUMMARY_INCLUDE` misuse) — **BE-01–04**
2. Tab-gate Front Desk queries — **FE-01**
3. Indexed PIN lookup (stop bcrypt loops) — **BE-05–06**
4. Wire WaiterNav / cash / waiter-app / butchery to `useRealtimePollMs` — **FE-03–07**
5. Shared image compress + single upload — **FE-09–10**
6. Soften reconnect invalidation — **FE-12**
7. Slim floor table `select` — **BE-07**
8. Split Front Desk folio/payment chunks — **FE-02**
9. Lazy HotelReports — **FE-13**
10. Raise `keepUnusedDataFor` for Floor/Rooms — **FE-11**

---

## First three — deep dive (cause / solution / code)

### 1) Slim stay list & summary DTOs (BE-01–04)

**Cause:** One Prisma include (`STAY_SUMMARY_INCLUDE`) was built for “stay with full folio math.” It is reused for **every list and KPI** call. So Front Desk “show me who’s in house” downloads every charge line and every payment for every stay — then the UI mostly shows name, room, balance.

**Solution:**
- Add `STAY_LIST_INCLUDE` (room scalars + charge/payment **amounts only**, or SQL aggregates).
- Keep fat include only for `getStayFolio` / single-stay mutations.
- Cap `listInHouseStays` (`take: 200`).
- For `getSummary`, compute balances with aggregates / slim selects; bound all-time cash query by date or use `aggregate`.

**Where:**
| Piece | Path |
|-------|------|
| Fat include | `fanaye-resturant-backend/src/rooms/rooms.service.ts:43–62` |
| In-house list | same file `:401–417` (`listInHouseStays`) |
| Filtered list / history | same file `:420–495` (`listStays`) |
| KPI summary | same file `:1592–1677` (`getSummary`) |
| Totals helper | same file `computeFolioTotals` ~`:2735` |
| FE consumer | `fanaye-resturant/src/domains/rooms/ui/FrontDeskBoard.tsx:1701–1716` |

---

### 2) Tab-gate Front Desk queries (FE-01)

**Cause:** React Query/RTK hooks run on mount with **no `skip`**. Opening Rooms board still requests HISTORY (up to 300 fat stays) and every other status list even if the user never opens that tab.

**Solution:**
- Move `tab` state above queries.
- `skip: tab !== "history"` for HISTORY.
- Optionally skip IN_HOUSE / RESERVED when not on those tabs **and** not needed for checkout/folio actions (careful: room-card checkout may need in-house rows).
- Keep `useHotelRoomsQuery` + light summary for the room board KPIs.

**Where:**
| Piece | Path |
|-------|------|
| All queries always on | `FrontDeskBoard.tsx:1701–1716` |
| Tab state (currently **after** queries) | `FrontDeskBoard.tsx:1722` |
| History UI | same file history tab section |
| Lazy page entry (already good) | `LazyFrontDeskBoard.tsx` |

---

### 3) Indexed PIN lookup (BE-05–06)

**Cause:** PINs are stored as bcrypt hashes of the password/PIN. Login cannot query by PIN directly, so the server loads up to 64 staff and runs `bcrypt.compare` **one-by-one**. Staff create/edit uniqueness does the same for **every** active member with **no `take`**.

**Solution:**
- Store a fast lookup key per user (e.g. HMAC-SHA256 of PIN with server pepper), indexed, scoped by tenant.
- Login: `findMany({ where: { pinLookup: hmac(pin) } })` then bcrypt-verify only candidates (usually 0–1).
- Uniqueness: query by lookup key instead of full-table bcrypt scan.
- Migration: backfill lookup keys for existing credentials on next PIN set / login.

**Where:**
| Piece | Path |
|-------|------|
| PIN login loop | `fanaye-resturant-backend/src/identity/identity-context.service.ts:456–560` (`findUserByPin`) |
| Compare loop | same file `:540–543` |
| Uniqueness (floor/staff) | `floor/staff-coverage.service.ts:2303–2340` |
| Uniqueness (super-admin) | `super-admin/super-admin.service.ts:3196–3220` |
| Credential model | `prisma/schema.prisma` (`UserCredential` / `user_credentials`) |

---

## How we’ll fix

Work top-10 in order. Check off `Status: [ ]` → `[x]` in this file when each item ships. Discuss each slice before coding if needed.

**Done (1–10):** top-10 complete — lazy HotelReports · RTK cache Floor/Rooms 120s (global 60s).
