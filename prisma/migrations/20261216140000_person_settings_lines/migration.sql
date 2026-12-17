-- The last play a scrobbling app sent, shown in the person's own Settings,
-- and their own "New episodes" push choice.
ALTER TABLE IF EXISTS "users" ADD COLUMN IF NOT EXISTS "lastScrobbleJson" TEXT;
ALTER TABLE IF EXISTS "users" ADD COLUMN IF NOT EXISTS "episodePushJson" TEXT;
