export type ErrorDetail = {
  reason?: string;
  reasons?: string[];
  retry_after_seconds?: number;
};

export class CliError extends Error {
  hint?: string;
  next?: string;
  reason?: string;
  reasons?: string[];
  retry_after_seconds?: number;
  constructor(message: string, public exit = 1, public code = "error", public job?: string, detail?: ErrorDetail) {
    super(message);
    this.name = "CliError";
    if (detail?.reason !== undefined) this.reason = detail.reason;
    if (detail?.reasons !== undefined) this.reasons = detail.reasons;
    if (detail?.retry_after_seconds !== undefined) this.retry_after_seconds = detail.retry_after_seconds;
  }
}
