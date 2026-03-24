#!/usr/bin/env python3
"""
Build opencode-desktop Arch package from PKGBUILD.

Usage:
  ./build.py           # Build latest version
  ./build.py 1.2.14    # Build specific version
"""

import argparse
import hashlib
import os
import shutil
import subprocess
import sys
import tempfile
import urllib.request
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path


def run(cmd: list[str], **kwargs) -> subprocess.CompletedProcess:
    return subprocess.run(cmd, check=True, **kwargs)


def get_latest_version() -> str:
    url = "https://api.github.com/repos/anomalyco/opencode/releases/latest"
    req = urllib.request.Request(
        url, headers={"Accept": "application/vnd.github.v3+json"}
    )
    with urllib.request.urlopen(req) as resp:
        import json

        data = json.load(resp)
        tag = data.get("tag_name", "")
        return tag.lstrip("v")


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(8192), b""):
            h.update(chunk)
    return h.hexdigest()


def download_file(url: str, dest: Path) -> None:
    urllib.request.urlretrieve(url, dest)


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Build opencode-desktop Arch package",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog="""
Examples:
  ./build.py           # Build latest version
  ./build.py 1.2.14    # Build specific version
""",
    )
    parser.add_argument("version", nargs="?", help="Version to build (default: latest)")
    args = parser.parse_args()

    script_dir = Path(__file__).parent.resolve()
    build_dir = Path(tempfile.gettempdir()) / "opencode-desktop-build"

    version = args.version
    if not version:
        print("Fetching latest version...")
        version = get_latest_version()
        if not version:
            print("Error: Could not fetch latest version", file=sys.stderr)
            return 1

    print(f"Building opencode-desktop v{version}")

    # Setup build directory
    if build_dir.exists():
        shutil.rmtree(build_dir)
    build_dir.mkdir(parents=True)

    pkgbuild_src = script_dir / "PKGBUILD"
    pkgbuild_dst = build_dir / "PKGBUILD"
    shutil.copy(pkgbuild_src, pkgbuild_dst)

    # Update version
    content = pkgbuild_dst.read_text()
    lines = []
    for line in content.splitlines():
        if line.startswith("pkgver="):
            lines.append(f"pkgver={version}")
        else:
            lines.append(line)
    pkgbuild_dst.write_text("\n".join(lines) + "\n")

    # Download sources and compute checksums
    print("Downloading sources and computing checksums...")
    license_url = (
        f"https://raw.githubusercontent.com/anomalyco/opencode/v{version}/LICENSE"
    )
    amd64_url = f"https://github.com/anomalyco/opencode/releases/download/v{version}/opencode-desktop-linux-amd64.deb"
    arm64_url = f"https://github.com/anomalyco/opencode/releases/download/v{version}/opencode-desktop-linux-arm64.deb"

    license_tmp = build_dir / "LICENSE.tmp"
    amd64_tmp = build_dir / "amd64.deb.tmp"
    arm64_tmp = build_dir / "arm64.deb.tmp"

    with ThreadPoolExecutor(max_workers=3) as pool:
        pool.submit(download_file, license_url, license_tmp)
        pool.submit(download_file, amd64_url, amd64_tmp)
        pool.submit(download_file, arm64_url, arm64_tmp)

    license_sha = sha256_file(license_tmp)
    amd64_sha = sha256_file(amd64_tmp)
    arm64_sha = sha256_file(arm64_tmp)

    license_tmp.unlink()
    amd64_tmp.unlink()
    arm64_tmp.unlink()

    # Update checksums
    content = pkgbuild_dst.read_text()
    lines = []
    for line in content.splitlines():
        if line.startswith("sha256sums="):
            lines.append(f"sha256sums=('{license_sha}')")
        elif line.startswith("sha256sums_x86_64="):
            lines.append(f"sha256sums_x86_64=('{amd64_sha}')")
        elif line.startswith("sha256sums_aarch64="):
            lines.append(f"sha256sums_aarch64=('{arm64_sha}')")
        else:
            lines.append(line)
    pkgbuild_dst.write_text("\n".join(lines) + "\n")

    print("Updated PKGBUILD with checksums:")
    print(f"  LICENSE: {license_sha}")
    print(f"  amd64:   {amd64_sha}")
    print(f"  arm64:   {arm64_sha}")

    # Build package
    print("Building package...")
    run(["makepkg", "-sf"], cwd=build_dir)

    arch = os.uname().machine
    pkg_file = build_dir / f"opencode-desktop-bin-{version}-1-{arch}.pkg.tar.zst"

    print()
    print(f"Package built: {pkg_file}")
    print()
    print("To install, run:")
    print(f"  sudo pacman -U {pkg_file}")

    return 0


if __name__ == "__main__":
    sys.exit(main())
