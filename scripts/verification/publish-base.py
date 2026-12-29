"""Publish into an existing ticket directory on Linux without replacing any entry."""
import ctypes
import errno
import hashlib
import json
import os
import stat
import subprocess
import sys
import tempfile

repository, base, workspace = sys.argv[1:]
flags = os.O_DIRECTORY | os.O_NOFOLLOW | os.O_RDONLY
ticket = os.open(workspace, flags)
destination = (".axiom-base-" + base).encode()


def manifest(directory):
    result = {}
    for name in sorted(os.listdir(directory)):
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
        try:
            info = os.fstat(fd)
            if stat.S_ISDIR(info.st_mode):
                result[name] = manifest(fd)
            elif stat.S_ISREG(info.st_mode) and info.st_nlink == 1:
                with os.fdopen(fd, "rb", closefd=False) as stream:
                    digest = hashlib.sha256()
                    for chunk in iter(lambda: stream.read(65536), b""):
                        digest.update(chunk)
                    result[name] = [info.st_mode & 0o111, digest.hexdigest()]
            else:
                raise ValueError("unsupported source entry")
        finally:
            os.close(fd)
    return result


# The parent is trusted, the ticket and any previous publication are writable by agents.
with tempfile.TemporaryDirectory(dir=os.path.dirname(workspace)) as stage:
    source = os.path.join(stage, "source")
    os.mkdir(source)
    env = dict(os.environ, GIT_WORK_TREE=source, GIT_INDEX_FILE=os.path.join(stage, "index"))
    git = ["git", "-C", repository]
    subprocess.run(git + ["read-tree", base], env=env, check=True)
    subprocess.run(git + ["checkout-index", "--all", "--prefix=" + source + "/"], env=env, check=True)
    source_fd = os.open(source, flags)
    try:
        expected = manifest(source_fd)
    finally:
        os.close(source_fd)
    with open(os.path.join(stage, "manifest.json"), "w+") as trusted:
        json.dump(expected, trusted)
        trusted.seek(0)
        # renameat2(AT_FDCWD, ..., RENAME_NOREPLACE)
        if ctypes.CDLL(None, use_errno=True).renameat2(-100, os.fsencode(source), ticket, destination, 1):
            error = ctypes.get_errno()
            if error != errno.EEXIST:
                raise OSError(error, os.strerror(error))
            existing = os.open(destination, flags, dir_fd=ticket)
            if manifest(existing) != json.load(trusted):
                raise ValueError("published base differs")
