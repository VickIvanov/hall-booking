/**
 * Single-page HTML UI of the mock CRM. Data comes from GET <basePath>/api/state (polled); all text is escaped
 * client-side. `basePath` ('' or e.g. '/crm', already normalized) prefixes every API call the page makes.
 */
export function renderUi(opts: { basePath?: string } = {}): string {
  // JSON inside <script>: escape '<' so the value can never close the script element.
  const base = JSON.stringify(opts.basePath ?? '').replace(/</g, '\\u003c');
  return `<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Mock CRM</title>
<style>
  :root { --bg:#f6f7f9; --card:#fff; --text:#1d2330; --muted:#6b7280; --line:#e5e7eb; --accent:#2563eb; --ok:#15803d; --bad:#b91c1c; --warn:#b45309; }
  @media (prefers-color-scheme: dark) { :root { --bg:#111318; --card:#1a1d24; --text:#e6e8ec; --muted:#9aa1ad; --line:#2a2f3a; --accent:#6d9bff; --ok:#4ade80; --bad:#f87171; --warn:#fbbf24; } }
  * { box-sizing: border-box; }
  body { margin:0; font:14px/1.45 system-ui,-apple-system,Segoe UI,Roboto,sans-serif; background:var(--bg); color:var(--text); }
  header { padding:16px; border-bottom:1px solid var(--line); background:var(--card); display:flex; gap:12px; align-items:baseline; flex-wrap:wrap; }
  header h1 { font-size:18px; margin:0; }
  main { padding:16px; display:grid; gap:16px; max-width:1200px; margin:0 auto; }
  section { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:14px; overflow-x:auto; }
  h2 { font-size:15px; margin:0 0 10px; }
  table { border-collapse:collapse; width:100%; font-size:13px; }
  th, td { text-align:left; padding:6px 8px; border-bottom:1px solid var(--line); vertical-align:top; }
  th { color:var(--muted); font-weight:500; }
  .muted { color:var(--muted); }
  .ok { color:var(--ok); } .bad { color:var(--bad); } .warn { color:var(--warn); }
  button { font:inherit; padding:4px 10px; border-radius:6px; border:1px solid var(--line); background:var(--bg); color:var(--text); cursor:pointer; margin:2px; }
  button.primary { background:var(--accent); color:#fff; border-color:var(--accent); }
  button.danger { color:var(--bad); }
  input { font:inherit; padding:4px 8px; border-radius:6px; border:1px solid var(--line); background:var(--bg); color:var(--text); }
  .row { display:flex; gap:8px; flex-wrap:wrap; align-items:center; margin-bottom:8px; }
  .stats span { margin-right:14px; }
  code { font-size:12px; }
  #loading { display:flex; gap:10px; align-items:center; padding:10px 14px; border:1px solid var(--line); border-radius:10px; background:var(--card); }
  #loading.error { color:var(--bad); }
  .spinner { width:16px; height:16px; border:2px solid var(--line); border-top-color:var(--accent); border-radius:50%; animation:spin .8s linear infinite; flex:none; }
  #loading.error .spinner { display:none; }
  @keyframes spin { to { transform:rotate(360deg); } }
  body.loaded #loading { display:none; }
  #toast { position:fixed; bottom:16px; right:16px; background:var(--card); border:1px solid var(--line); border-radius:8px; padding:10px 14px; display:none; max-width:420px; white-space:pre-wrap; }
</style>
</head>
<body>
<header>
  <h1>Mock CRM</h1>
  <span class="muted">имитация amoCRM: принимает вебхуки hall-booking и отправляет входящие события обратно</span>
</header>
<main aria-busy="true">
  <div id="loading" role="status"><span class="spinner" aria-hidden="true"></span><span id="loadingText">Загружаем состояние мок CRM…</span></div>
  <section>
    <h2>Настройки</h2>
    <div class="row">
      <label>Секрет endpoint'а <input id="secret" size="40" placeholder="whsec_…" /></label>
      <label>ID endpoint'а <input id="endpoint" size="38" placeholder="uuid" /></label>
      <button class="primary" onclick="saveConfig()">Сохранить</button>
    </div>
    <div class="row">
      <label>Сбой следующих N запросов <input id="failNext" type="number" min="0" value="3" style="width:70px" /></label>
      <label>код <input id="failStatus" type="number" min="400" max="599" value="500" style="width:70px" /></label>
      <button onclick="injectFailures()">Включить сбои</button>
      <label>Задержка, мс <input id="delay" type="number" min="0" step="500" value="0" style="width:90px" /></label>
      <button onclick="setDelay()">Применить</button>
      <button class="danger" onclick="resetAll()">Очистить</button>
    </div>
    <div id="config" class="muted">Загрузка…</div>
    <div class="muted" style="margin:8px 0 4px">Подключения (вебхук принимается, если его подпись проверяется секретом любого из них; кнопки у брони отправляют событие через подключение, от которого она пришла):</div>
    <table><thead><tr><th>ID подключения</th><th>Секрет</th><th></th></tr></thead><tbody id="links"><tr><td colspan="3" class="muted">Загрузка…</td></tr></tbody></table>
    <div id="stats" class="stats"></div>
  </section>
  <section>
    <h2>Бронирования (как их видит CRM)</h2>
    <table><thead><tr><th>Бронь</th><th>Время (UTC)</th><th>Клиент</th><th>Статус</th><th>Оплата</th><th>v</th><th>Действия → hall-booking</th></tr></thead>
    <tbody id="bookings"><tr><td colspan="7" class="muted">Загрузка…</td></tr></tbody></table>
  </section>
  <section>
    <h2>Полученные события</h2>
    <table><thead><tr><th>Получено</th><th>Тип</th><th>Источник</th><th>Бронь</th><th>Доставок</th><th>Event id</th></tr></thead>
    <tbody id="events"><tr><td colspan="6" class="muted">Загрузка…</td></tr></tbody></table>
  </section>
  <section>
    <h2>Отправленные входящие события</h2>
    <table><thead><tr><th>Время</th><th>Тип</th><th>Event id</th><th>№</th><th>HTTP</th><th>Ответ</th></tr></thead>
    <tbody id="inbound"><tr><td colspan="6" class="muted">Загрузка…</td></tr></tbody></table>
  </section>
</main>
<div id="toast"></div>
<script>
const BASE = ${base};
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' })[c]);
const fmt = (iso) => iso ? new Date(iso).toISOString().replace('T', ' ').slice(0, 19) : '';
let configLoaded = false;

async function api(path, body) {
  const res = await fetch(BASE + path, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(json.error?.message || json.error || res.statusText);
  return json;
}
function toast(text, cls) {
  const t = document.getElementById('toast');
  t.textContent = text; t.className = cls || ''; t.style.display = 'block';
  clearTimeout(toast.timer); toast.timer = setTimeout(() => (t.style.display = 'none'), 5000);
}
async function saveConfig() {
  const body = {};
  const s = document.getElementById('secret').value.trim();
  const e = document.getElementById('endpoint').value.trim();
  if (s) body.secret = s;
  if (e) body.endpoint_id = e;
  try { await api('/api/config', body); toast('Сохранено'); refresh(); } catch (err) { toast(err.message, 'bad'); }
}
async function activate(endpointId) {
  try { await api('/api/config', { endpoint_id: endpointId }); toast('Активное подключение изменено'); refresh(); } catch (err) { toast(err.message, 'bad'); }
}
async function injectFailures() {
  try {
    await api('/api/config', { fail_next: Number(document.getElementById('failNext').value), fail_status: Number(document.getElementById('failStatus').value) });
    toast('Следующие запросы получат ошибку'); refresh();
  } catch (err) { toast(err.message, 'bad'); }
}
async function setDelay() {
  try { await api('/api/config', { delay_ms: Number(document.getElementById('delay').value) }); refresh(); } catch (err) { toast(err.message, 'bad'); }
}
async function resetAll() { await api('/api/reset', {}); refresh(); }
async function send(bookingId, type, extra) {
  try {
    const r = await api('/api/send-inbound', { type, booking_id: bookingId, ...extra });
    const last = r.responses[r.responses.length - 1];
    toast(r.responses.map((x, i) => '#' + (i + 1) + ' → HTTP ' + x.status + (x.replayed ? ' (дубль)' : '') + ' ' + JSON.stringify(x.body)).join('\\n'), last.status < 300 ? 'ok' : 'bad');
    refresh();
  } catch (err) { toast(err.message, 'bad'); }
}
function actions(b) {
  const id = esc(b.id);
  if (b.status === 'cancelled') {
    return '<button onclick="send(\\'' + id + '\\', \\'booking.status_changed\\', {payment_status: \\'refunded\\'})">Возврат</button>';
  }
  return [
    b.status !== 'confirmed' ? '<button class="primary" onclick="send(\\'' + id + '\\', \\'booking.status_changed\\', {status: \\'confirmed\\'})">Подтвердить</button>' : '',
    b.status !== 'pending' ? '<button onclick="send(\\'' + id + '\\', \\'booking.status_changed\\', {status: \\'pending\\'})">В ожидание</button>' : '',
    b.payment_status !== 'paid' ? '<button onclick="send(\\'' + id + '\\', \\'booking.status_changed\\', {payment_status: \\'paid\\'})">Оплачено</button>' : '',
    '<button class="danger" onclick="send(\\'' + id + '\\', \\'booking.cancelled\\', {reason: \\'Отменено в CRM\\'})">Отменить</button>',
    '<button title="Одно и то же событие отправляется дважды — эффект должен быть один" onclick="send(\\'' + id + '\\', \\'booking.cancelled\\', {reason: \\'Отменено в CRM (дубль)\\', repeat: 2})">Отменить ×2</button>',
  ].join('');
}
function statusCls(s) { return s === 'confirmed' || s === 'paid' ? 'ok' : s === 'cancelled' ? 'bad' : 'warn'; }
async function refresh() {
  let s;
  try { s = await api('/api/state'); } catch (err) {
    // Until the first state arrives the page says what is going on instead of showing empty tables.
    if (!document.body.classList.contains('loaded')) {
      document.getElementById('loading').classList.add('error');
      document.getElementById('loadingText').textContent = 'Не удалось загрузить состояние (' + err.message + ') — повторяем…';
    }
    return;
  }
  document.body.classList.add('loaded');
  document.querySelector('main').removeAttribute('aria-busy');
  const c = s.config;
  if (!configLoaded) {
    document.getElementById('endpoint').value = c.endpoint_id || '';
    configLoaded = true;
  }
  document.getElementById('config').innerHTML =
    'Секрет: ' + (c.secret_configured ? '<span class="ok">' + esc(c.secret_preview) + '</span>' : '<span class="bad">не задан</span>') +
    ' · endpoint: ' + (c.endpoint_id ? '<code>' + esc(c.endpoint_id) + '</code>' : '<span class="bad">не задан</span>') +
    ' · сбоев впереди: <b>' + esc(c.fail_next) + '</b> (HTTP ' + esc(c.fail_status) + ') · задержка: ' + esc(c.delay_ms) + ' мс' +
    ' · API: <code>' + esc(s.target) + '</code>';
  document.getElementById('links').innerHTML = (c.links || []).map((l) =>
    '<tr><td><code>' + esc(l.endpoint_id) + '</code></td><td>' + esc(l.secret_preview) + '</td><td>' +
    (l.active ? '<span class="ok">активное</span>' : '<button onclick="activate(\\'' + esc(l.endpoint_id) + '\\')">Сделать активным</button>') +
    '</td></tr>').join('') || '<tr><td colspan="3" class="muted">Нет — вставьте секрет и ID подключения выше</td></tr>';
  const st = s.stats;
  document.getElementById('stats').innerHTML =
    '<span>Запросов: <b>' + st.requests + '</b></span><span class="ok">Принято: <b>' + st.accepted + '</b></span>' +
    '<span>Дубликатов: <b>' + st.duplicates + '</b></span><span class="warn">Сбоев (инъекция): <b>' + st.injected_failures + '</b></span>' +
    '<span class="bad">Плохая подпись: <b>' + st.rejected_signature + '</b></span>';
  document.getElementById('bookings').innerHTML = s.bookings.map((b) =>
    '<tr><td><code>' + esc(b.id.slice(0, 8)) + '</code>' + (b.external_ref ? '<br><span class="muted">' + esc(b.external_ref) + '</span>' : '') + '</td>' +
    '<td>' + esc(fmt(b.starts_at)) + '<br><span class="muted">' + esc(fmt(b.ends_at)) + '</span></td>' +
    '<td>' + esc(b.client_name) + '</td><td class="' + statusCls(b.status) + '">' + esc(b.status) + '</td>' +
    '<td class="' + statusCls(b.payment_status) + '">' + esc(b.payment_status) + '</td><td>' + esc(b.version) + '</td>' +
    '<td>' + actions(b) + '</td></tr>').join('') || '<tr><td colspan="7" class="muted">Пока нет — создайте бронирование в hall-booking</td></tr>';
  document.getElementById('events').innerHTML = s.events.map((e) =>
    '<tr><td>' + esc(fmt(e.received_at)) + '</td><td>' + esc(e.type) + '</td><td>' + esc(e.source) + '</td>' +
    '<td><code>' + esc(e.booking_id.slice(0, 8)) + '</code> v' + esc(e.payload.data.booking.version) + '</td>' +
    '<td class="' + (e.deliveries > 1 ? 'warn' : '') + '">' + esc(e.deliveries) + '</td><td><code>' + esc(e.id) + '</code></td></tr>').join('') ||
    '<tr><td colspan="6" class="muted">Нет событий</td></tr>';
  document.getElementById('inbound').innerHTML = s.inbound.map((i) =>
    '<tr><td>' + esc(fmt(i.at)) + '</td><td>' + esc(i.type) + '</td><td><code>' + esc(i.event_id) + '</code></td><td>' + esc(i.request_no) + '</td>' +
    '<td class="' + (i.status >= 200 && i.status < 300 ? 'ok' : 'bad') + '">' + esc(i.status) + (i.replayed ? ' <span class="warn" title="hall-booking вернул сохранённый ответ: событие с этим event_id уже обработано">дубль</span>' : '') + '</td><td><code>' + esc(JSON.stringify(i.response)) + '</code></td></tr>').join('') ||
    '<tr><td colspan="6" class="muted">Нет</td></tr>';
}
refresh();
setInterval(refresh, 2000);
</script>
</body>
</html>`;
}
