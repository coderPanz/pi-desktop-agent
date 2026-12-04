#include <sys/stat.h>
#include <sys/types.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <inttypes.h>
#include <limits.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

/* All reads are relative to already opened directory descriptors. A renamed or
 * replaced ancestor therefore cannot redirect an in-flight snapshot. */
static const uint64_t max_bytes = 20 * 1024 * 1024;
static uint64_t total_bytes;
static unsigned int entries;

static int fail(const char *message) {
  fprintf(stderr, "Error: %s\n", message);
  return -1;
}

static int same_identity(const struct stat *a, const struct stat *b) {
  return a->st_dev == b->st_dev && a->st_ino == b->st_ino;
}

static int same_version(const struct stat *a, const struct stat *b) {
  return same_identity(a, b) && a->st_mode == b->st_mode && a->st_nlink == b->st_nlink &&
    a->st_size == b->st_size && a->st_mtimespec.tv_sec == b->st_mtimespec.tv_sec &&
    a->st_mtimespec.tv_nsec == b->st_mtimespec.tv_nsec &&
    a->st_ctimespec.tv_sec == b->st_ctimespec.tv_sec && a->st_ctimespec.tv_nsec == b->st_ctimespec.tv_nsec;
}

static int copy_file(int parent, int output, const char *name, const struct stat *before) {
  if (before->st_nlink != 1) return fail("Subapp 源码不允许硬链接。");
  int input = openat(parent, name, O_RDONLY | O_NOFOLLOW | O_NONBLOCK | O_CLOEXEC);
  if (input < 0) return fail("Subapp 源码在构建时发生变化。");
  struct stat opened, after, current;
  int target = -1, result = -1;
  if (fstat(input, &opened) != 0 || !S_ISREG(opened.st_mode) || !same_version(before, &opened)) {
    fail("Subapp 源码在构建时发生变化。");
    goto done;
  }
  if (opened.st_size < 0 || (uint64_t)opened.st_size > max_bytes - total_bytes) {
    fail("Subapp 源码超过大小上限。");
    goto done;
  }
  total_bytes += (uint64_t)opened.st_size;
  target = openat(output, name, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0600);
  if (target < 0) { fail("无法创建 Subapp 源码快照。"); goto done; }
  char buffer[65536];
  uint64_t copied = 0;
  for (;;) {
    ssize_t n = read(input, buffer, sizeof(buffer));
    if (n < 0 && errno == EINTR) continue;
    if (n < 0) { fail("无法读取 Subapp 源码。"); goto done; }
    if (n == 0) break;
    copied += (uint64_t)n;
    if (copied > (uint64_t)opened.st_size) { fail("Subapp 源码在构建时发生变化。"); goto done; }
    ssize_t offset = 0;
    while (offset < n) {
      ssize_t written = write(target, buffer + offset, (size_t)(n - offset));
      if (written < 0 && errno == EINTR) continue;
      if (written <= 0) { fail("无法创建 Subapp 源码快照。"); goto done; }
      offset += written;
    }
  }
  if (copied != (uint64_t)opened.st_size || fstat(input, &after) != 0 ||
      fstatat(parent, name, &current, AT_SYMLINK_NOFOLLOW) != 0 ||
      !same_version(&opened, &after) || !same_version(&opened, &current)) {
    fail("Subapp 源码在构建时发生变化。");
    goto done;
  }
  result = 0;
done:
  if (target >= 0 && close(target) != 0) result = fail("无法创建 Subapp 源码快照。");
  close(input);
  return result;
}

static int copy_directory(int source, int output, unsigned int depth) {
  if (depth > 128) return fail("Subapp 源码目录层级超过上限。");
  struct stat before, after;
  if (fstat(source, &before) != 0) return fail("无法读取 Subapp 源码。");
  int duplicate = dup(source);
  if (duplicate < 0) return fail("无法读取 Subapp 源码。");
  DIR *directory = fdopendir(duplicate);
  if (directory == NULL) { close(duplicate); return fail("无法读取 Subapp 源码。"); }
  int result = -1;
  for (;;) {
    errno = 0;
    struct dirent *entry = readdir(directory);
    if (entry == NULL) {
      if (errno != 0) fail("无法读取 Subapp 源码。");
      else result = 0;
      break;
    }
    if (strcmp(entry->d_name, ".") == 0 || strcmp(entry->d_name, "..") == 0) continue;
    if (++entries > 10000) { fail("Subapp 源码文件数量超过上限。"); break; }
    struct stat item, opened, current;
    if (fstatat(source, entry->d_name, &item, AT_SYMLINK_NOFOLLOW) != 0) { fail("Subapp 源码在构建时发生变化。"); break; }
    if (S_ISLNK(item.st_mode)) { fail("Subapp 源码不允许符号链接。"); break; }
    if (S_ISREG(item.st_mode)) {
      if (copy_file(source, output, entry->d_name, &item) != 0) break;
    } else if (S_ISDIR(item.st_mode)) {
      int child = openat(source, entry->d_name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
      if (child < 0) { fail("Subapp 源码在构建时发生变化。"); break; }
      if (fstat(child, &opened) != 0 || !same_version(&item, &opened) || mkdirat(output, entry->d_name, 0700) != 0) {
        close(child); fail("Subapp 源码在构建时发生变化。"); break;
      }
      int dest = openat(output, entry->d_name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
      if (dest < 0) { close(child); fail("无法创建 Subapp 源码快照。"); break; }
      int copied = copy_directory(child, dest, depth + 1);
      int unchanged = fstatat(source, entry->d_name, &current, AT_SYMLINK_NOFOLLOW) == 0 && same_version(&opened, &current);
      close(dest); close(child);
      if (copied != 0) break;
      if (!unchanged) { fail("Subapp 源码在构建时发生变化。"); break; }
    } else { fail("Subapp 源码包含不支持的文件类型。"); break; }
  }
  if (result == 0 && (fstat(source, &after) != 0 || !same_version(&before, &after)))
    result = fail("Subapp 源码在构建时发生变化。");
  closedir(directory);
  return result;
}

int main(int argc, char **argv) {
  if (argc != 5) return 1;
  char *end;
  errno = 0;
  uintmax_t device = strtoumax(argv[3], &end, 10);
  if (errno != 0 || *end != '\0') return 1;
  errno = 0;
  uintmax_t inode = strtoumax(argv[4], &end, 10);
  if (errno != 0 || *end != '\0') return 1;
  int source = open(argv[1], O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
  if (source < 0) { fail("Subapp 源码目录在构建时发生变化。"); return 1; }
  struct stat root, current;
  char actual[PATH_MAX];
  int result = 1, output = -1;
  if (fstat(source, &root) != 0 || (uintmax_t)root.st_dev != device || (uintmax_t)root.st_ino != inode ||
      fcntl(source, F_GETPATH, actual) != 0 || strcmp(actual, argv[1]) != 0) {
    fail("Subapp 源码目录在构建时发生变化。");
    goto done;
  }
  if (mkdir(argv[2], 0700) != 0 || (output = open(argv[2], O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC)) < 0) {
    fail("无法创建 Subapp 源码快照。");
    goto done;
  }
  if (copy_directory(source, output, 0) != 0) goto done;
  if (lstat(argv[1], &current) != 0 || !same_version(&root, &current) ||
      fcntl(source, F_GETPATH, actual) != 0 || strcmp(actual, argv[1]) != 0) {
    fail("Subapp 源码目录在构建时发生变化。");
    goto done;
  }
  result = 0;
done:
  if (output >= 0) close(output);
  close(source);
  return result;
}
