-- "Next episode in Continue Watching": a person's own switch on Keep in step, off by default.
ALTER TABLE IF EXISTS "watch_sync_settings" ADD COLUMN IF NOT EXISTS "nextUp" BOOLEAN NOT NULL DEFAULT false;
