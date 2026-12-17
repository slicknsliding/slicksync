-- AlterTable
-- Why a catalog's last unattended refresh didn't apply (held back, or can't update).
-- IF NOT EXISTS: db push may already have added it on an instance that booted this schema first.
ALTER TABLE IF EXISTS "custom_lists" ADD COLUMN IF NOT EXISTS "refreshProblem" TEXT;
