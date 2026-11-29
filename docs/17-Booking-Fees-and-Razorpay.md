# 17. Booking fees, Razorpay and Cashfree

## Booking fee: you set it, change it any time
The booking fee is GatePass's charge on each online booking. It is separate from the commission the organiser pays. There are three levels:

| Setting | Who changes it | Where |
|---|---|---|
| **Default rate** (any %, usually 1–10, decimals allowed, max 25) | Admin | Organiser app › Events › **Booking Fees** |
| **This event's rate** (empty = default) | Admin | Event › Event Terms › Edit Terms › Booking fee |
| **Who pays**: customer (on top) or organiser (taken from their payout) | Admin (default + per event) **and** the event's organiser | Booking Fees / Edit Terms / Event › "I'll pay the booking fee" |
| **B2B sellers pay it** (on top of their price) | Admin (default + per event) | Booking Fees / Edit Terms |

Changes are saved in the database (`platform_settings`, plus the event's `feePct` / `feePaidBy` / `b2bFee`) and apply to new checkouts within 15 seconds, with no redeploy. `FEE_PCT` in the environment is only the starting default before anything is saved.

**Customer pays** (the usual case): ₹1,000 ticket at 3% → the customer pays ₹1,000 + ₹30 fee + ₹5.40 GST.

**Organiser pays:**
- The customer pays ₹1,000, and the checkout shows "Booking fee: **Free**".
- The organiser's settlement shows "Booking fees you took on: − ₹35.40" (fee + GST).
- That amount comes off what GatePass pays them.

**B2B seller fee:**
- With it on, a seller's ₹850 × 2 order at 5% costs ₹1,785, and the app shows the fee line before they order.
- The distributor collects it with the seller's payment.
- Your Books shows "Booking fees collected (GatePass's share)", and the event settlement lists it under B2B.
- It's off by default.

## Razorpay (recommended)
Razorpay was already the customer checkout; nothing changes in the apps. New Razorpay accounts get 0% platform fee on UPI for 90 days or the first ₹5 lakh, whichever comes first, then standard pricing (about 2% + GST). Check Razorpay's site for current terms when you sign up.

### Customer checkout (GatePass's Razorpay account)
1. Sign up at razorpay.com as the business (GatePass). Complete KYC and add the settlement bank account.
2. Settings › API Keys: generate **live** keys.
3. Settings › Webhooks: URL `https://api.yourdomain.com/api/payment/webhook`, events `payment.captured` and `order.paid`. Set a secret.
4. On the server:
   ```
   PAYMENT_GATEWAY=razorpay
   RAZORPAY_KEY_ID=rzp_live_…
   RAZORPAY_KEY_SECRET=…
   RAZORPAY_WEBHOOK_SECRET=…
   ```

### B2B: sellers pay you (your own Razorpay account, no UTR)
Your distributor margin is your personal income, so seller payments go to **your own** Razorpay account, not GatePass's:
1. Open a second Razorpay account in your name (individual or sole proprietor: PAN, Aadhaar, your bank account).
2. Generate API keys. Add a webhook to `https://api.yourdomain.com/api/payment/razorpay/b2b-webhook` (events `payment.captured`, `order.paid`) with its own secret.
3. On the server:
   ```
   RAZORPAY_B2B_KEY_ID=rzp_live_…
   RAZORPAY_B2B_KEY_SECRET=…
   RAZORPAY_B2B_WEBHOOK_SECRET=…
   RAZORPAY_B2B_DISTRIBUTOR_PHONE=<your GatePass number>
   ```

**What sellers see:**
1. They order and tap **Pay ₹1,785**.
2. Razorpay's checkout opens (GPay, PhonePe, Paytm, any UPI app or a card).
3. The server checks the signature and the payment with Razorpay (amount, order, captured).
4. The order is confirmed, the tickets go out, and you get "Payment received".

If the seller's app closes mid-payment, the webhook confirms it anyway. Your QR code and UTR entry remain only as a fallback if Razorpay is down. Razorpay is used before YouPI when both are set.

## No refunds: payments are returned only when no ticket could be issued
GatePass gives no refunds, to customers or to B2B sellers (owner decision). The one exception is money taken when no ticket could be issued:
- the tickets sold out while the buyer was paying;
- a payment arrived late, after the hold ran out and the tickets were gone;
- a B2B order was cancelled (or had closed) while the seller was paying.

Then the money goes back automatically, through the gateway it was paid with (Razorpay or Cashfree), and the buyer or seller is told "your payment was returned" (or "your money is being returned" while it is on its way). YouPI (UPI) has no way to send money back by itself: the admins or the distributor get "Payment to return by hand" and send it back by UPI. The apps and notices never say "refund"; only admin screens use the internal status names (`refund_pending`, `refunded`, `refund_due`).

## Cashfree Payments (switch by settings only)
Cashfree is a second card-and-UPI gateway, built in next to Razorpay. Nothing in the apps needs changing to switch: the server tells the app which checkout to open. Razorpay keeps working exactly as before until you change the settings.

### What you do once
1. **Sign up** at cashfree.com (Payment Gateway) as the business (GatePass).
2. **KYC**: upload the business documents (PAN, GST if you have it, bank account, address proof) and wait for approval. Until then only the sandbox works.
3. **Sandbox keys first (no real money).** In the Cashfree dashboard, switch to **Test** (sandbox) and open Developers › API Keys. Copy the **App ID** and the **Secret Key**. Use these on a test server with `CASHFREE_ENV=sandbox`.
4. **Production keys after KYC.** Switch the dashboard to **Live**, generate the live App ID and Secret Key, and use them with `CASHFREE_ENV=production`. Sandbox keys do not work against production and live keys do not work against the sandbox.
5. **Webhook.** In Developers › Webhooks, add `https://<api>/api/payment/cashfree/webhook` (for example `https://api.yourdomain.com/api/payment/cashfree/webhook`) for payment events. GatePass also sends this address with every order, so payments confirm even before you add it; adding it in the dashboard is a safety net. There is **no separate webhook secret**: Cashfree signs webhooks with your Secret Key, and the server checks that signature.
6. **On the server** (Secret Manager or `.env`):
   ```
   PAYMENT_GATEWAY=cashfree
   CASHFREE_APP_ID=…
   CASHFREE_SECRET_KEY=…
   CASHFREE_ENV=production        # sandbox while testing
   ```
   `PUBLIC_BASE_URL` must be your `https://` API address: Cashfree only sends webhooks to https.

**Switching keeps payments safe.** Every booking remembers the gateway it was made with. After a switch, bookings made with the old gateway are still checked, confirmed by its webhook and (when no ticket could be issued) returned through it, **as long as the old gateway's keys stay set**. So when you switch:
- Leave the old keys in place for at least two days (payment returns are retried for two days), then remove them if you like.
- To go back to Razorpay, set `PAYMENT_GATEWAY=razorpay` again; Cashfree bookings already made still finish through Cashfree while its keys are set.
- If you remove a gateway's keys while one of its payment returns is still due, the admins get "Payment to return by hand" with the payment id, to return it from that gateway's dashboard.

### Safety rules the server enforces
- A production server (`NODE_ENV=production`) refuses to start with `CASHFREE_ENV=sandbox`, unless `ALLOW_TEST_PAYMENTS=true` (a staging copy). Same rule as Razorpay test keys.
- `CASHFREE_APP_ID` and `CASHFREE_SECRET_KEY` must be set together; `PAYMENT_GATEWAY=cashfree` without them refuses to start.
- The app never confirms a payment. After the checkout closes, the server asks Cashfree for the booking's own order and its payments: the order must be **PAID**, for exactly the booking's amount in INR, with a **SUCCESS** payment. Whatever order the app names is ignored. A webhook is accepted only with a valid signature, is processed once, and confirms only a Cashfree booking we created, for the right amount.
- Each Cashfree order stops taking payments when the tickets' hold ends (10 minutes by default; never less than Cashfree's 5-minute minimum). A payment the buyer started just before can still finish a little later; if the tickets have gone by then, it is returned.
- When the hold has run out, the server asks Cashfree before letting the tickets go: a paid booking is confirmed; one with a payment still going through is kept and looked at again in five minutes, but never longer than an hour after its hold. These checks are limited (20 bookings per minute, 4 at a time, 5 seconds per question to Cashfree) so they never hold up other background work.

### What customers see
1. They tap **Swipe to Pay**. Cashfree's checkout opens (UPI apps, cards, netbanking, wallets).
2. When it closes, the server checks with Cashfree and the tickets appear. If Cashfree is still waiting for the bank, the app says so and the tickets appear by themselves once it confirms.
3. Closing the checkout keeps the tickets held until the timer runs out, the same as with Razorpay.

**Payments returned** (tickets sold out while someone was paying) go back through Cashfree on their own; the buyer is told "Sold out: your payment was returned". If Cashfree is down, the buyer hears "your money is being returned", the server tries again for two days (starting two minutes after the first try, never two tries at once), and the admins get "Payment return failed, retrying"; after that, return it from the Cashfree dashboard.

### B2B: sellers pay your own Cashfree account
As with Razorpay, your distributor margin goes to **your own** Cashfree account:
1. Open a Cashfree account in your name and finish its KYC.
2. Copy its App ID and Secret Key (sandbox first, then live).
3. Add a webhook in that account to `https://<api>/api/payment/cashfree/b2b-webhook` (also sent with every order).
4. On the server:
   ```
   CASHFREE_B2B_APP_ID=…
   CASHFREE_B2B_SECRET_KEY=…
   CASHFREE_B2B_ENV=production     # sandbox while testing
   CASHFREE_B2B_DISTRIBUTOR_PHONE=<your GatePass number>
   ```
Sellers tap **Pay**, pay in Cashfree's checkout, and the tickets go out once Cashfree confirms (or the webhook does, if their app closed). No UTR. If the order was paid already, the app shows it as paid.

**Hold, cancel and expiry.**
- The Cashfree order closes when the order's hold ends (your hold time, 30 minutes by default).
- Before an order is cancelled (by you or the seller) or expires, the server asks Cashfree. If it was paid, it is confirmed and the tickets go out instead. If a payment is still going through, cancelling is refused with "still going through": wait a few minutes and try again. Otherwise the Cashfree order is ended, so nobody can pay it later.
- If money still arrives for an order that was cancelled, or that expired after its tickets sold, it is **returned to the seller automatically** (once) and you both get a notice ("Late payment returned"; the seller sees "Your payment was returned"). The order then shows **Closed · payment returned** and can never send tickets for that money. If the return fails, or the order was on YouPI (UPI), the order shows **Closed · payment to return** and you get "Payment to return by hand": return it from your Cashfree or Razorpay dashboard, or by UPI.
- A payment that is stuck "going through" can't hold an order for ever: an hour after its hold the order expires (or can be cancelled), and any later success is returned.
- If Cashfree can never answer for an order (your keys or environment changed), cancelling still works; any payment that lands later is returned.
- A signed webhook only ever settles your own orders on that gateway (Cashfree, Razorpay or YouPI).

**If both Razorpay B2B and Cashfree B2B are set for the same distributor:** new orders use **Cashfree**. Orders made before keep the gateway they started with and still confirm through it, so keep the old Razorpay settings until those orders are paid or expired. YouPI is used only when neither is set.

### All Cashfree settings
| Setting | What it is |
|---|---|
| `PAYMENT_GATEWAY=cashfree` | Customers pay through Cashfree |
| `CASHFREE_APP_ID`, `CASHFREE_SECRET_KEY` | GatePass's Cashfree keys |
| `CASHFREE_ENV` | `sandbox` (default) or `production` |
| `CASHFREE_B2B_APP_ID`, `CASHFREE_B2B_SECRET_KEY`, `CASHFREE_B2B_DISTRIBUTOR_PHONE` | Your own account for B2B seller payments |
| `CASHFREE_B2B_ENV` | `sandbox` (default) or `production` |
| `CASHFREE_API_BASE` | Leave empty. Only tests point it elsewhere (default: `https://sandbox.cashfree.com/pg/` or `https://api.cashfree.com/pg/` by environment) |
| `ALLOW_TEST_PAYMENTS=true` | Only for a staging copy that runs `NODE_ENV=production` with sandbox keys |

## API (as built, v0.14)
- `GET|PUT api/admin/settings/fees {defaultFeePct 0–25, defaultFeePaidBy customer|organiser, b2bFeeDefault}` (admin).
- `PUT api/admin/events/:id/terms` also takes `feePct` (number or null), `feePaidBy` (customer, organiser or null) and `b2bFee` (boolean or null). The response adds those plus `fee` (what applies now).
- `PUT api/organiser/events/:id {feePaidBy}` (the event's organiser or an admin). The event detail adds `fee: {type, value, paidBy, b2b}`.
- Quotes add `feePaidBy`. When the organiser pays, `feePaise` is 0 and the booking stores `absorbedFeePaise` (fee + GST).
- Settlement:
  - `online.absorbedFeesPaise` (deducted from `gatepassPaysOrganiserPaise`);
  - `b2b.bookingFeesPaise`.
- Distributor report: `bookingFeesPaise`. Seller catalogue events: `fee`. Orders: `feePaise` (included in `totalPaise`), `gateway`, `razorpay {keyId, orderId}`.
- `POST api/reseller/orders/:id/razorpay {razorpay_payment_id, razorpay_order_id, razorpay_signature}`, and `POST api/payment/razorpay/b2b-webhook`.
- Cashfree (v0.19): see `docs/08` §8.31.
