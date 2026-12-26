#!/usr/bin/env bash
# Exercise the standalone Linux binary in two independent pseudo-terminals.
set -euo pipefail
exe=$(realpath dist/q3studio)
fixture=$(realpath tests/fixtures/flows/chip)
temp_root=${TMPDIR:-/tmp}
if [[ "$temp_root" != /* ]]; then
  echo 'TMPDIR must be an absolute directory for the standalone check.' >&2
  exit 1
fi
temp_root=$(realpath -e -- "$temp_root")
sandbox=$(mktemp -d -- "${temp_root%/}/q3-release-XXXXXXXX")
cleanup() {
  if [[ -n "$first" ]]; then kill "$first" 2>/dev/null || true; fi
  if [[ -n "$second" ]]; then kill "$second" 2>/dev/null || true; fi
  wait || true
  cd /
  rm -rf -- "$sandbox"
}
first='' second=''
trap cleanup EXIT
isolated() {
  env -i HOME="$sandbox" Q3STUDIO_HOME="$sandbox/home" TMPDIR="$sandbox" PATH=/usr/bin:/bin \
    LANG=C.UTF-8 TERM=xterm-256color Q3_TEST_EXE="$exe" "$@"
}
cp "$exe" "$sandbox/q3studio"
exe="$sandbox/q3studio"
cd -P -- "$sandbox"
isolated "$exe" >help
grep -q -- '--open-tui' help
missing_status=0
isolated timeout --kill-after=2 5 "$exe" --open-tui >missing 2>&1 || missing_status=$?
if [[ "$missing_status" -ne 1 ]]; then
  echo "Expected missing-project exit 1, got $missing_status." >&2
  cat missing >&2
  exit 1
fi
grep -qF 'No Q3 Studio project found.' missing
grep -q 'q3studio init' missing
test ! -e .q3studio
echo keep >.gitignore
isolated "$exe" init .
grep -qx keep .gitignore
cp .gitignore expected
cp -R "$fixture"/{flows,stages,steps} .q3studio/
printf 'module chip;\nendmodule\n' >chip.sv
isolated "$exe" init .
cmp expected .gitignore
for kind in flows stages steps; do
  diff -r "$fixture/$kind" ".q3studio/$kind"
done
# Match the launcher's fixed lock directory and canonical project path.
lock="/tmp/q3studio-$(id -u)/$(printf %s "$PWD" | sha256sum | cut -c1-32).lock"
mkdir rtl
cd rtl
wait_for() {
  for _ in {1..150}; do
    if grep -aFq -- "$2" "$1" 2>/dev/null; then return 0; fi
    sleep 0.1
  done
  echo "Timed out waiting for $2 in $1" >&2
  return 1
}
run_ui() {
  exec timeout 55 env -i HOME="$sandbox" Q3STUDIO_HOME="$sandbox/home" TMPDIR="$sandbox" PATH=/usr/bin:/bin \
    LANG=C.UTF-8 TERM=xterm-256color Q3_TEST_EXE="$exe" \
    script -qefc 'stty rows 35 cols 130; exec "$Q3_TEST_EXE" --open-tui' "$1" >/dev/null
}
mkfifo manager.in observer.in
exec 3<>manager.in 4<>observer.in
run_ui manager <&3 &
first=$!
wait_for manager Q3Studio
wait_for manager Home
run_ui observer <&4 &
second=$!
wait_for observer 'Read-only project'
printf '\003' >&4
wait "$second"
second=''
printf '\003' >&3
wait "$first"
first=''
test -f "$lock"
flock --timeout 35 "$lock" true
test ! -e .q3studio

# Discovery above used the parent; explicit init must use this directory.
printf '# keep rtl ignore\n' >.gitignore
isolated timeout --kill-after=2 5 "$exe" init . >init
grep -qxF "Initialized Q3 Studio in $PWD" init
test -d .q3studio
grep -qxF '# keep rtl ignore' .gitignore
grep -qxF '.q3studio/state/' .gitignore
grep -qxF '.q3studio/sites/' .gitignore
cmp ../expected ../.gitignore
for kind in flows stages steps; do
  diff -r "$fixture/$kind" "../.q3studio/$kind"
done
nested_lock="${lock%/*}/$(printf %s "$PWD" | sha256sum | cut -c1-32).lock"
test ! -e "$nested_lock"
flock --timeout 35 "$lock" true
echo 'Standalone CLI, chip definition preservation, enclosing discovery, read-only TUI and nested rtl initialization passed.'
