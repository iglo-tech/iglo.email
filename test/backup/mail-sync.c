// Test-only fault at the filesystem boundary of the compiled backup command.
#define _GNU_SOURCE
#include <errno.h>
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/syscall.h>
#include <unistd.h>

int fsync(int fd) {
  char link[64], path[PATH_MAX];
  snprintf(link, sizeof link, "/proc/self/fd/%d", fd);
  ssize_t n = readlink(link, path, sizeof path - 1);
  if (n > 0) {
    path[n] = '\0';
    if (strstr(path, "/inbox/")) {
      errno = getenv("DENIED") ? EACCES : EIO;
      return -1;
    }
  }
  return syscall(SYS_fsync, fd);
}
