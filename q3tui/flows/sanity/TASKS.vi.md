# Sanity flow — Workflow → Step → Task

```
q3tui/flows/sanity/              workflow: FLOW.md, addon.py, panels.py, lib/ (dùng chung)
  tasks/                         task của cả workflow: step nào cần task nào thì lấy task đó
    env_setup/                   task: task.py (TASK = (tên, mô tả), code) + prompt.md (task gọi LLM)
    run_sanity/  add_waiver/  handoff/  summary/
  lint/  cdc/  rdc/  gca/        step (lane): md/skill.md (front matter, prompt reviewer của lane), md/knowledge.md, step.py
  sdc/                           step: SDC dùng chung với flow FPGA / ASIC (CDC và RDC đọc nó)
```

- Step là lane: `lint`, `cdc`, `rdc`, `gca`. Task nằm ở `tasks/`, không thuộc riêng step nào. `step.py` của lane khai báo `tasks = (...)`;
  thứ tự chạy và các vòng quay lui nằm ở `lib/lane.py` (`LaneStep.run`).
- Bốn lane dùng cùng 5 task, chỉ khác **môi trường** và **cách chạy tool**:

  | Lane | Tool role | Lệnh của tool | Môi trường |
  |---|---|---|---|
  | `lint` | `vc_lint` | `check_lint`, goal `options.goal` | chỉ có script: không SDC, không setup do AI quyết |
  | `cdc` | `cdc` | `check_cdc` | SDC dùng chung + `schemas/sanity_setup.json` |
  | `rdc` | `rdc` | `check_rdc` | như `cdc` (dùng lại setup của `cdc` khi RTL / SDC / spec không đổi) |
  | `gca` | `gca` | GCA (`pt_shell -constraints`): `analyze_design` | SDC dùng chung + netlist của flow `asic`, tạo từ đúng RTL hiện tại; không setup do AI quyết. Chưa có netlist: lane hỏi có chạy `asic` không, và là NOT RUN cho tới lúc đó |

- Mỗi task ghi lại việc nó làm trong lần chạy (`StepTasks.task` → `schemas/sanity_tasks.json`: done / skipped / waiting / handed / failed);
  TUI hiện ở tab **Tasks** của lane.
- Engine không cho step dừng giữa chừng: lane luôn chạy tới hết. Việc chờ bạn (câu hỏi, mark) để lane ở gate; câu trả lời / mark làm lane stale,
  lần chạy sau giữ lại phần còn khớp (môi trường, report, quyết định) rồi đi tiếp.

## Luồng trong một lane

```
env_setup → run_sanity ─┬─ lỗi tool ──────────────→ env_setup          (giới hạn: options.max_rounds)
                        ├─ có violation ───────────→ add_waiver
                        └─ sạch ───────────────────→ summary
add_waiver ─┬─ mọi violation đã waive ─→ run_sanity (chạy lại với waiver) → summary
            └─ có cái không waive được → handoff (gate hỏi bạn trước) → summary
```

## Task

| Task | Làm gì | LLM |
|---|---|---|
| `env_setup` | Kiểm môi trường đã có và khớp design chưa (RTL, SDC, spec: `key`). Chưa thì AI quyết lại (reset, black box, quasi-static, constant, reset synchronizer), code kiểm tên và chạy thử tool. Ghi script `build/sanity/<lane>_setup.tcl` từ template của `lib/script.py` (AI quyết dữ liệu, không viết Tcl). Nhận lại lỗi tool từ `run_sanity`. | có (`prompt.md`), chỉ khi phải quyết lại |
| `run_sanity` | Chạy tool, đọc report thành violation (`schemas/<lane>_report.json`). Report của cùng design + script thì giữ, không chạy lại tool. Lỗi tool → `env_setup`. Khi mọi violation đã waive: chạy lại với waiver (`build/sanity/<lane>_waive.tcl`), không được còn gì (`schemas/<lane>_check.json`). | không |
| `add_waiver` | Mỗi violation một quyết định: AI đề xuất waive kèm bằng chứng cụ thể (file:line, tín hiệu), hoặc cách xử lý (`fix_rtl` / `spec` / `sdc`), hoặc hỏi bạn khi không kết luận được. **Mark của bạn thắng**: `waive` (kèm lí do) là waiver luôn; `no_waive` thì AI phải đề xuất cách sửa để handoff. | có (prompt reviewer: `<lane>/md/skill.md`) |
| `handoff` | Cái không waive được gửi về flow sở hữu nó (rtl / spec; lệnh SDC vào `constraints/sdc/extra.tcl`), kèm report, log của tool và lí do của bạn. Chỉ gửi khi bạn đồng ý (gate hỏi, hoặc `sanity_handoff`). | không |
| `summary` | `reports/<lane>_summary.md` (tổng quan → theo loại → từng issue còn mở) và bảng đầy đủ `reports/<lane>_report.md` / `.csv`. | không |

## Mark của designer

Tab **Waivers** (`w` waive · `n` không thể waive · `u` bỏ mark), hoặc `q3tui act sanity_mark lane=cdc ids=V1,V2 mark=waive reason='…'`.
Lưu ở `reviews/<lane>_marks.json` theo id ổn định của violation (reset không xóa). Mark trên violation đại diện của một nhóm áp cho cả nhóm.
