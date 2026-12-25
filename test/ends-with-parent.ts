// A child that a test makes hang or spin on purpose must not outlive the test, not even when the test
// is killed and cannot clean up.

/**
 * `command`, killed by the kernel as soon as the process that starts it is gone, however that ended.
 * The shell checks that it was not gone already, and allows ten minutes of CPU time, for a child that
 * spins under a parent that waits for ever. Both are replaced by `command`: it has the pid that was
 * started, and a watch sees the same hang or spin. What `command` starts itself is not covered.
 */
export const endsWithParent = (...command: Array<string>): [string, ...Array<string>] => [
  "/usr/bin/setpriv",
  "--pdeathsig",
  "KILL",
  "/bin/sh",
  "-c",
  'ulimit -t 600; [ "$PPID" = "$0" ] && exec "$@"',
  String(process.pid),
  ...command,
];
