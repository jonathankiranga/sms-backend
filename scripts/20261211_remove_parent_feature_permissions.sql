-- Remove per-feature parent/student permissions.
-- Parent Portal access is governed by the subscription entitlement; the
-- parent/student relationship continues to scope which children are visible.
ALTER TABLE parent_student_relationships
  DROP COLUMN can_view_results,
  DROP COLUMN can_view_fees;
