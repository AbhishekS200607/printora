import { repo } from '../repositories/store.repository.js';
import { Errors } from '../utils/errors.js';
import { realtimeHub } from '../services/realtime.service.js';
import { storageService } from '../services/storage.service.js';
import { paymentReconciliationService } from '../payments/reconciliation.service.js';

const VALID_TRANSITIONS = {
  DRAFT: ['VALIDATED', 'CANCELLED', 'EXPIRED'],
  VALIDATED: ['AWAITING_PAYMENT', 'CANCELLED', 'EXPIRED'],
  AWAITING_PAYMENT: ['HELD', 'QUEUED', 'CANCELLED', 'EXPIRED', 'REVIEW_REQUIRED'],
  HELD: ['QUEUED', 'CANCELLED', 'EXPIRED'],
  QUEUED: ['ASSIGNED', 'CANCELLED', 'EXPIRED'],
  ASSIGNED: ['PRINTING', 'QUEUED', 'FAILED', 'REVIEW_REQUIRED'],
  PRINTING: ['COMPLETED', 'FAILED', 'REVIEW_REQUIRED'],
  COMPLETED: [],
  FAILED: ['QUEUED', 'REVIEW_REQUIRED', 'CANCELLED'],
  CANCELLED: [],
  EXPIRED: [],
  REVIEW_REQUIRED: ['QUEUED', 'COMPLETED', 'CANCELLED', 'FAILED']
};

export const queueService = {
  isValidTransition(fromStatus, toStatus) {
    return (VALID_TRANSITIONS[fromStatus] || []).includes(toStatus);
  },

  async transitionState(jobId, toStatus, { actorType = 'system', actorId = null, message = '', extraUpdates = {} } = {}) {
    const job = await repo.getPrintJobById(jobId);
    if (!job) throw Errors.notFound('Print job');

    if (job.status === toStatus) return job;
    if (!this.isValidTransition(job.status, toStatus)) {
      throw Errors.conflict(`Invalid job state transition from ${job.status} to ${toStatus}.`);
    }

    const updated = await repo.updatePrintJob(jobId, {
      status: toStatus,
      ...extraUpdates
    });

    await repo.addJobEvent({
      job_id: jobId,
      from_status: job.status,
      to_status: toStatus,
      actor_type: actorType,
      actor_id: actorId,
      message
    });

    realtimeHub.broadcast('job.updated', updated, {
      userId: updated.user_id,
      guestSessionId: updated.guest_session_id
    });

    return updated;
  },

  async enqueuePaidJob(jobId, paymentSessionId) {
    const existing = await repo.getPrintJobById(jobId);
    if (!existing) throw Errors.notFound('Print job');
    const now = new Date().toISOString();

    if (existing.shared_from_file_id && !existing.released_at) {
      let pin = existing.release_pin;
      if (!pin) {
        for (let i = 0; i < 25; i++) {
          const candidate = String(Math.floor(1000 + Math.random() * 9000));
          const clash = await repo.findHeldJobByOtp(existing.printer_id, candidate);
          if (!clash) {
            pin = candidate;
            break;
          }
        }
      }
      const heldExpiresAt = new Date(Date.now() + 24 * 3600 * 1000).toISOString();
      return this.transitionState(jobId, 'HELD', {
        actorType: 'payment',
        actorId: paymentSessionId,
        message: 'Payment confirmed; held until 4-digit OTP or station QR release',
        extraUpdates: {
          release_pin: pin,
          held_expires_at: heldExpiresAt
        }
      });
    }

    const job = await this.transitionState(jobId, 'QUEUED', {
      actorType: 'payment',
      actorId: paymentSessionId,
      message: 'Payment confirmed; job queued for printing',
      extraUpdates: { queued_at: now }
    });

    await this.recalculateQueuePositions(job.printer_id);
    return repo.getPrintJobById(jobId);
  },

  async recalculateQueuePositions(printerId) {
    const printer = await repo.getPrinterByIdOrCode(printerId);
    const ppm = printer?.pages_per_minute || 12;
    const activeJobs = await repo.getQueuedJobsForPrinter(printerId);

    let cumulativePages = 0;
    for (let i = 0; i < activeJobs.length; i++) {
      const j = activeJobs[i];
      const remainingPages = Math.max(0, j.selected_pages_count * j.copies - j.pages_printed);
      const waitSeconds = Math.ceil((cumulativePages / ppm) * 60);
      const position = i + 1;

      await repo.updatePrintJob(j.id, {
        queue_position: position,
        estimated_wait_seconds: waitSeconds
      });

      cumulativePages += remainingPages;
    }

    realtimeHub.broadcast('queue.updated', { printerId, count: activeJobs.length }, { public: true });
  },

  async cancelJob(job, actor) {
    if (!['DRAFT', 'VALIDATED', 'AWAITING_PAYMENT', 'QUEUED'].includes(job.status)) {
      throw Errors.conflict(`Job cannot be cancelled once it is ${job.status}.`);
    }

    const updated = await this.transitionState(job.id, 'CANCELLED', {
      actorType: actor.type,
      actorId: actor.userId || actor.sessionId,
      message: 'Job cancelled by user'
    });

    // Expire any pending payment for this cancelled job
    const payment = await repo.getPaymentByJobId(job.id);
    if (payment && payment.status === 'PENDING') {
      await repo.updatePayment(payment.id, {
        status: 'EXPIRED',
        slot_status: 'DONE',
        queue_position: null,
        failure_reason: 'Order cancelled by user.'
      });
      await paymentReconciliationService.recalculateFifoQueue();
    }

    // Clean up ephemeral PDF unless it is an active shared print file or has active shared jobs
    const file = await repo.getPrintFileByJobId(job.id);
    if (file && file.status === 'STORED') {
      const keepShared = await repo.shouldKeepSharedFile(file);
      if (!keepShared) {
        await storageService.deleteTempPdf(file.storage_path).catch(() => {});
        await repo.updatePrintFile(file.id, { status: 'DELETED', deleted_at: new Date().toISOString() });
      }
    }

    await this.recalculateQueuePositions(job.printer_id);
    return updated;
  },

  async releaseHeldJob(jobId, { actorType = 'user', actorId = null, method = 'otp' } = {}) {
    const job = await repo.getPrintJobById(jobId);
    if (!job) throw Errors.notFound('Print job');
    if (job.status !== 'HELD') {
      throw Errors.conflict(`Job is ${job.status} and does not require release.`);
    }
    const now = new Date().toISOString();
    const updated = await this.transitionState(job.id, 'QUEUED', {
      actorType,
      actorId,
      message: `Job released at station via ${method}`,
      extraUpdates: {
        queued_at: now,
        released_at: now,
        release_pin: null
      }
    });
    await this.recalculateQueuePositions(updated.printer_id);
    const refreshed = await repo.getPrintJobById(updated.id);
    realtimeHub.broadcast('queue.updated', { printerId: updated.printer_id }, { public: true });
    return refreshed || updated;
  }
};
