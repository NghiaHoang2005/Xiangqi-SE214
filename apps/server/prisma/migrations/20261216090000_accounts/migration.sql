CREATE TABLE "account" (
  "account_id" UUID PRIMARY KEY,
  "email_normalized" VARCHAR(254) NOT NULL,
  "password_hash" TEXT NOT NULL,
  "nickname" VARCHAR(32),
  "elo" INTEGER NOT NULL DEFAULT 1200,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX "account_email_normalized_key" ON "account" ("email_normalized");

CREATE TABLE "auth_token" (
  "token_id" UUID PRIMARY KEY,
  "account_id" UUID NOT NULL REFERENCES "account" ("account_id") ON DELETE CASCADE ON UPDATE CASCADE,
  "family_id" UUID NOT NULL,
  "token_hash" CHAR(64) NOT NULL,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expires_at" TIMESTAMPTZ(3) NOT NULL,
  "revoked_at" TIMESTAMPTZ(3)
);
CREATE UNIQUE INDEX "auth_token_token_hash_key" ON "auth_token" ("token_hash");
CREATE INDEX "auth_token_account_id_idx" ON "auth_token" ("account_id");
CREATE INDEX "auth_token_family_id_idx" ON "auth_token" ("family_id");

CREATE TABLE "password_reset" (
  "reset_id" UUID PRIMARY KEY,
  "account_id" UUID NOT NULL REFERENCES "account" ("account_id") ON DELETE CASCADE ON UPDATE CASCADE,
  "token_hash" CHAR(64) NOT NULL,
  "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "expires_at" TIMESTAMPTZ(3) NOT NULL,
  "used_at" TIMESTAMPTZ(3)
);
CREATE UNIQUE INDEX "password_reset_token_hash_key" ON "password_reset" ("token_hash");
CREATE INDEX "password_reset_account_id_idx" ON "password_reset" ("account_id");

ALTER TABLE "match"
  ADD COLUMN "red_account_id" UUID REFERENCES "account" ("account_id") ON DELETE SET NULL ON UPDATE CASCADE,
  ADD COLUMN "black_account_id" UUID REFERENCES "account" ("account_id") ON DELETE SET NULL ON UPDATE CASCADE;
ALTER TABLE "move"
  ADD COLUMN "account_id" UUID REFERENCES "account" ("account_id") ON DELETE SET NULL ON UPDATE CASCADE;
CREATE INDEX "match_red_account_id_idx" ON "match" ("red_account_id");
CREATE INDEX "match_black_account_id_idx" ON "match" ("black_account_id");
CREATE INDEX "move_account_id_idx" ON "move" ("account_id");
