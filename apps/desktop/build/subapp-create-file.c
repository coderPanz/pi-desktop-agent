#include <sys/stat.h>
#include <fcntl.h>
#include <limits.h>
#include <errno.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>

/* Only creates a new file in the already-authorized parent directory. */
int main(int argc, char **argv) {
  if (argc != 3 || argv[2][0] == '\0' || strchr(argv[2], '/') != NULL || strcmp(argv[2], ".") == 0 || strcmp(argv[2], "..") == 0) return 1;
  char buffer[4097];
  size_t used = 0;
  for (;;) {
    ssize_t n = read(STDIN_FILENO, buffer + used, sizeof(buffer) - used);
    if (n < 0 && errno == EINTR) continue;
    if (n < 0) return 1;
    if (n == 0) break;
    used += (size_t)n;
    if (used == sizeof(buffer)) return 1;
  }
  int parent = open(argv[1], O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
  if (parent < 0) return 1;
  char actual[PATH_MAX];
  if (fcntl(parent, F_GETPATH, actual) != 0 || strcmp(actual, argv[1]) != 0) { close(parent); return 1; }
  int target = openat(parent, argv[2], O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0600);
  if (target < 0) { close(parent); return 1; }
  int result = 1;
  size_t offset = 0;
  while (offset < used) {
    ssize_t written = write(target, buffer + offset, used - offset);
    if (written < 0 && errno == EINTR) continue;
    if (written <= 0) goto done;
    offset += (size_t)written;
  }
  result = 0;
done:
  if (close(target) != 0) result = 1;
  close(parent);
  return result;
}
