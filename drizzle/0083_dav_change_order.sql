-- CalDAV / CardDAV sync tokens are "the highest change number seen". Change numbers are handed out when a
-- change is written but become visible at commit, so a slow transaction could commit a lower number after
-- a token past it was issued, and devices would never see that change. Writers to one collection now take
-- a transaction lock first: within a collection, numbers become visible in order.
CREATE OR REPLACE FUNCTION dav_change(coll text, res text, gone boolean) RETURNS void AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('dav:' || coll));
  INSERT INTO dav_changes (collection, name, deleted) VALUES (coll, res, gone);
END $$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION dav_log_event() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM dav_change('cal:' || OLD.calendar_id, coalesce(OLD.dav_name, OLD.id || '.ics'), true);
    RETURN NULL;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF OLD.calendar_id <> NEW.calendar_id OR OLD.dav_name IS DISTINCT FROM NEW.dav_name THEN
      PERFORM dav_change('cal:' || OLD.calendar_id, coalesce(OLD.dav_name, OLD.id || '.ics'), true);
    END IF;
  END IF;
  PERFORM dav_change('cal:' || NEW.calendar_id, coalesce(NEW.dav_name, NEW.id || '.ics'), false);
  RETURN NULL;
END $$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION dav_log_contact() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM dav_change(dav_contact_collection(OLD.owner_user_id, OLD.org_id), coalesce(OLD.dav_name, OLD.id || '.vcf'), true);
    RETURN NULL;
  END IF;
  IF TG_OP = 'UPDATE' THEN
    IF dav_contact_collection(OLD.owner_user_id, OLD.org_id) <> dav_contact_collection(NEW.owner_user_id, NEW.org_id) OR OLD.dav_name IS DISTINCT FROM NEW.dav_name THEN
      PERFORM dav_change(dav_contact_collection(OLD.owner_user_id, OLD.org_id), coalesce(OLD.dav_name, OLD.id || '.vcf'), true);
    END IF;
  END IF;
  PERFORM dav_change(dav_contact_collection(NEW.owner_user_id, NEW.org_id), coalesce(NEW.dav_name, NEW.id || '.vcf'), NEW.deleted_at IS NOT NULL);
  RETURN NULL;
END $$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION dav_log_resource() RETURNS trigger AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    PERFORM dav_change(OLD.collection, OLD.name, true);
    RETURN NULL;
  END IF;
  PERFORM dav_change(NEW.collection, NEW.name, false);
  RETURN NULL;
END $$ LANGUAGE plpgsql;
