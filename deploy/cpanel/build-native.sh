#!/bin/bash
# Builds better-sqlite3 for Node inside rockylinux:8 (glibc 2.28, same as CloudLinux 8 cPanel hosts).
# The prebuilt prebuilds/linux-x64.node needs glibc 2.29 and the host gcc 8.5 cannot compile C++20.
# Run from the repo root (see docs/deploy-cpanel.md, section 6.2):
#   mkdir -p deploy/cpanel/native-out
#   docker run --rm --platform linux/amd64 -e NODE_VERSION=22.23.4 -v "$PWD:/src:ro" \
#     -v "$PWD/deploy/cpanel/native-out:/out" -v "$PWD/deploy/cpanel/build-native.sh:/build.sh:ro" \
#     rockylinux:8 bash /build.sh
# Output: deploy/cpanel/native-out/better_sqlite3.node (upload it as prebuilds/linux-x64.node on the host).
set -euo pipefail
NODE_VERSION="${NODE_VERSION:-22.23.4}"
dnf -y -q install gcc-toolset-12-gcc-c++ gcc-toolset-12-binutils make python3.11 xz tar findutils >/dev/null
curl -fsSL "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-x64.tar.xz" | tar -xJ -C /opt
export PATH="/opt/node-v${NODE_VERSION}-linux-x64/bin:$PATH"
mkdir /b && cp /src/package.json /src/package-lock.json /b/ && cd /b
npm ci --omit=dev --ignore-scripts --silent
cd node_modules/better-sqlite3
source /opt/rh/gcc-toolset-12/enable
export LDFLAGS="-static-libstdc++ -static-libgcc"   # host libstdc++ is older than gcc 12's
npx --yes node-gyp rebuild --release --force_build=1 --python=/usr/bin/python3.11 >/tmp/gyp.log 2>&1 \
  || { tail -30 /tmp/gyp.log; exit 1; }
cp build/Release/better_sqlite3.node /out/
echo "--- highest glibc symbol versions needed (must be <= 2.28):"
objdump -T build/Release/better_sqlite3.node | grep -o 'GLIBC_[0-9.]*' | sort -uV | tail -3
# better-sqlite3 loads prebuilds/ before build/Release, so test by replacing the prebuilt file.
cp build/Release/better_sqlite3.node prebuilds/linux-x64.node
cd /b && node -e "const D=require('better-sqlite3');const d=new D(':memory:');console.log('LOAD OK',d.prepare('select sqlite_version() v').get())"
