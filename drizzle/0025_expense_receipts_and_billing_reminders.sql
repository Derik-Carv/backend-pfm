-- Migration 0025: Comprovantes & Despesas (Etapa 1.5) + Boletos & Régua de Cobrança (Etapa 2A)

CREATE TABLE IF NOT EXISTS expense_receipts (
    id uuid PRIMARY KEY,
    company_id uuid NOT NULL REFERENCES companies(id),
    user_id uuid NOT NULL REFERENCES users(id),
    entry_id uuid REFERENCES financial_entries(id),
    cost_center_id uuid REFERENCES cost_centers(id),
    title text NOT NULL,
    category text NOT NULL,
    expense_date date NOT NULL,
    amount_cents bigint NOT NULL,
    merchant_name text,
    notes text,
    reimbursement_status text NOT NULL DEFAULT 'none',
    file_path text,
    file_original_name text,
    mime_type text,
    file_size_bytes integer,
    active boolean NOT NULL DEFAULT true,
    created_at timestamp NOT NULL DEFAULT now(),
    updated_at timestamp NOT NULL DEFAULT now()
);

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'expense_receipts_category_check'
    ) THEN
        ALTER TABLE expense_receipts
            ADD CONSTRAINT expense_receipts_category_check
            CHECK (category IN ('fuel', 'meals', 'transport', 'lodging', 'supplies', 'maintenance', 'other'));
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'expense_receipts_status_check'
    ) THEN
        ALTER TABLE expense_receipts
            ADD CONSTRAINT expense_receipts_status_check
            CHECK (reimbursement_status IN ('none', 'pending', 'accounted', 'reimbursed'));
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'expense_receipts_amount_positive_check'
    ) THEN
        ALTER TABLE expense_receipts
            ADD CONSTRAINT expense_receipts_amount_positive_check
            CHECK (amount_cents > 0);
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS expense_receipts_company_date_idx
    ON expense_receipts (company_id, expense_date DESC);

CREATE INDEX IF NOT EXISTS expense_receipts_company_status_idx
    ON expense_receipts (company_id, reimbursement_status);

CREATE INDEX IF NOT EXISTS expense_receipts_company_user_idx
    ON expense_receipts (company_id, user_id);

CREATE INDEX IF NOT EXISTS expense_receipts_entry_idx
    ON expense_receipts (entry_id);

ALTER TABLE financial_entries
    ADD COLUMN IF NOT EXISTS boleto_path text,
    ADD COLUMN IF NOT EXISTS boleto_original_name text,
    ADD COLUMN IF NOT EXISTS boleto_digitable_line text,
    ADD COLUMN IF NOT EXISTS auto_reminder_enabled boolean NOT NULL DEFAULT false,
    ADD COLUMN IF NOT EXISTS reminder_email text,
    ADD COLUMN IF NOT EXISTS reminder_paused_at timestamp,
    ADD COLUMN IF NOT EXISTS reminder_post_due_days integer[] NOT NULL DEFAULT ARRAY[1, 3, 7, 15, 30],
    ADD COLUMN IF NOT EXISTS reminder_last_sent_at timestamp,
    ADD COLUMN IF NOT EXISTS reminder_last_stage text;

CREATE INDEX IF NOT EXISTS financial_entries_auto_reminder_idx
    ON financial_entries (company_id, due_date)
    WHERE auto_reminder_enabled = true AND status IN ('pending', 'partially_paid', 'overdue');

CREATE TABLE IF NOT EXISTS billing_reminder_logs (
    id uuid PRIMARY KEY,
    company_id uuid NOT NULL REFERENCES companies(id),
    entry_id uuid NOT NULL REFERENCES financial_entries(id),
    stage text NOT NULL,
    recipient_masked text NOT NULL,
    message_id text,
    transport_used text NOT NULL,
    status text NOT NULL,
    error_code text,
    sent_at timestamp NOT NULL DEFAULT now()
);

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'billing_reminder_logs_transport_check'
    ) THEN
        ALTER TABLE billing_reminder_logs
            ADD CONSTRAINT billing_reminder_logs_transport_check
            CHECK (transport_used IN ('company_smtp', 'platform_smtp'));
    END IF;

    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'billing_reminder_logs_status_check'
    ) THEN
        ALTER TABLE billing_reminder_logs
            ADD CONSTRAINT billing_reminder_logs_status_check
            CHECK (status IN ('sent', 'failed'));
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS billing_reminder_logs_entry_idx
    ON billing_reminder_logs (entry_id, sent_at DESC);

CREATE INDEX IF NOT EXISTS billing_reminder_logs_company_idx
    ON billing_reminder_logs (company_id, sent_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS billing_reminder_logs_entry_stage_sent_uidx
    ON billing_reminder_logs (entry_id, stage)
    WHERE status = 'sent';

ALTER TABLE companies
    ADD COLUMN IF NOT EXISTS billing_smtp_provider text,
    ADD COLUMN IF NOT EXISTS billing_smtp_user text,
    ADD COLUMN IF NOT EXISTS billing_smtp_pass_encrypted text,
    ADD COLUMN IF NOT EXISTS billing_smtp_pass_iv text,
    ADD COLUMN IF NOT EXISTS billing_smtp_pass_tag text,
    ADD COLUMN IF NOT EXISTS billing_smtp_key_id text,
    ADD COLUMN IF NOT EXISTS billing_smtp_updated_at timestamp;
