-- AlterTable
-- Invitations: an invitation can approve a sign-in at once (only with a use limit or an end date).
-- IF NOT EXISTS: db push may already have added it on an instance that booted this schema first.
ALTER TABLE IF EXISTS "invitations" ADD COLUMN IF NOT EXISTS "autoApprove" BOOLEAN NOT NULL DEFAULT false;
