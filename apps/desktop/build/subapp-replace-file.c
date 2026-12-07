#include <sys/stat.h>
#include <sys/xattr.h>
#include <sys/acl.h>
#include <fcntl.h>
#include <limits.h>
#include <errno.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>

static int name_ok(const char *name) {
  return name[0] != '\0' && strchr(name, '/') == NULL && strcmp(name, ".") != 0 && strcmp(name, "..") != 0;
}

static int unchanged(const struct stat *a, const struct stat *b) {
  return a->st_dev == b->st_dev && a->st_ino == b->st_ino && a->st_nlink == b->st_nlink && a->st_mode == b->st_mode && a->st_uid == b->st_uid && a->st_gid == b->st_gid && a->st_flags == b->st_flags && a->st_size == b->st_size && a->st_mtimespec.tv_sec == b->st_mtimespec.tv_sec && a->st_mtimespec.tv_nsec == b->st_mtimespec.tv_nsec && a->st_ctimespec.tv_sec == b->st_ctimespec.tv_sec && a->st_ctimespec.tv_nsec == b->st_ctimespec.tv_nsec;
}

static int has_no_acl(int fd) {
  acl_t acl = acl_get_fd_np(fd, ACL_TYPE_EXTENDED);
  if (acl == NULL) return errno == ENOENT;
  acl_entry_t entry;
  int has_entry = acl_get_entry(acl, ACL_FIRST_ENTRY, &entry);
  acl_free(acl);
  return has_entry == 0;
}

/* Only replaces an ordinary, unlinked-from-other-names text file after comparing its complete old bytes. */
int main(int argc, char **argv) {
  if (argc != 4 || !name_ok(argv[2]) || !name_ok(argv[3]) || strcmp(argv[2], argv[3]) == 0) return 1;
  unsigned char input[8201];
  size_t used = 0;
  for (;;) {
    ssize_t n = read(STDIN_FILENO, input + used, sizeof(input) - used);
    if (n < 0 && errno == EINTR) continue;
    if (n < 0) return 1;
    if (n == 0) break;
    used += (size_t)n;
    if (used == sizeof(input)) return 1;
  }
  if (used < 8) return 1;
  uint32_t old_len = ((uint32_t)input[0] << 24) | ((uint32_t)input[1] << 16) | ((uint32_t)input[2] << 8) | input[3];
  uint32_t new_len = ((uint32_t)input[4] << 24) | ((uint32_t)input[5] << 16) | ((uint32_t)input[6] << 8) | input[7];
  if (old_len > 4096 || new_len > 4096 || used != 8 + old_len + new_len) return 1;
  int parent = open(argv[1], O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
  if (parent < 0) return 1;
  char actual[PATH_MAX];
  if (fcntl(parent, F_GETPATH, actual) != 0 || strcmp(actual, argv[1]) != 0) { close(parent); return 1; }
  int original = openat(parent, argv[2], O_RDONLY | O_NOFOLLOW | O_CLOEXEC);
  if (original < 0) { close(parent); return 1; }
  struct stat before, current, temporary_stat;
  int temp = -1, created = 0, result = 1;
  if (fstat(original, &before) != 0 || !S_ISREG(before.st_mode) || before.st_nlink != 1 || before.st_uid != geteuid() || before.st_flags != 0 || (before.st_mode & 07000) != 0 || before.st_size != old_len || flistxattr(original, NULL, 0, 0) != 0 || !has_no_acl(original)) goto done;
  unsigned char contents[4097];
  size_t offset = 0;
  for (;;) {
    ssize_t n = read(original, contents + offset, sizeof(contents) - offset);
    if (n < 0 && errno == EINTR) continue;
    if (n < 0) goto done;
    if (n == 0) break;
    offset += (size_t)n;
    if (offset == sizeof(contents)) goto done;
  }
  if (offset != old_len || memcmp(contents, input + 8, old_len) != 0) goto done;
  temp = openat(parent, argv[3], O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0600);
  if (temp < 0 || fstat(temp, &temporary_stat) != 0) goto done;
  created = 1;
  if (flistxattr(temp, NULL, 0, 0) != 0 || !has_no_acl(temp)) goto done;
  offset = 0;
  while (offset < new_len) {
    ssize_t n = write(temp, input + 8 + old_len + offset, new_len - offset);
    if (n < 0 && errno == EINTR) continue;
    if (n <= 0) goto done;
    offset += (size_t)n;
  }
  if (fchown(temp, (uid_t)-1, before.st_gid) != 0 || fchmod(temp, before.st_mode & 0777) != 0 || fstat(original, &current) != 0 || !unchanged(&before, &current) || fstatat(parent, argv[2], &current, AT_SYMLINK_NOFOLLOW) != 0 || !unchanged(&before, &current) || fstatat(parent, argv[3], &current, AT_SYMLINK_NOFOLLOW) != 0 || current.st_dev != temporary_stat.st_dev || current.st_ino != temporary_stat.st_ino) goto done;
  /* POSIX rename is atomic, but the last comparison is not atomic with it. */
  if (renameat(parent, argv[3], parent, argv[2]) != 0) goto done;
  created = 0;
  result = 0;
done:
  if (created && fstatat(parent, argv[3], &current, AT_SYMLINK_NOFOLLOW) == 0 && current.st_dev == temporary_stat.st_dev && current.st_ino == temporary_stat.st_ino) unlinkat(parent, argv[3], 0);
  if (temp >= 0) close(temp);
  close(original);
  close(parent);
  return result;
}
