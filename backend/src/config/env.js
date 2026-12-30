import dotenv from 'dotenv';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__dirname, '../../../.env') });
dotenv.config({ path: path.resolve(__dirname, '../../.env') });

export const env = {
  nodeEnv: process.env.NODE_ENV || 'development',
  port: Number(process.env.X_ZOHO_CATALYST_LISTEN_PORT || process.env.PORT || 3000),
  host: process.env.HOST || '0.0.0.0',
  trustProxyHops: Math.max(0, Number(process.env.TRUST_PROXY_HOPS ?? 1)),
  appOrigin: process.env.APP_ORIGIN || 'http://localhost:3000',
  localDevMode: process.env.NODE_ENV === 'test' || Boolean(process.env.NODE_TEST_CONTEXT) || process.env.LOCAL_DEV_MODE === 'true' || !process.env.SUPABASE_URL || process.env.SUPABASE_URL.includes('your-project'),

  cookieSecret: process.env.COOKIE_SECRET || 'smartprint-dev-cookie-secret-change-in-prod-32chars',
  csrfSecret: process.env.CSRF_SECRET || 'smartprint-dev-csrf-secret-change-in-prod-32chars',
  guestSessionTtlHours: Number(process.env.GUEST_SESSION_TTL_HOURS || 24),

  supabaseUrl: process.env.SUPABASE_URL || '',
  supabaseAnonKey: process.env.SUPABASE_ANON_KEY || '',
  supabaseServiceRoleKey: process.env.SUPABASE_SERVICE_ROLE_KEY || '',
  supabaseStorageBucket: process.env.SUPABASE_STORAGE_BUCKET || 'smartprint-temp-pdfs',

  maxPdfSizeMb: Number(process.env.MAX_PDF_SIZE_MB || 20),
  pdfSignedUrlTtlSeconds: Number(process.env.PDF_SIGNED_URL_TTL_SECONDS || 120),
  tempFileTtlMinutes: Number(process.env.TEMP_FILE_TTL_MINUTES || 30),

  paymentProvider: process.env.PAYMENT_PROVIDER || 'mock',
  allowMockPayments: process.env.NODE_ENV !== 'production' && (process.env.ALLOW_MOCK_PAYMENTS === 'true' || Boolean(process.env.NODE_TEST_CONTEXT)),
  allowLiveMerchant: process.env.ALLOW_LIVE_MERCHANT === 'true',
  paymentSessionTtlMinutes: Number(process.env.PAYMENT_SESSION_TTL_MINUTES || 10),

  printerHeartbeatTimeoutSeconds: Number(process.env.PRINTER_AGENT_HEARTBEAT_TIMEOUT_SECONDS || 45),
  virtualPrinterPpm: Number(process.env.VIRTUAL_PRINTER_PPM || 12),

  gmail: {
    clientId: process.env.GMAIL_CLIENT_ID || '',
    clientSecret: process.env.GMAIL_CLIENT_SECRET || '',
    redirectUri: process.env.GMAIL_REDIRECT_URI || 'http://localhost:3000/api/admin/gmail/callback',
    testQuery: process.env.GMAIL_TEST_QUERY || 'is:unread',
    delayedEmailGraceMinutes: Number(process.env.GMAIL_DELAYED_GRACE_MINUTES || 15)
  },

  rateLimits: {
    publicPerMin: Number(process.env.RATE_LIMIT_PUBLIC_PER_MIN || 120),
    loginFailPer15Min: Number(process.env.RATE_LIMIT_LOGIN_FAIL_PER_15MIN || 5),
    registerPerHour: Number(process.env.RATE_LIMIT_REGISTER_PER_HOUR || 5),
    uploadPerMin: Number(process.env.RATE_LIMIT_UPLOAD_PER_MIN || 5),
    orderPerMin: Number(process.env.RATE_LIMIT_ORDER_PER_MIN || 10),
    paymentPerMin: Number(process.env.RATE_LIMIT_PAYMENT_PER_MIN || 5),
    guestPerHour: Number(process.env.RATE_LIMIT_GUEST_PER_HOUR || 10)
  }
};

const KNOWN_DEV_SECRETS = new Set([
  'smartprint-dev-cookie-secret-change-in-prod-32chars',
  'smartprint-dev-csrf-secret-change-in-prod-32chars',
  '7f9c4e2b8a1d6f305c9e1a4b7d2f8e0c3a6b9d1e4f7a2c5b8e0d3f6a9c1b4e7d',
  '2b5e8a1d4f7c0e3a6b9d2f5e8c1a4b7d0f3e6a9c2b5d8e1f4a7c0b3d6e9f2a5c'
]);

export function validateProductionConfig(cfg = env) {
  if (cfg.nodeEnv !== 'production') return;

  if (cfg.localDevMode) {
    throw new Error('Refusing production startup: LOCAL_DEV_MODE (with in-memory demo accounts) is not allowed in production.');
  }
  if (!cfg.supabaseUrl || !cfg.supabaseServiceRoleKey || !cfg.supabaseAnonKey) {
    throw new Error('Refusing production startup: Supabase credentials (SUPABASE_URL, SUPABASE_ANON_KEY, SUPABASE_SERVICE_ROLE_KEY) are required.');
  }
  for (const [name, val] of [['COOKIE_SECRET', cfg.cookieSecret], ['CSRF_SECRET', cfg.csrfSecret]]) {
    if (!val || val.length < 32 || KNOWN_DEV_SECRETS.has(val) || val.includes('change-me') || val.includes('smartprint-dev')) {
      throw new Error(`Refusing production startup: ${name} is missing, too short (<32 chars), or uses a default/example secret.`);
    }
  }
  if (process.env.ALLOW_MOCK_PAYMENTS === 'true' || cfg.allowMockPayments) {
    throw new Error('Refusing production startup: ALLOW_MOCK_PAYMENTS must not be enabled in production.');
  }
}
