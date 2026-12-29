# Security Architecture

- **No permanent document storage**: PDFs are validated on upload, stored in private temporary storage with short-lived signed download URLs, and deleted upon completion, cancellation, or TTL expiry.
- **Session & RBAC**: HttpOnly SameSite=Lax cookies for guest and user sessions; explicit `role = 'admin'` enforcement for `/api/admin/*`.
- **Rate Limiting**: Distributed atomic counters (`consume_rate_limit`) enforcing per-IP and per-session limits with `HTTP 429` + `Retry-After`.
- **Payment Integrity**: Server-side integer paise calculation, idempotent event deduplication (`payment_events.event_id`), and strict separation of simulated vs. live orders.
- **Hardware Fault Safety**: Ambiguous mid-print interruptions flag jobs as `REVIEW_REQUIRED` instead of blindly reprinting.
