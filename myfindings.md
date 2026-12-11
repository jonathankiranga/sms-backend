# CBCSchool — System Understanding Notes

**Purpose:** Maintain a source-based record of how the existing CBCSchool system works between review sessions. These notes document observed design and execution paths. They are not a defect list, change request, or declaration that the system is perfect or defective.

**Repositories reviewed**
- Parent Portal: `jonathankiranga/parent-frontend`, branch `master`
- Backend: `jonathankiranga/sms-backend`, branch `main`

**Review boundary:** Source-code review only. No production database was queried, no live Daraja transaction was initiated, and no production behaviour is inferred solely from these source files.

---

## 1. Parent Portal identity and sign-in

The Parent Portal is a React application. Its API client uses the backend base URL `https://school.goldleaflabs.co.ke`.

The sign-in flow is:
1. A parent enters a registered phone number or email address.
2. The frontend calls `POST /api/parents/request-otp`.
3. The parent enters the OTP; the frontend calls `POST /api/parents/verify-otp`.
4. On successful verification, the frontend stores the returned `session_id` in `sessionStorage` as `parent_session_id`.
5. The API client attaches this value as `Authorization: Bearer <session_id>` to subsequent API requests.
6. The verification response includes the consolidated `parent_account_id`, canonical phone, and the schools with active linked children.
7. The parent selects a linked school to continue into the portal. The dashboard request itself is the consolidated account dashboard, which returns all active linked children grouped by school.

The selected school in the sign-in screen is a portal navigation/context choice. It is not the mechanism used to establish the parent's identity.

Relevant source:
- Parent frontend: `src/pages/ParentPortal.jsx` (OTP, school selection, session restore)
- Parent frontend: `src/utils/api.js` (Bearer session attachment and API methods)
- Backend: `routes/parents.js` (OTP verification and `requireParentSession`)

## 2. Parent identity and family relationships

The current global parent model has distinct responsibilities:

| Table | Observed responsibility |
|---|---|
| `parent_accounts` | Consolidated parent/family identity, including canonical phone and full name |
| `parent_account_contacts` | Contact methods attached to a parent account (phone/email), including verification metadata |
| `parent_profiles` | Legacy phone-keyed parent profile and subscription-related fields |
| `parent_student_relationships` | Direct relationship between a parent account and a student, scoped to a school, with relationship type, primary flag, permissions and active/inactive status |
| `student_parent_map` | Legacy phone-to-student mapping retained for compatibility with older flows |
| `otp_sessions` | Verified parent login session, linked to the parent account |

Important distinction: `parent_account_contacts` records how to contact a parent. The parent-to-child relationship is represented by `parent_student_relationships` (with `student_parent_map` retained for legacy paths).

The migration `scripts/20261127_global_identity_memberships.sql` documents the transition from phone-keyed parent profiles to global parent accounts. It deliberately does not merge parent identities merely because an unverified contact happens to match. The migration creates account/contact/relationship structures and preserves the legacy mapping.

## 3. Parent session enforcement

The parent-specific middleware `requireParentSession`:
- Requires a Bearer session ID.
- Looks up the session in `otp_sessions`.
- Requires the session to be verified and not expired.
- Requires a linked `parent_account_id`; sessions without a consolidated account are rejected with a migration message.
- Sets `req.parentPhone` and `req.parentAccountId`.
- When a phone is supplied in request parameters, body or query, checks that it belongs to the verified account (or matches the session phone).

This means the protected parent account endpoints are driven by the verified OTP session, not merely by a phone number supplied by the browser.

## 4. Consolidated Parent Portal dashboard

`GET /api/parents/account-dashboard` is protected by `requireParentSession`.

It retrieves children through:
- `parent_student_relationships`
- `students`
- `classes`
- `schools`

Only active parent-student relationships and actively enrolled students are included. Each child includes the relationship permissions `can_view_results` and `can_view_fees`, plus school and selected attendance/payment summary information.

The backend groups children by school. Subscription status is then evaluated per school:
- The school's `premium_payment_model` is read.
- For a school-paid model, the dashboard currently marks that school's `premium_active` true.
- For a parent-paid model, it checks for a paid, unexpired `premium_subscriptions` row associated with the parent account's profile and that specific school.
- The resulting school entitlement is copied to each child in that school.

The response includes the school list, children, overall `premium_active` (true only when every listed school is active), `premium_any_active`, premium price/count/total due, renewal flag, and summed prepaid balance.

The frontend uses the returned school list to group children and display school-specific subscription options.

## 5. Parent-initiated subscription payment — actual frontend path

The Parent Portal's subscription UI is in `src/pages/ParentPortal.jsx`.

For each school group with children and without an active subscription, it displays a separate payment row. The displayed estimate is the configured per-child price multiplied by the number of children in that school.

When the parent selects **Pay via M-Pesa**, the frontend calls:
```
POST /api/parents/upgrade
Authorization: Bearer <verified parent session>
Body: { phone: <renewal phone or session phone>, school_id: <selected school> }
```

The frontend does not send the amount as part of this call. The backend computes the amount from the active children at the selected school and the configured premium price.

The backend route is `POST /api/parents/upgrade`, protected by `requireParentSession`. Its observed sequence is:

1. Normalize the submitted phone and require it to match the verified session phone.
2. For a global parent account, resolve the canonical phone from `parent_accounts`.
3. Retrieve active linked children for the authenticated parent at the selected school using `parent_student_relationships` (or the legacy mapping for legacy identity paths).
4. If that selected school uses the school-paid subscription model, return `school_paid`.
5. Require at least one active child at the selected school.
6. Calculate the charge server-side as configured price per child multiplied by the number of active children at that school. The browser's amount is not trusted.
7. Attempt to apply sufficient prepaid balance to the selected school.
8. If prepaid credit does not activate the subscription, create a pending `payment_ledger` row tagged `STK_PENDING`, containing the canonical parent phone and selected `school_id`.
9. Initiate Daraja STK Push using the configured platform M-Pesa credentials.
10. On successful STK initiation, save Daraja's `CheckoutRequestID` on the pending ledger row and return `status: pending` plus that checkout ID.
11. In production, if M-Pesa is not configured, the route refuses to simulate a successful payment. A simulated immediate activation path exists only outside production.

The school ID therefore has a specific purpose in this flow: it identifies the school subscription being paid for. Parent identity is established independently by the verified parent session and its account ID. The backend validates that the authenticated parent has active children at the selected school before charging.

## 6. Daraja STK callback and payment correlation

The callback handler is `handleStkCallback` in `routes/payments.js`.

The callback parser in `lib/mpesa-callback.js` extracts:
- `CheckoutRequestID`
- `MerchantRequestID`
- `ResultCode` and `ResultDesc`
- callback amount
- M-Pesa receipt
- payer phone

The handler uses a database transaction and `mpesa_stk_callbacks` to persist and serialize callback processing by checkout request ID. It checks for duplicate processing and prevents one M-Pesa receipt from being assigned to different checkout IDs.

For a successful callback, it looks up the pending `payment_ledger` row by `CheckoutRequestID` and pending status. It compares the callback amount with the pending amount. For the normal parent subscription row, it calls `applyParentPayment` with the parent phone and the school ID stored on that pending ledger row. It then marks the ledger `STK_COMPLETED`, records the receipt and commits the transaction.

The school-specific secret callback URL resolves a callback key to a school before passing the school context to the common handler. The callback's checkout ID is the correlation key back to the pending payment. The school ID on the pending record is therefore available to the handler even when the callback URL itself is the platform-level callback.

The handler also supports sponsored parent-account payments and school bulk-payment callbacks; these are distinct payment paths from the normal parent-initiated upgrade.

## 7. Subscription allocation

The main subscription logic is in `lib/subscriptions.js`.

For a normal parent payment:
- `resolveParentIdentity` resolves the parent profile/account from the phone number.
- `getBillableSchoolIds` obtains schools with active linked children where the parent is responsible for the subscription.
- `resolveParentSchool` validates a requested school against those billable schools. If there is exactly one billable school it can resolve automatically; if there are multiple, a school must be selected. It does not silently allocate payment to the first school.
- `getTermPrice` counts active children at the selected school and calculates the school-scoped amount.
- `applyParentPayment` validates the confirmed amount, calculates the number of terms covered and any remaining prepaid balance, serializes expiry extension by locking the parent profile, and writes a paid `premium_subscriptions` record for that school.

The sponsored-account path, `applySponsoredParentAccountPayment`, accepts a parent account ID and supports cases where a bursar sponsors a parent account that has no phone number. It validates active children at the specified school and creates/updates the subscription against the parent account and school.

## 8. Parent Portal payment confirmation

After the frontend receives `status: pending`, it stores the `checkout_request_id` and polls `GET /api/parents/payment-status` every five seconds, for up to 24 attempts (two minutes).

The poll includes the checkout ID and the parent phone, and carries the verified Bearer session through the API interceptor.

The backend payment-status route is protected by `requireParentSession`. It scopes the ledger lookup to parent profiles belonging to the authenticated parent account (or the session phone for a legacy path), then checks the payment state:
- `STK_COMPLETED` → `completed`
- `STK_PAID_UNAPPLIED` → `paid_unapplied`
- `STK_CANCELLED`, `STK_TIMEOUT`, `STK_FAILED` → `failed`
- `STK_PENDING` → `pending`, with an optional Daraja STK query when configured

When completed, the frontend refreshes the consolidated account dashboard after a short delay so it can display the updated school-specific entitlement.

## 9. Daraja integration configuration currently visible in source

The normal Parent Portal upgrade calls `mpesa.stkPush(phone, totalDue, accountRef, 'Education')` in `routes/parents.js`.

The implementation in `services/mpesa.js` reads platform-level environment variables:
- `MPESA_CONSUMER_KEY`
- `MPESA_CONSUMER_SECRET`
- `MPESA_PASSKEY`
- `MPESA_SHORTCODE`
- `MPESA_ENV`
- `MPESA_TILL_NUMBER`

The current checked-in implementation uses `CustomerBuyGoodsOnline`, sets `BusinessShortCode` from `MPESA_SHORTCODE`, sets `PartyB` from `MPESA_TILL_NUMBER`, and sends the callback URL (optionally the school's secret callback URL when a callback key is supplied). In production, the implementation currently treats a missing `MPESA_TILL_NUMBER` as missing production credentials.

This section records what is in the checked-in source only. It does not establish which environment values are present on the live server or prove that the deployed runtime is identical to this branch. The operator has reported that live STK prompts are successfully reaching their phone; that operational report is noted separately from this source inspection.

## 10. Other payment paths must not be conflated

The backend also contains:
- A public legacy C2B confirmation route (`/v1/payments/mpesa`) with a separate legacy parent-premium handling path.
- School-specific C2B callback routes.
- Vendor/Bazar STK collection at `/v1/payments/stkpush`, explicitly documented in the route as intended for Bazar subscription collection rather than normal school fee collection.
- Sponsored parent-account subscription payments.
- School-paid bulk subscriptions.

These paths have different request origins, correlation records and allocation logic. They must be understood independently; findings about one path should not automatically be attributed to the Parent Portal upgrade flow.

## 11. Current understanding and review boundaries

Established from source:
- Parent identity comes from OTP verification and the consolidated parent account session.
- The Parent Portal dashboard is consolidated across all linked schools.
- Subscription entitlements and parent-initiated charges are school-scoped.
- The selected school identifies the subscription target; it does not identify the parent.
- The normal Parent Portal upgrade route creates a pending ledger row before STK Push and correlates the callback using Daraja's checkout request ID.
- The callback applies the payment using the school ID on the pending payment record.
- The portal polls a protected status endpoint and refreshes the account dashboard after confirmation.

Not yet established:
- Whether the production deployment exactly matches the reviewed `main` and `master` source revisions.
- Which exact Daraja shortcode/transaction configuration is active in the production environment.
- Production database state, callback delivery history, and actual ledger/subscription rows for a real transaction.
- Full runtime behaviour under network timeouts, callback retries, and concurrent requests.
- End-to-end test results against the production Parent Portal and Safaricom.

**No code changes to the payment system have been made as part of this understanding exercise.**
