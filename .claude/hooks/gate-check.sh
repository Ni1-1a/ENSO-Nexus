#!/bin/bash
# Хук Claude Code (PreToolUse на Bash): перехватывает git push на сервер и
# отменяет его, если в пушимом коммите нет отчёта ревизора с зелёным вердиктом
# release-gate (RL-1, CH-21). Пуш на другие remote (GitHub) не трогается.
# Выход 2 отменяет команду; причина — в JSON и в stderr (документация hooks).
set -u
input=$(cat)
cmd=$(printf '%s' "$input" | jq -r '.tool_input.command // empty' 2>/dev/null)
[ -z "$cmd" ] && exit 0
seg=$(printf '%s' "$cmd" | grep -oE '(^|[;&|[:space:]])git[[:space:]]+(-[^[:space:]]+[[:space:]]+)*push[^;&|]*' | head -1)
[ -z "$seg" ] && exit 0
root="${CLAUDE_PROJECT_DIR:-$(git rev-parse --show-toplevel 2>/dev/null || pwd)}"
server=$(git -C "$root" config --get revizor.serverremote 2>/dev/null || echo vps)
args=$(printf '%s' "$seg" | sed -E 's/.*push//')
remote=""; refspec=""
for t in $args; do
  case "$t" in -*) continue ;; esac
  if [ -z "$remote" ]; then remote="$t"; elif [ -z "$refspec" ]; then refspec="$t"; fi
done
if [ -z "$remote" ]; then
  cur=$(git -C "$root" branch --show-current 2>/dev/null)
  remote=$(git -C "$root" config --get remote.pushDefault 2>/dev/null || git -C "$root" config --get "branch.$cur.remote" 2>/dev/null || echo origin)
fi
url=$(git -C "$root" remote get-url "$remote" 2>/dev/null || echo "")
case "$remote" in
  "$server") ;;
  *) case "$url" in *"/opt/enso.git"*) ;; *) exit 0 ;; esac ;;
esac
local_ref=${refspec%%:*}
[ -z "$local_ref" ] && local_ref=HEAD
deny() {
  reason="$1"
  jq -n --arg r "$reason" '{hookSpecificOutput:{hookEventName:"PreToolUse",permissionDecision:"deny",permissionDecisionReason:$r}}'
  printf '%s\n' "$reason" >&2
  exit 2
}
sha=$(git -C "$root" rev-parse --verify "$local_ref^{commit}" 2>/dev/null) || deny "Пуш на сервер отменён: не удалось понять, какой коммит пушится ($local_ref). Укажите ветку явно: git push $server <ветка>."
v=$(cd "$root" && sh scripts/revizor/verdict-of.sh "$sha" scripts/revizor 2>/dev/null || echo "error")
verdict=${v%% *}; rest=${v#* }
case "$verdict" in
  green) exit 0 ;;
  none) deny "Пуш на сервер отменён (RL-1): в коммите $(printf '%s' "$sha" | cut -c1-7) нет отчёта ревизора .revizor/reports/${rest%% *}.json. Запустите /release-gate, добейтесь зелёного вердикта и закоммитьте отчёт вместе с кодом." ;;
  *) deny "Пуш на сервер отменён (RL-2): вердикт отчёта для коммита $(printf '%s' "$sha" | cut -c1-7) — «$verdict», публикация разрешена только при зелёном. Снять блокировку может только владелец платформы (RL-10)." ;;
esac
