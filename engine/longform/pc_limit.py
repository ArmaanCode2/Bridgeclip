"""Keeps the programs BridgeClip starts for Long-form under one processor limit (the "Go easy on this PC" setting, Windows only).

    pc_limit.py <percent of the whole processor>

Reads one command per line from stdin: `add <pid>` puts a program and everything it started, or starts later, under the
limit; `off` lifts the limit and ends. When stdin closes it ends as well; the programs keep their limit.
Prints one JSON object per line: {"ready": true}, {"added": pid, "programs": n, "beside": n, "refused": n},
{"failed": pid, "why": "..."}, {"hot": temperature}, {"cool": temperature or null}.

It is one Windows job object with a hard limit, so programs that run side by side share it and can't leave it. Windows
doesn't let a program in that Node.js or Chrome put in a job of its own, which is the case for everything that already ran
when the setting was turned on. Those are kept on the same share of the processor's cores instead ("beside"), and what they
start inherits that; while there are any, the job is kept on these cores too, so together they stay under the limit.
While the PC is hot the limit drops to SLOW, until it has cooled down. A PC that doesn't tell its temperature only gets the
limit. Standard library only.
"""

import ctypes
import json
import os
import sys
import threading
import time
from ctypes import wintypes

HOT, COOL = 85, 77  # degrees Celsius
SLOW = 20  # percent
TICK = 2.0  # seconds
UNKNOWN = 30  # readings in a row that failed, a minute, before a hot PC counts as one that doesn't tell

JOB_EXTENDED, JOB_CPU_RATE = 9, 15
LIMIT_AFFINITY, LIMIT_PRIORITY = 0x10, 0x20
BELOW_NORMAL = 0x4000
RATE_ON, RATE_HARD_CAP = 1, 4
PROCESS_SET_QUOTA, PROCESS_TERMINATE, PROCESS_SET_INFORMATION, PROCESS_QUERY = 0x100, 0x1, 0x200, 0x1000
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


SAYING = threading.Lock()


def say(**what):
    with SAYING:  # two threads speak; a line is never mixed with another
        sys.stdout.write(json.dumps(what) + "\n")
        sys.stdout.flush()


def share_of_cores(percent, cores=None):
    """The first cores of the processor as a mask: at most `percent` of them, at least one."""
    cores = min(cores or os.cpu_count() or 1, 64)
    return (1 << max(1, cores * percent // 100)) - 1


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
            ("GetProcessTimes", wintypes.BOOL, (wintypes.HANDLE,) + (ctypes.POINTER(ctypes.c_uint64),) * 4),
            ("GetProcessAffinityMask", wintypes.BOOL, (wintypes.HANDLE, ctypes.POINTER(ctypes.c_size_t), ctypes.POINTER(ctypes.c_size_t))),
            ("SetProcessAffinityMask", wintypes.BOOL, (wintypes.HANDLE, ctypes.c_size_t)),
            ("SetPriorityClass", wintypes.BOOL, (wintypes.HANDLE, wintypes.DWORD)),
        ):
            function = getattr(self.api, name)
            function.restype, function.argtypes = result, arguments
        self.handle = self.api.CreateJobObjectW(None, None)
        if not self.handle:
            raise ctypes.WinError(ctypes.get_last_error())
        self.percent, self.on_cores = None, False
        self.since, self.shares = self.began(os.getpid()) or 0, set()
        self.roots = {}  # pid of each program that was added -> when it began
        self.beside = {}  # pid of each program kept on some cores -> when it began
        self.basic()

    def set(self, kind, value):
        if not self.api.SetInformationJobObject(self.handle, kind, ctypes.byref(value), ctypes.sizeof(value)):
            raise ctypes.WinError(ctypes.get_last_error())

    def basic(self):
        limits = ExtendedLimits()
        limits.basic.flags, limits.basic.priority = LIMIT_PRIORITY, BELOW_NORMAL
        if self.beside and self.percent:
            limits.basic.flags |= LIMIT_AFFINITY
            limits.basic.affinity = share_of_cores(self.percent)
            self.on_cores = True
        elif self.on_cores:
            self.all_cores()
        self.set(JOB_EXTENDED, limits)

    def all_cores(self):
        """Programs keep the cores a job gave them when it stops choosing, so it first gives them all."""
        limits = ExtendedLimits()
        limits.basic.flags, limits.basic.affinity = LIMIT_AFFINITY, share_of_cores(100)
        self.set(JOB_EXTENDED, limits)
        self.on_cores = False

    def limit(self, percent):
        """The share of the whole processor."""
        self.percent = percent
        self.set(JOB_CPU_RATE, Rate(RATE_ON | RATE_HARD_CAP, percent * 100))
        for pid, began in list(self.beside.items()):
            self.keep_on(pid, began)
        self.basic()

    def free(self):
        self.set(JOB_CPU_RATE, Rate(0, 0))
        if self.on_cores:
            self.all_cores()
        self.set(JOB_EXTENDED, ExtendedLimits())
        for pid, began in list(self.beside.items()):
            for one in self.family(pid):
                self.keep_on(one, began if one == pid else self.began(one), every=True)
        self.beside.clear()
        self.roots.clear()
        # One whose parent ended before it was seen belongs to no family, but still has the cores it inherited.
        for pid in self.running():
            began = self.began(pid)
            if began is not None and began >= self.since and self.cores(pid) in self.shares:
                self.keep_on(pid, began, every=True)

    def began(self, pid):
        """When a running program started, or None. Windows uses a number again, so a number alone is no proof."""
        process = self.api.OpenProcess(PROCESS_QUERY, False, pid)
        if not process:
            return None
        try:
            times = [ctypes.c_uint64() for _ in range(4)]
            return times[0].value if self.api.GetProcessTimes(process, *map(ctypes.byref, times)) and not times[1].value else None
        finally:
            self.api.CloseHandle(process)

    def keep_on(self, pid, began, every=False):
        """Keeps one program on the limit's share of the cores, or gives it all of them back. True when it is so now."""
        if began is None or self.began(pid) != began:
            self.beside.pop(pid, None)
            return False
        process = self.api.OpenProcess(PROCESS_SET_INFORMATION | PROCESS_QUERY, False, pid)
        if not process:
            return False
        try:
            own, system = ctypes.c_size_t(), ctypes.c_size_t()
            if not self.api.GetProcessAffinityMask(process, ctypes.byref(own), ctypes.byref(system)) or not system.value:
                return False
            wanted = system.value if every else share_of_cores(self.percent) & system.value or system.value & -system.value
            if not every and wanted != system.value:
                self.shares.add(wanted)
            if own.value != wanted and not self.api.SetProcessAffinityMask(process, wanted):
                return False
            self.api.SetPriorityClass(process, 0x20 if every else BELOW_NORMAL)
            if not every:
                self.beside[pid] = began
            return True
        finally:
            self.api.CloseHandle(process)

    def cores(self, pid):
        """The cores a program may use, as a mask, or None."""
        process = self.api.OpenProcess(PROCESS_QUERY, False, pid)
        if not process:
            return None
        try:
            own, system = ctypes.c_size_t(), ctypes.c_size_t()
            return own.value if self.api.GetProcessAffinityMask(process, ctypes.byref(own), ctypes.byref(system)) else None
        finally:
            self.api.CloseHandle(process)

    def running(self):
        """Every program that runs, and the one that started it."""
        snapshot = self.api.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)
        parents, entry = {}, ProcessEntry()
        entry.size = ctypes.sizeof(entry)
        try:
            more = self.api.Process32FirstW(snapshot, ctypes.byref(entry))
            while more:
                parents[entry.pid] = entry.parent
                more = self.api.Process32NextW(snapshot, ctypes.byref(entry))
        finally:
            self.api.CloseHandle(snapshot)
        return parents

    def family(self, pid):
        """The program and everything it started that still runs. A child is younger than the program that started it."""
        children = {}
        for child, parent in self.running().items():
            children.setdefault(parent, []).append(child)
        found, age = [pid], {pid: self.began(pid)}
        for one in found:
            for child in children.get(one, []):
                if not child or child in age or age[one] is None:
                    continue
                age[child] = self.began(child)
                if age[child] is not None and age[child] >= age[one]:
                    found.append(child)
        return found

    def take(self, pid):
        """Puts one program in. True when it is in, also when it already was."""
        process = self.api.OpenProcess(PROCESS_SET_QUOTA | PROCESS_TERMINATE | PROCESS_QUERY, False, pid)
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
        """The program first, so what it starts from now on is inside; then what it had started already. Returns how
        many are in the job, how many are kept on the cores beside it, and how many Windows refused both ways."""
        began = self.began(pid)
        if began is None:
            return 0, 0, 0
        self.roots[pid] = began
        return self.gather(pid)

    def gather(self, pid):
        inside = beside = refused = 0
        for one in self.family(pid):
            if one not in self.beside and self.take(one):
                inside += 1
            elif self.keep_on(one, self.began(one)):
                beside += 1
            elif self.began(one) is not None:
                refused += 1
        return inside, beside, refused

    def renew(self):
        """Finds what started in the moment before its parent was under the limit, and forgets what has ended."""
        had = bool(self.beside)
        for pid, began in list(self.roots.items()):
            if self.began(pid) == began:
                self.gather(pid)
            else:
                del self.roots[pid]
        for pid, began in list(self.beside.items()):
            if self.began(pid) != began:
                del self.beside[pid]
        if bool(self.beside) != had:
            self.basic()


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


def next_limit(slow, temperature, unknown=0):
    """Whether to go slow now: from HOT on, until COOL. A reading that fails changes nothing, until `unknown` of them
    failed in a row."""
    if temperature is None:
        return slow and unknown < UNKNOWN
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
                with lock:
                    programs, beside, refused = job.add(int(value))
                    if beside:
                        job.basic()
                if programs or beside:
                    say(added=int(value), programs=programs, beside=beside, refused=refused)
                else:
                    say(failed=int(value), why="it has ended, or Windows didn't allow it")
        ended.set()

    say(ready=True)
    reader = threading.Thread(target=listen, daemon=True)
    reader.start()
    slow, unknown = False, 0
    while not ended.wait(tick):
        with lock:
            if ended.is_set():
                break
            job.renew()
        temperature = thermometer.read()
        unknown = unknown + 1 if temperature is None else 0
        now = next_limit(slow, temperature, unknown)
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
