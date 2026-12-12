"""Isolated Windows lifecycle regression. No service, credentials or live ports."""

import ctypes
import shutil
import subprocess
import sys
import time
from pathlib import Path

import pytest


@pytest.mark.skipif(sys.platform != "win32", reason="Windows handle inheritance")
def test_stack_does_not_keep_updater_pipes_open(tmp_path: Path) -> None:
    scripts = Path(__file__).resolve().parents[1] / "scripts"
    shutil.copy(scripts / "launch_job.py", tmp_path)
    source = (scripts / "memory_core_stack.ps1").read_text(encoding="utf-8-sig")
    fixture = tmp_path / "stack fixture.ps1"
    fixture.write_text(
        source[source.index("Set-StrictMode") : source.index("\n$projectRoot =")]
        + r"""
$pythonBasePath = $args[0]
$worker = 'import time,sys,pathlib;print(sys.argv[1],flush=True);' +
    'any(pathlib.Path(sys.argv[2]).exists() or time.sleep(.1) for _ in range(120))'
$child = Start-MemoryCoreChildProcess -FilePath $pythonBasePath -WorkingDirectory $PSScriptRoot `
    -Arguments @('-c',$worker,'two words','release') `
    -RedirectStandardOutput "$PSScriptRoot\child out" -RedirectStandardError "$PSScriptRoot\err"
$child.Id
""",
        encoding="utf-8-sig",
    )
    result = subprocess.run(
        [
            "powershell.exe",
            "-NoProfile",
            "-ExecutionPolicy",
            "Bypass",
            "-File",
            str(fixture),
            sys._base_executable,
        ],
        capture_output=True,
        timeout=7,
        check=True,
    )
    try:
        assert int(result.stdout) > 0
        output = tmp_path / "child out"
        for _ in range(50):
            if output.read_text().strip():
                break
            time.sleep(0.05)
        assert output.read_text().strip() == "two words"
    finally:
        (tmp_path / "release").touch()


@pytest.mark.skipif(sys.platform != "win32", reason="Windows job objects")
def test_stack_rejects_kill_on_close_before_restart(tmp_path: Path) -> None:
    root = Path(__file__).resolve().parents[1]
    scripts = tmp_path / "scripts"
    scripts.mkdir()
    shutil.copy(root / "scripts/launch_job.py", scripts)
    source = (root / "scripts/memory_core_stack.ps1").read_text(encoding="utf-8-sig")
    # Replace local prerequisites and the entire action dispatcher with inert fixtures.
    prefix, rest = source.split("\nAssert-LocalRuntimeFiles\n")
    guard = rest[rest.index("$launchJob = 'NOT_APPLICABLE'") :].split("switch ($Action)")[0]
    stack = scripts / "fixture.ps1"
    stack.write_text(
        prefix + "\n$pythonBasePath = $env:FIXTURE_PYTHON\n" + guard + "\nexit 0\n",
        encoding="utf-8-sig",
    )
    # Assign the fixture host before it starts its descendants. The controller
    # exits first. Closing the last job handle kills all three inherited workers.
    host = """
import os, subprocess, sys
os.environ["FIXTURE_PYTHON"] = sys._base_executable
input()
for _ in range(3):
    worker = subprocess.Popen([sys._base_executable, "-c", "import time; time.sleep(45)"],
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    print(worker.pid, flush=True)
for action in ("Restart", "Start", "RestartCore", "Stop", "Status"):
    result = subprocess.run(["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass",
                             "-File", sys.argv[1], "-Action", action], capture_output=True)
    print(result.returncode, flush=True)
"""
    k = ctypes.WinDLL("kernel32", use_last_error=True)
    k.CreateJobObjectW.restype = k.OpenProcess.restype = ctypes.c_void_p
    job = ctypes.c_void_p(k.CreateJobObjectW(None, None))
    assert job.value
    info = ctypes.create_string_buffer(144)
    ctypes.c_uint32.from_buffer(info, 16).value = 0x2000
    handles = []
    try:
        assert k.SetInformationJobObject(job, 9, info, len(info))
        with subprocess.Popen(
            [sys.executable, "-c", host, str(stack)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            text=True,
        ) as controller:
            assert k.AssignProcessToJobObject(job, ctypes.c_void_p(int(controller._handle)))
            out, _ = controller.communicate("\n", timeout=30)
            assert controller.returncode == 0
        values = [int(value) for value in out.splitlines()]
        assert values[3:] == [73, 73, 73, 0, 0]
        for pid in values[:3]:
            handle = ctypes.c_void_p(k.OpenProcess(0x100000, False, pid))
            assert handle.value and k.WaitForSingleObject(handle, 0) == 258
            handles.append(handle)
    finally:
        k.CloseHandle(job)
        for handle in handles:
            try:
                assert k.WaitForSingleObject(handle, 5000) == 0
            finally:
                k.CloseHandle(handle)
