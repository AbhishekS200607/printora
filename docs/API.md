# Printora API Reference

All errors return a consistent structured envelope:
```json
{
  "error": {
    "code": "ERROR_CODE",
    "message": "User-friendly explanation",
    "requestId": "req-123",
    "retryable": false
  }
}
```

## Endpoints
- `GET /api/health` — Server status and active mode.
- `POST /api/auth/guest` — Issue HttpOnly guest session cookie.
- `POST /api/auth/register` / `POST /api/auth/login` / `POST /api/auth/logout` / `GET /api/auth/me` / `PATCH /api/auth/profile`.
- `GET /api/printers` & `GET /api/printers/:idOrCode` — Enabled stations and capabilities.
- `GET /api/pricing` — Active paise pricing rules & system limits.
- `POST /api/files/upload` — Multipart PDF upload, signature/encryption/size/page validation.
- `POST /api/jobs` / `GET /api/jobs` / `GET /api/jobs/:jobId` / `POST /api/jobs/:jobId/cancel`.
- `POST /api/payments/sessions` / `GET /api/payments/sessions/:id` / `POST /api/payments/sessions/:id/simulate` / `POST /api/payments/webhook`.
- `GET /api/realtime/stream` — SSE live updates.
- `GET/POST/PUT /api/admin/*` — Admin-only stats, jobs, CSV export, printer simulator controls, pricing, maintenance, cleanup, and audit logs.
