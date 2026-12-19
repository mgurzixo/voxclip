/*
 * voxclip-hotkey — X11 global hotkey grab for voxclip (WM-independent).
 *
 * Grabs one key combination on the root window and writes "toggle\n" to the
 * resident app's unix socket on each press. Spawned by the app (child), dies
 * with it (PR_SET_PDEATHSIG). X11 only: Wayland forbids global grabs by design.
 *
 *   usage: voxclip-hotkey --key "Ctrl+Escape" --socket /run/user/1000/voxclip.sock
 *
 * Key spec: modifiers Ctrl|Control, Alt, Shift, Super|Meta|Win joined by '+',
 * then an X keysym name (Escape, F9, space, degree, ...). Exit codes:
 *   0 socket gone (app exited)   2 bad key spec   3 key already grabbed elsewhere
 *
 * GPL-3.0-or-later.
 */
#include <X11/Xlib.h>
#include <X11/Xutil.h>
#include <X11/keysym.h>
#include <sys/prctl.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static int bad_access = 0;
static int on_error(Display *d, XErrorEvent *e) { (void)d; if (e->error_code == BadAccess) bad_access = 1; return 0; }

static unsigned int mod_mask(const char *tok) {
  if (!strcmp(tok, "Ctrl") || !strcmp(tok, "Control")) return ControlMask;
  if (!strcmp(tok, "Alt")) return Mod1Mask;
  if (!strcmp(tok, "Shift")) return ShiftMask;
  if (!strcmp(tok, "Super") || !strcmp(tok, "Meta") || !strcmp(tok, "Win")) return Mod4Mask;
  return 0;
}

static int send_toggle(const char *sock_path) {
  int fd = socket(AF_UNIX, SOCK_STREAM, 0);
  if (fd < 0) return -1;
  struct sockaddr_un addr;
  memset(&addr, 0, sizeof addr);
  addr.sun_family = AF_UNIX;
  strncpy(addr.sun_path, sock_path, sizeof addr.sun_path - 1);
  if (connect(fd, (struct sockaddr *)&addr, sizeof addr) < 0) { close(fd); return -1; }
  const char *msg = "toggle\n";
  ssize_t n = write(fd, msg, strlen(msg));
  close(fd);
  return n == (ssize_t)strlen(msg) ? 0 : -1;
}

int main(int argc, char **argv) {
  const char *key = "Ctrl+Escape", *sock_path = NULL;
  for (int i = 1; i + 1 < argc; i += 2) {
    if (!strcmp(argv[i], "--key")) key = argv[i + 1];
    else if (!strcmp(argv[i], "--socket")) sock_path = argv[i + 1];
    else { fprintf(stderr, "voxclip-hotkey: unknown argument %s\n", argv[i]); return 2; }
  }
  if (!sock_path) { fprintf(stderr, "voxclip-hotkey: --socket is required\n"); return 2; }
  prctl(PR_SET_PDEATHSIG, SIGTERM); // die with the app

  Display *dpy = XOpenDisplay(NULL);
  if (!dpy) { fprintf(stderr, "voxclip-hotkey: cannot open X display (Wayland session?)\n"); return 2; }

  /* parse "<Mod>+<Mod>+<keysym>": every token but the last must be a modifier */
  unsigned int mods = 0;
  char spec[256];
  strncpy(spec, key, sizeof spec - 1);
  spec[sizeof spec - 1] = 0;
  char *save = NULL, *toks[16];
  int nt = 0;
  for (char *t = strtok_r(spec, "+", &save); t && nt < 16; t = strtok_r(NULL, "+", &save)) toks[nt++] = t;
  if (nt == 0 || nt == 16) { fprintf(stderr, "voxclip-hotkey: bad key spec '%s'\n", key); return 2; }
  for (int i = 0; i < nt - 1; i++) {
    unsigned int m = mod_mask(toks[i]);
    if (!m) { fprintf(stderr, "voxclip-hotkey: unknown modifier '%s' in '%s'\n", toks[i], key); return 2; }
    mods |= m;
  }
  const char *last = toks[nt - 1];
  if (mod_mask(last)) { fprintf(stderr, "voxclip-hotkey: '%s' has modifiers but no key\n", key); return 2; }
  KeySym ks = XStringToKeysym(last);
  KeyCode kc = XKeysymToKeycode(dpy, ks);
  if (!ks || !kc) { fprintf(stderr, "voxclip-hotkey: unknown keysym '%s' in '%s'\n", last, key); return 2; }

  /* grab for every lock-key combination (CapsLock, NumLock, ScrollLock variants) */
  const unsigned int locks[] = { 0, LockMask, Mod2Mask, Mod5Mask, LockMask | Mod2Mask, LockMask | Mod5Mask,
                                 Mod2Mask | Mod5Mask, LockMask | Mod2Mask | Mod5Mask };
  XSetErrorHandler(on_error);
  for (size_t i = 0; i < sizeof locks / sizeof locks[0]; i++)
    XGrabKey(dpy, kc, mods | locks[i], DefaultRootWindow(dpy), True, GrabModeAsync, GrabModeAsync);
  XSync(dpy, False);
  if (bad_access) {
    fprintf(stderr, "voxclip-hotkey: '%s' is already grabbed by another program (a desktop shortcut?). "
                    "Remove that shortcut or choose another key: ~/.config/voxclip/config.json -> \"hotkey\".\n", key);
    return 3;
  }

  XSelectInput(dpy, DefaultRootWindow(dpy), KeyPressMask);
  for (;;) {
    XEvent ev;
    XNextEvent(dpy, &ev);
    if (ev.type != KeyPress) continue;
    if (send_toggle(sock_path) != 0) {
      fprintf(stderr, "voxclip-hotkey: resident app unreachable at %s — exiting\n", sock_path);
      return 0; // the app is gone: do not linger
    }
  }
}
