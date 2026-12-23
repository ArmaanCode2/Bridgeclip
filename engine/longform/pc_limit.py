"""Keeps the programs BridgeClip starts for Long-form under one processor limit (the "Go easy on this PC" setting, Windows only).

    pc_limit.py <percent of the whole processor>

Reads one command per line from stdin: `add <pid>` puts a program and everything it started, or starts later, under the
limit; `off` lifts the limit and ends. When stdin closes it ends as well; the programs keep their limit.
Prints one JSON object per line: {"ready": true}, {"added": pid, "programs": n}, {"failed": pid, "why": "..."},
{"hot": temperature}, {"cool": temperature}.

It is one Windows job object with a hard limit, so programs that run side by side share it and can't leave it. While the
PC is hot the limit drops to SLOW, until it has cooled down. A PC that doesn't tell its temperature only gets the limit.
Standard library only.
"""

import ctypes
import json
import sys
import threading
import time
from ctypes import wintypes

HOT, COOL = 85, 77  # degrees Celsius
SLOW = 20  # percent
TICK = 2.0  # seconds

JOB_EXTENDED, JOB_CPU_RATE = 9, 15
LIMIT_PRIORITY = 0x20
BELOW_NORMAL = 0x4000
RATE_ON, RATE_HARD_CAP = 1, 4
PROCESS_SET_QUOTA, PROCESS_TERMINATE = 0x100, 0x1
TH32CS_SNAPPROCESS = 0x2
PDH_FMT_DOUBLE = 0x200
PDH_MORE_DATA = 0x800007D2
KELVIN = 273.15


class BasicLimits(ctypes.Structure):
    _fields_ = [("process_time", ctypes.c_int64), ("job_time", ctypes.c_int64), ("flags", wintypes.DWORD), ("min_set", ctypes.c_size_t), ("max_set", ctypes.c_size_t),
                ("active", wintypes.DWORD), ("affinity", ctypes.c_size_t), ("priority", wintypes.DWORD), ("scheduling", wintypes.DWORD)]


class ExtendedLimits(ctypes.Structure):
    _fields_ = [("basic", BasicLimits), ("io", ctypes.c_uint64 * 6), ("memory", ctypes.c_size_t * 4)]


class Rate(ctypes.Structure):
    _fields_ = [("flags", wintypes.DWORD), ("rate", wintypes.DWORD)]


class ProcessEntry(ctypes.Structure):
    _fields_ = [("size", wintypes.DWORD), ("usage", wintypes.DWORD), ("pid", wintypes.DWORD), ("heap", ctypes.c_size_t), ("module", wintypes.DWORD),
                ("threads", wintypes.DWORD), ("parent", wintypes.DWORD), ("priority", wintypes.LONG), ("flags", wintypes.DWORD), ("name", wintypes.WCHAR * 260)]


class CounterValue(ctypes.Structure):
    _fields_ = [("status", wintypes.DWORD), ("value", ctypes.c_double)]


class CounterItem(ctypes.Structure):
    _fields_ = [("name", wintypes.LPWSTR), ("value", CounterValue)]


def say(**what):
    print(json.dumps(what), flush=True)


class Job:
    """One job object with a hard processor limit."""

    def __init__(self):
        self.api = ctypes.WinDLL("kernel32", use_last_error=True)
        for name, result, arguments in (
            ("CreateJobObjectW", wintypes.HANDLE, (ctypes.c_void_p, wintypes.LPCWSTR)),
            ("SetInformationJobObject", wintypes.BOOL, (wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD)),
            ("AssignProcessToJobObject", wintypes.BOOL, (wintypes.HANDLE, wintypes.HANDLE)),
            ("IsProcessInJob", wintypes.BOOL, (wintypes.HANDLE, wintypes.HANDLE, ctypes.POINTER(wintypes.BOOL))),
            ("OpenProcess", wintypes.HANDLE, (wintypes.DWORD, wintypes.BOOL, wintypes.DWORD)),
            ("CloseHandle", wintypes.BOOL, (wintypes.HANDLE,)),
            ("CreateToolhelp32Snapshot", wintypes.HANDLE, (wintypes.DWORD, wintypes.DWORD)),
            ("Process32FirstW", wintypes.BOOL, (wintypes.HANDLE, ctypes.POINTER(ProcessEntry))),
            ("Process32NextW", wintypes.BOOL, (wintypes.HANDLE, ctypes.POINTER(ProcessEntry))),
        ):
            function = getattr(self.api, name)
            function.restype, function.argtypes = result, arguments
        self.handle = self.api.CreateJobObjectW(None, None)
        if not self.handle:
            raise ctypes.WinError(ctypes.get_last_error())
        limits = ExtendedLimits()
        limits.basic.flags, limits.basic.priority = LIMIT_PRIORITY, BELOW_NORMAL
        self.set(JOB_EXTENDED, limits)

    def set(self, kind, value):
        if not self.api.SetInformationJobObject(self.handle, kind, ctypes.byref(value), ctypes.sizeof(value)):
            raise ctypes.WinError(ctypes.get_last_error())

    def limit(self, percent):
        """The share of the whole processor, or None for no limit."""
        self.set(JOB_CPU_RATE, Rate(RATE_ON | RATE_HARD_CAP, percent * 100) if percent else Rate(0, 0))

    def free(self):
        self.limit(None)
        self.set(JOB_EXTENDED, ExtendedLimits())

    def family(self, pid):
        """The program and everything it started that still runs."""
        snapshot = self.api.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)
        children, entry = {}, ProcessEntry()
        entry.size = ctypes.sizeof(entry)
        try:
            more = self.api.Process32FirstW(snapshot, ctypes.byref(entry))
            while more:
                children.setdefault(entry.parent, []).append(entry.pid)
                more = self.api.Process32NextW(snapshot, ctypes.byref(entry))
        finally:
            self.api.CloseHandle(snapshot)
        found = [pid]
        for one in found:
            found.extend(child for child in children.get(one, []) if child not in found and child)
        return found

    def take(self, pid):
        """Puts one program in. True when it is in, also when it already was."""
        process = self.api.OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE | 0x1000, False, pid)
        if not process:
            return False
        try:
            inside = wintypes.BOOL()
            if self.api.IsProcessInJob(process, self.handle, ctypes.byref(inside)) and inside.value:
                return True
            return bool(self.api.AssignProcessToJobObject(self.handle, process))
        finally:
            self.api.CloseHandle(process)

    def add(self, pid):
        """The program first, so what it starts from now on is inside; then what it had started already."""
        if not self.take(pid):
            return 0
        return 1 + sum(self.take(child) for child in self.family(pid)[1:])


class Thermometer:
    """The hottest thermal zone Windows reports, in degrees Celsius, or None."""

    def __init__(self):
        self.counter = None
        try:
            self.pdh = ctypes.WinDLL("pdh")
            self.query, counter = ctypes.c_void_p(), ctypes.c_void_p()
            if self.pdh.PdhOpenQueryW(None, 0, ctypes.byref(self.query)) == 0 and self.pdh.PdhAddEnglishCounterW(self.query, "\\Thermal Zone Information(*)\\Temperature", 0, ctypes.byref(counter)) == 0:
                self.counter = counter
        except OSError:
            pass

    def read(self):
        if self.counter is None or self.pdh.PdhCollectQueryData(self.query) != 0:
            return None
        size, count = wintypes.DWORD(0), wintypes.DWORD(0)
        ask = self.pdh.PdhGetFormattedCounterArrayW
        if ask(self.counter, PDH_FMT_DOUBLE, ctypes.byref(size), ctypes.byref(count), None) & 0xFFFFFFFF != PDH_MORE_DATA or not size.value:
            return None
        items = ctypes.create_string_buffer(size.value)
        if ask(self.counter, PDH_FMT_DOUBLE, ctypes.byref(size), ctypes.byref(count), items) != 0:
            return None
        found = [item.value.value for item in ctypes.cast(items, ctypes.POINTER(CounterItem))[: count.value] if item.value.status == 0]
        hottest = max(found, default=0) - KELVIN
        # A zone that isn't measured says 0 K, or a fixed value far below a running PC's.
        return round(hottest) if 20 <= hottest <= 130 else None


def next_limit(slow, temperature):
    """Whether to go slow now: from HOT on, until COOL."""
    if temperature is None:
        return False
    return temperature > COOL if slow else temperature >= HOT


def main(percent, lines=sys.stdin, job=None, thermometer=None, tick=TICK):
    job = job or Job()
    thermometer = thermometer or Thermometer()
    job.limit(percent)
    ended, lock = threading.Event(), threading.Lock()

    def listen():
        for line in lines:
            command, _, value = line.strip().partition(" ")
            if command == "off":
                with lock:
                    ended.set()
                    job.free()
                return
            if command == "add" and value.isdigit() and int(value) > 4:
                programs = job.add(int(value))
                if programs:
                    say(added=int(value), programs=programs)
                else:
                    say(failed=int(value), why="it has ended, or Windows didn't allow it")
        ended.set()

    say(ready=True)
    reader = threading.Thread(target=listen, daemon=True)
    reader.start()
    slow = False
    while not ended.wait(tick):
        temperature = thermometer.read()
        now = next_limit(slow, temperature)
        if now == slow:
            continue
        with lock:
            if ended.is_set():
                break
            slow = now
            job.limit(min(SLOW, percent) if slow else percent)
        say(**({"hot": temperature} if slow else {"cool": temperature}))
    reader.join(1)


if __name__ == "__main__":
    if sys.platform != "win32" or len(sys.argv) != 2 or not sys.argv[1].isdigit() or not 5 <= int(sys.argv[1]) <= 100:
        sys.exit(__doc__)
    main(int(sys.argv[1]))
