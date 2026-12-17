-- AlterTable
-- Whether an automation rule is broken or just recovered, and why.
-- IF NOT EXISTS: db push may already have added it on an instance that booted this schema first.
ALTER TABLE IF EXISTS "automation_rules" ADD COLUMN IF NOT EXISTS "health" TEXT;
