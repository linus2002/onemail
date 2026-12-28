-- Ninth audit, calendar, tasks, notes and contacts. Small, quick changes only; written to be safe to apply twice.
--
-- A repeating task remembers the next one its completion created, so completing it again (after reopening it)
-- doesn't create a second one. Nullable, no default: no table rewrite.
ALTER TABLE "tasks" ADD COLUMN IF NOT EXISTS "next_task_id" uuid;
