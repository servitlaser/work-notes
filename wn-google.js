/*
 * Work Notes — versão independente.
 * Tudo fica guardado no telemóvel (IndexedDB), por isso a app abre e funciona sem internet.
 * Quando há ligação e a conta Google está ligada:
 *   - os registos e fotos sincronizam com uma pasta escondida da app no Google Drive (appDataFolder);
 *   - o calendário é lido e alterado diretamente na API do Google Calendar;
 *   - eventos criados/alterados sem internet ficam numa fila e são enviados depois.
 * Este ficheiro oferece a mesma interface (window.claude.use) que a app usava no claude.ai.
 */
(() => {
  "use strict";
  const CFG = window.WN_CONFIG || {};
  const CLIENT_ID = (CFG.googleClientId || "").trim();
  const configured = CLIENT_ID && !/COLOCA|XXXX/i.test(CLIENT_ID);
  const SCOPES = [
    "openid", "email", "profile",
    "https://www.googleapis.com/auth/drive.appdata",
    "https://www.googleapis.com/auth/drive.file",
    "https://www.googleapis.com/auth/calendar.events"
  ].join(" ");
  const NEEDED = SCOPES.split(" ").filter((x) => x.startsWith("https://"));
  const SCOPE_MSG = "Faltam permissões da Google. Toca em “Ligar” e marca todas as caixas (Drive e Calendário).";
  const DATA_FILE = "worknotes-data.json";
  const TZ = (() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"; } catch { return "UTC"; } })();
  const online = () => navigator.onLine !== false;
  const rnd = (n = 16) => Array.from(crypto.getRandomValues(new Uint8Array(n)), (b) => b.toString(16).padStart(2, "0")).join("");
  const ls = {
    get(k) { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } },
    set(k, v) { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, JSON.stringify(v)); } catch {} }
  };

  // ---------- Base de dados local ----------
  const idb = new Promise((res) => {
    try {
      const r = indexedDB.open("wn-local", 1);
      r.onupgradeneeded = () => {
        const d = r.result;
        if (!d.objectStoreNames.contains("docs")) d.createObjectStore("docs", { keyPath: "id" });
        if (!d.objectStoreNames.contains("images")) d.createObjectStore("images", { keyPath: "id" });
        if (!d.objectStoreNames.contains("kv")) d.createObjectStore("kv");
      };
      r.onsuccess = () => res(r.result);
      r.onerror = () => res(null);
    } catch { res(null); }
  });
  async function tx(store, mode, fn) {
    const d = await idb; if (!d) throw { code: "unavailable" };
    return new Promise((res, rej) => {
      const t = d.transaction(store, mode), s = t.objectStore(store);
      let out; const q = fn(s); if (q) q.onsuccess = () => { out = q.result; };
      t.oncomplete = () => res(out); t.onerror = () => rej({ code: "unavailable" }); t.onabort = () => rej({ code: "unavailable" });
    });
  }
  const allDocs = () => tx("docs", "readonly", (s) => s.getAll()).then((x) => x || []);
  const putDoc = (d) => tx("docs", "readwrite", (s) => s.put(d));
  const getImage = (id) => tx("images", "readonly", (s) => s.get(id));
  const putImage = (r) => tx("images", "readwrite", (s) => s.put(r));
  const delImage = (id) => tx("images", "readwrite", (s) => s.delete(id));
  const allImageMeta = async () => (await tx("images", "readonly", (s) => s.getAll()) || []).map((r) => ({ id: r.id, synced: !!r.synced }));
  const kvGet = (k) => tx("kv", "readonly", (s) => s.get(k)).catch(() => null);
  const kvSet = (k, v) => tx("kv", "readwrite", (s) => s.put(v, k)).catch(() => {});

  // ---------- Estado visível na app ----------
  const S = { syncing: false, needsLogin: false, pending: 0, lastSync: ls.get("wn-last-sync") || 0, error: "", blocked: "", configured };
  const emit = () => window.dispatchEvent(new CustomEvent("wn-sync"));
  async function countPending() {
    try {
      const [docs, imgs, q] = await Promise.all([allDocs(), allImageMeta(), kvGet("calq")]);
      S.pending = docs.filter((d) => d.dirty).length + imgs.filter((i) => !i.synced).length + (q || []).length;
    } catch {}
    emit();
  }

  // ---------- Conta Google (OAuth, sem servidor) ----------
  const tokenObj = () => { const t = ls.get("wn-token"); return t && t.exp > Date.now() ? t : null; };
  const token = () => tokenObj()?.t || "";
  const profile = () => ls.get("wn-profile") || null;
  const redirectUri = () => location.origin + location.pathname.replace(/index\.html$/, "");
  function connect(silent) {
    if (!configured) { window.dispatchEvent(new CustomEvent("wn-msg", { detail: "Falta pôr o Client ID da Google no ficheiro config.js." })); return; }
    if (!online()) { window.dispatchEvent(new CustomEvent("wn-msg", { detail: "Sem internet: liga a conta Google quando houver ligação." })); return; }
    const state = rnd(12);
    try { sessionStorage.setItem("wn-oauth-state", state); } catch {}
    const p = new URLSearchParams({ client_id: CLIENT_ID, redirect_uri: redirectUri(), response_type: "token", scope: SCOPES, include_granted_scopes: "true", state });
    const pr = profile();
    if (pr?.email) p.set("login_hint", pr.email);
    if (silent) p.set("prompt", "none");
    else if (ls.get("wn-consent")) p.set("prompt", "consent");
    else if (!pr?.email) p.set("prompt", "select_account");
    location.assign("https://accounts.google.com/o/oauth2/v2/auth?" + p.toString());
  }
  function disconnect() {
    const t = token();
    ls.set("wn-token", null); ls.set("wn-profile", null); S.needsLogin = false;
    if (t && online()) fetch("https://oauth2.googleapis.com/revoke?token=" + encodeURIComponent(t), { method: "POST" }).catch(() => {});
    emit();
  }
  // Volta do ecrã de login da Google
  let checking = false;
  (function readRedirect() {
    if (!location.hash || !/access_token=|error=/.test(location.hash)) return;
    const h = new URLSearchParams(location.hash.slice(1));
    let expected = null; try { expected = sessionStorage.getItem("wn-oauth-state"); sessionStorage.removeItem("wn-oauth-state"); } catch {}
    history.replaceState(null, "", location.pathname + location.search);
    if (h.get("state") !== expected) return;
    if (h.get("access_token")) {
      // Cada telemóvel pertence a uma só conta: a sessão só é aceite depois de confirmar o email.
      // Assim os registos de uma pessoa nunca são enviados para o Drive de outra.
      const t = h.get("access_token"), exp = Date.now() + (Number(h.get("expires_in")) || 3600) * 1000 - 60000;
      checking = true;
      fetch("https://www.googleapis.com/oauth2/v3/userinfo", { headers: { Authorization: "Bearer " + t } })
        .then((r) => r.ok ? r.json() : null).catch(() => null).then((u) => {
          checking = false;
          const email = (u?.email || "").toLowerCase();
          if (!email) { S.needsLogin = !!profile(); S.blocked = "Não foi possível confirmar a conta Google. Tenta ligar outra vez."; emit(); return; }
          const owner = (ls.get("wn-owner") || profile()?.email || "").toLowerCase();
          if (owner && owner !== email) {
            ls.set("wn-token", null);
            S.blocked = "Este telemóvel tem os registos de " + owner + ". Só essa conta pode ser ligada aqui.";
            emit(); return;
          }
          const got = (h.get("scope") || "").split(/[ +]/);
          if (h.get("scope") && NEEDED.some((x) => !got.includes(x))) {
            ls.set("wn-token", null); ls.set("wn-consent", 1); S.blocked = SCOPE_MSG; emit(); return;
          }
          ls.set("wn-consent", null);
          ls.set("wn-owner", email);
          if (ls.get("wn-owner") !== email) { S.blocked = "O telemóvel não deixou guardar a sessão."; emit(); return; }
          ls.set("wn-profile", { name: u.name || "", email });
          ls.set("wn-token", { t, exp });
          S.blocked = ""; S.needsLogin = false; emit();
          scheduleSync(300); calRefreshAll();
        });
    } else {
      S.needsLogin = true;
    }
  })();
  // Ao abrir com internet, renova a sessão sem perguntar nada (uma vez por sessão)
  (function silentRenew() {
    if (checking) return;
    if (!configured || !profile() || token() || !online()) { if (profile() && !token()) S.needsLogin = true; return; }
    let tried = false; try { tried = !!sessionStorage.getItem("wn-silent"); sessionStorage.setItem("wn-silent", "1"); } catch { tried = true; }
    if (!tried) connect(true); else S.needsLogin = true;
  })();

  async function api(url, opts = {}) {
    const t = token();
    if (!t) { S.needsLogin = !!profile(); throw { code: profile() ? "needs_reauth" : "approval_required" }; }
    if (!online()) throw { code: "offline" };
    let r;
    try { r = await fetch(url, { ...opts, headers: { ...(opts.headers || {}), Authorization: "Bearer " + t } }); }
    catch { throw { code: "offline" }; }
    if (r.status === 401) { ls.set("wn-token", null); S.needsLogin = true; emit(); throw { code: "needs_reauth" }; }
    if (r.status === 403) {
      const txt = await r.text().catch(() => "");
      if (/insufficient|SCOPE/i.test(txt)) { ls.set("wn-token", null); ls.set("wn-consent", 1); S.blocked = SCOPE_MSG; emit(); throw { code: "needs_reauth" }; }
      const reason = (/"reason":\s*"([^"]+)"/.exec(txt) || [])[1] || "";
      throw { code: "tool_error", status: 403, reason };
    }
    if (!r.ok) throw { code: r.status === 404 || r.status === 410 ? "not_found" : "tool_error", status: r.status };
    return r;
  }

  // ---------- Google Drive: ficheiros da app ----------
  async function listAppData() {
    const out = new Map(); let pageToken = "";
    do {
      const q = new URLSearchParams({ spaces: "appDataFolder", fields: "nextPageToken,files(id,name)", pageSize: "1000" });
      if (pageToken) q.set("pageToken", pageToken);
      const j = await (await api("https://www.googleapis.com/drive/v3/files?" + q)).json();
      (j.files || []).forEach((f) => { if (!out.has(f.name)) out.set(f.name, f.id); });
      pageToken = j.nextPageToken || "";
    } while (pageToken);
    return out;
  }
  async function uploadMultipart(meta, blob) {
    const b = "wn" + rnd(8);
    const body = new Blob([
      "--" + b + "\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n" + JSON.stringify(meta) + "\r\n",
      "--" + b + "\r\nContent-Type: " + (blob.type || "application/octet-stream") + "\r\n\r\n", blob, "\r\n--" + b + "--"
    ]);
    const r = await api("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart&fields=id", { method: "POST", headers: { "Content-Type": "multipart/related; boundary=" + b }, body });
    return (await r.json()).id;
  }

  // ---------- Sincronização ----------
  let syncTimer = null, syncAgain = false;
  function scheduleSync(ms = 2500) { clearTimeout(syncTimer); syncTimer = setTimeout(sync, ms); }
  async function sync() {
    if (S.syncing) { syncAgain = true; return; }
    if (!configured || !online() || !token()) { countPending(); return; }
    S.syncing = true; S.error = ""; emit();
    try {
      await runCalQueue();
      const files = await listAppData();
      const dataId = files.get(DATA_FILE);
      let remote = { docs: {} };
      if (dataId) { try { remote = await (await api("https://www.googleapis.com/drive/v3/files/" + dataId + "?alt=media")).json(); } catch (e) { if (e.code !== "not_found") throw e; } }
      const merged = { ...(remote.docs || {}) };
      const local = await allDocs();
      let pushRemote = !dataId, changedLocal = false;
      for (const d of local) {
        const r = merged[d.id];
        if (!r || d.updated > r.updated) { merged[d.id] = { body: d.body, updated: d.updated, deleted: !!d.deleted }; pushRemote = true; }
      }
      const localById = new Map(local.map((d) => [d.id, d]));
      for (const [id, r] of Object.entries(merged)) {
        const l = localById.get(id);
        if (!l || r.updated > l.updated) { await putDoc({ id, body: r.body || null, updated: r.updated, deleted: !!r.deleted, dirty: false }); changedLocal = true; }
      }
      // Fotos: enviar as novas, descarregar as que faltam neste telemóvel
      const imgs = await allImageMeta();
      const have = new Set(imgs.map((i) => i.id));
      for (const i of imgs) {
        if (i.synced) continue;
        if (!files.has("img-" + i.id)) {
          const rec = await getImage(i.id); if (!rec) continue;
          await uploadMultipart({ name: "img-" + i.id, parents: ["appDataFolder"] }, rec.blob);
        }
        const rec = await getImage(i.id); if (rec) await putImage({ ...rec, synced: true });
      }
      const wanted = new Set();
      Object.values(merged).forEach((r) => { if (!r.deleted && r.body?.kind === "entry") (r.body.images || []).forEach((x) => { if (typeof x === "string" && !x.startsWith("data:")) wanted.add(x); }); });
      for (const id of wanted) {
        if (have.has(id) || !files.has("img-" + id)) continue;
        const blob = await (await api("https://www.googleapis.com/drive/v3/files/" + files.get("img-" + id) + "?alt=media")).blob();
        await putImage({ id, blob, synced: true }); changedLocal = true;
      }
      if (pushRemote) {
        const blob = new Blob([JSON.stringify({ app: "worknotes", version: 1, savedAt: Date.now(), docs: merged })], { type: "application/json" });
        if (dataId) await api("https://www.googleapis.com/upload/drive/v3/files/" + dataId + "?uploadType=media", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: blob });
        else await uploadMultipart({ name: DATA_FILE, parents: ["appDataFolder"] }, blob);
      }
      // Só fica "enviado" o que não mudou entretanto
      for (const d of await allDocs()) {
        const m = merged[d.id];
        if (d.dirty && m && m.updated === d.updated) await putDoc({ ...d, dirty: false });
      }
      S.lastSync = Date.now(); ls.set("wn-last-sync", S.lastSync);
      if (changedLocal) notifySubs();
    } catch (e) {
      S.error = e?.code === "needs_reauth" || e?.code === "approval_required" ? "" : "A sincronização falhou" + (e?.status ? " (erro " + e.status + (e.reason ? " " + e.reason : "") + ")" : "") + "; nova tentativa em breve.";
      if (e?.code !== "needs_reauth" && e?.code !== "approval_required") scheduleSync(60000);
    } finally {
      S.syncing = false;
      await countPending();
      if (syncAgain) { syncAgain = false; scheduleSync(500); }
    }
  }
  window.addEventListener("online", () => { emit(); if (profile() && !token()) S.needsLogin = true; scheduleSync(800); calRefreshAll(); });
  window.addEventListener("offline", emit);
  document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") scheduleSync(800); });
  setInterval(() => scheduleSync(0), 120000);

  // ---------- db (mesma interface que o claude.ai) ----------
  const subs = new Set();
  let notifyT = null;
  function notifySubs() { clearTimeout(notifyT); notifyT = setTimeout(async () => { const s = await snapshot(); subs.forEach((f) => { try { f(s); } catch {} }); }, 30); }
  async function snapshot() {
    const docs = (await allDocs()).filter((d) => !d.deleted && d.body).map((d) => ({ id: d.id, exists: true, data: () => d.body }));
    return { docs, size: docs.length, empty: !docs.length, fromCache: true, hasPendingWrites: false };
  }
  async function writeDoc(id, body) {
    await putDoc({ id, body, updated: Date.now(), deleted: !body, dirty: true });
    notifySubs(); countPending(); scheduleSync();
  }
  const dbApi = {
    collection() {
      return {
        doc(id) { return { set: (body) => writeDoc(id, JSON.parse(JSON.stringify(body))), delete: () => writeDoc(id, null), update: async (patch) => { const d = (await allDocs()).find((x) => x.id === id); return writeDoc(id, { ...(d?.body || {}), ...patch }); } }; },
        onSnapshot(next) { subs.add(next); snapshot().then((s) => { if (subs.has(next)) next(s); }); return () => subs.delete(next); }
      };
    }
  };

  // ---------- Fotos ----------
  const urls = new Map();
  const assetsApi = {
    async upload(blob) {
      const id = rnd(16);
      await putImage({ id, blob, synced: false });
      countPending(); scheduleSync();
      return { id, url: "_blob/" + id, sizeBytes: blob.size, contentType: blob.type };
    },
    async delete(id) { await delImage(id).catch(() => {}); const u = urls.get(id); if (u) { URL.revokeObjectURL(u); urls.delete(id); } },
    async list() { return { assets: (await allImageMeta()).map((i) => ({ id: i.id })), usage: {} }; }
  };

  // ---------- Google Calendar ----------
  const CALAPI = "https://www.googleapis.com/calendar/v3/calendars/primary/events";
  const toRFC = (s) => { const d = new Date(s); return isNaN(d) ? s : d.toISOString(); };
  const watchers = new Set();
  const cacheKey = (i) => "cal:" + i.startTime + "|" + i.endTime;
  function evBody(i, patch) {
    const b = {};
    const N = patch ? null : undefined;
    ["summary", "location", "description"].forEach((k) => { if (k in i) b[k] = i[k]; });
    if (i.startTime) {
      if (i.allDay) { b.start = { date: i.startTime.slice(0, 10), dateTime: N, timeZone: N }; b.end = { date: (i.endTime || i.startTime).slice(0, 10), dateTime: N, timeZone: N }; }
      else { const tz = i.timeZone || TZ; b.start = { dateTime: i.startTime, timeZone: tz, date: N }; b.end = { dateTime: i.endTime || i.startTime, timeZone: tz, date: N }; }
    }
    if (i.useDefaultReminders === true) b.reminders = { useDefault: true };
    else if (Array.isArray(i.overrideReminders)) b.reminders = { useDefault: false, overrides: i.overrideReminders };
    else if (i.useDefaultReminders === false) b.reminders = { useDefault: false, overrides: [] };
    return b;
  }
  // Evento "provisório" para mostrar já o que foi criado sem internet
  function fakeEvent(id, i, base) {
    const e = { ...(base || {}), id, status: "confirmed", summary: i.summary ?? base?.summary ?? "", location: i.location ?? base?.location ?? "", description: i.description ?? base?.description ?? "", htmlLink: "" };
    if (i.startTime) {
      if (i.allDay) { e.start = { date: i.startTime.slice(0, 10) }; e.end = { date: (i.endTime || i.startTime).slice(0, 10) }; }
      else { e.start = { dateTime: toRFC(i.startTime) }; e.end = { dateTime: toRFC(i.endTime || i.startTime) }; }
    }
    return e;
  }
  async function overlay(events) {
    const q = (await kvGet("calq")) || [];
    let out = [...events];
    for (const op of q) {
      if (op.tool === "create_event") out.push(fakeEvent(op.tmpId, op.input));
      else if (op.tool === "update_event") out = out.map((e) => e.id === op.input.eventId ? fakeEvent(e.id, op.input, e) : e);
      else if (op.tool === "delete_event") out = out.filter((e) => e.id !== op.input.eventId);
    }
    return out;
  }
  async function fetchList(i) {
    const q = new URLSearchParams({ timeMin: toRFC(i.startTime), timeMax: toRFC(i.endTime), singleEvents: "true", orderBy: "startTime", maxResults: String(Math.min(i.pageSize || 250, 2500)) });
    const j = await (await api(CALAPI + "?" + q)).json();
    const events = (j.items || []).map((e) => ({ id: e.id, status: e.status, htmlLink: e.htmlLink, summary: e.summary, location: e.location, description: e.description, start: e.start, end: e.end }));
    const rec = { events, storedAt: Date.now() };
    await kvSet(cacheKey(i), rec);
    return rec;
  }
  async function deliver(w, rec) { w.handler({ type: "data", result: { payload: { events: await overlay(rec.events) }, cache: { storedAt: rec.storedAt } } }); }
  async function refreshWatcher(w) {
    try { const rec = await fetchList(w.input); if (watchers.has(w)) await deliver(w, rec); }
    catch (e) { if (watchers.has(w)) w.handler({ type: "error", error: { code: e?.code || "unavailable" } }); }
  }
  function calRefreshAll() { watchers.forEach((w) => refreshWatcher(w)); }
  async function redeliverAll() { for (const w of watchers) { const rec = await kvGet(cacheKey(w.input)); if (rec) deliver(w, rec); } }
  async function runCalQueue() {
    let q = (await kvGet("calq")) || [];
    if (!q.length) return;
    while (q.length) {
      const op = q[0];
      try { await calWrite(op.tool, op.input); }
      catch (e) { if (e?.code === "tool_error" || e?.code === "not_found") { /* recusado pela Google: descartar */ } else throw e; }
      q = ((await kvGet("calq")) || []).filter((x) => x.qid !== op.qid);
      await kvSet("calq", q);
    }
    calRefreshAll();
  }
  async function calWrite(tool, i) {
    if (tool === "create_event") return (await api(CALAPI + "?sendUpdates=none", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(evBody(i)) })).json();
    if (tool === "update_event") return (await api(CALAPI + "/" + encodeURIComponent(i.eventId) + "?sendUpdates=none", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(evBody(i, true)) })).json();
    if (tool === "delete_event") { await api(CALAPI + "/" + encodeURIComponent(i.eventId) + "?sendUpdates=none", { method: "DELETE" }); return {}; }
  }
  async function queueCal(tool, input) {
    let q = (await kvGet("calq")) || [];
    const id = input.eventId || "";
    if (id.startsWith("tmp-")) {
      // alterar ou apagar um evento que ainda nem chegou ao Google: mexe só na fila
      if (tool === "delete_event") q = q.filter((x) => x.tmpId !== id);
      else q = q.map((x) => x.tmpId === id ? { ...x, input: { ...x.input, ...input, eventId: undefined } } : x);
    } else {
      q.push({ qid: rnd(6), tool, input, tmpId: tool === "create_event" ? "tmp-" + rnd(6) : undefined });
    }
    await kvSet("calq", q); countPending(); redeliverAll();
    return { payload: { queued: true } };
  }

  // ---------- Cópias visíveis no Drive (pasta "Work Notes – cópias") ----------
  async function driveTool(tool, i) {
    if (tool === "create_file") {
      if (i.contentMimeType === "application/vnd.google-apps.folder") {
        const r = await api("https://www.googleapis.com/drive/v3/files?fields=id", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: i.title, mimeType: "application/vnd.google-apps.folder" }) });
        return { payload: { id: (await r.json()).id } };
      }
      const meta = { name: i.title, mimeType: i.contentMimeType || "application/json" };
      if (i.parentId) meta.parents = [i.parentId];
      return { payload: { id: await uploadMultipart(meta, new Blob([i.textContent || ""], { type: meta.mimeType })) } };
    }
    if (tool === "trash_file") { await api("https://www.googleapis.com/drive/v3/files/" + encodeURIComponent(i.fileId), { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ trashed: true }) }); return { payload: {} }; }
    throw { code: "tool_error" };
  }

  const mcpApi = {
    async callTool(server, tool, input = {}, opts = {}) {
      if (server === "Google Drive") return driveTool(tool, input);
      if (tool === "list_events") {
        if (online() && token()) { const rec = await fetchList(input); watchers.forEach((w) => { if (cacheKey(w.input) === cacheKey(input)) deliver(w, rec); }); return { payload: { events: await overlay(rec.events) } }; }
        const rec = await kvGet(cacheKey(input));
        if (rec) return { payload: { events: await overlay(rec.events) } };
        throw { code: online() ? (profile() ? "needs_reauth" : "approval_required") : "offline" };
      }
      if (!online() || !token()) {
        if (!profile() && !token()) throw { code: "approval_required" };
        return queueCal(tool, input);
      }
      if ((input.eventId || "").startsWith("tmp-")) return queueCal(tool, input);
      try { const r = await calWrite(tool, input); calRefreshAll(); return { payload: r }; }
      catch (e) { if (e?.code === "offline") return queueCal(tool, input); throw e; }
    },
    watchTool(server, tool, input, handler, opts = {}) {
      const w = { input, handler };
      watchers.add(w);
      (async () => {
        const rec = await kvGet(cacheKey(input));
        if (rec && watchers.has(w)) await deliver(w, rec);
        if (online() && token()) refreshWatcher(w);
        else if (!rec) handler({ type: "error", error: { code: !online() ? "offline" : profile() ? "needs_reauth" : "approval_required" } });
      })();
      const iv = opts.refetchInterval ? setInterval(() => { if (online() && token()) refreshWatcher(w); }, opts.refetchInterval) : null;
      return () => { watchers.delete(w); if (iv) clearInterval(iv); };
    }
  };

  // ---------- Outras peças ----------
  const userApi = {
    id: async () => "me",
    me: async () => { const p = profile(); return { id: "me", name: p?.name || "", email: p?.email || "" }; },
    profiles: async () => ({}), isOwner: () => true, canEdit: () => true, can: () => true
  };
  const downloadsApi = {
    async save({ filename, data }) {
      const url = URL.createObjectURL(data instanceof Blob ? data : new Blob([data]));
      const a = document.createElement("a"); a.href = url; a.download = filename; document.body.append(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 30000);
    }
  };
  const caps = { db: dbApi, assets: assetsApi, mcp: mcpApi, user: userApi, downloads: downloadsApi };
  window.claude = { use: async (name) => caps[name] || null };
  window.WN = { state: () => ({ ...S, online: online(), connected: !!token(), account: profile() }), connect, disconnect, sync: () => scheduleSync(0) };

  // Imagens servidas a partir do telemóvel (o service worker trata de "_blob/<id>"; isto é a rede de segurança)
  window.WN.imgURL = (id) => urls.get(id) || "_blob/" + id;
  window.WN.loadImg = async (img, id) => {
    if (urls.has(id)) { img.src = urls.get(id); return; }
    const rec = await getImage(id).catch(() => null);
    if (rec?.blob) { const u = URL.createObjectURL(rec.blob); urls.set(id, u); img.src = u; }
  };
  document.addEventListener("error", (ev) => {
    const el = ev.target;
    if (el?.tagName === "IMG" && !el.dataset.wnTried) { const m = /_blob\/([0-9a-f]+)/.exec(el.getAttribute("src") || ""); if (m) { el.dataset.wnTried = "1"; window.WN.loadImg(el, m[1]); } }
  }, true);

  countPending();
  if (token()) scheduleSync(1500);
})();
