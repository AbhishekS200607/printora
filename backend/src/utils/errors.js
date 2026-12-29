export class AppError extends Error {
  constructor(code, message, statusCode = 400, retryable = false, details = null) {
    super(message);
    this.name = 'AppError';
    this.code = code;
    this.statusCode = statusCode;
    this.retryable = retryable;
    this.details = details;
  }
}

export const Errors = {
  invalidPdf: (msg = 'The uploaded file is not a valid PDF.') =>
    new AppError('INVALID_PDF', msg, 400, false),
  pdfTooLarge: (maxMb) =>
    new AppError('PDF_TOO_LARGE', `PDF exceeds the maximum allowed size of ${maxMb} MB.`, 413, false),
  passwordProtectedPdf: () =>
    new AppError('PDF_ENCRYPTED', 'Password-protected PDFs are not supported. Please remove the password and try again.', 400, false),
  unsupportedPageRange: (msg = 'Selected page range is invalid or out of bounds.') =>
    new AppError('INVALID_PAGE_RANGE', msg, 400, false),
  unsupportedOption: (msg = 'This printer does not support the selected option.') =>
    new AppError('UNSUPPORTED_OPTION', msg, 400, false),
  unsupportedMediaType: (msg = 'Unsupported media type.') =>
    new AppError('UNSUPPORTED_MEDIA_TYPE', msg, 415, false),
  printerUnavailable: (msg = 'The selected printer is currently offline or unavailable.') =>
    new AppError('PRINTER_UNAVAILABLE', msg, 503, true),
  unauthorized: (msg = 'Authentication required.') =>
    new AppError('UNAUTHORIZED', msg, 401, false),
  forbidden: (msg = 'You do not have permission to perform this action.') =>
    new AppError('FORBIDDEN', msg, 403, false),
  notFound: (resource = 'Resource') =>
    new AppError('NOT_FOUND', `${resource} not found.`, 404, false),
  conflict: (msg = 'Request conflicts with current state.') =>
    new AppError('CONFLICT', msg, 409, false),
  paymentExpired: () =>
    new AppError('PAYMENT_EXPIRED', 'Payment session has expired. Please start a new payment.', 410, true),
  amountMismatch: () =>
    new AppError('PAYMENT_AMOUNT_MISMATCH', 'Payment amount does not match the order total.', 400, false),
  rateLimited: (retryAfterSec) =>
    new AppError('RATE_LIMIT_EXCEEDED', `Too many requests. Please wait ${retryAfterSec} seconds and retry.`, 429, true, { retryAfterSec }),
  maintenanceMode: (msg = 'System is currently under maintenance.') =>
    new AppError('MAINTENANCE_MODE', msg, 503, true),
  storageFailure: (msg = 'Temporary document storage failed. Please try again.') =>
    new AppError('STORAGE_FAILURE', msg, 502, true)
};
