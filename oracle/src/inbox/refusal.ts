export type RefusalCode = "env" | "secret" | "regions" | "db";

/** A start-up refusal: the process exits with code 2. Messages never carry secret content. */
export class RefusalError extends Error {
  readonly code: RefusalCode;
  readonly exitCode = 2 as const;
  constructor(code: RefusalCode, message: string) {
    super(message);
    this.name = "RefusalError";
    this.code = code;
  }
}
