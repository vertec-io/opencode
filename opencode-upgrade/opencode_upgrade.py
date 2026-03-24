#!/usr/bin/env python3
"""
Upgrade opencode-desktop on Arch Linux.

This tool:
1. Stops the opencode systemd service
2. Builds and installs the desktop package (includes CLI at /usr/bin/opencode-cli)
3. Restarts the service

Run with: sudo opencode-upgrade [VERSION]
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


PKGBUILD_TEMPLATE = """\
# Maintainer: OpenCode <support@opencode.ai>
pkgname=opencode-desktop-bin
pkgver={version}
pkgrel=1
pkgdesc="OpenCode desktop client"
arch=('x86_64' 'aarch64')
url="https://opencode.ai"
license=('MIT')
provides=('opencode-desktop' 'opencode')
conflicts=('opencode-desktop' 'opencode' 'opencode-bin')
depends=('gtk3' 'webkit2gtk-4.1' 'hicolor-icon-theme' 'gst-plugins-good')
options=('!strip' '!debug')

source=("LICENSE::https://raw.githubusercontent.com/anomalyco/opencode/v${{pkgver}}/LICENSE")
source_x86_64=("opencode-desktop-${{pkgver}}-linux-amd64.deb::https://github.com/anomalyco/opencode/releases/download/v${{pkgver}}/opencode-desktop-linux-amd64.deb")
source_aarch64=("opencode-desktop-${{pkgver}}-linux-arm64.deb::https://github.com/anomalyco/opencode/releases/download/v${{pkgver}}/opencode-desktop-linux-arm64.deb")
sha256sums=('{license_sha}')
sha256sums_x86_64=('{amd64_sha}')
sha256sums_aarch64=('{arm64_sha}')

package() {{
  local debfile
  case "$CARCH" in
    x86_64) debfile="opencode-desktop-${{pkgver}}-linux-amd64.deb" ;;
    aarch64) debfile="opencode-desktop-${{pkgver}}-linux-arm64.deb" ;;
  esac

  bsdtar -xf "${{srcdir}}/${{debfile}}" -C "${{srcdir}}" data.tar.gz control.tar.gz
  bsdtar -xf "${{srcdir}}/data.tar.gz" -C "${{pkgdir}}"
  install -Dm644 "${{srcdir}}/LICENSE" "${{pkgdir}}/usr/share/licenses/${{pkgname}}/LICENSE"

  # Create opencode symlink to opencode-cli
  ln -s opencode-cli "${{pkgdir}}/usr/bin/opencode"
}}
"""


def run(cmd: list[str], check: bool = True, **kwargs) -> subprocess.CompletedProcess:
    return subprocess.run(cmd, check=check, **kwargs)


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


def get_sudo_user() -> str | None:
    return os.environ.get("SUDO_USER")


def run_as_user(
    cmd: list[str], user: str | None = None, **kwargs
) -> subprocess.CompletedProcess:
    if user:
        return run(["sudo", "-u", user] + cmd, **kwargs)
    return run(cmd, **kwargs)


def build_desktop(version: str, sudo_user: str | None) -> Path:
    build_dir = Path(tempfile.gettempdir()) / "opencode-desktop-build"
    if build_dir.exists():
        shutil.rmtree(build_dir)
    build_dir.mkdir(parents=True)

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

    # Write PKGBUILD with checksums
    pkgbuild_dst = build_dir / "PKGBUILD"
    pkgbuild_dst.write_text(
        PKGBUILD_TEMPLATE.format(
            version=version,
            license_sha=license_sha,
            amd64_sha=amd64_sha,
            arm64_sha=arm64_sha,
        )
    )

    print("Updated PKGBUILD with checksums:")
    print(f"  LICENSE: {license_sha}")
    print(f"  amd64:   {amd64_sha}")
    print(f"  arm64:   {arm64_sha}")

    # Build package (must not run as root)
    print("Building package...")
    if sudo_user:
        run(["chown", "-R", sudo_user, str(build_dir)])
        run_as_user(["makepkg", "-sf"], user=sudo_user, cwd=build_dir)
    else:
        run(["makepkg", "-sf"], cwd=build_dir)

    arch = os.uname().machine
    return build_dir / f"opencode-desktop-bin-{version}-1-{arch}.pkg.tar.zst"


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Upgrade opencode-desktop on Arch Linux",
        formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog="""
Examples:
  sudo opencode-upgrade           # Upgrade to latest version
  sudo opencode-upgrade 1.2.14    # Upgrade to specific version
  sudo opencode-upgrade --no-service  # Don't restart systemd service
""",
    )
    parser.add_argument(
        "version", nargs="?", help="Version to install (default: latest)"
    )
    parser.add_argument(
        "--no-service", action="store_true", help="Don't stop/start systemd service"
    )
    args = parser.parse_args()

    sudo_user = get_sudo_user()

    if os.geteuid() != 0:
        print("This script must be run as root (use sudo)", file=sys.stderr)
        return 1

    if not sudo_user:
        print("Warning: SUDO_USER not set, makepkg may fail", file=sys.stderr)

    version = args.version
    if not version:
        print("Fetching latest version...")
        version = get_latest_version()
        if not version:
            print("Error: Could not fetch latest version", file=sys.stderr)
            return 1

    print(f"Upgrading opencode-desktop to v{version}")

    if not args.no_service:
        print("Stopping opencode service...")
        run(["systemctl", "stop", "opencode.service"], check=False)

    try:
        pkg_file = build_desktop(version, sudo_user)
        print(f"\nPackage built: {pkg_file}")
        print("Installing package...")
        run(["pacman", "-U", "--noconfirm", str(pkg_file)])
    finally:
        if not args.no_service:
            print("Starting opencode service...")
            run(["systemctl", "start", "opencode.service"], check=False)

    print("\nUpgrade complete!")
    return 0


if __name__ == "__main__":
    sys.exit(main())
