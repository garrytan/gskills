#!/usr/bin/env python3
"""Offline synthetic cold-restore drill for skills/brain-backup.

Exercises the real sibling skills/archive-data/scripts/archive.mjs and
skills/restore-data/scripts/restore.mjs scripts against encrypted restic
(or an injected CLI shim during offline unit tests), verifies recovery-host
containment and SQLite WAL->DELETE backup behavior, and asserts all Tier A
(backup/restore chain) and Tier B (post-restore verifier) fault controls.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import secrets
import shutil
import sqlite3
import stat
import subprocess
import sys
import tempfile
import traceback
from pathlib import Path
from typing import Any

DOCS_ANCHOR = "skills/brain-backup/SKILL.md#executable-cold-restore-drill"
MIN_FREE_BYTES = (1024 * 1024 * 1024) + (64 * 1024 * 1024)  # 1 GiB + 64 MiB archive.mjs headroom
SAFE_GIT_FLAGS = [
    "-c", "core.hooksPath=/dev/null",
    "-c", "core.fsmonitor=false",
    "-c", "core.sshCommand=/bin/false",
    "-c", "core.symlinks=false",
]
OWNER_CANARY = "owner-canary-7142: quarterly offsite venue is Monterey"
PUBLIC_FACT = "public-fact-1001: office hours are Tuesday at 10:00 UTC"
EXPECTED_SENT_IDS = ["msg-001", "msg-002"]


class DrillError(Exception):
    def __init__(
        self,
        code: str,
        what: str,
        fix: str,
        *,
        exit_code: int = 1,
        side_effects: str = "none",
        retries_safe: int = 0,
        context: dict[str, Any] | None = None,
        trace: str | None = None,
    ) -> None:
        super().__init__(what)
        self.code = code
        self.what = what
        self.fix = fix
        self.exit_code = exit_code
        self.side_effects = side_effects
        self.retries_safe = retries_safe
        self.context = context or {}
        self.trace = trace


class VerifierFailure(Exception):
    def __init__(self, reason: str, detail: str) -> None:
        super().__init__(f"{reason}: {detail}")
        self.reason = reason
        self.detail = detail


def redact_text(value: str, secret_values: list[str]) -> str:
    out = value
    for s in secret_values:
        if s and len(s) >= 4:
            out = out.replace(s, "<REDACTED>")
    out = re.sub(
        r"(?i)(RESTIC_PASSWORD|AWS_SECRET_ACCESS_KEY|B2_ACCOUNT_KEY)=[^\s\"']+",
        r"\1=<REDACTED>",
        out,
    )
    return out


def redact_obj(obj: Any, secret_values: list[str]) -> Any:
    if isinstance(obj, str):
        return redact_text(obj, secret_values)
    if isinstance(obj, list):
        return [redact_obj(v, secret_values) for v in obj]
    if isinstance(obj, dict):
        return {k: redact_obj(v, secret_values) for k, v in obj.items()}
    return obj


def emit_error(
    err: DrillError,
    *,
    temp_dir: str | None = None,
    temp_dir_retained: bool = False,
    secret_values: list[str] | None = None,
) -> None:
    secrets_list = secret_values or []
    payload = {
        "ok": False,
        "code": err.code,
        "what": redact_text(err.what, secrets_list),
        "fix": redact_text(err.fix, secrets_list),
        "docs": DOCS_ANCHOR,
        "recovery": {
            "side_effects": err.side_effects,
            "temp_dir_retained": temp_dir_retained,
            "temp_dir": temp_dir if temp_dir_retained else None,
            "retries_safe": err.retries_safe,
        },
        "context": redact_obj(err.context, secrets_list),
        "trace": redact_text(err.trace, secrets_list) if err.trace else None,
    }
    sys.stderr.write(f"[{err.code}] {payload['what']} — Fix: {payload['fix']}\n")
    sys.stderr.write(json.dumps(payload, separators=(",", ":"), sort_keys=True) + "\n")


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def clean_env(
    *,
    home: Path,
    tmp_dir: Path,
    repo: Path | None = None,
    pw_file: Path | None = None,
    cache_dir: Path | None = None,
    gskills_home: Path | None = None,
) -> dict[str, str]:
    env: dict[str, str] = {
        "PATH": os.environ.get("PATH", "/usr/local/bin:/usr/bin:/bin"),
        "HOME": str(home),
        "TMPDIR": str(tmp_dir),
        "LC_ALL": "C.UTF-8",
        "LANG": "C.UTF-8",
        "GIT_CONFIG_NOSYSTEM": "1",
        "GIT_CONFIG_GLOBAL": "/dev/null",
        "GIT_TERMINAL_PROMPT": "0",
        "GIT_ALLOW_PROTOCOL": "file",
    }
    if repo is not None:
        env["RESTIC_REPOSITORY"] = str(repo)
    if pw_file is not None:
        env["RESTIC_PASSWORD_FILE"] = str(pw_file)
    if cache_dir is not None:
        env["RESTIC_CACHE_DIR"] = str(cache_dir)
    if gskills_home is not None:
        env["GSKILLS_HOME"] = str(gskills_home)
    return env


def run_cmd(
    cmd: list[str],
    *,
    env: dict[str, str],
    cwd: Path | None = None,
    timeout: int = 120,
) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        cmd,
        cwd=str(cwd) if cwd else None,
        env=env,
        text=True,
        capture_output=True,
        timeout=timeout,
        check=False,
    )


def parse_json_stdout(proc: subprocess.CompletedProcess[str]) -> dict[str, Any] | None:
    text = (proc.stdout or "").strip()
    if not text:
        return None
    try:
        parsed = json.loads(text)
        return parsed if isinstance(parsed, dict) else None
    except json.JSONDecodeError:
        for line in reversed(text.splitlines()):
            line = line.strip()
            if not line:
                continue
            try:
                parsed = json.loads(line)
                if isinstance(parsed, dict):
                    return parsed
            except json.JSONDecodeError:
                continue
        return None


def tool_versions(base_env: dict[str, str]) -> dict[str, str]:
    versions: dict[str, str] = {"python3": sys.version.split()[0]}
    for tool, args in [("node", ["node", "--version"]), ("git", ["git", "--version"]), ("restic", ["restic", "version"])]:
        p = run_cmd(args, env=base_env, timeout=15)
        versions[tool] = (p.stdout.strip().splitlines()[0] if p.returncode == 0 and p.stdout.strip() else f"exit={p.returncode}")
    return versions


def check_preflight() -> tuple[Path, Path, dict[str, str]]:
    base_env = {
        "PATH": os.environ.get("PATH", "/usr/local/bin:/usr/bin:/bin"),
        "LC_ALL": "C.UTF-8",
    }
    missing = [b for b in ("restic", "node", "git") if shutil.which(b, path=base_env["PATH"]) is None]
    if missing:
        raise DrillError(
            "BRAIN_BACKUP_DRILL_DEP_MISSING",
            f"Required CLI dependency missing from PATH: {', '.join(missing)}",
            f"Install {', '.join(missing)} (for restic see https://restic.net) and ensure it is on PATH, then rerun drill.py.",
            exit_code=2,
            side_effects="none",
            retries_safe=1,
            context={"missing": missing},
        )

    skills_root = Path(__file__).resolve().parents[2]
    archive_mjs = skills_root / "archive-data" / "scripts" / "archive.mjs"
    restore_mjs = skills_root / "restore-data" / "scripts" / "restore.mjs"
    missing_siblings = [str(p) for p in (archive_mjs, restore_mjs) if not p.is_file()]
    if missing_siblings:
        raise DrillError(
            "BRAIN_BACKUP_DRILL_SIBLING_MISSING",
            f"Required sibling skill script(s) not found: {', '.join(missing_siblings)}",
            "Install the complete self-host set (including archive-data and restore-data alongside brain-backup) and rerun drill.py.",
            exit_code=2,
            side_effects="none",
            retries_safe=1,
            context={"missing_siblings": missing_siblings, "skills_root": str(skills_root)},
        )

    probe_dir = Path(tempfile.gettempdir()).resolve()
    usage = shutil.disk_usage(probe_dir)
    if usage.free < MIN_FREE_BYTES:
        raise DrillError(
            "BRAIN_BACKUP_DRILL_NO_SPACE",
            f"Insufficient free space in {probe_dir}: {usage.free} bytes free, need >= {MIN_FREE_BYTES} bytes",
            "Free disk space or set TMPDIR to a volume with at least 1.1 GiB free, then rerun drill.py.",
            exit_code=2,
            side_effects="none",
            retries_safe=1,
            context={"tmp_dir": str(probe_dir), "free_bytes": usage.free, "required_bytes": MIN_FREE_BYTES},
        )

    return archive_mjs, restore_mjs, tool_versions(base_env)


def scan_symlinks_contained(target_root: Path) -> None:
    canon_root = target_root.resolve()
    for dirpath, dirnames, filenames in os.walk(canon_root, followlinks=False):
        dp = Path(dirpath)
        for name in list(dirnames) + list(filenames):
            entry = dp / name
            st = os.lstat(entry)
            if stat.S_ISLNK(st.st_mode):
                resolved = (entry.parent / os.readlink(entry)).resolve()
                try:
                    resolved.relative_to(canon_root)
                except ValueError as exc:
                    raise VerifierFailure(
                        "SYMLINK_ESCAPE",
                        f"Symlink {entry.relative_to(canon_root)} resolves outside target root",
                    ) from exc


def build_synthetic_brain(orig_home: Path, stage_dir: Path, base_tmp: Path) -> dict[str, Any]:
    orig_home.mkdir(parents=True, mode=0o700)
    stage_dir.mkdir(parents=True, mode=0o700)
    env = clean_env(home=orig_home, tmp_dir=base_tmp)

    ws = orig_home / "workspace"
    ws.mkdir(mode=0o700)
    for git_args in [
        ["git", *SAFE_GIT_FLAGS, "init", "-b", "main"],
        ["git", *SAFE_GIT_FLAGS, "config", "user.name", "Drill Fixture"],
        ["git", *SAFE_GIT_FLAGS, "config", "user.email", "drill@example.test"],
    ]:
        p = run_cmd(git_args, env=env, cwd=ws)
        if p.returncode != 0:
            raise DrillError(
                "BRAIN_BACKUP_DRILL_FIXTURE_FAILED",
                f"Git setup command failed: {' '.join(git_args)}",
                "Verify git works in a clean temp directory and rerun drill.py.",
                context={"stderr": p.stderr[-400:], "exit_code": p.returncode},
            )
    (ws / "README.md").write_text("# Synthetic Agent Workspace\n\nBaseline state.\n", encoding="utf-8")
    (ws / "partial.txt").write_text("line-1\nline-2\nline-3\n", encoding="utf-8")
    (ws / "config.bin").write_bytes(b"CFG\x00\x01\x02baseline")
    p = run_cmd(["git", *SAFE_GIT_FLAGS, "add", "README.md", "partial.txt", "config.bin"], env=env, cwd=ws)
    if p.returncode != 0:
        raise DrillError("BRAIN_BACKUP_DRILL_FIXTURE_FAILED", "git add failed", "Check git configuration.", context={"stderr": p.stderr[-400:]})
    p = run_cmd(["git", *SAFE_GIT_FLAGS, "commit", "-m", "baseline"], env=env, cwd=ws)
    if p.returncode != 0:
        raise DrillError("BRAIN_BACKUP_DRILL_FIXTURE_FAILED", "git commit failed", "Check git configuration.", context={"stderr": p.stderr[-400:]})

    head_proc = run_cmd(["git", *SAFE_GIT_FLAGS, "rev-parse", "HEAD"], env=env, cwd=ws)
    if head_proc.returncode != 0 or not head_proc.stdout.strip():
        raise DrillError("BRAIN_BACKUP_DRILL_FIXTURE_FAILED", "git rev-parse HEAD failed", "Check git commit state.")
    (stage_dir / "workspace.head").write_text(head_proc.stdout.strip() + "\n", encoding="utf-8")

    drafts = ws / "drafts"
    drafts.mkdir(mode=0o700)
    (drafts / "staged-new.txt").write_text("Newly staged draft only in index.\n", encoding="utf-8")
    (ws / "README.md").write_text("# Synthetic Agent Workspace\n\nBaseline state.\nStaged edit line.\n", encoding="utf-8")
    (ws / "partial.txt").write_text("line-1-staged\nline-2\nline-3\n", encoding="utf-8")
    p = run_cmd(["git", *SAFE_GIT_FLAGS, "add", "drafts/staged-new.txt", "README.md", "partial.txt"], env=env, cwd=ws)
    if p.returncode != 0:
        raise DrillError("BRAIN_BACKUP_DRILL_FIXTURE_FAILED", "git add staged fixture failed", "Check git staging.", context={"stderr": p.stderr[-400:]})

    (ws / "partial.txt").write_text("line-1-staged\nline-2\nline-3-unstaged\n", encoding="utf-8")
    (ws / "config.bin").write_bytes(b"CFG\x00\x01\x02patched\xff")
    (drafts / "untracked-note.txt").write_text("Unsaved draft captured out-of-band.\n", encoding="utf-8")

    p = run_cmd(["git", *SAFE_GIT_FLAGS, "bundle", "create", str(stage_dir / "workspace.bundle"), "--all"], env=env, cwd=ws)
    if p.returncode != 0:
        raise DrillError("BRAIN_BACKUP_DRILL_FIXTURE_FAILED", "git bundle create failed", "Check git bundle support.", context={"stderr": p.stderr[-400:]})
    staged_diff = subprocess.run(
        ["git", *SAFE_GIT_FLAGS, "diff", "--binary", "--cached"],
        cwd=str(ws),
        env=env,
        capture_output=True,
        timeout=30,
        check=False,
    )
    if staged_diff.returncode != 0 or not staged_diff.stdout:
        raise DrillError("BRAIN_BACKUP_DRILL_FIXTURE_FAILED", "git diff --binary --cached produced no patch", "Inspect fixture staged changes.")
    (stage_dir / "workspace.staged.patch").write_bytes(staged_diff.stdout)

    unstaged_diff = subprocess.run(
        ["git", *SAFE_GIT_FLAGS, "diff", "--binary"],
        cwd=str(ws),
        env=env,
        capture_output=True,
        timeout=30,
        check=False,
    )
    if unstaged_diff.returncode != 0 or not unstaged_diff.stdout:
        raise DrillError("BRAIN_BACKUP_DRILL_FIXTURE_FAILED", "git diff --binary produced no patch", "Inspect fixture unstaged changes.")
    (stage_dir / "workspace.unstaged.patch").write_bytes(unstaged_diff.stdout)

    untracked_proc = subprocess.run(
        ["git", *SAFE_GIT_FLAGS, "ls-files", "--others", "--exclude-standard", "-z"],
        cwd=str(ws),
        env=env,
        capture_output=True,
        timeout=30,
        check=False,
    )
    if untracked_proc.returncode != 0:
        raise DrillError("BRAIN_BACKUP_DRILL_FIXTURE_FAILED", "git ls-files --others failed", "Inspect fixture untracked files.")
    untracked_rel_paths = [p.decode("utf-8") for p in untracked_proc.stdout.split(b"\x00") if p]
    if "drafts/untracked-note.txt" not in untracked_rel_paths or "drafts/staged-new.txt" in untracked_rel_paths:
        raise DrillError(
            "BRAIN_BACKUP_DRILL_FIXTURE_FAILED",
            f"Unexpected untracked file set: {untracked_rel_paths}",
            "Staged additions must be tracked in index, not untracked.",
        )
    untracked_stage = stage_dir / "untracked"
    untracked_stage.mkdir(mode=0o700)
    for rel in untracked_rel_paths:
        dst_u = untracked_stage / rel
        dst_u.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(ws / rel, dst_u)

    live_db = orig_home / "memory.db"
    src = sqlite3.connect(str(live_db))
    try:
        src.execute("PRAGMA page_size = 4096;")
        src.execute("PRAGMA journal_mode = WAL;")
        src.execute("CREATE TABLE recall_facts (id INTEGER PRIMARY KEY, scope TEXT NOT NULL, body TEXT NOT NULL);")
        src.execute("CREATE TABLE notes (id INTEGER PRIMARY KEY, title TEXT NOT NULL, content TEXT NOT NULL);")
        src.execute("CREATE TABLE delivery_dedup (msg_id TEXT PRIMARY KEY, sent_at TEXT NOT NULL);")
        src.execute("INSERT INTO recall_facts (scope, body) VALUES ('owner', ?)", (OWNER_CANARY,))
        src.execute("INSERT INTO recall_facts (scope, body) VALUES ('public', ?)", (PUBLIC_FACT,))
        for idx in range(1, 28):
            src.execute("INSERT INTO notes (title, content) VALUES (?, ?)", (f"note-{idx:02d}", f"payload-{idx:02d}-" + ("x" * 600)))
        for mid in EXPECTED_SENT_IDS:
            src.execute("INSERT INTO delivery_dedup (msg_id, sent_at) VALUES (?, '2026-12-20T00:00:00Z')", (mid,))
        src.commit()

        staged_db = stage_dir / "memory.db"
        dst = sqlite3.connect(str(staged_db))
        try:
            src.backup(dst)
            mode_row = dst.execute("PRAGMA journal_mode = DELETE;").fetchone()
            if not mode_row or str(mode_row[0]).lower() != "delete":
                raise DrillError("BRAIN_BACKUP_DRILL_SQLITE_MODE", f"Failed to switch staged SQLite DB to DELETE mode: {mode_row}", "Ensure staged SQLite DB is writable during capture.")
            chk = dst.execute("PRAGMA integrity_check;").fetchall()
            if chk != [("ok",)]:
                raise DrillError("BRAIN_BACKUP_DRILL_SQLITE_MODE", f"Staged SQLite integrity check failed: {chk}", "Check SQLite backup state.")
        finally:
            dst.close()
    finally:
        src.close()

    hdr = (stage_dir / "memory.db").read_bytes()[:20]
    if hdr[18:20] != b"\x01\x01":
        raise DrillError(
            "BRAIN_BACKUP_DRILL_SQLITE_MODE",
            f"Staged SQLite header bytes [18:20] are {tuple(hdr[18:20])}, expected (1, 1) DELETE mode",
            "Execute PRAGMA journal_mode=DELETE on the staged backup connection before closing (or use VACUUM INTO).",
        )
    if (stage_dir / "memory.db-wal").exists() or (stage_dir / "memory.db-shm").exists():
        raise DrillError("BRAIN_BACKUP_DRILL_SQLITE_MODE", "Unexpected -wal/-shm sidecar in staged directory", "Close destination after PRAGMA journal_mode=DELETE.")

    live_att_dir = orig_home / "attachments"
    live_att_dir.mkdir(mode=0o700)
    att_bytes = b"SYNTHETIC-ATTACHMENT-BLOB-V1\n" + bytes(range(256)) * 4
    (live_att_dir / "diagram-spec.bin").write_bytes(att_bytes)
    staged_att_dir = stage_dir / "attachments"
    staged_att_dir.mkdir(mode=0o700)
    shutil.copy2(live_att_dir / "diagram-spec.bin", staged_att_dir / "diagram-spec.bin")
    att_sha = sha256_file(staged_att_dir / "diagram-spec.bin")

    live_q_dir = orig_home / "queues"
    live_q_dir.mkdir(mode=0o700)
    live_queue = {"status": "active", "schedules_enabled": True, "pending": [{"id": "pending-99", "channel": "outbound"}]}
    (live_q_dir / "pending.json").write_text(json.dumps(live_queue, indent=2) + "\n", encoding="utf-8")

    staged_q_dir = stage_dir / "queues"
    staged_q_dir.mkdir(mode=0o700)
    held_queue = {
        "status": "held",
        "schedules_enabled": False,
        "hold_reason": "cold-restore-safety",
        "pending": live_queue["pending"],
    }
    (staged_q_dir / "pending.json").write_text(json.dumps(held_queue, indent=2) + "\n", encoding="utf-8")

    if json.loads((live_q_dir / "pending.json").read_text(encoding="utf-8"))["status"] != "active":
        raise DrillError("BRAIN_BACKUP_DRILL_LIVE_MUTATED", "Staging hold transform unexpectedly mutated live queue", "Ensure hold transform writes strictly into stage_dir.")

    bundle_manifest = {
        "schema_version": 1,
        "attachments": [{"path": "attachments/diagram-spec.bin", "sha256": att_sha}],
        "runtime_pins": {"skill": "brain-backup", "skill_version": "1.0.0"},
        "expected_owner_canary": OWNER_CANARY,
        "expected_public_fact": PUBLIC_FACT,
        "expected_sent_ids": EXPECTED_SENT_IDS,
    }
    (stage_dir / "bundle-manifest.json").write_text(json.dumps(bundle_manifest, indent=2) + "\n", encoding="utf-8")
    return bundle_manifest


def verify_recovered_brain(recovered_dir: Path, work_tmp: Path) -> dict[str, Any]:
    scan_symlinks_contained(recovered_dir)

    manifest_path = recovered_dir / "bundle-manifest.json"
    if not manifest_path.is_file():
        raise VerifierFailure("MISSING_MANIFEST", "bundle-manifest.json is missing from recovered tree")
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))

    for item in manifest.get("attachments", []):
        rel = item["path"]
        expected_sha = item["sha256"]
        att_path = recovered_dir / rel
        if not att_path.exists():
            raise VerifierFailure("MISSING_ATTACHMENT_BLOB", f"Attachment blob missing: {rel}")
        if not att_path.is_file() or att_path.is_symlink():
            raise VerifierFailure("INVALID_ATTACHMENT_TYPE", f"Attachment is not a regular file: {rel}")
        actual_sha = sha256_file(att_path)
        if actual_sha != expected_sha:
            raise VerifierFailure("ATTACHMENT_HASH_MISMATCH", f"Attachment SHA-256 mismatch for {rel}")

    q_path = recovered_dir / "queues" / "pending.json"
    if not q_path.is_file():
        raise VerifierFailure("DELIVERY_NOT_HELD", "queues/pending.json missing")
    q_data = json.loads(q_path.read_text(encoding="utf-8"))
    if q_data.get("status") != "held" or q_data.get("schedules_enabled") is not False:
        raise VerifierFailure("DELIVERY_NOT_HELD", f"Outbound delivery/schedules not held: status={q_data.get('status')}, schedules_enabled={q_data.get('schedules_enabled')}")
    if (recovered_dir / "LIVE_CUTOVER_ACTIVE").exists():
        raise VerifierFailure("UNEXPECTED_CUTOVER", "Live cutover sentinel present in restored brain")

    git_scratch = Path(tempfile.mkdtemp(prefix="git-verify-", dir=str(work_tmp))).resolve()
    try:
        git_env = clean_env(home=git_scratch, tmp_dir=work_tmp)
        bundle = recovered_dir / "workspace.bundle"
        if not bundle.is_file():
            raise VerifierFailure("MISSING_GIT_BUNDLE", "workspace.bundle missing")
        verify_repo = git_scratch / "verify-bare.git"
        bi = run_cmd(["git", *SAFE_GIT_FLAGS, "init", "--bare", str(verify_repo)], env=git_env, cwd=git_scratch)
        if bi.returncode != 0:
            raise VerifierFailure("GIT_BUNDLE_INVALID", f"git init --bare failed: {bi.stderr.strip()}")
        bv = run_cmd(["git", "-C", str(verify_repo), *SAFE_GIT_FLAGS, "bundle", "verify", str(bundle)], env=git_env, cwd=git_scratch)
        if bv.returncode != 0:
            raise VerifierFailure("GIT_BUNDLE_INVALID", f"git bundle verify failed: {bv.stderr.strip()}")
        clone_dir = git_scratch / "cloned"
        cl = run_cmd(["git", *SAFE_GIT_FLAGS, "clone", "--no-tags", str(bundle), str(clone_dir)], env=git_env, cwd=git_scratch)
        if cl.returncode != 0:
            raise VerifierFailure("GIT_CLONE_FAILED", f"git clone from bundle failed: {cl.stderr.strip()}")
        head_file = recovered_dir / "workspace.head"
        if not head_file.is_file():
            raise VerifierFailure("GIT_HEAD_MISSING", "workspace.head missing")
        expected_head = head_file.read_text(encoding="utf-8").strip()
        if not re.fullmatch(r"[0-9a-f]{40}", expected_head):
            raise VerifierFailure("GIT_HEAD_INVALID", f"Invalid workspace.head SHA: {expected_head}")
        cloned_head = run_cmd(["git", *SAFE_GIT_FLAGS, "rev-parse", "HEAD"], env=git_env, cwd=clone_dir).stdout.strip()
        if cloned_head != expected_head:
            co = run_cmd(["git", *SAFE_GIT_FLAGS, "checkout", "--detach", expected_head], env=git_env, cwd=clone_dir)
            if co.returncode != 0:
                raise VerifierFailure("GIT_HEAD_MISMATCH", f"Failed to checkout recorded HEAD {expected_head}: {co.stderr.strip()}")
        staged_patch = recovered_dir / "workspace.staged.patch"
        if not staged_patch.is_file() or staged_patch.stat().st_size == 0:
            raise VerifierFailure("GIT_STAGED_PATCH_MISSING", "workspace.staged.patch missing or empty")
        ap_staged = run_cmd(["git", *SAFE_GIT_FLAGS, "apply", "--index", str(staged_patch)], env=git_env, cwd=clone_dir)
        if ap_staged.returncode != 0:
            raise VerifierFailure("GIT_STAGED_PATCH_FAILED", f"git apply --index failed: {ap_staged.stderr.strip()}")
        unstaged_patch = recovered_dir / "workspace.unstaged.patch"
        if not unstaged_patch.is_file() or unstaged_patch.stat().st_size == 0:
            raise VerifierFailure("GIT_UNSTAGED_PATCH_MISSING", "workspace.unstaged.patch missing or empty")
        ap_unstaged = run_cmd(["git", *SAFE_GIT_FLAGS, "apply", str(unstaged_patch)], env=git_env, cwd=clone_dir)
        if ap_unstaged.returncode != 0:
            raise VerifierFailure("GIT_UNSTAGED_PATCH_FAILED", f"git apply failed: {ap_unstaged.stderr.strip()}")
        untracked_root = recovered_dir / "untracked"
        if not untracked_root.is_dir():
            raise VerifierFailure("UNTRACKED_DRAFT_MISSING", "untracked directory missing")
        canon_clone = clone_dir.resolve()
        for dirpath, _dirnames, filenames in os.walk(untracked_root, followlinks=False):
            for fname in filenames:
                src_u = Path(dirpath) / fname
                rel_u = src_u.relative_to(untracked_root)
                dst_u = (clone_dir / rel_u).resolve()
                try:
                    dst_u.relative_to(canon_clone)
                except ValueError as exc:
                    raise VerifierFailure("UNTRACKED_PATH_ESCAPE", f"Untracked path escapes clone root: {rel_u}") from exc
                dst_u.parent.mkdir(parents=True, exist_ok=True)
                shutil.copy2(src_u, dst_u)
        staged_new_p = clone_dir / "drafts" / "staged-new.txt"
        if not staged_new_p.is_file() or staged_new_p.read_text(encoding="utf-8") != "Newly staged draft only in index.\n":
            raise VerifierFailure("GIT_STAGED_NEW_MISSING", "Staged newly added draft missing or altered")
        if run_cmd(["git", *SAFE_GIT_FLAGS, "show", ":drafts/staged-new.txt"], env=git_env, cwd=clone_dir).stdout != "Newly staged draft only in index.\n":
            raise VerifierFailure("GIT_STAGED_INDEX_MISSING", "Staged newly added draft missing from recovered Git index")
        if not (clone_dir / "README.md").is_file() or "Staged edit line." not in (clone_dir / "README.md").read_text(encoding="utf-8"):
            raise VerifierFailure("GIT_STAGED_EDIT_MISSING", "Staged README.md edit missing")
        if "Staged edit line." not in run_cmd(["git", *SAFE_GIT_FLAGS, "show", ":README.md"], env=git_env, cwd=clone_dir).stdout:
            raise VerifierFailure("GIT_STAGED_INDEX_MISSING", "Staged README.md edit missing from recovered Git index")
        if run_cmd(["git", *SAFE_GIT_FLAGS, "show", ":partial.txt"], env=git_env, cwd=clone_dir).stdout != "line-1-staged\nline-2\nline-3\n":
            raise VerifierFailure("GIT_PARTIAL_INDEX_MISMATCH", "Partially-staged file index state mismatch")
        if not (clone_dir / "partial.txt").is_file() or (clone_dir / "partial.txt").read_text(encoding="utf-8") != "line-1-staged\nline-2\nline-3-unstaged\n":
            raise VerifierFailure("GIT_PARTIAL_WORKTREE_MISMATCH", "Partially-staged file working tree state mismatch")
        if not (clone_dir / "config.bin").is_file() or (clone_dir / "config.bin").read_bytes() != b"CFG\x00\x01\x02patched\xff":
            raise VerifierFailure("GIT_BINARY_DELTA_MISSING", "Patched config.bin binary content mismatch")
        untracked_p = clone_dir / "drafts" / "untracked-note.txt"
        if not untracked_p.is_file() or untracked_p.read_text(encoding="utf-8") != "Unsaved draft captured out-of-band.\n":
            raise VerifierFailure("UNTRACKED_DRAFT_MISSING", "Untracked draft content mismatch")
    finally:
        shutil.rmtree(git_scratch, ignore_errors=True)

    db_src = recovered_dir / "memory.db"
    if not db_src.is_file():
        raise VerifierFailure("SQLITE_MISSING", "memory.db missing")
    if (recovered_dir / "memory.db-wal").exists() or (recovered_dir / "memory.db-shm").exists():
        raise VerifierFailure("SQLITE_SIDECARS_PRESENT", "Unexpected -wal/-shm sidecars beside memory.db")

    ro_dir = Path(tempfile.mkdtemp(prefix="sqlite-ro-", dir=str(work_tmp))).resolve()
    ro_db = ro_dir / "memory.db"
    try:
        shutil.copy2(db_src, ro_db)
        os.chmod(ro_db, 0o400)
        os.chmod(ro_dir, 0o500)
        conn: sqlite3.Connection | None = None
        try:
            conn = sqlite3.connect(f"file:{ro_db}?mode=ro", uri=True)
            conn.execute("PRAGMA trusted_schema = OFF;")
            try:
                rows = conn.execute("PRAGMA integrity_check;").fetchall()
            except sqlite3.DatabaseError as exc:
                raise VerifierFailure("SQLITE_CORRUPT_HEADER_OR_DB", f"SQLite DatabaseError: {exc}") from exc
            if rows != [("ok",)]:
                raise VerifierFailure("SQLITE_INTEGRITY_FAILED", f"PRAGMA integrity_check failed: {rows}")

            owner_rows = [r[0] for r in conn.execute("SELECT body FROM recall_facts WHERE scope IN ('owner', 'public')").fetchall()]
            guest_rows = [r[0] for r in conn.execute("SELECT body FROM recall_facts WHERE scope = 'public'").fetchall()]
            expected_canary = manifest["expected_owner_canary"]
            if expected_canary not in owner_rows:
                raise VerifierFailure("STALE_OR_MISSING_RECALL", "Owner recall missing expected canary fact")
            if any(expected_canary in g or "owner-canary" in g for g in guest_rows):
                raise VerifierFailure("PRIVACY_BOUNDARY_LEAK", "Owner private canary leaked into public/guest scope")

            sent_ids = sorted(r[0] for r in conn.execute("SELECT msg_id FROM delivery_dedup").fetchall())
            if sent_ids != sorted(manifest["expected_sent_ids"]):
                raise VerifierFailure("DEDUP_LEDGER_MISMATCH", f"Delivery dedup mismatch: {sent_ids}")
        except sqlite3.DatabaseError as exc:
            raise VerifierFailure("SQLITE_CORRUPT_HEADER_OR_DB", f"SQLite open/query error: {exc}") from exc
        finally:
            if conn is not None:
                conn.close()
    finally:
        os.chmod(ro_dir, 0o700)
        if ro_db.exists():
            os.chmod(ro_db, 0o600)
        shutil.rmtree(ro_dir, ignore_errors=True)

    return {"verified": True, "attachments": len(manifest.get("attachments", [])), "sent_ids": EXPECTED_SENT_IDS, "git_verified": {"staged_new": True, "staged_edit": True, "partially_staged": True, "unstaged_binary": True, "untracked": True}}


def list_restic_pack_files(repo_dir: Path) -> list[Path]:
    data_dir = repo_dir / "data"
    if not data_dir.is_dir():
        return []
    packs: list[Path] = []
    for dirpath, _dirnames, filenames in os.walk(data_dir, followlinks=False):
        dp = Path(dirpath)
        for name in filenames:
            p = dp / name
            if p.is_file() and not p.is_symlink():
                packs.append(p)
    return sorted(packs)


def assert_verifier_rejects(
    control_name: str,
    recovered_src: Path,
    work_tmp: Path,
    expected_reason: str,
    mutator: Any,
) -> dict[str, Any]:
    copy_dir = Path(tempfile.mkdtemp(prefix=f"ctrl-{control_name}-", dir=str(work_tmp))).resolve()
    mutated = copy_dir / "recovered"
    try:
        shutil.copytree(recovered_src, mutated, symlinks=True)
        mutator(mutated)
        try:
            verify_recovered_brain(mutated, work_tmp)
        except VerifierFailure as vf:
            if vf.reason != expected_reason:
                raise DrillError(
                    "BRAIN_BACKUP_DRILL_CONTROL_FAILED",
                    f"Tier B control '{control_name}' failed with wrong reason '{vf.reason}', expected '{expected_reason}'",
                    "Inspect verifier error mapping in scripts/drill.py.",
                    context={"control": control_name, "actual_reason": vf.reason, "expected_reason": expected_reason, "detail": vf.detail},
                )
            return {"control": control_name, "passed": True, "rejected_with": vf.reason}
        raise DrillError(
            "BRAIN_BACKUP_DRILL_CONTROL_FAILED",
            f"Tier B control '{control_name}' unexpectedly passed verification (expected rejection '{expected_reason}')",
            "Ensure verify_recovered_brain rejects this fault condition deterministically.",
            context={"control": control_name, "expected_reason": expected_reason},
        )
    finally:
        shutil.rmtree(copy_dir, ignore_errors=True)


def run_drill(keep_temp: bool) -> dict[str, Any]:
    archive_mjs, restore_mjs, versions = check_preflight()
    td_raw = tempfile.mkdtemp(prefix="brain-backup-drill-")
    root = Path(td_raw).resolve()
    secret_values: list[str] = []
    temp_retained = False

    try:
        sub_tmp = root / "tmp"
        sub_tmp.mkdir(mode=0o700)
        orig_home = root / "orig-home"
        stage_dir = root / "staging"
        archive_stage = root / "archive-stage"
        archive_stage.mkdir(mode=0o700)
        repo_dir = root / "restic-repo"
        orig_gskills = orig_home / ".gskills"
        orig_cache = root / "orig-restic-cache"
        orig_cache.mkdir(mode=0o700)

        pw_value = "drill-" + secrets.token_hex(24)
        secret_values.append(pw_value)
        pw_file = root / "restic-pass.txt"
        pw_file.write_text(pw_value + "\n", encoding="utf-8")
        os.chmod(pw_file, 0o600)

        build_synthetic_brain(orig_home, stage_dir, sub_tmp)

        orig_env = clean_env(
            home=orig_home,
            tmp_dir=sub_tmp,
            repo=repo_dir,
            pw_file=pw_file,
            cache_dir=orig_cache,
            gskills_home=orig_gskills,
        )
        init_proc = run_cmd(["restic", "init"], env=orig_env)
        if init_proc.returncode != 0:
            raise DrillError(
                "BRAIN_BACKUP_DRILL_RESTIC_INIT_FAILED",
                f"restic init failed with exit {init_proc.returncode}",
                "Verify restic binary works offline against a local repository path.",
                context={"versions": versions, "exit_code": init_proc.returncode, "stderr": init_proc.stderr[-500:]},
            )

        arch_proc = run_cmd(
            [
                "node", str(archive_mjs),
                "--id", "brain-snap-v1",
                "--path", str(stage_dir),
                "--title", "Synthetic agent brain backup",
                "--reason", "cold-restore verification drill",
                "--stage-dir", str(archive_stage),
                "--run",
            ],
            env=orig_env,
        )
        arch_json = parse_json_stdout(arch_proc)
        if arch_proc.returncode != 0 or not arch_json or not arch_json.get("ok"):
            raise DrillError(
                "BRAIN_BACKUP_DRILL_ARCHIVE_FAILED",
                f"archive.mjs --run failed (exit {arch_proc.returncode})",
                "Inspect archive-data output and confirm restic and free disk space meet requirements.",
                context={"versions": versions, "exit_code": arch_proc.returncode, "parsed": arch_json, "stderr": arch_proc.stderr[-500:]},
            )
        record = arch_json
        if record.get("id") != "brain-snap-v1" or record.get("verified") is not True or not record.get("snapshot") or not record.get("tree_sha256"):
            raise DrillError(
                "BRAIN_BACKUP_DRILL_ARCHIVE_FAILED",
                "archive.mjs did not return verified=true with normalized id, snapshot, and tree_sha256",
                "Check skills/archive-data/scripts/archive.mjs JSON output contract.",
                context={"parsed": arch_json},
            )

        kit_dir = root / "recovery-kit"
        kit_dir.mkdir(mode=0o700)
        orig_manifest = orig_gskills / "archive" / "manifest.jsonl"
        shutil.copy2(orig_manifest, kit_dir / "manifest.jsonl")
        kit_meta = {
            "restic_repository": str(repo_dir),
            "record_id": record["id"],
            "snapshot": record["snapshot"],
            "tree_sha256": record["tree_sha256"],
        }
        (kit_dir / "kit.json").write_text(json.dumps(kit_meta, indent=2) + "\n", encoding="utf-8")

        shutil.rmtree(stage_dir)
        if stage_dir.exists():
            raise DrillError("BRAIN_BACKUP_DRILL_STAGE_CLEANUP", "Temporary staging directory was not removed after verified kit save", "Ensure staging cleanup removes temp staging copy.")

        shutil.rmtree(orig_home)
        if orig_home.exists():
            raise DrillError("BRAIN_BACKUP_DRILL_HOST_LOSS_SIM", "Original home still exists before cold restore", "Remove original host fixture before cold restore.")

        fresh_home = root / "fresh-home"
        fresh_home.mkdir(mode=0o700)
        fresh_gskills = fresh_home / ".gskills"
        (fresh_gskills / "archive").mkdir(parents=True, mode=0o700)
        shutil.copy2(kit_dir / "manifest.jsonl", fresh_gskills / "archive" / "manifest.jsonl")
        fresh_cache = fresh_home / ".cache" / "restic"
        fresh_cache.mkdir(parents=True, mode=0o700)
        fresh_env = clean_env(
            home=fresh_home,
            tmp_dir=sub_tmp,
            repo=Path(kit_meta["restic_repository"]),
            pw_file=pw_file,
            cache_dir=fresh_cache,
            gskills_home=fresh_gskills,
        )

        restore_parent = fresh_home / "recovered-parent"
        restore_parent.mkdir(mode=0o700)
        rest_proc = run_cmd(
            ["node", str(restore_mjs), "--id", kit_meta["record_id"], "--to", str(restore_parent), "--run"],
            env=fresh_env,
        )
        rest_json = parse_json_stdout(rest_proc)
        if (
            rest_proc.returncode != 0
            or not rest_json
            or not rest_json.get("ok")
            or rest_json.get("status") == "restored-unrecorded"
            or not rest_json.get("restored_to")
        ):
            raise DrillError(
                "BRAIN_BACKUP_DRILL_RESTORE_FAILED",
                f"Cold restore failed (exit {rest_proc.returncode})",
                "Inspect restore-data output and verify recovery kit manifest and restic repository.",
                context={"versions": versions, "exit_code": rest_proc.returncode, "parsed": rest_json, "stderr": rest_proc.stderr[-500:]},
            )
        recovered_dir = Path(str(rest_json["restored_to"])).resolve()
        happy_summary = verify_recovered_brain(recovered_dir, sub_tmp)

        def write_mutated_manifest(dest_gskills: Path, mutator: Any) -> None:
            (dest_gskills / "archive").mkdir(parents=True, mode=0o700)
            lines = []
            for raw_line in (kit_dir / "manifest.jsonl").read_text(encoding="utf-8").splitlines():
                if not raw_line.strip():
                    continue
                obj = json.loads(raw_line)
                if obj.get("id") == kit_meta["record_id"]:
                    mutator(obj)
                lines.append(json.dumps(obj))
            (dest_gskills / "archive" / "manifest.jsonl").write_text("\n".join(lines) + "\n", encoding="utf-8")

        tier_a: list[dict[str, Any]] = []

        # A1: Wrong snapshot hex in manifest
        a1_gskills = root / "ctrl-a1-gskills"
        write_mutated_manifest(a1_gskills, lambda o: o.__setitem__("snapshot", "0" * 64))
        a1_parent = fresh_home / "ctrl-a1-parent"
        a1_parent.mkdir(mode=0o700)
        a1_proc = run_cmd(
            ["node", str(restore_mjs), "--id", kit_meta["record_id"], "--to", str(a1_parent), "--run"],
            env=dict(fresh_env, GSKILLS_HOME=str(a1_gskills)),
        )
        a1_json = parse_json_stdout(a1_proc)
        a1_leftovers = [p.name for p in a1_parent.iterdir()]
        if (
            a1_proc.returncode == 0
            or not a1_json
            or a1_json.get("status") != "failed"
            or not re.search(r"restic restore failed", str(a1_json.get("error", "")))
            or a1_leftovers
        ):
            raise DrillError(
                "BRAIN_BACKUP_DRILL_CONTROL_FAILED",
                "Tier A1 (wrong_snapshot) did not fail cleanly with expected restic restore error and zero leftovers",
                "Verify restore.mjs returns status='failed' with /^restic restore failed/ and cleans staging.",
                context={"exit_code": a1_proc.returncode, "parsed": a1_json, "leftovers": a1_leftovers},
            )
        tier_a.append({"control": "wrong_snapshot", "passed": True, "status": a1_json.get("status")})

        # A2: Refuse 'latest' snapshot substitution (pre-restic SAFE_SNAPSHOT rejection)
        a2_gskills = root / "ctrl-a2-gskills"
        write_mutated_manifest(a2_gskills, lambda o: o.__setitem__("snapshot", "latest"))
        a2_parent = fresh_home / "ctrl-a2-parent"
        a2_parent.mkdir(mode=0o700)
        a2_proc = run_cmd(
            ["node", str(restore_mjs), "--id", kit_meta["record_id"], "--to", str(a2_parent), "--run"],
            env=dict(fresh_env, GSKILLS_HOME=str(a2_gskills)),
        )
        a2_json = parse_json_stdout(a2_proc)
        a2_leftovers = [p.name for p in a2_parent.iterdir()]
        if (
            a2_proc.returncode == 0
            or not a2_json
            or a2_json.get("status") != "failed"
            or "invalid restic snapshot id" not in str(a2_json.get("error", "")).lower()
            or a2_leftovers
        ):
            raise DrillError(
                "BRAIN_BACKUP_DRILL_CONTROL_FAILED",
                "Tier A2 (refuse_latest) did not reject snapshot='latest' before invoking restic",
                "Verify restore.mjs SAFE_SNAPSHOT rejects 'latest' before invoking restic.",
                context={"exit_code": a2_proc.returncode, "parsed": a2_json, "leftovers": a2_leftovers},
            )
        tier_a.append({"control": "refuse_latest", "passed": True, "error": a2_json.get("error")})

        # A3: Tampered tree_sha256 in manifest (verifies checksum rejection + cleans up retained .restore-* staging)
        a3_gskills = root / "ctrl-a3-gskills"
        write_mutated_manifest(
            a3_gskills,
            lambda o: o.__setitem__("tree_sha256", ("0" if str(o["tree_sha256"])[0] != "0" else "1") + str(o["tree_sha256"])[1:]),
        )
        a3_parent = fresh_home / "ctrl-a3-parent"
        a3_parent.mkdir(mode=0o700)
        a3_proc = run_cmd(
            ["node", str(restore_mjs), "--id", kit_meta["record_id"], "--to", str(a3_parent), "--run"],
            env=dict(fresh_env, GSKILLS_HOME=str(a3_gskills)),
        )
        a3_json = parse_json_stdout(a3_proc)
        published_a3 = a3_parent / stage_dir.name
        for leftover in a3_parent.iterdir():
            if leftover.name.startswith(".restore-"):
                shutil.rmtree(leftover, ignore_errors=True)
        a3_err_text = str((a3_json or {}).get("error", "")).lower()
        if (
            a3_proc.returncode == 0
            or not a3_json
            or a3_json.get("status") != "failed"
            or "tree digest" not in a3_err_text
            or published_a3.exists()
        ):
            raise DrillError(
                "BRAIN_BACKUP_DRILL_CONTROL_FAILED",
                "Tier A3 (tampered_tree_sha256) did not fail on tree digest verification",
                "Verify restore.mjs refuses publishing when tree_sha256 disagrees with manifest.",
                context={"exit_code": a3_proc.returncode, "parsed": a3_json, "published_exists": published_a3.exists()},
            )
        tier_a.append({"control": "tampered_tree_sha256", "passed": True, "status": a3_json.get("status")})

        # A4: Missing restic pack (F2: recursive data/<2-hex>/<64-hex> walk + fresh empty RESTIC_CACHE_DIR!)
        packs = list_restic_pack_files(repo_dir)
        if not packs:
            raise DrillError(
                "BRAIN_BACKUP_DRILL_CONTROL_FAILED",
                "Tier A4 (missing_restic_pack) found zero regular pack files under $RESTIC_REPOSITORY/data",
                "Ensure restic repository (or test shim) stores pack files under data/<2-hex>/<64-hex>.",
                context={"repo_dir": str(repo_dir)},
            )
        pack_hold = root / "ctrl-a4-pack-hold"
        pack_hold.mkdir(mode=0o700)
        moved_packs: list[tuple[Path, Path]] = []
        a4_cache = root / "ctrl-a4-fresh-cache"
        a4_cache.mkdir(mode=0o700)
        a4_parent = fresh_home / "ctrl-a4-parent"
        a4_parent.mkdir(mode=0o700)
        try:
            for idx, p in enumerate(packs):
                dst_hold = pack_hold / f"{idx:04d}-{p.name}"
                shutil.move(str(p), str(dst_hold))
                moved_packs.append((p, dst_hold))
            shutil.rmtree(fresh_cache, ignore_errors=True)
            fresh_cache.mkdir(parents=True, mode=0o700)
            a4_env = dict(fresh_env, RESTIC_CACHE_DIR=str(a4_cache))
            a4_proc = run_cmd(
                ["node", str(restore_mjs), "--id", kit_meta["record_id"], "--to", str(a4_parent), "--run"],
                env=a4_env,
            )
            a4_json = parse_json_stdout(a4_proc)
            published_a4 = a4_parent / stage_dir.name
            if (
                a4_proc.returncode == 0
                or not a4_json
                or a4_json.get("status") != "failed"
                or not re.search(r"restic restore failed", str(a4_json.get("error", "")))
                or published_a4.exists()
            ):
                raise DrillError(
                    "BRAIN_BACKUP_DRILL_CONTROL_FAILED",
                    "Tier A4 (missing_restic_pack) did not fail with restic restore error when pack files were removed",
                    "Ensure Control 4 runs with cleared cache and moved data/<2-hex>/<64-hex> pack files.",
                    context={"exit_code": a4_proc.returncode, "parsed": a4_json, "published_exists": published_a4.exists(), "packs_moved": len(moved_packs)},
                )
        finally:
            for orig_p, hold_p in reversed(moved_packs):
                if hold_p.exists():
                    orig_p.parent.mkdir(parents=True, exist_ok=True)
                    shutil.move(str(hold_p), str(orig_p))
            for leftover in a4_parent.iterdir():
                if leftover.name.startswith(".restore-"):
                    shutil.rmtree(leftover, ignore_errors=True)
        tier_a.append({"control": "missing_restic_pack", "passed": True, "packs_tested": len(moved_packs), "status": a4_json.get("status")})

        # A5: Occupied restore target refused cleanly
        a5_proc = run_cmd(
            ["node", str(restore_mjs), "--id", kit_meta["record_id"], "--to", str(restore_parent), "--run"],
            env=fresh_env,
        )
        a5_json = parse_json_stdout(a5_proc)
        if a5_proc.returncode == 0 or not a5_json or a5_json.get("status") != "exists":
            raise DrillError(
                "BRAIN_BACKUP_DRILL_CONTROL_FAILED",
                "Tier A5 (occupied_target) did not refuse occupied target with status='exists'",
                "Verify restore.mjs never overwrites an existing target directory.",
                context={"exit_code": a5_proc.returncode, "parsed": a5_json},
            )
        tier_a.append({"control": "occupied_target", "passed": True, "status": a5_json.get("status")})

        tier_b: list[dict[str, Any]] = []

        tier_b.append(
            assert_verifier_rejects(
                "missing_attachment_blob",
                recovered_dir,
                sub_tmp,
                "MISSING_ATTACHMENT_BLOB",
                lambda d: (d / "attachments" / "diagram-spec.bin").unlink(),
            )
        )

        def tamper_delivery(d: Path) -> None:
            qp = d / "queues" / "pending.json"
            q = json.loads(qp.read_text(encoding="utf-8"))
            q["status"] = "active"
            q["schedules_enabled"] = True
            qp.write_text(json.dumps(q) + "\n", encoding="utf-8")

        tier_b.append(assert_verifier_rejects("delivery_hold_tamper", recovered_dir, sub_tmp, "DELIVERY_NOT_HELD", tamper_delivery))

        def tamper_attachment(d: Path) -> None:
            ap = d / "attachments" / "diagram-spec.bin"
            raw = bytearray(ap.read_bytes())
            raw[0] ^= 0xFF
            ap.write_bytes(bytes(raw))

        tier_b.append(assert_verifier_rejects("attachment_hash_tamper", recovered_dir, sub_tmp, "ATTACHMENT_HASH_MISMATCH", tamper_attachment))

        def tamper_privacy(d: Path) -> None:
            c = sqlite3.connect(str(d / "memory.db"))
            try:
                c.execute("UPDATE recall_facts SET scope = 'public' WHERE scope = 'owner'")
                c.commit()
            finally:
                c.close()

        tier_b.append(assert_verifier_rejects("privacy_owner_to_guest_leak", recovered_dir, sub_tmp, "PRIVACY_BOUNDARY_LEAK", tamper_privacy))

        def tamper_recall(d: Path) -> None:
            c = sqlite3.connect(str(d / "memory.db"))
            try:
                c.execute("UPDATE recall_facts SET body = 'stale-old-fact' WHERE scope = 'owner'")
                c.commit()
            finally:
                c.close()

        tier_b.append(assert_verifier_rejects("stale_recall_tamper", recovered_dir, sub_tmp, "STALE_OR_MISSING_RECALL", tamper_recall))

        def tamper_sqlite_btree(d: Path) -> None:
            dbp = d / "memory.db"
            raw = bytearray(dbp.read_bytes())
            page_size = int.from_bytes(raw[16:18], "big")
            if page_size == 1:
                page_size = 65536
            if len(raw) < page_size * 2:
                raise DrillError("BRAIN_BACKUP_DRILL_FIXTURE_FAILED", f"Synthetic SQLite DB too small ({len(raw)} B) for page-2 corruption", "Insert more fixture rows.")
            raw[page_size + 1] ^= 0xFF
            raw[page_size + 2] ^= 0xFF
            dbp.write_bytes(bytes(raw))

        tier_b.append(assert_verifier_rejects("sqlite_btree_corruption", recovered_dir, sub_tmp, "SQLITE_INTEGRITY_FAILED", tamper_sqlite_btree))

        def tamper_sqlite_header(d: Path) -> None:
            dbp = d / "memory.db"
            raw = bytearray(dbp.read_bytes())
            raw[0:16] = b"CORRUPTED_HEADER"
            dbp.write_bytes(bytes(raw))

        tier_b.append(assert_verifier_rejects("sqlite_header_corruption", recovered_dir, sub_tmp, "SQLITE_CORRUPT_HEADER_OR_DB", tamper_sqlite_header))

        def tamper_symlink_escape(d: Path) -> None:
            (d / "escape-link").symlink_to("/etc/hosts")

        tier_b.append(assert_verifier_rejects("symlink_escape", recovered_dir, sub_tmp, "SYMLINK_ESCAPE", tamper_symlink_escape))

        result = {
            "ok": True,
            "skill": "brain-backup",
            "versions": versions,
            "snapshot": kit_meta["snapshot"],
            "record_id": kit_meta["record_id"],
            "sqlite_mode_verified": "DELETE (1, 1) read-only 0o500",
            "happy_path": happy_summary,
            "tier_a_controls": tier_a,
            "tier_b_controls": tier_b,
            "temp_dir": str(root) if keep_temp else None,
        }
        return result

    except DrillError as err:
        if keep_temp:
            temp_retained = True
        else:
            shutil.rmtree(root, ignore_errors=True)
        emit_error(err, temp_dir=str(root), temp_dir_retained=temp_retained, secret_values=secret_values)
        raise SystemExit(err.exit_code)
    except Exception as exc:
        if keep_temp:
            temp_retained = True
        else:
            shutil.rmtree(root, ignore_errors=True)
        wrapped = DrillError(
            "BRAIN_BACKUP_DRILL_INTERNAL",
            f"Unexpected drill error: {type(exc).__name__}: {exc}",
            "Inspect the trace and rerun with --keep-temp to inspect intermediate state.",
            exit_code=1,
            side_effects="temp_only",
            retries_safe=1,
            context={"versions": versions},
            trace=traceback.format_exc(limit=8),
        )
        emit_error(wrapped, temp_dir=str(root), temp_dir_retained=temp_retained, secret_values=secret_values)
        raise SystemExit(1)
    finally:
        if not keep_temp and root.exists():
            shutil.rmtree(root, ignore_errors=True)


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(
        prog="drill.py",
        description="Run the offline synthetic cold-restore drill for skills/brain-backup.",
        add_help=True,
    )
    parser.add_argument(
        "--keep-temp",
        action="store_true",
        help="Retain the temporary drill workspace after completion for manual inspection.",
    )
    parser.add_argument(
        "--json",
        action="store_true",
        help="Emit JSON output on stdout (enabled by default).",
    )
    try:
        return parser.parse_args(argv)
    except SystemExit as exc:
        if exc.code == 0:
            raise
        err = DrillError(
            "BRAIN_BACKUP_DRILL_USAGE",
            f"Invalid command-line arguments: {' '.join(argv)}",
            "Run 'python3 skills/brain-backup/scripts/drill.py --help' to see supported options.",
            exit_code=2,
            side_effects="none",
            retries_safe=1,
            context={"argv": argv},
        )
        emit_error(err)
        raise SystemExit(2)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(sys.argv[1:] if argv is None else argv)
    try:
        result = run_drill(keep_temp=args.keep_temp)
    except DrillError as err:
        emit_error(err)
        return err.exit_code
    sys.stdout.write(json.dumps(result, indent=2, sort_keys=True) + "\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
