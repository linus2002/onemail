-- Wake workers immediately when a job becomes runnable (they also poll every 2s).
CREATE OR REPLACE FUNCTION rm_notify_job() RETURNS trigger AS $$
BEGIN
  IF NEW.status = 'pending' AND NEW.run_at <= now() + interval '1 second' THEN
    PERFORM pg_notify('rm_jobs', NEW.queue);
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
CREATE TRIGGER jobs_notify AFTER INSERT ON jobs FOR EACH ROW EXECUTE FUNCTION rm_notify_job();
