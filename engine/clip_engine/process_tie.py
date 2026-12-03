"""Windows job objects that end processes together, even when the one holding the job crashes.

A process in a job is ended when the job's last handle closes, and the processes it starts join the
same job. Kept outside clip_engine.services so the bridge can use it before the pipeline is imported.
"""
import ctypes
import sys
from typing import Optional


class _BasicLimit(ctypes.Structure):
    _fields_ = [("user_time", ctypes.c_int64 * 2), ("flags", ctypes.c_ulong), ("working_set", ctypes.c_size_t * 2),
                ("process_limit", ctypes.c_ulong), ("affinity", ctypes.c_size_t), ("priority", ctypes.c_ulong), ("scheduling", ctypes.c_ulong)]


class _ExtendedLimit(ctypes.Structure):
    _fields_ = [("basic", _BasicLimit), ("io", ctypes.c_uint64 * 6), ("memory", ctypes.c_size_t * 4)]


_JOB_EXTENDED_LIMIT = 9
_JOB_KILL_ON_CLOSE = 0x2000


def _kernel32():
    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel32.CreateJobObjectW.restype = ctypes.c_void_p
    kernel32.CreateJobObjectW.argtypes = (ctypes.c_void_p, ctypes.c_wchar_p)
    kernel32.SetInformationJobObject.argtypes = (ctypes.c_void_p, ctypes.c_int, ctypes.c_void_p, ctypes.c_ulong)
    kernel32.AssignProcessToJobObject.argtypes = (ctypes.c_void_p, ctypes.c_void_p)
    kernel32.GetCurrentProcess.restype = ctypes.c_void_p
    kernel32.CloseHandle.argtypes = (ctypes.c_void_p,)
    return kernel32


def kill_on_close_job(process_handle: Optional[int] = None) -> Optional[int]:
    """A job holding the process (this one when no handle is given); closing the job ends it and its children.

    None off Windows or when Windows refuses. Callers treat the job as a safety net and carry on without it.
    """
    if sys.platform != "win32":
        return None
    kernel32 = _kernel32()
    job = kernel32.CreateJobObjectW(None, None)
    if not job:
        return None
    limit = _ExtendedLimit()
    limit.basic.flags = _JOB_KILL_ON_CLOSE
    process = kernel32.GetCurrentProcess() if process_handle is None else process_handle
    if (kernel32.SetInformationJobObject(job, _JOB_EXTENDED_LIMIT, ctypes.byref(limit), ctypes.sizeof(limit))
            and kernel32.AssignProcessToJobObject(job, process)):
        return job
    kernel32.CloseHandle(job)
    return None


def release_job(job: Optional[int]) -> None:
    """Closing the last handle ends whatever is still running in the job."""
    if job is not None:
        _kernel32().CloseHandle(job)
