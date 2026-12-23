// Structured error helpers for the iOS Lab Node sidecar.

export class HttpError extends Error {
  constructor(status, code, message, details = undefined) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

export const badRequest = (message, code = 'bad-request', details) => new HttpError(400, code, message, details);
export const notFound = (message, code = 'not-found', details) => new HttpError(404, code, message, details);
export const conflict = (code, message, details) => new HttpError(409, code, message, details);
export const timeoutError = (message, code = 'timeout', details) => new HttpError(408, code, message, details);
