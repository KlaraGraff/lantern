#!/usr/bin/env python3
"""Pick the slow checks a merge-queue group needs.

Each check in .github/queue-paths.json runs when a file the group changes
(merge_group base_sha..head_sha) matches one of its patterns. The patterns are
the ones the workflows had under `pull_request: paths:` before the slow checks
moved into the merge queue, and use the same glob rules: `*` stays inside one
path segment, `**` crosses segments, `?` is one character.

    python3 .github/scripts/queue-select.py <base-sha> <head-sha>

Writes `run=<JSON list of check names>` to $GITHUB_OUTPUT (stdout without it).
"""
import json
import os
import re
import subprocess
import sys
from pathlib import Path


def glob_re(pattern: str) -> re.Pattern:
    out, i = "", 0
    while i < len(pattern):
        c = pattern[i]
        if pattern.startswith("**", i):
            out += ".*"
            i += 2
            if pattern.startswith("/", i):  # "a/**/b" also matches "a/b"
                out = out[:-2] + "(?:.*/)?"
                i += 1
            continue
        out += {"*": "[^/]*", "?": "[^/]"}.get(c, re.escape(c))
        i += 1
    return re.compile(out + r"\Z")


def select(paths_by_check: dict, changed: list) -> list:
    picked = []
    for check, patterns in paths_by_check.items():
        regexes = [glob_re(p) for p in patterns]
        if any(r.match(f) for f in changed for r in regexes):
            picked.append(check)
    return sorted(picked)


def main() -> None:
    base, head = sys.argv[1], sys.argv[2]
    changed = subprocess.run(
        ["git", "diff", "--name-only", f"{base}...{head}"],
        check=True, capture_output=True, text=True,
    ).stdout.split()
    root = Path(__file__).resolve().parents[2]
    paths = json.loads((root / ".github" / "queue-paths.json").read_text())
    picked = select(paths, changed)
    line = f"run={json.dumps(picked)}"
    out = os.environ.get("GITHUB_OUTPUT")
    if out:
        with open(out, "a") as fh:
            fh.write(line + "\n")
    print(line)
    summary = os.environ.get("GITHUB_STEP_SUMMARY")
    if summary:
        with open(summary, "a") as fh:
            fh.write(f"### Merge queue: {len(changed)} changed file(s)\n\n")
            fh.write("Slow checks for this group: " + (", ".join(f"`{c}`" for c in picked) or "none") + "\n")


if __name__ == "__main__":
    main()
