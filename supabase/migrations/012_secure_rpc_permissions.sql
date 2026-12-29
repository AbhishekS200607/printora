-- Security Hardening: Lock down EXECUTE permissions on all privileged RPCs,
-- set fixed search_path on all SECURITY DEFINER functions, and enforce
-- allowMockPayments inside confirm_payment_and_enqueue_tx.

-- 1. Revoke EXECUTE from PUBLIC, anon, authenticated and grant ONLY to service_role
REVOKE ALL ON FUNCTION claim_next_print_job(UUID, TEXT, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION claim_next_print_job(UUID, TEXT, INTEGER) TO service_role;

REVOKE ALL ON FUNCTION consume_rate_limit(TEXT, INTEGER, INTEGER) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION consume_rate_limit(TEXT, INTEGER, INTEGER) TO service_role;

REVOKE ALL ON FUNCTION recalculate_payment_fifo_queue(BOOLEAN) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION recalculate_payment_fifo_queue(BOOLEAN) TO service_role;

REVOKE ALL ON FUNCTION create_payment_session_tx(UUID, TEXT, TEXT, TEXT, BOOLEAN, TEXT, INTEGER, BOOLEAN) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION create_payment_session_tx(UUID, TEXT, TEXT, TEXT, BOOLEAN, TEXT, INTEGER, BOOLEAN) TO service_role;

REVOKE ALL ON FUNCTION confirm_payment_and_enqueue_tx(TEXT, TEXT, TEXT, INTEGER, TEXT, TEXT, BOOLEAN, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION confirm_payment_and_enqueue_tx(TEXT, TEXT, TEXT, INTEGER, TEXT, TEXT, BOOLEAN, JSONB) TO service_role;

-- is_admin() is referenced by RLS policies for authenticated users, so revoke from PUBLIC/anon only
REVOKE ALL ON FUNCTION is_admin() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION is_admin() TO authenticated, service_role;

-- 2. Set fixed search_path on all SECURITY DEFINER functions
ALTER FUNCTION claim_next_print_job(UUID, TEXT, INTEGER) SET search_path = public, pg_temp;
ALTER FUNCTION consume_rate_limit(TEXT, INTEGER, INTEGER) SET search_path = public, pg_temp;
ALTER FUNCTION recalculate_payment_fifo_queue(BOOLEAN) SET search_path = public, pg_temp;
ALTER FUNCTION create_payment_session_tx(UUID, TEXT, TEXT, TEXT, BOOLEAN, TEXT, INTEGER, BOOLEAN) SET search_path = public, pg_temp;
ALTER FUNCTION is_admin() SET search_path = public, pg_temp;

-- 3. Enforce allowMockPayments guard inside confirm_payment_and_enqueue_tx + fixed search_path
CREATE OR REPLACE FUNCTION confirm_payment_and_enqueue_tx(
    p_payment_session_id TEXT,
    p_event_id TEXT,
    p_status TEXT,
    p_amount_paise INTEGER,
    p_reason TEXT,
    p_receipt_number TEXT,
    p_exclusive_slot BOOLEAN DEFAULT TRUE,
    p_payload JSONB DEFAULT '{}'::jsonb
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
    v_payment payments%ROWTYPE;
    v_job print_jobs%ROWTYPE;
    v_pay_settings JSONB;
    v_ppm INTEGER := 12;
    v_inserted_event UUID;
    v_now TIMESTAMPTZ := NOW();
    v_is_demo_obs BOOLEAN := COALESCE((p_payload->>'demoObserved')::BOOLEAN, FALSE);
    v_status_label TEXT;
BEGIN
    SELECT * INTO v_payment
    FROM payments
    WHERE payment_session_id = p_payment_session_id
    FOR UPDATE;

    IF NOT FOUND THEN
        RAISE EXCEPTION 'NOT_FOUND:Payment session';
    END IF;

    -- Block simulated payment confirmation when allowMockPayments is disabled
    IF v_payment.is_simulated THEN
        SELECT value INTO v_pay_settings FROM system_settings WHERE key = 'payment_settings';
        IF v_pay_settings IS NOT NULL AND COALESCE((v_pay_settings->>'allowMockPayments')::BOOLEAN, FALSE) = FALSE THEN
            RAISE EXCEPTION 'FORBIDDEN:Simulated payments are disabled.';
        END IF;
    END IF;

    SELECT * INTO v_job FROM print_jobs WHERE id = v_payment.job_id FOR UPDATE;

    INSERT INTO payment_events (payment_id, event_id, event_type, amount_paise, status, payload)
    VALUES (
        v_payment.id,
        p_event_id,
        'payment.' || LOWER(p_status),
        p_amount_paise,
        p_status,
        COALESCE(p_payload, '{}'::jsonb)
    )
    ON CONFLICT (event_id) DO NOTHING
    RETURNING id INTO v_inserted_event;

    IF v_inserted_event IS NULL OR v_payment.status = 'SUCCEEDED' THEN
        RETURN jsonb_build_object('duplicate', TRUE, 'payment', to_jsonb(v_payment), 'job', to_jsonb(v_job));
    END IF;

    IF p_status = 'EXPIRED' OR (v_payment.expires_at < v_now AND p_status = 'SUCCEEDED') THEN
        UPDATE payments
        SET status = 'EXPIRED', failure_reason = COALESCE(p_reason, 'Payment session expired.'),
            slot_status = 'DONE', queue_position = NULL, updated_at = v_now
        WHERE id = v_payment.id
        RETURNING * INTO v_payment;

        IF v_job.status <> 'EXPIRED' THEN
            INSERT INTO print_job_events (job_id, from_status, to_status, actor_type, actor_id, message)
            VALUES (v_job.id, v_job.status, 'EXPIRED', 'payment', p_payment_session_id, 'Payment session expired');
            UPDATE print_jobs SET status = 'EXPIRED', updated_at = v_now WHERE id = v_job.id RETURNING * INTO v_job;
        END IF;

        PERFORM recalculate_payment_fifo_queue(p_exclusive_slot);
        RETURN jsonb_build_object('duplicate', FALSE, 'payment', to_jsonb(v_payment), 'job', to_jsonb(v_job));
    END IF;

    IF p_status = 'AMOUNT_MISMATCH' OR (p_status = 'SUCCEEDED' AND p_amount_paise <> v_payment.amount_paise) THEN
        UPDATE payments
        SET status = 'AMOUNT_MISMATCH',
            failure_reason = COALESCE(p_reason, 'Expected ' || v_payment.amount_paise || ' paise, received ' || p_amount_paise || ' paise.'),
            slot_status = 'DONE', queue_position = NULL, updated_at = v_now
        WHERE id = v_payment.id
        RETURNING * INTO v_payment;

        IF v_job.status <> 'REVIEW_REQUIRED' THEN
            INSERT INTO print_job_events (job_id, from_status, to_status, actor_type, actor_id, message)
            VALUES (v_job.id, v_job.status, 'REVIEW_REQUIRED', 'payment', p_payment_session_id, 'Payment amount mismatch flagged for review');
            UPDATE print_jobs SET status = 'REVIEW_REQUIRED', updated_at = v_now WHERE id = v_job.id RETURNING * INTO v_job;
        END IF;

        PERFORM recalculate_payment_fifo_queue(p_exclusive_slot);
        RETURN jsonb_build_object('duplicate', FALSE, 'payment', to_jsonb(v_payment), 'job', to_jsonb(v_job));
    END IF;

    IF p_status = 'FAILED' THEN
        UPDATE payments
        SET status = 'FAILED', failure_reason = COALESCE(p_reason, 'Payment failed.'),
            slot_status = 'DONE', queue_position = NULL, updated_at = v_now
        WHERE id = v_payment.id
        RETURNING * INTO v_payment;

        INSERT INTO notifications (user_id, guest_session_id, job_id, category, code, title, message, dedup_key)
        VALUES (v_job.user_id, v_job.guest_session_id, v_job.id, 'ERROR', 'PAYMENT_FAILED', 'Payment failed', v_payment.failure_reason, 'pay_fail_' || v_payment.id);

        PERFORM recalculate_payment_fifo_queue(p_exclusive_slot);
        RETURN jsonb_build_object('duplicate', FALSE, 'payment', to_jsonb(v_payment), 'job', to_jsonb(v_job));
    END IF;

    IF p_status = 'SUCCEEDED' THEN
        UPDATE payments
        SET status = 'SUCCEEDED', confirmed_at = v_now,
            slot_status = 'DONE', queue_position = NULL, updated_at = v_now
        WHERE id = v_payment.id
        RETURNING * INTO v_payment;

        IF v_job.status = 'AWAITING_PAYMENT' OR v_job.status = 'VALIDATED' THEN
            INSERT INTO print_job_events (job_id, from_status, to_status, actor_type, actor_id, message)
            VALUES (v_job.id, v_job.status, 'QUEUED', 'payment', p_payment_session_id, 'Payment confirmed; job queued for printing');
            UPDATE print_jobs SET status = 'QUEUED', queued_at = v_now, updated_at = v_now WHERE id = v_job.id;
        END IF;

        SELECT COALESCE(pages_per_minute, 12) INTO v_ppm FROM printers WHERE id = v_job.printer_id;

        WITH q AS (
            SELECT
                id,
                ROW_NUMBER() OVER (ORDER BY COALESCE(queued_at, created_at) ASC) AS pos,
                COALESCE(SUM(GREATEST(0, selected_pages_count * copies - pages_printed)) OVER (
                    ORDER BY COALESCE(queued_at, created_at) ASC
                    ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
                ), 0) AS pages_ahead
            FROM print_jobs
            WHERE printer_id = v_job.printer_id AND status IN ('QUEUED', 'ASSIGNED', 'PRINTING')
        )
        UPDATE print_jobs pj
        SET queue_position = q.pos::INTEGER,
            estimated_wait_seconds = CEIL((q.pages_ahead::NUMERIC / GREATEST(v_ppm, 1)) * 60)::INTEGER,
            updated_at = v_now
        FROM q
        WHERE pj.id = q.id;

        SELECT * INTO v_job FROM print_jobs WHERE id = v_job.id;

        v_status_label := CASE
            WHEN v_is_demo_obs THEN 'Payment observed — demo mode'
            WHEN v_payment.is_simulated THEN 'Demo payment'
            ELSE 'Verified payment'
        END;

        INSERT INTO receipts (receipt_number, job_id, payment_id, amount_paise, is_simulated, summary_json)
        VALUES (
            p_receipt_number,
            v_job.id,
            v_payment.id,
            v_payment.amount_paise,
            v_payment.is_simulated,
            jsonb_build_object(
                'orderCode', v_job.order_code,
                'documentName', v_job.document_name,
                'pages', v_job.selected_pages_count,
                'copies', v_job.copies,
                'colorMode', v_job.color_mode,
                'paperSize', v_job.paper_size,
                'duplex', v_job.duplex,
                'amountPaise', v_payment.amount_paise,
                'isSimulated', v_payment.is_simulated,
                'statusLabel', v_status_label
            )
        )
        ON CONFLICT (job_id) DO NOTHING;

        INSERT INTO notifications (user_id, guest_session_id, job_id, category, code, title, message, dedup_key)
        VALUES (
            v_job.user_id,
            v_job.guest_session_id,
            v_job.id,
            'SUCCESS',
            'PAYMENT_CONFIRMED',
            CASE WHEN v_is_demo_obs THEN 'Payment observed — demo mode' ELSE 'Payment confirmed' END,
            'Order ' || v_job.order_code || ' added to print queue at position #' || COALESCE(v_job.queue_position, 1) || '.',
            'pay_ok_' || v_payment.id
        );

        PERFORM recalculate_payment_fifo_queue(p_exclusive_slot);
        RETURN jsonb_build_object('duplicate', FALSE, 'payment', to_jsonb(v_payment), 'job', to_jsonb(v_job));
    END IF;

    RETURN jsonb_build_object('duplicate', FALSE, 'payment', to_jsonb(v_payment), 'job', to_jsonb(v_job));
END;
$$;
