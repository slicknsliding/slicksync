-- Keep in step: titles one of a person's places couldn't find or couldn't be updated with (JSON).
ALTER TABLE IF EXISTS "watch_sync_settings" ADD COLUMN IF NOT EXISTS "missed" TEXT;
