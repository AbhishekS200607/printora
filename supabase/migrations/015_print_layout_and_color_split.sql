-- Migration 015: Add N-up layout, orientation, and Smart Color/B&W split columns on print_jobs

ALTER TABLE public.print_jobs
  ADD COLUMN IF NOT EXISTS pages_per_sheet INTEGER NOT NULL DEFAULT 1 CHECK (pages_per_sheet IN (1, 2, 4)),
  ADD COLUMN IF NOT EXISTS orientation TEXT NOT NULL DEFAULT 'portrait' CHECK (orientation IN ('portrait', 'landscape')),
  ADD COLUMN IF NOT EXISTS color_pages_count INTEGER CHECK (color_pages_count IS NULL OR color_pages_count >= 0),
  ADD COLUMN IF NOT EXISTS bw_pages_count INTEGER CHECK (bw_pages_count IS NULL OR bw_pages_count >= 0);

ALTER TABLE public.print_jobs
  DROP CONSTRAINT IF EXISTS print_jobs_color_mode_check;

ALTER TABLE public.print_jobs
  ADD CONSTRAINT print_jobs_color_mode_check CHECK (color_mode IN ('bw', 'color', 'auto'));
