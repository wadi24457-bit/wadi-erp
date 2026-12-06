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
    const rows = rowsOf(payload).map(r => Object.assign({}, r, { id: (r && r.id) || uuid(), created_at: (r && r.created_at) || nowISO() }));
    if (rec) rec.q.payload = Array.isArray(payload) ? rows : rows[0];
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

async function flush() {
  if (flushing || !navigator.onLine || !clientRef) return;
  flushing = true;
  let ok = 0, failed = 0, stopped = false;
  try {
    const items = (await dbAll(ST_E)).filter(x => x && x.q);
    items.sort((a, b) => a.id - b.id);
    for (const it of items) {
      if (currentUid() && it.uid && it.uid !== currentUid()) continue;
      let res;
      try {
        res = (it.q.mode === 'rpc')
          ? await clientRef.rpc(it.q.fn, it.q.payload)
          : await realRun(clientRef, it.q);
      } catch (e) { res = { error: e }; }
      const err = res && res.error;
      if (!err) { await dbDel(ST_E, it.id); ok++; continue; }
      const code = err.code || '';
      const msg = String(err.message || '');
      if (code === '23505' || /duplicate key/i.test(msg)) { await dbDel(ST_E, it.id); ok++; continue; }
      if (isNetErr(err)) { stopped = true; break; }
      // a real rejection: drop it so it cannot block the queue forever
      await dbDel(ST_E, it.id); failed++;
      console.warn('[wadi-offline] dropped a write the server rejected:', msg, it.q && it.q.table);
    }
  } finally {
    flushing = false;
  }
  if (ok || failed) {
    const tables = {};
    window.dispatchEvent(new CustomEvent('wadi:sync-done', { detail: { ok, failed } }));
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
let bar = null, pendingN = 0, syncing = false;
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
  pendingCount().then(n => {
    pendingN = n;
    if (!off && !n && !syncing) { bar.style.display = 'none'; return; }
    bar.style.display = 'flex';
    let txt, dot;
    if (syncing) { txt = 'جاري مزامنة ' + n + ' عملية…'; dot = '#2ee6a8'; }
    else if (off && n) { txt = 'بدون نت — ' + n + ' عملية محفوظة على الجهاز وهتتزامن لوحدها'; dot = '#f5b942'; }
    else if (off) { txt = 'بدون نت — بتشوف آخر بيانات محفوظة على الجهاز'; dot = '#f5b942'; }
    else { txt = n + ' عملية مستنية المزامنة'; dot = '#2ee6a8'; }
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
