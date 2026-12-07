export type RefusalCode =
  "cluster_guard" | "config" | "key" | "idl" | "program" | "env" | "env_key" | "mint";

/** A start-up refusal (docs/services.md §1): the process exits with code 2. */
export class RefusalError extends Error {
  readonly code: RefusalCode;
  readonly exitCode = 2 as const;
  constructor(code: RefusalCode, message: string) {
    super(message);
    this.name = "RefusalError";
    this.code = code;
  }
}
