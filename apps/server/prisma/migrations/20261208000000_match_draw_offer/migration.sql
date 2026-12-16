ALTER TABLE "match"
ADD COLUMN "draw_offer_id" UUID,
ADD COLUMN "draw_offered_by" "side",
ADD CONSTRAINT "match_draw_offer_complete"
CHECK (("draw_offer_id" IS NULL) = ("draw_offered_by" IS NULL));
