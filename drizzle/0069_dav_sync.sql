CREATE TABLE "dav_changes" (
	"seq" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "dav_changes_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"collection" text NOT NULL,
	"name" text NOT NULL,
	"deleted" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "dav_resources" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"collection" text NOT NULL,
	"name" text NOT NULL,
	"uid" text,
	"raw" text NOT NULL,
	"dav_version" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "dav_sync_state" (
	"id" integer PRIMARY KEY DEFAULT 1 NOT NULL,
	"floor" bigint DEFAULT 0 NOT NULL
);
--> statement-breakpoint
ALTER TABLE "contacts" ADD COLUMN "uid" text;--> statement-breakpoint
ALTER TABLE "contacts" ADD COLUMN "dav_name" text;--> statement-breakpoint
ALTER TABLE "contacts" ADD COLUMN "dav_version" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "contacts" ADD COLUMN "dav_raw" text;--> statement-breakpoint
ALTER TABLE "contacts" ADD COLUMN "dav_raw_version" integer;--> statement-breakpoint
ALTER TABLE "events" ADD COLUMN "dav_name" text;--> statement-breakpoint
ALTER TABLE "events" ADD COLUMN "dav_version" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "events" ADD COLUMN "dav_raw" text;--> statement-breakpoint
ALTER TABLE "events" ADD COLUMN "dav_raw_version" integer;--> statement-breakpoint
CREATE INDEX "dav_changes_collection_idx" ON "dav_changes" USING btree ("collection","seq");--> statement-breakpoint
CREATE UNIQUE INDEX "dav_resources_name_idx" ON "dav_resources" USING btree ("collection","name");--> statement-breakpoint
CREATE INDEX "contacts_dav_name_idx" ON "contacts" USING btree ("owner_user_id","dav_name");--> statement-breakpoint
CREATE UNIQUE INDEX "events_dav_name_idx" ON "events" USING btree ("calendar_id","dav_name");--> statement-breakpoint
-- CalDAV / CardDAV: every change bumps dav_version (the ETag) and is logged in dav_changes (sync tokens).
CREATE OR REPLACE FUNCTION dav_bump_version() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    NEW.dav_version := OLD.dav_version + 1;
  END IF;
  IF NEW.dav_raw_version = -1 THEN
    NEW.dav_raw_version := NEW.dav_version;
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION dav_bump_resource_version() RETURNS trigger AS $$
BEGIN
  NEW.dav_version := OLD.dav_version + 1;
  RETURN NEW;
END $$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION dav_log_event() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    INSERT INTO dav_changes (collection, name, deleted) VALUES ('cal:' || OLD.calendar_id, coalesce(OLD.dav_name, OLD.id || '.ics'), true);
    RETURN NULL;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF OLD.calendar_id <> NEW.calendar_id OR OLD.dav_name IS DISTINCT FROM NEW.dav_name THEN
      INSERT INTO dav_changes (collection, name, deleted) VALUES ('cal:' || OLD.calendar_id, coalesce(OLD.dav_name, OLD.id || '.ics'), true);
    END IF;
  END IF;
  INSERT INTO dav_changes (collection, name, deleted) VALUES ('cal:' || NEW.calendar_id, coalesce(NEW.dav_name, NEW.id || '.ics'), false);
  RETURN NULL;
END $$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION dav_contact_collection(owner uuid, org uuid) RETURNS text AS $$
  SELECT CASE WHEN owner IS NOT NULL THEN 'ab:' || owner ELSE 'ab-org:' || org END
$$ LANGUAGE sql IMMUTABLE;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION dav_log_contact() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    INSERT INTO dav_changes (collection, name, deleted) VALUES (dav_contact_collection(OLD.owner_user_id, OLD.org_id), coalesce(OLD.dav_name, OLD.id || '.vcf'), true);
    RETURN NULL;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF dav_contact_collection(OLD.owner_user_id, OLD.org_id) <> dav_contact_collection(NEW.owner_user_id, NEW.org_id) OR OLD.dav_name IS DISTINCT FROM NEW.dav_name THEN
      INSERT INTO dav_changes (collection, name, deleted) VALUES (dav_contact_collection(OLD.owner_user_id, OLD.org_id), coalesce(OLD.dav_name, OLD.id || '.vcf'), true);
    END IF;
  END IF;
  INSERT INTO dav_changes (collection, name, deleted) VALUES (dav_contact_collection(NEW.owner_user_id, NEW.org_id), coalesce(NEW.dav_name, NEW.id || '.vcf'), NEW.deleted_at IS NOT NULL);
  RETURN NULL;
END $$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION dav_log_resource() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    INSERT INTO dav_changes (collection, name, deleted) VALUES (OLD.collection, OLD.name, true);
    RETURN NULL;
  END IF;
  INSERT INTO dav_changes (collection, name, deleted) VALUES (NEW.collection, NEW.name, false);
  RETURN NULL;
END $$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER events_dav_version BEFORE INSERT OR UPDATE ON events FOR EACH ROW EXECUTE FUNCTION dav_bump_version();
--> statement-breakpoint
CREATE TRIGGER events_dav_log AFTER INSERT OR UPDATE OR DELETE ON events FOR EACH ROW EXECUTE FUNCTION dav_log_event();
--> statement-breakpoint
CREATE TRIGGER contacts_dav_version BEFORE INSERT OR UPDATE ON contacts FOR EACH ROW EXECUTE FUNCTION dav_bump_version();
--> statement-breakpoint
CREATE TRIGGER contacts_dav_log AFTER INSERT OR UPDATE OR DELETE ON contacts FOR EACH ROW EXECUTE FUNCTION dav_log_contact();
--> statement-breakpoint
CREATE TRIGGER dav_resources_version BEFORE UPDATE ON dav_resources FOR EACH ROW EXECUTE FUNCTION dav_bump_resource_version();
--> statement-breakpoint
CREATE TRIGGER dav_resources_log AFTER INSERT OR UPDATE OR DELETE ON dav_resources FOR EACH ROW EXECUTE FUNCTION dav_log_resource();
