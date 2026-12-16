-- Indexed PIN fingerprint for fast login / uniqueness (HMAC stored separately from bcrypt).
ALTER TABLE "user_credentials"
  ADD COLUMN IF NOT EXISTS "pin_lookup_hash" VARCHAR(64);

CREATE INDEX IF NOT EXISTS "ix_user_credentials__pin_lookup"
  ON "user_credentials" ("pin_lookup_hash");
