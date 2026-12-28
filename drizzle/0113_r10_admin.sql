-- Tenth audit, admin console and domains. Safe to apply twice.
--
-- Claiming a domain another organization added but never verified: a random token per organization (or per
-- sign-up: email address and a hash of the password chosen) and domain, with an expiry. The TXT record must carry
-- the stored token (admin/domain-dns.ts).
CREATE TABLE IF NOT EXISTS "domain_claims" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "org_id" uuid REFERENCES "organizations"("id") ON DELETE CASCADE,
  "name" citext NOT NULL,
  "token" text NOT NULL,
  "email" citext,
  "secret_hash" text,
  "expires_at" timestamp with time zone NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);
CREATE INDEX IF NOT EXISTS "domain_claims_name_idx" ON "domain_claims" ("name", "org_id");

-- Scoped admin roles can no longer include areas that act on the whole organization (admin/roles.ts
-- WHOLE_ORG_PERMISSIONS). Roles saved before keep a note of what was taken out, shown in Admin console > Roles.
ALTER TABLE "admin_roles" ADD COLUMN IF NOT EXISTS "removed_permissions" jsonb DEFAULT '[]'::jsonb NOT NULL;

DO $$
DECLARE
  whole jsonb := '["ediscovery","retention","migration","shared","groups","spam","backups","directory","security","domains","audit","policies","org"]'::jsonb;
  r record;
  removed jsonb;
BEGIN
  FOR r IN
    SELECT id, org_id, name, permissions, read_only FROM admin_roles
    WHERE (jsonb_array_length(scope_domain_ids) > 0 OR jsonb_array_length(scope_group_ids) > 0)
      AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(permissions) p WHERE whole ? p)
  LOOP
    SELECT coalesce(jsonb_agg(p), '[]'::jsonb) INTO removed FROM jsonb_array_elements_text(r.permissions) p WHERE whole ? p;
    UPDATE admin_roles SET
      permissions = (SELECT coalesce(jsonb_agg(p), '[]'::jsonb) FROM jsonb_array_elements_text(r.permissions) p WHERE NOT whole ? p),
      read_only = (SELECT coalesce(jsonb_agg(p), '[]'::jsonb) FROM jsonb_array_elements_text(r.read_only) p WHERE NOT whole ? p),
      removed_permissions = (SELECT coalesce(jsonb_agg(DISTINCT p), '[]'::jsonb) FROM (
        SELECT jsonb_array_elements_text(removed_permissions) p FROM admin_roles WHERE id = r.id
        UNION SELECT jsonb_array_elements_text(removed)) x),
      updated_at = now()
    WHERE id = r.id;
    INSERT INTO audit_logs (org_id, action, target_type, target_id, meta)
    VALUES (r.org_id, 'admin.role.scope_adjusted', 'admin_role', r.id::text, jsonb_build_object('name', r.name, 'removed', removed));
  END LOOP;
END $$;
