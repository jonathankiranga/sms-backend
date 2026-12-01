-- Move teacher identity and school-membership synchronization to Node.js.
-- Run after deploying the application version that uses lib/identity.js.
-- Parent-profile and student-parent triggers are intentionally untouched.

DROP TRIGGER IF EXISTS trg_teacher_before_insert;
DROP TRIGGER IF EXISTS trg_teacher_after_insert;
DROP TRIGGER IF EXISTS trg_teacher_after_update;
