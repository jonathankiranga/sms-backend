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


---

## 12. Parent OTP request, verification and account consolidation — detailed sequence

Reviewed directly in `routes/parents.js` and the Parent Portal's `src/utils/api.js`.

### OTP request

- The frontend accepts one identifier. `requestParentOtp()` classifies it as email when it contains `@`; otherwise it sends it as a phone number.
- The backend normalizes Kenyan phone formats to the canonical `2547...` / `2541...` representation and lowercases/trims email.
- It resolves contacts through `parent_account_contacts`, with a compatibility lookup through `parent_profiles` joined to `parent_accounts`.
- If both phone and email are submitted and resolve to different parent accounts, the backend returns HTTP 409 rather than silently combining them.
- A legacy caller may include `school_id`; if supplied, the backend filters candidate accounts to those with an active relationship to an actively enrolled student at that school. The current frontend request sends only the identifier, so school selection happens after OTP.
- It creates an `otp_sessions` row with a generated session ID and four-digit code, initially unverified, with a five-minute expiry. The row records the resolved parent account and optional school context.
- Email OTP delivery uses `messaging.sendEmailOtp`; phone delivery uses `messaging.sendOtp`. If delivery fails, the just-created OTP session is deleted and the API returns 503.
- In `server.js`, parent OTP requests are subject to a rate limiter of 10 requests per 15-minute window.

### OTP verification and consolidation

- Verification requires `session_id` and `code`, and accepts only a matching, unverified, unexpired OTP session.
- A matching code whose session has expired returns HTTP 410; an invalid code returns HTTP 401.
- Verification then starts a database transaction. The verified contact (email or phone) is used to find matching parent accounts.
- When multiple legacy accounts match the verified contact, the code chooses the lowest account ID as the surviving account and consolidates the other account records into it. The inspected transaction migrates parent-student relationships and contacts, transfers prepaid balances to the canonical parent profile, updates parent-profile and OTP-session account references, then deletes the duplicate relationship/contact/account rows.
- Contact verification metadata is updated only after the OTP has been proven.
- The selected OTP session is marked verified and its expiry is extended to four hours.
- After commit, the backend returns the consolidated account ID, canonical phone, parent name, active linked-child count and the list of schools containing active linked children.

This is an important part of the design: a contact match is used to locate candidate accounts before sending a code, but consolidation is performed in the OTP verification transaction after the contact has been proven.

## 13. Parent Portal session lifecycle and school selection

The frontend keeps the verified session ID in `sessionStorage` under `parent_session_id`. The API request interceptor attaches it as a Bearer token to API calls. The frontend also stores the canonical phone and account ID for restoring the portal view.

On a page refresh:
- The component checks for both `parent_phone` and `parent_session_id`.
- If either is absent, it clears the saved phone/account context and returns to sign-in.
- If both exist, it requests the consolidated account dashboard and restores the child/school data.
- If the dashboard request fails, it clears the stored session context and displays a sign-in-again message.

After OTP verification, the frontend requires at least one returned linked school. The parent chooses one of those schools. The selected school is stored as the portal's current school context, while the dashboard fetch remains `GET /api/parents/account-dashboard`, which returns the family-wide list. Thus, the school choice does not narrow the consolidated child list or redefine the authenticated parent identity.

The API client also has a server-wakeup retry path: on a first network/timeout error it checks `/health`, waits for the backend to become ready, then retries the failed API request once. This is frontend connection-recovery behaviour, not part of parent authentication itself.

## 14. Parent-facing learner information and access boundaries

### Consolidated dashboard

`GET /api/parents/account-dashboard` is the current consolidated family dashboard path. The dashboard response supplies the active children, school groupings, relationship permissions, last attendance summary, last payment summary and per-school subscription information.

### Academic records

`GET /api/parents/academic-records/:phone` is protected by `requireParentSession`. For a global parent account it retrieves active children through `parent_student_relationships` and requires `can_view_results = 1`. The legacy path uses `student_parent_map`.

For each child, the route builds:
- Current-term learning-area results from both `assessment_results` and `exam_results`.
- A learning-area performance level using the stored performance level where available, with rubric-based mapping from that row's score/out-of value as a fallback.
- Archived year/term groupings based on the years and terms that actually have assessment or exam data.

The route's level aggregation uses the configured CBC levels (EE, ME, AE, BE) and the dominant/highest achieved level logic in the implementation. It does not calculate a conventional average mark to produce the parent-facing learning-area level.

### Attendance history

`GET /api/parents/:student_id/attendance` requires a verified consolidated parent account. It confirms that the requested learner has an active relationship to that account and is actively enrolled. It then returns attendance rows newest-first with pagination (default 30, maximum 100 per page). The frontend loads the first page when attendance history is expanded and requests subsequent pages on demand.

### Fee statement

The Parent Portal calls `GET /api/fees/statement/:student_id/:term/:year`. In `routes/fees.js`, the statement access middleware:
- Resolves the learner and its school.
- Allows a parent session when the account has an active relationship to that learner/school with `can_view_fees = 1`.
- Also allows an appropriately authorized active school staff member belonging to that learner's school.

The statement is calculated from the school's fee structures and applicable class/student fee assignments, including waivers. Payments are summed from non-reversed `payment_ledger` rows for that student, school, term and academic year. The response includes fee items, total due, total paid, balance, unpaid percentage and school contact details.

### Report-card PDF

The frontend separately calls the assessment report endpoint through `getAcademicReport()` and uses `src/utils/pdfExport.js` to generate the downloadable PDF. The frontend checks the child's `premium_active` flag before initiating the report download. The exact report endpoint's authorization and data rules are maintained by the assessment route and its middleware; this needs to be followed separately from the parent academic-records endpoint.

## 15. Backend route composition relevant to the parent journey

In `server.js`, the backend mounts:
- `/api/parents` → `routes/parents.js`
- `/api/assessments` → `routes/assessments.js`
- `/api/fees` → `routes/fees.js`
- `/v1/payments` → `routes/payments.js`

The parent OTP request endpoint has its own rate-limit middleware. The parent router itself owns the parent OTP/session middleware used by its protected endpoints. The fee router has separate staff authorization for fee administration and a dedicated parent-or-staff authorization path for fee statements. The assessment router applies `requireAssessmentAccess` at router level, so its access rules must be understood from `lib/staffAuth.js` rather than assumed to be identical to the parent router's middleware.

This distinction matters when tracing a user journey across multiple routers: the frontend may present one family portal, but the backend deliberately has separate route modules and authorization logic for parent data, academic reports and fee statements.

## 16. Additional source review boundaries

The review so far establishes the parent-facing source paths and the main backend route mounts. It does not yet establish:
- The complete Headteacher UI workflow for creating/updating parent contact details and parent-student relationships.
- The exact production data state for duplicate parent accounts, contact verification, relationship permissions or legacy mappings.
- Whether all live frontend assets and deployed backend files exactly match the reviewed GitHub branches.
- The complete authorization and data-selection rules for the assessment PDF endpoint and all other school/staff workflows.

**Review progress:** Parent OTP and account consolidation, session lifecycle, consolidated dashboard, subscription initiation, callback allocation, parent academic records, attendance history and fee statement paths have now been traced from the relevant source files. No application logic was changed.


### Assessment report-card authorization — traced through `lib/staffAuth.js`

The Parent Portal's report PDF request is handled by the assessment router, which applies `requireAssessmentAccess` to its routes. That middleware reads the verified OTP session and has a parent-specific branch for GET requests to `/report/:student_id/...`.

For a parent session, the middleware:
- Requires an active `parent_student_relationships` row for the requested learner and the authenticated `parent_account_id`, with `can_view_results = 1`.
- Resolves the learner's school and its `premium_payment_model`.
- Allows the report without a parent-paid subscription when the school payment model is `school`.
- Otherwise requires a paid, unexpired `premium_subscriptions` row for that parent account and the learner's specific school.
- Sets the parent-session context and allows the report route to continue only after those checks.

For non-parent report access, it resolves an active staff identity and applies the staff role and school-scope checks. The middleware therefore separates parent report access from staff access, and the parent entitlement check is school-specific rather than relying only on a profile-wide premium flag.

This completes the source trace for the Parent Portal's academic report PDF access path. It is distinct from `GET /api/parents/academic-records/:phone`, which returns the portal's learning-area summary/archive data and uses the relationship's `can_view_results` permission but does not apply the report-PDF premium gate in that route.


## 17. School administration access and route mounting

The backend mounts the school administration router at `/api/school-head` and the parent router at `/api/parents` in `server.js`. The router paths described below are relative to those prefixes.

The school administration router uses staff-session authorization:
- `requireSchoolManager` accepts an active staff membership whose role is `head` or `school_admin`, and whose `school_id` matches the school in the URL.
- The school manager check is performed within the individual school-management routes, including parent contact and parent-student relationship operations.
- The separate `requireHead` helper is stricter and accepts only the `head` role. It is used by headteacher-only operations elsewhere in the router.

The server attaches the MySQL connection pool to each request as `req.db`. It also applies an OTP request rate limiter to `/api/parents/request-otp`. Parent account routes use their own `requireParentSession` middleware; this is separate from staff-session authorization.

## 18. How school administration creates and maintains parent links

### Parent and student lists

The school manager can retrieve:
- `GET /api/school-head/:schoolId/parents`: parent accounts associated with relationships in that school, including parent name, canonical phone, primary email, email verification timestamp, active/inactive linked-student counts, and active student names.
- `GET /api/school-head/:schoolId/students`: school students with class name and the primary active parent account ID and primary email, where present.
- `GET /api/school-head/:schoolId/parents/:parentAccountId/students`: relationship records for one parent in that school, including learner, admission number, class, relationship type, primary flag, result/fee permissions and relationship status.

The list of parent accounts is school-scoped through `parent_student_relationships`; it is not a separate unrelated directory of contacts.

### Linking an existing parent to another learner

`POST /api/school-head/:schoolId/parents/:parentAccountId/students` links an existing parent account to an existing student in the same school. It does not create a new parent account.

The request can specify:
- `student_id`
- `relationship_type` (accepted values include Parent/Guardian, Mother, Father, Guardian, Grandparent and Other)
- `is_primary`
- `can_view_results`
- `can_view_fees`

The route validates both the parent account and the student against the school, then writes the school-scoped `parent_student_relationships` record. If the relationship is primary, it first clears the primary flag for the other parent relationships for that learner in that school. It also creates the corresponding legacy `student_parent_map` phone mapping when the parent account has a canonical phone.

### Deactivating a parent–learner link

`DELETE /api/school-head/:schoolId/parents/:parentAccountId/students/:studentId` deactivates the relationship and clears its primary flag. It does not delete the parent account or student. The route also removes the matching legacy phone-to-student mapping so the legacy phone-based portal path does not continue to see that relationship.

### Creating a student with a parent phone

`POST /api/school-head/:schoolId/students` accepts the student details plus optional `parent_phone` and `parent_name`.

When a parent phone is supplied, the backend:
1. Normalizes the Kenyan phone number.
2. Creates or reuses the global parent account for that canonical phone.
3. Creates or reuses the legacy `parent_profiles` row and associates it with the account, rejecting a conflicting profile association.
4. Adds the phone to `parent_account_contacts` if not already present.
5. Creates the legacy `student_parent_map` entry.
6. Creates an active `parent_student_relationships` entry for the new student and school.

This is an inline parent-linking path during student creation. The separate Parents & Contacts operations are used to link an already-existing parent account to an already-existing learner.

## 19. Parent email lifecycle in school administration

The source provides two school-manager paths for maintaining a parent's email.

1. `PUT /api/school-head/:schoolId/parents/:parentAccountId/contact` updates or removes the email directly on a parent account. It checks that the parent account has a relationship in the specified school, validates email syntax, rejects an email already assigned to a different parent account, updates the legacy profile email field, and writes/removes the corresponding `parent_account_contacts` email contact. A newly saved email has `verified_at = NULL`.
2. `PUT /api/school-head/:schoolId/students/:studentId` can accept `guardian_email`. It resolves the learner's active primary parent account and updates that account's email contact. If the learner has no active primary parent link, the route directs the operator to link the parent in Parents & Contacts first. Changing the email resets its verification timestamp; sending an empty email removes the account's email contact.

The first path is account-oriented and is the direct contact-management operation. The second is available from the student edit workflow but deliberately relies on an existing primary parent-account relationship. The email is associated with the parent account, not stored as an independent student email.

The school manager can send the portal access link through:
`POST /api/school-head/:schoolId/parents/:parentAccountId/send-portal-link`.

That operation requires the parent to be actively linked to an active student in the school and to have a registered primary email. It sends the portal URL to that email through the messaging service. It does not itself verify the email or sign the parent in; OTP remains the authentication mechanism.

## 20. Parent Portal learning and attendance views

The Parent Portal frontend API client calls the backend for the consolidated account dashboard, legacy phone dashboard/school list, subscription status, payment status, academic records and attendance. The active consolidated dashboard and newer account-based routes use the verified parent session.

### Academic records

`GET /api/parents/academic-records/:phone` requires a verified parent session. For a consolidated parent account, the backend retrieves active linked learners through `parent_student_relationships` and requires `can_view_results = 1`. A legacy phone-mapping branch remains for older sessions.

For each learner, the endpoint combines current-term assessment results and exam results by learning area. It uses recorded CBC performance levels where available and can map an individual score against the school's configured rubric when a recorded level is absent. The response includes archived year/term data where historical records exist. The implementation explicitly uses performance levels rather than averaging results into a single score.

### Attendance history

`GET /api/parents/:student_id/attendance` requires a consolidated parent account. It verifies that the requested learner is actively linked to the authenticated parent account and is actively enrolled before returning attendance records. The response is paginated newest-first, with a default page size of 30 and a maximum of 100 records per page.

The Parent Portal UI exposes attendance history per learner and a control to load older pages. The consolidated dashboard also provides attendance/payment summary information for the learner cards.

### Parent-facing feature boundary established so far

From the routes and frontend inspected in this pass, the parent-facing functions confirmed are:
- OTP sign-in and consolidated family/school dashboard.
- School-specific subscription purchase and payment confirmation.
- Learner academic records, including current and archived performance-level views.
- Learner attendance history.
- Dashboard-level fee/payment summary information.

The fee statement and assessment report-card PDF paths are documented in the earlier sections of this file. Additional parent-facing modules, if any, remain to be traced rather than assumed from the dashboard summary.

## 21. Source revisions reviewed in this pass

- Backend repository: `jonathankiranga/sms-backend`, branch `main`.
- `routes/parents.js`: blob `9d494c712f2e863870b2806ab3f4ae32ff366e7a`.
- `routes/schoolHead.js`: blob `1dcb68c3b96a4cbfbba6b14941e467a68c85ae1b`.
- `server.js`: blob `d4ebd3f75b227030bf9a0719badf5109a50d6b5d`.
- Parent frontend: `jonathankiranga/parent-frontend`, branch `master`.
- `src/pages/ParentPortal.jsx`: blob `35e9be871eca5212fd066c95dd531ea66c35d332`.
- `src/utils/api.js`: blob `b8b9ba13216e59525d1e81b98dce37b0506dfc98`.

These are source revisions observed during this review. They do not establish the exact code revision deployed in production.

**Review status:** Parent identity, parent-to-student relationship management, email lifecycle, parent academic records and attendance routes have now been traced at source level. The next learning areas are the school-side frontend screens for Parents & Contacts, and the student lifecycle/import paths that create or alter parent relationships. No business-logic code has been changed.


## 22. Location of the school-management frontend

The backend repository's `headteacher/headteacher.html` is not the current Headteacher application. It is a small placeholder page stating that the Headteacher UI has moved to a dedicated frontend application and that the frontend authenticates through the OTP/session flow before calling the `/api/school-head` endpoints.

Therefore, the backend repository alone is insufficient to document the actual Parents & Contacts screens, student edit form, and school-management navigation. The API contracts and data operations are now documented above, but the corresponding frontend repository still needs to be identified and reviewed before describing the complete user interface. I will not infer the screen layout from API route names.


## 23. Subscription feature audit — scope and source revisions

This pass specifically evaluates the Parent Portal parent-paid subscription flow, not every school fee, Bazar, vendor, sponsored-parent or school-paid payment route. The main path traced is:

1. Authenticated parent selects a school in the Parent Portal.
2. `POST /api/parents/upgrade` verifies the phone against the OTP session and requires an explicit school ID.
3. Backend resolves the parent's canonical phone and counts active linked learners at that school.
4. Server reads the configured `app_settings.premium_price` and calculates the amount; browser-supplied amount is not trusted.
5. Backend checks whether prepaid credit can activate a term, otherwise creates a pending `payment_ledger` row with the selected school ID.
6. Backend sends Daraja STK Push and stores the returned `CheckoutRequestID`.
7. Daraja callback is correlated to the pending ledger row, callback amount is checked, and the subscription is applied.
8. Parent Portal polls payment status and refreshes the consolidated dashboard.
9. Assessment report access checks the paid subscription for the learner's school, unless the school pays.

Source files reviewed in this audit:
- `routes/parents.js` — blob `9d494c712f2e863870b2806ab3f4ae32ff366e7a`.
- `routes/payments.js` — blob `b530a3570a6022631a6d41820092df1889277ec8`.
- `lib/subscriptions.js` — blob `f4edbff22bb27ee4aac7669c2340f8a3665464e5`.
- `lib/premium-pricing.js` — blob `6e3112022670191be0863cdc984fbeab1c80aa60`.
- `lib/mpesa-callback.js` — blob `e0d2fcf80e7547b2b0a62e14d54125b37744bbff`.
- `services/mpesa.js` — blob `09e809a823e8bcf48ea330e3205b1bc4b5bbb900`.
- `lib/config.js` — current source fetched during this review.
- `scripts/20260728_premium_subscriptions.sql` — blob `46af34424a5a0716af2ca445c9209a4d97afca70`.
- `scripts/20261128_mpesa_callback_idempotency.sql` — migration fetched during this review.
- `scripts/20261130_bazar_sponsored_parent_subscriptions.sql` — migration fetched during this review.
- Parent Portal `src/pages/ParentPortal.jsx` — blob `35e9be871eca5212fd066c95dd531ea66c35d332`.

## 24. Subscription safeguards confirmed in source

The following are genuine controls in the current source, not assumptions:

- Parent-initiated upgrade requires a verified parent session and the supplied phone must match the session phone.
- The parent must select a school. The backend validates active linked learners within that school and does not allocate a global multi-school payment to an arbitrary first school.
- Price is read server-side from `app_settings.premium_price`; missing, non-integer, non-positive or invalid configuration fails closed.
- Parent-initiated charge amount is calculated server-side from the configured price and active learner count in the selected school.
- School-paid mode is checked before charging the parent.
- Callback processing is correlated by Daraja `CheckoutRequestID`; successful callbacks require a positive amount and receipt.
- Callback amount is checked against the pending ledger amount; school context is also compared where callback route context is supplied.
- The callback event is locked by checkout ID in a transaction. A completed callback is acknowledged without applying the subscription again.
- Migration `20261128_mpesa_callback_idempotency.sql` creates a primary key on checkout ID and a unique key on M-Pesa receipt number.
- Subscription allocation and callback status updates are performed in the callback transaction. An allocation failure rolls back and leaves the callback retryable/unmatched rather than acknowledging it as applied.
- Prepaid activation debits the wallet and creates the subscription and ledger record inside a database transaction.
- Subscription expiry extension uses the later of the current time and the existing unexpired school subscription expiry, then advances through configured school term boundaries.
- The assessment report middleware checks parent relationship permission and the subscription for the learner's specific school; it does not rely solely on a profile-wide premium flag.
- The subscription tests include school-scope, multi-school selection, underpayment, early renewal, sponsored-account and prepaid-balance cases.

These safeguards are substantial. They do not, by themselves, establish that every timing, database-state and production configuration scenario is correct.

## 25. Confirmed subscription/payment concerns requiring resolution

### 25.1 STK query can tell the browser "completed" before the subscription has been applied

In `GET /api/parents/payment-status`, when the ledger still says `STK_PENDING`, the backend can query Daraja. If Daraja returns `ResultCode = 0`, the route immediately returns `{ status: 'completed' }`.

That branch does not:
- lock and retrieve the pending ledger row for allocation;
- call `applyParentPayment`;
- mark the ledger `STK_COMPLETED`;
- mark the callback event completed; or
- verify that a paid `premium_subscriptions` row now exists.

The Parent Portal treats `status === 'completed'` as subscription activation, displays a success message, and sets its premium state before refreshing the dashboard. The dashboard refresh may later correct the entitlement state, but the success message has already been displayed.

This creates a real reconciliation gap if Daraja confirms payment but the callback has not yet successfully applied it. In particular, if callback allocation failed and the callback remains `unmatched`, the STK query can still report completed while the subscription is not active. The callback error path does not set the ledger to `STK_PAID_UNAPPLIED`; it leaves the ledger pending and the callback unmatched. The status endpoint's `paid_unapplied` response branch therefore does not cover this parent STK-query-success case.

**Assessment:** Confirmed source-level consistency gap. Daraja confirmation and subscription activation are being treated as equivalent in this polling branch, although they are separate states.

### 25.2 Subscription allocation recalculates the purchase price and learner count after payment

At initiation, `routes/parents.js` calculates the ledger amount from the current configured price and the active linked learner count. It persists the total amount and school ID, but does not persist the price-per-child or billable learner-count snapshot used for that quote.

When the callback arrives, `applyParentPayment` calls `getTermPrice` again. That function re-reads both the current configured price and the current active linked learner count. It then compares the confirmed amount against this newly calculated term price.

Consequently, if the configured price or active learner relationships change between STK initiation and callback processing, the amount originally accepted by Daraja can be rejected by the allocation logic. The callback transaction then rolls back and remains unmatched, even though the parent paid the original ledger amount. A later retry will continue to recalculate against the changed values until the discrepancy is resolved.

**Assessment:** Confirmed design risk. The pending transaction does not preserve all billing inputs needed to reproduce the original purchase decision. This requires a defined policy for whether the initiation-time quote or callback-time learner state governs the paid transaction.

### 25.3 Unauthenticated premium-status endpoint exposes account and wallet information

`GET /api/parents/premium-status/:phone` is registered without `requireParentSession`. Its response includes registration/premium state, expiry, child count, subscription total and `prepaid_balance`.

The route comment says it is intended for the pre-login renewal/locked UI, which explains why it is unauthenticated, but the prepaid wallet balance and account subscription details are still returned based only on a supplied phone number.

**Assessment:** Confirmed information-disclosure concern. The endpoint should be assessed separately for the minimum information genuinely needed before OTP and whether wallet balance/expiry should be withheld until authentication.

### 25.4 Daraja transaction-type configuration differs from the stated deployment requirement

The checked-in `services/mpesa.js` uses `TransactionType: 'CustomerBuyGoodsOnline'`, sets `PartyB` from `MPESA_TILL_NUMBER`, and treats that till number as mandatory in production. The checked-in `.env.example` also documents `MPESA_TILL_NUMBER`.

The user previously specified that the intended Daraja configuration uses `MPESA_SHORTCODE=7080627` and asked not to rely on `MPESA_TILL_NUMBER`. This is a mismatch between the requested configuration and the checked-in implementation. The correct Daraja transaction type and PartyB value must match the actual shortcode product configured by Safaricom; this cannot be safely inferred from the shortcode alone.

The user has previously reported receiving live STK prompts, so this source observation does not prove that the deployed flow is currently unable to initiate payments. It does mean the repository implementation and the stated configuration requirement have not yet been reconciled.

## 26. Payment test-suite reliability

The repository's `tests/mpesa-callback.test.js` contains two statically identifiable problems in its current form:

1. Its `fakeDb` helper destructures an object parameter, but the delayed-callback test calls `fakeDb(null, [], [...])`. Passing `null` to that destructuring parameter throws a `TypeError` before the callback test can run.
2. The helper looks for the exact SQL substring `SELECT txn_id, parent_phone, amount, school_id FROM payment_ledger`. The current callback implementation selects `parent_account_id` between `parent_phone` and `amount`, so that fake database matcher does not recognise the current query and does not return the configured pending rows.

These are defects in the test harness, not proof that the live callback implementation itself fails. They do mean the callback tests cannot currently be treated as reliable evidence that the current callback path passes.

The GitHub Actions workflow `Backend tests` was observed failing for the latest documentation-only commit `e817693dff0f3cdbf94176c479659a4695f68543`. GitHub reported a failed job with no step details available through the retrieved job record; the job log download was unavailable. The failure cause is therefore not established from that run, and it must not be attributed to the subscription tests without a usable log or a fresh local run.

## 27. What is and is not proven

**Established from source:** the main parent-paid flow has strong school scoping, server-side pricing, callback correlation, receipt uniqueness, transaction handling and school-specific report entitlement checks.

**Not yet established:** successful end-to-end execution against the actual deployed database and live Daraja account; whether production environment variables and transaction type match the intended Safaricom shortcode product; whether the deployed schema has all required migrations/indexes; and whether the full automated test suite passes.

**Current audit conclusion:** the subscription feature cannot be certified as 100% sound from the reviewed source. The STK-query/activation state gap and the callback-time repricing/recount issue are material items requiring resolution. The unauthenticated premium-status response and Daraja configuration mismatch also require review. No application code has been changed during this audit.


## 28. Focused review: callback receipt, duplicate payment and subscription access

The user clarified the audit objective: STK Push initiation and the parent's cancellation response have already been tested by the user. The remaining focus is the M-Pesa callback, preventing a parent from paying twice for the same subscription, and preventing access to subscription-protected features without an active subscription.

### 28.1 What the callback handler does protect

For a successful STK callback, `handleStkCallback`:
- Parses the Daraja `CheckoutRequestID`, result code, amount, receipt and phone metadata.
- Requires a valid positive amount and a receipt for a success result.
- Inserts one durable event per checkout ID in `mpesa_stk_callbacks`.
- Locks that event row with `SELECT ... FOR UPDATE`.
- Checks that the receipt is not associated with a different checkout ID.
- Finds pending ledger rows by the same checkout ID and locks them.
- Checks callback amount against the pending ledger amount.
- Applies the subscription and updates the payment ledger in the same transaction.
- Marks the callback event completed and commits.
- A later callback for an already completed checkout ID is acknowledged without applying the subscription again.
- If the pending ledger row is not yet visible or allocation fails, the callback is retained as unmatched and the handler returns a retryable non-2xx response.

The migration `20261128_mpesa_callback_idempotency.sql` gives `mpesa_stk_callbacks.checkout_request_id` a primary key and makes `mpesa_receipt_number` unique. This is the correct basic pattern for idempotency at the callback/checkout level.

**Conclusion for duplicate callback delivery:** the source implements a credible once-per-checkout callback guard. It protects repeated delivery of the same Daraja checkout callback, including serialized concurrent deliveries, assuming the migration is present in the deployed database and the transaction uses InnoDB.

### 28.2 What it does not protect: two separate STK checkout requests

The parent upgrade route `POST /api/parents/upgrade` validates the parent session, selected school and active linked children, and calculates the amount server-side. However, before inserting a new pending ledger row and issuing STK Push, it does not check:
- whether the parent already has an active paid subscription for that school;
- whether there is already an outstanding `STK_PENDING` payment for the same parent and school; or
- whether another request is concurrently initiating a subscription payment for the same parent and school.

Each accepted request creates a new transaction reference and a new pending ledger record. A separate STK request receives a separate `CheckoutRequestID`, so the callback idempotency key does not consider it a duplicate of the first payment.

If both distinct STK requests are paid, both callbacks can be processed. `applyParentPayment` serializes expiry extension by locking the parent profile, but it deliberately extends from the existing expiry. Therefore, the second successful payment can purchase another term (or multiple terms), rather than being rejected as a duplicate payment for the already-covered subscription period.

The Parent Portal UI hides the payment button for a school whose dashboard says `premium_active`, and it keeps the button in a processing state while the current checkout is being polled. That is a user-interface safeguard only. It is not a backend invariant: concurrent tabs, repeated API requests, a retry after a polling timeout, or another client can still call the upgrade endpoint. The backend must enforce the intended duplicate-payment policy itself.

**Conclusion for double payment prevention:** duplicate callback delivery is guarded, but duplicate payment initiation for the same parent/school is not prevented by the current backend. Distinct paid checkouts can both be allocated and extend the subscription. This is a confirmed gap relative to a strict "one charge for one already-covered subscription period" requirement. If advance renewals are intentionally allowed, the business rule must explicitly distinguish a valid advance term purchase from an accidental second pending charge.

### 28.3 Subscription access enforcement is incomplete at API level

The consolidated dashboard calculates `premium_active` separately for each school. The Parent Portal frontend:
- hides the payment prompt for a school marked active;
- labels the academic PDF button as locked when `child.premium_active` is false; and
- prevents the PDF download handler from running when the child is not premium-active.

However, the backend route `GET /api/parents/academic-records/:phone` checks the verified parent session, active parent-student relationship, active enrolment and `can_view_results` permission, but it does not check that the child's school has an active parent-paid subscription or school-paid entitlement. It returns current and archived academic performance data without a premium entitlement check.

The attendance-history endpoint similarly checks the parent session and active relationship, but does not check subscription status. The dashboard itself explicitly documents that children remain visible and that premium gates selected features rather than visibility; it returns child cards, last-attendance summaries and last-payment summaries regardless of subscription state. The frontend also renders CBC learning-progress summaries and attendance controls outside the premium-only PDF button.

Therefore:
- the interface does lock the academic PDF download button for an unpaid school;
- the corresponding academic-records API is not independently locked;
- attendance history is not premium-gated at the backend;
- the parent can still use several dashboard features without paying.

**Conclusion for access control:** if the intended rule is that a parent must not access any Parent Portal functionality without an active subscription, the current implementation does not enforce that rule. If the intended product model is free basic dashboard/attendance with premium-only reports or selected functions, that needs to be treated as an explicit feature boundary; even then, academic-record API access currently bypasses the PDF-only UI lock.

### 28.4 Existing callback test file is not a valid passing test of the current handler

The current `tests/mpesa-callback.test.js` mock does not match the SQL issued by the callback handler:
- Test mock expects `SELECT txn_id, parent_phone, amount, school_id FROM payment_ledger`.
- Handler currently selects `txn_id, parent_phone, parent_account_id, amount, school_id, term, academic_year FROM payment_ledger`.
- The mock therefore does not return the pending ledger rows for the successful callback test, so the handler follows the unmatched/no-pending path instead of applying the payment.
- The delayed callback test calls `fakeDb(null, [], [...])`, but `fakeDb` accepts and destructures one object argument. That invocation throws before the callback handler is exercised.

The tests express useful intended cases (successful callback, cancellation, duplicate completed callback, delayed callback retry, malformed success metadata), but the current mocks need repair before they provide reliable evidence. The GitHub Actions backend-test workflow for the latest audit documentation commit also reports failure; its job logs were unavailable through the GitHub integration, so the overall failure cause is not established here.

### 28.5 Scope and verification boundary

This is a source-level audit of the checked-in backend and Parent Portal frontend revisions listed in sections 23–27. The callback handler was traced through its transaction and database operations, but no real Daraja callback was injected into the live production endpoint and no production database was queried. A successful live STK prompt/cancellation test by the user is acknowledged but does not itself verify callback allocation or entitlement enforcement.

**Focused conclusion:** same-checkout callback retries are designed to be idempotent; separate duplicate STK payment requests are not blocked server-side; and subscription enforcement is not applied consistently to parent-facing APIs. No application code was changed in this review.
