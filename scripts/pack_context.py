#!/usr/bin/env python3
"""
Stdlib-only repository context packer & AST/regex repo-map generator.
Splits context strictly on file boundaries (<= max_bytes, default 280 KiB) with EOF markers
so large repositories can be uploaded cleanly to Web Architects without truncation.
"""

from __future__ import annotations

import argparse
import ast
import datetime
import fnmatch
import hashlib
import json
import os
import re
import subprocess
import tempfile
from pathlib import Path
from typing import Any

DEFAULT_MAX_BYTES = 286_720  # 280 KiB
DEFAULT_OVERLAP_LINES = 15
DEFAULT_SKIP_DIRS = {
    ".git",
    "node_modules",
    "dist",
    ".wxt",
    ".output",
    ".venv",
    "venv",
    "__pycache__",
    ".pytest_cache",
    ".next",
    "build",
    "coverage",
    "for_neon",
}
DEFAULT_SKIP_FILES = {
    "pnpm-lock.yaml",
    "package-lock.json",
    "yarn.lock",
    "bun.lockb",
    "composer.lock",
    "bridge.token",
    ".env",
}
DEFAULT_SKIP_EXTS = {
    ".png",
    ".jpg",
    ".jpeg",
    ".webp",
    ".gif",
    ".svg",
    ".ico",
    ".pdf",
    ".zip",
    ".gz",
    ".tar",
    ".bz2",
    ".xz",
    ".7z",
    ".pem",
    ".key",
    ".sqlite",
    ".sqlite3",
    ".db",
    ".mp3",
    ".mp4",
    ".wav",
    ".woff",
    ".woff2",
    ".ttf",
    ".pyc",
    ".pyo",
}
ALLOWED_ENV_TEMPLATES = {".env.example", ".env.sample", ".env.template"}

TS_EXPORT_RE = re.compile(
    r"^\s*export\s+(?:default\s+)?(?:async\s+)?(function|class|interface|type|const|enum)\s+([A-Za-z_$][A-Za-z0-9_$]*)"
)


def _dynamic_fence(text: str) -> str:
    longest = 0
    for m in re.finditer(r"`+", text):
        longest = max(longest, len(m.group(0)))
    return "`" * max(3, longest + 1)


def _lang_for(rel_path: str) -> str:
    ext = Path(rel_path).suffix.lower()
    mapping = {
        ".py": "python",
        ".ts": "ts",
        ".tsx": "tsx",
        ".js": "js",
        ".jsx": "jsx",
        ".mjs": "js",
        ".cjs": "js",
        ".json": "json",
        ".md": "markdown",
        ".yaml": "yaml",
        ".yml": "yaml",
        ".css": "css",
        ".html": "html",
        ".ps1": "powershell",
        ".sh": "bash",
        ".patch": "diff",
    }
    return mapping.get(ext, "")


def _is_skipped_reason(rel_path: str) -> str | None:
    posix = rel_path.replace("\\", "/")
    parts = posix.split("/")
    for d in parts[:-1]:
        if d in DEFAULT_SKIP_DIRS:
            return f"excluded_dir:{d}"
    name = parts[-1]
    lower = name.lower()
    if lower in DEFAULT_SKIP_FILES:
        return "excluded_file"
    if lower.startswith(".env.") and lower not in ALLOWED_ENV_TEMPLATES:
        return "secret_env"
    if ".sqlite" in lower:
        return "sqlite_db"
    ext = Path(name).suffix.lower()
    if ext in DEFAULT_SKIP_EXTS:
        return f"excluded_ext:{ext}"
    return None


def _matches_any(rel_path: str, patterns: list[str]) -> bool:
    posix = rel_path.replace("\\", "/")
    return any(fnmatch.fnmatch(posix, pat) or fnmatch.fnmatch(Path(posix).name, pat) for pat in patterns)


def _discover_files(
    root: Path,
    includes: list[str],
    excludes: list[str],
    explicit_files: list[str] | None = None,
    use_git: bool = True,
) -> tuple[list[str], list[dict[str, str]]]:
    skipped: list[dict[str, str]] = []
    candidates: list[str] = []

    if explicit_files:
        for f in explicit_files:
            p = Path(f)
            abs_p = p if p.is_absolute() else (root / p)
            if abs_p.is_file():
                try:
                    candidates.append(abs_p.resolve().relative_to(root.resolve()).as_posix())
                except ValueError:
                    skipped.append({"path": str(f), "reason": "outside_root"})
            else:
                skipped.append({"path": str(f), "reason": "missing"})
    else:
        used_git = False
        if use_git and (root / ".git").exists():
            try:
                proc = subprocess.run(
                    ["git", "-C", str(root), "ls-files"],
                    capture_output=True,
                    text=True,
                    encoding="utf-8",
                    check=True,
                )
                candidates = [ln.strip() for ln in proc.stdout.splitlines() if ln.strip()]
                used_git = True
            except Exception:
                used_git = False
        if not used_git:
            for dirpath, dirnames, filenames in os.walk(root):
                dirnames[:] = sorted(d for d in dirnames if d not in DEFAULT_SKIP_DIRS)
                for fn in sorted(filenames):
                    rel = Path(dirpath, fn).relative_to(root).as_posix()
                    candidates.append(rel)

    selected: list[str] = []
    for rel in sorted(set(candidates)):
        if includes and not _matches_any(rel, includes):
            continue
        if excludes and _matches_any(rel, excludes):
            skipped.append({"path": rel, "reason": "user_exclude"})
            continue
        reason = _is_skipped_reason(rel)
        if reason:
            skipped.append({"path": rel, "reason": reason})
            continue
        full = root / rel
        if not full.is_file():
            skipped.append({"path": rel, "reason": "missing"})
            continue
        try:
            with full.open("rb") as fh:
                head = fh.read(8192)
            if b"\x00" in head:
                skipped.append({"path": rel, "reason": "binary_nul"})
                continue
        except OSError as exc:
            skipped.append({"path": rel, "reason": f"read_error:{exc}"})
            continue
        selected.append(rel)

    return selected, skipped


def _format_section(label: str, rel_path: str, content: str) -> str:
    raw_bytes = content.encode("utf-8")
    digest = hashlib.sha256(raw_bytes).hexdigest()[:12]
    fence = _dynamic_fence(content)
    lang = _lang_for(rel_path)
    body = content if content.endswith("\n") else content + "\n"
    return f"## {label} ({len(raw_bytes)} bytes, sha256:{digest})\n{fence}{lang}\n{body}{fence}\n\n"


def _split_oversized_entry(
    rel_path: str,
    content: str,
    budget_bytes: int,
    overlap_lines: int,
) -> list[tuple[str, str]]:
    lines = content.splitlines(keepends=True)
    if not lines:
        return [(rel_path, _format_section(rel_path, rel_path, content))]

    chunks: list[list[str]] = []
    start = 0
    while start < len(lines):
        end = start
        cur_bytes = 0
        while end < len(lines):
            ln_bytes = len(lines[end].encode("utf-8"))
            if end > start and cur_bytes + ln_bytes > max(512, budget_bytes - 400):
                break
            cur_bytes += ln_bytes
            end += 1
        chunks.append(lines[start:end])
        if end >= len(lines):
            break
        next_start = max(start + 1, end - max(0, overlap_lines))
        start = next_start

    total = len(chunks)
    out: list[tuple[str, str]] = []
    line_cursor = 1
    for idx, ch in enumerate(chunks, 1):
        chunk_text = "".join(ch)
        end_line = line_cursor + len(ch) - 1
        label = f"{rel_path} (chunk {idx}/{total}, lines {line_cursor}-{end_line})"
        out.append((label, _format_section(label, rel_path, chunk_text)))
        if idx < total:
            line_cursor = max(line_cursor + 1, end_line - max(0, overlap_lines) + 1)
    return out


def pack_repository(
    root: Path,
    out_dir: Path,
    *,
    max_bytes: int = DEFAULT_MAX_BYTES,
    overlap_lines: int = DEFAULT_OVERLAP_LINES,
    prefix: str = "context",
    includes: list[str] | None = None,
    excludes: list[str] | None = None,
    explicit_files: list[str] | None = None,
    diff_rev: str | None = None,
    use_git: bool = True,
) -> dict[str, Any]:
    max_bytes = max(4096, int(max_bytes))
    includes = includes or []
    excludes = excludes or []
    entries: list[tuple[str, str]] = []
    skipped: list[dict[str, str]] = []

    if diff_rev:
        proc = subprocess.run(
            ["git", "-C", str(root), "diff", f"{diff_rev}..HEAD"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            check=True,
        )
        diff_text = proc.stdout
        section = _format_section("git_diff.patch", "git_diff.patch", diff_text)
        if len(section.encode("utf-8")) <= max_bytes - 1024:
            entries.append(("git_diff.patch", section))
        else:
            entries.extend(_split_oversized_entry("git_diff.patch", diff_text, max_bytes - 1024, overlap_lines))
    else:
        files, skipped = _discover_files(root, includes, excludes, explicit_files, use_git=use_git)
        for rel in files:
            full = root / rel
            try:
                content = full.read_text(encoding="utf-8", errors="replace")
            except OSError as exc:
                skipped.append({"path": rel, "reason": f"read_error:{exc}"})
                continue
            section = _format_section(rel, rel, content)
            if len(section.encode("utf-8")) <= max_bytes - 1024:
                entries.append((rel, section))
            else:
                entries.extend(_split_oversized_entry(rel, content, max_bytes - 1024, overlap_lines))

    # Pack strictly on entry boundaries
    raw_shards: list[list[tuple[str, str]]] = []
    cur_shard: list[tuple[str, str]] = []
    cur_bytes = 0
    header_reserve = 1024
    for label, section in entries:
        sec_bytes = len(section.encode("utf-8"))
        if cur_shard and cur_bytes + sec_bytes > max_bytes - header_reserve:
            raw_shards.append(cur_shard)
            cur_shard = [(label, section)]
            cur_bytes = sec_bytes
        else:
            cur_shard.append((label, section))
            cur_bytes += sec_bytes
    if cur_shard or not raw_shards:
        raw_shards.append(cur_shard)

    out_dir.mkdir(parents=True, exist_ok=True)
    total_shards = len(raw_shards)
    width = max(2, len(str(total_shards)))
    root_name = root.resolve().name
    shards_meta: list[dict[str, Any]] = []

    for part_idx, shard_entries in enumerate(raw_shards, 1):
        index_lines = [f"- `{lbl}` ({len(sec.encode('utf-8'))} bytes)" for lbl, sec in shard_entries]
        header = (
            f"# Context Pack: {root_name} (Part {part_idx}/{total_shards})\n\n"
            + "\n".join(index_lines)
            + "\n\n---\n\n"
        )
        body = header + "".join(sec for _, sec in shard_entries)
        body_bytes = len(body.encode("utf-8"))
        eof_marker = f"<!-- EOF: part {part_idx}/{total_shards}, files={len(shard_entries)}, bytes={body_bytes} -->"
        full_text = body + eof_marker + "\n"
        filename = f"{prefix}_part{part_idx:0{width}d}_of_{total_shards:0{width}d}.md"
        shard_path = out_dir / filename
        shard_path.write_text(full_text, encoding="utf-8")
        shards_meta.append(
            {
                "part": part_idx,
                "total": total_shards,
                "path": str(shard_path),
                "bytes": len(full_text.encode("utf-8")),
                "files": len(shard_entries),
                "eof_marker": eof_marker,
            }
        )

    manifest = {
        "root": str(root.resolve()),
        "max_bytes": max_bytes,
        "total_shards": total_shards,
        "shards": shards_meta,
        "skipped": skipped,
    }
    (out_dir / "manifest.json").write_text(json.dumps(manifest, indent=2, ensure_ascii=False), encoding="utf-8")
    return manifest


def _extract_python_symbols(content: str) -> list[str]:
    try:
        tree = ast.parse(content)
    except SyntaxError:
        return ["  - (syntax error; skipped AST)"]
    lines: list[str] = []
    imports: list[str] = []
    for node in tree.body:
        if isinstance(node, ast.Import):
            imports.extend(alias.name for alias in node.names)
        elif isinstance(node, ast.ImportFrom) and node.module:
            imports.append(node.module)
        elif isinstance(node, ast.ClassDef):
            bases = [ast.unparse(b) for b in node.bases] if node.bases else []
            base_str = f"({', '.join(bases)})" if bases else ""
            lines.append(f"  - L{node.lineno}: `class {node.name}{base_str}`")
        elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            prefix = "async def" if isinstance(node, ast.AsyncFunctionDef) else "def"
            args = [a.arg for a in node.args.args]
            lines.append(f"  - L{node.lineno}: `{prefix} {node.name}({', '.join(args)})`")
    if imports:
        uniq = sorted(set(imports))
        summary = ", ".join(uniq[:10]) + (f", +{len(uniq) - 10} more" if len(uniq) > 10 else "")
        lines.insert(0, f"  - imports: {summary}")
    return lines


def _extract_ts_symbols(content: str) -> list[str]:
    out: list[str] = []
    for lineno, ln in enumerate(content.splitlines(), 1):
        m = TS_EXPORT_RE.match(ln)
        if m:
            out.append(f"  - L{lineno}: `export {m.group(1)} {m.group(2)}`")
    return out


def build_repo_map(
    root: Path,
    *,
    includes: list[str] | None = None,
    excludes: list[str] | None = None,
    use_git: bool = True,
    max_bytes: int = DEFAULT_MAX_BYTES,
) -> str:
    files, _ = _discover_files(root, includes or [], excludes or [], use_git=use_git)
    root_name = root.resolve().name
    header = [f"# Repo Map: {root_name}", ""]
    body_lines: list[str] = []

    for rel in files:
        full = root / rel
        try:
            content = full.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
        size_b = len(content.encode("utf-8"))
        line_count = content.count("\n") + (1 if content and not content.endswith("\n") else 0)
        entry_lines = [f"- `{rel}` ({line_count} lines, {size_b} bytes)"]
        ext = Path(rel).suffix.lower()
        if ext == ".py":
            entry_lines.extend(_extract_python_symbols(content))
        elif ext in {".ts", ".tsx", ".js", ".mjs", ".cjs"}:
            entry_lines.extend(_extract_ts_symbols(content))
        chunk = "\n".join(entry_lines) + "\n"
        if len(("\n".join(header) + "\n".join(body_lines) + chunk).encode("utf-8")) > max_bytes - 256:
            body_lines.append("… (truncated at max_bytes budget)\n")
            break
        body_lines.append(chunk)

    body = "\n".join(header) + "\n" + "".join(body_lines)
    body_bytes = len(body.encode("utf-8"))
    eof_marker = f"<!-- EOF: repo-map, files={len(files)}, bytes={body_bytes} -->"
    return body + eof_marker + "\n"


def main() -> None:
    parser = argparse.ArgumentParser(description="BroAnt context packer & repo-map generator")
    sub = parser.add_subparsers(dest="command", required=True)

    p_pack = sub.add_parser("pack", help="Pack repository files into <=280 KiB markdown shards")
    p_pack.add_argument("--root", type=Path, default=Path.cwd())
    p_pack.add_argument("--files", nargs="*", default=None)
    p_pack.add_argument("--include", action="append", default=[])
    p_pack.add_argument("--exclude", action="append", default=[])
    p_pack.add_argument("--diff", dest="diff_rev", default=None)
    p_pack.add_argument("--no-git", action="store_true")
    p_pack.add_argument("--out-dir", type=Path, default=None)
    p_pack.add_argument("--max-bytes", type=int, default=DEFAULT_MAX_BYTES)
    p_pack.add_argument("--overlap-lines", type=int, default=DEFAULT_OVERLAP_LINES)
    p_pack.add_argument("--prefix", default="context")
    p_pack.add_argument("--json", action="store_true")

    p_map = sub.add_parser("map", help="Generate compact AST/regex markdown repo map")
    p_map.add_argument("--root", type=Path, default=Path.cwd())
    p_map.add_argument("--include", action="append", default=[])
    p_map.add_argument("--exclude", action="append", default=[])
    p_map.add_argument("--no-git", action="store_true")
    p_map.add_argument("--out", type=Path, default=None)
    p_map.add_argument("--max-bytes", type=int, default=DEFAULT_MAX_BYTES)

    args = parser.parse_args()
    root = args.root.resolve()

    if args.command == "pack":
        stamp = datetime.datetime.now().strftime("%Y%m%d_%H%M%S")
        out_dir = args.out_dir or (Path(tempfile.gettempdir()) / "broant_packs" / f"{root.name}_{stamp}")
        manifest = pack_repository(
            root,
            out_dir,
            max_bytes=args.max_bytes,
            overlap_lines=args.overlap_lines,
            prefix=args.prefix,
            includes=args.include,
            excludes=args.exclude,
            explicit_files=args.files,
            diff_rev=args.diff_rev,
            use_git=not args.no_git,
        )
        if args.json:
            print(json.dumps(manifest, indent=2, ensure_ascii=False))
        else:
            print(f"Packed {manifest['total_shards']} shard(s) to {out_dir}")
    elif args.command == "map":
        text = build_repo_map(
            root,
            includes=args.include,
            excludes=args.exclude,
            use_git=not args.no_git,
            max_bytes=args.max_bytes,
        )
        if args.out:
            args.out.parent.mkdir(parents=True, exist_ok=True)
            args.out.write_text(text, encoding="utf-8")
            print(f"Wrote repo map to {args.out}")
        else:
            print(text, end="")


if __name__ == "__main__":
    main()
