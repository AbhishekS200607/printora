import { repo } from '../repositories/store.repository.js';
import { queueService } from '../printing/queue.service.js';
import { paymentReconciliationService } from '../payments/reconciliation.service.js';

export async function runExpiryPass() {
  const nowMs = Date.now();
  const jobs = await repo.listPrintJobs({ limit: 200 });
  let expiredJobs = 0;

  for (const job of jobs) {
    if (['DRAFT', 'VALIDATED', 'AWAITING_PAYMENT'].includes(job.status)) {
      if (job.expires_at && new Date(job.expires_at).getTime() < nowMs) {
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
    }
  }
  return { expiredJobs };
}
