// Author: zhongzhaorui
#include <errno.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <sys/un.h>
#include <unistd.h>

static int write_all(int fd, const char *buf, size_t len) {
  size_t off = 0;
  while (off < len) {
    ssize_t n = write(fd, buf + off, len - off);
    if (n < 0) {
      if (errno == EINTR) continue;
      return -1;
    }
    off += (size_t)n;
  }
  return 0;
}

int main(int argc, char **argv) {
  signal(SIGPIPE, SIG_IGN);
  if (argc < 2 || !argv[1] || !*argv[1]) {
    return 75;
  }
  const char *sock_path = argv[1];
  long timeout_sec = 58;
  if (argc >= 3 && argv[2]) {
    long parsed = strtol(argv[2], NULL, 10);
    if (parsed > 0 && parsed <= 120) {
      timeout_sec = parsed;
    }
  }

  if (strlen(sock_path) >= sizeof(((struct sockaddr_un *)0)->sun_path)) {
    return 75;
  }

  int fd = socket(AF_UNIX, SOCK_STREAM, 0);
  if (fd < 0) {
    return 75;
  }

  struct timeval snd_tv = { .tv_sec = 1, .tv_usec = 0 };
  struct timeval rcv_tv = { .tv_sec = (time_t)timeout_sec, .tv_usec = 0 };
  setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &snd_tv, sizeof(snd_tv));
  setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &rcv_tv, sizeof(rcv_tv));

  struct sockaddr_un addr;
  memset(&addr, 0, sizeof(addr));
  addr.sun_family = AF_UNIX;
  strcpy(addr.sun_path, sock_path);

  /* Connect BEFORE consuming stdin so caller can cleanly fall back on error. */
  if (connect(fd, (struct sockaddr *)&addr, sizeof(addr)) != 0) {
    close(fd);
    return 75;
  }

  char buf[8192];
  ssize_t r;
  size_t total = 0;
  const size_t max_bytes = 2 * 1024 * 1024;
  while ((r = read(STDIN_FILENO, buf, sizeof(buf))) > 0) {
    total += (size_t)r;
    if (total <= max_bytes) {
      if (write_all(fd, buf, (size_t)r) != 0) break;
    }
  }
  shutdown(fd, SHUT_WR);

  while ((r = read(fd, buf, sizeof(buf))) > 0) {
    if (write_all(STDOUT_FILENO, buf, (size_t)r) != 0) break;
  }
  close(fd);
  return 0;
}
