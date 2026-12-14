<p align="center">
  <img src="docs/images/q3tui-logo-vlsit.png" alt="Q3TUI logo" width="560">
</p>

<h1 align="center">Q3TUI</h1>

<h3 align="center">Multi-agent design and verification flows for ASIC IP</h3>

<p align="center">
  Luồng thiết kế và kiểm chứng IP ASIC bằng nhiều agent
</p>

---

Q3TUI (**Quality · Quick · Quorum**) is a terminal UI and CLI that takes an application-specific integrated circuit (ASIC) intellectual-property (IP) block from an intent or a specification to checked, synthesizable register-transfer level (RTL) code, a testbench, and clock/reset domain crossing (CDC / RDC) and power-performance-area (PPA) results. It works through gated, agentic flows built on the [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk); electronic design automation (EDA) tools sit behind vendor-neutral adapters.

Q3TUI (**Quality · Quick · Quorum**) là giao diện terminal (TUI) và công cụ dòng lệnh (CLI) đưa một khối IP ASIC từ ý tưởng hoặc đặc tả đến RTL tổng hợp được và đã kiểm tra, testbench, cùng kết quả CDC / RDC và PPA. Công cụ làm việc qua các flow agent có cổng duyệt, xây trên Claude Agent SDK; công cụ EDA được gắn qua lớp adapter không phụ thuộc hãng.

| | |
| --- | --- |
| **Product / Sản phẩm** | VLSI Technology |
| **Release / Bản phát hành** | 0.1.0 (Beta) |
| **Platforms / Nền tảng** | [Linux; Windows via WSL2 / Linux; Windows qua WSL2](#platforms-and-providers--nền-tảng-và-provider) |
| **License / Giấy phép** | [Apache License 2.0](LICENSE) |

## Contents / Mục lục

1. [Terminal UI / Giao diện terminal](#terminal-ui--giao-diện-terminal)
2. [Version and documentation / Phiên bản và tài liệu](#version-and-documentation--phiên-bản-và-tài-liệu)
3. [Platforms and providers / Nền tảng và provider](#platforms-and-providers--nền-tảng-và-provider)
4. [Capabilities / Chức năng](#capabilities--chức-năng)
5. [Install / Cài đặt](#install--cài-đặt) · [Quick start / Chạy thử nhanh](#quick-start--chạy-thử-nhanh)
6. [AXI4 SRAM controller example / Ví dụ AXI4 SRAM controller](#axi4-sram-controller-example--ví-dụ-axi4-sram-controller)
7. [Repository layout / Cấu trúc repository](#repository-layout--cấu-trúc-repository)
8. [Release qualification / Nghiệm thu bản phát hành](#release-qualification--nghiệm-thu-bản-phát-hành)

[User Guide / Hướng dẫn sử dụng](docs/user_guide.md)

---

## Terminal UI / Giao diện terminal

<p align="center">
  <img src="docs/images/tui-parse.svg" alt="Q3TUI stopped at Gate 1 on an APB slave: the extracted requirements wait for review">
</p>

<p align="center"><em>
  Q3TUI stopped at Gate 1 on an APB slave. / Q3TUI dừng tại Gate 1 với khối APB slave.
</em></p>

Run `q3tui` inside a project folder to open the terminal UI. Press `r` to run, `a` to review a gate, `o` for open questions and `?` for every key. The CLI and the built-in chat assistant do the same things on the same engine.

Chạy `q3tui` trong thư mục dự án để mở giao diện. Nhấn `r` để chạy, `a` để duyệt cổng, `o` để xem câu hỏi đang mở và `?` để xem toàn bộ phím. CLI và trợ lý chat dùng chung một engine, làm được cùng các việc. [Màn hình và phím / The screen and keys](docs/user_guide.md#the-screen)

## Version and documentation / Phiên bản và tài liệu

- **0.1.0 (Beta)** is the current version. Changes since then are listed under "Unreleased" in the changelog. / 0.1.0 (Beta) là phiên bản hiện tại. Thay đổi sau đó được ghi ở mục "Unreleased" trong changelog. [Changelog](CHANGELOG.md)
- **User Guide / Hướng dẫn sử dụng** covers installation, flows, gates and review, RTL rules, settings, commands and keys, unattended runs, history and troubleshooting. / Hướng dẫn gồm cài đặt, các flow, cổng duyệt, luật RTL, cấu hình, lệnh và phím, chạy tự động, lịch sử và xử lý lỗi. [User Guide](docs/user_guide.md)
- **RTL quality guide / Hướng dẫn chất lượng RTL** raises the quality of the generated RTL without changing a flow: a complete spec, project quality rules, reused verified RTL, the quality gate script and the two reviews that matter. / Nâng chất lượng RTL sinh ra mà không sửa flow: spec đầy đủ, rule chất lượng của project, dùng lại RTL đã kiểm chứng, script cổng chất lượng và hai bước duyệt quan trọng. [RTL quality guide](docs/guides/rtl-quality.md)
- **Design reference / Tài liệu thiết kế** describes the architecture and each flow. / Mô tả kiến trúc và từng flow. [Design reference](docs/spec/README.md) · [Architecture](docs/spec/architecture.md) · [Flows as data](docs/spec/flows.md) · [Configuration](docs/spec/config.md)

## Platforms and providers / Nền tảng và provider

| Platform / Hệ điều hành | Status / Trạng thái | Install / Cài đặt |
| --- | --- | --- |
| Linux | Supported and tested. / Được hỗ trợ và kiểm thử. | `install.sh` |
| Windows | Not supported natively; use WSL2 (Ubuntu). / Chưa chạy trực tiếp; dùng WSL2 (Ubuntu). | `install.sh` in / trong WSL2 |
| macOS | Not tested. / Chưa kiểm thử. | — |

### LLM providers / Nhà cung cấp LLM

| `llm.provider` | You need / Cần có |
| --- | --- |
| `claude` (default / mặc định) | A Claude Code login. / Đăng nhập Claude Code. |
| `claude_api` | `ANTHROPIC_API_KEY`, or an endpoint that speaks the Claude API. / Khóa API hoặc endpoint tương thích Claude API. |
| `openai` | A ChatGPT login (`q3tui gateway login`). / Đăng nhập ChatGPT. |
| `openai_api` | `OPENAI_API_KEY`, or an endpoint that speaks the OpenAI API. / Khóa API hoặc endpoint tương thích OpenAI API. |

The OpenAI providers run through a local gateway that Q3TUI starts itself. How well a model follows the flows varies, and its cost may show as $0. / Hai provider OpenAI đi qua gateway cục bộ do Q3TUI tự bật. Mức độ tuân theo flow khác nhau tùy model, và chi phí có thể hiện $0. [Provider settings / Cấu hình provider](docs/user_guide.md#provider)

### Host requirements / Yêu cầu máy

[`uv`](https://docs.astral.sh/uv/) and Python 3.12 or later (`uv` fetches it when yours is older), LLM access from the table above, and the EDA tools of your site. / Cần `uv`, Python ≥ 3.12 (`uv` tự tải nếu máy dùng bản cũ), quyền truy cập LLM theo bảng trên và công cụ EDA của bạn.

## Capabilities / Chức năng

| Area / Hạng mục | What the tool supports / Chức năng |
| --- | --- |
| Specification (`spec`) | A reviewed spec, numbered requirements (`REQ-NNN`), parameters and the module map. / Đặc tả đã duyệt, requirement đánh số, tham số và bản đồ module. [Flow](docs/spec/spec-flow.md) |
| RTL (`rtl`) | RTL checked against your coding rules, formatted, style-linted and smoke-tested; registers from a CSR generator. / RTL được kiểm theo bộ luật code của bạn, định dạng, lint và smoke test; thanh ghi sinh từ bộ tạo CSR. [Flow](docs/spec/rtl-flow.md) |
| Design verification (`dv`) | A testbench written from the spec alone (plain SystemVerilog, or UVM from an existing verification IP), run in your simulator. / Testbench viết từ đặc tả (SystemVerilog thuần hoặc UVM dùng VIP có sẵn), chạy trên simulator của bạn. [Flow](docs/spec/dv-flow.md) |
| CDC / RDC (`sanity`) | Analysis with every violation sorted into a waiver, an RTL fix or a question. / Phân tích và phân loại mỗi vi phạm: waiver, sửa RTL hoặc câu hỏi. [Flow](docs/spec/sanity-flow.md) |
| Implementation (`fpga`, `asic`) | PPA estimation on an FPGA part; synthesis to a standard-cell netlist with an equivalence check. / Ước lượng PPA trên FPGA; tổng hợp ra netlist standard-cell kèm kiểm tra tương đương. [FPGA](docs/spec/fpga-flow.md) · [ASIC](docs/spec/asic-flow.md) |
| Review gates / Cổng duyệt | A step that needs a decision stops; each gate is `human`, `auto`, `auto_answer` or `none`. / Bước cần quyết định sẽ dừng; mỗi cổng có một chế độ. |
| Deterministic checks / Kiểm tra tất định | Parsing, rule checks, lint, formatting, simulation and synthesis are code and tools; the model does not decide compliance. / Phân tích, kiểm luật, lint, định dạng, mô phỏng, tổng hợp do mã và công cụ làm; mô hình không tự phán quyết đạt/không đạt. |
| Incremental updates / Cập nhật tăng dần | Change one requirement and only what it touches is updated; approvals stay. / Sửa một requirement thì chỉ phần liên quan được cập nhật, phê duyệt giữ nguyên. |
| Independent verification / Kiểm chứng độc lập | The RTL never sees the testbench; the testbench is written without the RTL (until the last integration phase of the UVM backend). / RTL không thấy testbench; testbench viết mà không đọc RTL (trừ pha tích hợp cuối của backend UVM). |
| Unattended runs / Chạy tự động | `q3tui auto` runs every flow of the chain; flows are data and you can write your own. / `q3tui auto` chạy cả chuỗi flow; bạn có thể tự viết flow. |

```text
spec ──► rtl ──► dv ──► sanity ──► fpga / asic
```

**EDA tools are yours to bring.** Q3TUI installs none. Each flow asks for tool *roles*, and you give every role the command of your site's tool in `config/tools.json`. `q3tui tools init` writes a suggested reference set; `q3tui tools check` shows what the current flow needs. A role without a tool is reported **N/A**, never silently passed.

**Công cụ EDA do bạn cung cấp.** Q3TUI không cài sẵn công cụ nào. Mỗi flow yêu cầu các *vai trò* công cụ; bạn khai lệnh của công cụ đang dùng trong `config/tools.json`. `q3tui tools init` tạo bộ tham khảo; `q3tui tools check` cho biết còn thiếu gì. Vai trò không có công cụ được báo **N/A**, không bao giờ âm thầm coi là đạt.

## Install / Cài đặt

1. On Linux or inside WSL2, run the installer. It offers to install `uv`, and puts the `q3tui` command into `~/.local/bin`.

   ~~~bash
   curl -fsSL https://raw.githubusercontent.com/nguyenquanicd/VLSIT_Q3TUI_ASIC_AI_FLOW/main/install.sh | bash
   ~~~

2. Check the installation with `q3tui --version`.
3. Set up LLM access (see [providers](#platforms-and-providers--nền-tảng-và-provider)) and, in each project, the EDA tool roles with `q3tui tools init`.

Run the installer line again to update. Defaults for every project go in `~/.q3tui/q3tui.yaml`; start from [`q3tui.example.yaml`](q3tui.example.yaml).

**Tiếng Việt.** Trên Linux hoặc trong WSL2, chạy lệnh cài ở bước 1 rồi kiểm tra bằng `q3tui --version`. Sau đó cấu hình quyền truy cập LLM, và khai vai trò công cụ EDA cho từng dự án bằng `q3tui tools init`. Chạy lại lệnh cài để cập nhật. Cấu hình chung đặt tại `~/.q3tui/q3tui.yaml`.

| Other ways / Cách khác | Command / Lệnh |
| --- | --- |
| Pin a version / Cố định phiên bản | `curl … \| Q3TUI_REF=<tag\|branch> bash` |
| From a clone, editable / Từ bản clone | `./install.sh` |
| Preview or remove / Xem trước hoặc gỡ | `./install.sh --dry-run`, `./install.sh --uninstall` |
| Without the script / Không dùng script | `uv tool install git+https://github.com/nguyenquanicd/VLSIT_Q3TUI_ASIC_AI_FLOW.git` |

## Quick start / Chạy thử nhanh

Create a project, describe the block, and run. The `spec` step drafts a specification from the intent; `parse` extracts the requirements and stops at **Gate 1**, where you approve, answer questions, edit or ask for changes.

Tạo dự án, mô tả khối cần thiết kế rồi chạy. Bước `spec` soạn đặc tả từ ý tưởng; `parse` trích requirement và dừng ở **Gate 1**, nơi bạn phê duyệt, trả lời câu hỏi, sửa hoặc yêu cầu thay đổi.

### Windows (WSL2)

~~~powershell
wsl --install -d Ubuntu
~~~

Then open Ubuntu and follow the Linux steps. / Sau đó mở Ubuntu và làm theo các bước cho Linux.

### Linux shell

~~~bash
mkdir my_block && cd my_block
q3tui init            # writes spec/intent.md: describe the block (or put your own spec in spec/)
q3tui                 # opens the TUI: press r to run, a to review
q3tui --flow rtl run  # the same project, now writing and checking the RTL
q3tui status          # steps, gates, open questions
q3tui auto            # or: every flow of the chain, unattended
~~~

Ready-made projects: [apb_slave](examples/apb_slave/), [apb_dual_clk](examples/apb_dual_clk/), [apb_dual_clk_b](examples/apb_dual_clk_b/). Copy a folder, `cd` into it and run `q3tui`. / Các dự án mẫu: chép một thư mục, `cd` vào rồi chạy `q3tui`.

## AXI4 SRAM controller example / Ví dụ AXI4 SRAM controller

An AXI4 slave that reads and writes synchronous SRAM banks, taken through the `dv` flow: a UVM environment built from the approved specification and an existing AXI verification IP, with the RTL integrated as the design under test and simulated under VCS X-2025.06.

AXI4 slave đọc/ghi các bank SRAM đồng bộ, chạy qua flow `dv`: môi trường UVM dựng từ đặc tả đã duyệt và AXI VIP có sẵn, sau đó gắn RTL làm DUT và mô phỏng bằng VCS X-2025.06.

| Evidence / Bằng chứng | Result, release V0.1 / Kết quả |
| --- | --- |
| Tests passing / Test đạt | 10 of 12 / 10 trên 12 |
| Passing without checking timing / Đạt nhưng không kiểm timing | TC-011 |
| Incomplete / Chưa hoàn tất | TC-007 backpressure, 0 checks |
| Scoreboard rules with checks / Luật scoreboard có kiểm tra | SBR-001–005, SBR-008 |
| Not checked / Chưa kiểm tra | SBR-006, SBR-007, SBR-009 |
| Functional coverage and assertions / Coverage và assertion | Not done / Chưa làm |

**Overall status / Kết quả tổng thể.** Verification is partial. / Kiểm chứng mới đạt một phần.

[Example and current status / Ví dụ và trạng thái hiện tại](examples/axi4_sram_ctrl/README.md)

## Projects and results / Dự án và kết quả

One project folder per design block. Results are Markdown, JSON and SystemVerilog files that you can read, edit and review. / Mỗi khối thiết kế một thư mục; kết quả là file Markdown, JSON và SystemVerilog có thể đọc, sửa và duyệt.

~~~text
<project>/
├── q3tui.yaml       project config
├── config/          tools.json, RTL rules, skills   (yours)
├── spec/            intent.md, spec.md, ref/
├── constraints/sdc/ timing constraints
├── src/{rtl,tb}/    generated RTL and testbench
├── schemas/         JSON artifacts and questions
├── reviews/         your decisions (kept on reset)
├── reports/         readable results
└── build/           disposable tool output
~~~

[Project layout / Bố cục dự án](docs/spec/project-layout.md)

## Run from source / Chạy từ mã nguồn

~~~bash
git clone https://github.com/nguyenquanicd/VLSIT_Q3TUI_ASIC_AI_FLOW.git
cd VLSIT_Q3TUI_ASIC_AI_FLOW
uv sync
uv run q3tui --version
~~~

## Run the tests / Chạy kiểm thử

~~~bash
uv run pytest
~~~

The tests need no live LLM and no EDA tools; tests of real tools are skipped when the tool is absent. / Bộ test không cần LLM thật hay công cụ EDA; test dùng công cụ thật được bỏ qua khi máy không có công cụ đó.

CI (`.github/workflows/tests.yml`) runs the suite on Linux for every pull request and push to `main`. Some tests failed before the CI existed; they are listed in `tests/known_failures.txt`, and the job fails only on a failure that is not listed (`scripts/ci_check_failures.py`). When a listed test passes again, remove its line. / CI chạy bộ test trên Linux cho mỗi pull request và mỗi lần push lên `main`. Các test đã fail từ trước khi có CI được liệt kê trong `tests/known_failures.txt`; job chỉ fail khi có test fail mới ngoài danh sách. Khi một test trong danh sách pass trở lại, xóa dòng của nó.

## Repository layout / Cấu trúc repository

| Path / Đường dẫn | Contents / Nội dung |
| --- | --- |
| [q3tui/core/](q3tui/core/) | CLI, configuration, project layout, events, history, user operations. / CLI, cấu hình, bố cục dự án, sự kiện, lịch sử, thao tác người dùng. |
| [q3tui/pipeline/](q3tui/pipeline/) | Step graph, staleness by content hash, gates, state. / Đồ thị bước, phát hiện lỗi thời theo hash nội dung, cổng, trạng thái. |
| [q3tui/flows/](q3tui/flows/), [q3tui/steps/](q3tui/steps/) | Built-in flows and step code. / Các flow có sẵn và mã các bước. |
| [q3tui/llm/](q3tui/llm/) | LLM stage runner, providers and gateway, role sessions, chat assistant. / Chạy LLM stage, provider và gateway, phiên theo vai trò, trợ lý chat. |
| [q3tui/eda/](q3tui/eda/), [q3tui/hdl/](q3tui/hdl/) | Tool adapters by role; file lists and `pyslang` parsing. / Adapter công cụ theo vai trò; filelist và phân tích bằng `pyslang`. |
| [q3tui/tui/](q3tui/tui/) | Textual application. / Ứng dụng giao diện Textual. |
| [tests/](tests/) | Test suite. / Bộ kiểm thử. |
| [scripts/](scripts/) | Scripts run outside the flows (`quality_gate.py`, `kpi_report.py`, `ci_check_failures.py`). / Script chạy ngoài flow (`quality_gate.py`, `kpi_report.py`, `ci_check_failures.py`). |
| [docs/](docs/) | User guide and design documents. / Hướng dẫn sử dụng và tài liệu thiết kế. |
| [examples/](examples/) | Example projects. / Dự án mẫu. |
| [CLAUDE.md](CLAUDE.md) | Code layout and conventions. / Cấu trúc mã và quy ước. |

## Release qualification / Nghiệm thu bản phát hành

0.1.0 is a beta: no release qualification has been published for it. Read the [known limitations](docs/user_guide.md#known-limitations-beta) and the `rtl` flow's [known issues](docs/spec/rtl-flow.md) before relying on a result.

0.1.0 là bản beta: chưa có hồ sơ nghiệm thu phát hành. Hãy đọc [giới hạn hiện tại](docs/user_guide.md#known-limitations-beta) và [lỗi đã biết](docs/spec/rtl-flow.md) của flow `rtl` trước khi dựa vào kết quả.

## License / Giấy phép

Q3TUI is licensed under [Apache License 2.0](LICENSE). / Q3TUI dùng giấy phép Apache 2.0.
