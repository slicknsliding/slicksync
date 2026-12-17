-- AlterTable
-- A rewatch in progress keeps its own furthest point, so its watch time counts.
-- IF NOT EXISTS: db push may already have added it on an instance that booted this schema first.
ALTER TABLE IF EXISTS "movie_watch_history" ADD COLUMN IF NOT EXISTS "rewatchReachedMs" INTEGER;
