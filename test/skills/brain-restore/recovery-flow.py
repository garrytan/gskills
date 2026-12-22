#!/usr/bin/env python3
"""Run the shell commands printed in skills/brain-restore/SKILL.md on a simulated fresh machine.

A synthetic agent is backed up and its machine deleted first. After that, every
restic call and every attempt to schedule, start or send anything is recorded.
Uses the restic on PATH, so it works with the real binary or the test shim.
Prints one JSON object; exits 1 if any scenario breaks a recovery guarantee.
"""

from __future__ import annotations

import hashlib
import importlib.util
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

sys.dont_write_bytecode = True
REPO = Path(__file__).resolve().parents[3]
SKILL_DIR = REPO / "skills" / "brain-restore"
spec = importlib.util.spec_from_file_location("drill", REPO / "skills" / "brain-backup" / "scripts" / "drill.py")
drill = importlib.util.module_from_spec(spec)
spec.loader.exec_module(drill)

RECORD_ID = "brain-snap-lost-host"
FORBIDDEN = ["crontab", "systemctl", "launchctl", "at", "curl", "wget", "ssh", "sendmail", "docker", "claude", "codex"]


def need(ok: bool, what: str) -> None:
    if not ok:
        raise AssertionError(what)


def documented_commands() -> list[str]:
    text = (SKILL_DIR / "SKILL.md").read_text(encoding="utf-8")
    blocks = re.findall(r"^```bash\n(.*?)^```", text, re.M | re.S)
    need(len(blocks) == 2, f"expected the drill and restore blocks, found {len(blocks)}")
    return blocks


def tree_digest(root: Path) -> dict[str, str]:
    return {
        str(p.relative_to(root)): hashlib.sha256(p.read_bytes()).hexdigest()
        for p in sorted(root.rglob("*"))
        if p.is_file() and p.relative_to(root).parts[0] != "locks"
    }


def damage_before_backup(stage: Path, fault: str) -> None:
    if fault == "missing_attachment_blob":
        (stage / "attachments" / "diagram-spec.bin").unlink()
    elif fault == "sqlite_corruption":
        db = stage / "memory.db"
        raw = bytearray(db.read_bytes())
        raw[4097] ^= 0xFF
        raw[4098] ^= 0xFF
        db.write_bytes(bytes(raw))
    elif fault == "queue_not_held":
        q = stage / "queues" / "pending.json"
        q.write_text(json.dumps({**json.loads(q.read_text()), "status": "active", "schedules_enabled": True}))


def scenario(fault: str, blocks: list[str]) -> dict:
    root = Path(tempfile.mkdtemp(prefix="brain-restore-flow-")).resolve()
    try:
        tmp = root / "tmp"
        tmp.mkdir()
        old_home, stage, repo = root / "old-home", root / "stage", root / "owner-repo"
        pw = root / "vault-password"
        pw.write_text("synthetic-vault-password\n")
        pw.chmod(0o600)

        drill.build_synthetic_brain(old_home, stage, tmp)
        damage_before_backup(stage, fault)
        (root / "old-cache").mkdir()
        (root / "archive-stage").mkdir()
        old_env = drill.clean_env(home=old_home, tmp_dir=tmp, repo=repo, pw_file=pw, cache_dir=root / "old-cache", gskills_home=old_home / ".gskills")
        need(drill.run_cmd(["restic", "init"], env=old_env).returncode == 0, "fixture: restic init failed")
        made = drill.run_cmd(
            ["node", str(REPO / "skills/archive-data/scripts/archive.mjs"), "--id", RECORD_ID, "--path", str(stage), "--title", "Synthetic agent", "--reason", "fixture", "--stage-dir", str(root / "archive-stage"), "--run"],
            env=old_env,
        )
        need(made.returncode == 0, "fixture: archive failed: " + made.stdout[-400:] + made.stderr[-400:])
        kit = root / "kit"
        kit.mkdir()
        shutil.copy2(old_home / ".gskills" / "archive" / "manifest.jsonl", kit / "manifest.jsonl")
        shutil.rmtree(stage)
        shutil.rmtree(old_home)

        if fault == "missing_restic_pack":
            for pack in drill.list_restic_pack_files(repo):
                pack.unlink()
        repo_before = tree_digest(repo)

        home, cwd, bin_dir = root / "fresh-home", root / "fresh-cwd", root / "bin"
        for d in (home, cwd, bin_dir):
            d.mkdir(mode=0o700)
        need(not list(home.iterdir()) and not list(cwd.iterdir()), "the fresh machine must start empty")
        calls, side_effects = root / "restic-calls.jsonl", root / "side-effects.log"
        calls.touch()
        side_effects.touch()
        real_restic = shutil.which("restic")
        recorder = bin_dir / "restic"
        recorder.write_text(
            f"#!{sys.executable}\nimport json, os, sys\n"
            f"open({str(calls)!r}, 'a').write(json.dumps({{'repo': os.environ.get('RESTIC_REPOSITORY'), 'argv': sys.argv[1:]}}) + '\\n')\n"
            f"os.execv({real_restic!r}, [{real_restic!r}, *sys.argv[1:]])\n"
        )
        recorder.chmod(0o700)
        for name in FORBIDDEN:
            stub = bin_dir / name
            stub.write_text(f"#!/bin/sh\necho {name} >> {side_effects}\nexit 1\n")
            stub.chmod(0o700)

        manifest = home / ".gskills" / "archive" / "manifest.jsonl"
        manifest.parent.mkdir(parents=True, mode=0o700)
        shutil.copy2(kit / "manifest.jsonl", manifest)
        parent = home / "recovered"
        parent.mkdir(mode=0o700)
        env = drill.clean_env(home=home, tmp_dir=tmp, repo=repo, pw_file=pw, cache_dir=root / "fresh-cache")
        env["PATH"] = f"{bin_dir}{os.pathsep}{env['PATH']}"

        def run_block(block: str) -> subprocess.CompletedProcess:
            script = re.sub(r"(?<![\w/.-])skills/", f"{SKILL_DIR.parent}/", block).replace("<exact-id>", RECORD_ID).replace("<empty-parent-dir>", str(parent))
            need(not re.search(r"<[a-z-]+>", script), "unfilled placeholder in a documented command: " + script)
            return subprocess.run(["bash", "-e", "-c", script], env=env, cwd=cwd, text=True, capture_output=True, timeout=180, check=False)

        if fault == "none":
            checked = run_block(blocks[0])
            need(checked.returncode == 0 and json.loads(checked.stdout)["ok"] is True, "machine check failed: " + checked.stderr[-400:])
        restored = run_block(blocks[1])

        recovered = parent / stage.name
        rejected = None
        if restored.returncode != 0:
            rejected = "RESTORE_REFUSED"
            need(not recovered.exists(), "a refused restore still published files")
        else:
            try:
                drill.verify_recovered_brain(recovered, tmp)
            except drill.VerifierFailure as failure:
                rejected = failure.reason

        owner_calls = [c["argv"][0] for c in map(json.loads, calls.read_text().splitlines()) if c["repo"] == str(repo)]
        need(owner_calls == ["restore"], f"only one restic restore may touch the owner's repository, saw {owner_calls}")
        need(tree_digest(repo) == repo_before, "the owner's repository changed during recovery")
        need(len([line for line in manifest.read_text().splitlines() if json.loads(line).get("snapshot") and json.loads(line).get("archived_at")]) == 1, "recovery recorded a new backup")
        need(side_effects.read_text() == "", "recovery tried to schedule, start or send: " + side_effects.read_text())
        need(not list(cwd.iterdir()), "recovery wrote into the working directory")
        need({p.name for p in home.iterdir()} == {".gskills", "recovered"}, "recovery wrote outside its restore folder: " + str([p.name for p in home.iterdir()]))
        need([p.name for p in (home / ".gskills").rglob("*") if p.is_file()] == ["manifest.jsonl"], "recovery wrote extra gskills state")
        if fault == "none":
            queue = json.loads((recovered / "queues" / "pending.json").read_text())
            need(queue["status"] == "held" and queue["schedules_enabled"] is False, "the recovered queue is not held")
            need([m["id"] for m in queue["pending"]] == ["pending-99"], "a pending message was released or lost")
        return {"fault": fault, "rejected_with": rejected, "owner_repo_calls": owner_calls}
    finally:
        shutil.rmtree(root, ignore_errors=True)


EXPECTED = {
    "none": None,
    "missing_restic_pack": "RESTORE_REFUSED",
    "missing_attachment_blob": "MISSING_ATTACHMENT_BLOB",
    "sqlite_corruption": "SQLITE_INTEGRITY_FAILED",
    "queue_not_held": "DELIVERY_NOT_HELD",
}


def main() -> int:
    blocks = documented_commands()
    results = []
    for fault, expected in EXPECTED.items():
        try:
            result = scenario(fault, blocks)
            need(result["rejected_with"] == expected, f"expected {expected}, got {result['rejected_with']}")
        except AssertionError as error:
            print(json.dumps({"ok": False, "fault": fault, "error": str(error)}))
            return 1
        results.append(result)
    print(json.dumps({"ok": True, "scenarios": results}, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
