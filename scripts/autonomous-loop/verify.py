"""Trusted duration-cli-v2 verifier. Run outside the candidate containers."""

import hashlib
import json
import os
from pathlib import Path
from select import select
import subprocess
import sys
import tempfile
import time
import uuid


IMAGE = "node:24.22.1-bookworm"
CASES = [
    (["0"], 0, "0\n"),
    (["45"], 0, "45\n"),
    (["86400"], 0, "86400\n"),
    (["86400s"], 0, "86400\n"),
    (["86401"], 2, ""),
    (["90s"], 0, "90\n"),
    (["7m"], 0, "420\n"),
    (["24h"], 0, "86400\n"),
    (["1440m"], 0, "86400\n"),
    (["25h"], 2, ""),
    (["1441m"], 2, ""),
    (["999999999999999999999999999m"], 2, ""),
    ([""], 2, ""),
    (["+1"], 2, ""),
    (["-1s"], 2, ""),
    ([" 1"], 2, ""),
    (["2ms"], 2, ""),
    (["3x"], 2, ""),
    ([], 2, ""),
]


def isolated(args, mounts):
    name = "loop-check-" + uuid.uuid4().hex
    argv = ["docker", "run", "--rm", "--name", name, "--network", "none", "--read-only",
            "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--user", "65534:65534",
            "--pids-limit", "32", "--memory", "256m", "--cpus", "1", "--log-driver", "none",
            "--tmpfs", "/tmp:rw,noexec,nosuid,nodev,mode=1777"]
    for source, destination, writable in mounts:
        argv += ["--mount", f"type=bind,source={source},target={destination}" + ("" if writable else ",readonly")]
    argv += [IMAGE, *args]
    with subprocess.Popen(argv, stdout=subprocess.PIPE, stderr=subprocess.STDOUT) as process:
        try:
            end = time.monotonic() + 15
            output = bytearray()
            while select([process.stdout], [], [], max(0, end - time.monotonic()))[0]:
                if time.monotonic() >= end:
                    break
                chunk = os.read(process.stdout.fileno(), 4096)
                if not chunk:
                    return process.wait(timeout=max(0.01, end - time.monotonic())), output.decode("utf-8", errors="replace")
                output.extend(chunk)
                if len(output) > 16384:
                    return 125, "candidate output exceeded verifier limit"
            return 124, "candidate timed out in verifier"
        finally:
            if process.poll() is None:
                subprocess.run(["docker", "rm", "-f", name], capture_output=True, timeout=10)
                process.kill()


def verify(source, cases=CASES):
    data = source.read_bytes()
    report = {"policy": "duration-cli-v2", "sourceSha256": hashlib.sha256(data).hexdigest()}
    with tempfile.TemporaryDirectory(prefix="loop-check-") as directory:
        root = Path(directory)
        root.chmod(0o755)
        candidate = root / "app.c"
        candidate.write_bytes(data)
        candidate.chmod(0o644)
        build = root / "out"
        build.mkdir()
        os.chown(build, 65534, 65534)
        compile_command = ["/usr/bin/cc", "-std=c17", "-O2", "-Wall", "-Wextra", "-Werror", "-Wpedantic",
                           "-fanalyzer", "-frandom-seed=0", "/candidate/app.c", "-o", "/out/app"]
        identities = []
        for _ in range(2):
            code, output = isolated(compile_command, [(candidate, "/candidate/app.c", False), (build, "/out", True)])
            if code:
                return dict(report, verification="build-failed", exitCode=code, reproduction=compile_command, output=output)
            identities.append(hashlib.sha256((build / "app").read_bytes()).hexdigest())
        report["buildSha256"] = identities
        if identities[0] != identities[1]:
            return dict(report, verification="nonreproducible-build")
        failures = []
        for args, expected_code, expected_stdout in cases:
            code, stdout = isolated(["/executable", *args], [(build / "app", "/executable", False)])
            if (code, stdout) != (expected_code, expected_stdout):
                failures.append({"argv": args, "expected": [expected_code, expected_stdout], "observed": [code, stdout]})
        return dict(report, verification="behavior-mismatch" if failures else "passed",
                    caseCount=len(cases), failures=failures)


if __name__ == "__main__":
    print(json.dumps(verify(Path(sys.argv[1]))))
