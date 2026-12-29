-- Atomic Queue Assignment, State Transitions & Distributed Rate Limiting

-- 1. Atomic FIFO Queue Job Claim for Printer Agent
CREATE OR REPLACE FUNCTION claim_next_print_job(
    p_printer_id UUID,
    p_lease_token TEXT,
    p_lease_seconds INTEGER DEFAULT 60
)
RETURNS TABLE (
    job_id UUID,
    order_code TEXT,
    document_name TEXT,
    page_range TEXT,
    selected_pages_count INTEGER,
    copies INTEGER,
    color_mode TEXT,
    paper_size TEXT,
    duplex BOOLEAN
)
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
    v_job_id UUID;
BEGIN
    -- Ensure printer has no active non-expired lease
    IF EXISTS (
        SELECT 1 FROM printers
        WHERE id = p_printer_id
          AND active_lease_job_id IS NOT NULL
          AND lease_expires_at > NOW()
    ) THEN
        RETURN;
    END IF;

    -- Lock the oldest QUEUED job for this printer
    SELECT pj.id INTO v_job_id
    FROM print_jobs pj
    WHERE pj.printer_id = p_printer_id
      AND pj.status = 'QUEUED'
    ORDER BY pj.queued_at ASC, pj.created_at ASC
    FOR UPDATE SKIP LOCKED
    LIMIT 1;

    IF v_job_id IS NULL THEN
        RETURN;
    END IF;

    UPDATE print_jobs
    SET status = 'ASSIGNED',
        lease_token = p_lease_token,
        updated_at = NOW()
    WHERE id = v_job_id;

    UPDATE printers
    SET active_lease_job_id = v_job_id,
        lease_expires_at = NOW() + make_interval(secs => p_lease_seconds),
        status = 'busy',
        updated_at = NOW()
    WHERE id = p_printer_id;

    INSERT INTO print_job_events (job_id, from_status, to_status, actor_type, actor_id, message)
    VALUES (v_job_id, 'QUEUED', 'ASSIGNED', 'printer_agent', p_printer_id::TEXT, 'Job claimed atomically by printer agent');

    RETURN QUERY
    SELECT pj.id, pj.order_code, pj.document_name, pj.page_range,
           pj.selected_pages_count, pj.copies, pj.color_mode, pj.paper_size, pj.duplex
    FROM print_jobs pj
    WHERE pj.id = v_job_id;
END;
$$;

-- 2. Atomic Distributed Rate Limit Counter
CREATE OR REPLACE FUNCTION consume_rate_limit(
    p_bucket_key TEXT,
    p_limit INTEGER,
    p_window_seconds INTEGER
)
RETURNS TABLE (
    allowed BOOLEAN,
    remaining INTEGER,
    reset_at TIMESTAMPTZ
)
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
    v_now TIMESTAMPTZ := NOW();
    v_tokens INTEGER;
    v_expires_at TIMESTAMPTZ;
BEGIN
    INSERT INTO rate_limit_buckets (bucket_key, tokens, window_start, expires_at)
    VALUES (p_bucket_key, 1, v_now, v_now + make_interval(secs => p_window_seconds))
    ON CONFLICT (bucket_key) DO UPDATE
    SET tokens = CASE
            WHEN rate_limit_buckets.expires_at <= v_now THEN 1
            ELSE rate_limit_buckets.tokens + 1
        END,
        window_start = CASE
            WHEN rate_limit_buckets.expires_at <= v_now THEN v_now
            ELSE rate_limit_buckets.window_start
        END,
        expires_at = CASE
            WHEN rate_limit_buckets.expires_at <= v_now THEN v_now + make_interval(secs => p_window_seconds)
            ELSE rate_limit_buckets.expires_at
        END
    RETURNING rate_limit_buckets.tokens, rate_limit_buckets.expires_at
    INTO v_tokens, v_expires_at;

    allowed := v_tokens <= p_limit;
    remaining := GREATEST(0, p_limit - v_tokens);
    reset_at := v_expires_at;
    RETURN NEXT;
END;
$$;
