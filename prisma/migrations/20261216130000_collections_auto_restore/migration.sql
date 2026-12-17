-- Marks the snapshot saved when a wiped Nuvio profile was put back automatically.
ALTER TABLE IF EXISTS "nuvio_collections_snapshots" ADD COLUMN IF NOT EXISTS "autoRestored" BOOLEAN NOT NULL DEFAULT false;
