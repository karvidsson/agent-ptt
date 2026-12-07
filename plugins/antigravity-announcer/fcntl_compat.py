"""Portable stand-in for the subset of fcntl these hooks use (flock, LOCK_EX, LOCK_NB).

On POSIX this is the real fcntl module. On Windows, flock() is emulated with
msvcrt.locking() on the lock file's first byte; a non-blocking attempt that
finds the lock held raises BlockingIOError, as fcntl.flock does. The lock is
released when the file is closed.
"""

try:
    from fcntl import LOCK_EX, LOCK_NB, flock
except ImportError:
    import msvcrt
    import time

    LOCK_EX = 2
    LOCK_NB = 4

    def flock(file, operation):
        file.seek(0)
        fd = file.fileno()
        while True:
            try:
                msvcrt.locking(fd, msvcrt.LK_NBLCK, 1)
                return
            except OSError:
                if operation & LOCK_NB:
                    raise BlockingIOError("lock is held by another process") from None
                time.sleep(0.05)
