-- Remove legacy per-feature parent/student permissions.
-- Safe for both upgraded databases (where the columns may exist) and clean
-- installs (where the baseline schema no longer creates them).
-- Parent Portal access is governed by the child's school subscription;
-- the active parent/student relationship continues to scope child access.

SET @drop_parent_results_permission = IF(
  EXISTS (
    SELECT 1
    FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'parent_student_relationships'
      AND COLUMN_NAME = 'can_view_results'
  ),
  'ALTER TABLE parent_student_relationships DROP COLUMN can_view_results',
  'SELECT 1'
);
PREPARE drop_parent_results_permission_stmt FROM @drop_parent_results_permission;
EXECUTE drop_parent_results_permission_stmt;
DEALLOCATE PREPARE drop_parent_results_permission_stmt;

SET @drop_parent_fees_permission = IF(
  EXISTS (
    SELECT 1
    FROM information_schema.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE()
      AND TABLE_NAME = 'parent_student_relationships'
      AND COLUMN_NAME = 'can_view_fees'
  ),
  'ALTER TABLE parent_student_relationships DROP COLUMN can_view_fees',
  'SELECT 1'
);
PREPARE drop_parent_fees_permission_stmt FROM @drop_parent_fees_permission;
EXECUTE drop_parent_fees_permission_stmt;
DEALLOCATE PREPARE drop_parent_fees_permission_stmt;
