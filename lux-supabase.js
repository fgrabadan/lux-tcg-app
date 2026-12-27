/* Lux TCG · ponte com o Supabase
   Faz o app rodar fora do Claude: login, banco em tempo real, fotos e downloads.
   O app chama window.claude.use("db" | "user" | "assets" | "downloads") como antes. */
(function () {
  "use strict";
  const SB_URL = "https://fvfxspwjtdmjbivlogbq.supabase.co";
  const SB_KEY = "sb_publishable_wliuSUR0U66iHUGJw32o2g_j7r31iW2"; // chave pública: só funciona para quem faz login e está na lista de membros
  const sb = window.supabase.createClient(SB_URL, SB_KEY, { auth: { persistSession: true, autoRefreshToken: true } });
  window.luxSupabase = sb;

  /* ---------- banco: mesmo formato de antes (coleção / documento) ---------- */
  const store = new Map();      // coleção -> Map(id -> dados)
  const loading = new Map();    // coleção -> Promise
  const listeners = new Map();  // coleção -> Set(fn)
  let channel = null;

  function colMap(col) { if (!store.has(col)) store.set(col, new Map()); return store.get(col); }
  function notify(col) { (listeners.get(col) || []).forEach(fn => { try { fn(); } catch (e) { console.error(e); } }); }
  async function loadCol(col) {
    if (loading.has(col)) return loading.get(col);
    const p = (async () => {
      const m = colMap(col); let from = 0; const page = 1000;
      for (;;) {
        const { data, error } = await sb.from("docs").select("id,data").eq("collection", col).range(from, from + page - 1);
        if (error) throw error;
        data.forEach(r => m.set(r.id, r.data));
        if (data.length < page) break; from += page;
      }
      return m;
    })();
    loading.set(col, p);
    p.catch(() => loading.delete(col));
    return p;
  }
  function startRealtime() {
    if (channel) return;
    channel = sb.channel("lux-docs")
      .on("postgres_changes", { event: "*", schema: "public", table: "docs" }, payload => {
        const row = payload.new && payload.new.collection ? payload.new : payload.old;
        if (!row || !row.collection) return;
        const m = colMap(row.collection);
        if (payload.eventType === "DELETE") m.delete(row.id); else m.set(row.id, payload.new.data);
        notify(row.collection);
      })
      .subscribe();
  }
  function snapOf(col, id) { const m = colMap(col); const d = m.get(id); return { id, exists: d !== undefined, data: () => (d === undefined ? undefined : JSON.parse(JSON.stringify(d))) }; }
  function listen(col, fn, onErr) {
    if (!listeners.has(col)) listeners.set(col, new Set());
    listeners.get(col).add(fn);
    loadCol(col).then(() => fn()).catch(e => { console.error(e); onErr && onErr(e); });
    startRealtime();
    return () => listeners.get(col).delete(fn);
  }
  function clean(d) { return JSON.parse(JSON.stringify(d ?? {})); }
  async function write(col, id, data) {
    const { error } = await sb.from("docs").upsert({ collection: col, id, data }, { onConflict: "collection,id" });
    if (error) throw error;
    colMap(col).set(id, data); notify(col);
  }
  function docRef(col, id) {
    return {
      id,
      async set(d) { await write(col, id, clean(d)); },
      async update(d) {
        await loadCol(col);
        const cur = colMap(col).get(id);
        if (cur === undefined) throw Object.assign(new Error("Documento não existe"), { code: "not_found" });
        await write(col, id, { ...cur, ...clean(d) });
      },
      async delete() {
        const { error } = await sb.from("docs").delete().eq("collection", col).eq("id", id);
        if (error) throw error;
        colMap(col).delete(id); notify(col);
      },
      async get() { await loadCol(col); return snapOf(col, id); },
      onSnapshot(ok, err) { return listen(col, () => ok(snapOf(col, id)), err); }
    };
  }
  function query(col, opts) {
    return {
      orderBy(field, dir) { return query(col, { ...opts, order: { field, dir: dir || "asc" } }); },
      limit(n) { return query(col, { ...opts, limit: n }); },
      doc(id) { return docRef(col, id); },
      onSnapshot(ok, err) {
        return listen(col, () => {
          let rows = [...colMap(col).entries()].map(([id, d]) => ({ id, d }));
          if (opts.order) {
            const { field, dir } = opts.order; const k = dir === "desc" ? -1 : 1;
            rows.sort((a, b) => { const x = a.d && a.d[field], y = b.d && b.d[field]; return (x > y ? 1 : x < y ? -1 : 0) * k; });
          }
          if (opts.limit) rows = rows.slice(0, opts.limit);
          ok({ docs: rows.map(r => ({ id: r.id, data: () => JSON.parse(JSON.stringify(r.d)) })), size: rows.length, empty: !rows.length });
        }, err);
      }
    };
  }
  const db = {
    collection: col => query(col, {}),
    doc: path => { const i = path.indexOf("/"); return docRef(path.slice(0, i), path.slice(i + 1)); }
  };

  /* ---------- fotos ---------- */
  const assets = {
    async upload(blob) {
      const ext = (blob.type || "").includes("png") ? "png" : "jpg";
      const path = `estoque/${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
      const { error } = await sb.storage.from("fotos").upload(path, blob, { contentType: blob.type || "image/jpeg", upsert: false });
      if (error) throw error;
      const { data } = sb.storage.from("fotos").getPublicUrl(path);
      return { id: path, url: data.publicUrl, sizeBytes: blob.size, contentType: blob.type };
    },
    async delete(id) { await sb.storage.from("fotos").remove([id]); }
  };

  /* ---------- downloads ---------- */
  const downloads = {
    async save({ filename, data }) {
      const u = URL.createObjectURL(data instanceof Blob ? data : new Blob([data]));
      const a = document.createElement("a"); a.href = u; a.download = filename || "arquivo";
      document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(u), 4000);
    }
  };

  /* ---------- dólar do dia (AwesomeAPI), uma vez por dia ---------- */
  async function updateFx() {
    try {
      const ref = db.doc("config/fx"); const s = await ref.get(); const cur = s.exists ? s.data() : { history: [] };
      const d = new Date(); const hoje = d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
      if (cur.date === hoje) return;
      const r = await fetch("https://economia.awesomeapi.com.br/json/last/USD-BRL"); if (!r.ok) return;
      const j = await r.json(); const bid = parseFloat(j && j.USDBRL && j.USDBRL.bid); if (!isFinite(bid)) return;
      const rate = Math.round(bid * 10000) / 10000;
      const hist = (cur.history || []).filter(h => h.d !== hoje).concat([{ d: hoje, r: rate }]).slice(-120);
      await ref.set({ rate, date: hoje, prev: cur.rate || null, source: "AwesomeAPI", history: hist, updatedAt: new Date().toISOString() });
    } catch (e) { console.warn("dólar", e); }
  }

  /* ---------- login ---------- */
  let readyResolve; const ready = new Promise(r => (readyResolve = r));
  function gate(html) {
    let el = document.getElementById("luxGate");
    if (!el) { el = document.createElement("div"); el.id = "luxGate"; document.body.appendChild(el); }
    el.innerHTML = html; return el;
  }
  const gateCss = `<style>
    #luxGate{position:fixed;inset:0;z-index:80;background:var(--obsidian,#0B0B0C);display:grid;place-items:center;padding:24px}
    #luxGate .g{width:min(380px,100%);display:grid;gap:14px;background:var(--vault,#131315);border:1px solid var(--edge,#29282B);border-radius:20px;padding:24px}
    #luxGate h2{font-family:var(--display,system-ui);font-weight:600;font-size:21px;margin:0}
    #luxGate p{margin:0;color:var(--ink-3,#7E786C);font-size:13.5px}
    #luxGate .err{color:var(--out,#EE8B75);font-size:13px;min-height:18px}
    #luxGate .row{display:flex;gap:8px}
    #luxGate .row .btn,#luxGate .row .btn-ghost{flex:1;padding:12px}
  </style>`;
  function showLogin(msg) {
    const el = gate(gateCss + `<form class="g" id="lgf" novalidate>
      <div class="logo" aria-label="Lux TCG"><span class="l1">lux</span><span class="l2">TCG<sup>®</sup></span></div>
      <h2>Entrar no app</h2><p>Use o e-mail e a senha do seu acesso.</p>
      <input class="inp" id="lg-email" type="email" autocomplete="email" placeholder="E-mail" required>
      <input class="inp" id="lg-pass" type="password" autocomplete="current-password" placeholder="Senha" required>
      <div class="err" id="lg-err">${msg || ""}</div>
      <div class="row"><button class="btn" type="submit">Entrar</button><button class="btn-ghost" type="button" id="lg-new">Criar acesso</button></div>
      <button class="link" type="button" id="lg-forgot" style="justify-self:start">Esqueci a senha</button>
    </form>`);
    const err = t => (el.querySelector("#lg-err").textContent = t);
    const vals = () => ({ email: el.querySelector("#lg-email").value.trim(), password: el.querySelector("#lg-pass").value });
    el.querySelector("#lgf").addEventListener("submit", async e => {
      e.preventDefault(); const v = vals(); if (!v.email || !v.password) { err("Preencha e-mail e senha."); return; }
      err("Entrando…"); const { error } = await sb.auth.signInWithPassword(v);
      if (error) err(/confirm/i.test(error.message) ? "Confirme o e-mail antes de entrar (ou peça para liberar)." : "E-mail ou senha não conferem."); else check();
    });
    el.querySelector("#lg-new").addEventListener("click", async () => {
      const v = vals(); if (!v.email || v.password.length < 8) { err("Para criar, use um e-mail e uma senha de 8 caracteres ou mais."); return; }
      err("Criando…"); const { data, error } = await sb.auth.signUp(v);
      if (error) { err(error.message); return; }
      if (data.session) check(); else err("Acesso criado. Agora é só pedir para liberar o seu e-mail.");
    });
    el.querySelector("#lg-forgot").addEventListener("click", async () => {
      const v = vals(); if (!v.email) { err("Escreva o seu e-mail primeiro."); return; }
      const { error } = await sb.auth.resetPasswordForEmail(v.email, { redirectTo: location.origin + location.pathname });
      err(error ? "Não consegui enviar agora." : "Mandei um link para trocar a senha no seu e-mail.");
    });
  }
  function showNewPassword() {
    const el = gate(gateCss + `<form class="g" id="npf" novalidate><h2>Nova senha</h2>
      <input class="inp" id="np" type="password" autocomplete="new-password" placeholder="Nova senha (8+ caracteres)">
      <div class="err" id="np-err"></div><button class="btn" type="submit">Salvar senha</button></form>`);
    el.querySelector("#npf").addEventListener("submit", async e => {
      e.preventDefault(); const p = el.querySelector("#np").value; if (p.length < 8) { el.querySelector("#np-err").textContent = "Use 8 caracteres ou mais."; return; }
      const { error } = await sb.auth.updateUser({ password: p }); if (error) el.querySelector("#np-err").textContent = error.message; else check();
    });
  }
  async function check() {
    const { data } = await sb.auth.getSession(); const ses = data.session;
    if (!ses) { showLogin(); return; }
    const { data: m, error } = await sb.from("membros").select("email").limit(1);
    if (error || !m || !m.length) {
      const el = gate(gateCss + `<div class="g"><h2>Quase lá</h2><p>O e-mail <b>${String(ses.user.email || "").replace(/[<>&"]/g, "")}</b> ainda não foi liberado para usar o app.</p><button class="btn-ghost" id="lg-out">Sair</button></div>`);
      el.querySelector("#lg-out").addEventListener("click", async () => { await sb.auth.signOut(); showLogin(); });
      return;
    }
    const g = document.getElementById("luxGate"); if (g) g.remove();
    readyResolve(true); updateFx();
  }
  sb.auth.onAuthStateChange(ev => { if (ev === "PASSWORD_RECOVERY") showNewPassword(); });
  window.luxSair = async () => { await sb.auth.signOut(); location.reload(); };

  const caps = { db, assets, downloads, user: { can: async () => true } };
  window.claude = { use: async name => { await ready; return caps[name] || null; } };

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", () => { if (!location.hash.includes("type=recovery")) check(); });
  else if (!location.hash.includes("type=recovery")) check();
})();
