# Test data / Dữ liệu test

Input files of the tests. / File đầu vào của các test.

| Folder | Content | Origin |
|---|---|---|
| `sync_fifo/` | A small design of two FIFOs (filelist, parse and adapter tests) | Written for the tests |
| `fpga_oss/` | Yosys `stat` and nextpnr logs (ECP5, iCE40) | **Recorded** with Yosys 0.71 and nextpnr 0.11.1 from `fpga_oss/design.v` |
| `asic/` | Design Compiler reports and a Formality log | Hand-written in the tools' report format |
| `fpga/` | Vivado reports | Hand-written in the tool's report format |
| `fpga/quartus/` | Quartus Prime Pro reports; `timing.rpt` is the `Q3TUI …` line format Q3TUI's own `sta.tcl` writes | Hand-written |
| `sanity/` | VC Static CDC / RDC reports | Hand-written in the tool's report format |

Each hand-written file starts with a `Note: hand-written …` line. They test the flows' logic and the parsers against the report layouts
as documented, not against a real run: replace a file with a recorded report of the same tool when you have one, and adjust the values
its test expects. / Mỗi file viết tay có dòng `Note: hand-written …` ở đầu. Chúng kiểm tra logic của flow và parser theo định dạng báo cáo,
không phải theo một lần chạy thật: khi có báo cáo thật của cùng tool, hãy thay file và sửa giá trị test mong đợi.
