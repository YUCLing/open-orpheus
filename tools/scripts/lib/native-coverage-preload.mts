// Vitest's forks pool terminates workers with SIGTERM, which skips the C
// atexit handlers that LLVM's coverage runtime uses to write `.profraw` files.
// Capture the real `process.exit` before Vitest replaces it, then exit
// normally from the signal handler so the coverage runtime flushes.
const exit = process.exit.bind(process);

for (const signal of ["SIGTERM", "SIGINT"]) {
  process.on(signal, () => exit(0));
}
