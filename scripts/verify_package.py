#!/usr/bin/env python3
"""Compare a ZIP, CRX2, CRX3 or XPI with an unpacked extension by SHA-256."""
import argparse
import hashlib
import stat
import struct
import sys
import zipfile
from pathlib import Path, PurePosixPath

# Store signatures and verification records are outside the extension payload.
STORE_METADATA = frozenset({
    "_metadata/verified_contents.json",
    "_metadata/computed_hashes.json",
    "META-INF/manifest.mf",
    "META-INF/mozilla.sf",
    "META-INF/mozilla.rsa",
    "META-INF/cose.manifest",
    "META-INF/cose.sig",
})


def zip_offset(package):
    if package.read(4) != b"Cr24":
        package.seek(0)
        return 0

    version, first_size = struct.unpack("<II", package.read(8))
    if version == 2:
        signature_size, = struct.unpack("<I", package.read(4))
        package.seek(first_size + signature_size, 1)
    elif version == 3:
        package.seek(first_size, 1)
    else:
        raise ValueError(f"unsupported CRX version {version}")

    offset = package.tell()
    if package.read(4) != b"PK\x03\x04":
        raise ValueError("CRX header does not point to a ZIP payload")
    return offset


def source_hashes(source):
    if source.is_symlink() or not (source / "manifest.json").is_file():
        raise ValueError("source must be an extension directory containing manifest.json")
    hashes = {}
    for path in sorted(source.rglob("*")):
        if path.is_symlink():
            raise ValueError(f"symbolic link in source: {path.relative_to(source)}")
        if path.is_dir():
            continue
        if not path.is_file():
            raise ValueError(f"special file in source: {path.relative_to(source)}")
        with path.open("rb") as stream:
            hashes[path.relative_to(source).as_posix()] = hashlib.file_digest(stream, "sha256").digest()
    return hashes


def package_hashes(path, expected):
    hashes = {}
    seen = set()
    ignored = []
    with path.open("rb") as package:
        offset = zip_offset(package)
        with zipfile.ZipFile(package) as archive:
            for entry in archive.infolist():
                name = entry.orig_filename
                clean = name.removesuffix("/")
                if (not clean or not clean.isprintable()
                        or any(part in {"", ".", ".."} for part in clean.split("/"))
                        or ":" in clean or "\\" in clean or PurePosixPath(clean).is_absolute()):
                    raise ValueError(f"unsafe ZIP path: {name!r}")
                if clean in seen:
                    raise ValueError(f"duplicate ZIP path: {name!r}")
                seen.add(clean)
                mode = stat.S_IFMT(entry.external_attr >> 16)
                if entry.header_offset < offset or mode not in {0, stat.S_IFDIR, stat.S_IFREG}:
                    raise ValueError(f"unexpected ZIP entry type or offset: {name!r}")
                if entry.is_dir():
                    if mode == stat.S_IFREG or clean in expected:
                        raise ValueError(f"directory where a file was expected: {name!r}")
                    continue
                if mode == stat.S_IFDIR:
                    raise ValueError(f"file has directory attributes: {name!r}")
                if name in STORE_METADATA and name not in expected:
                    ignored.append(name)
                    continue
                with archive.open(entry) as stream:
                    hashes[name] = hashlib.file_digest(stream, "sha256").digest()
    return hashes, ignored


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("package", type=Path)
    parser.add_argument("source", type=Path, nargs="?", default=Path(__file__).resolve().parents[1] / "extension")
    args = parser.parse_args()
    try:
        expected = source_hashes(args.source)
        actual, ignored = package_hashes(args.package, expected)
    except (OSError, ValueError, RuntimeError, NotImplementedError, struct.error, zipfile.BadZipFile) as error:
        print(f"Verification error: {error}", file=sys.stderr)
        return 2

    for name in sorted(ignored):
        print(f"Store metadata: {name}")
    missing = expected.keys() - actual.keys()
    extra = actual.keys() - expected.keys()
    changed = {name for name in expected.keys() & actual.keys() if actual[name] != expected[name]}
    for label, names in (("Missing", missing), ("Extra", extra), ("SHA-256 mismatch", changed)):
        for name in sorted(names):
            print(f"{label}: {name}")
    if missing or extra or changed:
        return 1
    print(f"{args.package.name}: all {len(expected)} extension files match by SHA-256.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
