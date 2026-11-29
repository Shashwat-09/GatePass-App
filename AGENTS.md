# AGENTS.md — build guide for GatePass

This file orients an AI coding agent (or a new developer) so work can continue without re-deriving context. Read it fully before writing code.

## 1. What this project is
GatePass is a greenfield live-events ticketing platform: a **Flutter + GetX** customer app, a future seller app, and a new **NestJS + PostgreSQL + Redis** backend. All infrastructure is new and owned by us — nothing is carried over from any prior app. The product spec and the contract you build against live in `docs/`.

## 2. Read these first, in order
1. `docs/00-README.md` — vision + index
2. `docs/07-MVP.md` — what ships first (authoritative scope) + task list + acceptance criteria
3. `docs/08-API-Specification.md` — the client↔server contract (build to this exactly)
4. `docs/04-Database-Schema.md` + `backend/schema.sql` — data model + runnable DDL
5. `docs/05-Screens.md` — per-screen component/interaction specs
6. `docs/03-Architecture.md` — structure + conventions · `docs/06-UML.md` — flows · `docs/01-PRD.md`, `docs/02-TRD.md` — requirements
7. `docs/09-Decisions-and-Accounts.md` (owner decisions + defaults) · `docs/DEPLOYMENT.md` · `docs/RELEASE.md`

The "As built" sections (`docs/04` §4.8, `docs/08` §8.10) describe what the code actually does today.

The docs are the source of truth. If code and docs disagree, fix whichever is wrong and note it; don't silently diverge.

## 3. Client layout & where things go
```
lib/
  app/      theme.dart (design tokens — use ONLY these), routes.dart, app.dart
  core/     constants.dart (AppConfig + Endpoints + StorageKeys), di.dart (get_it)
  services/ network/api_service.dart (ApiResult<T>), storage/local_storage.dart
  data/     models/models.dart, repositories/*.dart, mock_data.dart
  features/ <feature>/*_screen.dart  +  controllers/<feature>_controller.dart
  widgets/  shared, themed building blocks (common.dart / theme.dart re-export packages/gatepass_ui)
packages/gatepass_ui/  design system shared by both apps
vendor/                GatePass Organiser app (own pubspec; analyze/test inside it) — docs/12
b2b/                   GatePass B2B app (distributor + sellers) — docs/14 §6
packages/gatepass_staff/ shared staff-app code (sign-in, account, API, models)
```

## 4. How to add a feature (end-to-end recipe)
Example: add "notifications".
1. **Model** → `data/models/models.dart`: add `NotificationModel` with `fromJson`.
2. **Endpoint** → `core/constants.dart` `Endpoints.notifications` (already present).
3. **Repository** → `data/repositories/notification_repository.dart`: methods return `ApiResult<T>`; honor `AppConfig.useMockData` with a `mock_data.dart` fallback; register in `core/di.dart`.
4. **Controller** → `features/notifications/controllers/notification_controller.dart`: `GetxController` with `Rx` state + `load()`.
5. **Screen(s)** → `features/notifications/notification_screen.dart`: implement loading/loaded/empty/error; use `theme.dart` tokens and `widgets/` components.
6. **Route** → `app/routes.dart`: add constant + `GetPage`.
7. **Tests** → repository unit test (mock + live paths) + a widget test for the screen.
8. Update `docs/05-Screens.md` and `docs/08` if the contract changed.

## 5. Non-negotiable rules
- **Server is the source of truth for money, limits, stock, auth.** The client never computes a final price it sends back; the server recomputes (API spec §8.9).
- **`ApiResult<T>` only** out of repositories — never throw to the UI.
- **No secrets in the client.** Base URL via `--dart-define=BASE_URL`; payment keys live server-side; auth tokens only in `TokenStore` (flutter_secure_storage); the Hive box is encrypted.
- **Payments are verified server-side.** The client forwards the gateway result; only the server (signature + gateway API, or signed webhook) confirms a booking.
- **Hidden features sit behind a build flag** (partner vouchers: `AppConfig.vouchers`, `--dart-define=VOUCHERS=true`).
- **Design tokens only** from `theme.dart`. The apps ship **white theme only** (owner decision, docs/09 #16); keep tokens semantic so dark can return.
- **Every data screen** implements loading / loaded / empty / error-retry.
- **Money in paise** end-to-end; format with `intl` for display.
- **Pagination** on all lists (`page`, `limit`, `{items,page,total}`).

## 6. Build & run (client)
```bash
# Flutter SDK 3.47 (CI pins 3.47.9)
flutter pub get
flutter run --dart-define=BASE_URL=http://10.0.2.2:4000/      # Android emulator → local API
flutter run --dart-define=USE_MOCK=true                        # in-app demo data, no backend
flutter analyze && flutter test
flutter test test/live --dart-define=LIVE_API=true --dart-define=BASE_URL=http://localhost:4000/   # full flow vs running API
flutter build apk --release --split-per-abi --dart-define=BASE_URL=https://api.yourdomain.com/
```

## 7. Build & run (backend)
```bash
cd backend && npm ci
cp .env.example .env          # dev: console OTP 123456, mock payments, in-memory or Redis KV
npm run start:dev             # http://localhost:4000/api · /health · /gate · /organiser · /docs
npm run lint && npm test      # needs Postgres (TEST_DATABASE_URL, default localhost:5433/eventa_test)
npm run migration:generate -- src/db/migrations/<Name>   # after editing src/db/entities.ts
npm run seed · npm run user:role -- <phone> staff|organiser|admin
# or the whole stack: docker compose up --build   (repo root)
```
One module per domain under `backend/src/` (auth, users, cities, events, booking+payments, tickets, invoices, gate, health, infra).

## 8. Definition of done (per task)
Matches `docs/07-MVP.md §7.4` acceptance criteria + §7.5 cross-cutting: lint/tests pass, 4 UI states present, no trusted client price, no hardcoded secret, light+dark render.

## 9. Current status (v0.18)
- ✅ Builds: `flutter analyze` clean; debug + release APKs build (release arm64 21.5 MB, R8 on); `android/` and `ios/` committed (app id `com.gatepass.app`).
- ✅ Payments: Razorpay order → client SDK → server verifies signature + fetches payment (amount/order/status) → tickets. Signed webhook as source of truth. Or YouPI (self-hosted UPI, docs/15). Mock gateway is dev-only (refused in production).
- ✅ Stock: tier rows locked `FOR UPDATE`, `reserved` stock for pending bookings with expiry sweeper; seats are unique rows (`seat_reservations`) — no overselling or double-booked seats (concurrency-tested).
- ✅ Tickets: unique Ed25519-signed QR (`GP2…`, re-issued on share); invoice PDFs via signed links.
- ✅ Offline entry: app keeps all upcoming tickets on the phone; `/gate` is a PWA that downloads the event list (QR hashes + public key), scans offline, and syncs idempotently with conflict review.
- ✅ Sharing (v0.3): split/share by phone or link, auto-delivery on sign-in, claim-back while unclaimed, unlimited sharing + re-sharing (optional per-event caps); notifications inbox; Excel exports (customer history, admin event report).
- ✅ Event formats (v0.7): multi-venue/date/time shows, season passes, bundles (one show per night); seat map v2 (aisles, row letters, accessible seats, gates, standing areas) with server seat holds; registration forms (per booking/attendee, conditional, uploads, versioned); request-to-book tickets; post-event surveys.
- ⏸ Partner vouchers (v0.8): campaigns, complimentary per booking, tabs, multi-unit sharing, rotating QR, counter redeem in `/gate`. **Hidden in both apps** (owner: GatePass has no vouchers); the code stays, build with `--dart-define=VOUCHERS=true` to show it.
- ✅ Push (v0.8): device tokens, FCM HTTP v1 outbox worker (off until `FCM_SERVICE_ACCOUNT`), tap routing from push and inbox, `device-id`/`selected-city` headers.
- ✅ Attribution & links (v0.8): UTM/click-id/affiliate capture → clicks + booking source + organiser report; web-only events in an in-app web view; tickets/explore deep links.
- ✅ Organiser tools (v0.8): `organiser` role scoped to own events; `/organiser` web console + `api/organiser/*` (events, ticket types, shows, status with holder notices, comp/box-office tickets, sales summary, approvals, report).
- ✅ Design system (v0.9): Apple HIG redesign of the whole app (review `docs/11-Design-Review.md`): semantic light/dark tokens (`context.colors`, WCAG AA), Apple type scale, Cupertino tab bar / large titles / segmented controls, inset grouped lists, ticket-stub signature. Screenshot harness: `flutter test test/shots --dart-define=SHOTS=true` → `build/shots/`.
- ✅ GatePass Organiser (v0.10): native vendor app in `vendor/` (Android + iOS, `com.gatepass.organiser`; docs/12): organiser/staff sign-in, events + sales, camera check-in online **and offline** (offline list + Ed25519 + queued sync with conflict review), ticket requests, comp/box-office tickets, on-sale switches, event status, Excel report, demo mode (`USE_MOCK`). Gate API now open to organisers for their own events. Design system shared via `packages/gatepass_ui`.
- ✅ iOS (v0.10): `.github/workflows/ios.yml` builds both apps unsigned on macOS runners; TestFlight upload once App Store Connect secrets are set (docs/RELEASE.md §iOS). Info.plist permission texts + push entitlement added.
- ✅ B2B and roles (v0.11, docs/14): one account can hold several roles (`extraRoles`); per-event commercial terms set by admin (commission, box office, B2B %, free comps + fee); comp allowance with requests/approval; organiser B2B switch + trade rate per ticket type; distributor prices (default + per seller, change log), sellers (trusted = issue before payment), seller orders paid to the distributor's UPI (QR + UTR, hold + expiry), tickets to any number with "You saved"; distributor books and event settlement. Organiser app tabs per role (Events / Distribute / Sell).
- ✅ Utsav look (v0.11): customer app redesign (ivory, peacock teal, saffron, Fraunces + Inter, jaali, ornate ticket stub, seat map with hold timer).
- ✅ v0.12: **instant sharing**:
  - share with several people in one tap (`api/ticket/share`), with recents and contacts;
  - pushes sent on commit (about 1 s to the friend's phone), about 14 ms server time;
  - recipient's app chimes and refreshes.
- ✅ v0.12: **feel layer** (`gatepass_ui` Delight):
  - haptics plus synthesised tap, success, send and error sounds, respecting silent mode, with switches in Account;
  - green SuccessCheck / showSuccess;
  - OTP autofill (Android SMS User Consent, iOS one-time code);
  - scanner chime and buzz.
- ✅ v0.12: Utsav brand moved into `packages/gatepass_ui` (palette, Fraunces + Inter, jaali) and applied to the Organiser app.
- ✅ v0.12: **YouPI payments** (docs/15): `PAYMENT_GATEWAY=youpi` for customer checkout (hosted UPI page, `PAYMENT_PENDING` while the bank confirms, signed webhook), and `YOUPI_B2B_*` so seller payments to the distributor's UPI confirm themselves. Razorpay is still switchable. Read docs/15's limits before going live.
- ✅ v0.13: **WhatsApp ticket messages** (docs/16): tickets sent to a number (shares, B2B, comps) also go out as a Meta Cloud API template message, from an outbox sent on commit with retries. The **View Tickets** button opens `/r/<id>`, then the app (`gatepass://open/<id>`) opens that ticket, after sign-in for new users.
- ✅ v0.14: **Booking fee controls** (docs/17):
  - admin sets the default rate any time (DB `platform_settings`, no redeploy), plus a per-event rate;
  - who pays (customer, or organiser absorbing it off their payout) is switchable by the admin and the event's organiser;
  - an admin switch makes B2B sellers pay the fee;
  - settlement, books and the customer breakdown ("Booking fee: Free") follow.
- ✅ v0.14: **Razorpay for B2B**: sellers pay the distributor's own Razorpay account in the Organiser app (`RAZORPAY_B2B_*`, verified server-side, plus a webhook). No UTR; QR + UTR is only a fallback. Razorpay is the recommended gateway for customers too.
- ✅ v0.14: **Ahmedabad launch**: the only live city at launch (other cities ready but off). The app skips the city screen and location prompt while one city is live; admins switch cities on in the Organiser app (Events › Cities), which brings back the picker and location detection.
- 📋 Feature parity with the legacy apps and the next batches: `docs/10-Feature-Parity.md`.
- ✅ Auth: random hashed OTP in Redis, rate limits, MSG91/Twilio providers; rotating refresh tokens with reuse detection; client refresh-on-401 + logout on failure; tokens in secure storage.
- ✅ Hardening: config validation (no default secrets), helmet, CORS allowlist, Redis-backed rate limits, migrations (synchronize off), `/health`, Dockerfile, docker-compose, CI.
- ✅ Store: account deletion (server erases PII), privacy/terms links, invoices, pagination, Crashlytics + Analytics (TRD §2.11 events, no ad ID), placeholder icon/splash.
- ✅ Tests: backend 186 (unit + e2e on real Postgres, incl. fake YouPI, WhatsApp and Razorpay), organiser app 49 + 60 screenshot renders + live organiser and B2B flows, client 85 (repositories, controller, widgets light/dark) + 40 screenshot renders + live full-flow test; offline gate flow verified in Chromium.
- ⬜ Owner actions: see `docs/09-Decisions-and-Accounts.md` and `docs/RELEASE.md` (accounts, keys, domain, legal review, final artwork, device testing).
- ✅ v0.14: **Google Cloud deploy kit** (`deploy/gcp/`): `setup.sh` for Cloud Shell (Cloud SQL, Secret Manager, Artifact Registry, bucket, keyless GitHub deploys via Workload Identity Federation, Scheduler for jobs) and `.github/workflows/deploy-gcp.yml` (build + Cloud Run on every backend push once `deploy/gcp/project.env` exists). `TEST_MODE` + `TEST_PHONES` let invited testers use a real server before the SMS and Razorpay accounts exist; `BOOTSTRAP_ADMINS` grants admin on boot.
- ✅ v0.15: **Simple + Liquid Glass** customer app (Apple-simple screens, one violet accent, flat poster art; glass tab bar, buttons, bars, sheets); **swipe to pay** and **swipe to send**.
- ✅ v0.15: **claim-first sharing**: shares wait in Received with a blurred QR until one tap on Claim (app users, new sign-ups and WhatsApp links alike).
- ✅ v0.15: **event teams** (event admin, ticket seller, gate scanner per event) and **GatePass approval** of main-detail, status and show changes; admins add events in the Organiser app; Approvals tab.
- ✅ v0.15: **GatePass B2B** split out as its own app (`b2b/`, com.gatepass.b2b).
- ✅ Hosting: live on Google Cloud (Cloud Run asia-south1, test mode).
- ✅ v0.16: **event boost**: bigger database + warm app copies from 8 PM the night before event days and ticket-sale openings, admin Boost Now (Organiser app › Events › Server Boost); **"Tickets go live"** date + Notify Me in the customer app; **load-test kit** (`loadtest/`, k6 on GitHub Actions). iOS builds now run only on request (`.github/ios-build.txt`).
- ✅ v0.17: **Organiser + B2B apps match the customer app** (white Liquid Glass) and **everything is in the app** (no web console): poster/banner upload from the phone (`api/organiser/media`), full event details (language, programme, terms, sales close, sharing, web-only), ticket type editor, shows, registration forms + answers, survey, promo codes, where-buyers-came-from report, inbox; event admins can use them (docs/12). B2B: Sell Tickets Yourself, inbox. **No per-person ticket limit** (docs/09 #17): only stock, plus tap-to-type quantities.
- ✅ v0.17: **Oracle Cloud kit** (`deploy/oracle/`, docs in its README): one Always Free ARM machine runs PostgreSQL + API + Caddy (HTTPS) in Docker; database changes to Object Storage every 5 minutes and a full copy nightly; `gatepass restore` (tested: wipe → restore from the bucket alone), `gatepass import` (move from Google Cloud with the same signing key and test code; `deploy/gcp/export-for-oracle.sh`), live standby + `gatepass promote`, auto-update from GitHub every 2 minutes. **No surprise sign-outs** (180-day sliding sessions, lost-reply grace) and **offline launch** in all apps (docs/09 #19).
- ✅ v0.18: **review pass** (security, races, speed, feel; `docs/08` §8.29 lists every behaviour change):
  - **Server:** personal test codes keyed by a server secret; ten wrong sign-in codes lock a number for the hour; season-pass and offline-upload races at the gate closed; passed-on tickets stay in the offline list; a late-paid booking takes all of its stock or none, and re-takes refunded coins; webhooks retry after a failed handling; organiser form patterns are checked for safety; drafts are not readable through the public API; account deletion erases answers, uploads and inbox; indexes for the sweepers, inbox and listings (migration `HotPathIndexes`); the event page runs its lookups in parallel.
  - **Gate (Organiser app):** a QR held in view is read once; online admits are remembered on the phone; once the server stops answering, scans are checked on the phone at once and the server is probed in the background; a ticket not on the list admits one person, once; refused uploads stay queued; a failed session renewal is "no connection", never "signed out"; three distinct results by sound and vibration (`Delight.admit / alreadyUsed / denied`), a "Checking…" state and a result colour on the viewfinder.
  - **Customer app:** saved tickets show at once (cache first); unreadable answers never wipe the offline copy; an order that may already be paid is not cancelled when leaving checkout; Swipe to Pay is off once the hold has run out; sign-out clears the previous person's local data; deep links need a signed-in session; start-up work runs in parallel with no fixed splash delay.
  - **Feel (`gatepass_ui`):** new sounds made by `packages/gatepass_ui/tool/make_sounds.py` (no leading silence, plus three gate sounds); system success / warning / error haptics on iOS; swipe control on a spring with a tick at the point of no return and flick-to-confirm (it now plays a neutral "committed" thud; the result plays success or error); sliding tab bar and segments; press feedback that lets go when a scroll starts; reduced-motion respected.
  - **Removed:** the unused Utsav theme, Fraunces fonts and art widgets; unused packages (4 in the customer app, 4 in Organiser, 2 in B2B); unused endpoints and constants.
  - **Owner's rules (docs/09 #20–#25, `docs/08` §8.30):** B2B sellers pay before tickets go out; one unpaid order per person per event; box-office commission on the higher of the typed amount and list price; editing a draft takes back its publish request; a season pass is one QR per day with a day swipe in the app; failed refunds are retried and reported; everyone with a job gets a personal test code.
  - **Tests:** backend 226, customer app 98, Organiser 66, B2B 21, `gatepass_ui` 12, plus 124 screenshot renders (the harness now also runs on Windows and macOS).
- ✅ v0.19: **Cashfree Payments** beside Razorpay (docs/17, `docs/08` §8.31): `PAYMENT_GATEWAY=cashfree` + `CASHFREE_*` for customers (order + payment session → SDK web checkout → server fetches the order and payments; signed webhook `api/payment/cashfree/webhook`; refunds through Cashfree), `CASHFREE_B2B_*` for seller payments (`api/payment/cashfree/b2b-webhook`; wins over Razorpay B2B for new orders). Switch by settings only.
- ✅ v0.20: **Push in the Organiser and B2B apps** (docs/12 › Push notifications): `packages/gatepass_staff/lib/push/` (Firebase or no-op `PushService`, `PushCoordinator` owned by `Session`): permission + `POST api/user/device` after sign-in and on token rotation, `DELETE` before sign-out, a tap opens the inbox, a foreground push shows a banner and reloads the open inbox. Firebase starts only when `vendor|b2b/android/app/google-services.json` (Gradle applies google-services only then) or `ios/Runner/GoogleService-Info.plist` exist; without them push is off. Android channel `gatepass_default` + POST_NOTIFICATIONS.
  - **Tests:** customer app 108, Organiser 66, B2B 25, `gatepass_ui` 12, `gatepass_staff` 9 (push coordinator).
- ⬜ Next: email delivery for B2B tickets, payouts, seat-map editor in the app, iOS build (see docs/10 for what remains).
- 🚫 Out of scope (owner decision): movies / theatre ticketing — GatePass is events only (`docs/09` #14).
- ⬜ iOS: builds in CI (unsigned); still needs an Apple Developer account for TestFlight and a test on a real iPhone.

## 10. Naming & placeholders to replace
- Name `GatePass` / id `com.gatepass.app` are defaults — see `docs/09-Decisions-and-Accounts.md` for every place to change.
- Brand assets in `assets/brand/` are generated placeholders.
- No old-app keys/config/assets exist here by design.
