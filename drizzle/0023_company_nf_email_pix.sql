ALTER TABLE "companies"
  ADD COLUMN IF NOT EXISTS "pix_key_type" text,
  ADD COLUMN IF NOT EXISTS "pix_key" text,
  ADD COLUMN IF NOT EXISTS "pix_bank_name" text;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'companies_pix_key_type_check'
  ) THEN
    ALTER TABLE "companies"
      ADD CONSTRAINT "companies_pix_key_type_check"
      CHECK (pix_key_type IS NULL OR pix_key_type IN ('cnpj', 'email', 'phone', 'evp'));
  END IF;
END $$;
