# 8. API Specification — GatePass Backend

> The authoritative contract between client and server. Implement exactly as written so client and backend can be built in parallel. JSON shown is the body; types use TS-ish notation. Build this as OpenAPI 3.1 as well (`/docs`).

## 8.1 Conventions
- **Base:** `{BASE_URL}` e.g. `https://api.<domain>/`. All paths below are relative.
- **Content type:** `application/json; charset=utf-8`.
- **Auth:** `Authorization: Bearer <access_jwt>` on all except `otp/send`, `user/login`, `onboarding`, `home/*` and `event*` (public reads).
- **Required headers:** `platform: android|ios`, `app-version: <semver>`, `accept-language: en`.
- **Money:** integer **paise** everywhere (`*_paise`). Dates: ISO-8601 UTC strings.
- **IDs:** UUID v4 strings.
- **Pagination:** query `?page=1&limit=20`; response `{ "items": [...], "page": 1, "limit": 20, "total": 134 }`.
- **Idempotency:** POSTs that create money/side-effects accept `Idempotency-Key: <uuid>` header; the server dedupes for 24h.

## 8.2 Standard response envelopes

Success (non-paginated):
```json
{ "success": true, "data": { /* resource */ } }
```
Error (all 4xx/5xx):
```json
{ "success": false, "error": { "code": "VALIDATION_ERROR", "message": "Human readable", "fields": { "phone": "Invalid phone number" } } }
```
Error `code` enum: `VALIDATION_ERROR, UNAUTHENTICATED, FORBIDDEN, NOT_FOUND, CONFLICT, RATE_LIMITED, PAYMENT_FAILED, SOLD_OUT, HOLD_EXPIRED, SERVER_ERROR`.

HTTP status mapping: 200 ok · 201 created · 400 validation · 401 unauth · 403 forbidden · 404 not found · 409 conflict/sold-out · 422 business-rule · 429 rate-limited · 500 server.

## 8.3 Auth

### POST `api/otp/send`
Rate limit: ≤3 per phone per 10 min and ≤`OTP_PER_IP_PER_10MIN` (default 60) per IP per 10 min → else 429. Global limits count signed-in callers **per account** (60 writes / 300 reads a minute) and anonymous callers per IP (300 / 1,200), so a venue or a mobile carrier sharing one IP isn't throttled together. Gate scan/sync are limited per scanner account only (600 / 120 a minute).
Request:
```json
{ "phone": "9876543210", "countryCode": "+91" }
```
Response 200:
```json
{ "success": true, "data": { "otpSent": true, "resendAfterSec": 30, "channel": "sms" } }
```
Validation: `phone` = 10 digits (IN) → else 400 `VALIDATION_ERROR`.
Server: generate 6-digit code, store `hash(code)` in Redis key `otp:{phone}` TTL 300s with `attempts:0`.

### POST `api/user/login`
Request:
```json
{ "phone": "9876543210", "countryCode": "+91", "otp": "123456", "deviceToken": "fcm-token-or-null" }
```
Response 200:
```json
{ "success": true, "data": {
  "accessToken": "jwt...", "refreshToken": "jwt...", "expiresInSec": 900,
  "isNewUser": true,
  "user": { "id": "uuid", "phone": "9876543210", "name": null, "email": null, "dob": null, "gender": null, "cityId": null, "acceptedTerms": false }
} }
```
Errors: wrong/expired code → 401 `UNAUTHENTICATED` `{ "attemptsLeft": 4 }`; >5 attempts → 429.
Server: on success create user if absent, register `deviceToken`, issue JWT (`sub=userId`, `exp=900s`) + refresh (30d, store hash row, rotating).

### POST `api/auth/refresh`
Request `{ "refreshToken": "jwt..." }` → Response same shape as login `data` minus `user`; old refresh revoked (rotation). Reuse of a revoked refresh → 401 + revoke all sessions.

### POST `api/user/logout`  (auth)
No body. Revokes current refresh. Response `{ "success": true, "data": { "loggedOut": true } }`.

## 8.4 User

### GET `api/user`  (auth)
Response `data`: the `user` object (see login).

### PUT `api/user`  (auth)
Request (any subset):
```json
{ "name": "Asha R", "email": "a@x.com", "dob": "2000-05-14", "gender": "female", "cityId": "uuid", "acceptedTerms": true, "termsVersion": "1.0" }
```
Validation: `dob` ⇒ age ≥ 13; `email` RFC basic. Response: updated `user`.

### DELETE `api/user`  (auth)
Soft-deletes account, revokes sessions, schedules PII purge. Response `{ "success": true, "data": { "deleted": true } }`.

## 8.5 Discovery (public)

### GET `api/city/cities?q=`
`data.items[]`: `{ "id": "uuid", "name": "Pune", "state": "MH", "iconUrl": "https://...", "isActive": true }`.

### GET `api/home/highlights?cityId=uuid`
```json
{ "success": true, "data": {
  "banners": [ { "id": "uuid", "imageUrl": "https://...", "eventSlug": "neon-nights", "title": "Neon Nights" } ],
  "sections": [
    { "key": "trending", "title": "Trending now", "events": [ /* EventCard[] */ ] },
    { "key": "comedy", "title": "Comedy", "events": [ /* ... */ ] }
  ],
  "categories": [ { "key": "music", "label": "Music", "iconUrl": "https://..." } ]
} }
```
**EventCard** shape (used in lists):
```json
{ "id": "uuid", "slug": "neon-nights", "title": "Neon Nights", "cardImageUrl": "https://...",
  "venueName": "Riverside Grounds", "cityName": "Pune", "startDate": "2025-07-01T18:00:00Z",
  "priceFromPaise": 79900, "genre": "Music", "status": "live" }
```

### GET `api/events?cityId=&category=&page=&limit=`
Paginated list of **EventCard**.

### GET `api/events/search?q=&cityId=`
`data.items[]`: EventCard (title match). Debounced client-side.

### GET `api/event?slug=neon-nights`
Full **EventDetail**:
```json
{ "success": true, "data": {
  "id": "uuid", "slug": "neon-nights", "title": "Neon Nights",
  "description": "<plain or limited-html>", "status": "live",
  "cardImageUrl": "https://...", "bannerUrl": "https://...", "videoUrl": null,
  "gallery": ["https://..."],
  "genre": "Music", "language": "English",
  "city": { "id": "uuid", "name": "Pune" },
  "venue": { "id": "uuid", "name": "Riverside Grounds", "address": "...", "lat": 18.5, "lng": 73.8, "directionsUrl": "https://maps..." },
  "startDate": "2025-07-01T18:00:00Z", "endDate": "2025-07-01T23:30:00Z",
  "priceFromPaise": 79900, "hasSeatMap": false,
  "maxPerUser": 6, "maxSeatsPerBooking": 6,
  "terms": "...", "faqs": [ { "q": "...", "a": "..." } ],
  "tiers": [ { "id": "uuid", "name": "General", "type": "ga", "pricePaise": 79900, "remaining": 220, "minQty": 1, "entryPerTicket": 1 } ]
} }
```

## 8.6 Booking + Payment (auth)

### POST `api/payment/book-ticket`
Header: `Idempotency-Key` recommended.
Request (MVP, GA):
```json
{ "eventId": "uuid", "eventDateId": "uuid|null", "items": [ { "tierId": "uuid", "qty": 2 } ] }
```
Server MUST: validate event live; re-read tier price + remaining; enforce `minQty` and stock (no per-person limit since v0.17, docs/09 #17); compute `base = Σ pricePaise*qty`, `fee`, `tax`, `total`; create `pending` booking; create gateway order.
Response 200:
```json
{ "success": true, "data": {
  "bookingId": "uuid", "bookingCode": "EVT-8F3K",
  "basePaise": 159800, "feePaise": 5000, "taxPaise": 2970, "totalPaise": 167770,
  "orderRef": "gw_order_xxx", "gateway": "razorpay", "gatewayToken": "opaque-for-sdk",
  "expiresAt": "2025-07-01T12:20:00Z"
} }
```
Errors: `SOLD_OUT` 409 ("Only N left"). There is no per-person limit (v0.17).
**Never** read price/fee/total from the request.

### POST `api/payment/process-order`
Request:
```json
{ "bookingId": "uuid", "orderRef": "gw_order_xxx", "gatewayPayload": { /* sdk result, opaque */ } }
```
Server MUST: verify the payment with the gateway (server-to-server or trust only the signed webhook); be **idempotent** on gateway `txn_id`; on success mark booking `confirmed`, decrement stock atomically, issue tickets with server-generated `qrToken`.
Response 200:
```json
{ "success": true, "data": {
  "bookingStatus": "confirmed",
  "tickets": [ { "id": "uuid", "qrToken": "opaque", "tierName": "General", "entryTotal": 1 } ],
  "invoiceUrl": "https://cdn/.../invoice.pdf"
} }
```
Errors: verification fail → 402/422 `PAYMENT_FAILED`; unknown booking → 404.
Webhook (gateway → server): `POST api/payment/webhook` (no client auth; verify gateway signature) is the source of truth; `process-order` only reflects state.

## 8.7 Tickets (auth)

### GET `api/ticket/my-tickets?scope=upcoming|history&page=`
`data.items[]`:
```json
{ "id": "uuid", "eventTitle": "Neon Nights", "venueName": "Riverside Grounds",
  "startDate": "2025-07-01T18:00:00Z", "qrToken": "opaque", "status": "active",
  "quantity": 2, "entryUsed": 0, "entryTotal": 2, "invoiceUrl": "https://..." }
```

### GET `api/ticket/{id}` (auth, owner-only)
Full ticket; 403 if not owner (object-level authz is mandatory).

## 8.8 Phase-2 endpoints (contract stubs to design now)
`api/booking/venues`, `api/booking/dates-times`, `api/booking/tickets`, `api/booking/seat-map`, `POST api/booking/seat-reserve` (`{seatIds,eventDateId}` → `{holdToken, expiresAt}`), `DELETE api/booking/seat-reserve` (release), `api/promocodes` + `POST api/promocodes/private`, `api/commissions/customer`, `api/vouchers/me`, `POST api/ticket/split` (`{ticketId, phones[], count}` → `{splitLink}`), `POST api/ticket/claim-back`, `GET api/ticket/shared-ticket`, `api/notifications` + `POST /mark-as-read`, `api/approval-requests`. Keep envelopes and money/paise conventions identical.

## 8.9 Security requirements (enforced server-side)
- Object-level authz on every `ticket/booking/voucher/user` resource.
- Price/stock/limits recomputed server-side at `book-ticket`; client values ignored.
- `process-order` idempotent on gateway `txn_id`; webhook signature verified.
- OTP throttling + attempt caps; JWT short-lived + rotating refresh with reuse detection.
- QR = opaque or HMAC-signed `ticketId|eventDateId|nonce`, single-use per entry; validated server-side at scan (seller app, Phase 3).
- Rate-limit all mutating endpoints; log auth + payment anomalies.

## 8.10 As built (v0.2) — changes and additions
Implemented in `backend/`; Swagger at `/docs` (dev). Everything above still applies unless noted.

**Auth**
- `POST api/otp/send` → codes are random 6 digits, stored as an HMAC in Redis (5 min), 30 s resend cooldown (`429` with `resendAfterSec`), ≤3/phone and ≤10/IP per 10 min. Only `+91` numbers starting 6–9.
- `POST api/user/login` → 5 attempts per code (attempt counted before comparison), then `429`. `user` now includes `role`.
- `POST api/auth/refresh` `{refreshToken}` → `{accessToken, refreshToken, expiresInSec}`. Refresh tokens are opaque `<id>.<secret>` (not JWTs), rotated on every use; replaying a used token → `401` and **all** the user's sessions are revoked.
- `POST api/user/logout` body `{refreshToken?}` → revokes that session (or all sessions if omitted).
- Access JWTs: HS256, `iss=gatepass-api`, `aud=gatepass-app`, `typ=access`, 15 min; the guard also rejects deleted accounts immediately.
- `PUT api/user`: `name` 2–80 chars, valid `email`, `dob` real date with age ≥ 13, `gender ∈ female|male|other|prefer_not`, `cityId` must exist.

**Booking + payment**
- `POST api/payment/book-ticket`: GA events take `{tierId, qty}` items; seated events take `{sectionId,row,col}` / standing `{sectionId,qty}` items (see §8.16). Stock is reserved for `BOOKING_HOLD_SECONDS` (default 600) and returned automatically when the hold lapses. `promoCode` → `400` (not offered yet). `Idempotency-Key` replays the same pending quote. No per-person limit (v0.17); stock is the only cap. ≤20 checkouts/min per user. Response adds `currency`; `gateway` is `razorpay` or `mock` (dev); `gatewayToken` is the public Razorpay key id. Booking codes look like `GP-7KQ2M9XA`.
- `POST api/payment/process-order` `gatewayPayload` for Razorpay = the SDK success object `{razorpay_payment_id, razorpay_order_id, razorpay_signature}`. The server checks the signature, then fetches the payment and requires `captured` (captures `authorized` payments), the exact amount, INR and the same order. Failure → `422 PAYMENT_FAILED` and the booking is failed/stock released. If the hold had lapsed and the stock is gone the payment is refunded (`422`, booking `refunded`). Response tickets add `tierName, seatLabel, quantity, eventTitle, venueName, startDate, status`; `invoiceUrl` is a signed link.
- `POST api/payment/cancel` `{bookingId}` → releases a pending booking (user left checkout).
- `POST api/payment/webhook` (Razorpay → server): `X-Razorpay-Signature` HMAC over the raw body; `payment.captured` / `order.paid` confirm the booking; deduplicated by `X-Razorpay-Event-Id`. Configure this URL in the Razorpay dashboard.

**Tickets, invoices, QR**
- `GET api/ticket/my-tickets?scope=upcoming|history&page&limit` is paginated in SQL; an event is "upcoming" until it ends. Items add `bookingId, bookingCode, paidPaise (booking total; null on tickets received from a friend), eventId, tierName, seatLabel ("Stalls · Row D Seat 4 · Gate 1"), invoiceUrl`.
- `qrToken`: superseded by the Ed25519 `GP2` format — see §8.11.
- `GET api/invoices/<bookingId>.pdf?exp&sig` → tax invoice PDF. Links are HMAC-signed (`URL_SIGNING_SECRET`) and valid 7 days; they are re-issued with every ticket list.

**Gate check-in (staff, organiser, admin)** — used by GatePass Organiser (docs/12) and the `/gate` PWA. Staff and admins can work any live event; organisers only their own (`GET api/gate/events` lists only theirs, and the other gate calls return 403 for anyone else's event).
- Web scanner at `/gate` (camera via BarcodeDetector on Chrome/Android, or manual entry).
- `GET api/gate/events` · `GET api/gate/events/{id}/stats` → `{entriesTotal, entriesUsed}`.
- `POST api/gate/scan` `{qrToken, eventId, entries?}` → `{result: admitted|already_used|wrong_event|invalid|not_active, message, ticket}`. Entry counting is a single atomic `UPDATE … WHERE entriesUsed + n <= entriesTotal`, so concurrent scans can't double-admit. Every scan is written to `check_ins`.

**Discovery & lists**
- `cityId` accepts a city uuid **or** an exact name (case-insensitive); unknown city → empty list.
- Paginated (`page`, `limit` ≤ 50, `{items,page,limit,total}`): cities, events, search (title/venue/genre), tickets, vouchers, notifications. Phase-2 vouchers/notifications return empty pages until built.

**Ops & security**
- `GET /health` (no `api/` prefix) → `{status, db, cache, version}`; `503` when a dependency is down.
- Helmet headers; CORS only for `CORS_ORIGINS`; JSON body ≤ 100 kB; unknown body fields are stripped (never trusted); global per-IP limits (60 writes / 300 reads per minute) shared via Redis.
- The server refuses to start in production with missing/weak secrets, `SMS_PROVIDER=console`, `PAYMENT_GATEWAY=mock`, `DEV_OTP`, missing Redis, or Razorpay test keys (unless `ALLOW_TEST_PAYMENTS=true` for staging).

## 8.11 As built (v0.3) — QR, offline entry, sharing, notifications, exports
**QR tokens (replaces the HMAC format in §8.10):** `GP2.<ticketId>.<eventId>.<nonce>.<sig>` — ids as 22-char base64url, 96-bit random nonce, `sig` = Ed25519 over the first four parts with `TICKET_SIGNING_KEY`. Unique per issue (unique DB index) and re-issued whenever units leave the ticket. Gates verify offline with the public key only.

**Gate (staff, organiser for own events, admin)**
- `GET api/gate/events/{id}/manifest` → `{eventId, title, generatedAt, publicKey (raw Ed25519, base64url), tickets:[{id, h: sha256(qrToken), used, total, status, label}]}` — hashes only, never raw tokens.
- `POST api/gate/sync` `{eventId, deviceId, scans:[{localId, qrToken, entries, scannedAt}]}` (≤500) → `{results:[{localId, result, message, conflict?, duplicate?}]}`. Each scan is re-applied atomically; `(deviceId, localId)` is unique so re-sending is a no-op; `conflict: true` = admitted offline but the server can't honour it (used elsewhere).
- Scan results add messages for passed-on tickets ("These tickets were passed on…") and stale QRs.

**Sharing (split / transfer)**
- `POST api/ticket/split` `{ticketId, quantity, phone?}` → transfer view + `{code, shareUrl, delivered, ticket}`. Units leave the sender's ticket immediately and the sender's QR is re-issued. With `phone`: delivered at once if that number has an account, otherwise auto-claimed when they next load their tickets. Without `phone`: a share link `…/t/<code>` (12-char code, derived per transfer; only its hash is stored). Rules: only unused units; no limit on how many times a ticket is shared and received tickets can be passed on again (defaults). Organisers can restrict per event with `allowTransfers`, `maxTransfersPerTicket` (null = unlimited) and `allowResplit`; not after the event ends.
- `POST api/ticket/claim` `{code}` → `{ticket}` (one claimer; the sender can't claim their own link).
- `POST api/ticket/claim-back` `{transferId}` → units return to the sender while unclaimed; `409` once accepted.
- `GET api/ticket/transfers?direction=sent|received&page` (paginated; pending link shares include `shareUrl`).
- `GET api/ticket/shared-ticket?code=` (public) → preview `{status, quantity, fromName, eventTitle, venueName, startDate, tierName, seatLabel}`.
- `GET /t/<code>` → landing page that opens `gatepass://claim?code=…`.
- Ticket views add `transferableUnits`, `receivedFrom`; received tickets have no `invoiceUrl`; fully shared tickets (`status: transferred`) leave "My tickets".

**Notifications** — `GET api/notifications` (paginated + `unread`), `GET api/notifications/unread-count`, `POST api/notifications/mark-as-read {ids?}`. Types: `booking`, `ticket_received`, `transfer_claimed`.

**Excel exports**
- `POST api/ticket/export-link` → `{url}` signed for 10 min → `GET api/exports/me/<userId>.xlsx` with sheets *Purchases, My tickets, Shared, Received*.
- `GET api/admin/events/{id}/export.xlsx` (admin role) → *Summary, Attendees (holder, phone, entries), Sales, Transfers, Check-ins (incl. offline/device)*.

## 8.12 As built (v0.4) — event page parity (legacy B1)
- Every event card and detail has `badge: {key, label, isBookable, opensAt, closesAt, note}` — keys `open, filling_fast (≤10% stock), opening_soon (before opensAt), sold_out, sale_ended (after closesAt), live_now, rescheduled, postponed, cancelled, finished, draft`. `book-ticket` refuses non-bookable events with a specific message. Lists include `live`, `postponed` and `rescheduled` events.
- `GET api/event?slug=` adds `highlights, guide[{label,value}] (incl. age/duration/language), prohibited, tags, ageLimit, durationMinutes, schedule[{time,title,subtitle?}] (the evening's running order, shown as "The programme"; organisers set it with `PUT api/organiser/events/:id {schedule}`, ≤20 items), videoUrl, venue.layoutImageUrl, venue.directionsUrl, organizer, viewCount (incremented per view), artists[{slug,name,imageUrl,isHeadliner,…}], sponsors[{tier,tierLabel,name,logoUrl,link}] (Title → Presented by → Powered by → Co-Powered by → Associate → Partner), otherEvents (same city), shareUrl (…/e/<slug>), notifyMe` (when a Bearer token is sent).
- `POST api/event/{id}/notify-me {on}` (auth) — a job notifies watchers (`event_on_sale`) once sales open.
- `GET api/artists?q=&page=`, `GET api/artists/{slug|id}` → profile + `upcomingEvents`, `pastEvents`. Search also matches artist names.
- `GET /e/<slug>` → web landing page that opens `gatepass://event/<slug>`.

## 8.13 As built (v0.5) — pricing parity (legacy B2)
- **Tiers** (`GET api/event`) add `category, description, pricePaise` (live phase price), `strikePricePaise, phaseName, phaseEndsAt, nextPhase, offer{type,label,…}, maxPerUser`; inactive tiers are hidden.
- **Offers**: `bxgy` (buy N get M free) and `bulk_discount` (percentage / fixed per ticket / fixed total from a minimum quantity), with optional windows.
- **Limits**: none per person since v0.17 (docs/09 #17). `maxPerUser` / `maxSeatsPerBooking` are sent as 10000 for events and null for ticket types so older apps don't cap.
- `POST api/payment/quote` (auth) — same body as `book-ticket` plus `promoCode?, useCoins?, billingState?` → price preview, nothing held: `basePaise, offerDiscountPaise, promoDiscountPaise, discountPaise, feePaise, gst{type: cgst_sgst|igst, ratePct, cgstPaise, sgstPaise, igstPaise, included}, taxPaise, totalPaise, coinsPaise, payablePaise, promoCode, coinBalancePaise, lines[]`.
- `POST api/payment/book-ticket` accepts the same options and returns the same breakdown + `bookingStatus`. The gateway is charged `payablePaise` (total − coins). When `payablePaise` is 0 (free tickets or fully paid with coins) the booking is confirmed immediately (`gateway: "none"`, `bookingStatus: "confirmed"`); `process-order` then just returns the tickets.
- **Fees & GST**: per-event `feeType` (`percentage` | `fixed_per_ticket`) and `feeValue`, else global `FEE_TYPE`/`FEE_PCT`. GST (`GST_PCT`) is charged on the booking fee (`GST_ON=fee`, legacy behaviour) or on tickets + fee (`fee_and_tickets`); `GST_INCLUDED` treats the fee as GST-inclusive. Billing state (request `billingState`, else profile `state`) equal to the organiser's state (`events.organizerState`, else `ORGANIZER_STATE`) → CGST + SGST, otherwise IGST. Invoices show the split and place of supply.
- **Promo codes**: `GET api/promocodes?eventId=` lists public, live, still-available codes (`summary` e.g. "50% off up to ₹200 on orders above ₹500"). Codes can be global or per event, scoped to tiers, percentage (with cap) or fixed, with min order, min tickets, total and per-user limits and a validity window. A pending booking holds the use; payment failure / expiry releases it. Admin: `POST api/admin/promocodes`.
- **Coins wallet** (1 coin = ₹1): `GET api/wallet` → `{balancePaise, items}`. Coins spent at checkout are returned if payment fails or the hold expires. Optional cashback `COINS_CASHBACK_PCT`. Admin: `POST api/admin/wallet/grant {phone, amountPaise, note}`.

## 8.14 As built (v0.6) — profile, discovery, location, app config (legacy B3)
- `PUT api/user` adds address `house, street, locality, city, state (Indian state/UT list, GET api/meta/states), pincode (6 digits)`; `user` adds `memberId` (e.g. `GP7KQ2M9X`) and `address`. Profile `state` is the default GST billing state.
- `DELETE api/user {reason?}` — the reason is stored without any personal data.
- `GET api/city/top` (quick picks), `GET api/city/nearest?lat=&lng=` → nearest supported city within 120 km or `{city:null, message}` (no third-party geocoding).
- `GET api/events` filters: `category` and `language` (comma lists), `priceMin/priceMax` (paise), `day=today|tomorrow|weekend|YYYY-MM-DD` (IST), `sort=date|popular|price`. `GET api/events/filter-options` → categories, languages, price ranges, days.
- `GET api/home/explore` → `topShows, artists, categories[{key,label,totalEvents}]`; `GET api/search?q=` → `{events, artists}`.
- `GET api/app-config?platform=&version=` → `{latestVersion, minVersion, storeUrl, update: force|optional|none, updateMessage, maintenance{on,message}}` (env `APP_*`, `MAINTENANCE_*`).
- Tickets add `eventSlug` ("Buy more"), `notes` (event `ticketNotes`), `mapLink`, `terms`; `my-tickets?source=booked|received`.

## 8.15 As built (v0.7) — shows (venue/date/time) and season passes (legacy B4a)
- An event may have **sessions** (`event_sessions`: venue name/address/map link, label, `startsAt/endsAt`). Event detail adds `sessions[]` and `isMultiSession` (more than one session); each tier adds `sessionId` (ticket type for one show), `passType: single|season`, `validFrom/validTo` (`YYYY-MM-DD`, IST).
- `GET api/booking/sessions?eventId=` → `{venues:[{name,address,mapLink,dates:[{date,soldOut,slots:[{sessionId,label,startsAt,endsAt,soldOut}]}]}], seasonPasses:[{tierId,name,pricePaise,validFrom,validTo,remaining}]}`. The app shows venue → date → time (steps with one choice are skipped) and then only that show's ticket types.
- Booking a session tier checks the session is active and not over; the ticket takes the session's venue and start time. Tickets add `sessionId`, `passType`, `validFrom`, `validTo`.
- Gate: a session ticket is accepted only on its show's IST day (`wrong_event`, "This ticket is for <date> at <venue>"). A season pass is accepted on any day in its window, up to `quantity` entries per day (row-locked; the offline manifest carries `date` and `season{from,to,perDay,usedToday,day}` and the PWA applies the same rules).

## 8.16 As built (v0.7) — seat map v2 and seat holds (legacy B4b)
- Seated booking is on by default (no longer behind `PHASE2`).
- `GET api/booking/seat-map?eventId=` → `{stage: top|bottom|none, sections:[{id, name, kind: seats|standing, pricePaise, color, description, gate, rows, cols, rowLabels[], gaps[] (aisle cells 'row-col'), accessible[], booked[], capacity, remaining}]}` in display order. Standing areas have `rows = cols = 0` and are sold by quantity up to `capacity`.
- Items: a seat is `{sectionId, row, col}`; a standing area is `{sectionId, qty}`. Aisle cells are rejected. Seat numbers skip aisles; ticket `seatLabel` is e.g. `Silver · Row G Seat 6 · Gate 2` or `Standing (back) · Standing · Gate 2` (one ticket per standing line, `quantity = qty`).
- `POST api/booking/seat-reserve {eventId, items}` (auth) → `{reservationToken, expiresAt, items[{sectionId, sectionName, standing, row, col, qty, seatKeys, label, unitPricePaise}], subtotalPaise}`. Holds for `SEAT_HOLD_SECONDS` (default 600) and replaces the caller's previous hold for the event. Taken seat / not enough standing places → `409 SOLD_OUT` (e.g. "Only 1 place left in Standing (back)"). ≤30 holds/min per user.
- `GET api/booking/seat-reserve/active?eventId=` → `{reservation: <same shape> | null}` (resume). `DELETE api/booking/seat-reserve/:token` → `{released}`.
- `POST api/payment/book-ticket {eventId, reservationToken}` (items optional) books exactly the held seats; the hold becomes the booking's (payment window `BOOKING_HOLD_SECONDS`). Expired, used or someone else's token → `409 HOLD_EXPIRED`. Booking without a token still works (seats claimed directly).
- Concurrency: seats are unique rows; standing places are numbered rows (`ga-N`) claimed under a lock on the area, so neither can oversell. Expired holds are swept with unpaid bookings.

## 8.17 As built (v0.7) — registration forms, request-to-book, bundles, surveys (legacy B4c)
- **Field schema** (forms and surveys): `{key, label, type: text|textarea|number|email|phone|select|radio|checkbox|date|time|file, required, placeholder, helperText, options[{label,value}], minLength, maxLength, pattern, patternMessage, defaultValue, conditional{dependsOnKey, equals}, allowedExtensions[], maxFileSize}`. A conditional field is shown (and checked) only when the controlling answer equals `equals`; hidden answers are dropped. A checkbox without options is a yes/no (e.g. consent). Dates `YYYY-MM-DD`, times `HH:mm`.
- `GET api/forms/fetch?eventId=&tierIds=a,b` → `{forms:[{id, title, description, version, scope: booking|attendee, ticketIds[], fields[]}]}`. `POST api/forms/upload` (auth, multipart `file`, ≤10 MB, pdf/jpg/jpeg/png/webp/heic/doc/docx, ≤30 per 10 min) → `{fileId, name, size}`; the answer to a `file` field is the `fileId` (must be the caller's upload; per-field extensions and size are checked at checkout). Files are kept under `UPLOAD_DIR`.
- `book-ticket` adds `formResponses: [{formId, version, attendee?, answers}]`. Every applicable form (active, attached to the event, and to one of the ticket types if `ticketIds` is set) must be answered — once per booking, or once per attendee (`attendee` 0…n-1 for the n tickets it covers). Missing/invalid answers → `400 VALIDATION_ERROR` with `fields` keyed `<formId>[.<attendee>][.<fieldKey>]`. Answers to an older form `version` → `409 CONFLICT` "This form was updated…". Answers are stored per booking.
- Organiser: `POST api/admin/forms`, `PUT api/admin/forms/:id` (bumps `version`), `GET api/admin/events/:id/form-responses` (paged; file answers become signed download links `GET api/forms/files/:id?exp&sig`).
- **Request-to-book** tiers (`requiresApproval`, `maxRequestsPerUser`): `POST api/approval-requests {eventId, tierId, quantity, formResponses?}` → request `pending_review` (answers validated now and reused at checkout). One open request per ticket type; at most `maxRequestsPerUser`. `GET api/approval-requests/my` (paged) → `{id, status: pending_review|approved|rejected|cancelled|booked, statusLabel, quantity, rejectionReason, ticketId, ticketName, pricePaise, free, bookingId, eventSnapshot{id, slug, title, venueName, cardImageUrl, startDate}}`. `DELETE api/approval-requests/:id` withdraws a pending request.
- Organiser: `GET api/admin/approval-requests?eventId&status`, `POST …/:id/approve` (a free ticket is issued at once → `booked`), `POST …/:id/reject {reason}`. The requester gets an inbox notification (`type: approval`). Booking a request-only tier needs an approved request covering the quantity (not already in a live checkout); paying marks it `booked`.
- **Bundles** (`passType: bundle`, `bundleNights`, null = every night): `GET api/booking/sessions` adds `bundles[{tierId, name, description, pricePaise, nights, remaining, minQty, maxPerUser, dates[{date, options[{sessionId, label, venueName, startsAt}]}]}]`. Book with `{tierId, qty, sessionIds[]}` — exactly `nights` shows, one per IST night. One ticket per night (`passType: bundle`, that show's venue and time; the gate's show-day rule applies). Event detail tiers add `requiresApproval`, `maxRequestsPerUser`, `bundleNights`.
- **Surveys**: `GET api/event-survey/form?eventId` (auth; ticket holders, once the event has started) → `{eventId, eventTitle, title, mode: form|redirect, submitted, form{fields}|null, postSubmit{successTitle, successMessage, ctaLabel, ctaUrl, redirectUrl, redirectDelaySeconds}}`. `POST api/event-survey/submit {eventId, answers}` → `{submitted, postSubmit}`; once per user (`409` after). Organiser: `PUT api/admin/events/:id/survey`, `GET api/admin/events/:id/survey-responses`.
- Tickets add `sessionId`, `passType`, `validFrom`, `validTo` and `surveyAvailable`.

## 8.18 As built (v0.8) — partner vouchers (legacy B5a)
- A **campaign** (`voucher_campaigns`) describes the benefit: `brandName, brandLogoUrl, accentColor, backgroundImageUrl, benefitType: percentage|flat|freebie, benefitValue, displayLabel, minOrderPaise, maxDiscountPaise, couponCode, redemptionInstructions, terms, validFrom, validUntil, canSplit`. With `eventId` set, every confirmed booking for that event earns a voucher of `unitsPerIssue` units ("complimentary").
- `GET api/vouchers/me/counts` → `{active, used, expired, unseen}`. `GET api/vouchers/me/list?tab=active|used|expired&page&limit` → paged vouchers `{id, voucherRef (GV-XXXXXXXX), campaignName, brandName, brandLogoUrl, accentColor, backgroundImageUrl, benefitType, benefitValue, displayLabel, minOrderValuePaise, maxDiscountAmountPaise, validFrom, validUntil, daysRemaining, status: ACTIVE|USED|EXPIRED|REVOKED|CANCELLED, quantity, usedUnits, sharedUnits, remainingCount, isMultiUnit, canSplit, canRedeem, allUnitsShared, complimentary, isSplitChild, isNew, issuedAt, redeemedAt}`.
- `GET api/vouchers/me/:id` adds `couponCode, redemptionInstructions, terms, termsVersion, receivedFrom, shares[{recipientMasked, recipientName, units, sharedAt}]` and, while active, a fresh `qrPayload` (`GV1.<id>.<exp>.<nonce>.<sig>`, Ed25519, valid 5 minutes — a new one on every open) with `qrExpiresAt`. Opening marks it seen.
- `POST api/vouchers/me/:id/share {mobile, displayName?, units}` → the updated voucher. Units move to a new voucher for that number (delivered on sign-up if they have no account; the recipient gets an inbox notification). Not to your own number; ≤10 shares per 10 minutes ("You are sharing too quickly…").
- `POST api/vouchers/redeem {code, units?}` (staff/admin): `code` is a voucher QR or reference. Expired QR → 400 "This QR has expired…"; used/expired/revoked → 409. The `/gate` scanner redeems voucher QRs online (they are not part of the offline list).
- Organiser: `POST api/admin/voucher-campaigns`, `POST api/admin/voucher-campaigns/:id/issue {phones[], quantity}` → `{issued, pendingSignup}`, `POST api/admin/vouchers/:id/revoke`.

## 8.19 As built (v0.8) — push notifications and device headers (legacy B5b)
- The app sends `device-id` (random per install) and `selected-city` (city id) on every request, next to `platform` and `app-version`.
- `POST api/user/device {token, platform: android|ios, deviceId?}` (auth) registers this install's FCM token (called on reaching Home and whenever the token rotates). A token belongs to one account: registering it from another account moves it. `DELETE api/user/device {token}` before signing out. Account deletion removes the user's tokens.
- Every inbox notification is also pushed: the `notifications` table is the outbox (`pushedAt`). A worker sends unsent notifications under an hour old to all the user's devices, at most once (rows are claimed with `FOR UPDATE SKIP LOCKED`, so several API instances can run it). Tokens FCM reports as unregistered are deleted.
- Push payload: `notification{title, body}`, Android channel `gatepass_default`, `data{type, notificationId, route, …notification data as strings}`. Notifications with an `eventId` also carry `eventSlug`.
- `route` (also on inbox items from `GET api/notifications`): `tickets` · `requests` · `vouchers` · `voucher/<id>` · `event/<slug>` · `notifications`. The app opens that screen on tap.
- Config: `FCM_SERVICE_ACCOUNT` (the Firebase service-account JSON, raw or base64) turns push on (`PUSH_DRIVER=fcm`); without it push is off and the inbox still works. `PUSH_INTERVAL_MS` (default 5000).

## 8.20 As built (v0.8) — attribution, web-only events, deep links (legacy B5c)
- `POST api/attribution/click {source?, medium?, campaign?, term?, content?, fbclid?, gclid?, ref?, landingUrl?, eventSlug?}` (no auth needed; signed-in callers are linked; `device-id` header stored; ≤30/min per IP) → `{recorded}`. The app sends it when a link with `utm_*`, `fbclid`, `gclid` or `ref` opens it.
- `book-ticket` accepts `attribution {source, medium, campaign, term, content, fbclid, gclid, ref}` (the app keeps the last touch for 7 days); stored on the booking (`bookings.attribution`). Unknown keys are dropped.
- `GET api/admin/events/:id/attribution` → `{rows:[{source ('(direct)' when none), medium, campaign, ref, clicks, bookings, tickets, revenuePaise}]}` for confirmed bookings.
- Events add `isWebOnly` and `externalUrl` (cards + detail). Web-only events can't be booked in the app (`400` "Tickets for this event are sold on the organiser's website."); the app opens `externalUrl` in an in-app web view.
- App links: `gatepass://event/<slug>` and `https://<api>/e/<slug>` (event), `gatepass://claim?code=` and `/t/<code>` (claim), `gatepass://tickets` (My tickets), `gatepass://explore?city=<id>&title=` (events in a city). Any other http(s) link that opens the app goes to the in-app web view.

## 8.21 As built (v0.8) — organiser tools (legacy B5d)
- New role `organiser` (`npm run user:role -- <phone> organiser`). Events have `organiserId`; organisers manage only their events, admins all. Event-scoped reports also open to the event's organiser: `GET api/admin/events/:id/export.xlsx`, `/attribution`, `/form-responses`, `/survey-responses`, `PUT …/survey`, and `api/admin/approval-requests?eventId=` (+ approve/reject). Organisers must pass `eventId` when listing requests.
- `GET api/organiser/events` (paged; mine, or all for admins) → `{id, slug, title, status, startDate, venueName, sold, capacity}`.
- `POST api/organiser/events {title, cityId, venueName, startDate, …}` → a **draft** (hidden from the public; slug from the title). Editable: `title, slug (drafts only), description, cityId, venueName, venueAddress, mapLink, startDate, endDate, opensAt, closesAt, genre, language, cardImageUrl, bannerUrl, maxPerUser, terms, ticketNotes, ageLimit, allowTransfers, isWebOnly, externalUrl`; admins can set `organiserPhone`. `PUT api/organiser/events/:id`, `GET api/organiser/events/:id` (with `tiers[]` incl. sold/reserved/remaining and `sessions[]`).
- `POST api/organiser/events/:id/status {status: live|draft|postponed|cancelled, note?}`. Publishing needs a date and an active ticket type (or a seat map / web-only link). A sold event can't go back to draft. Postponing or cancelling sends every ticket holder an inbox + push notice (`type: event_update`) with the note.
- Ticket types: `POST api/organiser/events/:id/tiers`, `PUT api/organiser/tiers/:id` (`name, pricePaise, quantity ≥ sold+held, category, description, minQty, maxPerUser, entryPerTicket, sessionId, passType, validFrom/validTo, bundleNights, requiresApproval, maxRequestsPerUser, sortOrder, isActive`). The event's "from" price follows the cheapest active type.
- Shows: `POST api/organiser/events/:id/sessions`, `PUT api/organiser/sessions/:id` (`venueName, venueAddress, mapLink, label, startsAt, endsAt, isActive`).
- `POST api/organiser/events/:id/issue {tierId, quantity, phone, name?, kind: comp|box_office, amountPaise?, paymentMode?: cash|upi|card, note?}` → `{bookingId, bookingCode, userId, totalPaise}`. Takes stock like a sale (`409 SOLD_OUT` when short), creates a confirmed booking (gateway `comp` / `box_office`, total 0 for comps), issues signed tickets to that number (an account is created if needed; they appear after sign-in) and notifies the holder.
- `GET api/organiser/events/:id/summary` → `{bookings, ticketsSold, revenuePaise, online{tickets, revenuePaise}, boxOffice{tickets, revenuePaise}, complimentary{tickets}, entries{used, total}, pendingApprovals, tiers[{id, name, quantity, sold, reserved, remaining}]}`.
- The web console at `/organiser` (same OTP sign-in) covers all of the above plus the approvals queue and the attendee report download.


## 8.22 As built (v0.11) — roles, event terms, comps, B2B (docs/14)
- **Multiple roles per account.** `users.extraRoles` (jsonb). `GET api/user` and the sign-in response return `role` (the highest) and `roles[]`. Guards accept any held role. `npm run user:role -- <phone> admin distributor`.
- **Event terms (admin).** `GET|PUT api/admin/events/:id/terms {commissionPct, boxOfficePct, b2bPct, compFree (null = no limit), compFeePaise}` → the terms plus `custom`. Organiser event views include `commercial` and `b2bEnabled`.
- **Comps.**
  - `GET api/organiser/events/:id/comps` → `{used, free, feePaise, left}`.
  - Past the allowance with no fee, `POST …/issue {kind: comp}` → `409 COMP_LIMIT`.
  - `POST api/organiser/events/:id/comp-requests {quantity, note?}` (one pending per event) and `GET …/comp-requests`.
  - Admin: `GET api/admin/comp-requests?status=pending|approved|rejected`, `POST api/admin/comp-requests/:id/approve|reject`. Approving adds the quantity to `compFree`.
- **Settlement.** `GET api/organiser/events/:id/settlement` (own events) and `GET api/admin/events/:id/settlement` → `{terms, online{tickets, revenuePaise, commissionPaise, bookingFeesPaise}, boxOffice{tickets, revenuePaise, commissionPaise}, comps{tickets, free, chargeable, feesPaise}, b2b{tickets, distributorOwesOrganiserPaise, commissionPaise}, gatepassEarningsPaise, gatepassPaysOrganiserPaise, organiserPaysGatepassPaise, netToOrganiserPaise}`.
- **Organiser B2B switches.** `PUT api/organiser/events/:id {b2bEnabled}`. Tiers take `b2bPricePaise` (≤ `pricePaise`, null = not offered) and `b2bQuota` (≥ `b2bSold`, null = no cap). Tier views add `b2bPricePaise, b2bQuota, b2bSold`.
- **Distributor** (`role: distributor`):
  - `GET|PUT api/distributor/profile {upiId, payeeName, holdMinutes 5–1440}`.
  - `GET api/distributor/events` → B2B-enabled live events with tiers `{tierId, name, listPricePaise, b2bRatePaise, available, defaultPricePaise, sellerPrices[]}`.
  - `PUT api/distributor/prices {tierId, resellerId?, pricePaise|null}`. Omitting `resellerId` sets the default; `null` clears the price.
  - `GET api/distributor/prices/history?tierId=` → `{items[{tierId, tierName, resellerId, oldPaise, newPaise, at}]}`.
  - Sellers:
    - `GET api/distributor/sellers`;
    - `POST api/distributor/sellers {phone, name?, trusted?}` (creates the account if needed and grants `reseller`);
    - `PUT api/distributor/sellers/:userId {name?, trusted?, active?}`.
  - Orders:
    - `GET api/distributor/orders?status=&eventId=&page=&limit=` (`{items,page,total}`; items include `seller`);
    - `POST api/distributor/orders/:id/confirm` (issues tickets, or marks a trusted seller's order paid; re-reserves stock if the order expired);
    - `POST api/distributor/orders/:id/cancel`.
  - `GET api/distributor/report` → per event: `{owedToOrganiserPaise, gatepassCommissionPaise, organiserKeepsPaise, collectedPaise, unpaidBySellersPaise, awaitingConfirmationPaise, marginPaise, sellers[]}`.
- **Seller** (`role: reseller`):
  - `GET api/reseller/events` → `{payTo{upiId, payeeName}, trusted, items[{…, tiers[{tierId, name, listPricePaise, yourPricePaise, available}]}]}`. The organiser's B2B rate is never shown to sellers.
  - `POST api/reseller/orders {tierId, quantity, recipients[{phone, name?, email?, qty, salePricePaise?}]}`. Recipient quantities must add up to `quantity`. Stock is held until `expiresAt`. Trusted sellers get the tickets issued immediately (`issued_unpaid`).
  - `GET api/reseller/orders?status=`, `POST api/reseller/orders/:id/utr {utr}`, `POST api/reseller/orders/:id/cancel` (only before marking paid).
  - The order view has `{id, code, status, quantity, unitPricePaise, totalPaise, listPricePaise, recipients, utr, expiresAt, issuedAt, paidAt, payTo{upiId, payeeName, upiUri}}`. `upiUri` is `upi://pay?pa=…&pn=…&am=…&cu=INR&tn=GatePass <code>`.
- **Tickets from B2B** are confirmed bookings with gateway `b2b`. Ticket views add `paidPaise`, `listPricePaise` and `soldBy` (seller name) for the "You saved" line.
- **Jobs.** The jobs tick also expires unpaid B2B orders and returns their stock.

## 8.23 As built (v0.12) — sharing to many, instant push, YouPI
- `POST api/ticket/share {ticketId, recipients[{phone?, quantity}] (1–50)}` → `{transfers[{…transfer view, code, shareUrl, delivered}], ticket}`.
  - One transaction: each recipient gets their own ticket and QR, and the sender's QR is re-issued once.
  - All-or-nothing on errors: too many tickets, a repeated number, your own number, the per-event share cap.
  - `POST api/ticket/split` is the one-recipient form (same response as before).
  - The `split` rate-limit bucket is 60 per minute.
- Pushes are sent the moment the writing transaction commits, so a shared ticket reaches the friend's phone within about a second. Previously they waited for the worker interval or the jobs tick.
- New error code `PAYMENT_PENDING` (HTTP 202): paid, waiting for the bank's confirmation (YouPI). Retry `process-order`; nothing is lost.
- YouPI: see docs/15 for the quote's `checkoutUrl`, `POST api/payment/youpi/webhook`, `GET /pay/done`, `POST api/reseller/orders/:id/pay`, `GET api/reseller/orders/:id`, and the order view's `autoConfirm` / `payTo.checkoutUrl`.

## 8.24 As built (v0.13) — WhatsApp ticket messages (docs/16)
- Tickets sent to a phone number queue a WhatsApp template message in the same transaction: shares (`split` / `share`), B2B orders, and comp or box-office tickets. Template `ticket_received` goes to people who have used GatePass, `ticket_waiting` to everyone else. Shares to links send nothing. Share transfer views add `whatsapp`.
- `GET api/ticket/open/:id` (auth) → ticket view of the share or booking a link points to (`403` other number, `404` taken back or passed on). `GET api/ticket/open/:id/preview` (public). `GET /r/:id` landing page → `gatepass://open/<id>`.
- Config: `WHATSAPP_PROVIDER=meta|log|none`, `WHATSAPP_TOKEN`, `WHATSAPP_PHONE_NUMBER_ID`, optional template names and language. The jobs tick also flushes WhatsApp.

## 8.25 As built (v0.14) — booking fee controls, Razorpay for B2B (docs/17)
Admin fee settings (`api/admin/settings/fees`); per-event `feePct` / `feePaidBy` / `b2bFee` (admin terms; the organiser can set `feePaidBy`); quotes with `feePaidBy`; absorbed fees and B2B seller fees in settlements and distributor books; B2B orders with `feePaise`, `gateway`, `razorpay`; `POST api/reseller/orders/:id/razorpay`; `POST api/payment/razorpay/b2b-webhook`. Full field list in docs/17.

## 8.26 As built (v0.15) — claim-first sharing, event teams, approvals

**Sharing waits for a one-tap claim.** `POST ticket/share` and `ticket/split` to a phone number no longer deliver straight into the recipient's tickets. The transfer stays `pending`; the recipient (app user now, or after signing up with that number) sees it in `GET ticket/transfers?direction=received` with `canClaim: true`, `fromName`, `venueName`, `tierName`, `eventId`, and no QR. The sender can claim back until then.
- `POST ticket/transfers/:id/claim` → `{ ticket }` (403 for any other number, 409 if taken back; repeat taps return the same ticket).
- `GET ticket/transfers/waiting` → `{ count }` (badge).
- `GET ticket/open/:id` (WhatsApp `/r/<id>`) → `{ kind: 'claim', transfer }` while waiting, else `{ kind: 'ticket', ticket }`.
- Notification / push type `ticket_waiting`, route `open/<transferId>`. Link shares are unchanged (the link carries the code; the app shows the claim card).

**Event teams.** `GET organiser/me` → `{ admin, organiser, staff, events, eventRoles: {organiser, eventAdmin, seller, scanner}, pendingChanges }`. `GET organiser/events` lists events the caller has a job on (admins: all) with `myRole` and `pendingChanges`; `GET organiser/events/:id` adds `myAccess` (`admin | manager | seller | scanner`). `GET|POST organiser/events/:id/members` `{ phone, role: event_admin|seller|scanner, name? }`, `DELETE organiser/events/:id/members/:memberId`. Sellers may `POST events/:id/issue` and `GET events/:id/comps`; scanners use `api/gate/*` for that event; `api/gate/events` lists the caller's events (staff/admin: all live).

**Approvals.** For non-admins on a published event, `PUT organiser/events/:id` applies switches at once and returns `pendingChange` for main details; `POST events/:id/status`, `POST events/:id/sessions`, `PUT sessions/:id` return `pendingChange`. `GET organiser/events/:id/changes`; admins: `GET organiser/changes?status=pending` (with `fields: [{label, from, to}]`), `POST organiser/changes/:id/approve|reject` `{ note? }`; requester or admin: `DELETE organiser/changes/:id` (withdraw). Creating events: admins and organiser accounts (drafts).

## 8.27 As built (v0.16) — event boost, load-test kit

**Event boost** (`backend/src/boost`). From 8 PM IST the night before each published event's day (and each extra show day), and the night before each ticket-sale opening (`opensAt`), the database moves to `BOOST_BIG_TIER` (default `db-custom-2-7680`, 2 vCPU) and Cloud Run keeps `BOOST_MIN_INSTANCES` (default 2) warm copies. It goes back to `BOOST_SMALL_TIER` 2 h after the event ends (3 h after sales open), unless another window starts within 16 h. The jobs tick checks every minute; a resize restarts the database (about a minute), so it waits 10 minutes between changes. Admins are notified of each change and of failures.
- `GET admin/boost` → `{ driver, mode: auto|on|off, until, size, desired: {size, reason, until}, current: {tier, minInstances, restarting, changedAt, lastError}, tiers, upcoming: [{start, end, reason: event_day|sale_opens, title}] }`.
- `PUT admin/boost` `{ mode: auto|on|off, hours?: 1–72 }`: Boost now / keep small for some hours, or back to automatic.
- `BOOST_DRIVER=gcp` uses the Cloud SQL Admin and Cloud Run Admin APIs with the service's own identity (needs `roles/cloudsql.editor`, `roles/run.developer` and `iam.serviceAccountUser` on itself; `deploy/gcp/setup.sh`). `none` only computes the schedule.

**Load-test kit** (`loadtest/README.md`). Test mode only (`TEST_MODE` or not production) and only with the `x-jobs-secret` header: `POST internal/loadtest/seed {users, scanners, rush}` (test event `loadtest-arena`, accounts 60000xxxxx / 60001xxxxx with tokens), `POST internal/loadtest/tickets {from, count}`, `POST internal/loadtest/boost {mode, hours}`, `POST internal/loadtest/boost-status`, `POST internal/loadtest/cleanup`.

**Push route** `open/<id>`: the app opens the ticket or, while waiting, the claim card.

## 8.28 As built (v0.17) — event tools for the Organiser app

Everything the web console did, for GatePass admins, organisers and **event admins** (checked per event with `eventAs(…, 'manage')`; sellers and scanners get 403):
- `POST organiser/media` (multipart `file`, JPEG/PNG/WebP ≤ 5 MB, bytes checked against the type, 60 an hour) → `{ id, url }`; `url` is public: `GET media/:id` (cached for a year). Put it in `cardImageUrl` / `bannerUrl`.
- `GET|POST organiser/events/:id/forms`, `PUT organiser/forms/:formId` (edits bump `version`) — registration forms `{ title, description, scope: booking|attendee, ticketIds?, fields: FormField[], isActive }`.
- `GET organiser/events/:id/form-responses?page&limit` → paged `{ id, formTitle, attendee, answers, labels, createdAt }` (file answers are signed links).
- `GET organiser/events/:id/survey` → `{ survey: {title, mode, fields, redirectUrl, isActive, …} | null, answered }`; set it up with `PUT admin/events/:id/survey`, answers at `GET admin/events/:id/survey-responses`.
- `GET|POST organiser/events/:id/promos`, `PUT organiser/promos/:promoId {isActive?, usageLimit?, endsAt?}` — `{ code (3–20 letters/numbers, unique), type: percentage|fixed, value, tierIds?, maxDiscountPaise?, minTickets?, usageLimit?, usageLimitPerUser?, startsAt?, endsAt?, isPublic? }`; the list adds `used`.
- Also open to event admins now: `admin/events/:id/attribution` (where buyers came from), `admin/events/:id/export.xlsx`, `admin/approval-requests?eventId=` (+ approve / reject).

**No per-person ticket limit (v0.17, docs/09 #17).** Booking, quotes, seat holds, ticket requests, shares, box-office/comp issuing and B2B orders accept up to 10,000 per order line (`MAX_ORDER_QTY`); stock is the real limit. `GET api/event` returns `maxPerUser: 10000` and `maxSeatsPerBooking: 10000`, and `maxPerUser: null` on ticket types. The organiser fields are accepted but ignored.

**Test server sign-in (docs/09 #18).** `TEST_PHONES=*` opens sign-in to any number with the shared `DEV_OTP`; accounts with the admin, organiser or distributor role get a personal code instead. `GET api/admin/test-code?phone=` (admins) → `{ phone, code, personal, canSignIn }`. `BOOTSTRAP_ROLES` adds roles on boot (`seller` = B2B seller of the first `BOOTSTRAP_ADMINS` number).

**Link pages.** `/t/<code>` (share link) and `/r/<id>` (tickets sent to a number) show the event with a blurred QR and one button that opens the app to claim (`gatepass://claim?code=…`, `gatepass://open/<id>`); no code to type. `POST api/ticket/share` adds `openUrl` (`<base>/r/<id>`) for each number, used by the app's "Tell Them" message.

## 8.29 As built (v0.18) — review fixes: security, races, speed

No new endpoints. Behaviour that changed:

**Sign-in.**
- Ten wrong codes for one number within an hour lock sign-in for that number until the hour ends (`429 RATE_LIMITED`, "Too many wrong codes. Try again in N minutes."), across however many codes were requested. Each code still allows 5 tries.
- Test server: personal codes (admins, organisers, distributors) are now derived from the server's `OTP_PEPPER` as well as the shared code and the number. Before, anyone who knew the shared code could work out anyone's personal code. **Personal codes change once when this is deployed**; look them up in the Organiser app (Events › Test Sign-in Codes) or the server log. Both deploy kits already carry `OTP_PEPPER` when the server moves.

**Gate.**
- `POST gate/scan` and `POST gate/sync`: a season pass's check-in is recorded in the same transaction that counts the day's entries (two gates scanning one pass at the same moment can no longer both admit past the limit), and the pass's QR and status are checked again under the lock.
- `POST gate/sync`: each scan is serialised on `(deviceId, localId)`, so a batch re-sent while the first upload is still running is answered `duplicate` instead of using entries twice or returning a false conflict.
- A season pass admits `quantity × entryPerTicket` people a day (was `quantity`); the manifest's `season.perDay` says the same.
- `GET gate/events/:id/manifest` now includes tickets whose status is `transferred`. Offline scanners then refuse a passed-on ticket's old QR; before, they took it for a ticket bought after the list was downloaded and admitted it on its signature.

**Checkout.**
- A paid booking whose hold had lapsed re-acquires all of its stock or none of it (a savepoint): a partly re-acquired order that ends in a refund no longer leaves tickets or seats marked sold. A live hold that cannot be completed is released.
- Coins returned when a booking was cancelled or expired are taken again if that booking is paid after all. If the wallet no longer covers them the payment is refunded (`refund_pending` → `refunded`).
- Payment webhooks (`payment/webhook`, `payment/youpi/webhook`, `payment/razorpay/b2b-webhook`): the event id is forgotten again if handling throws, so the gateway's retry is processed instead of being answered `duplicate`.

**Organiser and B2B.**
- `POST organiser/events/:id/issue` (non-admins): the event must be `live` or `postponed` ("Publish the event before issuing tickets"), and `kind: box_office` with `amountPaise: 0` on a priced ticket type is refused (issue it as `comp`, which counts against the allowance).
- `DELETE organiser/changes/:changeId`: only the person who asked for the change, or an admin (was: anyone who manages the event).
- `PUT organiser/forms/:formId`: a form attached to no event can only be edited by an admin.
- Form and survey field `pattern`: only simple patterns are accepted ("pattern is too complex" otherwise): no look-arounds or back-references, no repeated group that contains a repeat or an alternation, at most three variable repeats. A pattern is matched only against answers up to 200 characters. Patterns saved earlier that do not pass are ignored rather than run.
- `POST reseller/orders/:id/utr`: a UPI reference already on another live order of the same distributor is refused.

**Public API.** `GET booking/sessions`, `GET booking/seat-map` and `GET forms/fetch` no longer return a draft event's shows, prices, seat map or form questions (404, or an empty list for forms).

**Account deletion** (`DELETE user`) also erases the person's form and request answers, uploaded documents (rows and files), survey answers, inbox, "notify me" reminders, event team jobs, and seller / distributor contact details. Bookings and tickets are kept as before.

**Internal.** `x-jobs-secret` is compared by digest (no length leak, no 500 on odd bytes). `GET event` runs its lookups in parallel and no longer waits for the view counter. Migration `HotPathIndexes` adds indexes for the booking and B2B sweepers, the push outbox, the inbox, event listings, form lookup and seat holds, and drops an unused index on `bookings.attribution`.

## 8.30 As built (v0.18) — owner's rules (docs/09 #20–#25)

- **B2B (#20).** `POST reseller/orders` always answers `status: awaiting_payment` with a hold; tickets are issued on payment. `POST distributor/sellers` and `PUT distributor/sellers/:userId` ignore `trusted`; `trusted` in seller views and in `GET reseller/events` is true only for the distributor's own seller account, whose orders are issued at once and are `paid` straight away (nothing to mark by hand). Test servers (`PAYMENT_GATEWAY=mock`, with no Razorpay or YouPI for B2B): the order view carries `testPay: true` and `POST reseller/orders/:id/test-pay` stands in for the payment: the order becomes `paid`, the tickets go out and the distributor gets "Payment received", exactly as after a Razorpay payment. With Razorpay (`RAZORPAY_B2B_*`) or YouPI set up, payment confirms itself and nobody confirms anything by hand; the UPI reference + distributor confirmation remains only as the fallback when neither exists on a live server.
- **Checkout (#21).** `POST payment/book-ticket` releases the caller's earlier pending booking for the same event (status `failed`, reason "Replaced by a newer checkout") before holding stock for the new one. An approved request-to-book buys once: paying a replaced order after another order for the same approval was paid is refunded.
- **Box office (#22).** `GET organiser/events/:id/settlement` and the admin one: `boxOffice` gains `commissionBasePaise`; `commissionPaise` is charged on it.
- **Publishing (#23).** `PUT organiser/events/:id` answers `publishRequestWithdrawn: true` when the edit took back a pending publish request (a draft's main details changed, by someone who is not an admin). The change shows as `withdrawn` with the note "Event edited after the request", and the requester gets an inbox notice.
- **Season pass (#24).** Buying, issuing (comp, box office, B2B) or approving a season-pass ticket type creates one ticket per day: `passType: season`, `validFrom = validTo =` that day, `seatLabel: "Day N of M"`, `startDate` that day at the event's start time, `entryTotal = quantity × entryPerTicket`. `payment/process-order` and `ticket/my-tickets` return them like any ticket (the purchase answer lists them in day order). Sharing, claiming and the gate treat each day as its own ticket. `organiser` ticket types: a season pass may span at most 60 days.
- **Refunds (#25).** New inbox notices: to the buyer "Sold out: your refund is on its way" / "Sold out: payment refunded" / "Payment refunded"; to admins "Refund failed, retrying" / "Refund to do by hand". `POST internal/jobs/tick` also reports `refunds` (how many went through on retry).
- **Test codes (docs/09 #18).** `GET admin/test-code` reports `personal: true` for any account with a role other than customer, or with a job on any event.

## 8.31 As built (v0.19) — Cashfree Payments (docs/17)

**Policy (owner): no refunds.** Money goes back only when it was taken and no ticket could be issued (sold out while paying, a late payment, a B2B order cancelled or closed while the seller paid), automatically through the gateway it was paid with. Everything a customer or seller sees says "payment returned" / "your money is being returned", never "refund"; internal names (`refund_pending`, `refunded`, `refund_due`, `retryRefunds`, the gateways' refund APIs) are unchanged.

A second card-and-UPI gateway beside Razorpay, chosen by settings only (`PAYMENT_GATEWAY=cashfree`). Razorpay, YouPI and mock behave as before. The server talks to Cashfree's PG REST API (`x-api-version: 2026-01-01`, `x-client-id` / `x-client-secret`) at `https://sandbox.cashfree.com/pg/` or `https://api.cashfree.com/pg/` (`CASHFREE_ENV`; `CASHFREE_API_BASE` overrides, for tests).

**Customer checkout.**
- `POST payment/book-ticket` with Cashfree: `gateway: "cashfree"`, `gatewayToken: "cashfree"`, `orderRef` = the Cashfree `order_id` (`<bookingCode>-<6 hex>`, e.g. `GP-7KQ2M9XA-3f9a1c`), plus `paymentSessionId` (for the app's SDK; not a secret) and `gatewayEnv: "sandbox" | "production"`. A replay with the same `Idempotency-Key` returns the same order with its session again. The Cashfree order is created in rupees (2 decimals, INR) with `customer_details {customer_id: user id without hyphens, customer_phone, customer_name?}`, `order_meta {return_url: <PUBLIC_BASE_URL>pay/done, notify_url: <PUBLIC_BASE_URL>api/payment/cashfree/webhook}` (the notify URL only when https) and `order_tags {kind: booking, bookingId}`.
- `POST payment/process-order` `gatewayPayload` for Cashfree = `{cashfree_order_id}` (optional and ignored: whatever order the app names, the booking's own order is checked). The server fetches `GET orders/{order_id}` and `GET orders/{order_id}/payments`: the order must be `PAID` for exactly `payablePaise` in INR with a `SUCCESS` payment (`422 "Amount mismatch"` otherwise). No payment yet, or one `PENDING` (also on an `EXPIRED` order, which Cashfree can still move to `PAID`): `202 PAYMENT_PENDING` (the booking stays pending; the webhook or the next call confirms it). Only failed attempts, or an `EXPIRED` / `TERMINATED` order with nothing in flight: `422 PAYMENT_FAILED`, booking failed and stock released. The Cashfree order is created with `order_expiry_time` = the booking's `expiresAt` (never earlier than now + 6 minutes: Cashfree's 5-minute minimum plus a minute of clock margin), ISO 8601 UTC. The booking's `txnId` is `<order_id>:<cf_payment_id>`.
- `POST payment/cashfree/webhook` (Cashfree → server). Signature: `x-webhook-signature` = Base64(HMAC-SHA256(`x-webhook-timestamp` + raw body, `CASHFREE_SECRET_KEY`)), compared in constant time; a bad or missing signature is `401`. Only `PAYMENT_SUCCESS_WEBHOOK` with `payment_status: SUCCESS` and INR confirms, by `data.order.order_id` and `data.order.order_amount`; other events are recorded and ignored. Deduplicated by event type + order id + `cf_payment_id` (a repeated or replayed delivery answers `{duplicate: true}`); forgotten again if handling throws. Unknown orders and wrong amounts are logged and confirm nothing (`200 {received: true}`). This route keeps working after `PAYMENT_GATEWAY` moves away from Cashfree, as long as the Cashfree keys stay set.
- Payment returns (sold out while paying) use Cashfree's refund API: `POST orders/{order_id}/refunds {refund_amount, refund_id: "RF" + cf_payment_id, refund_note}`. A retry after a lost answer gets `409` from Cashfree and is treated as done once `GET …/refunds/{refund_id}` shows it was not cancelled or rejected. Razorpay's "fully refunded already" reply counts as done too (Razorpay error messages now carry Razorpay's description).
- `process-order` re-reads the booking after confirming: if a webhook settled it at the same moment as `refund_pending` / `refunded`, it answers `422 PAYMENT_FAILED` "This booking could not be completed; your payment is being returned" instead of a confirmed view. Customer notices: "Sold out: your money is being returned" / "Sold out: your payment was returned" / "Your payment was returned" (after a retry). The `PAYMENT_FAILED` message on sold-out-while-paying is "…Your payment will be returned."
- `retryRefunds(limit = 20, minAgeSec = 120)`: skips a booking for two minutes after its first return attempt (KV `refund:first:<id>`), takes a short claim per booking (`refund:claim:<id>`) so two runs never return the same payment, and counts (and notifies) only when its own update moved the booking to `refunded`.
- `expireStaleBookings` (customer sweep): bookings on other gateways expire as before. Cashfree bookings past their hold are asked about first, at most 20 per run, 4 at a time, 5 s per call, nothing new after 10 s, one run at a time across instances (advisory lock): paid → confirmed; a payment `PENDING` or Cashfree unreachable → kept and not asked again for 5 minutes; an hour past the hold → expired whatever Cashfree says (a later success is returned).

**Gateway per booking (applies to every gateway).** A booking is verified (`process-order`), confirmed by webhook and refunded through `booking.gateway`, the gateway it was made with, not today's `PAYMENT_GATEWAY`, while that gateway's credentials are set (Razorpay: `RAZORPAY_KEY_ID`/`_KEY_SECRET`/`_WEBHOOK_SECRET`; Cashfree: `CASHFREE_*`; YouPI: `YOUPI_*`; mock only while it is the current gateway). `payment/webhook` checks Razorpay's signature whenever Razorpay keys are set, `payment/cashfree/webhook` whenever Cashfree keys are set, `payment/youpi/webhook` whenever YouPI is set, and each confirms only bookings of its own gateway (`confirmByOrderRef(…, gateway)`). `process-order` for a booking whose gateway is no longer set up answers `500` ("Could not confirm payment yet…") and leaves it pending. `retryRefunds` retries `refund_pending` bookings of every gateway with a refund API whose credentials are set (Razorpay, Cashfree), each through its own gateway, for two days. The admin notice says "Payment return failed, retrying" only when that will happen; otherwise "Payment to return by hand" (UPI for YouPI; the gateway's dashboard when its keys are gone). With no switch, mock, Razorpay and YouPI behave as before.

**B2B (`CASHFREE_B2B_*`, the main distributor's own Cashfree account).**
- `POST reseller/orders`: for that distributor the order is a Cashfree order (`gateway: "cashfree"`, `autoConfirm: true`, `gatewayRef` = Cashfree `order_id`), and the view adds `cashfree: {orderId, paymentSessionId, environment}` (`notify_url` = `<PUBLIC_BASE_URL>api/payment/cashfree/b2b-webhook`, `order_tags {kind: b2b, orderId, code}`). If Cashfree and `RAZORPAY_B2B_*` are both set for the same distributor, new orders use Cashfree; existing orders keep their gateway. YouPI only when neither is set. If Cashfree is down the order falls back to UPI + UTR, as with Razorpay.
- `POST reseller/orders/:id/pay` for a Cashfree order returns the view with a fresh `cashfree` session for the same order (other order lists carry `cashfree: null`).
- `POST reseller/orders/:id/cashfree` (no body): the server checks the order with Cashfree as above. Paid → the order is `paid`, tickets go out, `utr` = `cf_payment_id`, the distributor gets "Payment received". Not confirmed yet → `200` with the order still `awaiting_payment`. Failed or wrong amount → `422 PAYMENT_FAILED`.
- `POST payment/cashfree/b2b-webhook`: as the customer webhook, signed with `CASHFREE_B2B_SECRET_KEY` (GatePass's key is refused here, and the distributor's key on the customer route). It settles only an order with `gateway: cashfree` whose distributor is `CASHFREE_B2B_DISTRIBUTOR_PHONE`'s account; `payment/razorpay/b2b-webhook` and `…/razorpay` likewise only `gateway: razorpay` orders of `RAZORPAY_B2B_DISTRIBUTOR_PHONE`'s account, and the YouPI B2B webhook and check only `gateway: youpi` (or, for old orders, empty) orders of `YOUPI_B2B_DISTRIBUTOR_PHONE`'s account. "Payment received" goes to the distributor only when that call moved the order to paid.
- The Cashfree order gets `order_expiry_time` = the order's `expiresAt` (the distributor's hold, default 30 minutes; at least now + 6 minutes).
- `POST reseller/orders/:id/cancel` and `POST distributor/orders/:id/cancel` on a Cashfree order ask Cashfree first: paid → the order is confirmed and the cancel answers `409 CONFLICT` "This order has just been paid…"; a payment `PENDING` → `409` "A payment for this order is still going through…"; otherwise `PATCH orders/{order_id} {order_status: TERMINATED}` (an already `EXPIRED`/`TERMINATED` order counts as ended), then cancelled. Cashfree unreachable → `500`, nothing cancelled. A permanent Cashfree error (401/403/404: keys or environment changed, order unknown) or no Cashfree set up for the distributor counts as ended, and the order is cancelled. A payment that lands between the check and the terminate is confirmed and the cancel answers as paid. A payment still in flight an hour past the hold no longer blocks the cancel.
- The B2B expiry sweep runs one at a time (in-process flag + advisory lock across instances). Orders not on Cashfree expire first (database only). Cashfree orders, oldest first, at most `CF_PER_TICK` (20) per run, 4 at a time, 5 s per call, nothing new after 10 s: paid → confirmed; in flight or Cashfree unreachable → looked at again in 5 minutes; else ended at Cashfree and expired; an hour past the hold → expired whatever Cashfree says.
- `POST reseller/orders/:id/pay` on an order Cashfree shows as `PAID` confirms it and returns the paid order (`cashfree: null`).
- A Razorpay, Cashfree or YouPI B2B payment that arrives for an order that is `cancelled` (also when the cancel won a race with the payment), already `refunded` / `refund_due`, or `expired` with its tickets since sold, is returned once per payment (payment event `b2b-late-refund:<orderId>:<paymentId>`; Cashfree `refund_id` `"RF" + cf_payment_id`; Razorpay full refund). The order first becomes `refund_due` (final: `confirm` answers `409`, nothing issues tickets for it again), then `refunded` once the gateway took the return. The webhook answers `200 {received: true}` (no retries). Notices: distributor "Late payment returned", seller "Your payment was returned". If the return fails, or for YouPI (no refund API): the order stays `refund_due`, distributor "Payment to return by hand" (dashboard, or "Send it back to the seller by UPI"), seller "Your money is being returned".
- New B2B order statuses in views and the apps: `refunded` ("Closed · payment returned") and `refund_due` ("Closed · payment to return"). Seller app: "Paid after the order closed, so no tickets were sent. Your payment was returned…" / "…Your distributor will return your payment." A Razorpay order whose checkout is no longer available (Razorpay B2B keys removed) shows "Online payment for this order isn't available right now…" with Cancel.

**Config.** `PAYMENT_GATEWAY` is now `mock|razorpay|youpi|cashfree`. `CASHFREE_APP_ID` + `CASHFREE_SECRET_KEY` (together; required for `cashfree`), `CASHFREE_ENV=sandbox|production` (default sandbox); `CASHFREE_B2B_APP_ID` + `CASHFREE_B2B_SECRET_KEY` + `CASHFREE_B2B_DISTRIBUTOR_PHONE`, `CASHFREE_B2B_ENV`. In production: a sandbox environment is refused unless `ALLOW_TEST_PAYMENTS=true`, `CASHFREE_API_BASE` must be https, and `PAYMENT_GATEWAY=cashfree` needs an https `PUBLIC_BASE_URL`.

**Apps.** Customer app: `GatewayLauncher` opens Cashfree's web checkout (`flutter_cashfree_pg_sdk` 2.6.0+54) when `gateway == "cashfree"`, then sends `{cashfree_order_id}` to `process-order`; a closed checkout counts as cancelled (tickets stay held). B2B app: the seller's **Pay** on a Cashfree order calls `…/pay`, opens the checkout, then `…/cashfree`.
