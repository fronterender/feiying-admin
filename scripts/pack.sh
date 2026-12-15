#!/usr/bin/env bash
# 按功能模块打包。
#
#   bash scripts/pack.sh                       # 全量（所有模块）
#   bash scripts/pack.sh light                 # 只打飞书灯控
#   bash scripts/pack.sh light,blessing        # 打两个模块
#   bash scripts/pack.sh light --debug         # 用 debug 构建（自己调试用，不打 tar）
#   bash scripts/pack.sh light --single        # 单个可执行文件：前端编进二进制，不带 frontend/
#   bash scripts/pack.sh light --app           # 额外产出 macOS .app
#
# 产物：dist/platform-<模块或 full>/  +  dist/platform-<模块>-<平台>.tar.gz
# 包里的二进制只注册选中的模块：模块广场只显示它们，其余模块的接口全部 404。
#
# 可用模块名（也等于 Cargo feature 名）：
#   light      飞书灯控
#   liman      理文提单（LM 账号登录 + 自带 MCP 服务）
#   pdf        PDF 批注（仿 WPS 划词高亮 + 引线批注）
#   blessing   祝福卡片
#   audit_app  应用审计
#   file_view  文件查看
#   ai_usage   AI 用量
#   logs       日志检索
#   stubs      占位卡片（数据报表/权限管理/消息通知/接口调试）
set -euo pipefail
export PATH="/usr/bin:/bin:/usr/sbin:/sbin"

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "${ROOT}"

MODS_RAW="${1:-}"
shift || true

MODE="release"
MAKE_APP="0"
SINGLE="0"
for arg in "$@"; do
  case "${arg}" in
    --debug) MODE="debug" ;;
    --app) MAKE_APP="1" ;;
    --single) SINGLE="1" ;;
    *) echo "未知参数：${arg}"; exit 1 ;;
  esac
done

ALL_MODULES="light liman pdf blessing audit_app file_view ai_usage logs stubs"

zh_name() {
  case "$1" in
    light) echo "飞书灯控" ;;
    liman) echo "理文提单" ;;
    pdf) echo "PDF 批注" ;;
    blessing) echo "祝福卡片" ;;
    audit_app) echo "应用审计" ;;
    file_view) echo "文件查看" ;;
    ai_usage) echo "AI 用量" ;;
    logs) echo "日志检索" ;;
    stubs) echo "占位卡片" ;;
    *) echo "$1" ;;
  esac
}

# ---- 解析模块清单 ----
if [ -z "${MODS_RAW}" ] || [ "${MODS_RAW}" = "all" ] || [ "${MODS_RAW}" = "full" ]; then
  MODS="${ALL_MODULES}"
  SUFFIX="full"
  FEATURES="all-modules"
else
  MODS="$(echo "${MODS_RAW}" | tr ',' ' ')"
  for m in ${MODS}; do
    if ! echo " ${ALL_MODULES} " | /usr/bin/grep -q " ${m} "; then
      echo "❌ 未知模块：${m}"
      echo "   可选：${ALL_MODULES}"
      exit 1
    fi
  done
  SUFFIX="$(echo "${MODS}" | tr ' ' '-')"
  FEATURES="${MODS}"
fi

# 单文件模式：把 frontend/ 编进二进制，产物不带 frontend 目录
[ "${SINGLE}" = "1" ] && FEATURES="${FEATURES},embed-frontend"

echo "==> 模块：$(for m in ${MODS}; do printf '%s(%s) ' "${m}" "$(zh_name "${m}")"; done)"
echo "==> 构建：${MODE}，features = ${FEATURES}"

if [ "${MODE}" = "release" ]; then
  PATH="${HOME}/.cargo/bin:${HOME}/.rustup/toolchains/stable-aarch64-apple-darwin/bin:/usr/bin:/bin" \
    CARGO_INCREMENTAL=0 cargo build --release --no-default-features --features "${FEATURES}"
  BIN="${ROOT}/target/release/platform"
else
  PATH="${HOME}/.cargo/bin:${HOME}/.rustup/toolchains/stable-aarch64-apple-darwin/bin:/usr/bin:/bin" \
    CARGO_INCREMENTAL=0 cargo build --no-default-features --features "${FEATURES}"
  BIN="${ROOT}/target/debug/platform"
fi

PLAT="$(uname -s | tr 'A-Z' 'a-z')-$(uname -m)"
OUT_NAME="platform-${SUFFIX}"
OUT="${ROOT}/dist/${OUT_NAME}"

echo "==> 组装 ${OUT}"
rm -rf "${OUT}"
mkdir -p "${OUT}"
cp "${BIN}" "${OUT}/platform"
chmod +x "${OUT}/platform"
# 前端整目录带上：js 之间互相引用，缺文件会 404；模块是否可见由后端 /api/modules 决定
# 单文件模式已把前端编进二进制，不带目录
[ "${SINGLE}" = "1" ] || cp -R "${ROOT}/frontend" "${OUT}/frontend"

{
  echo "飞鹰服务管理端 —— 模块打包"
  echo ""
  echo "包含模块："
  for m in ${MODS}; do echo "  - ${m}  $(zh_name "${m}")"; done
  echo ""
  echo "启动："
  echo "  ./platform                # 默认 8899 端口"
  echo "  PLATFORM_PORT=9000 ./platform"
  echo ""
  if [ "${SINGLE}" = "1" ]; then
    echo "前端已编进二进制，只需这一个文件即可运行。"
    echo "数据写在二进制同目录的 .platform_data/"
  else
    echo "platform 必须和 frontend/ 目录放在一起。"
  fi
  echo ""
  echo "未包含的模块在界面上不会出现，对应接口返回 404。"
} > "${OUT}/README.txt"

if [ "${MODE}" = "release" ]; then
  TAR="${ROOT}/dist/${OUT_NAME}-${PLAT}.tar.gz"
  echo "==> 打 tar：${TAR}"
  rm -f "${TAR}"
  ( cd "${ROOT}/dist" && tar czf "${TAR}" "${OUT_NAME}" )
  echo "    $(/usr/bin/du -h "${TAR}" | /usr/bin/awk '{print $1}')"
fi

# ---- 可选：macOS .app ----
if [ "${MAKE_APP}" = "1" ]; then
  APP_NAME="飞鹰服务管理端"
  [ "${SUFFIX}" != "full" ] && APP_NAME="${APP_NAME}-${SUFFIX}"
  APP="${ROOT}/dist/${APP_NAME}.app"
  echo "==> 组装 ${APP}"
  rm -rf "${APP}"
  mkdir -p "${APP}/Contents/MacOS" "${APP}/Contents/Resources/bin"
  cp "${BIN}" "${APP}/Contents/Resources/bin/platform"
  [ "${SINGLE}" = "1" ] || cp -R "${ROOT}/frontend" "${APP}/Contents/Resources/frontend"
  chmod +x "${APP}/Contents/Resources/bin/platform"

  cat > "${APP}/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>${APP_NAME}</string>
  <key>CFBundleDisplayName</key><string>${APP_NAME}</string>
  <key>CFBundleIdentifier</key><string>com.bytedance.feiying.platform$( [ "${SUFFIX}" != "full" ] && echo ".${SUFFIX}" )</string>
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

  cat > "${APP}/Contents/MacOS/launch" <<'SH'
#!/bin/bash
set -e
HERE="$(cd "$(dirname "$0")" && pwd)"
RES="${HERE}/../Resources"
RUN_DIR="${HOME}/Library/Application Support/FeiyingPlatform"
mkdir -p "${RUN_DIR}"
/usr/bin/ditto "${RES}/bin/platform" "${RUN_DIR}/platform" 2>/dev/null || true
chmod +x "${RUN_DIR}/platform"
/usr/bin/ditto "${RES}/frontend" "${RUN_DIR}/frontend" 2>/dev/null || true
export PLATFORM_FRONTEND="${RUN_DIR}/frontend"
cd "${RUN_DIR}"
nohup "${RUN_DIR}/platform" >> "${RUN_DIR}/run.log" 2>&1 &
SH
  chmod +x "${APP}/Contents/MacOS/launch"
  xattr -dr com.apple.quarantine "${APP}" 2>/dev/null || true
  echo "✅ .app：${APP}"
fi

echo ""
echo "✅ 完成：${OUT}"
echo "   启动：${OUT}/platform"
[ "${MODE}" = "release" ] && echo "   压缩包：${ROOT}/dist/${OUT_NAME}-${PLAT}.tar.gz"
