-- Printora Gmail Test-Mailbox Observer Migration

CREATE TABLE IF NOT EXISTS gmail_oauth_tokens (
    id TEXT PRIMARY KEY DEFAULT 'default_test_mailbox',
    mailbox_email TEXT NOT NULL DEFAULT '',
    access_token TEXT NOT NULL DEFAULT '',
    refresh_token TEXT NOT NULL DEFAULT '',
    expires_at TIMESTAMPTZ,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE gmail_oauth_tokens ENABLE ROW LEVEL SECURITY;
-- No public/anon policies: accessed exclusively via backend service_role

CREATE TABLE IF NOT EXISTS gmail_payment_observations (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    gmail_message_id TEXT NOT NULL UNIQUE,
    utr_number TEXT,
    sender TEXT NOT NULL,
    subject TEXT NOT NULL DEFAULT '',
    received_amount_paise INTEGER CHECK (received_amount_paise >= 0),
    transaction_timestamp TIMESTAMPTZ,
    matched_payment_id UUID REFERENCES payments(id) ON DELETE SET NULL,
    status TEXT NOT NULL DEFAULT 'UNMATCHED' CHECK (status IN (
        'PENDING_RECONCILIATION',
        'RECONCILED',
        'DUPLICATE',
        'AMBIGUOUS_REVIEW',
        'DELAYED_REVIEW',
        'UNMATCHED',
        'REJECTED'
    )),
    notes TEXT NOT NULL DEFAULT '',
    reconciled_by UUID REFERENCES profiles(id) ON DELETE SET NULL,
    reconciled_at TIMESTAMPTZ,
    observed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_gmail_obs_utr_unique
    ON gmail_payment_observations(utr_number)
    WHERE utr_number IS NOT NULL AND utr_number <> '';

ALTER TABLE gmail_payment_observations ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Admin view gmail observations" ON gmail_payment_observations
    FOR SELECT USING (is_admin());
