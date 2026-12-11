#!/usr/bin/env bash
# 把 platform 打成可在 Mac 上双击打开的 .app。
#
#   bash scripts/package-macos.sh
#
# 产物 dist/飞鹰服务管理端.app：双击即后台起服务并打开浏览器；
# 服务已在运行时再双击只会打开页面（二进制自己会识别端口占用并退出）。
set -euo pipefail
# 这台机器的默认 PATH 缺常用命令，固定一套最稳的基础 PATH
export PATH="/usr/bin:/bin:/usr/sbin:/sbin"

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
APP_NAME="飞鹰服务管理端"
APP="$ROOT/dist/$APP_NAME.app"

echo "==> 编译 release（首次依赖全量编译，几分钟）"
cd "$ROOT"
PATH="$HOME/.cargo/bin:$HOME/.rustup/toolchains/stable-aarch64-apple-darwin/bin:/usr/bin:/bin" \
  CARGO_INCREMENTAL=0 cargo build --release

echo "==> 组装 $APP"
rm -rf "$APP"
mkdir -p "$APP/Contents/MacOS" "$APP/Contents/Resources/bin"
cp "$ROOT/target/release/platform" "$APP/Contents/Resources/bin/platform"
cp -R "$ROOT/frontend" "$APP/Contents/Resources/frontend"
chmod +x "$APP/Contents/Resources/bin/platform"

cat > "$APP/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>飞鹰服务管理端</string>
  <key>CFBundleDisplayName</key><string>飞鹰服务管理端</string>
  <key>CFBundleIdentifier</key><string>com.bytedance.feiying.platform</string>
  <key>CFBundleExecutable</key><string>launch</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>0.1.0</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>LSMinimumSystemVersion</key><string>11.0</string>
  <key>LSUIElement</key><true/>
  <key>NSHighResolutionCapable</key><true/>
</dict>
</plist>
PLIST

# 启动器：把二进制和前端同步到用户目录再跑，data/ 落在这，不写进 .app 包
cat > "$APP/Contents/MacOS/launch" <<'SH'
#!/bin/bash
set -e
HERE="$(cd "$(dirname "$0")" && pwd)"
RES="$HERE/../Resources"
RUN_DIR="$HOME/Library/Application Support/FeiyingPlatform"
mkdir -p "$RUN_DIR"
# 每次双击都同步最新二进制与前端：换新包只要覆盖 .app
/usr/bin/ditto "$RES/bin/platform" "$RUN_DIR/platform" 2>/dev/null || true
chmod +x "$RUN_DIR/platform"
/usr/bin/ditto "$RES/frontend" "$RUN_DIR/frontend" 2>/dev/null || true
export PLATFORM_FRONTEND="$RUN_DIR/frontend"
cd "$RUN_DIR"
nohup "$RUN_DIR/platform" >> "$RUN_DIR/run.log" 2>&1 &
SH
chmod +x "$APP/Contents/MacOS/launch"

# 打包后清掉隔离属性，避免本机首次双击被 Gatekeeper 拦
xattr -dr com.apple.quarantine "$APP" 2>/dev/null || true

echo "✅ 完成：$APP"
echo "   双击打开，或运行：open \"$APP\""
echo "   日志：~/Library/Application Support/FeiyingPlatform/run.log"
echo "   停止：curl -s -X POST http://127.0.0.1:8899/api/shutdown >/dev/null"
