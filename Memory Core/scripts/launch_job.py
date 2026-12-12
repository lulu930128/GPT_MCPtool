"""Windows stack launch primitives. Never request breakaway or alter job limits."""

import ctypes
import subprocess
import sys
from ctypes import wintypes
from pathlib import Path


def launch_job() -> str:
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.GetCurrentProcess.restype = wintypes.HANDLE
    member = wintypes.BOOL()
    if not kernel.IsProcessInJob(
        wintypes.HANDLE(kernel.GetCurrentProcess()), None, ctypes.byref(member)
    ):
        return "UNKNOWN"
    if not member.value:
        return "NONE"
    # JOBOBJECT_EXTENDED_LIMIT_INFORMATION begins with two LARGE_INTEGERs
    # followed by BasicLimitInformation.LimitFlags. Query the innermost job.
    info = ctypes.create_string_buffer(144)
    if not kernel.QueryInformationJobObject(None, 9, info, ctypes.sizeof(info), None):
        return "UNKNOWN"
    flags = wintypes.DWORD.from_buffer(info, 16).value
    return "KILL_ON_CLOSE" if flags & 0x2000 else "OTHER"


def start_child(executable: str, cwd: str, stdout: str, stderr: str, *args: str) -> int:
    # Restrict inheritance to the three standard handles. Redirecting only
    # stdout/stderr in Start-Process leaks the updater's ancestor pipes.
    with Path(stdout).open("wb") as out, Path(stderr).open("wb") as err:
        child = subprocess.Popen(
            [executable, *args],
            cwd=cwd,
            close_fds=True,
            stdin=subprocess.DEVNULL,
            stdout=out,
            stderr=err,
            creationflags=subprocess.CREATE_NO_WINDOW,
        )
    return child.pid


if __name__ == "__main__":
    print(launch_job() if len(sys.argv) == 1 else start_child(*sys.argv[1:]))
