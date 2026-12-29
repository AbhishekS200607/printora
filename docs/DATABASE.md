# Database & Storage Design

Migrations are located in `supabase/migrations/`:
- `001_initial_schema.sql` — 15 tables (`profiles`, `guest_sessions`, `printers`, `printer_capabilities`, `print_jobs`, `print_job_events`, `print_files`, `payments`, `payment_events`, `pricing_rules`, `notifications`, `receipts`, `audit_logs`, `system_settings`, `rate_limit_buckets`).
- `002_atomic_functions.sql` — `claim_next_print_job` (`FOR UPDATE SKIP LOCKED`) and `consume_rate_limit`.
- `supabase/policies/001_rls_policies.sql` — Strict Row Level Security on all tables.
- `supabase/seed.sql` — Default virtual stations, capabilities, paise pricing rules, and system settings.
