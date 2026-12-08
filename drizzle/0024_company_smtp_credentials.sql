ALTER TABLE "companies"
  ADD COLUMN IF NOT EXISTS "smtp_provider" text,
  ADD COLUMN IF NOT EXISTS "smtp_user" text,
  ADD COLUMN IF NOT EXISTS "smtp_pass_encrypted" text,
  ADD COLUMN IF NOT EXISTS "smtp_pass_iv" text,
  ADD COLUMN IF NOT EXISTS "smtp_pass_tag" text,
  ADD COLUMN IF NOT EXISTS "smtp_key_id" text,
  ADD COLUMN IF NOT EXISTS "smtp_updated_at" timestamp;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'companies_smtp_provider_check'
  ) THEN
    ALTER TABLE "companies"
      ADD CONSTRAINT "companies_smtp_provider_check"
      CHECK (
        smtp_provider IS NULL OR
        smtp_provider IN ('hostinger', 'locaweb', 'kinghost', 'zoho', 'gmail', 'outlook', 'uol', 'terra')
      );
  END IF;
END $$;
