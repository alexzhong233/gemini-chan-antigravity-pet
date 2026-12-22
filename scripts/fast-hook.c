#ifdef _WIN32
#define _CRT_SECURE_NO_WARNINGS
#define WIN32_LEAN_AND_MEAN
#include <fcntl.h>
#include <io.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <windows.h>
#else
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
#endif

#ifdef _WIN32
static int write_all_timeout(HANDLE h, const char *buf, size_t len, DWORD timeout_ms) {
  size_t off = 0;
  while (off < len) {
    OVERLAPPED ov;
    DWORD written = 0;
    DWORD remain = (DWORD)(len - off);
    BOOL ok;
    memset(&ov, 0, sizeof(ov));
    ov.hEvent = CreateEventA(NULL, TRUE, FALSE, NULL);
    if (!ov.hEvent) return -1;
    ok = WriteFile(h, buf + off, remain, &written, &ov);
    if (!ok) {
      DWORD err = GetLastError();
      if (err != ERROR_IO_PENDING) {
        CloseHandle(ov.hEvent);
        return -1;
      }
      if (WaitForSingleObject(ov.hEvent, timeout_ms) != WAIT_OBJECT_0) {
        CancelIoEx(h, &ov);
        GetOverlappedResult(h, &ov, &written, TRUE);
        CloseHandle(ov.hEvent);
        return -1;
      }
      if (!GetOverlappedResult(h, &ov, &written, FALSE)) {
        CloseHandle(ov.hEvent);
        return -1;
      }
    }
    CloseHandle(ov.hEvent);
    if (written == 0) return -1;
    off += (size_t)written;
  }
  return 0;
}

static int read_pipe_timeout(HANDLE h, char *buf, DWORD cap, DWORD timeout_ms, DWORD *out) {
  OVERLAPPED ov;
  DWORD got = 0;
  BOOL ok;
  *out = 0;
  memset(&ov, 0, sizeof(ov));
  ov.hEvent = CreateEventA(NULL, TRUE, FALSE, NULL);
  if (!ov.hEvent) return -1;
  ok = ReadFile(h, buf, cap, &got, &ov);
  if (!ok) {
    DWORD err = GetLastError();
    if (err == ERROR_BROKEN_PIPE || err == ERROR_HANDLE_EOF) {
      CloseHandle(ov.hEvent);
      return 0;
    }
    if (err != ERROR_IO_PENDING) {
      CloseHandle(ov.hEvent);
      return -1;
    }
    if (WaitForSingleObject(ov.hEvent, timeout_ms) != WAIT_OBJECT_0) {
      CancelIoEx(h, &ov);
      GetOverlappedResult(h, &ov, &got, TRUE);
      CloseHandle(ov.hEvent);
      return -1;
    }
    if (!GetOverlappedResult(h, &ov, &got, FALSE)) {
      DWORD gerr = GetLastError();
      CloseHandle(ov.hEvent);
      return (gerr == ERROR_BROKEN_PIPE || gerr == ERROR_HANDLE_EOF) ? 0 : -1;
    }
  }
  CloseHandle(ov.hEvent);
  *out = got;
  return got > 0 ? 1 : 0;
}
#endif

int main(int argc, char **argv) {
#ifdef _WIN32
  const char *pipe_name;
  long timeout_sec = 58;
  DWORD timeout_ms;
  HANDLE pipe;
  char buf[8192];
  size_t total = 0;
  const size_t max_bytes = 2 * 1024 * 1024;
  size_t n;

  if (argc < 2 || !argv[1] || !*argv[1]) {
    return 75;
  }
  pipe_name = argv[1];
  if (argc >= 3 && argv[2]) {
    long parsed = strtol(argv[2], NULL, 10);
    if (parsed > 0 && parsed <= 120) {
      timeout_sec = parsed;
    }
  }
  timeout_ms = (DWORD)(timeout_sec * 1000);

  /* Connect BEFORE consuming stdin so caller can cleanly fall back on error. */
  pipe = CreateFileA(pipe_name, GENERIC_READ | GENERIC_WRITE, 0, NULL,
    OPEN_EXISTING, FILE_FLAG_OVERLAPPED, NULL);
  if (pipe == INVALID_HANDLE_VALUE && GetLastError() == ERROR_PIPE_BUSY) {
    if (!WaitNamedPipeA(pipe_name, 1000u)) {
      return 75;
    }
    pipe = CreateFileA(pipe_name, GENERIC_READ | GENERIC_WRITE, 0, NULL,
      OPEN_EXISTING, FILE_FLAG_OVERLAPPED, NULL);
  }
  if (pipe == INVALID_HANDLE_VALUE) {
    return 75;
  }

  (void)_setmode(_fileno(stdin), _O_BINARY);
  (void)_setmode(_fileno(stdout), _O_BINARY);

  while ((n = fread(buf, 1, sizeof(buf), stdin)) > 0) {
    total += n;
    if (total <= max_bytes) {
      if (write_all_timeout(pipe, buf, n, timeout_ms) != 0) break;
    }
  }
  /* Windows named pipes do not support half-close (shutdown(SHUT_WR)); write a
   * NUL framing byte (disallowed inside raw RFC 8259 JSON) so the server
   * processes the request immediately without waiting for client EOF. */
  {
    const char nul = '\0';
    (void)write_all_timeout(pipe, &nul, 1, timeout_ms);
  }

  for (;;) {
    DWORD got = 0;
    int rc = read_pipe_timeout(pipe, buf, (DWORD)sizeof(buf), timeout_ms, &got);
    if (rc <= 0) break;
    if (fwrite(buf, 1, (size_t)got, stdout) != (size_t)got) break;
  }
  fflush(stdout);
  CloseHandle(pipe);
  return 0;
#else
  const char *sock_path;
  long timeout_sec = 58;
  struct timeval snd_tv;
  struct timeval rcv_tv;
  struct sockaddr_un addr;
  int fd;
  char buf[8192];
  ssize_t r;
  size_t total = 0;
  const size_t max_bytes = 2 * 1024 * 1024;

  signal(SIGPIPE, SIG_IGN);
  if (argc < 2 || !argv[1] || !*argv[1]) {
    return 75;
  }
  sock_path = argv[1];
  if (argc >= 3 && argv[2]) {
    long parsed = strtol(argv[2], NULL, 10);
    if (parsed > 0 && parsed <= 120) {
      timeout_sec = parsed;
    }
  }

  if (strlen(sock_path) >= sizeof(((struct sockaddr_un *)0)->sun_path)) {
    return 75;
  }

  fd = socket(AF_UNIX, SOCK_STREAM, 0);
  if (fd < 0) {
    return 75;
  }

  snd_tv.tv_sec = 1;
  snd_tv.tv_usec = 0;
  rcv_tv.tv_sec = (time_t)timeout_sec;
  rcv_tv.tv_usec = 0;
  setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &snd_tv, sizeof(snd_tv));
  setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &rcv_tv, sizeof(rcv_tv));

  memset(&addr, 0, sizeof(addr));
  addr.sun_family = AF_UNIX;
  strcpy(addr.sun_path, sock_path);

  /* Connect BEFORE consuming stdin so caller can cleanly fall back on error. */
  if (connect(fd, (struct sockaddr *)&addr, sizeof(addr)) != 0) {
    close(fd);
    return 75;
  }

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
#endif
}
