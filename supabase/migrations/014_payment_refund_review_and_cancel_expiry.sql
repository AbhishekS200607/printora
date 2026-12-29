-- Fix 3: If job cannot be queued during confirm_payment_and_enqueue_tx,
-- mark payment REVIEW_REQUIRED (for refund/review) with NO receipt or queued message.
-- Keep function permissions locked.

ALTER TABLE payments DROP CONSTRAINT IF EXISTS payments_status_check;
ALTER TABLE payments ADD CONSTRAINT payments_status_check CHECK (
    status IN (
        'PENDING',
        'PROCESSING',
        'SUCCEEDED',
        'FAILED',
        'EXPIRED',
        'AMOUNT_MISMATCH',
        'REFUNDED',
        'REVIEW_REQUIRED'
    )
);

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
SET search_path = public, extensions, pg_temp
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

        IF v_job.status IN ('DRAFT', 'VALIDATED', 'AWAITING_PAYMENT') THEN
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

        IF v_job.status IN ('DRAFT', 'VALIDATED', 'AWAITING_PAYMENT') THEN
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
        -- If job can no longer be queued (e.g. CANCELLED, EXPIRED, FAILED), mark payment for refund/review
        IF v_job.status NOT IN ('VALIDATED', 'AWAITING_PAYMENT') THEN
            UPDATE payments
            SET status = 'REVIEW_REQUIRED',
                failure_reason = 'Payment received for job in status ' || v_job.status || '; refund or manual review required.',
                slot_status = 'DONE',
                queue_position = NULL,
                updated_at = v_now
            WHERE id = v_payment.id
            RETURNING * INTO v_payment;

            INSERT INTO notifications (user_id, guest_session_id, job_id, category, code, title, message, dedup_key)
            VALUES (
                v_job.user_id,
                v_job.guest_session_id,
                v_job.id,
                'WARNING',
                'PAYMENT_REVIEW_REQUIRED',
                'Refund or review required',
                'Payment received for order ' || v_job.order_code || ' (' || v_job.status || '). No print was queued.',
                'pay_rev_' || v_payment.id
            );

            PERFORM recalculate_payment_fifo_queue(p_exclusive_slot);
            RETURN jsonb_build_object('duplicate', FALSE, 'payment', to_jsonb(v_payment), 'job', to_jsonb(v_job));
        END IF;

        UPDATE payments
        SET status = 'SUCCEEDED', confirmed_at = v_now,
            slot_status = 'DONE', queue_position = NULL, updated_at = v_now
        WHERE id = v_payment.id
        RETURNING * INTO v_payment;

        INSERT INTO print_job_events (job_id, from_status, to_status, actor_type, actor_id, message)
        VALUES (v_job.id, v_job.status, 'QUEUED', 'payment', p_payment_session_id, 'Payment confirmed; job queued for printing');
        UPDATE print_jobs SET status = 'QUEUED', queued_at = v_now, updated_at = v_now WHERE id = v_job.id;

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

REVOKE EXECUTE ON FUNCTION confirm_payment_and_enqueue_tx(TEXT, TEXT, TEXT, INTEGER, TEXT, TEXT, BOOLEAN, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION confirm_payment_and_enqueue_tx(TEXT, TEXT, TEXT, INTEGER, TEXT, TEXT, BOOLEAN, JSONB) TO service_role;
