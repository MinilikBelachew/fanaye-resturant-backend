-- Widen stored kiosk PIN so bcrypt hashes fit. Existing 4-digit values stay valid.
ALTER TABLE "branch_settings"
  ALTER COLUMN "floor_kiosk_pin" TYPE VARCHAR(72);
