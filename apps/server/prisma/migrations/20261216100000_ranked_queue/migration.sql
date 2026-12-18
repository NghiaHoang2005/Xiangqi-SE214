CREATE TYPE "ranked_ticket_status" AS ENUM ('ACTIVE', 'MATCHED', 'CANCELLED', 'TIMED_OUT');

CREATE TABLE "ranked_queue_ticket" (
  "ticket_id" UUID PRIMARY KEY,
  "account_id" UUID NOT NULL REFERENCES "account" ("account_id") ON DELETE CASCADE ON UPDATE CASCADE,
  "match_id" UUID REFERENCES "match" ("match_id") ON DELETE SET NULL ON UPDATE CASCADE,
  "elo" INTEGER NOT NULL,
  "status" "ranked_ticket_status" NOT NULL DEFAULT 'ACTIVE',
  "queued_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expires_at" TIMESTAMPTZ(3)
);

CREATE UNIQUE INDEX "ranked_queue_ticket_one_active_per_account"
  ON "ranked_queue_ticket" ("account_id") WHERE "status" = 'ACTIVE';
CREATE INDEX "ranked_queue_ticket_account_id_idx" ON "ranked_queue_ticket" ("account_id");
CREATE INDEX "ranked_queue_ticket_status_queued_at_idx" ON "ranked_queue_ticket" ("status", "queued_at");
