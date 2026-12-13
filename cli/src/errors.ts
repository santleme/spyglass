export class CliError extends Error {
  hint?: string;
  next?: string;
  constructor(message: string, public exit = 1, public code = "error", public job?: string) {
    super(message);
    this.name = "CliError";
  }
}
