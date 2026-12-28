-- Tenth audit, calendar. Written to be safe to apply twice.
--
-- Invitation copies remember the organizer's own cancelled dates (EXDATE) as last received, apart from the dates
-- the person declined on their own, so a date the organizer restores shows again. Constant default: no table rewrite.
ALTER TABLE "events" ADD COLUMN IF NOT EXISTS "organizer_exdates" jsonb DEFAULT '[]'::jsonb NOT NULL;
