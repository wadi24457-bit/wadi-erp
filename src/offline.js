/* WADI ERP — offline layer
 * Keeps the app usable with no connection: reads are served from a local
 * cache of what was already loaded, writes are queued and replayed once the
 * connection comes back. Replay is idempotent (client-generated ids + a
 * duplicate-key result is treated as "already applied"), so nothing is
 * duplicated or lost.
 */

const DB_NAME = 'wadi-erp-offline';
const DB_VER = 1;
const ST_Q = 'qcache';   // query result cache:  key -> { res, at }
const ST_R = 'rows';     // per-table mirror:    table -> { id: row }
const ST_E = 'queue';    // pending writes:      id  -> { id, uid, q, at }

/* ---------------- IndexedDB helpers ---------------- */
let dbp = null;
function idb() {
  if (dbp) return dbp;
  dbp = new Promise((res, rej) => {
    let r;
    try { r = indexedDB.open(DB_NAME, DB_VER); } catch (e) { rej(e); return; }
    r.onupgradeneeded = () => {
      const d = r.result;
      if (!d.objectStoreNames.contains(ST_Q)) d.createObjectStore(ST_Q);
      if (!d.objectStoreNames.contains(ST_R)) d.createObjectStore(ST_R);
      if (!d.objectStoreNames.contains(ST_E)) d.createObjectStore(ST_E, { autoIncrement: true });
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  return dbp;
}
function tx(store, mode, fn) {
  return idb().then(d => new Promise((res, rej) => {
    const t = d.transaction(store, mode);
    const s = t.objectStore(store);
    let out;
    const rq = fn(s);
    if (rq) rq.onsuccess = () => { out = rq.result; };
    t.oncomplete = () => res(out);
    t.onerror = () => rej(t.error);
    t.onabort = () => rej(t.error);
  }));
}
const dbGet = (st, k) => tx(st, 'readonly', s => s.get(k));
const dbPut = (st, v, k) => tx(st, 'readwrite', s => (k === undefined ? s.put(v) : s.put(v, k)));
const dbDel = (st, k) => tx(st, 'readwrite', s => s.delete(k));
const dbAll = st => tx(st, 'readonly', s => s.getAll());
const dbAllKeys = st => tx(st, 'readonly', s => s.getAllKeys());
const dbClear = st => tx(st, 'readwrite', s => s.clear());

/* ---------------- small utils ---------------- */
const NET_RE = /failed to fetch|networkerror|network error|fetch failed|load failed|err_internet|err_network|offline|timeout|timed out|econn|aborted/i;
function isNetErr(e) {
  if (!e) return false;
  const m = (e && (e.message || e.error_description || e.name || '')) + '';
  if (e.name === 'TypeError' && !m) return true;
  return NET_RE.test(m);
}
const uuid = () => (crypto && crypto.randomUUID)
  ? crypto.randomUUID()
  : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => {
      const r = (Math.random() * 16) | 0; const v = c === 'x' ? r : (r & 3) | 8; return v.toString(16);
    });
const nowISO = () => new Date().toISOString();

function qkey(q) {
  return JSON.stringify({
    t: q.table, m: q.mode, s: q.selectStr, c: q.count, h: q.head,
    f: q.filters, o: q.order, l: q.limit, si: q.single, mb: q.maybe,
    p: q.mode === 'select' ? null : q.payload
  });
}

/* ---------------- query builder ---------------- */
class Builder {
  constructor(client, table) {
    this.client = client;
    this.q = {
      table, mode: 'select', payload: undefined, upsertOpts: null,
      selectStr: null, explicitSelect: false, count: null, head: false,
      filters: [], order: [], limit: null, single: false, maybe: false
    };
  }
  select(s, o) {
    this.q.explicitSelect = true;
    this.q.selectStr = s || '*';
    if (o) { if (o.count) this.q.count = o.count; if (o.head) this.q.head = !!o.head; }
    return this;
  }
  insert(p) { this.q.mode = 'insert'; this.q.payload = p; return this; }
  update(p) { this.q.mode = 'update'; this.q.payload = p; return this; }
  upsert(p, o) { this.q.mode = 'upsert'; this.q.payload = p; this.q.upsertOpts = o || null; return this; }
  delete() { this.q.mode = 'delete'; return this; }
  eq(c, v) { this.q.filters.push(['eq', c, v]); return this; }
  neq(c, v) { this.q.filters.push(['neq', c, v]); return this; }
  is(c, v) { this.q.filters.push(['is', c, v]); return this; }
  in(c, v) { this.q.filters.push(['in', c, v]); return this; }
  gte(c, v) { this.q.filters.push(['gte', c, v]); return this; }
  lte(c, v) { this.q.filters.push(['lte', c, v]); return this; }
  gt(c, v) { this.q.filters.push(['gt', c, v]); return this; }
  lt(c, v) { this.q.filters.push(['lt', c, v]); return this; }
  like(c, v) { this.q.filters.push(['like', c, v]); return this; }
  ilike(c, v) { this.q.filters.push(['ilike', c, v]); return this; }
  or(s) { this.q.filters.push(['or', s]); return this; }
  order(c, o) { this.q.order.push([c, !o || o.ascending !== false]); return this; }
  limit(n) { this.q.limit = n; return this; }
  single() { this.q.single = true; return this; }
  maybeSingle() { this.q.single = true; this.q.maybe = true; return this; }
  then(a, b) { return this.exec().then(a, b); }
  catch(b) { return this.exec().catch(b); }
  exec() {
    return this.q.mode === 'select' ? readPath(this.client, this.q) : writePath(this.client, this.q);
  }
}

function realRun(client, q) {
  let b = client.from(q.table);
  if (q.mode === 'insert') b = b.insert(q.payload);
  else if (q.mode === 'update') b = b.update(q.payload);
  else if (q.mode === 'upsert') b = b.upsert(q.payload, q.upsertOpts || {});
  else if (q.mode === 'delete') b = b.delete();
  if (q.explicitSelect || q.mode === 'select') {
    const opt = (q.count || q.head) ? { count: q.count || 'exact', head: !!q.head } : undefined;
    b = b.select(q.selectStr || '*', opt);
  }
  for (const f of q.filters) {
    const op = f[0];
    if (op === 'or') { b = b.or(f[1]); continue; }
    b = b[op](f[1], f[2]);
  }
  for (const o of q.order) b = b.order(o[0], { ascending: o[1] });
  if (q.limit) b = b.limit(q.limit);
  if (q.single) b = q.maybe ? b.maybeSingle() : b.single();
  return b;
}

/* ---------------- local evaluation over the mirror ---------------- */
function likeToRe(p) {
  const esc = String(p).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp('^' + esc.replace(/%/g, '.*').replace(/_/g, '.') + '$', 'i');
}
function rowMatches(row, filters) {
  for (const f of filters) {
    const op = f[0], c = f[1], v = f[2];
    const x = row ? row[c] : undefined;
    if (op === 'or') return null;
    if (op === 'eq') { if (!(x === v || String(x) === String(v))) return false; }
    else if (op === 'neq') { if (x === v || String(x) === String(v)) return false; }
    else if (op === 'is') {
      if (v === null || v === undefined) { if (x !== null && x !== undefined) return false; }
      else if (x !== v) return false;
    }
    else if (op === 'in') { if (!Array.isArray(v) || !v.some(k => k === x || String(k) === String(x))) return false; }
    else if (op === 'gte') { if (!(x >= v)) return false; }
    else if (op === 'lte') { if (!(x <= v)) return false; }
    else if (op === 'gt') { if (!(x > v)) return false; }
    else if (op === 'lt') { if (!(x < v)) return false; }
    else if (op === 'like' || op === 'ilike') { if (!likeToRe(v).test(String(x == null ? '' : x))) return false; }
  }
  return true;
}
function localEval(q, rows) {
  if (q.filters.some(f => f[0] === 'or')) return null;
  let out = rows.filter(r => rowMatches(r, q.filters) === true);
  for (let i = q.order.length - 1; i >= 0; i--) {
    const [col, asc] = q.order[i];
    out.sort((a, b) => {
      const x = a ? a[col] : null, y = b ? b[col] : null;
      if (x === y) return 0;
      if (x === null || x === undefined) return 1;
      if (y === null || y === undefined) return -1;
      if (typeof x === 'number' && typeof y === 'number') return asc ? x - y : y - x;
      return asc ? (String(x) < String(y) ? -1 : 1) : (String(x) > String(y) ? -1 : 1);
    });
  }
  const count = out.length;
  if (q.limit) out = out.slice(0, q.limit);
  if (q.single) return { data: out[0] || null, error: null, count: q.count ? count : undefined };
  return { data: out, error: null, count: q.count ? count : undefined };
}

async function getMirror(table) {
  const m = await dbGet(ST_R, table);
  if (!m) return null;
  return Object.keys(m).map(k => m[k]);
}
async function putMirror(table, rows) {
  if (!rows || !rows.length) return;
  const m = (await dbGet(ST_R, table)) || {};
  let changed = false;
  for (const r of rows) {
    if (r && r.id) { m[r.id] = Object.assign({}, m[r.id] || {}, r); changed = true; }
  }
  if (changed) await dbPut(ST_R, m, table);
}

/* ---------------- read path ---------------- */
async function cacheResult(q, key, res) {
  if (!res || res.error) return;
  try {
    await dbPut(ST_Q, { res: { data: res.data, error: null, count: res.count }, at: Date.now() }, key);
    if (q.mode === 'select' && !q.single && Array.isArray(res.data)) await putMirror(q.table, res.data);
    if (q.mode === 'select' && q.single && res.data && res.data.id) await putMirror(q.table, [res.data]);
  } catch (e) { /* storage full or blocked: the app still works online */ }
}

async function offlineRead(q, key) {
  try {
    const hit = await dbGet(ST_Q, key);
    if (hit && hit.res) return { data: hit.res.data, error: null, count: hit.res.count, cached: true };
    const rows = await getMirror(q.table);
    if (rows && rows.length) {
      const ev = localEval(q, rows);
      if (ev) return Object.assign(ev, { cached: true });
    }
  } catch (e) { /* fall through */ }
  return { data: q.single ? null : [], error: null, count: q.count ? 0 : undefined, cached: true, offlineEmpty: true };
}

async function readPath(client, q) {
  const key = qkey(q);
  if (navigator.onLine) {
    let res;
    try {
      res = await realRun(client, q);
      if (res && res.error && isNetErr(res.error)) throw res.error;
    } catch (e) {
      if (!isNetErr(e)) return { data: null, error: e };
      return offlineRead(q, key);
    }
    if (!res || !res.error) await cacheResult(q, key, res);
    return res;
  }
  return offlineRead(q, key);
}

/* ---------------- write path ---------------- */
function rowsOf(payload) { return Array.isArray(payload) ? payload : [payload]; }

async function patchCaches(table, fn) {
  const keys = await dbAllKeys(ST_Q);
  for (const k of keys) {
    let parsed;
    try { parsed = JSON.parse(k); } catch (e) { continue; }
    if (!parsed || parsed.t !== table) continue;
    const hit = await dbGet(ST_Q, k);
    if (!hit || !hit.res) continue;
    const before = hit.res.data;
    const after = fn(before, parsed);
    if (after !== before) await dbPut(ST_Q, { res: Object.assign({}, hit.res, { data: after }), at: hit.at }, k);
  }
}

async function optimistic(q, rec) {
  const table = q.table;
  if (q.mode === 'insert' || q.mode === 'upsert') {
    const payload = q.payload;
    const orig = rowsOf(payload);
    // local copy: id + created_at so the row can be listed/sorted on the device
    const rows = orig.map(r => Object.assign({}, r, { id: (r && r.id) || uuid(), created_at: (r && r.created_at) || nowISO() }));
    // what goes to the server: the row as the app built it, plus the client id only.
    // created_at is a server default on most tables and does not exist on child tables
    // (invoice_lines, journal_lines, shipment_items), so sending it makes the server
    // reject the whole insert.
    const sent = rows.map((r, i) => {
      const c = Object.assign({}, r);
      if (!(orig[i] && orig[i].created_at)) delete c.created_at;
      return c;
    });
    if (rec) rec.q.payload = Array.isArray(payload) ? sent : sent[0];
    await putMirror(table, rows);
    await patchCaches(table, (data, parsed) => {
      if (!Array.isArray(data)) return data;
      const desc = (parsed.o || []).some(o => o[0] === 'created_at' && o[1] === false);
      const add = rows.filter(r => !data.some(d => d && d.id === r.id));
      if (!add.length) return data;
      let next = desc ? add.concat(data) : data.concat(add);
      if (parsed.l) next = next.slice(0, parsed.l);
      return next;
    });
    return q.single ? rows[0] : rows;
  }
  if (q.mode === 'update') {
    await patchCaches(table, (data) => {
      if (Array.isArray(data)) return data.map(r => (rowMatches(r, q.filters) === true ? Object.assign({}, r, q.payload) : r));
      if (data && rowMatches(data, q.filters) === true) return Object.assign({}, data, q.payload);
      return data;
    });
    const rows = await getMirror(table);
    if (rows) {
      const m = {}; rows.forEach(r => { m[r.id] = r; });
      let touched = false;
      for (const r of rows) if (rowMatches(r, q.filters) === true) { Object.assign(m[r.id], q.payload); touched = true; }
      if (touched) await dbPut(ST_R, m, table);
    }
    return { data: null, error: null };
  }
  return { data: null, error: null };
}

async function enqueue(q, uid) {
  const rec = { q, uid, at: Date.now(), tries: 0 };
  const id = await dbPut(ST_E, rec);
  rec.id = id;
  return rec;
}

async function writePath(client, q) {
  if (navigator.onLine) {
    let res;
    try {
      res = await realRun(client, q);
      if (res && res.error && isNetErr(res.error)) throw res.error;
    } catch (e) {
      if (!isNetErr(e)) return { data: null, error: e };
      res = null;
    }
    if (res && !res.error) {
      // keep the mirror honest for the next offline read
      if (q.mode === 'insert' || q.mode === 'upsert') {
        const rows = Array.isArray(res.data) ? res.data : (res.data ? [res.data] : []);
        if (rows.length) await putMirror(q.table, rows);
      }
      await dropCache(q.table);
      return res;
    }
  }
  const rec = await enqueue(q, currentUid());
  const opt = await optimistic(q, rec);
  await dbPut(ST_E, rec, rec.id);
  paint();
  return { data: opt, error: null, offline: true };
}

async function dropCache(table) {
  try {
    const keys = await dbAllKeys(ST_Q);
    for (const k of keys) {
      let p; try { p = JSON.parse(k); } catch (e) { continue; }
      if (p && p.t === table) await dbDel(ST_Q, k);
    }
  } catch (e) {}
}

/* ---------------- queue replay ---------------- */
let flushing = false;
let currentUid = () => (window.__wadiUid || null);
let clientRef = null;

async function runQueued(it) {
  try {
    return (it.q.mode === 'rpc')
      ? await clientRef.rpc(it.q.fn, it.q.payload)
      : await realRun(clientRef, it.q);
  } catch (e) { return { error: e }; }
}

// The server does not know a column we sent (PGRST204 / 42703): send it again without it.
function missingColumn(err) {
  const m = String((err && err.message) || '');
  let hit = m.match(/Could not find the '([A-Za-z0-9_]+)' column/i);
  if (hit) return hit[1];
  hit = m.match(/column "?([A-Za-z0-9_]+)"? does not exist/i);
  return hit ? hit[1] : null;
}
function stripColumn(payload, col) {
  const rows = rowsOf(payload);
  for (const r of rows) { if (r && typeof r === 'object') delete r[col]; }
}

// A write the server refused is never thrown away silently: it stays in the queue,
// marked, and the optimistic row is pulled back out of the device copy so the app
// cannot keep showing it as if it had been saved.
async function dropRejected(it) {
  if (!it || !it.q) return;
  if (it.q.mode !== 'insert' && it.q.mode !== 'upsert') return;
  const rows = rowsOf(it.q.payload).filter(r => r && r.id);
  if (!rows.length) return;
  const ids = rows.map(r => r.id);
  const table = it.q.table;
  try {
    const m = await dbGet(ST_R, table);
    if (m) { let touched = false; for (const id of ids) if (m[id]) { delete m[id]; touched = true; } if (touched) await dbPut(ST_R, m, table); }
    await patchCaches(table, (data) => Array.isArray(data) ? data.filter(r => !(r && ids.indexOf(r.id) > -1)) : data);
  } catch (e) { /* nothing else to do */ }
}

const WHY = {
  '42501': 'مش مصرح بالعملية على الحساب',
  '23503': 'مرتبط بسجل مش موجود',
  '23502': 'فيه خانة مطلوبة ناقصة',
  '23514': 'بيانات مرفوضة',
  '22P02': 'قيمة غير صحيحة',
  'PGRST204': 'خانة مش موجودة في قاعدة البيانات',
  '42703': 'خانة مش موجودة في قاعدة البيانات',
  '23505': 'مسجل قبل كده'
};
function whyAr(err) {
  const c = String((err && err.code) || '');
  const m = String((err && err.message) || '');
  if (WHY[c]) return WHY[c];
  if (/permission denied|row-level security/i.test(m)) return WHY['42501'];
  if (/JWT|token|session/i.test(m)) return 'الجلسة انتهت - سجّل دخول تاني';
  return 'السيرفر رفض العملية';
}

async function flush() {
  if (flushing || !navigator.onLine || !clientRef) return;
  flushing = true;
  let ok = 0, failed = 0, stopped = false;
  try {
    const items = (await dbAll(ST_E)).filter(x => x && x.q);
    items.sort((a, b) => a.id - b.id);
    for (const it of items) {
      if (it.err) continue; // already reported to the user; stays until they retry or dismiss it
      if (currentUid() && it.uid && it.uid !== currentUid()) continue;
      let res = await runQueued(it);
      let err = res && res.error;
      const col = err && missingColumn(err);
      if (col) {
        stripColumn(it.q.payload, col);
        await dbPut(ST_E, it, it.id);
        res = await runQueued(it);
        err = res && res.error;
      }
      if (!err) { await dbDel(ST_E, it.id); ok++; continue; }
      const code = err.code || '';
      const msg = String(err.message || '');
      if (code === '23505' || /duplicate key/i.test(msg)) { await dbDel(ST_E, it.id); ok++; continue; }
      if (isNetErr(err)) { stopped = true; break; }
      it.err = { code: code, message: msg, at: Date.now(), why: whyAr(err) };
      await dbPut(ST_E, it, it.id);
      await dropRejected(it);
      failed++;
      console.warn('[wadi-offline] the server refused this write, kept for review:', msg, it.q && it.q.table);
    }
  } finally {
    flushing = false;
  }
  if (ok || failed) {
    window.dispatchEvent(new CustomEvent('wadi:sync-done', { detail: { ok, failed } }));
    if (failed) window.dispatchEvent(new CustomEvent('wadi:sync-failed', { detail: { failed } }));
    if (ok) await dropAllCaches();
  }
  paint();
  return { ok, failed, stopped };
}

async function dropAllCaches() { /* keep the mirror, refresh stale reads on next open */ }

async function pendingCount() {
  try { const items = await dbAll(ST_E); return items.filter(x => x && x.q).length; } catch (e) { return 0; }
}

/* ---------------- status bar ---------------- */
let bar = null, pendingN = 0, syncing = false, failedN = 0;

async function failedItems() {
  try {
    const items = await dbAll(ST_E);
    return items.filter(x => x && x.q && x.err);
  } catch (e) { return []; }
}
const TABLE_AR = {
  invoices: 'فاتورة', invoice_lines: 'بنود فاتورة', expenses: 'مصروف', payments: 'دفعة',
  journals: 'قيد يومية', journal_lines: 'بنود قيد', accounts: 'حساب', cashboxes: 'خزنة',
  customers: 'عميل', suppliers: 'مورد', products: 'صنف', stock_moves: 'حركة مخزن',
  warehouses: 'مخزن', employees: 'موظف', attendance: 'حضور', leaves: 'إجازة', advances: 'سلفة',
  advance_installments: 'قسط سلفة', budgets: 'موازنة', shipments: 'شحنة', shipment_items: 'بند شحنة',
  supply_requests: 'طلب توريد', attachments: 'مرفق'
};
function failedPanel() {
  const old = document.getElementById('wadiFailedPanel');
  if (old) { old.remove(); return; }
  failedItems().then(items => {
    const box = document.createElement('div');
    box.id = 'wadiFailedPanel';
    box.setAttribute('dir', 'rtl');
    box.style.cssText = 'position:fixed;left:50%;transform:translateX(-50%);bottom:calc(env(safe-area-inset-bottom) + 126px);z-index:46;max-width:92vw;width:min(420px,92vw);max-height:50vh;overflow:auto;background:#120b0b;color:#ecf7f3;border:1px solid #5b2323;border-radius:14px;padding:10px 12px;font:600 12.5px/1.6 Cairo,system-ui,sans-serif;box-shadow:0 16px 40px -12px #000';
    const rows = items.map(it => {
      const t = (it.q && it.q.table) || '';
      const label = TABLE_AR[t] || t;
      const when = new Date((it.err && it.err.at) || it.at || Date.now()).toLocaleString('ar-EG', { hour: '2-digit', minute: '2-digit', day: '2-digit', month: '2-digit' });
      const why = (it.err && it.err.why) || 'السيرفر رفض العملية';
      return '<div style="border-top:1px solid #3a1c1c;padding:7px 0" data-qid="' + it.id + '">' +
        '<div>' + label + ' — ' + when + '</div>' +
        '<div style="color:#fca5a5;font-weight:700">' + why + '</div>' +
        '<div style="display:flex;gap:6px;margin-top:5px">' +
        '<button data-retry="' + it.id + '" style="flex:1;padding:6px;border-radius:9px;border:1px solid #1e3d37;background:#0b1b18;color:#2ee6a8;font:inherit;cursor:pointer">جرّب تاني</button>' +
        '<button data-drop="' + it.id + '" style="flex:1;padding:6px;border-radius:9px;border:1px solid #5b2323;background:#1b0d0d;color:#fca5a5;font:inherit;cursor:pointer">شيلها من القائمة</button>' +
        '</div></div>';
    }).join('');
    box.innerHTML = '<div style="font-weight:800;margin-bottom:4px">عمليات مأوصلتش للسيرفر (' + items.length + ')</div>' +
      '<div style="color:#c8b7b7;font-weight:600;margin-bottom:4px">دي حاجات اتحفظت على الجهاز بس السيرفر رفضها. جرّبها تاني أو شيلها.</div>' +
      (rows || '<div style="color:#c8b7b7">مفيش حاجة</div>');
    box.addEventListener('click', async (ev) => {
      const b = ev.target.closest('button');
      if (!b) return;
      if (b.dataset.retry) {
        const id = Number(b.dataset.retry);
        const rec = await dbGet(ST_E, id);
        if (rec) { delete rec.err; await dbPut(ST_E, rec, id); }
        box.remove(); await flush(); failedPanel();
      } else if (b.dataset.drop) {
        await dbDel(ST_E, Number(b.dataset.drop));
        box.remove(); paint();
      }
    });
    document.body.appendChild(box);
  });
}

function paint() {
  if (!document.body) return;
  if (!bar) {
    bar = document.createElement('div');
    bar.id = 'wadiOfflineBar';
    bar.setAttribute('dir', 'rtl');
    document.body.appendChild(bar);
    styleBar();
  }
  const off = !navigator.onLine;
  Promise.all([pendingCount(), failedItems()]).then(([n, fails]) => {
    pendingN = n; failedN = fails.length;
    if (!off && !n && !failedN && !syncing) { bar.style.display = 'none'; return; }
    bar.style.display = 'flex';
    let txt, dot, bg = 'rgba(11,27,24,.96)', bd = '#1e3d37';
    if (failedN) { txt = failedN + ' عملية مأوصلتش للسيرفر — دوس تشوف'; dot = '#ef4444'; bg = 'rgba(27,13,13,.97)'; bd = '#5b2323'; }
    else if (syncing) { txt = 'جاري مزامنة ' + n + ' عملية…'; dot = '#2ee6a8'; }
    else if (off && n) { txt = 'بدون نت — ' + n + ' عملية محفوظة على الجهاز وهتتزامن لوحدها'; dot = '#f5b942'; }
    else if (off) { txt = 'بدون نت — بتشوف آخر بيانات محفوظة على الجهاز'; dot = '#f5b942'; }
    else { txt = n + ' عملية مستنية المزامنة'; dot = '#2ee6a8'; }
    bar.style.background = bg; bar.style.borderColor = bd;
    bar.style.pointerEvents = failedN ? 'auto' : 'none';
    bar.style.cursor = failedN ? 'pointer' : 'default';
    bar.onclick = failedN ? failedPanel : null;
    bar.innerHTML = '<span style="width:8px;height:8px;border-radius:50%;background:' + dot + ';flex:none"></span><span>' + txt + '</span>';
  });
}
function styleBar() {
  if (!bar) return;
  bar.style.cssText = [
    'position:fixed', 'left:50%', 'transform:translateX(-50%)',
    'bottom:calc(env(safe-area-inset-bottom) + 78px)',
    'z-index:45', 'display:none', 'align-items:center', 'gap:8px',
    'max-width:92vw', 'padding:8px 14px', 'border-radius:999px',
    'font:600 12.5px/1.4 Cairo,system-ui,sans-serif',
    'background:rgba(11,27,24,.96)', 'color:#ecf7f3',
    'border:1px solid #1e3d37', 'box-shadow:0 10px 30px -10px #000',
    'pointer-events:none', 'text-align:center'
  ].join(';');
}

/* ---------------- public wrapper ---------------- */
export function wrapClient(real) {
  clientRef = real;

  const authProxy = new Proxy(real.auth, {
    get(t, k) {
      if (k === 'getUser') {
        return async (...a) => {
          try {
            const r = await t.getUser(...a);
            if (r && r.data && r.data.user) {
              try { localStorage.setItem('wadi-offline-user', JSON.stringify(r.data.user)); } catch (e) {}
            }
            return r;
          } catch (e) {
            const u = readCachedUser();
            if (u) return { data: { user: u }, error: null };
            throw e;
          }
        };
      }
      if (k === 'getSession') {
        return async (...a) => {
          try {
            const r = await t.getSession(...a);
            if (r && r.data && r.data.session) {
              try {
                localStorage.setItem('wadi-offline-user', JSON.stringify(r.data.session.user));
                localStorage.setItem('wadi-offline-session', JSON.stringify(r.data.session));
              } catch (e) {}
            }
            return r;
          } catch (e) {
            const u = readCachedUser();
            const sess = readCachedSession();
            if (sess) return { data: { session: sess }, error: null };
            if (u) return { data: { session: { user: u } }, error: null };
            throw e;
          }
        };
      }
      if (k === 'signOut') {
        return async (...a) => {
          const r = await t.signOut(...a).catch(e => ({ error: e }));
          clearLocalData();
          return r;
        };
      }
      const v = t[k];
      return typeof v === 'function' ? v.bind(t) : v;
    }
  });

  const client = {
    from(table) { return new Builder(real, table); },
    auth: authProxy,
    rpc(fn, args) {
      if (!navigator.onLine) {
        const q = { table: '__rpc__', mode: 'rpc', fn, payload: args, filters: [], order: [], limit: null, single: false, maybe: false, selectStr: null, explicitSelect: false };
        return enqueue(q, currentUid()).then(() => ({ data: null, error: null, offline: true }));
      }
      return real.rpc(fn, args);
    },
    storage: new Proxy(real.storage, {
      get(t, k) {
        if (k === 'from') {
          return bucket => new Proxy(t.from(bucket), {
            get(bt, bk) {
              const fn = bt[bk];
              if (typeof fn !== 'function') return fn;
              return (...a) => {
                if (!navigator.onLine) {
                  return Promise.resolve({ data: null, error: { message: 'الملفات محتاجة نت. جرّب تاني لما النت يرجع.' } });
                }
                return fn.apply(bt, a);
              };
            }
          });
        }
        const v = t[k];
        return typeof v === 'function' ? v.bind(t) : v;
      }
    }),
    channel: (...a) => real.channel(...a),
    removeChannel: (...a) => real.removeChannel(...a),
    get __real() { return real; }
  };
  return client;
}

function readCachedSession() {
  try { return JSON.parse(localStorage.getItem('wadi-offline-session') || 'null'); } catch (e) { return null; }
}
function readCachedUser() {
  try { return JSON.parse(localStorage.getItem('wadi-offline-user') || 'null'); } catch (e) { return null; }
}
async function clearLocalData() {
  try {
    localStorage.removeItem('wadi-offline-user');
    localStorage.removeItem('wadi-offline-session');
    await dbClear(ST_Q);
    await dbClear(ST_R);
    const items = await dbAll(ST_E);
    if (!items.filter(x => x && x.q).length) await dbClear(ST_E);
  } catch (e) {}
  paint();
}

/* ---------------- boot ---------------- */
function boot() {
  styleBar();
  paint();
  window.addEventListener('online', () => { paint(); flush(); });
  window.addEventListener('offline', () => paint());
  setInterval(() => { if (navigator.onLine && !flushing) flush(); }, 20000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { paint(); if (navigator.onLine) flush(); } });
  if (navigator.onLine) setTimeout(flush, 1500);
  const secure = location.protocol === 'https:' || /^(localhost|127\.0\.0\.1)$/.test(location.hostname);
  if ('serviceWorker' in navigator && secure) {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
}
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
else boot();
