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
- No `can_view_homework` permission or independent feature-rights model was introduced.

## Parent feature permissions removed

- Removed `can_view_results` and `can_view_fees` from the parent/student relationship contract.
- Parent Portal academic progress and report actions are no longer conditionally hidden by per-feature relationship flags.
- Parent account consolidation no longer copies or merges these flags.
- Academic-record lookup no longer filters children by `can_view_results`.
- The baseline schema no longer creates these columns.
- Upgrade migration: `scripts/20261211_remove_parent_feature_permissions.sql`.
- The active parent/student relationship still scopes the parent's children; the school subscription remains the single Parent Portal entitlement.

## Governing access rule

A subscribed parent has access to all Parent Portal features. There are no per-feature permissions or restrictions. The subscription entitlement is evaluated for the school to which the child belongs. A subscription for one school must not unlock another school's homework.

The existing active parent/student relationship remains the boundary for which children a parent may access.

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
