-- Viewing history: the household profile a title was watched on, by its id on the server (the name beside it is for display).
ALTER TABLE IF EXISTS "movie_watch_history" ADD COLUMN IF NOT EXISTS "profileKey" TEXT;
ALTER TABLE IF EXISTS "episode_watch_history" ADD COLUMN IF NOT EXISTS "profileKey" TEXT;
ALTER TABLE IF EXISTS "watch_activity" ADD COLUMN IF NOT EXISTS "profileKey" TEXT;
