#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUILD_DIR="${TMPDIR:-/tmp}/opencode-desktop-build"

usage() {
  echo "Usage: $0 [VERSION]"
  echo ""
  echo "Build and install opencode-desktop from the Arch PKGBUILD."
  echo ""
  echo "If VERSION is not provided, fetches the latest release version."
  echo ""
  echo "Examples:"
  echo "  $0           # Build latest version"
  echo "  $0 1.1.60    # Build specific version"
  exit 1
}

get_latest_version() {
  curl -fsSL "https://api.github.com/repos/anomalyco/opencode/releases/latest" |
    jq -r '.tag_name // empty' | sed 's/^v//'
}

main() {
  local version="${1:-}"

  if [[ "$version" == "-h" || "$version" == "--help" ]]; then
    usage
  fi

  if [[ -z "$version" ]]; then
    echo "Fetching latest version..."
    version=$(get_latest_version)
    if [[ -z "$version" ]]; then
      echo "Error: Could not fetch latest version" >&2
      exit 1
    fi
  fi

  echo "Building opencode-desktop v${version}"

  rm -rf "$BUILD_DIR"
  mkdir -p "$BUILD_DIR"
  cp "$SCRIPT_DIR/PKGBUILD" "$BUILD_DIR/"
  cd "$BUILD_DIR"

  # Update version in PKGBUILD
  sed -i "s/^pkgver=.*/pkgver=${version}/" PKGBUILD

  # Download sources and compute checksums
  echo "Downloading sources and computing checksums..."

  local license_url="https://raw.githubusercontent.com/anomalyco/opencode/v${version}/LICENSE"
  local amd64_url="https://github.com/anomalyco/opencode/releases/download/v${version}/opencode-desktop-linux-amd64.deb"
  local arm64_url="https://github.com/anomalyco/opencode/releases/download/v${version}/opencode-desktop-linux-arm64.deb"

  curl -fsSL "$license_url" -o LICENSE.tmp &
  curl -fsSL "$amd64_url" -o amd64.deb.tmp &
  curl -fsSL "$arm64_url" -o arm64.deb.tmp &
  wait

  local license_sha=$(sha256sum LICENSE.tmp | cut -d' ' -f1)
  local amd64_sha=$(sha256sum amd64.deb.tmp | cut -d' ' -f1)
  local arm64_sha=$(sha256sum arm64.deb.tmp | cut -d' ' -f1)

  rm -f LICENSE.tmp amd64.deb.tmp arm64.deb.tmp

  # Update checksums in PKGBUILD
  sed -i "s/^sha256sums=.*/sha256sums=('${license_sha}')/" PKGBUILD
  sed -i "s/^sha256sums_x86_64=.*/sha256sums_x86_64=('${amd64_sha}')/" PKGBUILD
  sed -i "s/^sha256sums_aarch64=.*/sha256sums_aarch64=('${arm64_sha}')/" PKGBUILD

  echo "Updated PKGBUILD with checksums:"
  echo "  LICENSE: ${license_sha}"
  echo "  amd64:   ${amd64_sha}"
  echo "  arm64:   ${arm64_sha}"

  # Build the package
  echo "Building package..."
  makepkg -sf

  # Install
  local pkg_file="opencode-desktop-bin-${version}-1-$(uname -m).pkg.tar.zst"
  echo ""
  echo "Package built: ${BUILD_DIR}/${pkg_file}"
  echo ""
  echo "To install, run:"
  echo "  sudo pacman -U ${BUILD_DIR}/${pkg_file}"
}

main "$@"
