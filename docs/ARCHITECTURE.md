# Printora Architecture

## System Overview
- **Frontend (`frontend/`)**: Same-origin static HTML5 + CSS3 + Vanilla JS ES modules. Uses IndexedDB for local temporary PDF caching, PDF.js for client-side page preview, and Server-Sent Events (`/api/realtime/stream`) with automatic reconnection and polling fallback.
- **Backend (`backend/`)**: Fastify REST API with layered middleware (Helmet CSP, CORS, HttpOnly Cookies, Distributed Rate Limiter, Role/Session Auth), PDF validation (`pdf-lib`), deterministic integer-paise pricing, modular payment provider interface, FIFO queue service, and Virtual Printer Simulator.
- **Database (`supabase/`)**: 15 PostgreSQL tables with UUID keys, integer paise monetary values, atomic `claim_next_print_job` and `consume_rate_limit` RPCs, and Row Level Security policies.
- **Printer Agent (`printer-agent/`)**: Python agent supporting both `VirtualPrinterAdapter` and future Raspberry Pi `CupsPrinterAdapter` via `lp`/`lpstat`.
