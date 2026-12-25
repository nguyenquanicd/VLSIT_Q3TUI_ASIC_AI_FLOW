# PPA flow — Workflow → Step → Task

```
q3tui/flows/ppa/                 workflow: FLOW.md, addon.py, panels.py, lib/ (dùng chung)
  tasks/                         task của cả workflow: step nào cần task nào thì gọi task đó
    ask_user/  trace_spec/  check_synth/  measure/  analyze_rtl/  suggest/  handoff/  check_function/  restore/  summary/
  ppa_target/ ppa_baseline/ ppa_propose/ ppa_apply/ ppa_verify/      step: md/skill.md, step.py (khai báo `tasks = (...)`, thứ tự gọi)
  knowledge/                     index.md (LLM luôn nhận), methods/<id>.md (LLM mở khi cần), ppa_methods.html (cho người đọc, EN / VI)
```

## Luồng

```
ppa_target ─→ ppa_baseline ─→ ppa_propose ─→ ppa_apply ─→ ppa_verify ─┬─ đạt / bạn dừng / hết max_rounds / max_retries → xong
                  │                ↑             │            │       │
                  └→ flow asic     │             └→ rtl, spec,└→ rtl, dv, asic
                                   │                SDC, option       │
                                   └── vòng sau, học từ vòng trước ───┘  (sau revert, hoặc mode A chưa đạt)
```

| Step | Task gọi | Bạn quyết |
|---|---|---|
| `ppa_target` | ask_user, trace_spec, handoff | Option A (đạt spec) hay B (tối ưu thêm); spec không có số thì nhập target |
| `ppa_baseline` | check_synth, ask_user, handoff, measure | Chạy flow `asic` tại đây hay tự chạy |
| `ppa_propose` | analyze_rtl, suggest, ask_user | Chọn đề xuất |
| `ppa_apply` | ask_user, restore, handoff | Gửi và chạy tại đây / chỉ gửi / không gửi |
| `ppa_verify` | handoff, check_function, check_synth, measure, ask_user, restore, summary | Kết quả không tốt hơn: revert hay giữ (không người duyệt: tự revert, trừ `mixed`); mode B: có làm vòng nữa không |

## Task

| Task | Làm gì | LLM |
|---|---|---|
| `ask_user` | Một câu hỏi blocking có lựa chọn, hỏi một lần cho mỗi quyết định. Chạy tự động thì lấy đáp án an toàn và ghi rõ | không |
| `trace_spec` | Requirement PPA trong spec, kèm câu trích. Code kiểm câu trích có thật trong spec và đổi đơn vị | có, chỉ đọc |
| `check_synth` | Đã có synthesis của đúng RTL này chưa (sha của RTL, trạng thái `asic_synth`) | không |
| `measure` | Fmax, area, power từ `schemas/asic_synth.json` so với target | không |
| `analyze_rtl` | Dòng RTL nào làm mất PPA, kèm bằng chứng. Code bỏ finding có file:line không tồn tại | có, chỉ đọc |
| `suggest` | Đề xuất từ `knowledge/`, dự đoán theo khoảng. Code kiểm phương pháp, module, SDC; đề xuất đã revert chỉ được thử lại một lần, khi nêu rõ khác gì (`differs`) | có, chỉ đọc |
| `handoff` | Change request cho rtl / spec, lệnh SDC, option compile; chạy flow khác trong step | không |
| `check_function` | Formality RTL trước với RTL sau khi chỉ đổi logic; rồi test của flow `dv`; sau synthesis thì LEC netlist với RTL | không |
| `restore` | Bản chép trước mỗi vòng (RTL, SDC, spec, requirement và quyết định của flow chủ); trả lại khi vòng bị revert (bạn chọn, hoặc tự động khi không người duyệt), từ chối nếu RTL đã bị sửa sau khi đo | không |
| `summary` | `reports/ppa_summary.md`: trước, dự đoán, đo được, từng vòng | không |
