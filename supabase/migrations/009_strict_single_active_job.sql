-- Fix 5: Guarantee at most one ASSIGNED/PRINTING job per printer even if a lease expires
-- before the health worker runs recovery.

CREATE OR REPLACE FUNCTION claim_next_print_job(
    p_printer_id UUID,
    p_lease_token TEXT,
    p_lease_seconds INTEGER DEFAULT 90
)
RETURNS TABLE (
    id UUID,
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
    IF NOT EXISTS (
        SELECT 1 FROM printers p
        WHERE p.id = p_printer_id
          AND p.is_enabled = TRUE
          AND p.status = 'online'
          AND (p.active_lease_job_id IS NULL OR p.lease_expires_at <= NOW())
    ) THEN
        RETURN;
    END IF;

    -- Block if any job is already ASSIGNED, PRINTING, FAILED, or REVIEW_REQUIRED on this printer
    IF EXISTS (
        SELECT 1 FROM print_jobs pj
        WHERE pj.printer_id = p_printer_id
          AND pj.status IN ('ASSIGNED', 'PRINTING', 'FAILED', 'REVIEW_REQUIRED')
    ) THEN
        RETURN;
    END IF;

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
    WHERE print_jobs.id = v_job_id;

    UPDATE printers
    SET active_lease_job_id = v_job_id,
        lease_expires_at = NOW() + make_interval(secs => p_lease_seconds),
        status = 'busy',
        updated_at = NOW()
    WHERE printers.id = p_printer_id;

    INSERT INTO print_job_events (job_id, from_status, to_status, actor_type, actor_id, message)
    VALUES (v_job_id, 'QUEUED', 'ASSIGNED', 'printer_agent', p_printer_id::TEXT, 'Job claimed atomically by printer agent');

    RETURN QUERY
    SELECT pj.id, pj.order_code, pj.document_name, pj.page_range,
           pj.selected_pages_count, pj.copies, pj.color_mode, pj.paper_size, pj.duplex
    FROM print_jobs pj
    WHERE pj.id = v_job_id;
END;
$$;
