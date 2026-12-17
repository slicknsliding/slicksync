-- Ends every earlier session of an account when its password, sign-in or
-- second step changes: tokens carry the version they were made under.
ALTER TABLE IF EXISTS "app_accounts" ADD COLUMN IF NOT EXISTS "sessionVersion" INTEGER NOT NULL DEFAULT 0;
