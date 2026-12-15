/* Word（.docx）预览：浏览器本地解压 + 解析 document.xml
 *
 * 不引第三方库：
 *   - ZIP：自己读中央目录，store 直接取字节，deflate 用浏览器自带的
 *     DecompressionStream("deflate-raw")。
 *   - XML：DOMParser。
 *
 * 解析只做"看"需要的东西：段落、表格、粗斜体，以及 Word 的两类标记
 *   - 修订：<w:ins>（插入）/ <w:del>（删除，文字在 w:delText 里）
 *   - 批注：<w:commentRangeStart/End> 圈范围 + comments.xml 里作者和时间
 * 显示方式对齐 Word「以嵌入方式显示所有修订」：插入的文字带下划线、删除的文字带删除线，
 * 批注贴在该行右侧的气泡里。
 */
const DOCX = (() => {
  const NS_W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
  const esc = (s) =>
    String(s == null ? "" : s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

  /* ---------------- ZIP ---------------- */

  async function unzip(buf) {
    const u8 = new Uint8Array(buf);
    const dv = new DataView(buf);
    let eocd = -1;
    const floor = Math.max(0, u8.length - 22 - 65535);
    for (let i = u8.length - 22; i >= floor; i--) {
      if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) throw new Error("不是有效的 Word 文件（zip 结构读不出来）");
    const count = dv.getUint16(eocd + 10, true);
    let off = dv.getUint32(eocd + 16, true);
    const dec = new TextDecoder("utf-8");
    const files = new Map();
    for (let i = 0; i < count; i++) {
      if (dv.getUint32(off, true) !== 0x02014b50) break;
      const method = dv.getUint16(off + 10, true);
      const csize = dv.getUint32(off + 20, true);
      const nameLen = dv.getUint16(off + 28, true);
      const extraLen = dv.getUint16(off + 30, true);
      const cmtLen = dv.getUint16(off + 32, true);
      const lho = dv.getUint32(off + 42, true);
      const name = dec.decode(u8.subarray(off + 46, off + 46 + nameLen));
      const dataStart = lho + 30 + dv.getUint16(lho + 26, true) + dv.getUint16(lho + 28, true);
      const raw = u8.subarray(dataStart, dataStart + csize);
      let bytes = raw;
      if (method === 8) {
        const stream = new Blob([raw]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
        bytes = new Uint8Array(await new Response(stream).arrayBuffer());
      } else if (method !== 0) {
        throw new Error("压缩方式不支持（method=" + method + "）");
      }
      files.set(name, bytes);
      off += 46 + nameLen + extraLen + cmtLen;
    }
    return files;
  }

  /* ---------------- XML 小工具 ---------------- */

  // 每个 <w:r> 一个稳定编号（文档顺序），渲染时挂到 DOM 上，导出时按同一顺序找回节点
  let RID = 0;
  const runEls = new Map();
const runText = new Map();

  const kids = (el, ln) => (el ? [...el.children].filter((c) => c.localName === ln) : []);
  const kid = (el, ln) => kids(el, ln)[0] || null;
  const attr = (el, name) => (el ? el.getAttributeNS(NS_W, name) || el.getAttribute("w:" + name) || "" : "");

  function runProps(rEl) {
    const p = { bold: false, italic: false, underline: false, strike: false, size: 0, color: "" };
    const rPr = kid(rEl, "rPr");
    if (!rPr) return p;
    const truthy = (el) => {
      if (!el) return false;
      const v = attr(el, "val");
      return v !== "0" && v !== "false" && v !== "none";
    };
    p.bold = truthy(kid(rPr, "b"));
    p.italic = truthy(kid(rPr, "i"));
    p.underline = truthy(kid(rPr, "u"));
    p.strike = truthy(kid(rPr, "strike")) || truthy(kid(rPr, "dstrike"));
    const sz = kid(rPr, "sz");
    if (sz) p.size = parseInt(attr(sz, "val"), 10) || 0;
    const color = kid(rPr, "color");
    if (color) p.color = attr(color, "val") || "";
    return p;
  }

  /* ---------------- 解析 ---------------- */

  function parsePara(pEl) {
    const para = { type: "p", align: "", heading: 0, ind: false, runs: [] };
    const pPr = kid(pEl, "pPr");
    if (pPr) {
      const jc = kid(pPr, "jc");
      if (jc) para.align = attr(jc, "val");
      const style = kid(pPr, "pStyle");
      if (style) {
        const v = attr(style, "val") || "";
        const m = /^(?:Heading|标题)\s*(\d)/i.exec(v);
        if (m) para.heading = Math.min(3, parseInt(m[1], 10) || 1);
        if (/^(List|列表)/i.test(v)) para.ind = true;
      }
      const ind = kid(pPr, "ind");
      if (ind && (attr(ind, "left") || attr(ind, "firstLine") || attr(ind, "hanging"))) para.ind = true;
      const numPr = kid(pPr, "numPr");
      if (numPr) para.ind = true;
    }
    const open = [];

    const pushText = (text, kind, rp, who, rid, off) => {
      if (!text) return;
      if (rid) runText.set(rid, (runText.get(rid) || "") + text);
      para.runs.push({ k: kind, t: text, cm: open.slice(), rp, who, rid, off });
    };

    const walkRun = (rEl, ctx) => {
      const rp = runProps(rEl);
      const rid = ++RID;
      runEls.set(rid, rEl);
      const kind = ctx.del ? "del" : ctx.ins ? "ins" : "t";
      let off = 0;
      for (const c of rEl.children) {
        const ln = c.localName;
        if (ln === "t" || ln === "delText") {
          pushText(c.textContent, kind, rp, ctx, rid, off);
          off += c.textContent.length;
        } else if (ln === "tab") {
          pushText("  ", kind, rp, ctx, rid, off);
          off += 2;
        } else if (ln === "br" || ln === "cr") {
          pushText("\n", kind, rp, ctx, rid, off);
          off += 1;
        } else if (ln === "noBreakHyphen") {
          pushText("-", kind, rp, ctx, rid, off);
          off += 1;
        }
      }
    };

    (function walk(node, ctx) {
      for (const c of node.children) {
        const ln = c.localName;
        if (ln === "ins") { walk(c, { ins: attr(c, "author"), date: attr(c, "date") }); continue; }
        if (ln === "del") { walk(c, { del: attr(c, "author"), date: attr(c, "date") }); continue; }
        if (ln === "r") { walkRun(c, ctx); continue; }
        if (ln === "commentRangeStart") { open.push(attr(c, "id")); continue; }
        if (ln === "commentRangeEnd") {
          const id = attr(c, "id");
          const i = open.indexOf(id);
          if (i >= 0) open.splice(i, 1);
          para.runs.push({ k: "cmEnd", id });
          continue;
        }
        if (ln === "commentReference") { continue; }
        if (ln === "pPr") continue;
        walk(c, ctx);
      }
    })(pEl, {});

    // 批注范围没显式收尾的，就当到段末
    for (const id of open) para.runs.push({ k: "cmEnd", id });
    return para;
  }

  function parseTable(tblEl) {
    const rows = [];
    for (const tr of kids(tblEl, "tr")) {
      const cells = [];
      for (const tc of kids(tr, "tc")) {
        const blocks = [];
        for (const c of tc.children) {
          if (c.localName === "p") blocks.push(parsePara(c));
          else if (c.localName === "tbl") blocks.push(...parseTable(c).rows.flat());
        }
        cells.push(blocks);
      }
      rows.push(cells);
    }
    return { type: "table", rows };
  }

  function parseBody(docEl) {
    const body = kid(docEl, "body");
    const blocks = [];
    if (!body) return blocks;
    for (const c of body.children) {
      if (c.localName === "p") blocks.push(parsePara(c));
      else if (c.localName === "tbl") blocks.push(parseTable(c));
    }
    return blocks;
  }

  function parseComments(xmlText) {
    const map = new Map();
    if (!xmlText) return map;
    const dom = new DOMParser().parseFromString(xmlText, "application/xml");
    for (const c of dom.getElementsByTagNameNS(NS_W, "comment")) {
      const id = attr(c, "id");
      const texts = [];
      for (const t of c.getElementsByTagNameNS(NS_W, "t")) texts.push(t.textContent || "");
      map.set(id, {
        id,
        author: attr(c, "author") || "批注",
        initials: attr(c, "initials") || "",
        date: attr(c, "date") || "",
        text: texts.join("").trim(),
      });
    }
    return map;
  }

  async function load(buf) {
    RID = 0;
    runEls.clear();
    runText.clear();
    const files = await unzip(buf);
    const docBytes = files.get("word/document.xml");
    if (!docBytes) throw new Error("这个文件里没有 Word 正文（word/document.xml）");
    const dec = new TextDecoder("utf-8");
    const dom = new DOMParser().parseFromString(dec.decode(docBytes), "application/xml");
    if (dom.getElementsByTagName("parsererror").length) throw new Error("Word 正文解析失败");
    const cmBytes = files.get("word/comments.xml");
    const blocks = parseBody(dom.documentElement);
    return {
      blocks,
      comments: parseComments(cmBytes ? dec.decode(cmBytes) : ""),
      docRoot: dom.documentElement,
      runEls: new Map(runEls),
      runText: new Map(runText),
      files,
    };
  }

  /* ---------------- 纯文本（给比对用） ---------------- */

  function blocksText(blocks, opts) {
    const skipDel = !opts || opts.final !== false;
    const out = [];
    const paraText = (p) => {
      let s = "";
      for (const r of p.runs) {
        if (r.k === "cmEnd") continue;
        if (r.k === "del" && skipDel) continue;
        s += r.t;
      }
      return s;
    };
    for (const b of blocks) {
      if (b.type === "p") out.push(paraText(b));
      else if (b.type === "table") for (const row of b.rows) for (const cell of row) for (const p of cell) out.push(paraText(p));
    }
    return out;
  }

  /* ---------------- 渲染 ---------------- */

  function fmtDate(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    if (isNaN(d.getTime())) return iso;
    const p = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }

  /** 把 run 的文本按删除区间切段；区间是相对该 run 的字符偏移 */
  function applyCuts(text, cuts) {
    const norm = [];
    for (const c of (cuts || []).slice().sort((x, y) => x[0] - y[0])) {
      const s0 = Math.max(0, c[0] | 0);
      const e0 = Math.min(text.length, c[1] | 0);
      if (e0 <= s0) continue;
      const last = norm[norm.length - 1];
      if (last && s0 <= last[1]) last[1] = Math.max(last[1], e0);
      else norm.push([s0, e0]);
    }
    const out = [];
    let pos = 0;
    for (const [s0, e0] of norm) {
      if (s0 > pos) out.push({ t: text.slice(pos, s0), del: false });
      out.push({ t: text.slice(s0, e0), del: true });
      pos = e0;
    }
    if (pos < text.length) out.push({ t: text.slice(pos), del: false });
    return out;
  }

  /**
   * 插入 + 删除统一排版。
   * cuts:  [[start, end, at], ...]  删除区间（相对 run 原文）
   * inserts: [{ pos, text, at }, ...] 插入点（相对 run 原文）
   * 返回 [{ t, k: "txt"|"del"|"ins", at }]
   */
  function layoutRun(text, cuts, inserts, comments) {
    const del = [];
    for (const c of (cuts || []).slice().sort((x, y) => x[0] - y[0])) {
      const s0 = Math.max(0, c[0] | 0);
      const e0 = Math.min(text.length, c[1] | 0);
      if (e0 <= s0) continue;
      const last = del[del.length - 1];
      if (last && s0 <= last[1]) last[1] = Math.max(last[1], e0);
      else del.push([s0, e0, c[2] || ""]);
    }
    const insAt = new Map();
    for (const it of (inserts || []).slice().sort((a, b) => a.pos - b.pos)) {
      if (!it || !it.text) continue;
      const p = Math.max(0, Math.min(text.length, it.pos | 0));
      const arr = insAt.get(p) || [];
      arr.push(it);
      insAt.set(p, arr);
    }
    const out = [];
    const cms = (comments || []).filter((c) => c && (c.end | 0) > (c.start | 0));
    const cmAt = (i) => cms.filter((c) => i >= (c.start | 0) && i < (c.end | 0)).map((c) => c.id).join(",");
    const push = (t, k, at, cm) => {
      if (!t) return;
      const last = out[out.length - 1];
      if (last && last.k === k && last.at === (at || "") && (last.cm || "") === (cm || "")) last.t += t;
      else out.push({ t, k, at: at || "", cm: cm || "" });
    };
    const delOf = (i) => {
      for (const d of del) if (i >= d[0] && i < d[1]) return d;
      return null;
    };
    for (let i = 0; i <= text.length; i++) {
      const cm = cmAt(i);
      const arr = insAt.get(i);
      if (arr) for (const it of arr) push(it.text, "ins", it.at || "", cm);
      if (i === text.length) break;
      const d = delOf(i);
      if (d) push(text[i], "del", d[2] || "", cm);
      else push(text[i], "txt", "", cm);
    }
    return out;
  }

  /** 批注圈住的文字外面包一层，方便点它 / 悬停它找到对应批注 */
  function cmWrap(html, part) {
    if (!part || !part.cm) return html;
    return `<span class="dx-cmr" data-cm="${esc(part.cm)}">${html}</span>`;
  }

  function runInner(r, part, author) {
    let t = esc(part.t).replace(/\n/g, "<br>");
    if (r.rp && r.rp.bold) t = `<b>${t}</b>`;
    if (r.rp && r.rp.italic) t = `<i>${t}</i>`;
    if (r.rp && r.rp.size && r.rp.size >= 28) {
      // 字号按半磅保存（sz=36 → 18pt ≈ 24px），只有标题级别才放大
      t = `<span style="font-size:${(r.rp.size / 2 * 1.333).toFixed(1)}px">${t}</span>`;
    }
    if (part.k === "del") {
      const who = (r.who && r.who.del) || author || "";
      const at = part.at || "";
      return cmWrap(`<span class="dx-del" data-k="del" data-who="${esc(who)}" data-at="${esc(at)}">${t}</span>`, part);
    }
    if (part.k === "ins") {
      const who = (part.who || (r.k === "ins" && r.who && r.who.ins) || author || "");
      const at = part.at || (r.k === "ins" && r.who && r.who.date) || "";
      return cmWrap(`<span class="dx-ins" data-k="ins" data-who="${esc(who)}" data-at="${esc(at)}">${t}</span>`, part);
    }
    return cmWrap(t, part);
  }

  function paraHtml(p, edits, ins, author, comments) {
    let html = "";
    for (const r of p.runs) {
      if (r.k === "cmEnd") { html += `<span class="dx-anchor" data-cm="${esc(r.id)}"></span>`; continue; }
      const cuts = r.rid && edits ? edits[r.rid] : null;
      const adds = r.rid && ins ? ins[r.rid] : null;
      const baseDel = r.k === "del";
      const cms = r.rid && comments ? comments.filter((c) => Number(c.rid) === Number(r.rid)) : null;
      let parts;
      if (baseDel) parts = layoutRun(r.t, [[0, r.t.length, (r.who && r.who.date) || ""]], adds, cms);
      else if (r.k === "ins") parts = layoutRun(r.t, [], adds, cms).map((x) => ({ ...x, k: x.k === "del" ? "del" : "ins", at: (r.who && r.who.date) || "" }));
      else parts = layoutRun(r.t, cuts, adds, cms);
      let inner = "";
      // 文档自带的批注范围（commentRangeStart/End）也标到文字上，和本系统新加的批注同一套样式
      const localCms = (r.cm || []).join(",");
      for (const part of parts) {
        const p2 = localCms ? { ...part, cm: [part.cm, localCms].filter(Boolean).join(",") } : part;
        inner += runInner(r, p2, author);
      }
      html += `<span class="dx-r" data-rid="${r.rid || 0}"${baseDel ? ' data-deldoc="1"' : ""}>${inner}</span>`;
    }
    const tag = p.heading ? "h" + p.heading : "p";
    const cls = ["dx-p", p.align ? "dx-" + p.align : "", p.ind ? "dx-ind" : "", p.heading ? "dx-h" : "", !html.trim() ? "dx-blank" : ""]
      .filter(Boolean).join(" ");
    return `<${tag} class="${cls}">${html || "&nbsp;"}</${tag}>`;
  }

  function tableHtml(tb, edits, ins, author) {
    const rows = tb.rows.map((row) => {
      const tds = row.map((cell) => `<td>${cell.map((p) => paraHtml(p, edits, ins, author)).join("")}</td>`).join("");
      return `<tr>${tds}</tr>`;
    }).join("");
    return `<table class="dx-tbl"><tbody>${rows}</tbody></table>`;
  }

  /**
   * 把解析结果铺到容器里。
   * 结构：.dx-wrap > (.dx-paper 纸张 | .dx-rail 批注气泡轨)
   */
  function render(box, model, edits, ins, author, comments) {
    box.innerHTML = "";
    const wrap = document.createElement("div");
    wrap.className = "dx-wrap";
    const paper = document.createElement("div");
    paper.className = "dx-paper";
    const html = model.blocks.map((b) => (b.type === "table" ? tableHtml(b, edits, ins, author) : paraHtml(b, edits, ins, author, comments))).join("");
    paper.innerHTML = html || '<p class="dx-p dx-blank">（空文档）</p>';
    const rail = document.createElement("div");
    rail.className = "dx-rail";
    wrap.appendChild(paper);
    wrap.appendChild(rail);
    box.appendChild(wrap);

    // 批注气泡：取每个批注第一次出现的锚点位置，依次往下排，避免互相压住
    const paperTop = paper.getBoundingClientRect().top;
    const seen = new Map();
    const order = new Map();
    let seq = 0;
    for (const a of paper.querySelectorAll(".dx-anchor, .dx-cmr")) {
      const id = (a.getAttribute("data-cm") || "").split(",")[0].trim();
      if (!id) continue;
      if (!order.has(id)) { order.set(id, ++seq); seen.set(id, a); }
      if (seen.get(id) === a) {
        if (a.classList.contains("dx-anchor")) a.setAttribute("data-n", String(order.get(id)));
      } else if (a.classList.contains("dx-anchor")) a.classList.add("dx-anchor-mute");
    }
    // 本系统里新加的批注：编号挂在被圈住的文字上（文档原有的靠 commentRangeStart 锚点）
    const mine = new Map();
    (comments || []).forEach((c) => { if (c && c.id) mine.set(String(c.id), c); });
    const items = [...seen.entries()].sort(
      (a, b) => a[1].getBoundingClientRect().top - b[1].getBoundingClientRect().top,
    );
    let cursor = 0;
    for (const [id, anchor] of items) {
      const mineOne = mine.get(String(id));
      const c = mineOne
        ? { author: mineOne.author || "", date: mineOne.at || "", text: mineOne.text || "" }
        : model.comments.get(String(id));
      if (!c) continue;
      const el = document.createElement("div");
      el.className = "dx-bubble" + (mineOne ? " dx-bubble-mine" : "");
      el.dataset.cm = String(id);
      el.innerHTML =
        `<div class="dx-b-hd"><b>${esc(c.author)}</b><span>${esc(fmtDate(c.date))}</span></div>` +
        `<div class="dx-b-body">${esc(c.text || "（无内容）")}</div>`;
      if (mineOne) {
        el.innerHTML += `<div class="dx-b-ft"><button class="dx-b-del" data-cm="${esc(String(id))}">删除</button></div>`;
      }
      rail.appendChild(el);
      const y = anchor.getBoundingClientRect().top - paperTop;
      const top = Math.max(y - 6, cursor);
      el.style.top = top + "px";
      cursor = top + el.offsetHeight + 10;
    }
    return { wrap, paper, rail, count: items.length };
  }

  /* ---------------- 导出（把本地删除写成 Word 修订） ---------------- */

  const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let c = i;
      for (let k = 0; k < 8; k++) c = c & 1 ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      t[i] = c >>> 0;
    }
    return t;
  })();

  function crc32(u8) {
    let c = 0xFFFFFFFF;
    for (let i = 0; i < u8.length; i++) c = CRC_TABLE[(c ^ u8[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
  }

  /** 写一个 store（不压缩）的 zip；Word 认这种包，省得引压缩库 */
  function buildZip(files) {
    const enc = new TextEncoder();
    const local = [];
    const central = [];
    let offset = 0;
    for (const [name, data] of files) {
      const nb = enc.encode(name);
      const crc = crc32(data);
      const h = new Uint8Array(30);
      const hv = new DataView(h.buffer);
      hv.setUint32(0, 0x04034b50, true);
      hv.setUint16(4, 20, true);
      hv.setUint16(6, 0x0800, true);   // 文件名 UTF-8
      hv.setUint16(8, 0, true);        // store
      hv.setUint16(10, 0, true);
      hv.setUint16(12, 0x0021, true);  // 1980-01-01
      hv.setUint32(14, crc, true);
      hv.setUint32(18, data.length, true);
      hv.setUint32(22, data.length, true);
      hv.setUint16(26, nb.length, true);
      hv.setUint16(28, 0, true);
      local.push(h, nb, data);

      const c = new Uint8Array(46);
      const cv = new DataView(c.buffer);
      cv.setUint32(0, 0x02014b50, true);
      cv.setUint16(4, 20, true);
      cv.setUint16(6, 20, true);
      cv.setUint16(8, 0x0800, true);
      cv.setUint16(10, 0, true);
      cv.setUint16(12, 0, true);
      cv.setUint16(14, 0x0021, true);
      cv.setUint32(16, crc, true);
      cv.setUint32(20, data.length, true);
      cv.setUint32(24, data.length, true);
      cv.setUint16(28, nb.length, true);
      cv.setUint16(30, 0, true);
      cv.setUint16(32, 0, true);
      cv.setUint16(34, 0, true);
      cv.setUint16(36, 0, true);
      cv.setUint32(38, 0, true);
      cv.setUint32(42, offset, true);
      central.push(c, nb);
      offset += 30 + nb.length + data.length;
    }
    const cdSize = central.reduce((n, a) => n + a.length, 0);
    const eocd = new Uint8Array(22);
    const ev = new DataView(eocd.buffer);
    ev.setUint32(0, 0x06054b50, true);
    ev.setUint16(8, files.size, true);
    ev.setUint16(10, files.size, true);
    ev.setUint32(12, cdSize, true);
    ev.setUint32(16, offset, true);
    const all = [...local, ...central, eocd];
    const total = all.reduce((n, a) => n + a.length, 0);
    const out = new Uint8Array(total);
    let p = 0;
    for (const a of all) { out.set(a, p); p += a.length; }
    return out;
  }

  /** 把一个 run 按删除 / 插入拆成「保留的 run」「w:del 包起来的 run」「w:ins 包起来的 run」 */
  /* 按字符偏移把一个 run 拆成 前/中/后 三段，并在中段两侧插批注标记。
     只处理"一个 w:t"的简单 run（绝大多数正文），其它情况交给调用方退化处理。 */
  function cmSplitRun(rEl, s0, e0, makeMarks) {
    const ts = [...rEl.getElementsByTagNameNS(NS_W, "t")];
    if (ts.length !== 1) return false;
    const full = ts[0].textContent || "";
    const s = Math.max(0, Math.min(full.length, s0));
    const e = Math.max(s, Math.min(full.length, e0));
    if (e <= s || !rEl.parentNode) return false;
    const doc = rEl.ownerDocument;
    const parent = rEl.parentNode;
    const mk = (txt) => {
      const c = rEl.cloneNode(true);
      const t2 = c.getElementsByTagNameNS(NS_W, "t")[0];
      t2.textContent = txt;
      t2.setAttributeNS("http://www.w3.org/XML/1998/namespace", "xml:space", "preserve");
      return c;
    };
    const mid = mk(full.slice(s, e));
    const frag = doc.createDocumentFragment();
    if (s > 0) frag.appendChild(mk(full.slice(0, s)));
    frag.appendChild(mid);
    if (e < full.length) frag.appendChild(mk(full.slice(e)));
    parent.replaceChild(frag, rEl);
    const marks = makeMarks();
    parent.insertBefore(marks.start, mid);
    parent.insertBefore(marks.end, mid.nextSibling);
    parent.insertBefore(marks.ref, marks.end.nextSibling);
    return true;
  }

  function splitRun(rEl, cuts, inserts, author, seed) {
    if (rEl.parentElement && ["del", "ins"].includes(rEl.parentElement.localName)) return null;
    const nodes = [...rEl.children].filter((c) =>
      ["t", "delText", "tab", "br", "cr", "noBreakHyphen"].includes(c.localName));
    if (!nodes.length) return null;
    // 含制表/换行的 run 先不动，免得拆坏版式
    if (nodes.some((n) => n.localName !== "t" && n.localName !== "delText")) return null;
    const text = nodes.map((n) => n.textContent).join("");
    if (!text) return null;
    const parts = layoutRun(text, cuts, inserts);
    if (!parts.some((x) => x.k === "del" || x.k === "ins")) return null;
    const rPr = kid(rEl, "rPr");
    const now = new Date().toISOString().replace(/\.\d+Z$/, "Z");
    let id = seed;
    const mk = (piece) => {
      const run = rEl.cloneNode(false);
      if (rPr) run.appendChild(rPr.cloneNode(true));
      const t = document.createElementNS(NS_W, piece.k === "del" ? "w:delText" : "w:t");
      t.setAttributeNS("http://www.w3.org/XML/1998/namespace", "xml:space", "preserve");
      t.textContent = piece.t;
      run.appendChild(t);
      if (piece.k === "txt") return run;
      const wrap = document.createElementNS(NS_W, piece.k === "del" ? "w:del" : "w:ins");
      wrap.setAttributeNS(NS_W, "w:id", String(++id));
      wrap.setAttributeNS(NS_W, "w:author", author || "在线审阅");
      wrap.setAttributeNS(NS_W, "w:date", piece.at || now);
      wrap.appendChild(run);
      return wrap;
    };
    return parts.filter((x) => x.t).map(mk);
  }

  /**
   * 文档里本来就删掉的文字（run 在 w:del 里）：再往这段里插字，得把这个 w:del 拆开，
   * 变成「w:del 前半 + w:ins 新字 + w:del 后半」，这样 WPS 里才认。
   * 返回 { mode:"replace", nodes:[...] }（整块替换原 w:del）或 { mode:"after", nodes:[...] }（只能挂在后面）。
   */
  function splitDelRun(rEl, inserts, author, seed) {
    if (!inserts || !inserts.length) return null;
    const P = rEl && rEl.parentElement;
    if (!P || P.localName !== "del") return null;
    const kids2 = [...P.childNodes].filter((c) => c.nodeType === 1);
    const onlyRuns = kids2.length === 1 && kids2[0] === rEl;
    const nodes = [...rEl.children].filter((c) => c.localName === "delText");
    if (!nodes.length) return null;
    const text = nodes.map((n) => n.textContent).join("");
    if (!text) return null;
    const oldAuthor = P.getAttributeNS(NS_W, "author") || P.getAttribute("w:author") || author || "在线审阅";
    const oldDate = P.getAttributeNS(NS_W, "date") || P.getAttribute("w:date") || "";
    const parts = layoutRun(text, [[0, text.length, oldDate]], inserts);
    if (!parts.some((x) => x.k === "ins")) return null;
    const doc = rEl.ownerDocument;
    const rPr = kid(rEl, "rPr");
    const now = new Date().toISOString().replace(/\.\d+Z$/, "Z");
    const mkRun = (piece) => {
      const run = rEl.cloneNode(false);
      if (rPr) run.appendChild(rPr.cloneNode(true));
      const t = doc.createElementNS(NS_W, piece.k === "del" ? "w:delText" : "w:t");
      t.setAttributeNS("http://www.w3.org/XML/1998/namespace", "xml:space", "preserve");
      t.textContent = piece.t;
      run.appendChild(t);
      return run;
    };
    const wrapDel = (runs) => {
      const w = doc.createElementNS(NS_W, "w:del");
      w.setAttributeNS(NS_W, "w:id", String(++seed));
      w.setAttributeNS(NS_W, "w:author", oldAuthor);
      w.setAttributeNS(NS_W, "w:date", oldDate || now);
      runs.forEach((r) => w.appendChild(r));
      return w;
    };
    const wrapIns = (run, at) => {
      const w = doc.createElementNS(NS_W, "w:ins");
      w.setAttributeNS(NS_W, "w:id", String(++seed));
      w.setAttributeNS(NS_W, "w:author", author || "在线审阅");
      w.setAttributeNS(NS_W, "w:date", at || now);
      w.appendChild(run);
      return w;
    };
    const out = [];
    let buf = [];
    for (const piece of parts) {
      if (!piece.t) continue;
      if (piece.k === "del") { buf.push(mkRun(piece)); continue; }
      if (buf.length) { out.push(wrapDel(buf)); buf = []; }
      out.push(wrapIns(mkRun(piece), piece.at));
    }
    if (buf.length) out.push(wrapDel(buf));
    if (!out.length) return null;
    if (!onlyRuns) {
      // 这个 w:del 里还混着别的东西，别硬拆：只把新插入的内容挂到它后面
      const tail = out.filter((n) => n.localName === "ins");
      return tail.length ? { mode: "after", nodes: tail } : null;
    }
    return { mode: "replace", nodes: out };
  }

  /**
   * 生成带修订的 .docx：其他部件原样带过去，只改 word/document.xml。
   * edits: { rid: [[start, end], ...] }
   */
  async function exportBytes(origBuf, edits, author, ins, comments) {
    const fresh = await load(origBuf);   // 重新解析一份干净的 DOM，编号和界面上一致
    const cmList = (comments || []).filter((c) => c && c.rid != null);
    let seed = 8000;
    const rids = new Set();
    for (const k of Object.keys(edits || {})) rids.add(Number(k));
    for (const k of Object.keys(ins || {})) rids.add(Number(k));
    for (const c of cmList) rids.add(Number(c.rid));
    const placed = new Map();   // rid -> 替换后的节点（批注兜底用整段范围）
    for (const rid of rids) {
      const el = fresh.runEls.get(rid);
      if (!el) continue;
      const cuts = (edits || {})[rid];
      const adds = (ins || {})[rid];
      if ((!cuts || !cuts.length) && (!adds || !adds.length)) continue;
      if (el.parentElement && el.parentElement.localName === "del") {
        const got = splitDelRun(el, adds, author, seed);
        if (!got) continue;
        seed += got.nodes.length + 1;
        placed.set(rid, got.nodes);
        const P = el.parentElement;
        if (got.mode === "replace") P.replaceWith(...got.nodes);
        else for (const n of got.nodes) P.parentNode.insertBefore(n, P.nextSibling);
        continue;
      }
      const nodes = splitRun(el, cuts, adds, author, seed);
      if (nodes && nodes.length) placed.set(rid, nodes);
      if (!nodes || !nodes.length) continue;
      seed += nodes.length + 1;
      el.replaceWith(...nodes);
    }
    const files = fresh.files;
    const DECL = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' + "\r\n";
    const enc = new TextEncoder();
    const dec = new TextDecoder("utf-8");

    /* ---- 本系统新加的批注写进 word/comments.xml，并在正文里圈范围 ---- */
    if (cmList.length) {
      let cmDom = null;
      const cmBytes = files.get("word/comments.xml");
      if (cmBytes) {
        const d0 = new DOMParser().parseFromString(dec.decode(cmBytes), "application/xml");
        if (!d0.getElementsByTagName("parsererror").length) cmDom = d0;
      }
      if (!cmDom) {
        cmDom = new DOMParser().parseFromString(DECL + '<w:comments xmlns:w="' + NS_W + '"/>', "application/xml");
        const rp = "word/_rels/document.xml.rels";
        const rb = files.get(rp);
        if (rb) {
          const rdom = new DOMParser().parseFromString(dec.decode(rb), "application/xml");
          if (!rdom.getElementsByTagName("parsererror").length) {
            const RELNS = "http://schemas.openxmlformats.org/package/2006/relationships";
            const rel = rdom.createElementNS(RELNS, "Relationship");
            rel.setAttribute("Id", "rIdCmt9001");
            rel.setAttribute("Type", "http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments");
            rel.setAttribute("Target", "comments.xml");
            rdom.documentElement.appendChild(rel);
            files.set(rp, enc.encode(DECL + new XMLSerializer().serializeToString(rdom.documentElement)));
          }
        }
        const cp = "[Content_Types].xml";
        const cb = files.get(cp);
        if (cb) {
          const cdom = new DOMParser().parseFromString(dec.decode(cb), "application/xml");
          if (!cdom.getElementsByTagName("parsererror").length) {
            const CTNS = "http://schemas.openxmlformats.org/package/2006/content-types";
            const ov = cdom.createElementNS(CTNS, "Override");
            ov.setAttribute("PartName", "/word/comments.xml");
            ov.setAttribute("ContentType", "application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml");
            cdom.documentElement.appendChild(ov);
            files.set(cp, enc.encode(DECL + new XMLSerializer().serializeToString(cdom.documentElement)));
          }
        }
      }
      let maxId = 0;
      for (const c of cmDom.getElementsByTagNameNS(NS_W, "comment")) {
        const v = Number(c.getAttributeNS(NS_W, "id") || 0) || 0;
        if (v > maxId) maxId = v;
      }
      const doc = fresh.docRoot.ownerDocument;
      const nowIso = new Date().toISOString().replace(/\.\d+Z$/, "Z");
      const makeMarks = (id) => {
        const start = doc.createElementNS(NS_W, "w:commentRangeStart");
        start.setAttributeNS(NS_W, "w:id", id);
        const end = doc.createElementNS(NS_W, "w:commentRangeEnd");
        end.setAttributeNS(NS_W, "w:id", id);
        const refRun = doc.createElementNS(NS_W, "w:r");
        const ref = doc.createElementNS(NS_W, "w:commentReference");
        ref.setAttributeNS(NS_W, "w:id", id);
        refRun.appendChild(ref);
        return { start, end, ref: refRun };
      };
      for (const c of cmList) {
        const id = String(++maxId);
        const who = c.author || author || "审阅人";
        const cm = cmDom.createElementNS(NS_W, "w:comment");
        cm.setAttributeNS(NS_W, "w:id", id);
        cm.setAttributeNS(NS_W, "w:author", who);
        cm.setAttributeNS(NS_W, "w:date", c.at || nowIso);
        cm.setAttributeNS(NS_W, "w:initials", String(who).slice(0, 1));
        const cp = cmDom.createElementNS(NS_W, "w:p");
        const cr = cmDom.createElementNS(NS_W, "w:r");
        const ct = cmDom.createElementNS(NS_W, "w:t");
        ct.setAttributeNS("http://www.w3.org/XML/1998/namespace", "xml:space", "preserve");
        ct.textContent = c.text || "";
        cr.appendChild(ct); cp.appendChild(cr); cm.appendChild(cp);
        cmDom.documentElement.appendChild(cm);

        const rid = Number(c.rid);
        const nodes = placed.get(rid);
        if (nodes && nodes.length) {
          // 这个 run 被修订改写过：批注圈住替换后的整段，保证 WPS 里一定看得到
          const first = nodes[0], last = nodes[nodes.length - 1];
          if (!first.parentNode || !last.parentNode) continue;
          const m = makeMarks(id);
          first.parentNode.insertBefore(m.start, first);
          last.parentNode.insertBefore(m.end, last.nextSibling);
          last.parentNode.insertBefore(m.ref, m.end.nextSibling);
          continue;
        }
        const runEl = fresh.runEls.get(rid);
        if (!runEl) continue;
        if (cmSplitRun(runEl, Number(c.start | 0), Number(c.end | 0), () => makeMarks(id))) {
          fresh.runEls.delete(rid);
          continue;
        }
        const m2 = makeMarks(id);   // 兜底：整 run 圈住
        const p2 = runEl.parentNode;
        if (!p2) continue;
        p2.insertBefore(m2.start, runEl);
        p2.insertBefore(m2.end, runEl.nextSibling);
        p2.insertBefore(m2.ref, m2.end.nextSibling);
      }
      files.set("word/comments.xml", enc.encode(DECL + new XMLSerializer().serializeToString(cmDom.documentElement)));
    }

    const xml = new XMLSerializer().serializeToString(fresh.docRoot);
    files.set("word/document.xml", enc.encode(DECL + xml));
    return buildZip(files);
  }

  return { load, render, blocksText, unzip, fmtDate, exportBytes, applyCuts, layoutRun };
})();
