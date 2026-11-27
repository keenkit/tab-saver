#!/usr/bin/env python3
"""Pack a Chrome extension folder into dist/<name>-<version>.zip for store upload.

Usage: python3 tools/pack_extension.py products/<product>/extension  ->  products/<product>/dist/<product>-<version>.zip
Checks manifest.json (Manifest V3, name, version) and skips hidden files and qa/ folders.
"""
import json
import pathlib
import sys
import zipfile


def main() -> int:
    if len(sys.argv) != 2:
        print(__doc__)
        return 1
    src = pathlib.Path(sys.argv[1]).resolve()
    manifest_path = src / "manifest.json"
    if not manifest_path.is_file():
        print(f"no manifest.json in {src}")
        return 1
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    problems = []
    if manifest.get("manifest_version") != 3:
        problems.append("manifest_version must be 3")
    for key in ("name", "version", "description"):
        if not manifest.get(key):
            problems.append(f"missing {key}")
    if problems:
        print("manifest problems: " + "; ".join(problems))
        return 1
    # Write into the product's own dist/ folder (products/<slug>/dist), so a sandboxed job
    # that may only write inside its product folder can run this script unchanged.
    dist = src.parent / "dist"
    dist.mkdir(exist_ok=True)
    slug = src.parent.name
    out = dist / f"{slug}-{manifest['version']}.zip"
    count = 0
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as zf:
        for path in sorted(src.rglob("*")):
            rel = path.relative_to(src)
            if any(part.startswith(".") or part == "qa" for part in rel.parts):
                continue
            if path.is_file():
                zf.write(path, rel.as_posix())
                count += 1
    print(f"packed {count} files -> {out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
