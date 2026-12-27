#!/usr/bin/env bash
# Runs official.py with the Python and the sign-in of the Colab CLI beside this repository.
set -u
D=$(cd "$(dirname "$0")" && pwd)
PY="${COLAB_CLI_PYTHON:-$D/../../../colab-cli/venv/bin/python}"
[ -x "$PY" ] || { echo 'OFFICIAL={"ok":false,"code":"no_cli","message":"the Colab CLI is not installed beside AGORA"}'; exit 1; }
# Forward host proxy settings when provided via ACM_COLAB_PROXY, COLAB_PROXY_PORT, or HTTPS_PROXY.
PROXY_URL="${ACM_COLAB_PROXY:-${HTTPS_PROXY:-${https_proxy:-}}}"
PORT="${COLAB_PROXY_PORT:-}"
if [ -z "$PORT" ] && [ -n "$PROXY_URL" ]; then
  case "$PROXY_URL" in
    http://127.0.0.1:*|http://localhost:*) PORT="${PROXY_URL##*:}"; PORT="${PORT%%/*}" ;;
    *)
      export HTTPS_PROXY="$PROXY_URL" HTTP_PROXY="$PROXY_URL" https_proxy="$PROXY_URL" http_proxy="$PROXY_URL"
      export NO_PROXY=localhost,127.0.0.1,.colab.dev no_proxy=localhost,127.0.0.1,.colab.dev
      ;;
  esac
fi
if [ -n "$PORT" ]; then
  PH=127.0.0.1
  (exec 3<>"/dev/tcp/$PH/$PORT") 2>/dev/null || { PH=$(ip route | awk '/default/ {print $3; exit}'); (exec 3<>"/dev/tcp/$PH/$PORT") 2>/dev/null || PH=; }
  if [ -n "$PH" ]; then
    export HTTPS_PROXY="http://$PH:$PORT" HTTP_PROXY="http://$PH:$PORT" https_proxy="http://$PH:$PORT" http_proxy="http://$PH:$PORT"
    export NO_PROXY=localhost,127.0.0.1,.colab.dev no_proxy=localhost,127.0.0.1,.colab.dev
  fi
fi
exec "$PY" "$D/official.py" "$@"
