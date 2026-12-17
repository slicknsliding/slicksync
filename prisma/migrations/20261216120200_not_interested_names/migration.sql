-- "Hidden from suggestions" on For you shows each hidden title by name and poster.
ALTER TABLE IF EXISTS "not_interested_items" ADD COLUMN IF NOT EXISTS "itemName" TEXT;
ALTER TABLE IF EXISTS "not_interested_items" ADD COLUMN IF NOT EXISTS "poster" TEXT;
