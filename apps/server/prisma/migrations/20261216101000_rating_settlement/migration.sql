ALTER TABLE "account"
  ADD COLUMN "elo_achieved_at" TIMESTAMPTZ(3),
  ADD COLUMN "ranked_wins" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "ranked_draws" INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN "ranked_losses" INTEGER NOT NULL DEFAULT 0;
UPDATE "account" SET "elo_achieved_at" = "created_at";
ALTER TABLE "account"
  ALTER COLUMN "elo_achieved_at" SET DEFAULT CURRENT_TIMESTAMP,
  ALTER COLUMN "elo_achieved_at" SET NOT NULL;

CREATE TABLE "rating_settlement" (
  "match_id" UUID PRIMARY KEY REFERENCES "match" ("match_id") ON DELETE CASCADE ON UPDATE CASCADE,
  "red_account_id" UUID NOT NULL,
  "black_account_id" UUID NOT NULL,
  "red_before" INTEGER NOT NULL,
  "red_after" INTEGER NOT NULL,
  "black_before" INTEGER NOT NULL,
  "black_after" INTEGER NOT NULL,
  "winner" "side",
  "settled_at" TIMESTAMPTZ(3) NOT NULL
);
CREATE INDEX "rating_settlement_red_account_id_settled_at_idx"
  ON "rating_settlement" ("red_account_id", "settled_at");
CREATE INDEX "rating_settlement_black_account_id_settled_at_idx"
  ON "rating_settlement" ("black_account_id", "settled_at");
