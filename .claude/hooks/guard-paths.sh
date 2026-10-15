#!/bin/bash
# Охрана путей для субагентов ревизора (RL-8, AG-10). PreToolUse на Edit|Write:
# запрещает запись вне разрешённых префиксов и в запретные файлы.
#   guard-paths.sh --allow docs/ --allow .revizor/        # только эти каталоги
#   guard-paths.sh --deny-protected                       # всё, кроме секретов, политики, хуков, миграций
# Выход 2 — вызов отменён, причина в stderr (документация Claude Code, hooks).
set -u
input=$(cat)
file=$(printf '%s' "$input" | jq -r '.tool_input.file_path // .tool_input.path // empty')
[ -z "$file" ] && exit 0
root="${CLAUDE_PROJECT_DIR:-$PWD}"
case "$file" in
  "$root"/*) rel="${file#"$root"/}" ;;
  /*) rel="$file" ;;
  *) rel="$file" ;;
esac
allow=()
deny_protected=0
while [ $# -gt 0 ]; do
  case "$1" in
    --allow) allow+=("$2"); shift 2 ;;
    --deny-protected) deny_protected=1; shift ;;
    *) shift ;;
  esac
done
if [ ${#allow[@]} -gt 0 ]; then
  ok=0
  for a in "${allow[@]}"; do
    case "$rel" in "$a"*) ok=1 ;; esac
  done
  if [ $ok -eq 0 ]; then
    echo "Запись в $rel запрещена: этому субагенту разрешены только ${allow[*]} (RL-8, политика)." >&2
    exit 2
  fi
fi
if [ $deny_protected -eq 1 ]; then
  case "$rel" in
    .env*|*/.env*|docs/policy/*|.claude/*|scripts/git-hooks/*|server/db.js|server/services/normo/schema.sql|render.yaml|Dockerfile|users.json|data/*|.revizor/schema/*)
      echo "Запись в $rel запрещена ревизору: секреты, боевые настройки, миграции, политика и хуки не правятся агентом (RL-8)." >&2
      exit 2 ;;
  esac
fi
exit 0
