import { env, validateProductionConfig } from './config/env.js';
import { getSupabaseAdmin } from './config/supabase.js';
import { buildApp } from './app.js';
import { runCleanupPass } from './workers/cleanup.worker.js';
import { runExpiryPass } from './workers/expiry.worker.js';
import { runPrinterHealthPass } from './workers/printer-health.worker.js';
import { repo } from './repositories/store.repository.js';
import { gmailObserverService } from './payments/gmail-observer.service.js';
import { paymentService } from './payments/payment.service.js';
import { paymentReconciliationService } from './payments/reconciliation.service.js';

async function start() {
  validateProductionConfig(env);
  if (env.nodeEnv === 'production') {
    const { data: demoProfiles } = await getSupabaseAdmin()
      .from('profiles')
      .select('email')
      .in('email', ['admin@smartprint.local', 'student@smartprint.local'])
      .eq('is_active', true);
    if (demoProfiles && demoProfiles.length > 0) {
      throw new Error(`Refusing production startup: active demo accounts found (${demoProfiles.map((p) => p.email).join(', ')}).`);
    }
  }

  const app = await buildApp({
    logger: env.nodeEnv !== 'test' ? { level: 'info' } : false
  });

  // Start background workers with overlap guards
  let healthBusy = false;
  const simulatorInterval = setInterval(async () => {
    if (healthBusy) return;
    healthBusy = true;
    try {
      await runPrinterHealthPass();
    } catch (err) {
      app.log.error(err, 'Printer health pass failed');
    } finally {
      healthBusy = false;
    }
  }, 1500);

  let maintenanceBusy = false;
  const cleanupInterval = setInterval(async () => {
    if (maintenanceBusy) return;
    maintenanceBusy = true;
    try {
      await Promise.all([
        runCleanupPass().catch((err) => app.log.error(err, 'Cleanup pass failed')),
        runExpiryPass().catch((err) => app.log.error(err, 'Expiry pass failed'))
      ]);
    } finally {
      maintenanceBusy = false;
    }
  }, 15000);

  // Automatic Gmail polling in isolated Demo Mode when a pending simulated session exists
  let gmailBusy = false;
  const gmailPollInterval = setInterval(async () => {
    if (gmailBusy) return;
    gmailBusy = true;
    try {
      const upiCfg = await paymentReconciliationService.getUpiCheckoutConfig();
      if (upiCfg.environment !== 'test') return;
      const token = await gmailObserverService.getTokenRecord();
      if (!token?.access_token) return;
      const payments = await repo.listPayments(50);
      const hasPendingSim = payments.some((p) => p.status === 'PENDING' && p.is_simulated === true);
      if (!hasPendingSim) return;
      await gmailObserverService.pollTestMailbox((evt) => paymentService.processPaymentEvent(evt));
    } catch (err) {
      app.log.warn({ err: err.message }, 'Background Gmail demo poll skipped');
    } finally {
      gmailBusy = false;
    }
  }, 8000);

  const shutdown = async () => {
    clearInterval(simulatorInterval);
    clearInterval(cleanupInterval);
    clearInterval(gmailPollInterval);
    await app.close();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  await app.listen({ port: env.port, host: env.host });
  console.log(`Printora server listening on http://localhost:${env.port} (${env.localDevMode ? 'LOCAL VIRTUAL MODE' : 'SUPABASE MODE'})`);
}

start().catch((err) => {
  console.error('Failed to start Printora server:', err);
  process.exit(1);
});
