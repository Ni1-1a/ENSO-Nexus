#!/bin/sh
# Хеш дерева кода без каталога отчётов — тот же алгоритм, что в tree-hash.js
# (CH-21): по каждому файлу строка "<mode> <path> <blob>", сортировка по пути
# побайтно, sha1. Работает и в обычном, и в bare-репозитории (хуки на сервере).
#   scripts/revizor/tree-hash.sh <коммит или дерево>      (по умолчанию HEAD)
set -eu
ref="${1:-HEAD}"
if command -v sha1sum >/dev/null 2>&1; then SHA="sha1sum"; else SHA="shasum -a 1"; fi
LC_ALL=C git ls-tree -r --full-tree "$ref" \
  | awk -F'\t' '$2 !~ /^\.revizor\/reports\// { split($1, m, " "); print m[1] " " $2 " " m[3] }' \
  | LC_ALL=C sort -t' ' -k2,2 \
  | $SHA | cut -c1-40
