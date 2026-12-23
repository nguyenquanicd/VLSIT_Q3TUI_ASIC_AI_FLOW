// Q3TUI spec → PDF (step `pdf`, q3tui/flows/spec/lib/pdf.py). Each Markdown document becomes a JSON document tree
// (markdown-it) plus one SVG per diagram, then Typst (spec.typ) lays it out as a datasheet: cover page, contents with
// page numbers, header / footer, a new page per chapter. Diagrams by fence: ```d2 → D2 (ELK layout), ```mermaid
// (state machines, sequences; old flowcharts too) → Mermaid in a headless Chromium, ```wavedrom (timing, bit fields
// `{reg: …}`) → WaveDrom in Node. Code adds figures: a visual memory map under an address-map table, coloured pipeline
// grids, and the register appendix from spec/csr/<ip>.json. A diagram that does not draw is printed as its source with
// the error and reported; so is one whose text would be smaller than 7.5 pt on the page.
//   node render.mjs job.json   job: {typst, d2, chrome|null, fonts, work, assets: {mermaid}, docs: [{md, pdf, kind: has|hdd|doc, csr: [json…]}]}
//                              (work holds spec.typ; the figures and document trees are written under it)
//                              prints {"written": [...], "problems": [{doc, problem}]}
//   node render.mjs --ast file.md [csr.json …]   the document tree, diagrams not drawn (tests)
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import MarkdownIt from 'markdown-it';

const require = createRequire(import.meta.url);

// -- page geometry (spec.typ: A4, margins 18 mm left/right, 22 / 20 mm top / bottom) --------------------------------
const PT_PER_PX = 0.75;
const PORTRAIT = { w: (210 - 36) * 72 / 25.4, h: (297 - 42) * 72 / 25.4 * 0.82 };
const LANDSCAPE = { w: (297 - 36) * 72 / 25.4, h: (210 - 42) * 72 / 25.4 * 0.80 };
const MIN_TEXT_PT = 7.5;

// feedback palette: fill / stroke per role (also in spec.typ)
const PALETTE = {
  compute: ['#E8F1FA', '#2B5B84'], interconnect: ['#F1F5F9', '#475569'], memory: ['#FEF6E4', '#B7791F'],
  clockreset: ['#EDF7ED', '#2F855A'], irq: ['#F5F3FF', '#6D28D9'],
};
// block diagram styles (pdf step option `diagram_style`): `vendor` (default) — grey boxes with one accent for the
// processing blocks, IOs as plain signal names at the edge, buses (a width or a bus protocol in the label) drawn
// heavier, as in vendor TRMs; `color` — a fill per block role
const D2_VENDOR = `**: {
  &leaf: false
  label.near: top-left
  style.font-size: 16
}
*.style.fill: "#FFFFFF"
**.style.stroke: "#333333"
(** -> **)[*].style.stroke: "#333333"
(** <-> **)[*].style.stroke: "#333333"
(** -- **)[*].style.stroke: "#333333"
(** -> **)[*].style.font-color: "#333333"
(** <-> **)[*].style.font-color: "#333333"
classes: {
  compute: {style: {fill: "#DCE6F2"; stroke: "#1F3B5A"; font-color: "#111111"}}
  interconnect: {style: {fill: "#EDEDED"; stroke: "#333333"; font-color: "#111111"}}
  memory: {style: {fill: "#E0E0E0"; stroke: "#333333"; font-color: "#111111"}}
  clockreset: {style: {fill: "#F7F7F7"; stroke: "#333333"; font-color: "#111111"}}
  irq: {style: {fill: "#FFFFFF"; stroke: "#333333"; font-color: "#111111"}}
  io: {shape: text; style: {font-color: "#111111"}}
  irq-line: {style: {stroke: "#333333"; stroke-dash: 2; font-color: "#111111"}}
  clock-line: {style: {stroke: "#666666"; stroke-dash: 4; font-color: "#444444"}}
}
`;
const BUS = /\b\d+\s*-?\s*b(?:its?)?\b|\[\d+:\d+\]|\b(?:AXI\d?|AXI4-Lite|AHB(?:-Lite)?|APB\d?|TileLink|CHI)\b/i;
const EDGE = /^(\s*[^\s:{}#][^:{}]*?\s(?:<->|->|<-|--)\s[^:{}]+?:\s*)([^{}\n]+?)\s*$/;

function boldBuses(src) {
  // a connection whose label carries a width or a bus protocol: a bus, drawn heavier (line count unchanged)
  return src.split('\n').map((ln) => { const m = EDGE.exec(ln); return m && BUS.test(m[2]) ? `${ln} {style.stroke-width: 3}` : ln; }).join('\n');
}

const D2_CLASSES = `classes: {
${Object.entries(PALETTE).map(([k, [f, s]]) => `  ${k}: {style: {fill: "${f}"; stroke: "${s}"; font-color: "#111111"}}`).join('\n')}
  io: {shape: oval; style: {fill: "#FFFFFF"; stroke: "#475569"; font-color: "#111111"}}
  irq-line: {style: {stroke: "${PALETTE.irq[1]}"; font-color: "${PALETTE.irq[1]}"}}
  clock-line: {style: {stroke: "${PALETTE.clockreset[1]}"; stroke-dash: 3; font-color: "${PALETTE.clockreset[1]}"}}
}
`;

// -- Markdown → document tree ---------------------------------------------------------------------------------------
const md = new MarkdownIt({ html: true, linkify: false });
const CAPTION = /^\s*\*\s*(Table|Figure)\b[\s\S]*\*\s*$/i;
const ZWSP = '​';

function pushText(out, s) {
  // 10^12, 2^32 → superscript exponents
  const re = /(\d)\^\(?(-?[0-9]+)\)?/g;
  let last = 0, m;
  while ((m = re.exec(s))) {
    out.push(s.slice(last, m.index + 1));
    out.push({ t: 'sup', v: m[2] });
    last = m.index + m[0].length;
  }
  out.push(s.slice(last));
}

function inline(children) {
  const root = { c: [] }, stack = [root];
  const top = () => stack[stack.length - 1];
  const open = (node) => { top().c.push(node); stack.push(node); };
  const close = () => { if (stack.length > 1) stack.pop(); };
  for (const ch of children || []) {
    switch (ch.type) {
      case 'text': pushText(top().c, ch.content); break;
      case 'code_inline': top().c.push({ t: 'code', v: ch.content }); break;
      case 'strong_open': open({ t: 'b', c: [] }); break;
      case 'em_open': open({ t: 'i', c: [] }); break;
      case 's_open': open({ t: 's', c: [] }); break;
      case 'link_open': open({ t: 'a', href: ch.attrGet('href') || '', c: [] }); break;
      case 'strong_close': case 'em_close': case 's_close': case 'link_close': close(); break;
      case 'softbreak': top().c.push(' '); break;
      case 'hardbreak': top().c.push({ t: 'br' }); break;
      case 'html_inline':
        if (/^<br\s*\/?>$/i.test(ch.content)) top().c.push({ t: 'br' });
        else if (/^<sup>$/i.test(ch.content)) open({ t: 'supc', c: [] });
        else if (/^<\/sup>$/i.test(ch.content)) close();
        break;
      case 'image': top().c.push(ch.content || ''); break;
      default: if (ch.content) top().c.push(ch.content);
    }
  }
  return merge(root.c);
}

function merge(list) {
  const out = [];
  for (const x of list) {
    if (typeof x === 'string') {
      if (!x) continue;
      if (typeof out[out.length - 1] === 'string') out[out.length - 1] += x; else out.push(x);
    } else {
      if (x.c) x.c = merge(x.c);
      out.push(x);
    }
  }
  return out;
}

const plain = (c) => (c || []).map((x) => (typeof x === 'string' ? x : x.v !== undefined ? x.v : x.t === 'br' ? ' ' : plain(x.c))).join('');

function parseBlocks(tokens, i, end) {
  const out = [];
  while (i < tokens.length) {
    const t = tokens[i];
    if (end && t.type === end) return [out, i + 1];
    switch (t.type) {
      case 'heading_open': {
        out.push({ t: 'h', level: Number(t.tag.slice(1)), c: inline(tokens[i + 1].children) });
        i += 3; break;
      }
      case 'paragraph_open': {
        const inl = tokens[i + 1];
        const c = inline(inl.children);
        out.push(CAPTION.test(inl.content) ? { t: 'caption', c: stripItalic(c) } : { t: 'p', c });
        i += 3; break;
      }
      case 'bullet_list_open': case 'ordered_list_open': {
        const ordered = t.type === 'ordered_list_open', closeType = ordered ? 'ordered_list_close' : 'bullet_list_close';
        const items = [];
        i++;
        while (tokens[i].type !== closeType) {
          const [blocks, j] = parseBlocks(tokens, i + 1, 'list_item_close');
          items.push(blocks);
          i = j;
        }
        out.push({ t: 'list', ordered, start: Number(t.attrGet('start') || 1), items });
        i++; break;
      }
      case 'blockquote_open': {
        const [blocks, j] = parseBlocks(tokens, i + 1, 'blockquote_close');
        out.push({ t: 'quote', blocks });
        i = j; break;
      }
      case 'fence': case 'code_block': {
        const lang = (t.info || '').trim().split(/\s+/)[0].toLowerCase();
        out.push(['d2', 'blocks', 'mermaid', 'wavedrom'].includes(lang) ? { t: 'diagram', lang, src: t.content } : { t: 'code', lang, v: t.content.replace(/\n$/, '') });
        i++; break;
      }
      case 'table_open': {
        const [table, j] = parseTable(tokens, i + 1);
        out.push(table);
        i = j; break;
      }
      case 'hr': out.push({ t: 'hr' }); i++; break;
      default: i++; // html_block (section markers, comments), …
    }
  }
  return [out, i];
}

function stripItalic(c) {
  // the caption is one italic run (`*Table …*`): keep its content, the template sets the style
  return c.length === 1 && c[0].t === 'i' ? c[0].c : c;
}

function parseTable(tokens, i) {
  const head = [], rows = [], align = [];
  let row = null, inHead = false;
  for (; tokens[i].type !== 'table_close'; i++) {
    const t = tokens[i];
    if (t.type === 'thead_open') inHead = true;
    else if (t.type === 'thead_close') inHead = false;
    else if (t.type === 'tr_open') row = [];
    else if (t.type === 'tr_close') { if (inHead) head.push(...row); else rows.push(row); }
    else if (t.type === 'th_open' || t.type === 'td_open') {
      if (inHead) align.push(((t.attrGet('style') || '').match(/text-align:(\w+)/) || [])[1] || 'left');
      row.push(inline(tokens[i + 1].children));
    }
  }
  const n = Math.max(head.length, ...rows.map((r) => r.length), 1);
  for (const r of rows) while (r.length < n) r.push([]);
  while (head.length < n) head.push([]);
  return [{ t: 'table', head, rows, align }, i + 1];
}

// -- the tree, finished: title, cover fields, captions, generated figures ---------------------------------------------
const FIELD_KEYS = { 'document id': 'docid', 'doc id': 'docid', version: 'version', status: 'status', owner: 'owner',
  reviewers: 'reviewers', date: 'date', 'ip name': 'ip', 'module': 'ip', 'top module': 'ip' };

function cleanTitle(raw) {
  // "Hardware Architecture Specification: m_soc_top (…) — Hardware Architecture Specification (HAS)" → name + kind, once
  const parts = raw.split(/\s+—\s+/);
  const kind = parts.length > 1 ? parts.pop() : '';
  let name = parts.join(' — ');
  const base = kind.replace(/\s*\([^)]*\)\s*$/, '').trim();
  if (base && name.toLowerCase().startsWith(base.toLowerCase())) name = name.slice(base.length).replace(/^[\s:—-]+/, '');
  return { name: name.trim() || kind, kind };
}

function fieldsOf(table) {
  // a key/value table: empty header, every first cell bold (`| **Version** | 0.3 |`)
  if (table.head.some((c) => plain(c).trim()) || table.head.length !== 2) return null;
  const out = [];
  for (const r of table.rows) {
    if (!(r[0].length === 1 && r[0][0].t === 'b')) return null;
    out.push([plain(r[0]).trim(), r[1]]);
  }
  return out;
}

const HEX = (s) => { const m = String(s).replace(/[_\s]/g, '').match(/0x([0-9a-f]+)/i); return m ? BigInt('0x' + m[1]) : null; };
const hex = (v) => { const s = v.toString(16).toUpperCase().padStart(8, '0'); return '0x' + s.replace(/(?=(?:[0-9A-F]{4})+$)(?!^)/g, '_'); };

function regionClass(text) {
  const s = text.toLowerCase();
  if (/plic|interrupt|irq/.test(s)) return 'irq';
  if (/dram|ddr|sram|rom|memory|cache|buffer|ram\b/.test(s)) return 'memory';
  if (/clk|clock|reset|rst|uart|gpio|timer|clint|apb|peripheral|csr|register/.test(s)) return 'clockreset';
  if (/cpu|npu|core|dma|accelerator/.test(s)) return 'compute';
  return 'interconnect';
}

function memmapOf(table) {
  const head = table.head.map((c) => plain(c).toLowerCase());
  const base = head.findIndex((h) => /\bbase\b/.test(h)), end = head.findIndex((h) => /\bend\b|\blimit\b/.test(h));
  if (base < 0 || end < 0) return null;
  const name = head.findIndex((h, k) => k !== base && k !== end && /region|block|name|slave|target|module/.test(h));
  const target = head.findIndex((h, k) => k !== base && k !== end && k !== name && /target|slave|module|path|owner/.test(h));
  const size = head.findIndex((h) => /\bsize\b/.test(h));
  const rows = [];
  for (const r of table.rows) {
    const b = HEX(plain(r[base])), e = HEX(plain(r[end]));
    if (b === null || e === null || e < b) continue;
    const label = plain(r[name >= 0 ? name : 0]).trim();
    const tgt = target >= 0 ? plain(r[target]).trim() : '';
    rows.push({ base: b, end: e, name: label, target: tgt, size: size >= 0 ? plain(r[size]).trim() : '', cls: regionClass(`${label} ${tgt}`) });
  }
  if (rows.length < 2) return null;
  rows.sort((a, b) => (a.base < b.base ? 1 : -1)); // highest address on top
  const out = [];
  for (let k = 0; k < rows.length; k++) {
    const r = rows[k];
    out.push({ base: hex(r.base), end: hex(r.end), name: r.name, target: r.target, size: r.size, cls: r.cls });
    const below = rows[k + 1];
    if (below && below.end + 1n < r.base) out.push({ base: hex(below.end + 1n), end: hex(r.base - 1n), name: 'Reserved', target: '', size: '', cls: 'reserved' });
  }
  return out;
}

function breakable(c) {
  // long identifiers in table cells may break after `_` (never inside IDs like REQ-FUNC-001)
  return c.map((x) => (typeof x === 'string' ? x.replace(/(\w{12,})/g, (w) => w.replace(/_/g, '_' + ZWSP))
    : x.t === 'code' ? { ...x, v: x.v.replace(/([_/.])/g, '$1' + ZWSP) } : x.c ? { ...x, c: breakable(x.c) } : x));
}

function finish(blocks, doc) {
  // title (the first H1), heading levels (## → chapter), captions joined to their table / figure, the cover fields
  const out = [];
  for (const b of blocks) {
    if (b.t === 'h' && b.level === 1 && !doc.title) { doc.title = cleanTitle(plain(b.c)); continue; }
    if (b.t === 'h') { b.level = Math.max(1, b.level - 1); out.push(b); continue; }
    if (b.t === 'caption') {
      const prev = out[out.length - 1];
      if (prev && ['table', 'diagram', 'code', 'memmap'].includes(prev.t) && !prev.caption) { prev.caption = b.c; continue; }
    }
    if (b.t === 'list') b.items = b.items.map((it) => finish(it, doc));
    if (b.t === 'quote') b.blocks = finish(b.blocks, doc);
    out.push(b);
  }
  const result = [];
  for (const b of out) {
    result.push(b);
    if (b.t !== 'table') continue;
    const fields = fieldsOf(b);
    if (fields) {
      b.kind = 'fields';
      if (!doc.fields) doc.fields = fields;
    }
    const map = memmapOf(b);
    if (map) {
      const of = b.caption ? plain(b.caption).match(/^Table\s+([\w-]+)/i) : null;
      result.push({ t: 'memmap', rows: map, caption: [`Visual memory map${of ? ` of Table ${of[1]}` : ''} (drawn from the table, highest address on top)`] });
    }
    if (b.caption && /pipeline/i.test(plain(b.caption))) {
      b.kind = 'pipeline';
      const names = [];
      b.fills = b.rows.map((r) => r.map((c, k) => {
        const s = plain(c).trim();
        if (!k || !s || /^[-–—.]$/.test(s)) return null;
        if (!names.includes(s)) names.push(s);
        return names.indexOf(s) % 8;
      }));
    }
    b.rows = b.rows.map((r) => r.map(breakable));
  }
  return result;
}

function csrAppendix(maps, isHas) {
  // the register map(s) from spec/csr/<ip>.json (Q3TUI's CsrMap): generated, never typed into the documents
  const ok = maps.filter((m) => m.data && m.data.has_registers !== false && (m.data.registers || []).length);
  if (!ok.length) return [];
  const out = [];
  if (isHas) {
    out.push({ t: 'h', level: 1, c: ['Appendix A. Register summary (generated from spec/csr/*.json)'], appendix: true });
    const rows = [];
    for (const m of ok) for (const r of m.data.registers) rows.push([[m.ip], [{ t: 'code', v: m.data.module_name || '' }], [hex(BigInt(r.offset))], [{ t: 'code', v: r.name }], [r.description || '']]);
    out.push({ t: 'table', head: [['IP'], ['Module'], ['Offset'], ['Register'], ['Description']], rows: rows.map((r) => r.map(breakable)), align: [], caption: ['Table A-1: Software-visible registers of every IP (offsets relative to each IP\'s base address)'] });
    return out;
  }
  for (const [n, m] of ok.entries()) {
    const letter = String.fromCharCode(65 + n), d = m.data;
    out.push({ t: 'h', level: 1, c: [`Appendix ${letter}. Register map (generated from ${m.rel})`], appendix: true });
    out.push({ t: 'p', c: [`Register block `, { t: 'code', v: d.module_name || '' }, `${d.parent ? `, instantiated in ` : ''}`, ...(d.parent ? [{ t: 'code', v: d.parent }] : []), `; ${d.data_width || 32}-bit registers, ${d.addr_width || 16}-bit APB address${d.asynchronous ? '; registers on a clock asynchronous to the APB clock' : ''}.`] });
    out.push({ t: 'table', head: [['Offset'], ['Register'], ['Description']], align: [],
      rows: d.registers.map((r) => [[hex(BigInt(r.offset))], [{ t: 'code', v: r.name }], [r.description || '']]).map((r) => r.map(breakable)),
      caption: [`Table ${letter}-1: Register summary of ${d.module_name || m.ip}`] });
    d.registers.forEach((r, k) => {
      out.push({ t: 'h', level: 2, c: [`${letter}.${k + 1} `, { t: 'code', v: r.name }, ` (offset ${hex(BigInt(r.offset))})`] });
      if (r.description) out.push({ t: 'p', c: [r.description] });
      out.push({ t: 'diagram', lang: 'wavedrom', src: JSON.stringify(bitfield(r, d.data_width || 32)), caption: [`Figure ${letter}-${k + 1}: Bit fields of ${r.name}`] });
      const fields = [...(r.fields || [])].sort((a, b) => b.msb - a.msb);
      out.push({ t: 'table', head: [['Bits'], ['Field'], ['Type'], ['Reset'], ['Description']], align: [],
        rows: fields.map((f) => [[f.msb === f.lsb ? `${f.msb}` : `${f.msb}:${f.lsb}`], [{ t: 'code', v: f.name }], [f.type || ''], [`0x${Number(f.reset || 0).toString(16).toUpperCase()}`], [f.description || '']]).map((x) => x.map(breakable)),
        caption: [`Table ${letter}-${k + 2}: Fields of ${r.name}`] });
    });
  }
  return out;
}

function bitfield(reg, width) {
  // WaveDrom `reg`: LSB first, gaps as reserved (no name)
  const fields = [...(reg.fields || [])].sort((a, b) => a.lsb - b.lsb), parts = [];
  let bit = 0;
  for (const f of fields) {
    if (f.lsb > bit) parts.push({ bits: f.lsb - bit });
    parts.push({ name: f.name, bits: f.msb - f.lsb + 1, attr: f.type || '', type: f.name === 'reserved' ? 1 : 2 });
    bit = f.msb + 1;
  }
  if (bit < width) parts.push({ bits: width - bit });
  return { reg: parts, config: { bits: width, lanes: 1, hspace: 640, fontsize: 12, vflip: false } };
}

function columnWidths(b) {
  // like a browser's table layout: natural widths when they fit, else each column its longest word plus a share of the
  // rest in proportion to how much more it would take (fractions; spec.typ multiplies by 1fr)
  const n = b.head.length, budget = 100; // ≈ average characters of 8 pt text across the portrait text width
  // a word's width in average characters: capitals, digits and bold header text are wider; + 2 for the cell's inset
  const width = (w, bold) => [...w].reduce((a, ch) => a + (/[A-Z0-9_#%@&mwMW]/.test(ch) ? 1.25 : 1), 0) * (bold ? 1.12 : 1);
  const words = (c) => plain(c).split(/[\s\u200b]+/);
  const mx = Array(n).fill(0), mn = Array(n).fill(3);
  [b.head, ...b.rows].forEach((r, i) => r.forEach((c, k) => {
    mx[k] = Math.max(mx[k], width(plain(c), !i) + 2);
    mn[k] = Math.max(mn[k], Math.min(20, Math.max(0, ...words(c).map((w) => width(w, !i)))) + 2);
  }));
  if (mx.reduce((a, v) => a + v, 0) <= budget) return null;
  const extra = mx.map((v, k) => Math.max(0, Math.min(v, 70) - mn[k])), sum = extra.reduce((a, v) => a + v, 0) || 1;
  const left = Math.max(0, budget - mn.reduce((a, v) => a + v, 0));
  return mn.map((v, k) => Math.round((v + (left * extra[k]) / sum) * 100) / 100);
}

function sizeTables(blocks) {
  for (const b of blocks) {
    if (b.t === 'table' && b.kind !== 'fields' && b.widths === undefined) b.widths = columnWidths(b);
    else if (b.t === 'list') b.items.forEach(sizeTables);
    else if (b.t === 'quote') sizeTables(b.blocks);
  }
}

// -- the conventions page (code, every document the same): notation, register access types, the key to timing diagrams --
const TIMING_KEY = {
  signal: [
    { name: 'Clock', wave: 'p.....' },
    { name: 'HIGH to LOW', wave: '1..0..' },
    { name: 'LOW to HIGH', wave: '0..1..' },
    { name: 'Bus stable', wave: '=.....', data: ['value'] },
    { name: 'Bus change', wave: '=..=..', data: ['A', 'B'] },
    { name: 'Unknown / do not care', wave: 'x.....' },
    { name: 'High impedance', wave: 'z.....' },
  ],
};
const cell = (...parts) => parts.map((p) => (typeof p === 'string' ? p : { t: 'code', v: p[0] }));

function conventions(blocks, hasRegs) {
  const timing = blocks.some((b) => b.t === 'diagram' && b.lang === 'wavedrom' && /\bsignal\b/.test(b.src));
  const out = [{ t: 'h', level: 1, c: ['Conventions'] },
    { t: 'p', c: ['This document uses the following notation.'] },
    { t: 'table', head: [['Notation'], ['Meaning']], align: [], caption: ['Table C-1: Notation'], rows: [
      [cell(['0x1F'], ', ', ["8'h1F"]), cell('hexadecimal value (', ["8'h1F"], ' in RTL)')],
      [cell(["4'b1010"]), cell('binary value')],
      [cell(['[7:0]']), cell('bit range, most significant bit first')],
      [cell(['i_'], ' / ', ['o_']), cell('input / output port')],
      [cell(['_n']), cell('active-low signal (', ['i_rst_n'], ')')],
      [cell(['PARA_'], ' / ', ['LPARA_']), cell('parameter / local parameter')],
      [cell(['m_<function>']), cell('module')],
      [cell(['REQ-<AREA>-<NNN>']), cell('requirement (HAS §8.2)')],
      [cell(['HAS §x.y'], ', ', ['Table HAS-x-y']), cell('a part, table or figure of the HAS')],
    ].map((r) => r.map(breakable)) }];
  if (hasRegs) out.push({ t: 'table', head: [['Type'], ['Access']], align: [], caption: ['Table C-2: Register field types'], rows: [
    [cell(['RW']), cell('software read / write')],
    [cell(['RO']), cell('read only, driven by hardware; a reserved field reads 0')],
    [cell(['RWI']), cell('software read / write, hardware may also write (software wins a same-cycle write)')],
    [cell(['W1C']), cell('software writes 1 to clear, hardware sets')],
  ].map((r) => r.map(breakable)) });
  if (timing) out.push(
    { t: 'p', c: ['Timing diagrams draw every signal against the clock in the top lane; the labels T0, T1, … above mark the clock cycles. A diagram shows only the relations it draws: assume no timing that is not drawn.'] },
    { t: 'diagram', lang: 'wavedrom', src: JSON.stringify(TIMING_KEY), caption: ['Figure C-1: Key to timing diagram conventions'] });
  return out;
}

function tree(markdown, csr = []) {
  const doc = { title: null, fields: null, blocks: [] };
  const [blocks] = parseBlocks(md.parse(markdown, {}), 0, null);
  doc.blocks = finish(blocks, doc);
  const isHas = csr.some((m) => m.isHas);
  const appendix = csrAppendix(csr, isHas);
  // the conventions page goes before the second chapter (after §0, document control), as a TRM's preface
  const chapters = doc.blocks.map((b, i) => (b.t === 'h' && b.level === 1 ? i : -1)).filter((i) => i >= 0);
  if (chapters.length > 1) doc.blocks.splice(chapters[1], 0, ...conventions([...doc.blocks, ...appendix], appendix.length > 0));
  doc.blocks.push(...appendix);
  sizeTables(doc.blocks);
  doc.title = doc.title || { name: 'Specification', kind: '' };
  const meta = {};
  for (const [k, v] of doc.fields || []) if (FIELD_KEYS[k.toLowerCase()] && !meta[FIELD_KEYS[k.toLowerCase()]]) meta[FIELD_KEYS[k.toLowerCase()]] = plain(v).trim();
  if (meta.docid) meta.docid = meta.docid.split(/\s+/)[0]; // (the identifier, not a note after it)
  doc.meta = meta;
  doc.module = meta.ip || (doc.title.name.match(/\b[a-z]\w*_\w+/) || [doc.title.name.split(/\s/)[0]])[0];
  return doc;
}

// -- diagrams --------------------------------------------------------------------------------------------------------
function svgSize(svg) {
  const vb = svg.match(/<svg[^>]*\sviewBox="([^"]+)"/);
  const v = vb ? vb[1].trim().split(/[\s,]+/).map(Number) : [];
  if (v.length === 4 && v[2] > 0 && v[3] > 0) return { w: v[2], h: v[3] };
  const w = svg.match(/<svg[^>]*\swidth="([\d.]+)(px)?"/), h = svg.match(/<svg[^>]*\sheight="([\d.]+)(px)?"/);
  return w && h ? { w: +w[1], h: +h[1] } : null;
}

function minFontPx(svg) {
  // the smallest text size the diagram uses (px; pt converted)
  const sizes = [];
  for (const m of svg.matchAll(/font-size\s*[:=]\s*"?\s*([\d.]+)\s*(px|pt|em)?/gi)) {
    const v = +m[1] * (m[2] === 'pt' ? 4 / 3 : m[2] === 'em' ? 16 : 1);
    if (v >= 4) sizes.push(v);
  }
  return sizes.length ? Math.min(...sizes) : 14;
}

function setRootSize(svg, size) {
  // Typst takes the natural size from width / height: make them the viewBox's (Mermaid writes width="100%")
  return svg.replace(/<svg\b([^>]*)>/, (all, attrs) => {
    let a = attrs.replace(/\s(width|height)="[^"]*"/g, '').replace(/\sstyle="[^"]*"/, '');
    return `<svg${a} width="${size.w}" height="${size.h}">`;
  });
}

function drawD2(job, src, file) {
  const input = `${file}.d2`, out = `${file}.svg`;
  const vendor = (job.style || 'vendor') !== 'color', prelude = vendor ? D2_VENDOR : D2_CLASSES;
  fs.writeFileSync(input, prelude + (vendor ? boldBuses(src) : src));
  const r = spawnSync(job.d2, ['--layout', 'elk', '--pad', '16', '--font-regular', path.join(job.fonts, 'DejaVuSans.ttf'),
    '--font-bold', path.join(job.fonts, 'DejaVuSans-Bold.ttf'), '--font-italic', path.join(job.fonts, 'DejaVuSans-Oblique.ttf'), input, out],
  { encoding: 'utf8', timeout: 120000 });
  if (r.status !== 0 || !fs.existsSync(out)) {
    // "err: failed to compile …/f5.d2: line:10:16: maps must be terminated with }" → the part after the file name
    const lines = (r.stderr || r.stdout || String(r.error || '')).split('\n').filter((l) => /\berr(or)?:/i.test(l));
    const skip = prelude.split('\n').length - 1; // (line numbers of the source as written, without the class prelude)
    const msg = lines.map((l) => l.replace(/^.*?\berr(or)?:\s*/i, '').replace(/^failed to compile \S+\.d2:\s*/i, '')
      .replace(/\S+\.d2:(\d+):(\d+):/g, (_, ln, col) => `line ${Math.max(1, ln - skip)}:${col}:`)).join('; ');
    throw new Error(msg || 'd2 failed');
  }
  let svg = fs.readFileSync(out, 'utf8');
  // the fonts D2 measured with are DejaVu: name them so (Typst has no web fonts), drop the embedded copies
  svg = svg.replace(/@font-face\s*\{[^}]*\}/g, '')
    .replace(/font-family:\s*"?d2-\d+-font-bold"?/g, 'font-family:DejaVu Sans;font-weight:bold')
    .replace(/font-family:\s*"?d2-\d+-font-italic"?/g, 'font-family:DejaVu Sans;font-style:italic')
    .replace(/font-family:\s*"?d2-\d+-font-[\w-]+"?/g, 'font-family:DejaVu Sans');
  return svg;
}

// -- block diagrams (```blocks): a netlist laid out by ELK, drawn in the style of vendor TRMs ---------------------------
// `top <module>` then one connection per line: `<block>.<port> -> <block>.<port> : <width | bus>` (`<->` both ways);
// `top.<pin>` is a pin of the module itself, drawn on its border (inputs left, outputs right). Code draws the boxes, the
// pins with their names inside the blocks, orthogonal wires with line jumps, buses thick with their name, a "/ width"
// slash on a wider signal — and the same picture as a draw.io file a person can edit.
const NET = /^([A-Za-z_]\w*)\.(\S+)\s*(<->|->|<-)\s*([A-Za-z_]\w*)\.(\S+?)(?:\s*:\s*(.+?))?\s*$/;
function parseNetlist(src) {
  let top = null;
  const nets = [], errors = [];
  for (const [i, raw] of src.split('\n').entries()) {
    const ln = raw.replace(/#.*$/, '').trim();
    if (!ln) continue;
    const t = ln.match(/^top\s+(\S+)$/);
    if (t) { top = t[1]; continue; }
    const m = ln.match(NET);
    if (!m) { errors.push(`line ${i + 1}: "${ln}" is not \`<block>.<port> -> <block>.<port> : <label>\``); continue; }
    let [, a, ap, op, b, bp, label] = m;
    if (op === '<-') [a, ap, b, bp] = [b, bp, a, ap];
    const width = label && /^\d+$/.test(label) ? +label : 1;
    nets.push({ from: [a, ap], to: [b, bp], label: label || '', width, both: op === '<->', bus: op === '<->' || (!!label && !/^\d+$/.test(label)) });
  }
  if (!top) errors.unshift('no `top <module>` line');
  return { top: top || 'top', nets, errors };
}

const BLK = { PORT_PX: 10.5, TITLE_PX: 12, PIN: 18, TITLE_H: 30, CH: 0.6 };  // CH: DejaVu Sans average glyph width / size
let elkLib = null;
async function drawBlocks(src) {
  const { top, nets, errors } = parseNetlist(src);
  if (errors.length) throw new Error(errors.join('; '));
  if (!nets.length) throw new Error('no connections');
  if (!elkLib) elkLib = new (require('elkjs/lib/elk.bundled.js'))();
  const { PORT_PX, TITLE_PX, PIN, TITLE_H, CH } = BLK;
  const tw = (s, px) => s.length * px * CH;
  const blocks = new Map(), pins = new Map();
  for (const n of nets) {
    for (const [end, side] of [[n.from, 'out'], [n.to, 'in']]) {
      if (end[0] === 'top') { if (!pins.has(end[1])) pins.set(end[1], { name: end[1], dir: side === 'out' ? 'in' : 'out' }); continue; }
      if (!blocks.has(end[0])) blocks.set(end[0], new Map());
      if (!blocks.get(end[0]).has(end[1])) blocks.get(end[0]).set(end[1], { name: end[1], dir: side });
    }
  }
  const blockNode = (id, portMap) => {
    const ps = [...portMap.values()], left = ps.filter((p) => p.dir === 'in'), right = ps.filter((p) => p.dir !== 'in');
    const lw = Math.max(0, ...left.map((p) => tw(p.name, PORT_PX))), rw = Math.max(0, ...right.map((p) => tw(p.name, PORT_PX)));
    const width = Math.max(tw(id, TITLE_PX) + 24, lw + rw + 36);
    const height = TITLE_H + Math.max(left.length, right.length, 1) * PIN + 6;
    const port = (p, i, side) => ({ id: `${id}.${p.name}`, width: 6, height: 6, name: p.name,
      x: side === 'WEST' ? -3 : width - 3, y: TITLE_H + i * PIN + PIN / 2 - 3, layoutOptions: { 'elk.port.side': side } });
    return { id, width, height, layoutOptions: { 'elk.portConstraints': 'FIXED_POS' },
      ports: [...left.map((p, i) => port(p, i, 'WEST')), ...right.map((p, i) => port(p, i, 'EAST'))] };
  };
  const pinList = [...pins.values()];
  const pad = (dir) => 14 + Math.max(0, ...pinList.filter((p) => p.dir === dir).map((p) => tw(p.name, PORT_PX)));
  const pid = (end) => `${end[0]}.${end[1]}`;
  const out = await elkLib.layout({
    id: 'root',
    layoutOptions: { 'elk.algorithm': 'layered', 'elk.direction': 'RIGHT', 'elk.edgeRouting': 'ORTHOGONAL',
      'elk.hierarchyHandling': 'INCLUDE_CHILDREN', 'elk.padding': `[top=6,left=${pad('in')},bottom=6,right=${pad('out')}]` },
    children: [{
      id: 'top', ports: pinList.map((p) => ({ id: `top.${p.name}`, width: 8, height: 8, name: p.name, dir: p.dir,
        layoutOptions: { 'elk.port.side': p.dir === 'in' ? 'WEST' : 'EAST' } })),
      layoutOptions: { 'elk.portConstraints': 'FIXED_SIDE', 'elk.padding': '[top=30,left=44,bottom=12,right=44]',
        'elk.spacing.nodeNode': '28', 'elk.layered.spacing.nodeNodeBetweenLayers': '40', 'elk.spacing.edgeEdge': '10',
        'elk.layered.spacing.edgeNodeBetweenLayers': '16', 'elk.spacing.portPort': '22', 'elk.layered.nodePlacement.strategy': 'NETWORK_SIMPLEX' },
      children: [...blocks.entries()].map(([id, ps]) => blockNode(id, ps)),
      edges: nets.map((n, i) => ({ id: `e${i}`, sources: [pid(n.from)], targets: [pid(n.to)] })),
    }],
  });
  const T = out.children[0];
  const ports = new Map();
  for (const p of T.ports) ports.set(p.id, { ...p, ax: T.x + p.x + p.width / 2, ay: T.y + p.y + p.height / 2 });
  for (const c of T.children) for (const p of c.ports) ports.set(p.id, { ...p, ax: T.x + c.x + p.x + p.width / 2, ay: T.y + c.y + p.y + p.height / 2 });
  const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const W = out.width, H = out.height, svg = [];
  svg.push(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" font-family="DejaVu Sans">`);
  svg.push(`<rect x="0" y="0" width="${W}" height="${H}" fill="#fff"/>`);
  svg.push(`<rect x="${T.x}" y="${T.y}" width="${T.width}" height="${T.height}" fill="none" stroke="#000" stroke-width="1.6"/>`);
  svg.push(`<text x="${T.x + 8}" y="${T.y + 18}" font-size="13" font-weight="bold">${esc(top)}</text>`);
  const drawn = T.edges.map((e, i) => {
    const s = e.sections[0], n = nets[i];
    const pts = [s.startPoint, ...(s.bendPoints || []), s.endPoint].map((p) => [T.x + p.x, T.y + p.y]);
    // a wire at a pin of the module ends at the edge of the pin's square (the square would hide the arrow)
    const pull = (k, toward, end) => { const c = ports.get(pid(end)).ax; pts[k][0] = c + Math.sign(pts[toward][0] - c) * 4; };
    if (n.from[0] === 'top') pull(0, 1, n.from);
    if (n.to[0] === 'top') pull(pts.length - 1, pts.length - 2, n.to);
    return { n, pts };
  });
  // line jumps: a horizontal segment hops (a small arc) over every vertical segment of another wire it crosses
  const verticals = drawn.flatMap((d, i) => d.pts.slice(1).map((b, k) => [d.pts[k], b])
    .filter(([a, b]) => a[0] === b[0]).map(([a, b]) => ({ x: a[0], y0: Math.min(a[1], b[1]), y1: Math.max(a[1], b[1]), i, bus: d.n.bus })));
  const wirePath = (line, i) => {
    let d = `M${line[0].join(',')}`;
    for (let k = 0; k + 1 < line.length; k++) {
      const [a, b] = [line[k], line[k + 1]];
      if (a[1] === b[1]) {
        const dir = Math.sign(b[0] - a[0]);
        const hops = verticals.filter((v) => v.i !== i && v.y0 + 1 < a[1] && a[1] < v.y1 - 1).map((v) => ({ x: v.x, r: v.bus ? 5.5 : 4 }))
          .filter((h) => (h.x - a[0]) * dir > h.r + 1 && (b[0] - h.x) * dir > h.r + 1).sort((p, q) => (p.x - q.x) * dir);
        for (const h of hops) d += ` L${h.x - dir * h.r},${a[1]} A${h.r},${h.r} 0 0 ${dir > 0 ? 1 : 0} ${h.x + dir * h.r},${a[1]}`;
      }
      d += ` L${b.join(',')}`;
    }
    return d;
  };
  const head = (tip, from, big) => {  // (a polygon, not an SVG marker: every reader draws it the same)
    const [L, Wd] = big ? [11, 5.5] : [8, 3.5];
    const dx = Math.sign(tip[0] - from[0]), dy = Math.sign(tip[1] - from[1]), bx = tip[0] - dx * L, by = tip[1] - dy * L;
    return `<polygon points="${tip.join(',')} ${bx - dy * Wd},${by + dx * Wd} ${bx + dy * Wd},${by - dx * Wd}" fill="#000"/>`;
  };
  const trim = (tip, from, big) => [tip[0] - Math.sign(tip[0] - from[0]) * (big ? 6 : 4), tip[1] - Math.sign(tip[1] - from[1]) * (big ? 6 : 4)];
  for (const [i, { n, pts }] of drawn.entries()) {
    const end = pts.length - 1, line = pts.map((p) => [...p]);
    line[end] = trim(pts[end], pts[end - 1], n.bus);
    if (n.both) line[0] = trim(pts[0], pts[1], n.bus);
    svg.push(`<path d="${wirePath(line, i)}" fill="none" stroke="#000" stroke-width="${n.bus ? 3 : 1.1}" stroke-linejoin="miter"/>`);
    svg.push(head(pts[end], pts[end - 1], n.bus));
    if (n.both) svg.push(head(pts[0], pts[1], n.bus));
    // "/ width" (or the bus name) on the longest horizontal segment, near its end at a module pin (else its start)
    let seg = null;
    for (let k = 0; k + 1 < pts.length; k++) {
      const [a, b] = [pts[k], pts[k + 1]];
      if (a[1] === b[1] && (!seg || Math.abs(b[0] - a[0]) > seg.len)) seg = { len: Math.abs(b[0] - a[0]), a, b };
    }
    const tag = n.bus ? n.label : (n.width > 1 ? String(n.width) : null);
    if (seg && seg.len > 44 && tag) {
      const [from, to] = n.to[0] === 'top' ? [seg.b, seg.a] : [seg.a, seg.b];
      const x = from[0] + Math.sign(to[0] - from[0]) * Math.min(22, seg.len / 2), y = from[1];
      svg.push(`<line x1="${x - 4}" y1="${y + 6}" x2="${x + 4}" y2="${y - 6}" stroke="#000" stroke-width="1.1"/>`);
      svg.push(`<text x="${x + 3}" y="${y - 7}" font-size="${PORT_PX}">${esc(tag)}</text>`);
    }
  }
  for (const c of T.children) {
    const x = T.x + c.x, y = T.y + c.y;
    svg.push(`<rect x="${x}" y="${y}" width="${c.width}" height="${c.height}" fill="#fff" stroke="#000" stroke-width="1.2"/>`);
    svg.push(`<text x="${x + c.width / 2}" y="${y + 19}" font-size="${TITLE_PX}" font-weight="bold" text-anchor="middle">${esc(c.id)}</text>`);
    for (const p of c.ports) {
      const west = p.x < c.width / 2, py = y + p.y + p.height / 2;
      svg.push(`<text x="${west ? x + 6 : x + c.width - 6}" y="${py + 3.5}" font-size="${PORT_PX}" text-anchor="${west ? 'start' : 'end'}">${esc(p.name)}</text>`);
    }
  }
  for (const p of T.ports) {
    const P = ports.get(p.id), west = p.dir === 'in';
    svg.push(`<rect x="${P.ax - 4}" y="${P.ay - 4}" width="8" height="8" fill="#fff" stroke="#000" stroke-width="1.1"/>`);
    svg.push(`<text x="${west ? P.ax - 8 : P.ax + 8}" y="${P.ay + 3.5}" font-size="${PORT_PX}" text-anchor="${west ? 'end' : 'start'}">${esc(p.name)}</text>`);
  }
  svg.push('</svg>');
  // the same picture for draw.io (boxes, pins, wire bend points; draw.io draws its own line jumps)
  const cells = ['<mxCell id="0"/>', '<mxCell id="1" parent="0"/>'], cellOf = new Map();
  let k = 2;
  const box = (id, label, x, y, w, h, style) => cells.push(
    `<mxCell id="${id}" value="${esc(label)}" style="${style}" vertex="1" parent="1"><mxGeometry x="${x}" y="${y}" width="${w}" height="${h}" as="geometry"/></mxCell>`);
  box('top', top, T.x, T.y, T.width, T.height, 'rounded=0;whiteSpace=wrap;html=1;fillColor=none;strokeWidth=2;align=left;verticalAlign=top;spacingLeft=6;fontStyle=1;');
  for (const c of T.children) box(`b_${c.id}`, c.id, T.x + c.x, T.y + c.y, c.width, c.height, 'rounded=0;whiteSpace=wrap;html=1;fillColor=#FFFFFF;strokeColor=#000000;verticalAlign=top;fontStyle=1;');
  for (const [id, P] of ports) {
    const cid = `p${k++}`, isTop = id.startsWith('top.');
    const outside = isTop ? P.dir === 'in' : P.x >= 1;  // (the label of a module pin goes outside, of a block port inside)
    cellOf.set(id, cid);
    box(cid, P.name, P.ax - 4, P.ay - 4, 8, 8, `rounded=0;html=1;fillColor=#FFFFFF;strokeColor=#000000;fontSize=10;`
      + `labelPosition=${outside === isTop ? 'left' : 'right'};align=${outside === isTop ? 'right' : 'left'};spacing${outside === isTop ? 'Right' : 'Left'}=4;`);
  }
  for (const { n, pts } of drawn) {
    const mid = pts.slice(1, -1).map((p) => `<mxPoint x="${p[0]}" y="${p[1]}"/>`).join('');
    cells.push(`<mxCell id="e${k++}" value="${n.bus || n.width > 1 ? esc(n.label) : ''}" style="edgeStyle=orthogonalEdgeStyle;rounded=0;html=1;jumpStyle=arc;jumpSize=8;endArrow=block;endFill=1;${n.both ? 'startArrow=block;startFill=1;' : ''}strokeWidth=${n.bus ? 3 : 1};strokeColor=#000000;fontSize=10;" edge="1" parent="1" source="${cellOf.get(pid(n.from))}" target="${cellOf.get(pid(n.to))}"><mxGeometry relative="1" as="geometry"><Array as="points">${mid}</Array></mxGeometry></mxCell>`);
  }
  const drawio = `<mxfile host="q3tui"><diagram name="${esc(top)}"><mxGraphModel dx="${W}" dy="${H}" grid="0" page="0"><root>${cells.join('')}</root></mxGraphModel></diagram></mxfile>\n`;
  return { svg: svg.join('\n'), drawio };
}

// every font-family in a drawing → DejaVu Sans (unquoted: the value may sit inside a style="…" attribute)
const FONT_LIST = /font-family\s*:\s*(?:&quot;[^&]*&quot;|"[^"]*"|'[^']*'|[^;,"}<>]+)(?:\s*,\s*(?:&quot;[^&]*&quot;|"[^"]*"|'[^']*'|[^;,"}<>]+))*/g;
const oneFont = (svg) => svg.replace(FONT_LIST, 'font-family:DejaVu Sans').replace(/font-family="[^"]*"/g, 'font-family="DejaVu Sans"');

let wave = null;
function drawWave(src) {
  if (!wave) {
    const skins = require('wavedrom/skins/default.js');
    wave = { render: require('wavedrom').renderAny, onml: require('onml'), json5: require('json5'), skin: skins };
  }
  const source = wave.json5.parse(src); // (WaveJSON is JSON5: comments, unquoted keys; never evaluated as code)
  if (source.signal) waveFit(source);
  if (source.reg) regFit(source);
  let svg = wave.onml.s(wave.render(0, source, wave.skin));
  svg = oneFont(svg.replace(/font-stretch:normal;?/g, '')).replace(/font-family:DejaVu Sans/g, 'font-family:DejaVu Sans;font-stretch:condensed');
  svg = svg.replace(/#0041c4/gi, '#1d3557'); // (lane names in the document's ink, not WaveDrom's blue)
  if (source.signal) svg = padLaneNames(svg, source);
  return svg;
}

function regFit(source) {
  // a register is one bar for all its bits (as vendor TRMs), never split into lanes; a field too narrow for its name
  // has it written vertically, and the bar is as tall as the longest such name
  const cfg = source.config || {}, bits = source.reg.reduce((n, f) => n + (f.bits || 0), 0) || 32;
  const hspace = Math.max(cfg.hspace || 0, 640), fontsize = cfg.fontsize || 12, step = hspace / bits, ch = fontsize * 0.6;
  let tall = 0;
  for (const f of source.reg) {
    if (f.name === undefined || String(f.name).length * ch + 4 <= step * (f.bits || 1)) continue;
    f.rotate = -90;
    tall = Math.max(tall, String(f.name).length * ch + 8);
  }
  source.config = { ...cfg, bits, lanes: 1, hspace, fontsize, vspace: Math.max(cfg.vspace || 80, tall + 2 * fontsize + 16) };
}

function waveFit(source) {
  // cycle labels T0…Tn over the clock (as vendor TRMs), and the lanes widened (hscale) so every data label fits its
  // cells: WaveDrom draws a cycle 2 × 20 px × hscale wide and lets a longer label run over the next transition
  const lanes = [];
  const walk = (x) => { if (Array.isArray(x)) x.forEach(walk); else if (x && typeof x === 'object' && typeof x.wave === 'string') lanes.push(x); };
  walk(source.signal);
  const cycles = Math.max(0, ...lanes.map((l) => l.wave.replace(/[|<>]/g, '').length));
  // (one label more than WaveDrom 3.11 draws: it appends "0" to the last label of the list)
  if (!source.head && cycles) source.head = { tick: Array.from({ length: cycles + 2 }, (_, i) => `T${i}`).join(' ') };
  let need = 1;
  for (const l of lanes) {
    const data = Array.isArray(l.data) ? l.data : typeof l.data === 'string' ? l.data.trim().split(/\s+/) : [];
    let k = 0;
    const w = l.wave.replace(/[|<>]/g, '');
    for (let i = 0; i < w.length && k < data.length; i++) {
      if (!/[=2-9]/.test(w[i])) continue;
      let span = 1;
      while (w[i + span] === '.') span++;
      need = Math.max(need, (String(data[k++]).length * 6.6 + 10) / (40 * span));
    }
  }
  const cur = Number((source.config || {}).hscale) || 1;
  if (need > cur) source.config = { ...(source.config || {}), hscale: Math.min(4, Math.ceil(need)) };
}

function padLaneNames(svg, source) {
  // WaveDrom sizes the name column for Helvetica: widen the view to the left so the longest name is never clipped
  const names = [];
  const walk = (x) => { if (Array.isArray(x)) x.forEach(walk); else if (x && typeof x === 'object' && typeof x.name === 'string') names.push(x.name); };
  walk(source.signal);
  const longest = Math.max(0, ...names.map((n) => n.length));
  const need = longest * 8.4 + 12; // DejaVu Sans condensed, 11 pt ≈ 8.4 px a character
  const vb = svg.match(/viewBox="([-\d.]+) ([-\d.]+) ([\d.]+) ([\d.]+)"/);
  const x0 = (svg.match(/<g transform="translate\(([\d.]+)/) || [])[1];
  if (!vb || !x0 || need <= +x0) return svg;
  const extra = Math.ceil(need - +x0);
  return svg.replace(vb[0], `viewBox="${+vb[1] - extra} ${vb[2]} ${+vb[3] + extra} ${vb[4]}"`)
    .replace(/(<svg[^>]*\swidth=")([\d.]+)/, (_, a, w) => a + (+w + extra));
}

let browser = null, tab = null;
async function drawMermaid(job, src) {
  if (!tab) {
    if (!job.chrome) throw new Error('no Chromium to draw Mermaid diagrams with');
    const puppeteer = (await import('puppeteer-core')).default;
    browser = await puppeteer.launch({ executablePath: job.chrome, headless: path.basename(job.chrome).includes('headless-shell') ? 'shell' : true });
    tab = await browser.newPage();
    const font = (f) => `url("file://${path.join(job.fonts, f)}")`;
    const page = path.join(job.work, 'mermaid.html');
    fs.writeFileSync(page, `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
      @font-face { font-family: "DejaVu Sans"; src: ${font('DejaVuSans.ttf')}; }
      @font-face { font-family: "DejaVu Sans"; font-weight: bold; src: ${font('DejaVuSans-Bold.ttf')}; }
      body { font-family: "DejaVu Sans"; margin: 0; }</style></head><body><div id="out"></div></body></html>`);
    await tab.goto(`file://${page}`, { waitUntil: 'load' });
    await tab.addScriptTag({ path: job.assets.mermaid });
    await tab.evaluate(async () => {
      await document.fonts.load('16px "DejaVu Sans"');
      const [cf, cs] = ['#E8F1FA', '#2B5B84'];
      mermaid.initialize({
        startOnLoad: false, theme: 'base', securityLevel: 'strict', htmlLabels: false, fontFamily: 'DejaVu Sans',
        themeVariables: { fontFamily: 'DejaVu Sans', fontSize: '14px', primaryColor: cf, primaryBorderColor: cs, primaryTextColor: '#111111',
          lineColor: '#475569', secondaryColor: '#F1F5F9', tertiaryColor: '#FFFFFF', noteBkgColor: '#FEF6E4', noteBorderColor: '#B7791F',
          noteTextColor: '#111111', actorBkg: cf, actorBorder: cs, signalColor: '#334155', labelBoxBkgColor: '#F1F5F9' },
        flowchart: { htmlLabels: false, nodeSpacing: 28, rankSpacing: 40, padding: 8 },
        state: { htmlLabels: false }, sequence: { useMaxWidth: false }, class: { htmlLabels: false },
      });
    });
  }
  let n = 0;
  const render = async (s) => tab.evaluate(async (code, id) => {
    try { return { svg: (await mermaid.render(id, code)).svg }; } catch (err) {
      document.getElementById(`d${id}`)?.remove();
      return { err: String((err && err.message) || err).split('\n').slice(0, 2).join(' ') };
    }
  }, s, `q3m${Date.now()}${n++}`);
  let r = await render(src);
  // a known model slip Mermaid cannot read, tried again repaired: a second colon in a one-line state note
  const lenient = src.replace(/^(\s*note\s+(?:left|right)\s+of\s+\w+\s*:)(.*)$/gm, (_, head, text) => head + text.replace(/:/g, ' —'));
  if (r.err && lenient !== src) {
    const again = await render(lenient);
    if (again.svg) r = again;
  }
  if (r.err) throw new Error(r.err);
  return oneFont(r.svg);
}

async function mermaidPdf(job, svg, size, file) {
  // fallback for a Mermaid SVG Typst cannot draw (HTML labels): the browser prints the drawing to a one-page PDF
  await tab.evaluate((s) => { document.getElementById('out').innerHTML = s; }, svg);
  await tab.pdf({ path: file, width: `${Math.ceil(size.w)}px`, height: `${Math.ceil(size.h) + 2}px`, printBackground: true, pageRanges: '1',
    margin: { top: 0, bottom: 0, left: 0, right: 0 } });
  return file;
}

function place(fig, lang) {
  // portrait page if the text stays ≥ 7.5 pt; else (or a wide block diagram) a landscape page; else a problem
  const wPt = fig.w * PT_PER_PX, hPt = fig.h * PT_PER_PX;
  const fit = (area) => Math.min(1, area.w / wPt, area.h / hPt);
  const textPt = (s) => fig.font * PT_PER_PX * s;
  let s = fit(PORTRAIT), landscape = false;
  const wide = lang !== 'wavedrom' && s < 1 && fig.w / fig.h > 1.8;
  if (wide || textPt(s) < MIN_TEXT_PT) {
    const s2 = fit(LANDSCAPE);
    if (s2 > s) { s = s2; landscape = true; }
  }
  return { width: Math.round(wPt * s * 10) / 10, landscape, textPt: Math.round(textPt(s) * 10) / 10 };
}

async function drawAll(job, doc, dir, problems, docName, pdfFile = null) {
  const figs = path.join(dir, 'figs');
  fs.mkdirSync(figs, { recursive: true });
  let n = 0;
  const label = (b, lang, k) => (b.caption ? plain(b.caption).split(':')[0].trim() : `${lang} diagram ${k}`);
  const visit = async (blocks) => {
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i];
      if (b.t === 'list') { for (const it of b.items) await visit(it); continue; }
      if (b.t === 'quote') { await visit(b.blocks); continue; }
      if (b.t !== 'diagram') continue;
      const k = ++n, file = path.join(figs, `f${k}`), what = label(b, b.lang, k);
      try {
        let svg;
        if (b.lang === 'blocks') {
          const drawn = await drawBlocks(b.src);
          svg = drawn.svg;
          if (pdfFile) {  // (an editable copy of the drawing: docs/drawio/<document>-<figure>.drawio)
            const dd = path.join(path.dirname(pdfFile), 'drawio');
            fs.mkdirSync(dd, { recursive: true });
            fs.writeFileSync(path.join(dd, `${path.basename(pdfFile, '.pdf')}-${what.replace(/^Figure\s+/i, '').replace(/[^\w.-]+/g, '_')}.drawio`), drawn.drawio);
          }
        } else svg = b.lang === 'd2' ? drawD2(job, b.src, file) : b.lang === 'wavedrom' ? drawWave(b.src) : await drawMermaid(job, b.src);
        const size = svgSize(svg);
        if (!size) throw new Error(`the drawing has no size (${(svg.match(/<svg[^>]*>/) || [''])[0].slice(0, 160)})`);
        svg = setRootSize(svg, size);
        let src = `${file}.svg`;
        fs.writeFileSync(src, svg);
        if (b.lang === 'mermaid' && /<foreignObject/i.test(svg)) src = await mermaidPdf(job, svg, size, `${file}.pdf`);
        const at = place({ w: size.w, h: size.h, font: minFontPx(svg) }, b.lang);
        if (at.textPt < MIN_TEXT_PT) problems.push({ doc: docName, problem: `${what}: text ${at.textPt} pt after scaling (< ${MIN_TEXT_PT} pt): split the diagram` });
        blocks[i] = { t: 'fig', src: path.relative(job.work, src), width: at.width, landscape: at.landscape, caption: b.caption };
      } catch (err) {
        const msg = String((err && err.message) || err).split('\n')[0].slice(0, 300);
        problems.push({ doc: docName, problem: `${what} (${b.lang}) does not draw: ${msg}` });
        blocks[i] = { t: 'error', what: `${what} (${b.lang}) does not draw: ${msg}`, v: b.src, caption: b.caption };
      }
    }
  };
  await visit(doc.blocks);
  // a landscape figure takes the heading just above it along (never left alone at the foot of a page)
  const out = [];
  for (const b of doc.blocks) {
    if (b.t === 'fig' && b.landscape) {
      const group = { t: 'landscape', blocks: [b] };
      while (out.length && out[out.length - 1].t === 'h') group.blocks.unshift(out.pop());
      out.push(group);
    } else out.push(b);
  }
  doc.blocks = out;
}

function readCsr(files, isHas) {
  return (files || []).map((f) => {
    let data = null;
    try { data = JSON.parse(fs.readFileSync(f, 'utf8')); } catch { data = null; }
    return { ip: path.basename(f, '.json'), rel: `spec/csr/${path.basename(f)}`, data, isHas };
  });
}

// -- main ------------------------------------------------------------------------------------------------------------
if (process.argv[2] === '--d2') {  // (tests: the D2 source as drawn — the style's prelude, buses made heavier)
  const style = process.argv[3], src = fs.readFileSync(process.argv[4], 'utf8');
  console.log(style === 'color' ? D2_CLASSES + src : D2_VENDOR + boldBuses(src));
  process.exit(0);
}
if (process.argv[2] === '--svg') {  // (tests / debugging: `--svg blocks|wavedrom <file> [<drawio>]`: the drawing to stdout)
  try {
    const [lang, file, drawioFile] = process.argv.slice(3), src = fs.readFileSync(file, 'utf8');
    if (lang === 'blocks') {
      const drawn = await drawBlocks(src);
      if (drawioFile) fs.writeFileSync(drawioFile, drawn.drawio);
      console.log(drawn.svg);
    } else console.log(drawWave(src));
  } catch (err) { console.log(JSON.stringify({ error: String((err && err.message) || err) })); }
  process.exit(0);
}
if (process.argv[2] === '--measure') {  // (the spec steps' size check: a figure exactly as the PDF places it)
  const [lang, file, jobFile] = process.argv.slice(3);
  try {
    const src = fs.readFileSync(file, 'utf8'), mjob = JSON.parse(fs.readFileSync(jobFile, 'utf8'));
    const drawn = lang === 'd2' ? drawD2(mjob, src, file.replace(/\.[^./]+$/, '') + '-m')
      : lang === 'blocks' ? (await drawBlocks(src)).svg : lang === 'wavedrom' ? drawWave(src) : await drawMermaid(mjob, src);
    const size = svgSize(drawn);
    const at = size ? place({ w: size.w, h: size.h, font: minFontPx(setRootSize(drawn, size)) }, lang) : null;
    console.log(JSON.stringify(at ? { w: size.w, h: size.h, textPt: at.textPt } : { error: 'no size' }));
  } catch (err) { console.log(JSON.stringify({ error: String((err && err.message) || err).split('\n')[0] })); }
  if (browser) await browser.close();
  process.exit(0);
}
if (process.argv[2] === '--ast') {
  const file = process.argv[3];
  const csr = readCsr(process.argv.slice(4), path.basename(file) === 'has.md');
  console.log(JSON.stringify(tree(fs.readFileSync(file, 'utf8'), csr)));
  process.exit(0);
}

const job = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const written = [], problems = [];
try {
  for (const [k, d] of job.docs.entries()) {
    const name = path.basename(d.md);
    const doc = tree(fs.readFileSync(d.md, 'utf8'), readCsr(d.csr, d.kind === 'has'));
    const dir = path.join(job.work, `d${k}`);
    await drawAll(job, doc, dir, problems, d.md, d.pdf);
    const data = path.join(dir, 'doc.json');
    fs.writeFileSync(data, JSON.stringify(doc));
    const r = spawnSync(job.typst, ['compile', '--root', job.work, '--font-path', job.fonts, '--ignore-system-fonts',
      '--input', `data=${path.relative(job.work, data)}`, path.join(job.work, 'spec.typ'), d.pdf], { encoding: 'utf8', timeout: 240000 });
    if (r.status !== 0) throw new Error(`typst failed on ${name}: ${(r.stderr || r.stdout || String(r.error)).trim().slice(0, 1200)}`);
    written.push(d.pdf);
  }
} catch (err) {
  console.error(String((err && err.stack) || err));
  process.exitCode = 1;
} finally {
  if (browser) await browser.close();
}
if (!process.exitCode) console.log(JSON.stringify({ written, problems }));
