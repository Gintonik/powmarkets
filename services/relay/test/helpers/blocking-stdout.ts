// Imported first by every relay test file, for its side effect only.
//
// Under `node --test --test-force-exit`, each test file runs in a child process that streams its
// results to the parent over a stdout pipe, and force-exit calls process.exit() as soon as the last
// test ends. Pipe writes are asynchronous on Linux, so results still queued in the child are lost
// and the parent reports fewer tests than the file has (seen: check-guards 82–119 of 119). Making
// the pipe blocking flushes every write before exit, so the count is stable. A no-op on a TTY or
// when the handle has no setBlocking (e.g. Windows pipes).
const handle = (process.stdout as unknown as { _handle?: { setBlocking?: (b: boolean) => void } })
  ._handle;
handle?.setBlocking?.(true);

export {};
