-- Migration 016: Add fit_to_page, rotation_deg, clean_scan, corner_stamp, and bulk_discount_paise on print_jobs

ALTER TABLE public.print_jobs
  ADD COLUMN IF NOT EXISTS fit_to_page BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS rotation_deg INTEGER NOT NULL DEFAULT 0 CHECK (rotation_deg IN (0, 90, 180, 270)),
  ADD COLUMN IF NOT EXISTS clean_scan BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS corner_stamp TEXT,
  ADD COLUMN IF NOT EXISTS bulk_discount_paise INTEGER NOT NULL DEFAULT 0 CHECK (bulk_discount_paise >= 0);

INSERT INTO public.system_settings (key, value)
VALUES ('max_daily_pages_per_user', '250'::jsonb)
ON CONFLICT (key) DO NOTHING;
