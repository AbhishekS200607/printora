import { repo } from '../repositories/store.repository.js';
import { queueService } from '../printing/queue.service.js';
import { paymentReconciliationService } from '../payments/reconciliation.service.js';

export async function runExpiryPass() {
  const nowIso = new Date().toISOString();
  const jobs = await repo.listExpiredPendingJobs(nowIso);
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
  return { expiredJobs };
}
