"""Give Himalaya's configure wizard a terminal while preserving JSON stdout."""

import errno
import fcntl
import os
import pty
import selectors
import signal
import sys
import termios
from contextlib import suppress

master, slave = pty.openpty()
settings = termios.tcgetattr(slave)
settings[3] &= ~termios.ECHO
termios.tcsetattr(slave, termios.TCSANOW, settings)
child = os.fork()
if child == 0:
    os.setsid()
    fcntl.ioctl(slave, termios.TIOCSCTTY, 0)
    os.dup2(slave, 0)
    os.dup2(slave, 2)
    if "--json" not in sys.argv[2:]:
        os.dup2(slave, 1)
    os.close(master)
    os.close(slave)
    os.execvp(sys.argv[1], sys.argv[1:])

os.close(slave)


def stop(_signum, _frame):
    with suppress(ProcessLookupError):
        os.killpg(child, signal.SIGTERM)


signal.signal(signal.SIGTERM, stop)
signal.signal(signal.SIGINT, stop)
selector = selectors.DefaultSelector()
selector.register(master, selectors.EVENT_READ)
selector.register(0, selectors.EVENT_READ)
while True:
    for key, _ in selector.select(timeout=0.1):
        try:
            data = os.read(key.fd, 65536)
        except OSError as error:
            if error.errno == errno.EIO:
                data = b""
            else:
                raise
        if not data:
            selector.unregister(key.fd)
        elif key.fd == master:
            os.write(2, data)
        else:
            os.write(master, data)
    pid, status = os.waitpid(child, os.WNOHANG)
    if pid:
        os.close(master)
        sys.exit(os.waitstatus_to_exitcode(status))
