"""The shared processor limit behind "Go easy on this PC" (engine/longform/pc_limit.py)."""

import ctypes
import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

import pytest

TOOL = Path(__file__).resolve().parents[1] / "longform" / "pc_limit.py"
sys.path.insert(0, str(TOOL.parent))

import pc_limit  # noqa: E402

windows_only = pytest.mark.skipif(sys.platform != "win32", reason="job objects are a Windows feature")


def test_goes_slow_when_hot_until_it_has_cooled_down():
    slow, seen = False, []
    for temperature in (70, 84, 85, 80, 78, 77, 80, None, 90, None):
        slow = pc_limit.next_limit(slow, temperature, 1)
        seen.append(slow)
    assert seen == [False, False, True, True, True, False, False, False, True, True], "one failed reading doesn't lift the limit of a hot PC"
    assert not pc_limit.next_limit(True, None, pc_limit.UNKNOWN), "but a PC that stopped telling isn't slow for ever"
    assert [bin(pc_limit.share_of_cores(percent, 16)).count("1") for percent in (50, 20, 1)] == [8, 3, 1]


class FakeJob:
    def __init__(self):
        self.limits, self.freed = [], False

    def limit(self, percent):
        self.limits.append(percent)

    def free(self):
        self.freed = True

    def add(self, pid):
        return (0, 0, 0) if pid == 99 else (2, 0, 0)

    def renew(self):
        pass


class FakeThermometer:
    def __init__(self, *readings):
        self.readings = list(readings)

    def read(self):
        return self.readings.pop(0) if len(self.readings) > 1 else self.readings[0]


def test_commands_and_heat(capsys):
    job = FakeJob()

    def lines():
        yield "add 1234\n"
        yield "add 99\n"
        yield "add 1; rm\n"  # not a number: nothing happens
        yield "nonsense\n"
        time.sleep(0.15)
        yield "off\n"

    pc_limit.main(50, lines(), job, FakeThermometer(90, 91, 70), tick=0.02)
    said = [json.loads(line) for line in capsys.readouterr().out.splitlines()]
    assert {"added": 1234, "programs": 2, "beside": 0, "refused": 0} in said and any(line.get("failed") == 99 for line in said) and len([line for line in said if "added" in line]) == 1
    assert {"hot": 90} in said and {"cool": 70} in said
    assert job.limits == [50, pc_limit.SLOW, 50] and job.freed


def used(pids):
    times = 0.0
    for pid in pids:
        handle = ctypes.windll.kernel32.OpenProcess(0x1000, False, pid)
        parts = [ctypes.c_uint64() for _ in range(4)]
        ctypes.windll.kernel32.GetProcessTimes(ctypes.c_void_p(handle), *[ctypes.byref(part) for part in parts])
        ctypes.windll.kernel32.CloseHandle(ctypes.c_void_p(handle))
        times += (parts[2].value + parts[3].value) / 1e7
    return times


def share(pids, seconds):
    before, began = used(pids), time.time()
    time.sleep(seconds)
    return (used(pids) - before) / (time.time() - began) / os.cpu_count()


@windows_only
def test_programs_that_run_side_by_side_share_one_real_limit():
    """Three busy programs, two of them started by the first: together under 5% of the processor, and free again after `off`."""
    burn = "import subprocess,sys,time\nif sys.argv[1]=='1': k=[subprocess.Popen([sys.executable,__file__,'0']) for _ in range(2)]\nend=time.time()+12\nwhile time.time()<end: pass\n"
    script = Path(os.environ.get("TEMP", ".")) / f"pc-limit-burn-{os.getpid()}.py"
    script.write_text(burn, encoding="utf-8")
    helper = busy = None

    try:
        helper = subprocess.Popen([sys.executable, str(TOOL), "5"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
        assert json.loads(helper.stdout.readline()) == {"ready": True}
        busy = subprocess.Popen([sys.executable, str(script), "1"])
        time.sleep(0.7)
        helper.stdin.write(f"add {busy.pid}\n")
        helper.stdin.flush()
        answer = json.loads(helper.stdout.readline())
        assert answer["added"] == busy.pid and answer["programs"] >= 3
        family = pc_limit.Job().family(busy.pid)
        assert len(family) >= 3
        time.sleep(0.5)
        limited = share(family, 2)
        helper.stdin.write("off\n")
        helper.stdin.flush()
        assert helper.wait(5) == 0
        free = share(family, 0.7)
        assert limited < 0.075, f"the programs used {limited:.0%} of the processor"
        assert free > limited * 1.8, f"still limited after off: {free:.0%}"
    finally:
        for process in (busy, helper):
            if process and process.poll() is None:
                subprocess.run(["taskkill", "/T", "/F", "/PID", str(process.pid)], capture_output=True)
        script.unlink(missing_ok=True)


@windows_only
@pytest.mark.skipif(not shutil.which("node"), reason="needs Node.js")
def test_a_node_tree_that_already_runs_is_limited_too():
    """npx starts HyperFrames, which starts Chrome: Node.js puts what it starts in a job of its own, which Windows doesn't let into ours."""
    burn = "const end=Date.now()+15000;(function go(){const t=Date.now()+40;while(Date.now()<t);if(Date.now()<end)setTimeout(go,1)})();"
    middle = f"require('child_process').spawn(process.execPath,['-e',{json.dumps(burn)}],{{stdio:'ignore'}});{burn}"
    top = f"require('child_process').spawn(process.execPath,['-e',{json.dumps(middle)}],{{stdio:'ignore'}});{burn}"
    late = f"setTimeout(()=>require('child_process').spawn(process.execPath,['-e',{json.dumps(burn)}],{{stdio:'ignore'}}),4200);{burn}"
    job, trees = pc_limit.Job(), []
    job.limit(5)
    try:
        trees = [subprocess.Popen(["node", "-e", script]) for script in (top, top, late)]
        time.sleep(1)
        counts = [job.add(tree.pid) for tree in trees]
        job.basic()
        assert [sum(count[:2]) for count in counts[:2]] == [3, 3] and all(count[2] == 0 for count in counts), counts
        assert counts[1][1] > 0, "some of them could only be kept on the cores"
        family = [pid for tree in trees for pid in job.family(tree.pid)]
        # One core of the processor is the least there is.
        most = max(0.05, 1 / os.cpu_count())
        limited = share(family, 2)
        assert limited < most * 1.4, f"the programs used {limited:.0%} of the processor"
        time.sleep(1.8)
        job.renew()
        family = [pid for tree in trees for pid in job.family(tree.pid)]
        assert len(family) == 8, "a program that started later"
        # A launcher that is gone before the next look leaves its child with the cores it inherited.
        orphan = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(20)"])
        trees.append(orphan)
        few = pc_limit.share_of_cores(5)
        handle = job.api.OpenProcess(0x1200, False, orphan.pid)
        assert job.api.SetProcessAffinityMask(handle, few)
        job.api.CloseHandle(handle)
        limited = share(family, 1)
        assert limited < most * 1.4, f"with a later one they used {limited:.0%}"
        job.free()

        assert {job.cores(pid) for pid in [*family, orphan.pid]} == {job.cores(os.getpid())}, "every program has all cores back"
    finally:
        for tree in trees:
            subprocess.run(["taskkill", "/T", "/F", "/PID", str(tree.pid)], capture_output=True)
