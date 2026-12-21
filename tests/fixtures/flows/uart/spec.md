<!-- section: frame-format -->
# Frame format

**8 data bits**, no parity, 1 stop bit (`8N1`).

Send the least significant bit first. A frame starts with TX low and ends with TX high.

```wavedrom
{signal: [
  {name: "baud_clk", wave: "p........."},
  {name: "TX", wave: "0101001011"},
  {name: "frame", wave: "==========", data: "ST D0 D1 D2 D3 D4 D5 D6 D7 SP"},
  {name: "data", wave: "z=.......x", data: ["0xA5"]}
]}
```

<!-- section: baud-rate -->
## Baud rate

Transmit and receive at **115200 baud** with a 100 MHz input clock.

```wavedrom
{signal:[{name:"sample_clk",wave:"p...",period:2}]}
```

<!-- section: control-signals -->
# Control signals

<!-- section: reset -->
## Reset

Hold TX high while reset is asserted. Discard a partially received frame and clear `rx_valid`.

```mermaid
block
columns 2
rst["Reset"] tx["TX"]
rst --> tx
```

<!-- section: transmit-handshake -->
## Transmit handshake

Capture `tx_data` only when both handshake signals are high on a rising edge.

```systemverilog
assign tx_accept = tx_valid && tx_ready;
```

<!-- section: receiver-checks -->
# Receiver checks

<!-- section: receive-errors -->
## Receive errors

| Condition        | Required response                |
| ---------------- | -------------------------------- |
| Invalid stop bit | Drop byte and flag framing error |
| Unread byte      | Keep old byte and flag overrun   |

<!-- section: verification-criteria -->
## Verification criteria

Loop back all **256 byte values** at nominal speed.
