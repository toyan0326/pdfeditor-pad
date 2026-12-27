// 持ち出し(図面台帳)。PC が無い所で図面をめくって書くための、iPad の中の「PC の代わり」。
// 手書きの画面(pad.html)は PC に短い知らせ(s0/s+/s1/e0/e+/e1/undo/redo/goto/view)で頼む。
// 持ち出しを開いている間は、その宛先がここになる(同じ知らせに答える)。
// 図面の絵と線は IndexedDB「pdfeditor-pad-offline」に置き、PC が「保存した」と返したものだけ消す。
// ログ(console)には枚数・件数だけを出す。
"use strict";
(() => {
  const DB = "pdfeditor-pad-offline";
  const TPX = 1024; // 持ち出しの升目の大きさ
  let api = null, EN = false;
  let view = null;        // 開いている持ち出し: { pack, i }
  let listOpen = false;
  let ver = 1000000, seq = 0;
  let chain = Promise.resolve(), rx = Promise.resolve();
  let cur = null, erase = null;
  const ops = new Map(), redos = new Map(); // ページごとの戻す・やり直す
  const bmps = new Map();                   // 開いた升目(少しだけ取っておく)
  const loading = new Map();                // 受け取り中のページ: packId → { n, info }

  const EN_T = {
    "持ち出した図面": "Drawings taken out", "持ち出し": "Taken out", "PC とつなぐ": "Connect to the PC", "閉じる": "Close",
    "ファイルに書き出す": "Export to a file", "持ち出しを消す": "Delete", "持ち出しはありません": "Nothing taken out",
    "持ち出し途中": "Receiving", "（図面台帳を閉じる前につなぎ直すと続きから。閉じた後は持ち出し直し）": "(reconnect before closing the PC app to continue; after that, take it out again)",
    "この iPad は空きが足りないと、持ち出した図面を消すことがあります": "This iPad may delete the saved drawings when storage runs low",
    "保存できませんでした。この線は書けていません": "Couldn't save. This stroke was not written",
    "ホーム画面のアイコンから開いてください（Safari で開いた画面では持ち出せません）": "Open from the Home Screen icon (drawings can't be taken out in Safari)",
    "PC へ送った線は iPad では消せません": "Strokes already sent to the PC can't be erased on the iPad",
    "書き出す書き込みはありません": "There is nothing to export",
    "未送信の書き込みがあります。消すと元に戻せません。消しますか": "There are unsent strokes. Deleting can't be undone. Delete?",
    "この持ち出しを消しますか": "Delete these drawings?",
    "PC が保存しました": "Saved on the PC", "PC が持ち出しを取り消しました": "The PC canceled the transfer",
    "読み込めませんでした。PC とつないで持ち出し直してください": "Couldn't load. Connect to the PC and take it out again",
  };
  const T = (s) => (EN && EN_T[s]) || s;
  const unsentText = (n) => (EN ? `Unsent: ${n}` : `未送信 ${n}件`);
  const doneText = (n) => (EN ? `Took out ${n} drawing(s) · opens offline` : `持ち出しました ${n} 枚・オフラインで開けます`);
  const recvText = (a, b) => (EN ? `Receiving ${a} / ${b}` : `受け取り中 ${a} / ${b} 枚`);

  // ---------- IndexedDB ----------
  let dbp = null;
  function db() {
    if (dbp) return dbp;
    dbp = new Promise((res, rej) => {
      const r = indexedDB.open(DB, 1);
      setTimeout(() => rej(new Error("idb timeout")), 4000); // 開かないまま返らない iPad で、つなぎ方まで止めない
      r.onupgradeneeded = () => {
        const d = r.result;
        d.createObjectStore("packs", { keyPath: "id" });
        d.createObjectStore("tiles");
        d.createObjectStore("strokes", { keyPath: ["pack", "id"] });
      };
      r.onsuccess = () => { r.result.onclose = () => (dbp = null); res(r.result); };
      r.onerror = () => rej(r.error);
    }).catch((e) => { dbp = null; throw e; });
    return dbp;
  }
  // iOS は裏から戻ると、知らせ(onclose)なしに接続が切れていることがある。そのときは開き直して 1 回だけやり直す
  async function tx(stores, mode, f) {
    try { return await txOnce(stores, mode, f); }
    catch (e) {
      if (!e || (e.name !== "InvalidStateError" && e.name !== "UnknownError")) throw e;
      const old = dbp; dbp = null;
      if (old) old.then((d) => d.close()).catch(() => {});
      return txOnce(stores, mode, f);
    }
  }
  async function txOnce(stores, mode, f) {
    const d = await db();
    return new Promise((res, rej) => {
      const t = d.transaction(stores, mode);
      let out;
      t.oncomplete = () => res(out && out.result);
      t.onerror = () => rej(t.error);
      t.onabort = () => rej(t.error || new Error("abort"));
      try { out = f(...[].concat(stores).map((s) => t.objectStore(s))); }
      catch (e) { try { t.abort(); } catch {} rej(e); }
    });
  }
  const of = (id) => IDBKeyRange.bound([id], [id, []]); // その持ち出しの分(配列は数・文字列より後ろに並ぶ)
  const packs = async () => ((await tx("packs", "readonly", (s) => s.getAll())) || []).sort((a, b) => a.at - b.at);
  const getPack = (id) => tx("packs", "readonly", (s) => s.get(id));
  const putPack = (p) => tx("packs", "readwrite", (s) => s.put(p));
  const strokesOf = async (id) => ((await tx("strokes", "readonly", (s) => s.getAll(of(id)))) || []).sort((a, b) => a.at - b.at);
  const putStrokes = (list) => tx("strokes", "readwrite", (s) => { for (const x of list) s.put(x); });
  const delStrokes = (list) => tx("strokes", "readwrite", (s) => { for (const x of list) s.delete([x.pack, x.id]); });
  const dropPack = (id, p, t, s) => { p.delete(id); t.delete(of(id)); s.delete(of(id)); };
  async function deletePack(id) {
    await tx(["packs", "tiles", "strokes"], "readwrite", (p, t, s) => dropPack(id, p, t, s));
    dropBitmaps(id);
  }
  function dropBitmaps(id) {
    for (const [k, b] of [...bmps]) if (k.startsWith(id + "|")) { b.close && b.close(); bmps.delete(k); }
  }

  // 数え直しは全部の線を読むので、線の保存の順番待ちには入れない(重なった分は 1 回にまとめる)
  let counting = Promise.resolve(), countAsked = false;
  function later() {
    if (!countAsked) {
      countAsked = true;
      counting = counting.then(() => { countAsked = false; return refresh(); }).catch(() => {});
    }
    tellPc();
  }

  // ---------- 数え ----------
  async function summary() {
    const out = [];
    for (const p of await packs()) {
      const left = (await strokesOf(p.id)).filter((s) => s.state !== "saved");
      out.push({ id: p.id, pc: p.pc, status: p.status, total: p.total, done: p.pages.map((x) => x.n), count: left.length, sheets: new Set(left.map((s) => s.n)).size });
    }
    return out;
  }
  const standalone = () => navigator.standalone === true || matchMedia("(display-mode: standalone)").matches;
  // PC へのあいさつに足すもの
  async function hello() {
    let list = [];
    try { list = await summary(); } catch (e) { console.warn("offline", e && e.name); }
    return { pack: 1, standalone: standalone(), packs: list };
  }
  let tellTimer = 0;
  function tellPc() {
    clearTimeout(tellTimer);
    tellTimer = setTimeout(async () => { if (api.connected()) api.sendPc({ t: "pk-unsent", ...(await hello()) }); }, 500);
  }

  // ---------- 画面の部品 ----------
  const $ = (id) => document.getElementById(id);
  const el = (tag, attrs = {}, text) => { const e = document.createElement(tag); Object.assign(e, attrs); if (text != null) e.textContent = text; return e; };
  function build() {
    const css = el("style", {}, `
      #off-badge { position:fixed; right:max(8px, env(safe-area-inset-right)); top:calc(60px + env(safe-area-inset-top)); z-index:6; display:none;
        background:#232529e6; color:#fff; border-radius:9px; padding:5px 10px; font-size:13px; pointer-events:none; }
      #off-badge.has { background:#c2620c; }
      #off-err { position:fixed; left:0; right:0; top:calc(54px + env(safe-area-inset-top)); z-index:35; display:none; background:#c62828; color:#fff;
        padding:10px 14px; text-align:center; font-weight:600; }
      #off-recv { position:fixed; left:50%; bottom:calc(70px + env(safe-area-inset-bottom)); transform:translateX(-50%); z-index:35; display:none;
        background:#2a2c31; color:#fff; border-radius:10px; padding:10px 18px; box-shadow:0 6px 24px #000a; }
      #offlist { position:fixed; inset:0; z-index:25; background:#1e1f22; display:none; overflow:auto;
        padding:calc(16px + env(safe-area-inset-top)) max(16px, env(safe-area-inset-right)) calc(24px + env(safe-area-inset-bottom)) max(16px, env(safe-area-inset-left)); }
      #offlist.open { display:block; }
      #offlist .in { max-width:640px; margin:0 auto; }
      #offlist h2 { font-size:20px; margin:0 0 10px; }
      #offlist h3 { font-size:13px; color:var(--sub); font-weight:500; margin:18px 2px 6px; display:flex; align-items:center; gap:8px; }
      #offlist h3 span { flex:1; }
      #offlist button { font:inherit; color:#fff; background:#3a3d44; border:0; border-radius:10px; padding:10px 16px; }
      #offlist button.main { background:#4b8bf5; }
      #offlist button.row { display:flex; width:100%; justify-content:space-between; margin:6px 0; padding:14px 16px; text-align:left; }
      #offlist button.row:disabled { opacity:.45; }
      #offlist .warn { color:#eb0; font-size:13px; }
      #offlist .acts { display:flex; gap:10px; flex-wrap:wrap; margin-bottom:6px; }
      body.offline #follow, body.offline #lag { display:none !important; }
    `);
    document.head.appendChild(css);
    const list = el("div", { id: "offlist" });
    list.appendChild(el("div", { className: "in" }));
    document.body.append(el("div", { id: "off-badge" }), el("div", { id: "off-err", role: "alert" }), el("div", { id: "off-recv" }), list);
    const bar = $("bar"), b = el("button", { id: "offbtn" }, T("持ち出し"));
    b.style.display = "none"; b.onclick = () => showList();
    bar.insertBefore(b, $("undo"));
    const pb = el("button", { id: "pair-off", className: "sub" }, T("持ち出した図面"));
    pb.style.display = "none"; pb.onclick = () => showList();
    $("pair-go").after(pb);
    $("off-err").onclick = () => ($("off-err").style.display = "none");
  }
  let errTimer = 0;
  function banner(text) {
    const e = $("off-err"); e.textContent = T(text); e.style.display = "block";
    clearTimeout(errTimer); errTimer = setTimeout(() => (e.style.display = "none"), 8000);
  }
  function recv(text) { const e = $("off-recv"); e.textContent = text; e.style.display = text ? "block" : "none"; }
  async function refresh() {
    let list = [];
    try { list = await summary(); } catch { return; }
    const n = list.reduce((a, p) => a + p.count, 0), has = list.length > 0;
    const badge = $("off-badge");
    badge.textContent = unsentText(n); badge.style.display = has ? "block" : "none"; badge.classList.toggle("has", n > 0);
    $("offbtn").style.display = has ? "" : "none";
    $("pair-off").style.display = has ? "" : "none";
    if (listOpen) await renderList();
  }

  // ---------- 一覧 ----------
  async function renderList() {
    const box = $("offlist").firstElementChild, list = await packs(), frag = document.createDocumentFragment();
    frag.appendChild(el("h2", {}, T("持ち出した図面")));
    const acts = el("div", { className: "acts" });
    if (!api.connected()) acts.appendChild(el("button", { id: "off-pc", className: "main", onclick: () => { hideList(); api.connectPc(); } }, T("PC とつなぐ")));
    else acts.appendChild(el("button", { id: "off-close", onclick: () => backToPc() }, T("閉じる")));
    if (list.length) acts.appendChild(el("button", { id: "off-export", onclick: () => exportFile() }, T("ファイルに書き出す")));
    frag.appendChild(acts);
    if (!list.length) frag.appendChild(el("p", {}, T("持ち出しはありません")));
    if (!standalone() && list.length === 0) frag.appendChild(el("p", { className: "warn" }, T("ホーム画面のアイコンから開いてください（Safari で開いた画面では持ち出せません）")));
    for (const p of list) {
      const st = await strokesOf(p.id);
      const h = el("h3");
      const d = new Date(p.at);
      const loadingText = p.status === "ready" ? "" : ` ・ ${T("持ち出し途中")} ${p.pages.length}/${p.total}${T("（図面台帳を閉じる前につなぎ直すと続きから。閉じた後は持ち出し直し）")}`;
      h.appendChild(el("span", {}, `${d.getMonth() + 1}/${d.getDate()} ${p.title || ""} (${p.total})${loadingText}`));
      h.appendChild(el("button", { className: "del", onclick: () => removePack(p.id) }, T("持ち出しを消す")));
      frag.appendChild(h);
      if (p.persisted === false) frag.appendChild(el("p", { className: "warn" }, T("この iPad は空きが足りないと、持ち出した図面を消すことがあります")));
      for (const info of p.list) {
        const have = p.pages.some((x) => x.n === info.n);
        const row = el("button", { className: "row", disabled: !have, onclick: () => open(p.id, info.n) });
        row.dataset.n = info.n;
        const k = st.filter((s) => s.n === info.n).length;
        row.append(el("span", {}, info.number), el("span", {}, k ? (EN ? `${k} stroke(s)` : `書き込み ${k}本`) : ""));
        frag.appendChild(row);
      }
    }
    box.replaceChildren(frag);
  }
  async function showList() {
    listOpen = true;
    leaveView();
    $("pair").classList.remove("open");
    await renderList();
    $("offlist").classList.add("open");
  }
  function hideList() { listOpen = false; $("offlist").classList.remove("open"); }
  async function removePack(id) {
    const left = (await strokesOf(id)).filter((s) => s.state !== "saved").length;
    if (!window.confirm(T(left ? "未送信の書き込みがあります。消すと元に戻せません。消しますか" : "この持ち出しを消しますか"))) return;
    await deletePack(id); await refresh(); tellPc();
  }
  // PC につながっているときに一覧を閉じる: PC の画面をもらい直す
  function backToPc() { hideList(); api.helloPc(); }

  // ---------- 開く・ページ ----------
  async function open(id, n) {
    const pack = await getPack(id);
    if (!pack) return;
    pack.pages.sort((a, b) => a.n - b.n);
    const i = pack.pages.findIndex((x) => x.n === n);
    if (i < 0) return;
    hideList();
    if (api.clearPage) api.clearPage(); // PC の図面が下に残ったまま線を受けない
    view = { pack, i: -1 };
    document.body.classList.add("offline");
    ops.clear(); redos.clear();
    await showPage(i);
  }
  function leaveView() {
    if (!view) return;
    view = null; erase = null;
    // 書いている途中の線は、順番待ちの後で保存する
    chain = chain.then(() => { if (cur) { const s = cur; cur = null; return saveStroke(s); } }).catch((e) => console.warn("offline leave", e && e.name));
    document.body.classList.remove("offline");
    api.S.live = []; api.S.cur = null; api.S.erase = null; api.drawLive();
    // 持ち出しの図面を画面に残さない(残すと、PC の別の図面に線が入る)
    if (api.clearPage) api.clearPage();
  }
  const tileBlob = (id, n, lv, c, r) => tx("tiles", "readonly", (s) => s.get([id, n, lv, c, r]));
  let baseUrl = "";
  const toLive = (s) => ({ id: s.id, color: s.color, width: s.widthPt, alpha: s.marker ? 110 : 255, marker: s.marker, pts: s.pts.map((p) => [p[0], p[1]]) });
  async function showPage(i) {
    const v = view;
    if (!v || !v.pack.pages[i]) return;
    const pg = v.pack.pages[i];
    const blob = await tileBlob(v.pack.id, pg.n, 0, 0, 0);
    if (view !== v) return;
    if (!blob) { banner("読み込めませんでした。PC とつないで持ち出し直してください"); return; }
    const strokes = (await strokesOf(v.pack.id)).filter((s) => s.n === pg.n);
    if (view !== v) return;
    v.i = i;
    const old = baseUrl; baseUrl = URL.createObjectURL(blob);
    api.onMsg({ t: "page", i, n: v.pack.pages.length, img: baseUrl, w: pg.levels[0].w, h: pg.levels[0].h, pw: pg.pw, ph: pg.ph, ver: ++ver, docKey: v.pack.id + ":" + pg.n });
    api.S.live = strokes.map(toLive); api.drawLive();
    if (old) setTimeout(() => URL.revokeObjectURL(old), 5000);
  }

  // ---------- 拡大: 取っておいた升目から切り出す ----------
  async function bitmap(id, n, lv, c, r) {
    const k = `${id}|${n}|${lv}|${c}|${r}`;
    let b = bmps.get(k);
    if (b) { bmps.delete(k); bmps.set(k, b); return b; }
    const blob = await tileBlob(id, n, lv, c, r);
    if (!blob) return null;
    b = await createImageBitmap(blob);
    bmps.set(k, b);
    while (bmps.size > 24) { const [k0, b0] = bmps.entries().next().value; bmps.delete(k0); b0.close && b0.close(); }
    return b;
  }
  async function makeTile(m) {
    const v = view;
    if (!v || v.i < 0) return;
    const pg = v.pack.pages[v.i];
    const reply = (img) => { if (view === v) api.onMsg({ t: "tile", ver: m.ver, rect: m.rect, img, k: m.k }); };
    try {
      // 頼まれた細かさ(ページの幅 m.W)にいちばん近い段
      let lv = pg.levels.findIndex((l) => l.w >= m.W * 0.85);
      if (lv < 0) lv = pg.levels.length - 1;
      const L = pg.levels[lv];
      const [x, y, w, h] = m.rect;
      const sx = x * L.w, sy = y * L.h, sw = w * L.w, sh = h * L.h;
      const cw = Math.max(1, Math.min(1024, Math.round(m.px))), ch = Math.max(1, Math.round(cw * sh / sw));
      const cv = document.createElement("canvas"); cv.width = cw; cv.height = ch;
      const g = cv.getContext("2d"), k = cw / sw, ky = ch / sh;
      g.fillStyle = "#fff"; g.fillRect(0, 0, cw, ch);
      if (lv === 0) {
        const b = await bitmap(v.pack.id, pg.n, 0, 0, 0);
        if (b) g.drawImage(b, -sx * k, -sy * ky, L.w * k, L.h * ky);
      } else {
        for (let r = Math.floor(sy / TPX); r * TPX < Math.min(sy + sh, L.h); r++)
          for (let c = Math.floor(sx / TPX); c * TPX < Math.min(sx + sw, L.w); c++) {
            const b = await bitmap(v.pack.id, pg.n, lv, c, r);
            if (!b) continue;
            const dx = Math.floor((c * TPX - sx) * k), dy = Math.floor((r * TPX - sy) * ky);
            g.drawImage(b, dx, dy, Math.ceil(b.width * k) + 1, Math.ceil(b.height * ky) + 1);
          }
      }
      reply(cv);
    } catch (e) { console.warn("offline tile", e && e.name); reply(null); }
  }

  // ---------- 線 ----------
  const dayStr = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  const curN = () => view && view.pack.pages[view.i] && view.pack.pages[view.i].n;
  const stack = (m, n) => { let a = m.get(n); if (!a) m.set(n, (a = [])); return a; };
  const showing = (v, n) => view && view.pack.id === v.pack.id && curN() === n;
  async function redraw(v, n) {
    if (!showing(v, n)) return;
    const list = (await strokesOf(v.pack.id)).filter((s) => s.n === n);
    if (!showing(v, n)) return;
    api.S.live = list.map(toLive); api.drawLive();
  }
  async function saveStroke(s) {
    try {
      // 持ち出しが消えた後の線を、持ち主の無いまま置かない(置けなければ知らせる)
      let gone = false;
      await tx(["packs", "strokes"], "readwrite", (p, st) => {
        gone = false;
        const q = p.get(s.pack);
        q.onsuccess = () => { if (!q.result) { gone = true; return; } try { st.put(s); } catch { p.transaction.abort(); } };
      });
      if (gone) throw new Error("no pack");
    } catch (e) {
      console.warn("offline save", e && e.name);
      api.S.live = api.S.live.filter((x) => x.id !== s.id); api.drawLive();
      banner("保存できませんでした。この線は書けていません");
      return;
    }
    stack(ops, s.n).push({ add: [s] }); redos.delete(s.n);
    later();
  }
  // 点と折れ線の近さ(pt)
  function near(stroke, pts, r, pw, ph) {
    const P = stroke.pts.map((p) => [p[0] * pw, p[1] * ph]);
    const lim = r + stroke.widthPt / 2;
    return pts.some(([u, v]) => {
      const x = u * pw, y = v * ph;
      if (P.length === 1) return Math.hypot(P[0][0] - x, P[0][1] - y) <= lim;
      for (let i = 1; i < P.length; i++) {
        const [ax, ay] = P[i - 1], [bx, by] = P[i], dx = bx - ax, dy = by - ay, l = dx * dx + dy * dy;
        const t = l ? Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / l)) : 0;
        if (Math.hypot(ax + t * dx - x, ay + t * dy - y) <= lim) return true;
      }
      return false;
    });
  }
  async function doErase(e) {
    const { v, n } = e, pg = v.pack.pages.find((x) => x.n === n);
    if (!pg) return;
    const hit = (await strokesOf(v.pack.id)).filter((s) => s.n === n && near(s, e.pts, e.r * pg.pw, pg.pw, pg.ph));
    const can = hit.filter((s) => s.state === "unsent");
    if (hit.length && !can.length) api.toast(T("PC へ送った線は iPad では消せません"));
    if (can.length) {
      try { await delStrokes(can); stack(ops, n).push({ del: can }); redos.delete(n); }
      catch (err) { console.warn("offline erase", err && err.name); banner("保存できませんでした。この線は書けていません"); }
      await redraw(v, n); later();
    }
    api.onMsg({ t: "erased" });
  }
  // 戻す(back = true)・やり直す。PC へ送った線は動かさない
  async function undo(back, v, n) {
    const from = back ? ops : redos, to = back ? redos : ops;
    const op = stack(from, n).pop();
    if (!op) return;
    const removing = back ? op.add : op.del;
    if (removing) {
      const now = await strokesOf(v.pack.id);
      await delStrokes(removing.filter((s) => now.some((x) => x.id === s.id && x.state === "unsent")));
    } else await putStrokes(back ? op.del : op.add);
    stack(to, n).push(op);
    await redraw(v, n); later();
  }

  // ---------- 手書きの画面からの知らせ ----------
  // v・n は知らせを受けた時に見ていた持ち出しと図面(順番待ちの間にページを送っても、行き先は変えない)
  async function doHandle(m, v, n) {
    if (m.t === "s0") {
      if (n == null) return;
      cur = { pack: v.pack.id, id: m.id, n, marker: !!m.marker, color: m.color.slice(0, 3), widthPt: m.width, pts: [[m.pt[0], m.pt[1]]], day: dayStr(), at: Date.now() + (++seq) / 1000, state: "unsent" };
    } else if (m.t === "s+") {
      if (cur && cur.id === m.id) for (const p of m.pts) cur.pts.push([p[0], p[1]]);
    } else if (m.t === "s1") {
      if (cur && cur.id === m.id) { const s = cur; cur = null; await saveStroke(s); }
    } else if (m.t === "e0") {
      erase = n == null ? null : { v, n, pts: m.pts.map((p) => [p[0], p[1]]), r: m.r };
    } else if (m.t === "e+") {
      if (erase) erase.pts.push(...m.pts.map((p) => [p[0], p[1]]));
    } else if (m.t === "e1") {
      const e = erase; erase = null;
      if (e) await doErase(e);
    } else if (m.t === "undo" || m.t === "redo") {
      if (n != null) await undo(m.t === "undo", v, n);
    } else if (m.t === "goto") {
      if (view === v && v.pack.pages[m.i]) await showPage(m.i);
    }
  }
  function handle(m) {
    if (m.t === "view") { makeTile(m); return; }
    const v = view, n = curN();
    if (!v) return;
    chain = chain.then(() => doHandle(m, v, n)).catch((e) => console.warn("offline", m.t, e && e.name));
  }

  // ---------- PC からの持ち出し・取り込みの知らせ ----------
  const FILES = () => api.files;
  // 次に開くときに要るものが全部取ってあるか。無ければ足す(古いページから更新した iPad)
  async function ensurePage() {
    if (!("caches" in window) || !("serviceWorker" in navigator) || !(location.protocol === "https:" || location.hostname === "localhost")) return;
    const c = await caches.open("pad");
    for (const f of FILES()) if (!(await c.match(new URL(f, location.href).href, { ignoreSearch: true }))) await c.add(f);
  }
  async function begin(m) {
    if (!standalone()) {
      banner("ホーム画面のアイコンから開いてください（Safari で開いた画面では持ち出せません）");
      api.sendPc({ t: "pk-error", id: m.id, why: "standalone" });
      return;
    }
    try { await ensurePage(); } catch { api.sendPc({ t: "pk-error", id: m.id, why: "page" }); return; }
    let persisted = false;
    try { persisted = (await navigator.storage.persisted()) || (await navigator.storage.persist()); } catch {}
    const old = await getPack(m.id);
    const pack = old || { id: m.id, pc: m.pc, at: Date.now(), title: m.title || "", pages: [] };
    Object.assign(pack, { total: m.total, list: m.pages, persisted, status: "loading" });
    await putPack(pack);
    if (!persisted) api.toast(T("この iPad は空きが足りないと、持ち出した図面を消すことがあります"), 5000);
    await refresh();
    recv(recvText(pack.pages.length, pack.total));
    api.sendPc({ t: "pk-ready", id: m.id, done: pack.pages.map((x) => x.n), persisted });
  }
  async function onPage(m) {
    await tx("tiles", "readwrite", (s) => s.delete(IDBKeyRange.bound([m.id, m.n], [m.id, m.n, []])));
    loading.set(m.id, { n: m.n, info: m, bad: false });
  }
  async function onTile(m) {
    const l = loading.get(m.id);
    if (!l || l.n !== m.n || l.bad) return;
    try {
      await tx("tiles", "readwrite", (s) => s.put(new Blob([m.bin], { type: m.mime }), [m.id, m.n, m.lv, m.c, m.r]));
    } catch (e) { console.warn("offline tile save", e && e.name); l.bad = true; }
  }
  async function onPageEnd(m) {
    const l = loading.get(m.id);
    loading.delete(m.id);
    const pack = await getPack(m.id);
    if (!pack) return;
    let ok = !!l && l.n === m.n && !l.bad;
    if (ok) ok = (await tx("tiles", "readonly", (s) => s.count(IDBKeyRange.bound([m.id, m.n], [m.id, m.n, []])))) === l.info.count;
    if (!ok) { api.sendPc({ t: "pk-page-ng", id: m.id, n: m.n }); return; }
    const info = pack.list.find((x) => x.n === m.n) || {};
    pack.pages = pack.pages.filter((x) => x.n !== m.n).concat({ n: m.n, key: info.key, number: info.number, ver: info.ver, pw: l.info.pw, ph: l.info.ph, levels: l.info.levels, count: l.info.count });
    await putPack(pack);
    recv(recvText(pack.pages.length, pack.total));
    if (listOpen) await renderList();
    api.sendPc({ t: "pk-page-ok", id: m.id, n: m.n });
  }
  // 全部の升目がそろっているかを数え直してから「持ち出しました」
  async function onDone(m) {
    const pack = await getPack(m.id);
    if (!pack) return;
    let ok = pack.pages.length === pack.total;
    for (const p of pack.pages) {
      if ((await tx("tiles", "readonly", (s) => s.count(IDBKeyRange.bound([m.id, p.n], [m.id, p.n, []])))) !== p.count) {
        ok = false; pack.pages = pack.pages.filter((x) => x.n !== p.n);
      }
    }
    pack.status = ok ? "ready" : "loading";
    await putPack(pack);
    recv("");
    if (!ok) { api.sendPc({ t: "pk-error", id: m.id, why: "missing", done: pack.pages.map((x) => x.n) }); return; }
    console.log("offline ready", pack.total);
    api.sendPc({ t: "pk-complete", id: m.id, n: pack.total });
    await showList();
    api.toast(doneText(pack.total), 6000);
    await refresh();
  }
  async function onPull(m) {
    const pack = await getPack(m.id);
    if (!pack) return;
    await chain; // 書いたばかりの線も送る
    let list = [];
    // 読むのと「送った」にするのは 1 回で(間に消した線を書き戻さない)
    await tx("strokes", "readwrite", (s) => {
      const q = s.getAll(of(m.id));
      q.onsuccess = () => {
        list = q.result.filter((x) => x.state !== "saved").sort((a, b) => a.at - b.at);
        for (const x of list) { x.state = "sent"; s.put(x); }
      };
    });
    api.sendPc({
      t: "pk-strokes", id: pack.id, pc: pack.pc,
      pages: pageInfo(pack),
      strokes: list.map(wire),
    });
  }
  // 線といっしょに送る図面の控え(図番・版・紙の大きさ。図面の絵は入れない)
  const pageInfo = (pack) => pack.list.map(({ n, key, number, ver }) => {
    const p = pack.pages.find((x) => x.n === n) || {};
    return { n, key, number, ver, pw: p.pw || 0, ph: p.ph || 0 };
  });
  const wire = ({ id, n, marker, color, widthPt, pts, day, at }) => ({ id, n, marker, color, widthPt, pts, day, at: Math.floor(at) });
  // PC が「保存した」と返したものだけ済みにする。全部済んだら図面と線を消す
  async function onSaved(m) {
    const ids = new Set(m.ids || []);
    if (!ids.size) return;
    // その持ち出しを開いていて、これで全部済むなら、先に閉じて書きかけを保存し終える
    if (view && view.pack.id === m.id && (await strokesOf(m.id)).every((s) => s.state === "saved" || ids.has(s.id))) await showList();
    await chain;
    let n = 0, gone = false;
    // 「全部済み」の確認と削除は 1 回で(間に書いた未送信の線を消さない)
    await tx(["packs", "tiles", "strokes"], "readwrite", (p, t, s) => {
      n = 0; gone = false;
      const q = s.getAll(of(m.id));
      q.onsuccess = () => {
        let all = q.result.length > 0;
        for (const x of q.result) {
          if (ids.has(x.id)) { x.state = "saved"; s.put(x); n++; }
          else if (x.state !== "saved") all = false;
        }
        if (all) { dropPack(m.id, p, t, s); gone = true; }
      };
    });
    if (gone) dropBitmaps(m.id);
    await refresh();
    if (n) api.toast(T("PC が保存しました"));
  }
  async function onPcMsg(m) {
    if (m.t === "pk-begin") await begin(m);
    else if (m.t === "pk-page") await onPage(m);
    else if (m.t === "pk-tile") await onTile(m);
    else if (m.t === "pk-page-end") await onPageEnd(m);
    else if (m.t === "pk-done") await onDone(m);
    else if (m.t === "pk-cancel") {
      loading.delete(m.id); recv("");
      const p = await getPack(m.id);
      if (p && p.status !== "ready" && !(await strokesOf(m.id)).length) await deletePack(m.id);
      api.toast(T("PC が持ち出しを取り消しました")); await refresh();
    }
    else if (m.t === "pk-pull") await onPull(m);
    else if (m.t === "pk-saved") await onSaved(m);
  }
  function onPc(m) {
    rx = rx.then(() => onPcMsg(m)).catch((e) => {
      console.warn("offline", m.t, e && e.name);
      recv("");
      api.sendPc({ t: "pk-error", id: m.id, why: e && e.name === "QuotaExceededError" ? "quota" : "save" });
    });
  }

  // ---------- ファイルで戻す(つながらないとき) ----------
  async function exportData() {
    const out = [];
    for (const p of await packs()) {
      const strokes = (await strokesOf(p.id)).filter((s) => s.state !== "saved").map(wire);
      if (strokes.length) out.push({ id: p.id, pc: p.pc, pages: pageInfo(p), strokes });
    }
    return out.length ? { type: "zumen-pad-ink", v: 1, packs: out } : null;
  }
  // 書き出しただけでは未送信のまま(PC が受け取ったか分からないため)
  async function exportFile() {
    const data = await exportData();
    if (!data) { api.toast(T("書き出す書き込みはありません")); return; }
    const name = `zumen-ink-${dayStr().replace(/-/g, "")}.json`;
    const file = new File([JSON.stringify(data)], name, { type: "application/json" });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      try { await navigator.share({ files: [file] }); return; }
      catch (e) { if (e && e.name === "AbortError") return; }
    }
    const a = el("a", { href: URL.createObjectURL(file), download: name });
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
  }

  // PC につながった: 持ち出しの画面を閉じて、いつもの画面へ(書いた線は iPad に残る)
  function connected() { hideList(); leaveView(); recv(""); }
  function disconnected() { loading.clear(); recv(""); if (listOpen) renderList(); }

  async function init(a) {
    api = a; EN = a.EN;
    build();
    // 古いページから「更新する」した iPad は、offline.js が一覧に無いまま取り直している。足りないものをここで足す
    ensurePage().catch(() => {});
    await refresh();
  }

  window.PadOffline = {
    init, handle, onPc, hello, connected, disconnected, showList,
    hasPacks: async () => { try { return (await packs()).length > 0; } catch { return false; } },
    get active() { return !!view; },
    get busy() { return !!view || listOpen; },
    idle: () => Promise.all([chain, rx]).then(() => counting), // テスト用
  };
})();
