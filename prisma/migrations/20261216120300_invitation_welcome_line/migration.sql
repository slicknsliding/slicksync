-- An optional welcome line, quoted on the joining page's "You're in" card.
ALTER TABLE IF EXISTS "invitations" ADD COLUMN IF NOT EXISTS "welcomeLine" TEXT;
