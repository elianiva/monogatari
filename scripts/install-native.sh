#!/usr/bin/env bash
# Installs the C libraries the voice tutor links against: libopus and
# libopusfile from apt, and Discord's libdave (DAVE voice encryption) from its
# prebuilt release into ~/.local. godave v0.3.0 needs libdave v1.1.0.
# CI and the orb setup both run this.
set -euo pipefail

LIBDAVE_VERSION=v1.1.0

if ! pkg-config --exists opus opusfile 2>/dev/null; then
  echo "== libopus"
  sudo apt-get update -qq
  sudo apt-get install -y -qq libopus-dev libopusfile-dev pkg-config unzip >/dev/null
fi

lib="$HOME/.local/lib"
pc="$lib/pkgconfig"
if [ "$(PKG_CONFIG_PATH="$pc" pkg-config --modversion dave 2>/dev/null)" != "$LIBDAVE_VERSION" ]; then
  echo "== libdave $LIBDAVE_VERSION"
  case "$(uname -m)" in aarch64|arm64) arch=ARM64 ;; *) arch=X64 ;; esac
  tmp="$(mktemp -d)"
  curl -fsSL "https://github.com/discord/libdave/releases/download/$LIBDAVE_VERSION/cpp/libdave-Linux-$arch-boringssl.zip" -o "$tmp/libdave.zip"
  mkdir -p "$lib" "$pc" "$HOME/.local/include"
  unzip -j -o -q "$tmp/libdave.zip" include/dave/dave.h -d "$HOME/.local/include"
  unzip -j -o -q "$tmp/libdave.zip" lib/libdave.so -d "$lib"
  rm -rf "$tmp"
  cat > "$pc/dave.pc" <<PC
prefix=$HOME/.local
libdir=\${prefix}/lib
includedir=\${prefix}/include

Name: dave
Description: Discord Audio & Video End-to-End Encryption (DAVE) Protocol
Version: $LIBDAVE_VERSION
Libs: -L\${libdir} -ldave -Wl,-rpath,\${libdir}
Cflags: -I\${includedir}
PC
fi

# On GitHub Actions, later steps find libdave through these variables.
if [ -n "${GITHUB_ENV:-}" ]; then
  echo "PKG_CONFIG_PATH=$pc" >> "$GITHUB_ENV"
  echo "LD_LIBRARY_PATH=$lib" >> "$GITHUB_ENV"
fi
