-- ==============================================================================
-- Migration 014: Include Course Code in Active Subjects Unique Scope
-- Allows multiple distinct courses with different course codes (e.g. FHC121,
-- FHC122, GNS201, GNS202) to share the same short title/prefix within the same
-- level, semester, and department during bulk curriculum or results imports.
-- Idempotent & 100% non-destructive to existing records.
-- ==============================================================================

ALTER TABLE subjects DROP CONSTRAINT IF EXISTS subjects_school_id_name_key;

DROP INDEX IF EXISTS idx_subjects_active_scope_unique;

CREATE UNIQUE INDEX IF NOT EXISTS idx_subjects_active_scope_unique
  ON subjects (
    school_id,
    LOWER(name),
    COALESCE(UPPER(code), ''),
    COALESCE(class_id, ''),
    COALESCE(semester_tag, ''),
    LOWER(COALESCE(department, ''))
  )
  WHERE (is_deleted = 0 OR is_deleted IS NULL);
