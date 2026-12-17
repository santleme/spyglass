"""Persist the Triton kernel cache across cold discover containers.

Measured 2026-12-15 (Colab T4, SAMTok fp16 batch 8, fresh process):
the first generate() in a new VM took 139-159 s and an identical
second one 15-18 s. Deleting ~/.triton (54 MB) plus the CUDA/torch
caches brought 142 s back on the same VM; transplanting only a
populated TRITON_CACHE_DIR into a fresh session dropped the first
generate from 145.3 s to 21.9 s. Geometry, library versions and the
CUDA cache were refuted as causes. Production pays the same cost on
every cold discover container: first_caption_batch_seconds measured
136.9 s and 147.3 s in the two validated runs.

Design: seed-copy, never a shared writable cache dir. Concurrent
compilation into one shared TRITON_CACHE_DIR on a network filesystem
crashes in Triton's cache put/read-back (triton-lang/triton#11512,
checked 2026-12-15; the issue's workarounds are pre-warming with a
single process or giving each process its own cache dir), and Modal
Volumes document last-write-wins with possible data loss for
concurrent modification of the same file, with no distributed locking
(Modal Volumes guide, checked 2026-12-15). So each container copies
the persisted cache from the weights volume to a local directory at
enter and compiles there, exactly like today; after the first job
that actually inferred, it publishes back only files the volume does
not already have, staged under a per-container directory, then
commits. No two containers ever write the same volume file during
generation. Publication creates each target with O_CREAT|O_EXCL and
streams the staged bytes in, so a racing publisher that loses gets
FileExistsError and keeps the winner's entry: no exists()-then-replace
window in which an existing entry can be overwritten, on any
filesystem that honours O_EXCL creation (POSIX local and, per Modal's
documentation, Volume filesystems; the isolated validation exercises
two concurrent writers and a later reader to confirm on the real
Volume). A publisher killed mid-stream can leave a truncated entry;
that is the declared residual, and it is why seeding validates
nothing but Triton itself recompiles or errors on a bad entry —
the validation also seeds a deliberately corrupted entry to observe
that behaviour before this is trusted.

The cache is an optimisation, never a dependency: any failure to
seed, publish or commit logs and falls back to today's per-container
behaviour. Kill switch: SPYGLASS_TRITON_CACHE=0 baked at deploy time
(see deploy.yml) restores the previous behaviour in one deploy.

Discover only for now: that is where the experimental proof is. The
SAM 3 runner keeps its per-container cache until separately measured.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import time
import uuid

CACHE_ROOT = "/weights/triton-cache"
LOCAL_ROOT = "/tmp/spyglass-triton-cache"
ENV_FLAG = "SPYGLASS_TRITON_CACHE"


def _slug(value) -> str:
    return re.sub(r"[^A-Za-z0-9._-]+", "-", str(value)).strip("-") or "unknown"


def cache_dir(app, gpu, torch_version, triton_version, root=CACHE_ROOT):
    """Version-namespaced persisted directory for one app/GPU/stack."""
    return (f"{root}/{_slug(app)}-{_slug(gpu)}"
            f"-torch{_slug(torch_version)}-triton{_slug(triton_version)}")


def _installed_version(name):
    try:
        from importlib.metadata import version

        return version(name)
    except Exception:
        return "unknown"


def _copy_parallel(files, local_dir, workers=32):
    from concurrent.futures import ThreadPoolExecutor

    def copy_one(item):
        rel, path = item
        target = os.path.join(local_dir, rel)
        os.makedirs(os.path.dirname(target), exist_ok=True)
        shutil.copy2(path, target)

    with ThreadPoolExecutor(max_workers=workers) as pool:
        list(pool.map(copy_one, files.items()))


def _tree_files(root):
    found = {}
    for dirpath, _dirnames, filenames in os.walk(root):
        for name in filenames:
            path = os.path.join(dirpath, name)
            found[os.path.relpath(path, root)] = path
    return found


class CacheSession:
    """One container's local cache plus where it seeds from/publishes to."""

    def __init__(self, local_dir, volume_dir, seed_seconds, seeded_files):
        self.local_dir = local_dir
        self.volume_dir = volume_dir
        self.seed_seconds = seed_seconds
        self.seeded_files = seeded_files


def configure(app, gpu, env=None, root=CACHE_ROOT, local_root=LOCAL_ROOT,
              torch_version=None, triton_version=None, log=print):
    """Seed a local Triton cache from the volume; return session or None.

    Must run before the first model call compiles kernels. With the
    kill switch off, or on any failure (volume absent, unreadable,
    copy error), the environment is left untouched, Triton keeps its
    default per-container directory, and the job proceeds exactly as
    before this optimisation existed.
    """
    env = os.environ if env is None else env
    if env.get(ENV_FLAG) == "0":
        return None
    try:
        if not os.path.isdir(root):
            # Bootstrap: the volume is mounted but triton-cache/ was
            # never created (exactly the first run after deploy).
            # Create it and seed empty. Only a missing parent means
            # the volume itself is absent, which falls back.
            parent = os.path.dirname(os.path.abspath(root))
            if not os.path.isdir(parent):
                raise OSError(f"cache volume root unavailable: {root}")
            os.makedirs(root, exist_ok=True)
        volume_dir = cache_dir(
            app, gpu,
            _installed_version("torch") if torch_version is None else torch_version,
            _installed_version("triton") if triton_version is None else triton_version,
            root=root)
        local_dir = os.path.join(local_root, os.path.basename(volume_dir))
        started = time.monotonic()
        seeded = 0
        if os.path.isdir(volume_dir):
            # Parallel copy: the persisted cache is ~568 small files
            # and a serial copytree off a v1 Volume measured 111.9 s
            # in the isolated Modal validation (2026-12-15), eating
            # the compilation saving it exists to deliver.
            files = _tree_files(volume_dir)
            _copy_parallel(files, local_dir)
            seeded = len(files)
        else:
            os.makedirs(local_dir, exist_ok=True)
        seed_seconds = round(time.monotonic() - started, 3)
    except Exception as error:  # optimisation must never block startup
        log(f"triton cache seed failed, using local cache: {error!r}")
        return None
    env["TRITON_CACHE_DIR"] = local_dir
    log(json.dumps({"event": "triton_cache_seeded", "files": seeded,
                    "seed_seconds": seed_seconds, "volume_dir": volume_dir}))
    return CacheSession(local_dir, volume_dir, seed_seconds, seeded)


class CacheCommitter:
    """Publish newly compiled kernels once, after the first model call.

    Publishes only files missing from the volume directory (staged
    per container, moved into place, never overwriting), then commits
    the volume. Runs as the runner's finalize step — after the dataset
    upload, before the finish stamp and done callback — once per
    container, only when a model call actually started. Durations are
    logged structured so persistence cost is measured in production,
    including for new geometries. Any failure logs and retries after
    the next job; it never fails the job that compiled the kernels.
    """

    def __init__(self, volume, first_use, session, log=print):
        self._volume = volume
        self._first_use = first_use
        self._session = session
        self._log = log
        self._done = False

    def maybe_commit(self) -> bool:
        if (self._session is None or self._done
                or not getattr(self._first_use, "attempted", False)):
            return False
        started = time.monotonic()
        try:
            published = self._publish_missing()
            commit_started = time.monotonic()
            self._volume.commit()
            commit_seconds = round(time.monotonic() - commit_started, 3)
        except Exception as error:  # persistence must not fail a job
            self._log(f"triton cache publish failed, will retry: {error!r}")
            return False
        self._done = True
        self._log(json.dumps({
            "event": "triton_cache_published", "files": published,
            "seed_seconds": self._session.seed_seconds,
            "publish_seconds": round(commit_started - started, 3),
            "commit_seconds": commit_seconds}))
        return True

    def _publish_missing(self) -> int:
        local = _tree_files(self._session.local_dir)
        existing = (_tree_files(self._session.volume_dir)
                    if os.path.isdir(self._session.volume_dir) else {})
        missing = {rel: path for rel, path in local.items()
                   if rel not in existing}
        if not missing:
            return 0
        staging = f"{self._session.volume_dir}.staging-{uuid.uuid4().hex[:12]}"
        try:
            for rel, path in missing.items():
                staged = os.path.join(staging, rel)
                os.makedirs(os.path.dirname(staged), exist_ok=True)
                shutil.copy2(path, staged)
            published = 0
            for rel in missing:
                target = os.path.join(self._session.volume_dir, rel)
                os.makedirs(os.path.dirname(target), exist_ok=True)
                try:
                    # O_EXCL: creation itself is the test, so a racing
                    # publisher cannot be overwritten in an
                    # exists()-then-replace window.
                    fd = os.open(target, os.O_CREAT | os.O_EXCL | os.O_WRONLY)
                except FileExistsError:
                    continue  # another container published it first
                with os.fdopen(fd, "wb") as out, \
                        open(os.path.join(staging, rel), "rb") as staged_file:
                    shutil.copyfileobj(staged_file, out)
                published += 1
            return published
        finally:
            shutil.rmtree(staging, ignore_errors=True)
