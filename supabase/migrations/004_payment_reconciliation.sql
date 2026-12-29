-- Printora Payment Queue & Synthetic Reconciliation Migration

ALTER TABLE payments
    ADD COLUMN IF NOT EXISTS queue_position INTEGER,
    ADD COLUMN IF NOT EXISTS slot_status TEXT NOT NULL DEFAULT 'ACTIVE'
        CHECK (slot_status IN ('ACTIVE', 'WAITING', 'DONE'));

CREATE INDEX IF NOT EXISTS idx_payments_fifo_queue
    ON payments(status, slot_status, created_at ASC);

CREATE TABLE IF NOT EXISTS synthetic_transactions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    transaction_id TEXT NOT NULL UNIQUE,
    source TEXT NOT NULL DEFAULT 'synthetic_observer',
    observed_amount_paise INTEGER NOT NULL CHECK (observed_amount_paise >= 0),
    matched_payment_id UUID REFERENCES payments(id) ON DELETE SET NULL,
    reconciliation_status TEXT NOT NULL DEFAULT 'UNMATCHED'
        CHECK (reconciliation_status IN ('MATCHED', 'DUPLICATE', 'AMOUNT_MISMATCH', 'UNMATCHED')),
    notes TEXT NOT NULL DEFAULT '',
    observed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE synthetic_transactions ENABLE ROW LEVEL SECURITY;
CREATE POLICY "Admin view synthetic transactions" ON synthetic_transactions
    FOR SELECT USING (is_admin());

INSERT INTO system_settings (key, value, description)
VALUES (
    'payment_settings',
    '{"sessionTtlMinutes": 10, "fifoExclusiveSlot": true, "allowMockPayments": true, "realMoneyEnabled": false}'::jsonb,
    'Configurable Printora payment module settings (real money locked off)'
)
ON CONFLICT (key) DO NOTHING;
