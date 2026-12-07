// Start refusals of the key holder (docs/oracle.md §19.1a). `code` selects the exit reason; messages never hold
// key material, a credential's content or an environment value.
export type KeydRefusalCode = "env_key" | "key" | "state" | "env";

export class KeydRefusal extends Error {
  readonly code: KeydRefusalCode;
  readonly exitCode = 2 as const;
  constructor(code: KeydRefusalCode, message: string) {
    super(message);
    this.name = "KeydRefusal";
    this.code = code;
  }
}
