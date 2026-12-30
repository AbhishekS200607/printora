import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import compress from '@fastify/compress';
import multipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { env } from './config/env.js';
import { errorHandler } from './middleware/error-handler.js';
import { createRateLimiter } from './middleware/rate-limit.js';
import { authRoutes } from './routes/auth.routes.js';
import { printersRoutes } from './routes/printers.routes.js';
import { jobsRoutes } from './routes/jobs.routes.js';
import { paymentsRoutes } from './routes/payments.routes.js';
import { adminRoutes } from './routes/admin.routes.js';
import { realtimeRoutes } from './routes/realtime.routes.js';
import { kioskRoutes } from './routes/kiosk.routes.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export async function buildApp({ logger = false } = {}) {
  const app = Fastify({
    logger,
    trustProxy: env.trustProxyHops > 0 ? env.trustProxyHops : false
  });

  // Allow empty JSON bodies (e.g., Catalyst gateway may add Content-Type: application/json on bodyless POSTs)
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (_req, body, done) => {
    if (!body || !body.trim()) return done(null, {});
    try {
      done(null, JSON.parse(body));
    } catch (err) {
      err.statusCode = 400;
      done(err, undefined);
    }
  });

  app.setErrorHandler(errorHandler);

  await app.register(helmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'", 'https://unpkg.com', 'https://cdnjs.cloudflare.com', "'unsafe-inline'"],
        styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
        fontSrc: ["'self'", 'https://fonts.gstatic.com'],
        imgSrc: ["'self'", 'data:', 'blob:'],
        connectSrc: ["'self'", env.supabaseUrl || "'self'"],
        workerSrc: ["'self'", 'blob:', 'https://cdnjs.cloudflare.com']
      }
    }
  });

  await app.register(cors, {
    origin: env.nodeEnv === 'production' ? [env.appOrigin] : true,
    credentials: true
  });

  await app.register(cookie, {
    secret: env.cookieSecret
  });

  await app.register(compress, {
    global: true,
    threshold: 256,
    customTypes: /^(?!text\/event-stream)(text\/|application\/(json|javascript|xml)|image\/svg\+xml)/
  });

  await app.register(multipart, {
    limits: {
      fileSize: (env.maxPdfSizeMb + 1) * 1024 * 1024,
      files: 1
    }
  });

  // Global public API rate limiter (in-memory for zero-latency reads)
  const publicLimiter = createRateLimiter({
    name: 'public_api',
    limit: env.rateLimits.publicPerMin,
    windowSeconds: 60,
    keyType: 'ip',
    inMemory: true
  });

  app.addHook('preHandler', async (request, reply) => {
    if (request.url.startsWith('/api/') && !request.url.startsWith('/api/realtime/')) {
      await publicLimiter(request, reply);
    }
  });

  // Healthcheck
  app.get('/api/health', async () => ({
    status: 'ok',
    mode: env.localDevMode ? 'local-virtual' : 'supabase-cloud',
    timestamp: new Date().toISOString()
  }));

  // API routes
  await app.register(authRoutes);
  await app.register(printersRoutes);
  await app.register(jobsRoutes);
  await app.register(paymentsRoutes);
  await app.register(adminRoutes);
  await app.register(realtimeRoutes);
  await app.register(kioskRoutes);

  // Same-origin frontend static serving & CSS bundle
  const frontendDir = path.resolve(__dirname, '../../frontend');
  const cssParts = ['tokens.css', 'reset.css', 'global.css', 'components.css', 'animations.css', 'responsive.css'];
  try {
    const bundleContent = cssParts
      .map((name) => fs.readFileSync(path.join(frontendDir, 'css', name), 'utf8'))
      .join('\n');
    const bundlePath = path.join(frontendDir, 'css', 'app.bundle.css');
    if (!fs.existsSync(bundlePath) || fs.readFileSync(bundlePath, 'utf8') !== bundleContent) {
      fs.writeFileSync(bundlePath, bundleContent, 'utf8');
    }
  } catch {}

  await app.register(fastifyStatic, {
    root: frontendDir,
    prefix: '/',
    index: ['landing.html'],
    cacheControl: false,
    etag: true,
    lastModified: true,
    setHeaders(res, filePath) {
      const setHdr = (k, v) => (typeof res.header === 'function' ? res.header(k, v) : res.setHeader(k, v));
      const normalized = filePath.replace(/\\/g, '/');
      const isVersioned = /\.[a-f0-9]{8,}\.(css|js|svg|png|webp|woff2?)$/i.test(normalized);
      if (isVersioned) {
        setHdr('Cache-Control', 'public, max-age=31536000, immutable');
      } else if (/\.html$/i.test(normalized)) {
        setHdr('Cache-Control', 'no-cache');
      } else if (/\/assets\//i.test(normalized)) {
        setHdr('Cache-Control', 'public, max-age=86400, stale-while-revalidate=604800');
      } else if (/\/(css|js)\//i.test(normalized)) {
        setHdr('Cache-Control', 'public, max-age=3600, stale-while-revalidate=86400');
      } else {
        setHdr('Cache-Control', 'public, max-age=0, must-revalidate');
      }
    }
  });

  app.get('/', async (request, reply) => {
    const station = String(request.query?.station || '').trim();
    return reply.sendFile(station ? 'index.html' : 'landing.html');
  });

  return app;
}
