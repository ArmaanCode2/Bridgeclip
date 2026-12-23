"""The worker ends with BridgeClip (BUG-033).

Electron keeps the worker's stdin open for the job's life and the operating system closes it when the app
ends in any way, a crash or End task included. The worker then ends itself and its children. These tests run
the worker as a real process, as Electron does, with the pipeline replaced by a stand-in.
"""
import io
import json
import os
import socket
import stat
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from contextlib import redirect_stdout
from unittest.mock import patch

import bridge_runner as bridge

BRIDGE_DIR = os.path.dirname(os.path.abspath(bridge.__file__))
# How the worker ends: os._exit(1), or on POSIX by the SIGKILL it sends its own process group with its children.
ENDED = (1, -9)

# The worker as Electron starts it (serve()), with a stand-in pipeline that starts a long-running child.
DRIVER = r'''
import asyncio, subprocess, sys
sys.path.insert(0, sys.argv[1])
sys.argv = ["bridge_runner.py"]  # as Electron starts it: the config comes on stdin
import bridge_runner as b

async def stand_in(config):
    if config["mode"] == "child_stdin":
        done = subprocess.run([sys.executable, "-c", "import sys; print(len(sys.stdin.buffer.read()))"],
                              capture_output=True, timeout=15)
        b.emit({"type": "probe", "child_read": done.stdout.decode().strip(), "code": done.returncode})
    child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(120)"])
    b.emit({"type": "started", "child": child.pid, "tied": b._tied})
    for _ in range(1200):
        await asyncio.sleep(0.1)
        if config["mode"] == "emit":
            b.emit({"type": "progress"})
    return True

b.validate_config = lambda config: config
b.run = stand_in
sys.exit(b.serve())
'''


# The clip editor's worker the same way (BUG-308), with a stand-in for the export it runs.
EDITOR_DRIVER = r'''
import asyncio, subprocess, sys, types
sys.path.insert(0, sys.argv[1])
import bridge_runner as b

async def run_editor(config, progress=None):
    child = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(120)"])
    b.emit({"type": "started", "child": child.pid, "tied": b._tied})
    await asyncio.sleep(120)

fake = types.ModuleType("clip_engine.services.manual_editor")
fake.run_editor = run_editor
sys.modules[fake.__name__] = fake
import editor_runner
sys.exit(editor_runner.main())
'''


def _alive(pid: int) -> bool:
    if sys.platform == "win32":
        import ctypes
        kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel32.OpenProcess.restype = ctypes.c_void_p
        kernel32.WaitForSingleObject.argtypes = (ctypes.c_void_p, ctypes.c_ulong)
        kernel32.CloseHandle.argtypes = (ctypes.c_void_p,)
        handle = kernel32.OpenProcess(0x00100000, False, pid)  # SYNCHRONIZE
        if not handle:
            return False
        try:
            return kernel32.WaitForSingleObject(handle, 0) != 0  # WAIT_OBJECT_0: it has ended
        finally:
            kernel32.CloseHandle(handle)
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    return True


def _kill(pid: int) -> None:
    if sys.platform == "win32":
        subprocess.run(["taskkill", "/PID", str(pid), "/T", "/F"], capture_output=True)
    else:
        try:
            os.kill(pid, 9)
        except ProcessLookupError:
            pass


def _gone_within(pid: int, seconds: float) -> bool:
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if not _alive(pid):
            return True
        time.sleep(0.1)
    return False


class WorkerEndsWithTheApp(unittest.TestCase):
    def start(self, mode: str, stdin=subprocess.PIPE, driver=DRIVER, request=None):
        self.log = tempfile.TemporaryFile()
        # As main starts it: the engine on an absolute PYTHONPATH (the suite's own may be relative to the repo).
        engine = os.path.abspath(os.path.join(BRIDGE_DIR, "..", "engine"))
        env = {**os.environ, "PYTHONPATH": os.pathsep.join(filter(None, [engine, os.environ.get("PYTHONPATH")]))}
        worker = subprocess.Popen([sys.executable, "-c", driver, BRIDGE_DIR], stdin=stdin,
                                  stdout=subprocess.PIPE, stderr=self.log, cwd=BRIDGE_DIR, env=env,
                                  start_new_session=sys.platform != "win32")  # Electron starts it detached
        self.addCleanup(self.stop, worker)
        # A hung worker fails the test instead of hanging the suite.
        watchdog = threading.Timer(60, worker.kill)
        watchdog.start()
        self.addCleanup(watchdog.cancel)
        if worker.stdin is not None:
            worker.stdin.write(json.dumps(request or {"mode": mode}).encode() + b"\n")
            worker.stdin.flush()
        return worker

    def stop(self, worker):
        for pid in getattr(self, "children", []):
            _kill(pid)
        if worker.poll() is None:
            worker.kill()
            worker.wait(10)
        for stream in (worker.stdin, worker.stdout):
            try:
                if stream is not None:
                    stream.close()
            except OSError:
                pass
        self.log.close()

    def read_message(self, worker) -> dict:
        line = worker.stdout.readline()
        if not line:
            self.log.seek(0)
            self.fail(f"worker ended early: {self.log.read().decode('utf-8', 'replace')[-2000:]}")
        return json.loads(line)

    def started(self, worker) -> int:
        message = self.read_message(worker)
        self.assertEqual(message["type"], "started")
        self.assertTrue(message["tied"])
        self.children = [message["child"]]
        return message["child"]

    def test_closing_stdin_ends_the_worker_and_its_children(self):
        worker = self.start("sleep")
        child = self.started(worker)
        worker.stdin.close()
        self.assertIn(worker.wait(15), ENDED)
        self.assertTrue(_gone_within(child, 15), "the worker's child outlived it")

    def test_the_clip_editors_worker_ends_with_the_app_too(self):
        """BUG-308: an export went on after a crash of BridgeClip, and could save over what was edited after it."""
        worker = self.start("", driver=EDITOR_DRIVER, request={"action": "export", "run": BRIDGE_DIR})
        child = self.started(worker)
        worker.stdin.close()
        self.assertIn(worker.wait(15), ENDED)
        self.assertTrue(_gone_within(child, 15), "the worker's child outlived it")

    def test_a_failed_protocol_write_ends_the_worker(self):
        worker = self.start("emit")
        child = self.started(worker)
        worker.stdout.close()  # The app has stopped reading; stdin is still open.
        self.assertIn(worker.wait(15), ENDED)
        self.assertTrue(_gone_within(child, 15), "the worker's child outlived it")

    def test_children_see_stdin_closed_as_before(self):
        worker = self.start("child_stdin")
        probe = self.read_message(worker)
        self.assertEqual(probe, {"type": "probe", "child_read": "0", "code": 0})
        self.started(worker)
        worker.stdin.close()
        self.assertIn(worker.wait(15), ENDED)


    @unittest.skipIf(sys.platform == "win32", "Electron's stdin is a socket only on macOS and Linux")
    def test_a_socket_stdin_like_electrons_is_watched_too(self):
        """libuv gives the worker one end of a socketpair on macOS and Linux, not a pipe."""
        app_end, worker_end = socket.socketpair()
        self.addCleanup(app_end.close)
        worker = self.start("sleep", stdin=worker_end.fileno())
        worker_end.close()
        app_end.sendall(json.dumps({"mode": "sleep"}).encode() + b"\n")
        child = self.started(worker)
        app_end.close()  # the app has gone
        self.assertIn(worker.wait(15), ENDED)
        self.assertTrue(_gone_within(child, 15), "the worker's child outlived it")


class StdinKinds(unittest.TestCase):
    def test_a_pipe_or_a_socket_is_watched_and_a_file_or_terminal_is_not(self):
        """A pipe on Windows, a socket on macOS and Linux; a redirected file or a terminal never closes like that."""
        self.assertTrue(bridge.stdin_stays_open(stat.S_IFIFO | 0o600))
        self.assertTrue(bridge.stdin_stays_open(stat.S_IFSOCK | 0o600))
        self.assertFalse(bridge.stdin_stays_open(stat.S_IFREG | 0o600))
        self.assertFalse(bridge.stdin_stays_open(stat.S_IFCHR | 0o620))


class InProcess(unittest.TestCase):
    def test_main_reads_one_line_and_ties_nothing_when_called_in_process(self):
        """The bridge suites call main() in this process; tying it would end the test runner."""
        seen = []

        async def stand_in(config):
            seen.append(config)
            return True

        piped = io.TextIOWrapper(io.BytesIO(b'{"mode": "x"}\n{"not": "read"'), encoding="utf-8")
        with patch.object(sys, "argv", ["bridge_runner.py"]), patch.object(sys, "stdin", piped), \
                patch.object(bridge, "validate_config", lambda config: config), patch.object(bridge, "run", stand_in), \
                redirect_stdout(io.StringIO()):
            self.assertEqual(bridge.main(), 0)
        self.assertEqual(seen, [{"mode": "x"}])
        self.assertFalse(bridge._tied)
        self.assertNotIn("app-watch", [thread.name for thread in threading.enumerate()])


if __name__ == "__main__":
    unittest.main()
