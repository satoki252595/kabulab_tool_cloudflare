#!/usr/bin/env bash
# SSH 先の Linux (nipogi) で、優待の直近化を月 1 回動かす。Mac では動かさない。
#   登録 (冪等。ほかの行は残す): bash scripts/ops/yutai-monthly-host.sh install
#   解除:                       bash scripts/ops/yutai-monthly-host.sh uninstall
#   読むだけの確認:             bash scripts/ops/yutai-monthly-host.sh preview
# 作業場所と記録は ~/kabulab-yutai-monthly/<日時>/ (掲載文を含むので非公開・700)。
set -euo pipefail
[ "$(uname -s)" = Linux ] || { echo "SSH 先の Linux でだけ動かします" >&2; exit 1; }
repo="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
root="$HOME/kabulab-yutai-monthly"
tag="# kabulab-cf-yutai-monthly"
export PATH="/nix/var/nix/profiles/default/bin:/usr/local/bin:/usr/bin:/bin"
export TZ=Asia/Tokyo
umask 077
mkdir -p "$root"
others() { crontab -l 2>/dev/null | grep -vF "$tag" || true; }

case "${1:-}" in
  install)
    crontab -l > "$root/crontab-backup-$(date +%Y%m%dT%H%M%S)" 2>/dev/null || true
    # 決算発表が集まる時期 (中旬) の後で、月末の権利付最終日より前。
    { others; echo "0 13 20 * * /bin/bash $repo/scripts/ops/yutai-monthly-host.sh run >> $root/run.log 2>&1 $tag"; } | crontab -
    crontab -l | grep -F "$tag" ;;
  uninstall) others | crontab - ;;
  run | preview)
    exec 9> "$root/lock"
    flock -n 9 || { echo "前の回がまだ動いています" >&2; exit 1; }
    echo "── $(date '+%F %T') $1"
    cd "$repo"
    [ "$(git branch --show-current)" = main ] && [ -z "$(git status --porcelain)" ] || { echo "main がきれいではありません" >&2; exit 1; }
    git pull -q --ff-only origin main
    args=(--dir "$root/$(date +%Y%m%dT%H%M%S)" --muse "$HOME/.local/bin/muse")
    [ "$1" = run ] && args+=(--execute --site https://kabulab-cf.satoki252595.workers.dev/otakara-yutai)
    nix develop --command bash -c 'pnpm install --frozen-lockfile --silent && exec pnpm -s yutai:monthly "$@"' _ "${args[@]}" ;;
  *) echo "使い方: $0 <install|uninstall|run|preview>" >&2; exit 2 ;;
esac
