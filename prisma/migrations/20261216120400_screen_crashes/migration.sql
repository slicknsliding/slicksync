-- CreateTable
-- Screen crashes: the kind of error, the page, the version and the browser family, never the error text or who.
-- IF NOT EXISTS: db push may already have added it on an instance that booted this schema first.
CREATE TABLE IF NOT EXISTS "screen_crashes" (
    "id" TEXT NOT NULL,
    "accountId" TEXT NOT NULL DEFAULT 'default',
    "kind" TEXT NOT NULL,
    "page" TEXT NOT NULL,
    "version" TEXT NOT NULL,
    "browsers" TEXT NOT NULL DEFAULT '{}',
    "reporters" TEXT NOT NULL DEFAULT '[]',
    "salt" TEXT NOT NULL,
    "people" INTEGER NOT NULL DEFAULT 1,
    "count" INTEGER NOT NULL DEFAULT 1,
    "noticeSent" BOOLEAN NOT NULL DEFAULT false,
    "firstSeen" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastSeen" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "screen_crashes_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "screen_crashes_accountId_kind_page_version_key" ON "screen_crashes"("accountId", "kind", "page", "version");
CREATE INDEX IF NOT EXISTS "screen_crashes_accountId_lastSeen_idx" ON "screen_crashes"("accountId", "lastSeen");
