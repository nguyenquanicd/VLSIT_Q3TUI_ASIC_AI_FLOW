#!/bin/sh
set -eu

mkdir -p reports netlist
cat > reports/synth.md <<'EOF'
<!-- section: area-budget -->
# Area budget

1,284 cells used of 1,500 allowed.

<!-- section: clock-constraints -->
# Clock constraints

Clock `clk` targets 100 MHz. Check the generated divider.

<!-- section: reset-fanout -->
# Reset fanout

Reset drives 46 registers. Confirm buffer insertion.
EOF

{
  printf '{"modules":['
  for i in $(seq 0 31); do
    if [ "$i" -ne 0 ]; then printf ','; fi
    printf '{"module":"uart_bank_%02d","cells":%d,"registers":%d}' "$i" "$((24 + i))" "$((8 + i))"
  done
  printf ']}\n'
} > reports/utilization.json

printf '%s\n' 'module uart;' 'endmodule' > netlist/uart.v
: > netlist/empty.txt
printf '\000\001\002' > netlist/uart.bin
printf '%s\n' 'UART synthesis report generated'
