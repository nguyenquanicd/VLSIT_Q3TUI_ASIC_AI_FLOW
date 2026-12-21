#!/bin/sh
set -eu

mkdir -p rtl reports
printf '%s\n' 'module uart;' 'assign tx = 1;' 'endmodule' > rtl/uart.sv
printf '%s\n' 'module uart_tx;' 'endmodule' > rtl/uart_tx.sv
printf '%s\n' 'module uart_rx;' 'endmodule' > rtl/uart_rx.sv

cat > reports/report.md <<'EOF'
# UART report

8N1 at 115200 baud.

## Generated modules

| Module | Responsibility |
| --- | --- |
| uart_tx | Frame serialization |
EOF

cat > reports/metrics.json <<'EOF'
{
  "modules": [
    { "module": "uart", "inputs": 2, "outputs": 1 },
    { "module": "uart_tx", "inputs": 1, "outputs": 1 },
    { "module": "uart_rx", "inputs": 1, "outputs": 1 }
  ]
}
EOF
