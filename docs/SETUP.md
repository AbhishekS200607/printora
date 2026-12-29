# Printora — Setup & Deployment

## 1. Local Virtual Prototype (No Supabase Required)
1. Copy `backend/.env.example` to `.env` (leave `LOCAL_DEV_MODE=true`).
2. Run `npm run install:all && npm start`.

## 2. Production Supabase Cloud Deployment
1. Create a Supabase project and a **private** Storage bucket named `smartprint-temp-pdfs`.
2. Run `supabase/migrations/001_initial_schema.sql`, `002_atomic_functions.sql`, `supabase/policies/001_rls_policies.sql`, and `supabase/seed.sql` in the Supabase SQL Editor.
3. Set `LOCAL_DEV_MODE=false`, `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, and strong `COOKIE_SECRET` / `CSRF_SECRET` in `.env`.
4. Deploy `backend/` (which also serves `frontend/` on the same origin) behind HTTPS.

## 3. Future Raspberry Pi CUPS Agent
```bash
cd printer-agent
pip install -r requirements.txt
SMARTPRINT_DRIVER_MODE=cups SMARTPRINT_CUPS_PRINTER=HP_LaserJet python main.py
```
