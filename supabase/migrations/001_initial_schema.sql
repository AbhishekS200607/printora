-- SmartPrint Initial Database Schema
-- All monetary values are stored in integer paise (1 INR = 100 paise).
-- All timestamps are UTC (TIMESTAMPTZ).

CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- 1. Profiles (extends Supabase auth.users)
CREATE TABLE IF NOT EXISTS profiles (
    id UUID PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
    email TEXT NOT NULL UNIQUE,
    full_name TEXT NOT NULL DEFAULT '',
    role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'admin')),
    default_color_mode TEXT NOT NULL DEFAULT 'bw' CHECK (default_color_mode IN ('bw', 'color')),
    default_duplex BOOLEAN NOT NULL DEFAULT FALSE,
    default_paper_size TEXT NOT NULL DEFAULT 'A4',
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 2. Guest Sessions (anonymous printing without compulsory registration)
CREATE TABLE IF NOT EXISTS guest_sessions (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    token_hash TEXT NOT NULL UNIQUE,
    ip_hash TEXT NOT NULL,
    user_agent_hash TEXT,
    expires_at TIMESTAMPTZ NOT NULL,
    revoked_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_guest_sessions_token_hash ON guest_sessions(token_hash);
CREATE INDEX idx_guest_sessions_expires_at ON guest_sessions(expires_at);

-- 3. Printers (physical or virtual stations)
CREATE TABLE IF NOT EXISTS printers (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    station_code TEXT NOT NULL UNIQUE,
    name TEXT NOT NULL,
    location TEXT NOT NULL,
    driver_type TEXT NOT NULL DEFAULT 'virtual' CHECK (driver_type IN ('virtual', 'cups')),
    status TEXT NOT NULL DEFAULT 'offline' CHECK (status IN ('online', 'offline', 'busy', 'error', 'maintenance')),
    status_message TEXT DEFAULT '',
    paper_level INTEGER NOT NULL DEFAULT 100 CHECK (paper_level >= 0 AND paper_level <= 100),
    toner_level INTEGER NOT NULL DEFAULT 100 CHECK (toner_level >= 0 AND toner_level <= 100),
    pages_per_minute INTEGER NOT NULL DEFAULT 12 CHECK (pages_per_minute > 0),
    agent_token_hash TEXT,
    active_lease_job_id UUID,
    lease_expires_at TIMESTAMPTZ,
    last_heartbeat_at TIMESTAMPTZ,
    is_enabled BOOLEAN NOT NULL DEFAULT TRUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_printers_station_code ON printers(station_code);
CREATE INDEX idx_printers_status ON printers(status);

-- 4. Printer Capabilities (capability-based options reported by agent)
CREATE TABLE IF NOT EXISTS printer_capabilities (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    printer_id UUID NOT NULL UNIQUE REFERENCES printers(id) ON DELETE CASCADE,
    supports_color BOOLEAN NOT NULL DEFAULT FALSE,
    supports_bw BOOLEAN NOT NULL DEFAULT TRUE,
    supports_duplex BOOLEAN NOT NULL DEFAULT FALSE,
    supported_paper_sizes TEXT[] NOT NULL DEFAULT ARRAY['A4'],
    max_copies INTEGER NOT NULL DEFAULT 50 CHECK (max_copies > 0),
    max_pages_per_job INTEGER NOT NULL DEFAULT 200 CHECK (max_pages_per_job > 0),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 5. Print Jobs (FIFO queue backed by database)
CREATE TABLE IF NOT EXISTS print_jobs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    order_code TEXT NOT NULL UNIQUE,
    printer_id UUID NOT NULL REFERENCES printers(id) ON DELETE RESTRICT,
    user_id UUID REFERENCES profiles(id) ON DELETE SET NULL,
    guest_session_id UUID REFERENCES guest_sessions(id) ON DELETE SET NULL,
    status TEXT NOT NULL DEFAULT 'DRAFT' CHECK (status IN (
        'DRAFT',
        'VALIDATED',
        'AWAITING_PAYMENT',
        'QUEUED',
        'ASSIGNED',
        'PRINTING',
        'COMPLETED',
        'FAILED',
        'CANCELLED',
        'EXPIRED',
        'REVIEW_REQUIRED'
    )),
    document_name TEXT NOT NULL,
    total_pdf_pages INTEGER NOT NULL CHECK (total_pdf_pages > 0),
    page_range TEXT NOT NULL DEFAULT 'all',
    selected_pages_count INTEGER NOT NULL CHECK (selected_pages_count > 0),
    copies INTEGER NOT NULL DEFAULT 1 CHECK (copies > 0 AND copies <= 100),
    color_mode TEXT NOT NULL DEFAULT 'bw' CHECK (color_mode IN ('bw', 'color')),
    paper_size TEXT NOT NULL DEFAULT 'A4',
    duplex BOOLEAN NOT NULL DEFAULT FALSE,
    unit_price_paise INTEGER NOT NULL CHECK (unit_price_paise >= 0),
    total_amount_paise INTEGER NOT NULL CHECK (total_amount_paise >= 0),
    pages_printed INTEGER NOT NULL DEFAULT 0 CHECK (pages_printed >= 0),
    queue_position INTEGER,
    estimated_wait_seconds INTEGER DEFAULT 0,
    failure_reason TEXT,
    idempotency_key TEXT UNIQUE,
    lease_token TEXT,
    queued_at TIMESTAMPTZ,
    started_at TIMESTAMPTZ,
    completed_at TIMESTAMPTZ,
    expires_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT chk_owner_present CHECK (user_id IS NOT NULL OR guest_session_id IS NOT NULL)
);

CREATE INDEX idx_print_jobs_printer_status ON print_jobs(printer_id, status, queued_at);
CREATE INDEX idx_print_jobs_user_id ON print_jobs(user_id, created_at DESC);
CREATE INDEX idx_print_jobs_guest_session ON print_jobs(guest_session_id, created_at DESC);
CREATE INDEX idx_print_jobs_order_code ON print_jobs(order_code);

-- 6. Print Job Events (immutable state transition & progress log)
CREATE TABLE IF NOT EXISTS print_job_events (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    job_id UUID NOT NULL REFERENCES print_jobs(id) ON DELETE CASCADE,
    from_status TEXT,
    to_status TEXT NOT NULL,
    actor_type TEXT NOT NULL CHECK (actor_type IN ('user', 'guest', 'system', 'printer_agent', 'admin', 'payment')),
    actor_id TEXT,
    message TEXT NOT NULL DEFAULT '',
    metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_print_job_events_job_id ON print_job_events(job_id, created_at ASC);

-- 7. Print Files (ephemeral private storage references; never permanent)
CREATE TABLE IF NOT EXISTS print_files (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    job_id UUID REFERENCES print_jobs(id) ON DELETE CASCADE,
    user_id UUID REFERENCES profiles(id) ON DELETE SET NULL,
    guest_session_id UUID REFERENCES guest_sessions(id) ON DELETE SET NULL,
    storage_bucket TEXT NOT NULL,
    storage_path TEXT NOT NULL UNIQUE,
    original_filename TEXT NOT NULL,
    mime_type TEXT NOT NULL DEFAULT 'application/pdf',
    file_size_bytes BIGINT NOT NULL CHECK (file_size_bytes > 0),
    sha256_hash TEXT NOT NULL,
    page_count INTEGER NOT NULL CHECK (page_count > 0),
    status TEXT NOT NULL DEFAULT 'STORED' CHECK (status IN ('STORED', 'EXPIRED', 'DELETED', 'DELETE_FAILED')),
    delete_after TIMESTAMPTZ NOT NULL,
    deleted_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_print_files_cleanup ON print_files(status, delete_after);
CREATE INDEX idx_print_files_job_id ON print_files(job_id);

-- 8. Payments (separate from printing state)
CREATE TABLE IF NOT EXISTS payments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    payment_session_id TEXT NOT NULL UNIQUE,
    job_id UUID NOT NULL REFERENCES print_jobs(id) ON DELETE CASCADE,
    provider TEXT NOT NULL DEFAULT 'mock',
    provider_reference TEXT,
    amount_paise INTEGER NOT NULL CHECK (amount_paise >= 0),
    currency TEXT NOT NULL DEFAULT 'INR',
    status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN (
        'PENDING',
        'PROCESSING',
        'SUCCEEDED',
        'FAILED',
        'EXPIRED',
        'AMOUNT_MISMATCH',
        'REFUNDED'
    )),
    is_simulated BOOLEAN NOT NULL DEFAULT TRUE,
    idempotency_key TEXT UNIQUE,
    expires_at TIMESTAMPTZ NOT NULL,
    confirmed_at TIMESTAMPTZ,
    failure_reason TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_payments_job_id ON payments(job_id);
CREATE INDEX idx_payments_session_id ON payments(payment_session_id);

-- 9. Payment Events (idempotent webhook & state audit trail)
CREATE TABLE IF NOT EXISTS payment_events (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    payment_id UUID NOT NULL REFERENCES payments(id) ON DELETE CASCADE,
    event_id TEXT NOT NULL UNIQUE,
    event_type TEXT NOT NULL,
    amount_paise INTEGER,
    status TEXT NOT NULL,
    payload JSONB NOT NULL DEFAULT '{}'::jsonb,
    processed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_payment_events_payment_id ON payment_events(payment_id);

-- 10. Pricing Rules (paise per page)
CREATE TABLE IF NOT EXISTS pricing_rules (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    paper_size TEXT NOT NULL,
    color_mode TEXT NOT NULL CHECK (color_mode IN ('bw', 'color')),
    duplex BOOLEAN NOT NULL DEFAULT FALSE,
    price_per_page_paise INTEGER NOT NULL CHECK (price_per_page_paise > 0),
    duplex_discount_paise INTEGER NOT NULL DEFAULT 0 CHECK (duplex_discount_paise >= 0),
    is_active BOOLEAN NOT NULL DEFAULT TRUE,
    updated_by UUID REFERENCES profiles(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (paper_size, color_mode, duplex)
);

-- 11. Notifications (in-app notification history)
CREATE TABLE IF NOT EXISTS notifications (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id UUID REFERENCES profiles(id) ON DELETE CASCADE,
    guest_session_id UUID REFERENCES guest_sessions(id) ON DELETE CASCADE,
    job_id UUID REFERENCES print_jobs(id) ON DELETE CASCADE,
    category TEXT NOT NULL CHECK (category IN ('SUCCESS', 'ERROR', 'WARNING', 'INFORMATION')),
    code TEXT NOT NULL,
    title TEXT NOT NULL,
    message TEXT NOT NULL,
    dedup_key TEXT,
    is_read BOOLEAN NOT NULL DEFAULT FALSE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_notifications_user ON notifications(user_id, created_at DESC);
CREATE INDEX idx_notifications_guest ON notifications(guest_session_id, created_at DESC);

-- 12. Receipts
CREATE TABLE IF NOT EXISTS receipts (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    receipt_number TEXT NOT NULL UNIQUE,
    job_id UUID NOT NULL UNIQUE REFERENCES print_jobs(id) ON DELETE CASCADE,
    payment_id UUID NOT NULL REFERENCES payments(id) ON DELETE CASCADE,
    amount_paise INTEGER NOT NULL CHECK (amount_paise >= 0),
    is_simulated BOOLEAN NOT NULL DEFAULT TRUE,
    summary_json JSONB NOT NULL,
    issued_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 13. Audit Logs (security & admin actions, redacted)
CREATE TABLE IF NOT EXISTS audit_logs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    actor_type TEXT NOT NULL,
    actor_id TEXT,
    action TEXT NOT NULL,
    resource_type TEXT NOT NULL,
    resource_id TEXT,
    ip_hash TEXT,
    status TEXT NOT NULL DEFAULT 'success',
    details JSONB NOT NULL DEFAULT '{}'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_audit_logs_created_at ON audit_logs(created_at DESC);
CREATE INDEX idx_audit_logs_action ON audit_logs(action);

-- 14. System Settings
CREATE TABLE IF NOT EXISTS system_settings (
    key TEXT PRIMARY KEY,
    value JSONB NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    updated_by UUID REFERENCES profiles(id) ON DELETE SET NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 15. Distributed Atomic Rate Limit Buckets
CREATE TABLE IF NOT EXISTS rate_limit_buckets (
    bucket_key TEXT PRIMARY KEY,
    tokens INTEGER NOT NULL DEFAULT 0,
    window_start TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    expires_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX idx_rate_limit_expires ON rate_limit_buckets(expires_at);
