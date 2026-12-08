-- Secret value digests used to be unsalted sha256(value): an offline guess oracle
-- for anyone who can read a row or a dump. New rows store a keyed MAC (or NULL)
-- instead. This migration removes the old digests. Every statement is a single
-- UPDATE that only touches rows still holding an old digest, so a second run
-- changes nothing.

-- 1. company_secret_versions: a managed-value row holds sha256(value) in both
-- columns. The one verifier (legacy sandbox lease recovery) cannot check such a
-- row against a keyed MAC, so it now fails closed on the marker, as on a mismatch.
-- Columns stay NOT NULL (no table rewrite, no schema change). Rows that hash a
-- reference string, not a value, are kept: stub-provider references, and AWS
-- references that never had a value written through Paperclip.
UPDATE "company_secret_versions"
SET "value_sha256" = CASE WHEN "value_sha256" ~ '^[0-9a-f]{64}$' THEN 'legacy-unverifiable' ELSE "value_sha256" END,
    "fingerprint_sha256" = CASE WHEN "fingerprint_sha256" ~ '^[0-9a-f]{64}$' THEN 'legacy-unverifiable' ELSE "fingerprint_sha256" END
WHERE ("value_sha256" ~ '^[0-9a-f]{64}$' OR "fingerprint_sha256" ~ '^[0-9a-f]{64}$')
  AND NOT (
    COALESCE("material"->>'scheme', '') = 'external_reference_v1'
    OR (COALESCE("material"->>'source', '') = 'external_reference' AND NOT jsonb_exists("material", 'lastWrittenVersionId'))
  );--> statement-breakpoint

-- 2. Run redaction registry: heartbeat_runs.context_snapshot.paperclipSecretRedactions[]
-- entries carried fingerprintSha256 = sha256(value) as a dedupe key. Drop the key
-- from each entry and keep the encrypted material; readers tolerate entries without it.
UPDATE "heartbeat_runs"
SET "context_snapshot" = jsonb_set("context_snapshot", '{paperclipSecretRedactions}', (
  SELECT COALESCE(jsonb_agg(CASE WHEN jsonb_typeof(entry.value) = 'object' THEN entry.value - 'fingerprintSha256' ELSE entry.value END ORDER BY entry.ord), '[]'::jsonb)
  FROM jsonb_array_elements("context_snapshot"->'paperclipSecretRedactions') WITH ORDINALITY AS entry(value, ord)
))
WHERE jsonb_typeof("context_snapshot") = 'object'
  AND jsonb_typeof("context_snapshot"->'paperclipSecretRedactions') = 'array'
  AND EXISTS (
    SELECT 1 FROM jsonb_array_elements("context_snapshot"->'paperclipSecretRedactions') AS entry(value)
    WHERE jsonb_typeof(entry.value) = 'object' AND jsonb_exists(entry.value, 'fingerprintSha256')
  );--> statement-breakpoint

-- 3. Secret proposals: value_fingerprint_sha256 was never read. Clear it, and the
-- copy the "created" activity row kept in its details.
UPDATE "company_secret_proposals" SET "value_fingerprint_sha256" = NULL WHERE "value_fingerprint_sha256" IS NOT NULL;--> statement-breakpoint
UPDATE "activity_log" SET "details" = "details" - 'valueFingerprintSha256'
WHERE "action" = 'secret.proposal.created' AND jsonb_typeof("details") = 'object' AND jsonb_exists("details", 'valueFingerprintSha256');
