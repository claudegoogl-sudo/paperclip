function shellQuote(value: string) {
  return `'${value.replace(/'/g, `'"'"'`)}'`;
}

/**
 * Build the shell lines that take a PID-owned lock directory.
 *
 * The exit status of `mkdir` is not a safe mutex on its own: on some hosts two simultaneous
 * `mkdir` calls on the same new path both report success (measured on a WSL2 host: 145 of 150
 * races). So `mkdir` only makes sure the directory exists. The holder is the one process that
 * creates `<lock>/pid` with an exclusive create (`set -C`, O_EXCL), which the kernel makes atomic.
 * A process that loses that create waits, and reclaims the lock only when the recorded pid is dead.
 * Release removes the pid file and then the directory with `rmdir`, which fails quietly when a
 * waiter has already taken the lock again (`rm -rf` would print "Directory not empty" in that race).
 */
export function buildRemotePidLockAcquireScript(lockDirExpr: string, timeoutMessage: string): string[] {
  return [
    "attempts=0",
    "while :; do",
    `  mkdir ${lockDirExpr} 2>/dev/null || true`,
    `  if ( set -C; printf '%s\\n' "$$" > ${lockDirExpr}/pid ) 2>/dev/null; then`,
    "    break",
    "  fi",
    "  holder_pid=\"\"",
    `  if [ -s ${lockDirExpr}/pid ]; then`,
    `    holder_pid="$(cat ${lockDirExpr}/pid 2>/dev/null || true)"`,
    "  fi",
    "  if [ -n \"$holder_pid\" ] && ! kill -0 \"$holder_pid\" 2>/dev/null; then",
    `    if [ "$(cat ${lockDirExpr}/pid 2>/dev/null || true)" = "$holder_pid" ]; then rm -f ${lockDirExpr}/pid; fi`,
    "    continue",
    "  fi",
    "  attempts=$((attempts + 1))",
    "  if [ \"$attempts\" -ge 600 ]; then",
    `    echo ${shellQuote(timeoutMessage)} >&2`,
    "    exit 1",
    "  fi",
    "  sleep 0.05",
    "done",
  ];
}

export function buildRemotePidLockCleanupScript(lockDirExpr: string, cleanupLines: string[]): string[] {
  return [
    "cleanup() {",
    ...cleanupLines.map((line) => `  ${line}`),
    `  rm -f ${lockDirExpr}/pid`,
    `  rmdir ${lockDirExpr} 2>/dev/null || true`,
    "}",
    "trap cleanup EXIT INT TERM",
  ];
}
