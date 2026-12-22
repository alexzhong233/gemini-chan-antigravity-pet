#!/bin/sh
# Antigravity may start with a minimal GUI PATH; avoid spawning Electron helpers.
script_dir=${0%/*}
case "${GEMINI_CHAN_DATA_DIR:-}" in
  /*) runtime=$GEMINI_CHAN_DATA_DIR ;;
  *) runtime="${HOME:-}/.antigravity-gemini-chan" ;;
esac

if [ -S "$runtime/hook.sock" ]; then
  if [ -x "$runtime/desktop-runtime/bin/fast-hook" ]; then
    "$runtime/desktop-runtime/bin/fast-hook" "$runtime/hook.sock" 58
    rc=$?
    [ "$rc" -eq 0 ] && exit 0
    # Only fall back to Node if fast-hook failed BEFORE consuming stdin (75=connect, 126/127=exec).
    [ "$rc" -eq 75 ] || [ "$rc" -eq 126 ] || [ "$rc" -eq 127 ] || exit 0
  elif [ -x "$script_dir/fast-hook" ]; then
    "$script_dir/fast-hook" "$runtime/hook.sock" 58
    rc=$?
    [ "$rc" -eq 0 ] && exit 0
    [ "$rc" -eq 75 ] || [ "$rc" -eq 126 ] || [ "$rc" -eq 127 ] || exit 0
  fi
fi

installed_node=""
if [ -r "$runtime/node-path" ]; then
  IFS= read -r installed_node < "$runtime/node-path"
  case "$installed_node" in
    /*)
      if [ -x "$installed_node" ] && [ "${installed_node##*/}" = "node" ]; then
        exec "$installed_node" "$script_dir/hook-bridge.mjs"
      fi
      ;;
  esac
fi

run_node() {
  case "$1" in /*) ;; *) return ;; esac
  [ -x "$1" ] || return
  [ "${1##*/}" = "node" ] || return
  version=$("$1" --version 2>/dev/null) || return
  major=${version#v}
  major=${major%%.*}
  case "$major" in ''|*[!0-9]*) return ;; esac
  [ "$major" -ge 20 ] || return
  (mkdir -p "$runtime" && umask 077 && printf '%s\n' "$1" > "$runtime/node-path.tmp.$$" && mv "$runtime/node-path.tmp.$$" "$runtime/node-path") 2>/dev/null || true
  exec "$1" "$script_dir/hook-bridge.mjs"
}

run_node "$(command -v node 2>/dev/null)"
run_node /opt/homebrew/bin/node
run_node /usr/local/bin/node

for node_path in \
  "${NVM_DIR:-"${HOME:-}/.nvm"}"/versions/node/*/bin/node \
  "${VOLTA_HOME:-"${HOME:-}/.volta"}"/bin/node \
  "${FNM_DIR:-"${HOME:-}/.fnm"}"/node-versions/*/installation/bin/node \
  "${XDG_DATA_HOME:-"${HOME:-}/.local/share"}"/fnm/node-versions/*/installation/bin/node \
  "${HOME:-}/Library/Application Support/fnm"/node-versions/*/installation/bin/node; do
  run_node "$node_path"
done

case "${installed_node:-}" in
  /*)
    if [ -x "$installed_node" ]; then
      ELECTRON_RUN_AS_NODE=1 exec "$installed_node" "$script_dir/hook-bridge.mjs"
    fi
    ;;
esac
exit 0
