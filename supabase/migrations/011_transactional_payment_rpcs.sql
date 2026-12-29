-- Transactional RPCs to collapse the payment flow from 31 DB calls to <= 7 calls
-- while preserving strict idempotency, FIFO ordering, and receipt integrity.

CREATE OR REPLACE FUNCTION create_payment_session_tx(
    p_job_id UUID,
    p_payment_session_id TEXT,
    p_provider TEXT,
    p_provider_reference TEXT,
    p_is_simulated BOOLEAN,
    p_idempotency_key TEXT,
    p_ttl_minutes INTEGER,
    p_exclusive_slot BOOLEAN DEFAULT TRUE
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
    v_maint JSONB;
    v_job print_jobs%ROWTYPE;
    v_payment payments%ROWTYPE;
BEGIN
    SELECT value INTO v_maint FROM system_settings WHERE key = 'maintenance_mode';
    IF v_maint IS NOT NULL AND COALESCE((v_maint->>'enabled')::BOOLEAN, FALSE) THEN
        RAISE EXCEPTION 'MAINTENANCE_MODE:%', COALESCE(NULLIF(v_maint->>'message', ''), 'Maintenance mode is active.');
    END IF;

    SELECT * INTO v_job FROM print_jobs WHERE id = p_job_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'NOT_FOUND:Print job';
    END IF;

    IF v_job.status NOT IN ('VALIDATED', 'AWAITING_PAYMENT') THEN
        RAISE EXCEPTION 'CONFLICT:Cannot initiate payment for job in status %.', v_job.status;
    END IF;

    -- Return existing non-expired pending payment
    SELECT * INTO v_payment
    FROM payments
    WHERE job_id = p_job_id AND status = 'PENDING' AND expires_at > NOW()
    ORDER BY created_at DESC
    LIMIT 1;

    IF FOUND THEN
        RETURN jsonb_build_object('payment', to_jsonb(v_payment), 'job', to_jsonb(v_job));
    END IF;

    INSERT INTO payments (
        payment_session_id, job_id, provider, provider_reference,
        amount_paise, currency, status, is_simulated, idempotency_key, expires_at
    )
    VALUES (
        p_payment_session_id, p_job_id, p_provider, p_provider_reference,
        v_job.total_amount_paise, 'INR', 'PENDING', p_is_simulated,
        NULLIF(p_idempotency_key, ''), NOW() + make_interval(mins => p_ttl_minutes)
    )
    RETURNING * INTO v_payment;

    PERFORM recalculate_payment_fifo_queue(p_exclusive_slot);
    SELECT * INTO v_payment FROM payments WHERE id = v_payment.id;

    IF v_job.status = 'VALIDATED' THEN
        UPDATE print_jobs
        SET status = 'AWAITING_PAYMENT', updated_at = NOW()
        WHERE id = p_job_id
        RETURNING * INTO v_job;

        INSERT INTO print_job_events (job_id, from_status, to_status, actor_type, actor_id, message)
        VALUES (p_job_id, 'VALIDATED', 'AWAITING_PAYMENT', 'payment', p_payment_session_id, 'Awaiting simulated payment confirmation');
    END IF;

    RETURN jsonb_build_object('payment', to_jsonb(v_payment), 'job', to_jsonb(v_job));
END;
$$;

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
AS $$
DECLARE
    v_payment payments%ROWTYPE;
    v_job print_jobs%ROWTYPE;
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

    SELECT * INTO v_job FROM print_jobs WHERE id = v_payment.job_id FOR UPDATE;

    -- Idempotent event insert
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

    -- Expiry check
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

    -- Amount mismatch check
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

    -- Failed check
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

    -- Succeeded: settle payment, enqueue job, recalculate printer queue, create receipt & notification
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
