#!/usr/bin/env python3
"""status-index — машиночитаемый индекс инициативы: эпик → сторис → статус → commit.

Статусы сторис считаются тем же кодом, что и `tickets.py status` (модуль
импортируется, а не переписывается), поэтому индекс не может отклониться от
авторитетной картины. Атрибуция коммитов — из subjects `git log --all`:
ref сторис (``2.14``) или slug эпика + ``story #<id>`` / ``сторик #<id>``.

Файл — производный артефакт, создаётся по требованию и НЕ коммитится:

    python3 scripts/workspace/status-index.py [--root DIR] [--initiative NAME]
        [--out FILE] [--stdout] [--no-git]

Читайте его вместо парсинга `_bmad-output/<initiative>/.memlog.md`.
"""

from __future__ import annotations

import argparse
import importlib.util
import json
import os
import re
import subprocess
import sys
import tomllib
from datetime import datetime, timezone
from pathlib import Path

SCHEMA = "status-index/v1"
DEFAULT_INITIATIVE = "initiative-architecture"
TICKETS_RELPATH = Path(".agents/skills/bmad-agent-po/scripts/tickets.py")
CROSS_REF_RE = re.compile(r"^\d+\.\d+$")


def fail(message: str) -> None:
    print(f"status-index: {message}", file=sys.stderr)
    raise SystemExit(1)


def load_tickets_module(root: Path):
    """Импортировать авторитетный tickets.py как модуль (единый источник статусов)."""
    env_script = os.environ.get("NEUROCENTER_TICKETS_SCRIPT", "")
    script = Path(env_script) if env_script else root / TICKETS_RELPATH
    if not script.is_file():
        fail(f"tickets.py не найден: {script}")
    spec = importlib.util.spec_from_file_location("neurocenter_tickets", script)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def git_lines(root: Path, *args: str) -> str:
    proc = subprocess.run(["git", "-C", str(root), *args], capture_output=True, text=True)
    if proc.returncode != 0:
        fail(f"git {' '.join(args)}: {proc.stderr.strip()}")
    return proc.stdout


def read_commits(root: Path) -> list[tuple[str, int, str]]:
    """(sha, unix ts, subject) по всем ref'ам, старые — первыми."""
    rows = []
    for line in git_lines(root, "log", "--all", "--pretty=%H%x00%ct%x00%s").splitlines():
        if not line:
            continue
        sha, ts, subject = line.split("\x00")
        rows.append((sha, int(ts), subject))
    rows.sort(key=lambda r: (r[1], r[0]))
    return rows


def attribute(commits: list[tuple[str, int, str]], epic: str, story_id, ref: str) -> list[str]:
    """SHA коммитов, subjects которых ссылаются на эту сторис (старые → новые)."""
    ref_re = re.compile(rf"(?<![\d.]){re.escape(ref)}(?![\d.])") if CROSS_REF_RE.match(ref or "") else None
    slug = epic.lower()
    id_re = re.compile(rf"(?:story|сторик)\s*#{re.escape(str(story_id))}\b", re.IGNORECASE) if story_id is not None else None
    hits = []
    for sha, _ts, subject in commits:
        low = subject.lower()
        if (ref_re is not None and ref_re.search(subject)) or (slug in low and id_re is not None and id_re.search(subject)):
            hits.append(sha)
    return hits


def sort_key_id(id):
    return (0, id, "") if isinstance(id, int) else (1, 0, str(id))


def build(root: Path, initiative: str, use_git: bool) -> dict:
    initiative_dir = root / "_bmad-output" / initiative
    tickets_dir = initiative_dir / "tickets"
    if not tickets_dir.is_dir():
        fail(f"нет каталога tickets: {tickets_dir}")

    tickets = load_tickets_module(root)
    view = tickets.status_view(initiative_dir)

    # Заголовки/порядок эпиков — из breakdown-томла инициативы (только для отображения).
    epic_meta = {}
    init_toml = tickets_dir / "tickets.toml"
    if init_toml.is_file():
        for ep in tomllib.load(init_toml.open("rb")).get("epic", []):
            if ep.get("slug"):
                epic_meta[ep["slug"]] = ep

    commits = read_commits(root) if use_git else []
    head = git_lines(root, "rev-parse", "HEAD").strip()
    branch = git_lines(root, "branch", "--show-current").strip()

    epics_out = []
    for epc in sorted(view["epics"], key=lambda e: (e.get("id") is None, e.get("id"), e["slug"])):
        slug = epc["slug"]
        stories = [t for t in view["tickets"] if t["epic"] == slug]
        stories.sort(key=lambda t: sort_key_id(t["id"]))
        stories_out = []
        for t in stories:
            ref = t.get("ref") or ""
            row = {
                "id": t["id"],
                "type": t["type"],
                "ref": ref or None,
                "title": t["title"],
                "status": t["status"],
                "trackerStatus": t["tracker_status"] or None,
                "state": t["state"],
                "assignee": t.get("assignee") or None,
                "risk": t.get("risk") or None,
                "covers": t.get("covers", []),
                "blockedReason": t.get("blocked_reason") or None,
                "file": t.get("file"),
            }
            if use_git:
                row["commits"] = attribute(commits, slug, t["id"], ref)
                row["lastCommit"] = row["commits"][-1] if row["commits"] else None
            else:
                row["commits"] = []
                row["lastCommit"] = None
            stories_out.append(row)
        meta = epic_meta.get(slug, {})
        epics_out.append(
            {
                "slug": slug,
                "id": epc.get("id"),
                "title": meta.get("title", ""),
                "status": epc.get("status") or None,
                "refined": epc.get("refined"),
                "stories": stories_out,
            }
        )

    return {
        "schema": SCHEMA,
        "generatedAt": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "initiative": initiative,
        "git": {"head": head, "branch": branch or None, "commitCount": len(commits)},
        "counts": view.get("counts", {}),
        "longestRemainingChain": view.get("longest_remaining_chain"),
        "epics": epics_out,
        **({"problems": view["problems"]} if view.get("problems") else {}),
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="машиночитаемый статус-индекс: эпик → сторис → статус → commit")
    parser.add_argument("--root", default=".", help="корень проекта (по умолчанию: текущий каталог)")
    parser.add_argument("--initiative", default=DEFAULT_INITIATIVE, help="каталог инициативы в _bmad-output")
    parser.add_argument("--out", default=None, help="файл результата (по умолчанию: <initiative>/status-index.json)")
    parser.add_argument("--stdout", action="store_true", help="напечатать индекс в stdout, файл не писать")
    parser.add_argument("--no-git", action="store_true", help="без атрибуции коммитов (статический режим)")
    args = parser.parse_args()

    root = Path(args.root).resolve()
    if not (root / "_bmad-output").is_dir():
        fail(f"в {root} нет _bmad-output")

    index = build(root, args.initiative, not args.no_git)
    payload = json.dumps(index, ensure_ascii=False, indent=2) + "\n"
    if args.stdout:
        sys.stdout.write(payload)
        return
    out = Path(args.out) if args.out else root / "_bmad-output" / args.initiative / "status-index.json"
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(payload, encoding="utf-8")
    total_stories = sum(len(e["stories"]) for e in index["epics"])
    print(
        f"status-index: {out} — {len(index['epics'])} эпиков, {total_stories} сторис, "
        f"done={index['counts'].get('done', 0)}/{sum(index['counts'].values())}"
    )


if __name__ == "__main__":
    main()
