-- Migration 018: Class Share Hub (revocation/creator), HELD OTP Release, and Paper Sheet Stock

ALTER TABLE public.print_files
  ADD COLUMN IF NOT EXISTS share_code TEXT,
  ADD COLUMN IF NOT EXISTS share_expires_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS share_revoked_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS shared_by_user_id UUID REFERENCES public.profiles(id) ON DELETE SET NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_print_files_share_code
  ON public.print_files (share_code)
  WHERE share_code IS NOT NULL;

ALTER TABLE public.print_jobs
  ADD COLUMN IF NOT EXISTS shared_from_file_id UUID REFERENCES public.print_files(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS payer_label TEXT,
  ADD COLUMN IF NOT EXISTS release_pin TEXT,
  ADD COLUMN IF NOT EXISTS released_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS held_expires_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS sheets_needed INTEGER NOT NULL DEFAULT 1;

-- Normalize any prior HELD/PAID_HELD rows before tightening constraint
UPDATE public.print_jobs SET status = 'HELD' WHERE status = 'PAID_HELD';

ALTER TABLE public.print_jobs DROP CONSTRAINT IF EXISTS print_jobs_status_check;
ALTER TABLE public.print_jobs ADD CONSTRAINT print_jobs_status_check CHECK (
    status IN (
        'DRAFT',
        'VALIDATED',
        'AWAITING_PAYMENT',
        'HELD',
        'QUEUED',
        'ASSIGNED',
        'PRINTING',
        'COMPLETED',
        'FAILED',
        'CANCELLED',
        'EXPIRED',
        'REVIEW_REQUIRED'
    )
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_print_jobs_printer_held_pin
  ON public.print_jobs (printer_id, release_pin)
  WHERE status = 'HELD' AND release_pin IS NOT NULL;

ALTER TABLE public.printers
  ADD COLUMN IF NOT EXISTS paper_sheets INTEGER NOT NULL DEFAULT 500 CHECK (paper_sheets >= 0),
  ADD COLUMN IF NOT EXISTS paper_capacity_sheets INTEGER NOT NULL DEFAULT 500 CHECK (paper_capacity_sheets > 0);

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
    v_next_status TEXT;
    v_pin TEXT;
    v_attempts INTEGER := 0;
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

        PERFORM recalculate_payment_fifo_queue(p_exclusive_slot);
        RETURN jsonb_build_object('duplicate', FALSE, 'payment', to_jsonb(v_payment), 'job', to_jsonb(v_job));
    END IF;

    IF p_status IN ('FAILED', 'REVIEW_REQUIRED') THEN
        UPDATE payments
        SET status = p_status,
            failure_reason = COALESCE(p_reason, 'Payment requires verification.'),
            slot_status = 'DONE', queue_position = NULL, updated_at = v_now
        WHERE id = v_payment.id
        RETURNING * INTO v_payment;

        PERFORM recalculate_payment_fifo_queue(p_exclusive_slot);
        RETURN jsonb_build_object('duplicate', FALSE, 'payment', to_jsonb(v_payment), 'job', to_jsonb(v_job));
    END IF;

    IF p_status = 'SUCCEEDED' THEN
        IF v_job.status NOT IN ('DRAFT', 'VALIDATED', 'AWAITING_PAYMENT') THEN
            UPDATE payments
            SET status = 'REVIEW_REQUIRED',
                failure_reason = 'Late payment received after job was ' || v_job.status || '; refund or manual review required.',
                slot_status = 'DONE', queue_position = NULL, updated_at = v_now
            WHERE id = v_payment.id
            RETURNING * INTO v_payment;

            PERFORM recalculate_payment_fifo_queue(p_exclusive_slot);
            RETURN jsonb_build_object('duplicate', FALSE, 'payment', to_jsonb(v_payment), 'job', to_jsonb(v_job));
        END IF;

        UPDATE payments
        SET status = 'SUCCEEDED', confirmed_at = v_now,
            slot_status = 'DONE', queue_position = NULL, updated_at = v_now
        WHERE id = v_payment.id
        RETURNING * INTO v_payment;

        IF v_job.shared_from_file_id IS NOT NULL AND v_job.released_at IS NULL THEN
            v_next_status := 'HELD';
            LOOP
                v_attempts := v_attempts + 1;
                v_pin := LPAD((FLOOR(RANDOM() * 9000) + 1000)::TEXT, 4, '0');
                EXIT WHEN NOT EXISTS (
                    SELECT 1 FROM print_jobs
                    WHERE printer_id = v_job.printer_id AND status = 'HELD' AND release_pin = v_pin
                ) OR v_attempts >= 25;
            END LOOP;

            INSERT INTO print_job_events (job_id, from_status, to_status, actor_type, actor_id, message)
            VALUES (v_job.id, v_job.status, 'HELD', 'payment', p_payment_session_id, 'Payment confirmed; held until 4-digit OTP or station QR release');
            UPDATE print_jobs
            SET status = 'HELD',
                release_pin = v_pin,
                held_expires_at = v_now + INTERVAL '24 hours',
                updated_at = v_now
            WHERE id = v_job.id;
        ELSE
            v_next_status := 'QUEUED';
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
        END IF;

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
            'Payment confirmed',
            CASE WHEN v_next_status = 'HELD'
              THEN 'Order ' || v_job.order_code || ' paid. Enter your OTP at the station or scan the station QR to print.'
              ELSE 'Order ' || v_job.order_code || ' has been added to the print queue.'
            END,
            'pay_ok_' || v_job.id::TEXT
        )
        ON CONFLICT (dedup_key) DO NOTHING;

        PERFORM recalculate_payment_fifo_queue(p_exclusive_slot);
        RETURN jsonb_build_object('duplicate', FALSE, 'payment', to_jsonb(v_payment), 'job', to_jsonb(v_job));
    END IF;

    RETURN jsonb_build_object('duplicate', FALSE, 'payment', to_jsonb(v_payment), 'job', to_jsonb(v_job));
END;
$$;

REVOKE EXECUTE ON FUNCTION public.confirm_payment_and_enqueue_tx(TEXT, TEXT, TEXT, INTEGER, TEXT, TEXT, BOOLEAN, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.confirm_payment_and_enqueue_tx(TEXT, TEXT, TEXT, INTEGER, TEXT, TEXT, BOOLEAN, JSONB) TO service_role;
