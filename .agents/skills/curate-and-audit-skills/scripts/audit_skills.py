#!/usr/bin/env python3
"""
Read-only audit of all Skill directories on disk cross-referenced against:
1. Pi session JSONLs (~/.pi/agent/sessions/**/*.jsonl): actual SKILL.md reads (read & codemode tools.read)
2. Jev session JSONLs (~/.pi/agent/jev-sessions/**/*.jsonl): Jev recommendations & skill_adherence outcomes

Usage:
  python3 .agents/skills/curate-and-audit-skills/scripts/audit_skills.py [--top 40] [--min-rec 10]
"""
import argparse
import glob
import json
import os
import re
import sys
from collections import Counter, defaultdict


def parse_frontmatter(path: str) -> tuple[str, str, bool]:
    name = os.path.basename(os.path.dirname(path))
    desc = ""
    manual_only = False
    try:
        with open(path, "r", encoding="utf-8", errors="replace") as f:
            txt = f.read(8192)
        m = re.match(r"^(?:\ufeff)?---\s*\r?\n([\s\S]*?)\r?\n---", txt)
        if m:
            for line in m.group(1).splitlines():
                if line.startswith("name:"):
                    v = line.split(":", 1)[1].strip().strip('"').strip("'")
                    if v:
                        name = v
                elif line.startswith("description:"):
                    v = line.split(":", 1)[1].strip().strip('"').strip("'")
                    if v and v not in ("|", ">", ">-", "|-"):
                        desc = v
                elif line.startswith("disable-model-invocation:"):
                    if "true" in line.lower():
                        manual_only = True
    except Exception:
        pass
    return name, desc, manual_only


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--top", type=int, default=35, help="Number of top/bottom skills to print")
    ap.add_argument("--min-rec", type=int, default=10, help="Min Jev recommendations for low-conversion report")
    args = ap.parse_args()

    home = os.path.expanduser("~")
    skill_locations = defaultdict(list)  # name -> list of (bucket, proj, path, bytes)

    def scan_dir(bucket: str, base_dir: str, proj_from_sub: bool = False, fixed_proj: str | None = None):
        if not os.path.exists(base_dir):
            return
        for root, dirs, files in os.walk(base_dir):
            # Mirror SkillCollector: once SKILL.md is found in a dir, do not descend into references/scripts
            skill_file = next((f for f in files if f == "SKILL.md" or f.lower() == "skill.md"), None)
            if skill_file:
                p = os.path.join(root, skill_file)
                rel = os.path.relpath(root, base_dir)
                proj = rel.split(os.sep)[0] if proj_from_sub else fixed_proj
                fm_name, _, manual = parse_frontmatter(p)
                if manual:
                    dirs[:] = []
                    continue
                sz = os.path.getsize(p)
                dir_name = os.path.basename(root)
                skill_locations[fm_name].append((bucket, proj, p, sz))
                if dir_name != fm_name:
                    skill_locations[dir_name].append((bucket, proj, p, sz))
                dirs[:] = []

    scan_dir("1_global_curated (~/.agents/skills)", f"{home}/.agents/skills")
    scan_dir("2_pi_global (~/.pi/agent/skills)", f"{home}/.pi/agent/skills")
    scan_dir("3_hermes_global (pi-hermes-memory/skills)", f"{home}/.pi/agent/pi-hermes-memory/skills")
    scan_dir("4_hermes_project (projects-memory/*/skills)", f"{home}/.pi/agent/projects-memory", proj_from_sub=True)

    for ws_repo in sorted(glob.glob(f"{home}/workspace/*")):
        if os.path.isdir(ws_repo):
            rname = os.path.basename(ws_repo)
            for sub in (".agents/skills", ".pi/skills"):
                d = os.path.join(ws_repo, sub)
                if os.path.exists(d):
                    scan_dir("1b_repo_curated (<repo>/.agents/skills)", d, fixed_proj=rname)

    # Scan Jev sessions
    jev_files = glob.glob(f"{home}/.pi/agent/jev-sessions/**/*.jsonl", recursive=True)
    jev_rec = Counter()
    jev_rec_by_proj = defaultdict(Counter)
    jev_followed = Counter()
    total_decisions = 0

    for jf in jev_files:
        try:
            with open(jf, "r", encoding="utf-8", errors="replace") as fp:
                for line in fp:
                    if not line.strip():
                        continue
                    d = json.loads(line)
                    proj = (d.get("project") or "unknown").split("/")[-1]
                    if d.get("type") == "outcome" or "followed" in d:
                        for s in d.get("followed") or []:
                            jev_followed[s] += 1
                    elif not d.get("bypassed"):
                        total_decisions += 1
                        act_list = d.get("activated_skills")
                        if isinstance(act_list, list) and act_list:
                            for item in act_list:
                                sname = item.get("name") if isinstance(item, dict) else str(item)
                                if sname:
                                    jev_rec[sname] += 1
                                    jev_rec_by_proj[sname][proj] += 1
                        elif isinstance(d.get("activated_skill"), str):
                            sname = d["activated_skill"]
                            jev_rec[sname] += 1
                            jev_rec_by_proj[sname][proj] += 1
        except Exception:
            pass

    # Scan Pi sessions for actual SKILL.md reads in assistant toolCalls
    pi_files = glob.glob(f"{home}/.pi/agent/sessions/**/*.jsonl", recursive=True)
    pi_reads = Counter()
    pi_sessions = defaultdict(set)
    pi_read_projs = defaultdict(Counter)
    path_re = re.compile(r"/([a-zA-Z0-9_.\-]+)/SKILL\.md", re.IGNORECASE)

    for pf in pi_files:
        proj_slug = os.path.basename(os.path.dirname(pf)).strip("-")
        try:
            with open(pf, "r", encoding="utf-8", errors="replace") as fp:
                for line in fp:
                    if ("SKILL.md" not in line and "skill.md" not in line) or '"toolCall"' not in line:
                        continue
                    for m in path_re.finditer(line):
                        sname = m.group(1)
                        if sname in ("skills", "agent", ".agents"):
                            continue
                        pi_reads[sname] += 1
                        pi_sessions[sname].add(pf)
                        pi_read_projs[sname][proj_slug[-28:]] += 1
        except Exception:
            pass

    print(f"Scanned {len(jev_files)} Jev logs ({total_decisions} decisions) & {len(pi_files)} Pi sessions.\n")

    bucket_summary = defaultdict(
        lambda: {"files": 0, "rec_gt0": 0, "rec_sum": 0, "read_gt0": 0, "read_ge2": 0, "read_sum": 0, "zero_both": 0}
    )
    seen_paths = set()
    for sname, locs in skill_locations.items():
        for bucket, proj, p, _ in locs:
            if p in seen_paths:
                continue
            seen_paths.add(p)
            st = bucket_summary[bucket]
            st["files"] += 1
            rc = jev_rec[sname]
            rd = pi_reads[sname]
            sc = len(pi_sessions[sname])
            st["rec_sum"] += rc
            st["read_sum"] += rd
            if rc > 0:
                st["rec_gt0"] += 1
            if rd > 0:
                st["read_gt0"] += 1
            if sc >= 2:
                st["read_ge2"] += 1
            if rc == 0 and rd == 0:
                st["zero_both"] += 1

    print("=== 1. DIRECTORY BUCKET SUMMARY ===")
    for b, st in sorted(bucket_summary.items()):
        print(
            f"{b:<44} | files={st['files']:3d} | jev_rec>0:{st['rec_gt0']:3d} (sum={st['rec_sum']:4d}) "
            f"| pi_read>0:{st['read_gt0']:3d} (>=2sess={st['read_ge2']:2d}, sum={st['read_sum']:4d}) "
            f"| 0_rec_0_read:{st['zero_both']:3d}"
        )

    rows = []
    for sname, locs in skill_locations.items():
        bucket, proj, p, _ = locs[0]
        rows.append((
            pi_reads[sname],
            len(pi_sessions[sname]),
            jev_rec[sname],
            jev_followed[sname],
            sname,
            bucket.split(" ")[0],
            proj,
            dict(jev_rec_by_proj[sname].most_common(2)),
            dict(pi_read_projs[sname].most_common(2)),
        ))

    rows.sort(key=lambda x: (-x[0], -x[2], x[4]))
    print(f"\n=== 2. TOP {args.top} ACTIVE SKILLS ON DISK (BY PI ACTUAL READS) ===")
    for r in rows[: args.top]:
        print(
            f"pi_reads={r[0]:3d} ({r[1]:2d} sess) | jev_rec={r[2]:4d} | {r[4]:<42} "
            f"| {r[5]:<18} | proj={str(r[6]):<16} | rec_in={r[7]}"
        )

    # Identify misplaced global skills (in global buckets but 100% of usage/recommendations in a single project)
    print("\n=== 3. GLOBAL SKILLS CANDIDATES FOR PROJECT RELOCATION OR ARCHIVAL ===")
    for r in sorted([x for x in rows if x[5] in ("1_global_curated", "2_pi_global", "3_hermes_global")], key=lambda x: (x[1], x[0], x[4])):
        print(
            f"sess={r[1]:2d} (reads={r[0]:3d}, jev_rec={r[2]:3d}) | {r[4]:<44} | {r[5]:<18} | rec_in={r[7]} | read_in={r[8]}"
        )

    # Identify hidden Hermes skills in 3_hermes_global and 4_hermes_project
    hidden = [x for x in rows if x[5] in ("3_hermes_global", "4_hermes_project")]
    if hidden:
        print(f"\n=== 4. HIDDEN HERMES SKILLS STILL ON DISK ({len(hidden)} files) ===")
        for r in sorted(hidden, key=lambda x: (-x[1], -x[0], x[4])):
            action = "PROMOTE -> <repo>/.agents/skills" if r[1] >= 3 else "ARCHIVE / PRUNE"
            print(
                f"[{action:<32}] sess={r[1]:2d} reads={r[0]:3d} rec={r[2]:3d} | proj={str(r[6]):<20} | {r[4]}"
            )
    return 0


if __name__ == "__main__":
    sys.exit(main())
