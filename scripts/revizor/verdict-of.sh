#!/bin/sh
# Вердикт отчёта ревизора для коммита: читает .revizor/reports/<хеш дерева>.json
# прямо из коммита (работает и в bare-репозитории). Печатает одно из:
#   green | yellow | red | none (отчёта нет) | not-gate (режим не release-gate) | invalid
#   scripts/revizor/verdict-of.sh <коммит> [каталог с tree-hash.sh]
set -eu
sha="$1"
here="${2:-$(dirname "$0")}"
tree=$(sh "$here/tree-hash.sh" "$sha")
if ! git cat-file -e "$sha:.revizor/reports/$tree.json" 2>/dev/null; then echo "none $tree"; exit 0; fi
git show "$sha:.revizor/reports/$tree.json" | node -e '
let s = ""; process.stdin.on("data", (d) => { s += d; }).on("end", () => {
  try { const r = JSON.parse(s); console.log((r.mode === "release-gate" ? r.verdict : "not-gate") + " " + process.argv[1] + " " + (r.createdAt || "") + " круг " + (r.round || "?")); }
  catch { console.log("invalid " + process.argv[1]); }
});' "$tree"
