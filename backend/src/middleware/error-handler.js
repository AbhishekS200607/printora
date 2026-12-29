import { AppError } from '../utils/errors.js';

export function errorHandler(error, request, reply) {
  const requestId = request.id || 'req-unknown';

  if (error instanceof AppError) {
    if (error.code === 'RATE_LIMIT_EXCEEDED' && error.details?.retryAfterSec) {
      reply.header('Retry-After', String(error.details.retryAfterSec));
    }
    return reply.status(error.statusCode).send({
      error: {
        code: error.code,
        message: error.message,
        requestId,
        retryable: error.retryable
      }
    });
  }

  // Fastify validation errors
  if (error.validation) {
    return reply.status(400).send({
      error: {
        code: 'VALIDATION_ERROR',
        message: error.message || 'Invalid request parameters.',
        requestId,
        retryable: false
      }
    });
  }

  // Multipart size limit error
  if (error.code === 'FST_REQ_FILE_TOO_LARGE') {
    return reply.status(413).send({
      error: {
        code: 'PDF_TOO_LARGE',
        message: 'Uploaded file exceeds maximum allowed size.',
        requestId,
        retryable: false
      }
    });
  }

  request.log.error({ err: error, requestId }, 'Unhandled internal error');

  return reply.status(500).send({
    error: {
      code: 'INTERNAL_ERROR',
      message: 'An unexpected error occurred. Please try again.',
      requestId,
      retryable: true
    }
  });
}
