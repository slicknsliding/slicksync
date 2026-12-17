-- A Test on a Vault key is listed in its History with its result.
ALTER TABLE IF EXISTS "vault_access_logs" ADD COLUMN IF NOT EXISTS "result" TEXT;
