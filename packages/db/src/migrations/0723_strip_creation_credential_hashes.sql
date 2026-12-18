-- Sandbox creation used to pin resolved credentials as an unsalted sha256 in
-- metadata.creationCredentialHashes (an offline guess oracle for a DB reader),
-- on sandbox_creation_operations and, copied by cleanup, on environment_leases.
-- New rows store a keyed MAC (creationCredentialMacs) and never copy it into a lease.
-- Remove the old hashes. An operation that held a non-empty old pin cannot be
-- verified any more, so mark it: recovery then fails closed, as for a mismatch.
UPDATE "environment_leases"
SET "metadata" = "metadata" - 'creationCredentialHashes'
WHERE jsonb_typeof("metadata") = 'object' AND jsonb_exists("metadata", 'creationCredentialHashes');--> statement-breakpoint
UPDATE "sandbox_creation_operations"
SET "metadata" = ("metadata" - 'creationCredentialHashes') ||
  CASE WHEN "metadata"->'creationCredentialHashes' = '{}'::jsonb
    THEN '{}'::jsonb
    ELSE '{"creationCredentialPinLegacy": true}'::jsonb END
WHERE jsonb_typeof("metadata") = 'object' AND jsonb_exists("metadata", 'creationCredentialHashes');
