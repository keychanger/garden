import os, errno, ctypes, ctypes.util
libc = ctypes.CDLL(ctypes.util.find_library("c"), use_errno=True)
libc.ptsname.restype = ctypes.c_char_p
def step(name, fn):
    try:
        r = fn(); print(name, "ok", end="; "); return r
    except OSError as e:
        print(name, "FAILED", errno.errorcode.get(e.errno, e.errno), end="; "); return None
def chk(rc):
    if rc != 0: raise OSError(ctypes.get_errno(), "libc")
m = step("open-ptmx", lambda: os.open("/dev/ptmx", os.O_RDWR | os.O_NOCTTY))
if m is not None:
    step("grantpt", lambda: chk(libc.grantpt(m)))
    step("unlockpt", lambda: chk(libc.unlockpt(m)))
    n = libc.ptsname(m)
    print("ptsname", n.decode() if n else "FAILED", end="; ")
    if n: step("open-slave", lambda: os.open(n.decode(), os.O_RDWR | os.O_NOCTTY))
print()
