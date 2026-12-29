-- Fix 1 (Perf): Single atomic PostgreSQL RPC for FIFO payment queue recalculation

CREATE OR REPLACE FUNCTION recalculate_payment_fifo_queue(
    p_exclusive_slot BOOLEAN DEFAULT TRUE
)
RETURNS INTEGER
LANGUAGE plpgsql
SECURITY DEFINER
AS $$
DECLARE
    v_pending_count INTEGER := 0;
BEGIN
    -- 1. Mark any non-PENDING payments that are not yet DONE
    UPDATE payments
    SET slot_status = 'DONE',
        queue_position = NULL,
        updated_at = NOW()
    WHERE status <> 'PENDING'
      AND (slot_status <> 'DONE' OR queue_position IS NOT NULL);

    -- 2. Atomically compute FIFO queue_position and slot_status for PENDING payments
    WITH ranked AS (
        SELECT
            id,
            ROW_NUMBER() OVER (ORDER BY created_at ASC, id ASC) AS new_pos,
            ROW_NUMBER() OVER (PARTITION BY amount_paise ORDER BY created_at ASC, id ASC) AS amount_rank
        FROM payments
        WHERE status = 'PENDING'
    )
    UPDATE payments p
    SET queue_position = r.new_pos::INTEGER,
        slot_status = CASE
            WHEN p_exclusive_slot AND r.amount_rank > 1 THEN 'WAITING'
            ELSE 'ACTIVE'
        END,
        updated_at = NOW()
    FROM ranked r
    WHERE p.id = r.id
      AND (
          p.queue_position IS DISTINCT FROM r.new_pos::INTEGER
          OR p.slot_status IS DISTINCT FROM (
              CASE WHEN p_exclusive_slot AND r.amount_rank > 1 THEN 'WAITING' ELSE 'ACTIVE' END
          )
      );

    SELECT COUNT(*) INTO v_pending_count FROM payments WHERE status = 'PENDING';
    RETURN v_pending_count;
END;
$$;
