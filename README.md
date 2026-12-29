# printora. — Printing, Simplified.

Printora is a modular, mobile-first self-service printing platform built with **Vanilla JavaScript ES Modules**, **HTML5/CSS3**, **PDF.js**, **IndexedDB**, **Node.js + Fastify**, and **Supabase** (PostgreSQL, Auth, Realtime, Private Storage).

> **Prototype Mode**: Runs completely without a Raspberry Pi, physical printer, or real-money payment gateway using a built-in **Virtual Printer Simulator** and **Synthetic Payment Provider**.

## Quick Start (Local Virtual Mode)

```bash
npm run install:all
npm start
```

Open `http://localhost:3000`:
- **Customer Flow**: Select a station (e.g., `LIB-01`) -> Upload PDF -> Preview & Configure -> Slide to Confirm -> Simulate Payment -> Watch Live Virtual Printing & Receipt.
- **Demo Admin Login**: `admin@smartprint.local` / `Admin@12345` at `/login.html` -> redirects to `/admin/index.html`.
- **Demo Student Login**: `student@smartprint.local` / `Student@12345`.

## Documentation

- [Architecture](docs/ARCHITECTURE.md)
- [API Reference](docs/API.md)
- [Database Schema & RLS](docs/DATABASE.md)
- [Security Architecture](docs/SECURITY.md)
- [Setup & Deployment](docs/SETUP.md)

## Running Tests

```bash
npm test
```
