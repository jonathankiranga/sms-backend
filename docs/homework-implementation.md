# CBCSchool Homework — Implementation Progress

**Branch:** `feature/homework-assignments`  
**Status:** Initial text-based assignment workflow committed; not yet release-ready.

## Repositories

- Backend: `jonathankiranga/sms-backend`
- Teacher Portal: `jonathankiranga/teacher-frontend`
- Parent Portal: `jonathankiranga/parent-frontend`

## Implemented in this branch

### Backend

- Added `homework_assignments` and `homework_recipients` tables through additive migration `scripts/20261211_homework_assignments.sql`.
- Added teacher endpoints under `/api/teachers/homework`:
  - Load school-scoped classes, learning areas and active students.
  - List assignments.
  - Create a draft for an entire class or selected students.
  - Retrieve an assignment and recipient/view list.
  - Edit title, instructions and due date.
  - Publish a draft.
  - Withdraw a published assignment.
- Teacher identity and school are derived from the existing `requireStaffSession` middleware. The client does not choose the teacher or school identity.
- Class, learning-area and selected-student IDs are checked against the authenticated staff member's school.
- Added parent endpoint `GET /api/parents/homework?student_id=...`.
- Parent endpoint requires a verified consolidated parent account, an active parent/student relationship, and an active subscription for that child's school (or a school-paid subscription).
- Published assignments only are returned to parents.
- Opening homework records `viewed_at` for the recipient.
- No homework-specific permission flag was added.

### Teacher Portal

- Added Homework to the teacher dashboard.
- Added a Homework page to create drafts, target a whole class or selected students, publish, withdraw, and see recipient/view counts.
- Reused the existing teacher API client and bearer-session handling.

### Parent Portal

- Added a child-specific Homework panel to each subscribed child's card.
- The panel retrieves only that child's published homework through the authenticated parent API.
- It displays title, learning area, teacher, instructions and due date.
- Homework availability follows the same school-subscription entitlement as every other Parent Portal feature.

## Parent Portal access model

The subscription is the single Parent Portal access boundary. A parent with an active subscription for a child's school can use all Parent Portal features for that child. The active parent/student relationship determines which children the parent can access. The backend enforces both checks; the frontend does not define separate feature entitlements.

The subscription is evaluated against the child's school. A subscription for one school must not unlock another school's Parent Portal.

The baseline MySQL and TiDB schemas no longer create per-feature parent permission fields. The upgrade migration safely removes legacy fields where they still exist.

## Governing access rule

A parent must have both:
1. An active parent/student relationship with the child.
2. An active subscription entitlement for that child's school (or a school-paid subscription).

When both conditions pass, all Parent Portal features are available for that child. No separate feature-level permission checks are used.

## Not yet implemented

1. Image and audio attachments, including secure storage, upload validation, and authorised retrieval.
2. Parent/student submission of completed work. This was deliberately not assumed.
3. Completion workflow and who is authorised to mark an assignment complete. This remains a product decision.
4. Edit/withdraw audit history beyond the assignment timestamps/status fields.
5. Notifications.
6. Automated backend and frontend tests, database migration verification, and end-to-end teacher-to-parent testing.

## Verification status

- Source was inspected for the existing teacher session, school membership, parent account, parent/student relationship, subscription and frontend API conventions.
- GitHub commits were created on the feature branches.
- No production database migration has been run.
- No live application/API test has been performed.
- No CI workflow run was returned for the feature-branch commits.
- Do not merge or deploy this branch until the remaining implementation and tests are completed.

## Next implementation steps

1. Confirm the deployment's supported file-storage location and public/private serving pattern before implementing image/audio uploads. The backend currently has no identified upload middleware in the inspected package.
2. Implement attachment metadata and secure file access using that established storage pattern.
3. Complete the Parent Portal media display.
4. Confirm the completion/submission workflow before adding submission tables or UI.
5. Add automated tests for school isolation, recipient resolution, parent relationship isolation, subscription enforcement, draft visibility, publication, withdrawal and view tracking.
6. Run builds/tests and verify the migration against a representative database before requesting merge.
