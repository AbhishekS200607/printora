import { repo } from '../repositories/store.repository.js';
import { queueService } from '../printing/queue.service.js';
import { paymentReconciliationService } from '../payments/reconciliation.service.js';

export async function runExpiryPass() {
  const nowIso = new Date().toISOString();
  const [jobs, heldJobs] = await Promise.all([
    repo.listExpiredPendingJobs(nowIso),
    repo.listExpiredHeldJobs(nowIso)
  ]);
  let expiredJobs = 0;

  for (const job of jobs) {
    await queueService.transitionState(job.id, 'EXPIRED', {
      actorType: 'system',
      message: 'Order expired due to inactivity or payment timeout'
    }).catch(() => {});

    const payment = await repo.getPaymentByJobId(job.id);
    if (payment && payment.status === 'PENDING') {
      await repo.updatePayment(payment.id, {
        status: 'EXPIRED',
        failure_reason: 'Payment session expired.'
      });
      await paymentReconciliationService.recalculateFifoQueue();
    }
    expiredJobs++;
  }

  for (const held of heldJobs) {
    await queueService.transitionState(held.id, 'EXPIRED', {
      actorType: 'system',
      message: 'Held print expired before OTP/QR release',
      extraUpdates: { release_pin: null }
    }).catch(() => {});
    await repo.createNotification({
      user_id: held.user_id,
      guest_session_id: held.guest_session_id,
      job_id: held.id,
      category: 'WARNING',
      code: 'HELD_EXPIRED',
      title: 'Held print expired',
      message: 'Held print expired — contact staff for review if you paid.',
      dedup_key: `held_exp_${held.id}`
    }).catch(() => {});
    expiredJobs++;
  }

  return { expiredJobs };
}
