# Q3TUI

<img src="docs/images/q3tui-logo-vlsit.png" alt="Q3TUI logo" width="440">

Q3TUI (**Quality · Quick · Quorum**) is a terminal UI and CLI that takes an application-specific integrated circuit (ASIC) intellectual-property (IP) block from an intent or a specification to checked, synthesizable register-transfer level (RTL) code, a testbench, and clock/reset domain crossing (CDC / RDC) and power-performance-area (PPA) results. It works through gated, agentic flows built on the [Claude Agent SDK](https://code.claude.com/docs/en/agent-sdk); electronic design automation (EDA) tools sit behind vendor-neutral adapters.

Q3TUI (**Quality · Quick · Quorum**) là giao diện terminal (TUI) và công cụ dòng lệnh (CLI) đưa một khối IP ASIC từ ý tưởng hoặc đặc tả đến RTL tổng hợp được và đã kiểm tra, testbench, cùng kết quả CDC / RDC và PPA. Công cụ làm việc qua các flow agent có cổng duyệt, xây trên Claude Agent SDK; công cụ EDA được gắn qua lớp adapter không phụ thuộc hãng.

Product of **VLSI Technology**. Status: **Beta** (0.1.0). / Sản phẩm của **VLSI Technology**. Trạng thái: **Beta** (0.1.0).

[Install / Cài đặt](#install--cài-đặt) · [Quick start / Chạy thử](#quick-start--chạy-thử-nhanh) · [Flows / Các flow](#flows--các-flow) · [User guide / Hướng dẫn sử dụng](docs/user_guide.md) · [Design reference / Tài liệu thiết kế](docs/spec/README.md)

## Terminal UI / Giao diện terminal

![Q3TUI stopped at Gate 1 on an APB slave: requirements to review](docs/images/tui-parse.svg)

*Q3TUI stopped at Gate 1 on an APB slave: the extracted requirements wait for review. / Q3TUI dừng tại Gate 1 với khối APB slave: các requirement đã trích xuất đang chờ duyệt.*

Run `q3tui` inside a project folder to open it. Press `r` to run, `a` to review a gate, `o` for open questions and `?` for every key. The CLI and the built-in chat assistant do the same things on the same engine.

Chạy `q3tui` trong thư mục dự án để mở giao diện. Nhấn `r` để chạy, `a` để duyệt cổng, `o` để xem câu hỏi đang mở và `?` để xem toàn bộ phím. CLI và trợ lý chat dùng chung một engine, làm được cùng các việc.

## How it behaves / Cách hoạt động

| Principle / Nguyên tắc | What it means / Ý nghĩa |
| --- | --- |
| Gated, not a black box / Có cổng duyệt | A step that needs a human decision stops at a gate; each gate's mode is `human`, `auto`, `auto_answer` or `none`. / Bước cần người quyết định sẽ dừng tại cổng; mỗi cổng có một chế độ. |
| Deterministic first / Ưu tiên phần tất định | Parsing, rule checks, lint, formatting, simulation and synthesis are code and tools; the model receives their results as facts and never has the final word on compliance. / Phân tích, kiểm tra luật, lint, định dạng, mô phỏng và tổng hợp do mã và công cụ thực hiện; mô hình nhận kết quả như dữ kiện và không tự phán quyết đạt/không đạt. |
| Updates, not re-runs / Cập nhật thay vì chạy lại | Change one requirement and only what it touches is updated; your approvals stay. / Sửa một requirement thì chỉ phần liên quan được cập nhật, các phê duyệt giữ nguyên. |
| Independent verification / Kiểm chứng độc lập | The RTL never sees the testbench, and the testbench is written without the RTL (until the last integration phase of the UVM backend). / RTL không được thấy testbench; testbench được viết mà không đọc RTL (trừ pha tích hợp cuối của backend UVM). |
| One engine, three front ends / Một engine, ba giao diện | TUI, CLI and chat assistant. / TUI, CLI và trợ lý chat. |

## Flows / Các flow

```text
spec ──► rtl ──► dv ──► sanity ──► fpga / asic
```

| Flow | Result / Kết quả |
| --- | --- |
| [`spec`](docs/spec/spec-flow.md) (default / mặc định) | A reviewed spec, numbered requirements (`REQ-NNN`), parameters and the module map. / Đặc tả đã duyệt, requirement đánh số, tham số và bản đồ module. |
| [`rtl`](docs/spec/rtl-flow.md) | RTL checked against your coding rules, formatted, style-linted and smoke-tested; registers from a CSR generator. / RTL được kiểm theo bộ luật code của bạn, định dạng, lint và smoke test; thanh ghi sinh từ bộ tạo CSR. |
| [`dv`](docs/spec/dv-flow.md) | A testbench written from the spec alone (plain SystemVerilog, or UVM from an existing verification IP), run in your simulator. / Testbench viết từ đặc tả (SystemVerilog thuần hoặc UVM dùng VIP có sẵn), chạy trên simulator của bạn. |
| [`sanity`](docs/spec/sanity-flow.md) | CDC / RDC analysis, every violation sorted into a waiver, an RTL fix or a question. / Phân tích CDC / RDC, mỗi vi phạm được phân loại: waiver, sửa RTL hoặc câu hỏi. |
| [`fpga`](docs/spec/fpga-flow.md), [`asic`](docs/spec/asic-flow.md) | PPA estimation on an FPGA part; synthesis to a standard-cell netlist with an equivalence check. / Ước lượng PPA trên FPGA; tổng hợp ra netlist standard-cell kèm kiểm tra tương đương. |

Flows are data: you can write your own from the registered step kinds ([flows.md](docs/spec/flows.md)). / Flow là dữ liệu: bạn có thể tự viết flow từ các loại bước đã đăng ký.

## Platforms / Nền tảng

| Platform / Hệ điều hành | Status / Trạng thái |
| --- | --- |
| Linux | Supported and tested. / Được hỗ trợ và kiểm thử. |
| Windows | Not supported natively; use WSL2 (Ubuntu). / Chưa chạy trực tiếp; dùng WSL2 (Ubuntu). |
| macOS | Not tested. / Chưa kiểm thử. |

**LLM access / Truy cập LLM.** Choose a provider in Settings → Provider or with `llm.provider` ([details / chi tiết](docs/user_guide.md#provider)).

| `llm.provider` | You need / Cần có |
| --- | --- |
| `claude` (default / mặc định) | A Claude Code login. / Đăng nhập Claude Code. |
| `claude_api` | `ANTHROPIC_API_KEY`, or an endpoint that speaks the Claude API. / Khóa API hoặc endpoint tương thích Claude API. |
| `openai` | A ChatGPT login (`q3tui gateway login`). / Đăng nhập ChatGPT. |
| `openai_api` | `OPENAI_API_KEY`, or an endpoint that speaks the OpenAI API. / Khóa API hoặc endpoint tương thích OpenAI API. |

The OpenAI providers run through a local gateway that Q3TUI starts itself. How well a model follows the flows varies, and their cost may show as $0. / Hai provider OpenAI đi qua gateway cục bộ do Q3TUI tự bật. Mức độ tuân theo flow khác nhau tùy model, và chi phí có thể hiện $0.

## Install / Cài đặt

You need [`uv`](https://docs.astral.sh/uv/) (the installer offers to install it, and it fetches Python ≥ 3.12 when yours is older). / Cần `uv` (trình cài sẽ đề nghị cài; `uv` tự tải Python ≥ 3.12 nếu máy đang có bản cũ).

~~~bash
curl -fsSL https://raw.githubusercontent.com/nguyenquanicd/VLSIT_Q3TUI_ASIC_AI_FLOW/main/install.sh | bash
q3tui --version
~~~

It installs the `q3tui` command into `~/.local/bin`; run the same line again to update. / Lệnh `q3tui` được cài vào `~/.local/bin`; chạy lại cùng lệnh để cập nhật.

| Other ways / Cách khác | Command / Lệnh |
| --- | --- |
| Pin a version / Cố định phiên bản | `curl … \| Q3TUI_REF=<tag\|branch> bash` |
| From a clone, editable / Từ bản clone | `./install.sh` |
| Preview or remove / Xem trước hoặc gỡ | `./install.sh --dry-run`, `./install.sh --uninstall` |
| Without the script / Không dùng script | `uv tool install git+https://github.com/nguyenquanicd/VLSIT_Q3TUI_ASIC_AI_FLOW.git` |

### EDA tools / Công cụ EDA

**EDA tools are yours to bring.** Q3TUI installs none and requires no particular set. Each flow asks for tool *roles* (a linter and formatter for `rtl`, a simulator for the smoke test and `dv`, lint / synthesis / CDC tools for the later flows), and you give every role the command of your site's tool in the project's `config/tools.json`. `q3tui tools init` writes a suggested reference set to adapt; `q3tui tools check` shows what the current flow needs. A role without a tool is reported **N/A**, never silently passed.

**Công cụ EDA do bạn cung cấp.** Q3TUI không cài sẵn và không bắt buộc bộ công cụ nào. Mỗi flow yêu cầu các *vai trò* công cụ; bạn khai lệnh của công cụ đang dùng cho từng vai trò trong `config/tools.json`. `q3tui tools init` tạo bộ tham khảo để chỉnh lại; `q3tui tools check` cho biết flow hiện tại còn thiếu gì. Vai trò không có công cụ được báo **N/A**, không bao giờ âm thầm coi là đạt.

Defaults for every project go in `~/.q3tui/q3tui.yaml`; start from [`q3tui.example.yaml`](q3tui.example.yaml). / Cấu hình chung đặt tại `~/.q3tui/q3tui.yaml`, bắt đầu từ file mẫu.

## Quick start / Chạy thử nhanh

~~~bash
mkdir my_block && cd my_block
q3tui init            # writes spec/intent.md: describe the block (or put your own spec in spec/)
q3tui                 # opens the TUI
~~~

In the TUI press **`r`**. The `spec` step drafts a spec from the intent; `parse` extracts the requirements and stops at **Gate 1**. Press **`a`** to review: approve, answer questions, edit, or ask for changes. Then run the next flow.

Trong TUI nhấn **`r`**. Bước `spec` soạn đặc tả từ ý tưởng; `parse` trích requirement rồi dừng ở **Gate 1**. Nhấn **`a`** để duyệt: phê duyệt, trả lời câu hỏi, sửa hoặc yêu cầu thay đổi. Sau đó chạy flow tiếp theo.

~~~bash
q3tui --flow rtl run          # the same project, now writing and checking the RTL
q3tui status                  # steps, gates, open questions
q3tui auto                    # or: every flow of the chain, unattended
~~~

## Examples / Ví dụ

Copy a folder, `cd` into it and run `q3tui`. / Chép một thư mục, `cd` vào đó rồi chạy `q3tui`.

| Example / Ví dụ | Contents / Nội dung |
| --- | --- |
| [examples/apb_slave](examples/apb_slave/) | Intent for a small APB slave. / Ý tưởng cho một khối APB slave nhỏ. |
| [examples/apb_dual_clk](examples/apb_dual_clk/), [apb_dual_clk_b](examples/apb_dual_clk_b/) | Intents for an APB event counter with two asynchronous clock domains. / Bộ đếm sự kiện APB có hai miền clock bất đồng bộ. |
| [examples/axi4_sram_ctrl](examples/axi4_sram_ctrl/README.md) | AXI4 SRAM controller worked through the `dv` flow with a UVM / VIP testbench; its README records what is verified so far. / Bộ điều khiển SRAM AXI4 chạy flow `dv` với testbench UVM / VIP; README ghi rõ phần đã kiểm chứng. |

## Projects and results / Dự án và kết quả

One project folder per design block. Everything is a reviewable Markdown, JSON or SystemVerilog file. / Mỗi khối thiết kế một thư mục; mọi kết quả là file Markdown, JSON hoặc SystemVerilog có thể đọc và duyệt.

~~~text
<project>/
├── q3tui.yaml       project config / cấu hình dự án
├── config/          tools.json, RTL rules, skills            (yours / của bạn)
├── spec/            intent.md, spec.md, ref/
├── constraints/sdc/ timing constraints
├── src/{rtl,tb}/    generated RTL and testbench
├── schemas/         JSON artifacts and questions
├── reviews/         your decisions (kept on reset)
├── reports/         readable results
└── build/           disposable tool output
~~~

Details / Chi tiết: [project-layout.md](docs/spec/project-layout.md).

## Documentation / Tài liệu

- **[User guide / Hướng dẫn sử dụng](docs/user_guide.md)** — installing, flows, gates and review, RTL rules, settings, commands and keys, unattended runs, history and import, troubleshooting.
- **[Design reference / Tài liệu thiết kế](docs/spec/README.md)** — [architecture](docs/spec/architecture.md), one document per flow, [flows as data](docs/spec/flows.md), [configuration](docs/spec/config.md).
- **[Changelog](CHANGELOG.md)**

## Development / Phát triển

~~~bash
uv sync
uv run pytest        # no live LLM and no EDA tools needed / không cần LLM thật hay công cụ EDA
~~~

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
| [docs/](docs/), [examples/](examples/) | Documentation and example projects. / Tài liệu và dự án mẫu. |

[CLAUDE.md](CLAUDE.md) holds the code layout and conventions. / `CLAUDE.md` ghi cấu trúc mã và quy ước.

## Known limitations / Giới hạn hiện tại

The product is in beta; see [Known limitations](docs/user_guide.md#known-limitations-beta) and the `rtl` flow's [known issues](docs/spec/rtl-flow.md). / Sản phẩm đang ở bản beta; xem danh sách giới hạn và lỗi đã biết của flow `rtl`.

## License / Giấy phép

Q3TUI is licensed under [Apache License 2.0](LICENSE). / Q3TUI dùng giấy phép Apache 2.0.
