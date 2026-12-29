#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/time.h>
#include <sys/types.h>
#include <sys/un.h>
#include <unistd.h>

#define MAX_FRAME_BYTES 16384
#define IO_TIMEOUT_SEC 5

static volatile sig_atomic_t g_stop = 0;
static int g_server_fd = -1;
static int g_parent_dir_fd = -1;
static bool g_socket_created = false;
static dev_t g_socket_dev = 0;
static ino_t g_socket_ino = 0;
static char g_socket_base[NAME_MAX + 1] = {0};

static void handle_signal(int sig) {
  (void)sig;
  g_stop = 1;
  if (g_server_fd >= 0) {
    close(g_server_fd);
    g_server_fd = -1;
  }
}

static void cleanup_owned_socket(void) {
  if (!g_socket_created || g_parent_dir_fd < 0 || g_socket_base[0] == '\0') {
    return;
  }
  struct stat cur_st;
  if (fstatat(g_parent_dir_fd, g_socket_base, &cur_st, AT_SYMLINK_NOFOLLOW) == 0) {
    if (S_ISSOCK(cur_st.st_mode)
        && cur_st.st_dev == g_socket_dev
        && cur_st.st_ino == g_socket_ino
        && cur_st.st_uid == geteuid()) {
      (void)unlinkat(g_parent_dir_fd, g_socket_base, 0);
    }
  }
  g_socket_created = false;
}

static void write_json_escaped(FILE *out, const char *s, size_t len) {
  fputc('"', out);
  for (size_t i = 0; i < len; i++) {
    unsigned char c = (unsigned char)s[i];
    switch (c) {
      case '"': fputs("\\\"", out); break;
      case '\\': fputs("\\\\", out); break;
      case '\b': fputs("\\b", out); break;
      case '\f': fputs("\\f", out); break;
      case '\n': fputs("\\n", out); break;
      case '\r': fputs("\\r", out); break;
      case '\t': fputs("\\t", out); break;
      default:
        if (c < 0x20) {
          fprintf(out, "\\u%04x", (unsigned int)c);
        } else {
          fputc((int)c, out);
        }
        break;
    }
  }
  fputc('"', out);
}

static void read_proc_exe(pid_t pid, char *buf, size_t buf_size, bool *has_exe) {
  *has_exe = false;
  if (pid <= 0 || buf_size == 0) return;
  char link_path[64];
  int n = snprintf(link_path, sizeof(link_path), "/proc/%ld/exe", (long)pid);
  if (n <= 0 || (size_t)n >= sizeof(link_path)) return;
  ssize_t len = readlink(link_path, buf, buf_size - 1);
  if (len > 0 && (size_t)len < buf_size) {
    buf[len] = '\0';
    *has_exe = true;
  }
}

static void print_cred_json(FILE *out, pid_t pid, uid_t uid, gid_t gid, bool include_exe) {
  fprintf(out, "{\"pid\":%ld,\"uid\":%lu,\"gid\":%lu",
          (long)pid, (unsigned long)uid, (unsigned long)gid);
  if (include_exe) {
    char exe_buf[PATH_MAX];
    bool has_exe = false;
    read_proc_exe(pid, exe_buf, sizeof(exe_buf), &has_exe);
    fputs(",\"exe\":", out);
    if (has_exe) {
      write_json_escaped(out, exe_buf, strlen(exe_buf));
    } else {
      fputs("null", out);
    }
  }
  fputc('}', out);
}

static bool set_socket_timeouts(int fd, int seconds) {
  struct timeval tv;
  tv.tv_sec = seconds;
  tv.tv_usec = 0;
  if (setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &tv, sizeof(tv)) != 0) return false;
  if (setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &tv, sizeof(tv)) != 0) return false;
  return true;
}

static bool get_peer_cred(int fd, struct ucred *out_cred) {
  socklen_t len = sizeof(*out_cred);
  memset(out_cred, 0, sizeof(*out_cred));
  if (getsockopt(fd, SOL_SOCKET, SO_PEERCRED, out_cred, &len) != 0) {
    return false;
  }
  if (len != sizeof(*out_cred) || out_cred->pid <= 0) {
    return false;
  }
  return true;
}

static ssize_t read_line_fd(int fd, char *buf, size_t max_len) {
  size_t total = 0;
  while (total + 1 < max_len) {
    char ch = 0;
    ssize_t r = read(fd, &ch, 1);
    if (r == 0) {
      break;
    }
    if (r < 0) {
      if (errno == EINTR) continue;
      return -1;
    }
    if (ch == '\n') {
      break;
    }
    buf[total++] = ch;
  }
  if (total + 1 >= max_len) {
    return -2; /* frame too large */
  }
  buf[total] = '\0';
  return (ssize_t)total;
}

static bool write_all_fd(int fd, const char *buf, size_t len) {
  size_t written = 0;
  while (written < len) {
    ssize_t w = write(fd, buf + written, len - written);
    if (w < 0) {
      if (errno == EINTR) continue;
      return false;
    }
    if (w == 0) return false;
    written += (size_t)w;
  }
  return true;
}

static bool fill_sockaddr_un(struct sockaddr_un *addr, const char *path) {
  size_t len = strlen(path);
  if (len == 0 || len >= sizeof(addr->sun_path)) {
    return false;
  }
  memset(addr, 0, sizeof(*addr));
  addr->sun_family = AF_UNIX;
  memcpy(addr->sun_path, path, len + 1);
  return true;
}

static bool has_dotdot_component(const char *path) {
  const char *p = path;
  while (*p != '\0') {
    while (*p == '/') p++;
    const char *start = p;
    while (*p != '\0' && *p != '/') p++;
    size_t comp_len = (size_t)(p - start);
    if (comp_len == 2 && start[0] == '.' && start[1] == '.') {
      return true;
    }
  }
  return false;
}

/*
 * Splits an absolute socket path into parent directory and basename, opens the
 * parent directory safely without following a trailing symlink, and verifies it
 * is owned by euid with no group/world write bits (0022).
 */
static int open_trusted_parent_dir(
    const char *socket_path,
    char *base_out,
    size_t base_out_size,
    const char **error_code) {
  if (socket_path == NULL || socket_path[0] != '/' || has_dotdot_component(socket_path)) {
    *error_code = "invalid_socket_path";
    return -1;
  }

  const char *last_slash = strrchr(socket_path, '/');
  if (last_slash == NULL || last_slash[1] == '\0') {
    *error_code = "invalid_socket_path";
    return -1;
  }

  size_t base_len = strlen(last_slash + 1);
  if (base_len == 0 || base_len >= base_out_size
      || strcmp(last_slash + 1, ".") == 0 || strcmp(last_slash + 1, "..") == 0) {
    *error_code = "invalid_socket_path";
    return -1;
  }

  char parent_buf[PATH_MAX];
  size_t parent_len = (last_slash == socket_path) ? 1 : (size_t)(last_slash - socket_path);
  if (parent_len >= sizeof(parent_buf)) {
    *error_code = "invalid_socket_path";
    return -1;
  }
  memcpy(parent_buf, socket_path, parent_len);
  parent_buf[parent_len] = '\0';

  int dir_fd = open(parent_buf, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC);
  if (dir_fd < 0) {
    *error_code = "untrusted_parent_dir";
    return -1;
  }

  struct stat dir_st;
  if (fstat(dir_fd, &dir_st) != 0
      || !S_ISDIR(dir_st.st_mode)
      || dir_st.st_uid != geteuid()
      || (dir_st.st_mode & (S_IWGRP | S_IWOTH)) != 0) {
    close(dir_fd);
    *error_code = "untrusted_parent_dir";
    return -1;
  }

  memcpy(base_out, last_slash + 1, base_len + 1);
  return dir_fd;
}

static int run_server(int argc, char **argv) {
  if (argc < 3) {
    fprintf(stderr, "usage: linux-peercred-helper server <socket_path> [--mode <octal>]\n");
    return 2;
  }
  const char *socket_path = argv[2];
  mode_t sock_mode = 0600;
  for (int i = 3; i < argc; i++) {
    if (strcmp(argv[i], "--mode") == 0 && i + 1 < argc) {
      char *end = NULL;
      unsigned long parsed = strtoul(argv[++i], &end, 8);
      if (end && *end == '\0' && parsed <= 0777) {
        sock_mode = (mode_t)parsed;
      }
    }
  }

  struct sockaddr_un addr;
  if (!fill_sockaddr_un(&addr, socket_path)) {
    fprintf(stdout, "{\"ready\":false,\"code\":\"invalid_socket_path\"}\n");
    fflush(stdout);
    return 1;
  }

  const char *parent_err = "untrusted_parent_dir";
  int dir_fd = open_trusted_parent_dir(socket_path, g_socket_base, sizeof(g_socket_base), &parent_err);
  if (dir_fd < 0) {
    fprintf(stdout, "{\"ready\":false,\"code\":\"%s\"}\n", parent_err);
    fflush(stdout);
    return 1;
  }

  /* Reject any pre-existing path (regular file, symlink, existing socket, etc.) without unlinking it. */
  struct stat existing_st;
  if (fstatat(dir_fd, g_socket_base, &existing_st, AT_SYMLINK_NOFOLLOW) == 0 || errno != ENOENT) {
    close(dir_fd);
    fprintf(stdout, "{\"ready\":false,\"code\":\"socket_path_occupied\"}\n");
    fflush(stdout);
    return 1;
  }

  struct sigaction sa;
  memset(&sa, 0, sizeof(sa));
  sa.sa_handler = handle_signal;
  sigaction(SIGTERM, &sa, NULL);
  sigaction(SIGINT, &sa, NULL);
  signal(SIGPIPE, SIG_IGN);

  int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
  if (fd < 0) {
    close(dir_fd);
    fprintf(stdout, "{\"ready\":false,\"code\":\"socket_create_failed\"}\n");
    fflush(stdout);
    return 1;
  }

  /* Bind without ever unlinking an existing path. */
  if (bind(fd, (struct sockaddr *)&addr, sizeof(addr)) != 0) {
    const char *code = (errno == EADDRINUSE) ? "socket_path_occupied" : "socket_bind_failed";
    close(fd);
    close(dir_fd);
    fprintf(stdout, "{\"ready\":false,\"code\":\"%s\"}\n", code);
    fflush(stdout);
    return 1;
  }

  struct stat created_st;
  if (fstatat(dir_fd, g_socket_base, &created_st, AT_SYMLINK_NOFOLLOW) != 0
      || !S_ISSOCK(created_st.st_mode)
      || created_st.st_uid != geteuid()) {
    close(fd);
    close(dir_fd);
    fprintf(stdout, "{\"ready\":false,\"code\":\"socket_verify_failed\"}\n");
    fflush(stdout);
    return 1;
  }

  g_parent_dir_fd = dir_fd;
  g_socket_dev = created_st.st_dev;
  g_socket_ino = created_st.st_ino;
  g_socket_created = true;

  if (fchmodat(dir_fd, g_socket_base, sock_mode, 0) != 0) {
    close(fd);
    cleanup_owned_socket();
    close(dir_fd);
    g_parent_dir_fd = -1;
    fprintf(stdout, "{\"ready\":false,\"code\":\"socket_chmod_failed\"}\n");
    fflush(stdout);
    return 1;
  }

  if (listen(fd, 16) != 0) {
    close(fd);
    cleanup_owned_socket();
    close(dir_fd);
    g_parent_dir_fd = -1;
    fprintf(stdout, "{\"ready\":false,\"code\":\"socket_listen_failed\"}\n");
    fflush(stdout);
    return 1;
  }

  g_server_fd = fd;
  fprintf(stdout, "{\"ready\":true,\"selfCred\":");
  print_cred_json(stdout, getpid(), geteuid(), getegid(), true);
  fprintf(stdout, "}\n");
  fflush(stdout);

  char req_buf[MAX_FRAME_BYTES];
  char resp_buf[MAX_FRAME_BYTES];

  while (!g_stop) {
    int client_fd = accept4(fd, NULL, NULL, SOCK_CLOEXEC);
    if (client_fd < 0) {
      if (errno == EINTR) continue;
      if (g_stop) break;
      break;
    }

    set_socket_timeouts(client_fd, IO_TIMEOUT_SEC);

    struct ucred peer;
    if (!get_peer_cred(client_fd, &peer)) {
      close(client_fd);
      continue;
    }

    ssize_t req_len = read_line_fd(client_fd, req_buf, sizeof(req_buf));
    if (req_len <= 0) {
      close(client_fd);
      continue;
    }

    fprintf(stdout, "{\"type\":\"request\",\"peerCred\":");
    print_cred_json(stdout, peer.pid, peer.uid, peer.gid, true);
    fprintf(stdout, ",\"selfCred\":");
    print_cred_json(stdout, getpid(), geteuid(), getegid(), false);
    fprintf(stdout, ",\"payload\":");
    write_json_escaped(stdout, req_buf, (size_t)req_len);
    fprintf(stdout, "}\n");
    fflush(stdout);

    if (fgets(resp_buf, sizeof(resp_buf), stdin) == NULL) {
      close(client_fd);
      break;
    }

    size_t resp_len = strlen(resp_buf);
    if (resp_len > 0) {
      (void)write_all_fd(client_fd, resp_buf, resp_len);
      if (resp_buf[resp_len - 1] != '\n') {
        (void)write_all_fd(client_fd, "\n", 1);
      }
    }
    close(client_fd);
  }

  if (g_server_fd >= 0) {
    close(g_server_fd);
    g_server_fd = -1;
  }
  cleanup_owned_socket();
  if (g_parent_dir_fd >= 0) {
    close(g_parent_dir_fd);
    g_parent_dir_fd = -1;
  }
  return 0;
}

static int run_client(int argc, char **argv) {
  if (argc < 3) {
    fprintf(stderr, "usage: linux-peercred-helper client <socket_path> [--forbid-same-uid] [--expect-server-uid <uid>]\n");
    return 2;
  }
  const char *socket_path = argv[2];
  bool forbid_same_uid = false;
  bool has_expected_uid = false;
  uid_t expected_uid = 0;

  for (int i = 3; i < argc; i++) {
    if (strcmp(argv[i], "--forbid-same-uid") == 0) {
      forbid_same_uid = true;
    } else if (strcmp(argv[i], "--expect-server-uid") == 0 && i + 1 < argc) {
      char *end = NULL;
      unsigned long parsed = strtoul(argv[++i], &end, 10);
      if (end && *end == '\0') {
        has_expected_uid = true;
        expected_uid = (uid_t)parsed;
      }
    }
  }

  signal(SIGPIPE, SIG_IGN);

  char req_buf[MAX_FRAME_BYTES];
  if (fgets(req_buf, sizeof(req_buf), stdin) == NULL) {
    fprintf(stdout, "{\"ok\":false,\"code\":\"empty_request\"}\n");
    fflush(stdout);
    return 1;
  }
  size_t req_len = strlen(req_buf);
  while (req_len > 0 && (req_buf[req_len - 1] == '\n' || req_buf[req_len - 1] == '\r')) {
    req_buf[--req_len] = '\0';
  }
  if (req_len == 0 || req_len + 2 >= sizeof(req_buf)) {
    fprintf(stdout, "{\"ok\":false,\"code\":\"invalid_request_frame\"}\n");
    fflush(stdout);
    return 1;
  }

  struct sockaddr_un addr;
  if (!fill_sockaddr_un(&addr, socket_path)) {
    fprintf(stdout, "{\"ok\":false,\"code\":\"invalid_socket_path\"}\n");
    fflush(stdout);
    return 1;
  }

  int fd = socket(AF_UNIX, SOCK_STREAM | SOCK_CLOEXEC, 0);
  if (fd < 0) {
    fprintf(stdout, "{\"ok\":false,\"code\":\"socket_create_failed\"}\n");
    fflush(stdout);
    return 1;
  }
  set_socket_timeouts(fd, IO_TIMEOUT_SEC);

  if (connect(fd, (struct sockaddr *)&addr, sizeof(addr)) != 0) {
    const char *code = (errno == ENOENT) ? "service_missing" : "unreachable";
    close(fd);
    fprintf(stdout, "{\"ok\":false,\"code\":\"%s\"}\n", code);
    fflush(stdout);
    return 1;
  }

  struct ucred server_cred;
  if (!get_peer_cred(fd, &server_cred)) {
    close(fd);
    fprintf(stdout, "{\"ok\":false,\"code\":\"peercred_failed\"}\n");
    fflush(stdout);
    return 1;
  }

  uid_t self_uid = geteuid();
  if (forbid_same_uid && server_cred.uid == self_uid) {
    close(fd);
    fprintf(stdout, "{\"ok\":false,\"code\":\"same_uid_not_isolated\",\"serverCred\":");
    print_cred_json(stdout, server_cred.pid, server_cred.uid, server_cred.gid, true);
    fprintf(stdout, ",\"selfCred\":");
    print_cred_json(stdout, getpid(), self_uid, getegid(), false);
    fprintf(stdout, "}\n");
    fflush(stdout);
    return 0;
  }

  if (has_expected_uid && server_cred.uid != expected_uid) {
    close(fd);
    fprintf(stdout, "{\"ok\":false,\"code\":\"unexpected_server_uid\",\"serverCred\":");
    print_cred_json(stdout, server_cred.pid, server_cred.uid, server_cred.gid, true);
    fprintf(stdout, ",\"selfCred\":");
    print_cred_json(stdout, getpid(), self_uid, getegid(), false);
    fprintf(stdout, "}\n");
    fflush(stdout);
    return 0;
  }

  req_buf[req_len] = '\n';
  if (!write_all_fd(fd, req_buf, req_len + 1)) {
    close(fd);
    fprintf(stdout, "{\"ok\":false,\"code\":\"write_failed\"}\n");
    fflush(stdout);
    return 1;
  }

  char resp_buf[MAX_FRAME_BYTES];
  ssize_t resp_len = read_line_fd(fd, resp_buf, sizeof(resp_buf));
  close(fd);
  if (resp_len <= 0) {
    fprintf(stdout, "{\"ok\":false,\"code\":\"read_failed\",\"serverCred\":");
    print_cred_json(stdout, server_cred.pid, server_cred.uid, server_cred.gid, true);
    fprintf(stdout, ",\"selfCred\":");
    print_cred_json(stdout, getpid(), self_uid, getegid(), false);
    fprintf(stdout, "}\n");
    fflush(stdout);
    return 1;
  }

  fprintf(stdout, "{\"ok\":true,\"serverCred\":");
  print_cred_json(stdout, server_cred.pid, server_cred.uid, server_cred.gid, true);
  fprintf(stdout, ",\"selfCred\":");
  print_cred_json(stdout, getpid(), self_uid, getegid(), false);
  fprintf(stdout, ",\"response\":");
  write_json_escaped(stdout, resp_buf, (size_t)resp_len);
  fprintf(stdout, "}\n");
  fflush(stdout);
  return 0;
}

int main(int argc, char **argv) {
  if (argc < 2) {
    fprintf(stderr, "usage: linux-peercred-helper <server|client> ...\n");
    return 2;
  }
  if (strcmp(argv[1], "server") == 0) {
    return run_server(argc, argv);
  }
  if (strcmp(argv[1], "client") == 0) {
    return run_client(argc, argv);
  }
  fprintf(stderr, "unknown mode\n");
  return 2;
}
