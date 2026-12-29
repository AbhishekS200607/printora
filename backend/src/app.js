import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import multipart from '@fastify/multipart';
import fastifyStatic from '@fastify/static';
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

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export async function buildApp({ logger = false } = {}) {
  const app = Fastify({
    logger,
    trustProxy: true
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

  // Same-origin frontend static serving with browser caching for CSS/JS/assets
  const frontendDir = path.resolve(__dirname, '../../frontend');
  await app.register(fastifyStatic, {
    root: frontendDir,
    prefix: '/',
    index: ['index.html'],
    setHeaders(res, filePath) {
      if (/\.(css|js|svg|png|woff2?)$/i.test(filePath)) {
        res.setHeader('Cache-Control', 'public, max-age=300');
      } else {
        res.setHeader('Cache-Control', 'no-cache');
      }
    }
  });

  return app;
}
