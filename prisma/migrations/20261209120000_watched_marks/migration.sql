-- CreateTable
-- "Already finished" on a Continue Watching card: a person's own mark, never watch history.
-- IF NOT EXISTS: db push may already have added it on an instance that booted this schema first.
CREATE TABLE IF NOT EXISTS "watched_marks" (
    "id" TEXT NOT NULL,
    "accountId" TEXT NOT NULL DEFAULT 'default',
    "userId" TEXT NOT NULL,
    "showId" TEXT NOT NULL,
    "videoId" TEXT NOT NULL,
    "season" INTEGER,
    "episode" INTEGER,
    "at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "watched_marks_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX IF NOT EXISTS "watched_marks_accountId_userId_videoId_key" ON "watched_marks"("accountId", "userId", "videoId");
CREATE INDEX IF NOT EXISTS "watched_marks_accountId_showId_idx" ON "watched_marks"("accountId", "showId");
