'use strict';
/* ChiTieuHangNgay – PWA nhập & tổng hợp chi tiêu, đồng bộ với Google Sheet qua Apps Script.
 * Thành phần giao diện dùng chung (tờ tiền, khung trượt, thông báo, hỏi lại…) nằm ở ui.js. */

const APP_VERSION = '4.6';
const DEFAULT_PEOPLE = ['Chồng', 'Vợ', 'Jun', 'Putin', 'Út', 'Chung'];
const KINDS = ['Sinh hoạt', 'Phát sinh', 'Chung'];
const QUICK_AMT = [10000, 15000, 20000, 25000, 30000, 36000, 40000, 50000, 100000, 200000, 500000];
const LS = { cfg: 'cthn.cfg', recs: 'cthn.records', map: 'cthn.map', pend: 'cthn.pending', last: 'cthn.last', conf: 'cthn.config' };

const $ = s => document.querySelector(s);
const fmt = n => (Math.round(n) || 0).toLocaleString('vi-VN');
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const load = (k, d) => { try { const v = JSON.parse(localStorage.getItem(k)); return v ?? d; } catch { return d; } };
const save = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { console.warn(e); } };
const todayStr = () => { const d = new Date(); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 10); };
const newId = () => 'a-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7);

const state = {
  cfg: load(LS.cfg, { url: '', key: '' }),
  server: load(LS.recs, []),      // bản sao dữ liệu trên Sheet
  userMap: load(LS.map, {}),       // tên chuẩn hóa -> hạng mục (PhanLoaiApp)
  pending: load(LS.pend, []),      // thao tác chưa gửi: upsert | delete | map | config
  config: load(LS.conf, { loans: [], budgets: {} }), // khoản vay, ngân sách (sheet CaiDatApp)
  last: load(LS.last, { nguoi: 'Chồng', loai: 'Sinh hoạt' }),
  form: { nguois: [], loai: null, catTouched: false, catUser: false, autoCat: '' },
};

/* ---------- dữ liệu gộp (server + thao tác chờ gửi) ---------- */
function records() {
  const byId = new Map(state.server.map(r => [String(r.id), r]));
  for (const p of state.pending) {
    if (p.op === 'upsert') byId.set(p.rec.id, p.rec);
    else if (p.op === 'delete') byId.delete(p.id);
  }
  return [...byId.values()];
}
/** cấu hình đã gộp thao tác chưa gửi */
function conf() {
  const c = { loans: [], budgets: {}, ...state.config };
  for (const p of state.pending) if (p.op === 'config') c[p.name] = p.value;
  return c;
}
function setConf(name, value) { queue({ op: 'config', name, value }); }
/** thành viên gia đình (sửa được trong Cài đặt); "Chung" luôn đứng cuối */
function people() {
  const p = (conf().people || []).map(x => String(x).trim()).filter(Boolean);
  return [...(p.length ? p : DEFAULT_PEOPLE).filter(x => x !== 'Chung'), 'Chung'];
}
/** hạng mục: có sẵn + hạng mục thêm trong Cài đặt, xếp abc; "Khác", "Chưa rõ" ở cuối */
function catsAll() {
  const extra = (conf().cats_extra || []).map(x => String(x).trim()).filter(c => c && !CATS.includes(c));
  return CATS.filter(c => c !== 'Khác' && c !== 'Chưa rõ').concat(extra).sort((a, b) => a.localeCompare(b, 'vi')).concat(['Khác', 'Chưa rõ']);
}
const pendingIds = () => new Set(state.pending.filter(p => p.op === 'upsert').map(p => p.rec.id));

/* ---------- gọi Apps Script ---------- */
async function apiGet(params) {
  const q = new URLSearchParams({ ...params, key: state.cfg.key });
  return docTraLoi(await fetch(state.cfg.url + '?' + q.toString()));
}
async function apiPost(body) {
  // text/plain để tránh preflight CORS của Apps Script
  const res = await fetch(state.cfg.url, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body: JSON.stringify({ ...body, key: state.cfg.key }) });
  return docTraLoi(res);
}
/** đọc câu trả lời của Apps Script; nhận về trang lỗi thay vì dữ liệu thì nói rõ để biết đường sửa */
async function docTraLoi(res) {
  const t = await res.text(); let j;
  try { j = JSON.parse(t); } catch (e) {
    const loi = (t.replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]+>/g, ' ').match(/(?:Exception|\w*Error)\b[^\n]{0,120}/) || [''])[0].trim();
    throw new Error(/accounts\.google\.com|ServiceLogin/i.test(res.url + t) ? 'Apps Script đòi đăng nhập Google, cần đặt quyền truy cập "Bất kỳ ai" khi triển khai'
      : res.status === 404 ? 'không tìm thấy đường dẫn /exec, kiểm tra lại địa chỉ ở Cài đặt'
        : loi ? 'Apps Script báo ' + loi : `máy chủ Google trả về trang lỗi (mã ${res.status}), thử lại sau ít phút`);
  }
  if (!j.ok) throw new Error(j.error || 'Lỗi máy chủ');
  return j;
}

let lastSyncErr = '', syncing = false, lastPull = 0, retryN = 0, retryTimer = null;
let pullAt = load('cthn.pullat', 0);   // lần tải dữ liệu thành công gần nhất (nhớ qua các lần mở app)
const PULL_EVERY = 120000; // tải lại toàn bộ từ Sheet tối đa 2 phút/lần khi tự đồng bộ
/** silent: tự chạy nền; forcePull: luôn tải lại toàn bộ dữ liệu từ Sheet */
async function sync(silent, forcePull) {
  if (!state.cfg.url || !state.cfg.key) { if (!silent) { toast('Chưa kết nối Google Sheet. Nhập địa chỉ và mã bí mật ở Cài đặt', 'err'); openConn(); } return; }
  if (syncing) return;
  if (navigator.onLine === false) { renderSync(); if (!silent) toast('Đang mất mạng. Thay đổi vẫn lưu trên máy, có mạng sẽ tự gửi', 'err'); return; }
  syncing = true; renderSync();
  let ok = true;
  try {
    await flushPending();
    if (!forcePull && silent && Date.now() - lastPull < PULL_EVERY) return;   // vừa tải gần đây: chỉ gửi thay đổi lên
    const j = await apiGet({ action: 'list' });
    state.server = j.records.map(r => ({ ...r, id: String(r.id), tien: Number(r.tien) || 0 }));
    state.userMap = {};
    (j.phanloai || []).forEach(m => { if (m.ten) state.userMap[normName(m.ten)] = m.hangmuc; });
    state.config = { loans: [], budgets: {}, ...(j.config || {}) };
    save(LS.recs, state.server); save(LS.map, state.userMap); save(LS.conf, state.config);
    lastPull = pullAt = Date.now(); save('cthn.pullat', pullAt);
    if (!silent) toast('Đã đồng bộ ' + fmt(state.server.length) + ' khoản', 'ok');
  } catch (e) {
    ok = false;
    // 'Failed to fetch' (Chrome) và 'Load failed' (Safari trên iPhone) đều là không kết nối được
    const msg = (e && /failed to fetch|load failed|networkerror/i.test(e.message) ? 'không kết nối được tới Apps Script. Kiểm tra mạng, địa chỉ /exec và quyền truy cập "Bất kỳ ai" của bản triển khai' : e.message);
    // lỗi nền cũng báo (mỗi lỗi một lần) để không bị kẹt "chờ gửi" mà không biết vì sao
    const n = state.pending.length;
    if (!silent || (n && msg !== lastSyncErr)) baoLoi(n ? 'Chưa gửi được lên Google Sheet' : 'Chưa tải được dữ liệu mới', 'Lý do: ' + msg + '.' + (n ? ` ${n} thay đổi vẫn lưu trên máy, app sẽ tự gửi lại.` : ''), true);
    lastSyncErr = msg;
  } finally {
    syncing = false; if (ok) { retryN = 0; lastSyncErr = ''; xongTB(); }
    renderAll();
    clearTimeout(retryTimer);
    if (state.pending.length && navigator.onLine) {
      // lỗi thì thử lại giãn dần 5 giây → 15 giây → 1 phút → 5 phút; có thao tác mới trong lúc gửi thì gửi tiếp ngay
      const wait = ok ? 800 : [5, 15, 60, 300][Math.min(retryN++, 3)] * 1000;
      retryTimer = setTimeout(() => sync(true), wait);
    }
  }
}
/** nhãn đồng bộ ở góc phải và ở đầu tab Cài đặt: luôn cho biết dữ liệu đã lên Sheet chưa */
function renderSync() {
  const n = state.pending.length, cfg = !!(state.cfg.url && state.cfg.key), on = navigator.onLine !== false;
  const t = pullAt ? new Date(pullAt) : null, luc = t ? t.toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' }) + (t.toDateString() === new Date().toDateString() ? '' : ' ngày ' + t.toLocaleDateString('vi-VN', { day: '2-digit', month: '2-digit' })) : '';
  const da = `${fmt(state.server.length)} khoản trên Google Sheet${luc ? ', cập nhật lúc ' + luc : ''}.`;
  const [cls, txt, big, sub] = !cfg ? ['off', 'Chưa kết nối', 'Chưa kết nối Google Sheet', 'Khoản chi vẫn lưu trên máy này. Nhập địa chỉ Web App và mã bí mật ở mục Kết nối để đồng bộ.']
    : syncing ? ['spin', 'Đang đồng bộ', 'Đang đồng bộ', n ? `Đang gửi ${n} thay đổi lên Google Sheet.` : da]
      : !on ? ['off', n ? n + ' chờ mạng' : 'Mất mạng', 'Đang mất mạng', n ? `${n} thay đổi đã lưu trên máy, có mạng sẽ tự gửi.` : 'Vẫn nhập được bình thường, có mạng sẽ tự gửi.']
        : n && lastSyncErr ? ['err', n + ' chờ gửi', `${n} thay đổi chưa gửi được`, 'Lý do: ' + lastSyncErr + '. App sẽ tự gửi lại.']
          : n ? ['wait', n + ' chờ gửi', `${n} thay đổi đang chờ gửi`, da]
            : lastSyncErr ? ['err', 'Lỗi kết nối', 'Chưa tải được dữ liệu mới', 'Lý do: ' + lastSyncErr + '.'] : ['', 'Đã đồng bộ', 'Đã đồng bộ', da];
  const b = $('#syncBtn'); b.className = 'sync ' + cls; $('#syncTxt').textContent = txt; b.setAttribute('aria-label', big + '. Bấm để đồng bộ');
  const h = $('#syncHero'); h.className = 'sync-hero ' + cls;
  h.innerHTML = `${icon('i-cloud')}<b>${big}</b><p>${esc(sub)}</p>${cfg ? `<button type="button" class="btn sm" data-sync${syncing ? ' disabled' : ''}>${icon('i-sync')}Đồng bộ ngay</button>` : ''}`;
  $('#pendingCount').textContent = n;
  $('#connSub').textContent = cfg ? (lastSyncErr ? 'Đang lỗi: ' + lastSyncErr : 'Đã kết nối') : 'Chưa nhập địa chỉ và mã bí mật';
}
/** mở tab Cài đặt ở mục Kết nối */
function openConn() { collOpen.add('conn'); showTab('tab-cd'); }
async function flushPending() {
  if (!state.pending.length) return;
  const snap = state.pending.slice();
  const ups = [], dels = [], maps = [], confs = {};
  for (const p of snap) {
    if (p.op === 'upsert') ups.push(p.rec);
    else if (p.op === 'delete') dels.push(p.id);
    else if (p.op === 'map') maps.push(p.item);
    else if (p.op === 'config') confs[p.name] = p.value;
  }
  for (const [name, value] of Object.entries(confs)) {
    const j = await apiPost({ action: 'setConfig', name, value }); state.config[name] = value;
    if (j.lichVayLoi) setTimeout(() => baoLoi('Chưa vẽ được sheet Lịch vay (app)', j.lichVayLoi), 1600);
  }
  save(LS.conf, state.config);
  const lastUp = new Map(ups.map(r => [r.id, r]));
  const loiSo = [];
  if (lastUp.size) { const j = await apiPost({ action: 'upsert', records: [...lastUp.values()] }); if (j.soThang) loiSo.push(...j.soThang.loi); }
  if (dels.length) { const j = await apiPost({ action: 'delete', ids: dels }); if (j.soThang) loiSo.push(...j.soThang.loi); }
  if (loiSo.length) setTimeout(() => baoLoi(`Sổ tháng có ${loiSo.length} chỗ cần xem lại`, loiSo.join('\n')), 1600);
  if (maps.length) await apiPost({ action: 'setMap', items: maps });
  // ghi nhận vào bản sao server rồi xóa hàng đợi
  const byId = new Map(state.server.map(r => [r.id, r]));
  lastUp.forEach((r, id) => byId.set(id, r));
  dels.forEach(id => byId.delete(id));
  state.server = [...byId.values()];
  state.pending = state.pending.slice(snap.length); save(LS.pend, state.pending); save(LS.recs, state.server);
}
function queue(op) {
  state.pending.push(op); save(LS.pend, state.pending);
  renderAll();
  sync(true);
}

/** ghi bù các khoản đã nhập từ app nhưng chưa có trên sổ tháng */
async function ghiBu() {
  const info = $('#ghiBuInfo'), b = $('#ghiBuBtn');
  if (!state.cfg.url) { toast('Kết nối Google Sheet trước', 'err'); return; }
  b.disabled = true; info.className = 'muted'; info.textContent = 'Đang kiểm tra…';
  try {
    await sync(true, true);
    const d = (await apiPost({ action: 'ghiBu', chiDem: true })).soThang;
    if (!d.can) { info.textContent = 'Mọi khoản nhập từ app đều đã có trên sổ.'; return; }
    const th = d.thang.map(t => t.slice(5) + '/' + t.slice(0, 4)).join(', ');
    if (!await ask(`Ghi ${d.can} khoản vào sổ?`, `Có ${d.can} khoản nhập từ app chưa có trên sổ (tháng ${th}).\nNếu bạn đã tự gõ các khoản này vào sổ thì bấm Hủy để tránh bị trùng.`, { ok: 'Ghi vào sổ' })) { info.textContent = ''; return; }
    info.textContent = 'Đang ghi ' + d.can + ' khoản…';
    const k = (await apiPost({ action: 'ghiBu' })).soThang;
    info.className = k.loi.length ? 'muted err-text' : 'muted ok-text';
    info.textContent = `Đã ghi ${k.ghi} khoản vào sổ.` + (k.loi.length ? ' Lỗi: ' + k.loi.join('; ') : '');
    sync(true, true);
  } catch (e) {
    info.className = 'muted err-text';
    info.textContent = /Action không hợp lệ/.test(e.message) ? 'Apps Script chưa cập nhật: thêm file SoThang.gs, sửa Code.gs rồi triển khai lại (xem hướng dẫn).' : 'Lỗi: ' + e.message;
  } finally { b.disabled = false; }
}

/* ---------- form nhập ---------- */
let noteHero = null, noteLoan = null, hmCombo = null;   // tờ tiền ở ô số tiền, ở đầu tab Khoản vay; ô chọn hạng mục
/** chỉ dựng lại nút khi danh sách đổi, để hiệu ứng chọn / bỏ chọn chạy mượt */
function keepButtons(box, sig, html) { if (box.dataset.sig !== sig) { box.dataset.sig = sig; box.innerHTML = html(); } }
/** gắn (hoặc xóa) báo lỗi ngay dưới một ô */
function setErr(inp, msg) { const w = inp.closest('.fld, .lrow'); if (!w) return; w.classList.toggle('invalid', !!msg); const e = w.querySelector(':scope > .err'); if (e) e.textContent = msg || ''; }
/** người đứng đầu trong danh sách đang chọn (dùng cho gợi ý hạng mục, tên thường dùng, số tiền cũ) */
const formNguoi = () => state.form.nguois[0] || null;
const isEditing = () => !!$('#f-id').value;
/** chia tổng tiền cho n người, phần dư (đồng) cộng cho những người đầu để tổng khớp đúng */
function phanTien(tong, n) {
  const base = Math.floor(tong / n), du = tong - base * n;
  return Array.from({ length: n }, (_, i) => base + (i < du ? 1 : 0));
}
/** chữ trong vòng tròn của một người: chữ cái đầu, trùng chữ đầu với người khác thì lấy 2 chữ; Chung dùng hình ngôi nhà */
const avaIn = p => (p === 'Chung' ? icon('i-home') : esc(people().some(x => x !== p && x !== 'Chung' && x[0] === p[0]) ? p.slice(0, 2) : p.slice(0, 1)));
const dotHtml = p => `<span class="dot" style="--pc:${pcol(p)}" aria-hidden="true">${avaIn(p)}</span>`;
const pplHtml = more => people().map(p => `<button type="button" data-v="${esc(p)}" style="--pc:${pcol(p)}"><span class="ava">${avaIn(p)}${icon('i-check', 'tick')}</span><span>${esc(p)}</span>${more || ''}</button>`).join('');
function setPerson(p) {
  let list;
  if (p === 'Chung' || isEditing()) list = [p];                         // Chung đứng riêng; khi sửa chỉ có một người
  else {
    list = state.form.nguois.filter(x => x !== 'Chung');
    list = list.includes(p) ? list.filter(x => x !== p) : [...list, p];  // bấm lại để bỏ chọn
  }
  state.form.nguois = list;
  if (p === 'Chung') state.form.loai = 'Chung';
  else if (state.form.loai === 'Chung') state.form.loai = 'Phát sinh';
  setErr($('#f-nguoi'), ''); renderFormChips(); autoCategory(); renderQuickNames();
}
function setKind(k) {
  const was = state.form.loai; state.form.loai = k;
  if (k === 'Chung') state.form.nguois = ['Chung'];
  else if (state.form.nguois.includes('Chung')) state.form.nguois = [people().includes(state.last.nguoi) && state.last.nguoi !== 'Chung' ? state.last.nguoi : people()[0]];
  setErr($('#f-nguoi'), ''); renderFormChips(); autoCategory(); if (was !== k) renderQuickNames();
}
function renderFormChips() {
  const box = $('#f-nguoi'), kb = $('#f-loai');
  keepButtons(box, people().join('|'), () => pplHtml());
  box.querySelectorAll('button').forEach(b => { const on = state.form.nguois.includes(b.dataset.v); b.classList.toggle('on', on); b.setAttribute('aria-pressed', on); });
  keepButtons(kb, KINDS.join('|'), () => '<span class="thumb" aria-hidden="true"></span>' + KINDS.map(k => `<button type="button" data-v="${esc(k)}">${esc(k)}</button>`).join(''));
  seg(kb, 'v', state.form.loai);
  updateShare();
}
/** tùy chọn chia tiền khi chọn từ hai người trở lên (chỉ khi nhập mới) và nhãn nút Lưu nói rõ sẽ lưu gì */
function updateShare() {
  const n = state.form.nguois.length, tien = parseAmount($('#f-tien').value), multi = n > 1 && !isEditing(), chia = $('#f-chia').checked;
  $('#splitRow').hidden = !multi;
  if (multi) {
    let msg = `cho ${n} người`;
    if (tien >= n) {
      if (chia) { const s = phanTien(tien, n); msg = s[0] === s[n - 1] ? `mỗi người ${fmt(s[0])} đ` : `mỗi người ${fmt(s[n - 1])} đ hoặc ${fmt(s[0])} đ`; }
      else msg = `mỗi người ghi đủ ${fmt(tien)} đ`;
    }
    $('#shareHint').textContent = msg;
  }
  $('#saveBtn').textContent = isEditing() ? 'Cập nhật' : tien ? `Lưu ${fmt(multi && !chia ? tien * n : tien)} đ${multi ? ` cho ${n} người` : ''}` : 'Lưu khoản chi';
}
function parseAmount(s) {
  let n = parseInt(String(s).replace(/[^\d]/g, ''), 10) || 0;
  if (n > 0 && n < 1000) n *= 1000; // gõ "30" = 30.000 đ
  return n;
}
const amtErr = v => (!v ? 'Nhập số tiền, ví dụ 30 là 30.000 đ' : v > 2e9 ? 'Quá lớn (tối đa 2 tỷ), kiểm tra lại số 0' : '');
/** mọi thứ ăn theo số tiền: cỡ chữ, dòng đọc bằng chữ, màu mực, ô mệnh giá, nút Lưu */
function syncAmt() {
  const s = $('#f-tien').value, v = parseAmount(s), n = s.length;
  $('#amtMir').textContent = s || '0';
  $('#amtBox').style.setProperty('--af', (n <= 9 ? 94 : n === 10 ? 85 : n === 11 ? 78 : 68) + 'px');
  $('#amtWords').textContent = v ? docSo(v) : 'Gõ 30 là 30.000 đ';
  $('#quickAmt').querySelectorAll('[data-v]').forEach(b => { const on = +b.dataset.v === v; b.classList.toggle('on', on); b.setAttribute('aria-pressed', on); });
  if (noteHero) noteHero.set(Math.min(v, 2e9));
  updateShare();
}
/** đặt số tiền từ nút chọn nhanh / gợi ý */
function setAmt(v) {
  $('#f-tien').value = v ? fmt(v) : ''; setErr($('#f-tien'), ''); syncAmt();
  const b = $('#amtBox'); b.classList.remove('stamp'); void b.offsetWidth; b.classList.add('stamp');
}
function autoCategory() {
  const c = classify($('#f-ten').value, formNguoi(), state.userMap);
  state.form.autoCat = c;
  if (!state.form.catTouched) $('#f-hangmuc').value = c;
  if (hmCombo) hmCombo.refresh();
}
/** gợi ý sẵn cho khoản Chung (giống các dòng có sẵn trên sổ tháng) */
const CHUNG_GOI_Y = ['Tiền điện', 'Tiền nước', 'Đi chợ', 'Tiền điện thoại', 'Tiền mạng', 'Tiền spotify', 'Tiền gas', 'Tiền rác', 'Gửi xe', 'Siêu thị'];
/** thống kê tên khoản chi: n = số lần (tháng càng xa càng nhẹ), a / b = số tiền lần gần nhất / lần trước đó */
let statKey = '', statMap = null;
function nameStats(key, filter) {
  const k = key + '|' + state.server.length + '|' + state.pending.length + '|' + lastPull; if (k === statKey) return statMap;
  const now = todayStr(), mo = m => (+now.slice(0, 4) - +m.slice(0, 4)) * 12 + +now.slice(5, 7) - +m.slice(5, 7), out = new Map();
  for (const r of records()) {
    if (!r.ten || !filter(r)) continue;
    const o = out.get(r.ten) || { n: 0, c: 0, d: '', a: 0, e: '', b: 0 }, d = r.ngay || r.thang || ''; o.c++;
    o.n += Math.pow(.85, Math.max(0, mo(r.thang || now)));
    if (d >= o.d) { o.b = o.a; o.e = o.d; o.a = r.tien; o.d = d; } else if (d >= o.e) { o.b = r.tien; o.e = d; }
    out.set(r.ten, o);
  }
  statKey = k; statMap = out; return out;
}
/** số tiền điền sẵn khi chọn gợi ý: chỉ khi giá ổn định (hai lần gần nhất bằng nhau hoặc mới có một lần); tiền điện, tiền nước… mỗi tháng mỗi khác thì không điền */
const giaQuen = o => (o && o.a && (o.c === 1 || o.a === o.b) ? o.a : 0);
const kGon = v => (v >= 1e6 ? (v / 1e6).toFixed(v % 1e6 ? 1 : 0).replace('.', ',') + 'tr' : (v / 1000).toFixed(v % 1000 ? 1 : 0).replace('.', ',') + 'k');
/** hàng gợi ý dưới ô Khoản chi: chưa gõ thì hiện khoản hay chi của người đang chọn; đang gõ thì lọc theo chữ (không cần dấu); đã có tên thì ẩn cho gọn */
function renderQuickNames() {
  const ten = $('#f-ten').value.trim(), q = fold(ten);
  $('#tenClr').hidden = !ten;
  if (ten && document.activeElement !== $('#f-ten')) { $('#quickNames').innerHTML = ''; return; }
  const p = formNguoi(), chung = p === 'Chung' || state.form.loai === 'Chung';
  const st = nameStats(chung ? 'chung' : 'p:' + p, chung ? r => r.nguoi === 'Chung' || r.loai === 'Chung' : r => r.nguoi === p);
  let top = [...st.entries()].sort((a, b) => b[1].n - a[1].n).map(x => x[0]);
  if (chung) { const f = new Set(CHUNG_GOI_Y.map(fold)); top = CHUNG_GOI_Y.concat(top.filter(n => !f.has(fold(n)))); }
  let list = top.slice(0, 12);
  if (q && !top.slice(0, 12).some(n => fold(n) === q)) {
    const hit = top.filter(n => fold(n).includes(q)).sort((a, b) => fold(b).startsWith(q) - fold(a).startsWith(q));
    if (hit.length < 8) { // người này chưa từng chi: tìm thêm trong cả nhà
      const seen = new Set(hit.map(fold)), all = new Map();
      for (const r of records()) if (r.ten && fold(r.ten).includes(q) && !seen.has(fold(r.ten))) all.set(r.ten, (all.get(r.ten) || 0) + 1);
      hit.push(...[...all.entries()].sort((a, b) => b[1] - a[1]).map(x => x[0]));
    }
    list = hit.slice(0, 10);
  }
  const by = new Map([...st.entries()].map(([n, o]) => [fold(n), o]));
  $('#quickNames').innerHTML = list.map(n => { const a = giaQuen(by.get(fold(n))), on = fold(n) === q; return `<button type="button" data-n="${esc(n)}" data-a="${a}" class="${on ? 'on' : ''}">${esc(n)}${a ? `<small>${kGon(a)}</small>` : ''}</button>`; }).join('');
}
function pickName(b) {
  $('#f-ten').value = b.dataset.n; setErr($('#f-ten'), '');
  state.form.catTouched = false; state.form.catUser = false; autoCategory();
  if (+b.dataset.a && !$('#f-tien').value) setAmt(+b.dataset.a);
  renderQuickNames();
}
const tenErr = v => (!v ? 'Nhập tên khoản chi, ví dụ Cháo canh' : !/[\p{L}\d]/u.test(v) ? 'Tên phải có chữ hoặc số' : '');

/** ô ngày hiển thị dd/mm/yyyy; bên trong vẫn dùng yyyy-mm-dd */
const WDF = ['Chủ nhật', 'Thứ hai', 'Thứ ba', 'Thứ tư', 'Thứ năm', 'Thứ sáu', 'Thứ bảy'];
const wdOf = iso => new Date(iso + 'T00:00').getDay();
const NGAY_MIN = '2020-01-01', ngayMax = () => addDays(todayStr(), 31);
function setNgay(iso) { $('#f-ngay').value = iso ? fmtD(iso) : ''; setErr($('#f-ngay'), ''); syncDay(); }
function ngayVal() {
  const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec($('#f-ngay').value.trim());
  return m ? m[3] + '-' + m[2] + '-' + m[1] : '';
}
const ngayErr = () => (!ngayVal() ? 'Nhập ngày dạng dd/mm/yyyy, ví dụ 28/11/2026' : V.dateErr(ngayVal(), true, NGAY_MIN, ngayMax(), 'Ngày chi'));
/** nhãn "Hôm nay, T7" và khóa nút lùi / tới khi chạm giới hạn */
function syncDay() {
  const v = ngayVal(), ok = !!v && !ngayErr(), d = ok ? daysTo(v) : null, gan = { 0: 'Hôm nay', '-1': 'Hôm qua', '-2': 'Hôm kia', 1: 'Ngày mai' }[d];
  $('#dayLabel').textContent = !ok ? 'Ngày chi' : gan ? gan + ', ' + WD[wdOf(v)] : WDF[wdOf(v)];
  $('#dayPrev').disabled = !ok || v <= NGAY_MIN; $('#dayNext').disabled = !ok || v >= ngayMax();
}
function stepDay(n) { const v = ngayVal(); if (!v || ngayErr()) return; setNgay(addDays(v, n)); renderToday(); }

function resetForm(keepDate) {
  $('#f-id').value = ''; $('#f-ten').value = ''; $('#f-tien').value = ''; $('#f-ghichu').value = '';
  vClear($('#form'));
  if (!keepDate) setNgay(todayStr());
  state.form.nguois = [people().includes(state.last.nguoi) ? state.last.nguoi : people()[0]]; state.form.loai = state.last.loai;
  state.form.catTouched = false; state.form.catUser = false;
  $('#f-chia').checked = true; $('#deleteBtn').hidden = true;
  renderFormChips(); syncAmt(); autoCategory(); renderQuickNames();
}
/** chụp / trả lại khoản đang nhập dở khi mở khung sửa một khoản khác */
const takeDraft = () => ({ v: ['#f-ngay', '#f-tien', '#f-ten', '#f-ghichu', '#f-hangmuc'].map(s => [s, $(s).value]), chia: $('#f-chia').checked, form: { ...state.form, nguois: state.form.nguois.slice() } });
function putDraft(d) {
  resetForm(true); state.form = d.form; d.v.forEach(([s, v]) => { $(s).value = v; }); $('#f-chia').checked = d.chia;
  renderFormChips(); syncAmt(); syncDay(); autoCategory(); renderQuickNames(); renderToday();
}
/** sửa một khoản: mở form trong khung trượt ngay trên màn đang xem, đóng là về đúng chỗ cũ */
function editRecord(id) {
  const r = records().find(x => x.id === id); if (!r) return;
  traNode(); const draft = takeDraft();   // giữ phần đang nhập dở, đóng khung thì trả lại
  openNode('Sửa khoản chi', $('#form'), () => { putDraft(draft); noteHero.refresh(true); });
  vClear($('#form'));
  $('#f-id').value = r.id; setNgay(r.ngay || (r.thang + '-01')); $('#f-tien').value = fmt(r.tien);
  $('#f-ten').value = r.ten; $('#f-ghichu').value = isSheetRef(r.ghichu) ? '' : r.ghichu || '';
  state.form.nguois = [r.nguoi]; state.form.loai = r.loai; state.form.catTouched = true; state.form.catUser = false;
  $('#deleteBtn').hidden = false;
  renderFormChips(); $('#f-hangmuc').value = r.hangmuc; autoCategory(); syncAmt(); renderQuickNames(); noteHero.refresh(true);
  markClean();
}
async function onSubmit(e) {
  e.preventDefault();
  const id = $('#f-id').value || newId();
  const old = records().find(x => x.id === id);
  const ngay = ngayVal();
  const tien = parseAmount($('#f-tien').value);
  const ten = $('#f-ten').value.trim().replace(/\s+/g, ' ');
  const nguois = state.form.nguois.slice(), n = old ? 1 : nguois.length, chia = n > 1 && $('#f-chia').checked;
  const E = [[$('#f-ngay'), ngayErr()], [$('#f-tien'), amtErr(tien)]];
  if (n > 1 && tien && tien < n) E.push([$('#f-tien'), 'Số tiền quá nhỏ để chia cho ' + n + ' người']);
  if (!nguois.length) E.push([$('#f-nguoi button'), 'Chọn người chi']);
  E.push([$('#f-ten'), tenErr(ten)]);
  if (!$('#f-hangmuc').value || !catsAll().includes($('#f-hangmuc').value)) E.push([$('#f-hangmuc'), 'Chọn hạng mục']);
  if (!vShow($('#form'), E)) return;
  if (tien >= 50e6 && !await ask('Số tiền khá lớn', `${fmt(tien)} đ\n${docSo(tien)}.\nLưu đúng số này?`, { ok: 'Lưu số này', no: 'Sửa lại' })) return;
  const hangmuc = $('#f-hangmuc').value;
  const shares = chia ? phanTien(tien, n) : Array(n).fill(tien);
  const ghichu = $('#f-ghichu').value.trim() || (old && isSheetRef(old.ghichu) ? old.ghichu : '');
  // mỗi người được chọn thành một khoản riêng; sổ tháng sẽ ghi vào đúng cột của từng người
  const recs = Array.from({ length: n }, (_, i) => ({ id: i === 0 ? id : newId(),
    ngay: old && !old.ngay && ngay === old.thang + '-01' ? '' : ngay,
    thang: ngay.slice(0, 7), nguoi: nguois[i], loai: state.form.loai, ten, tien: shares[i], hangmuc,
    ghichu, nguon: old ? old.nguon : 'app' }));
  // Chọn tay hạng mục khác gợi ý -> ghi nhớ cho tên này (trừ quy tắc cháo của Putin/Út)
  const nguoi0 = recs[0].nguoi;
  const auto = classify(ten, nguoi0, state.userMap);
  if (state.form.catUser && hangmuc !== auto && !(['Putin', 'Út'].includes(nguoi0) && normName(ten).startsWith('cháo'))) {
    state.userMap[normName(ten)] = hangmuc; save(LS.map, state.userMap);
    state.pending.push({ op: 'map', item: { ten: normName(ten), hangmuc } });
  }
  recs.forEach(rec => state.pending.push({ op: 'upsert', rec }));
  save(LS.pend, state.pending);
  if (old) { closeModal(); toast('Đã cập nhật: ' + ten + ' ' + fmt(tien) + ' đ', 'ok'); }
  else {
    state.last = { nguoi: nguoi0, loai: recs[0].loai }; save(LS.last, state.last);
    flyNote(tien);
    toast('Đã lưu ' + ten + ' ' + fmt(tien) + ' đ' + (n > 1 ? (chia ? ', chia cho ' + n + ' người' : ' cho mỗi người (' + n + ' người)') : ''), 'ok', { label: 'Hoàn tác', run: () => undoAdd(recs) });
    resetForm(true); if (document.activeElement && document.activeElement.blur) document.activeElement.blur();
  }
  renderAll(); sync(true);
}
/** hoàn tác khoản vừa thêm: chưa gửi thì bỏ khỏi hàng chờ; đang gửi hoặc đã gửi thì xóa trên Sheet (sổ tháng cũng xóa theo) */
function undoAdd(recs) {
  const ids = new Set(recs.map(r => r.id));
  if (!syncing) state.pending = state.pending.filter(p => !(p.op === 'upsert' && ids.has(p.rec.id)));
  recs.forEach(r => { if (syncing || state.server.some(x => x.id === r.id)) state.pending.push({ op: 'delete', id: r.id }); });
  save(LS.pend, state.pending); toast('Đã bỏ khoản vừa lưu', 'ok'); renderAll(); sync(true);
}
async function onDelete() {
  const r = records().find(x => x.id === $('#f-id').value); if (!r) return;
  if (!await ask('Xóa khoản này?', `${r.ten}, ${fmt(r.tien)} đ\n${r.nguoi}, ${r.ngay ? 'ngày ' + fmtD(r.ngay) : monthLabel(r.thang).toLowerCase()}.${conf().ghi_so === false ? '' : '\nÔ tương ứng trên sổ tháng cũng được xóa.'}`, { ok: 'Xóa khoản chi', danger: true })) return;
  closeModal(); queue({ op: 'delete', id: r.id }); toast('Đã xóa: ' + r.ten, 'ok');
}

/* ---------- màu & tiện ích hiển thị ---------- */
// màu người và khoản vay là biến trong styles.css để có bản riêng cho nền sáng / nền tối
const PCOL = { 'Chồng': 'var(--p0)', 'Vợ': 'var(--p1)', 'Jun': 'var(--p2)', 'Putin': 'var(--p3)', 'Út': 'var(--p4)', 'Chung': 'var(--p5)' };
const PAL = ['var(--g0)', 'var(--g1)', 'var(--g2)', 'var(--g3)', 'var(--p0)', 'var(--p1)', 'var(--p2)', 'var(--p3)', 'var(--p4)'];
const pcol = p => PCOL[p] || PAL[Math.max(0, people().indexOf(p)) % PAL.length];
/** màu cố định cho từng hạng mục (giống nhau ở mọi màn): góc màu cách nhau theo tỉ lệ vàng để dễ phân biệt */
const hashStr = t => [...String(t)].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7);
const CAT_COL = {   // chọn tay để các hạng mục chi nhiều có màu dễ phân biệt nhất
  'Đi chợ – siêu thị – thực phẩm': '#3a86ff', 'Đồ gia dụng – nhà bếp – sửa nhà': '#f28e2b', 'Giáo dục – học tập': '#59a14f',
  'Ăn vặt – quán ăn – nhà hàng': '#e15759', 'Nhậu – bia rượu – karaoke': '#8338ec', 'Hiếu hỉ – biếu tặng – cúng lễ – đóng góp': '#edc948',
  'Y tế – sức khỏe': '#00b4d8', 'Điện – nước – điện thoại – mạng': '#9c755f', 'Ăn sáng': '#ff9da7', 'Quần áo – chăm sóc cá nhân': '#ff006e',
  'Sữa – bỉm – đồ dùng em bé': '#a7c957', 'Gia đình – bạn bè': '#b07aa1', 'Phí – dịch vụ – công nghệ': '#76b7b2', 'Xe cộ – đi lại': '#4e79a7',
  'Thuốc lá': '#6a4c93', 'Giải trí – vui chơi – du lịch': '#2ec4b6', 'Ăn uống – Putin & Út': '#d4a373', 'Khác': '#8b93a7', 'Chưa rõ': '#64748b',
};
/** hạng mục có sẵn dùng màu cố định; hạng mục thêm sinh màu theo tên (luôn giống nhau) */
const catCol = c => CAT_COL[c] || `hsl(${hashStr(c) % 360} 65% 58%)`;
const dmy = s => (s ? s.slice(8, 10) + '/' + s.slice(5, 7) : '');
const pc = x => String(x).replace('.', ',') + '%';            // lãi suất 9.8 -> "9,8%"
const pct1 = x => x.toFixed(1).replace('.', ',') + '%';   // 15,3%
const compact = n => (n >= 1e9 ? (n / 1e9).toFixed(2).replace('.', ',') + ' tỷ' : n >= 1e6 ? (n / 1e6).toFixed(1).replace('.', ',') + ' tr' : fmt(n));

/* ---------- danh sách ---------- */
const WD = ['CN', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7'];
const isSheetRef = g => /![A-Z]+\d+$/.test(String(g || '')); // ghi chú tự sinh "Tháng 11/2026!D44" (vị trí ô sổ cũ)
/** một dòng khoản chi. mode: 'nguoi' (đã gom theo người, kèm ngày) | 'ngay' (đã gom theo ngày, kèm người) | 'top' (kèm cả hai) */
function recHtml(r, pend, mode) {
  const kind = r.loai && r.loai !== 'Chung' ? r.loai : '', ngay = r.ngay ? WD[wdOf(r.ngay)] + ' ' + dmy(r.ngay) : monthShort(r.thang);
  const who = mode === 'nguoi' ? '' : dotHtml(r.nguoi) + `<span class="sr">${esc(r.nguoi)}</span>`;
  const note = r.ghichu && !isSheetRef(r.ghichu) ? `<span class="note-t">${esc(r.ghichu)}</span>` : '';
  return `<li class="rec" data-id="${esc(r.id)}" role="button" tabindex="0">${catTile(r.hangmuc)}<div class="body"><span class="t">${esc(r.ten)}</span>${note}<span class="m">${who}<span>${esc(catShort(r.hangmuc))}${mode === 'top' && kind ? ', ' + esc(kind.toLowerCase()) : ''}</span></span></div>
    <div class="amt"><b>${fmt(r.tien)}</b><small${pend.has(r.id) ? ' class="pend">chờ gửi' : '>' + esc(mode === 'ngay' ? kind : ngay)}</small></div></li>`;
}
const emptyHtml = (ic, msg) => `<div class="empty">${icon(ic)}${msg}</div>`;
/** khoản chi của ngày đang chọn, nằm ngay dưới form Nhập */
function renderToday() {
  const t = ngayVal() || todayStr(), rs = records().filter(r => r.ngay === t).reverse(), pend = pendingIds();
  $('#todayTitle').textContent = t === todayStr() ? 'Hôm nay đã chi' : 'Đã chi ngày ' + dmy(t);
  $('#todayTotal').textContent = rs.length ? fmt(rs.reduce((s, r) => s + r.tien, 0)) + ' đ' : '';
  $('#todayList').innerHTML = rs.length ? rs.map(r => recHtml(r, pend, 'ngay')).join('') : `<li class="empty">Chưa có khoản nào. Khoản vừa lưu sẽ hiện ở đây.</li>`;
}
/** các tháng có dữ liệu + tháng hiện tại, mới nhất trước */
function monthsAvailable() {
  const s = new Set(records().map(r => r.thang).filter(Boolean)); s.add(todayStr().slice(0, 7));
  return [...s].sort().reverse();
}
function fillSelect(sel, opts, keepFirst) {
  const cur = sel.value;
  const first = keepFirst ? sel.options[0].outerHTML : '';
  sel.innerHTML = first + opts.map(([v, t]) => `<option value="${esc(v)}">${esc(t)}</option>`).join('');
  if ([...sel.options].some(o => o.value === cur)) sel.value = cur;
}
const monthLabel = m => 'Tháng ' + parseInt(m.slice(5), 10) + '/' + m.slice(0, 4);
const monthShort = m => (m ? +m.slice(5) + '/' + m.slice(0, 4) : '');

/* ----- chọn tháng: nút lùi / tới + lịch 12 tháng có kèm tổng chi ----- */
let dsMonth = todayStr().slice(0, 7);                       // Danh sách: 'YYYY-MM' hoặc '' (tất cả)
let thY = todayStr().slice(0, 4), thM = load('cthn.thmode', 'thang') === 'nam' ? '' : todayStr().slice(0, 7);   // Tổng hợp: năm + tháng ('' = cả năm)
function periodBar(host, label, prev, next) {
  host.innerHTML = `<button type="button" class="step" data-go="${prev || ''}"${prev ? '' : ' disabled'} aria-label="Lùi">${icon('i-left')}</button><button type="button" class="per-l" aria-haspopup="dialog">${label}${icon('i-down')}</button><button type="button" class="step" data-go="${next || ''}"${next ? '' : ' disabled'} aria-label="Tới">${icon('i-right')}</button>`;
}
/** đổi kỳ đang xem: which 'ds' | 'th'; v: 'YYYY-MM', 'YYYY' (cả năm) hoặc '' (tất cả tháng) */
function setPeriod(which, v) {
  if (which === 'ds') { dsMonth = v; renderList(); return; }
  if (which === 'vay') return doiThangVay(v);
  if (v.length === 4) { thY = v; thM = ''; } else { thY = v.slice(0, 4); thM = v; }
  save('cthn.thmode', thM ? 'thang' : 'nam'); thAll = {}; renderSummary();
}
function openPeriod(which) {
  const vay = which === 'vay', now = todayStr().slice(0, 7), p = vay ? '' : which === 'ds' ? dsPerson : $('#th-nguoi').value, cur = vay ? vayThang || now : which === 'ds' ? dsMonth : thM;
  const sums = vay ? new Map([...traThang()].map(([m, v]) => [m, [v]])) : groupSum(records().filter(r => !p || r.nguoi === p), 'thang'), ms = vay ? vayMs() : monthsAvailable(), ys = [...new Set(ms.map(m => m.slice(0, 4)))].sort();
  let y = vay ? cur.slice(0, 4) : which === 'ds' ? (dsMonth || now).slice(0, 4) : thY;
  const box = openModal(vay ? 'Chọn tháng trả nợ' : 'Chọn tháng' + (p ? ' (' + p + ')' : ''), '');
  const draw = () => {
    const i = ys.indexOf(y), tot = [...sums].reduce((a, [m, g]) => a + (m.startsWith(y) ? g[0] : 0), 0), caNam = which === 'ds' ? cur === y : !cur && y === thY;
    box.innerHTML = `<div class="pm-y"><button type="button" class="step" data-y="${ys[i - 1] || ''}"${i > 0 ? '' : ' disabled'} aria-label="Năm trước">${icon('i-left')}</button><b>Năm ${y}</b><button type="button" class="step" data-y="${ys[i + 1] || ''}"${i < ys.length - 1 ? '' : ' disabled'} aria-label="Năm sau">${icon('i-right')}</button></div>
      <div class="pm-g">${Array.from({ length: 12 }, (_, k) => { const m = y + '-' + String(k + 1).padStart(2, '0'), g = sums.get(m), ok = ms.includes(m); return `<button type="button" data-m="${m}" class="${m === cur ? 'on' : ''}${m === now ? ' now' : ''}"${ok ? '' : ' disabled'}><b>Tháng ${k + 1}</b><small>${g ? compact(g[0]) : ok ? 'chưa có' : ''}</small></button>`; }).join('')}</div>
      ${vay ? `<p class="muted pm-t">Trả nợ cả năm ${y}: <b>${compact(tot)}</b></p>` : `<button type="button" class="btn pm-all${caNam ? ' on' : ''}" data-m="${y}">Cả năm ${y}: ${compact(tot)}</button>`}${which === 'ds' ? `<button type="button" class="btn pm-all${cur ? '' : ' on'}" data-m="">Tất cả các tháng</button>` : ''}`;
  };
  draw();
  box.onclick = e => { const b = e.target.closest('button'); if (!b) return; if (b.dataset.y) { y = b.dataset.y; draw(); } else if (b.dataset.m !== undefined) { closeModal(); setPeriod(which, b.dataset.m); } };
}

let dsPerson = '', dsView = load('cthn.dsview', 'nguoi');
const dsLimit = {};
/** vòng tròn người kèm số tiền: dùng để lọc */
function pplAmounts(box, per, cur) {
  keepButtons(box, people().join('|'), () => pplHtml('<small></small>'));
  box.classList.toggle('has', !!cur);
  box.querySelectorAll('button').forEach(b => { const g = per.get(b.dataset.v) || [0, 0], on = cur === b.dataset.v; b.classList.toggle('on', on); b.setAttribute('aria-pressed', on); b.lastElementChild.textContent = g[0] ? compact(g[0]) : '0'; b.setAttribute('aria-label', `${b.dataset.v}: ${fmt(g[0])} đồng, ${g[1]} khoản`); });
}
function renderList() {
  const nam = dsMonth.length === 4, ms = nam ? [...new Set(monthsAvailable().map(x => x.slice(0, 4)))] : monthsAvailable(), i = ms.indexOf(dsMonth);   // dsMonth: 'YYYY-MM', 'YYYY' (cả năm) hoặc '' (tất cả)
  periodBar($('#ds-period'), nam ? 'Cả năm ' + dsMonth : dsMonth ? monthLabel(dsMonth) : 'Tất cả các tháng', i >= 0 ? ms[i + 1] : '', i > 0 ? ms[i - 1] : '');
  const th = dsMonth, hm = $('#ds-hangmuc').value, q = fold($('#ds-tim').value.trim());
  const base = records().filter(r => (!th || (r.thang || '').startsWith(th)) && (!hm || r.hangmuc === hm) && (!q || fold(r.ten).includes(q) || (!isSheetRef(r.ghichu) && fold(r.ghichu || '').includes(q))));
  pplAmounts($('#ds-people'), groupSum(base, 'nguoi'), dsPerson);
  const rs = base.filter(r => !dsPerson || r.nguoi === dsPerson);
  bigNum($('#ds-tong'), rs.reduce((s, r) => s + r.tien, 0));
  $('#ds-dem').textContent = fmt(rs.length);
  $('#ds-clear').hidden = !dsPerson;
  seg($('#ds-view'), 'view', dsView);
  const pend = pendingIds();
  let html = '';
  if (!rs.length) html = syncing && !state.server.length ? '<div class="skel"></div>'.repeat(6)
    : `<div class="card">${emptyHtml('i-search', q || hm || dsPerson ? 'Không có khoản chi nào khớp với bộ lọc.' : 'Chưa có khoản chi nào trong thời gian này. Bấm nút + ở giữa để nhập.')}${q || hm || dsPerson ? '<button type="button" class="more" data-noloc>Bỏ hết bộ lọc</button>' : ''}</div>`;
  else if (dsView === 'nguoi') {
    dsRs = rs; const loc = [q, hm, dsPerson].join('|'); if (loc !== dsLoc) { dsLoc = loc; dsDong.clear(); }
    const co = people().filter(p => rs.some(r => r.nguoi === p)), n = co.filter(p => p !== 'Chung').length;
    html = `${co.length > 1 ? `<div class="ds-all"><span>${n} người${n < co.length ? ' và Chung' : ''}</span><button type="button" class="link" data-mohet></button></div>` : ''}<div class="people-grid">${co.map(p => {
      const g = rs.filter(r => r.nguoi === p), mo = dsMo(p);
      return `<section class="coll nguoi${mo ? ' open' : ''}" style="--pc:${pcol(p)}"><button type="button" class="coll-h" data-nguoi="${esc(p)}" aria-expanded="${mo}">${dotHtml(p)}<span class="coll-t"><b>${esc(p)}</b><small>${fmt(g.length)} khoản</small></span><b class="sum">${fmt(g.reduce((a, r) => a + r.tien, 0))} đ</b>${icon('i-down', 'chev')}</button>
        <div class="coll-b"><div class="coll-i">${mo ? thanNguoi(p) : ''}</div></div></section>`; }).join('')}</div>`;
  } else {
    const tot = new Map(); for (const r of rs) { const k = r.ngay || r.thang; tot.set(k, (tot.get(k) || 0) + r.tien); }
    const lim = dsLimit.ngay || 300, by = new Map();
    for (const r of [...rs].sort(dsSort).slice(0, lim)) { const k = r.ngay || r.thang; by.has(k) ? by.get(k).push(r) : by.set(k, [r]); }
    html = [...by].map(([k, list]) => `<div class="dayh" data-day="${k}"><span>${k.length > 7 ? dayTitle(k) : `<b>${monthLabel(k)}</b>, sổ cũ không ghi ngày`}</span><b class="sum">${fmt(tot.get(k))}</b></div><ul class="group rec-list">${list.map(r => recHtml(r, pend, 'ngay')).join('')}</ul>`).join('')
      + (rs.length > lim ? `<div class="card flush"><button type="button" class="more" data-more="ngay">Hiện thêm (còn ${rs.length - lim} khoản)</button></div>` : '');
  }
  $('#dsList').innerHTML = html; nhanMoHet();
}
/* Danh sách theo người: mỗi người một mục thu gọn được. Bình thường nhớ mục đang mở (khóa 'ds-<tên>' trong collOpen);
   đang lọc hoặc tìm thì mở sẵn hết để thấy ngay kết quả, đóng mục nào chỉ tính cho lần lọc đó */
let dsRs = [], dsLoc = '||'; const dsDong = new Set();
const dsSort = (a, b) => (b.ngay || b.thang).localeCompare(a.ngay || a.thang) || (a.id < b.id ? 1 : -1);
const dsMo = p => (dsLoc === '||' ? collOpen.has('ds-' + p) : !dsDong.has(p));
/** khoản chi của một người, chia theo loại (Sinh hoạt, Phát sinh) giống hai cột trên sổ tháng */
function thanNguoi(p) {
  const pend = pendingIds(), list = dsRs.filter(r => r.nguoi === p).sort(dsSort), lim = dsLimit[p] || 80, g = groupSum(list, 'loai');
  const loai = ['Sinh hoạt', 'Phát sinh', 'Chung'].filter(k => g.has(k)).concat([...g.keys()].filter(k => !['Sinh hoạt', 'Phát sinh', 'Chung'].includes(k))), hien = new Set(list.slice(0, lim));
  return loai.map(k => { const ds = list.filter(r => r.loai === k && hien.has(r));
    return `${k === 'Chung' && loai.length === 1 ? '' : `<div class="loai"><span>${esc(k || 'Khác')}</span><small>${g.get(k)[1]} khoản</small><b>${fmt(g.get(k)[0])}</b></div>`}<ul class="rec-list">${ds.map(r => recHtml(r, pend, 'nguoi')).join('')}</ul>`; }).join('')
    + (list.length > lim ? `<button type="button" class="more" data-more="${esc(p)}">Hiện thêm (còn ${list.length - lim} khoản)</button>` : '');
}
/** mở / đóng mục của một người (mo bỏ trống: đảo trạng thái) */
function moNguoi(sec, mo) {
  const p = sec.querySelector('.coll-h').dataset.nguoi, dang = sec.classList.contains('open'); if (mo === undefined) mo = !dang; if (mo === dang) return;
  if (mo) sec.querySelector('.coll-i').innerHTML = thanNguoi(p);
  setColl(sec, mo);
  if (dsLoc === '||') { mo ? collOpen.add('ds-' + p) : collOpen.delete('ds-' + p); save('cthn.coll', [...collOpen]); } else mo ? dsDong.delete(p) : dsDong.add(p);
}
function nhanMoHet() { const b = $('#dsList [data-mohet]'); if (b) b.textContent = $('#dsList .nguoi:not(.open)') ? 'Mở hết' : 'Thu gọn hết'; }
/** "Hôm nay, thứ bảy 26/12" */
function dayTitle(d) {
  const n = daysTo(d), gan = n === 0 ? 'Hôm nay' : n === -1 ? 'Hôm qua' : '', w = WDF[wdOf(d)], nam = d.slice(0, 4) === todayStr().slice(0, 4) ? '' : '/' + d.slice(0, 4);
  return gan ? `<b>${gan}</b>, ${w.toLowerCase()} ${dmy(d)}` : `<b>${w}</b> ${dmy(d)}${nam}`;
}
/** mở Danh sách với bộ lọc cho trước; day: cuộn tới đúng ngày */
function goList(o) {
  dsPerson = o.nguoi || ''; dsMonth = o.thang || ''; $('#ds-hangmuc').value = o.hangmuc || ''; $('#ds-tim').value = '';
  if (o.day) dsView = 'ngay';
  showTab('tab-ds');
  if (o.day) { const h = document.querySelector(`.dayh[data-day="${o.day}"]`); if (h) window.scrollTo({ top: h.getBoundingClientRect().top + scrollY - $('#topbar').offsetHeight - 6 }); }
}

/* ---------- hiệu ứng biểu đồ ----------
 * Chỉ chạy khi số liệu đổi hoặc khi vừa mở tab; đồng bộ nền mà số không đổi thì không chạy lại cho đỡ rối mắt. */
const animSig = new Map();
function anim(el, sig) {
  const k = el.id || el, ch = animSig.get(k) !== sig; animSig.set(k, sig);
  el.classList.remove('anim'); if (ch && !reduceMotion()) { void el.offsetWidth; el.classList.add('anim'); }
  [...el.children].forEach((c, i) => c.style.setProperty('--i', i));
  return ch;
}
/** số lớn đầu màn: chạy từ số đang hiện sang số mới; số càng dài chữ càng nhỏ lại cho vừa bề ngang. now: đổi ngay */
function bigNum(el, to, now) {
  const from = el._v || 0, t0 = performance.now(), D = 600; el._v = to; cancelAnimationFrame(el._r);
  el.className = 'num' + (Math.max(from, to) >= 1e10 ? ' s' : Math.max(from, to) >= 1e9 ? ' m' : '');
  if (now || from === to || reduceMotion()) { el.textContent = fmt(to) + ' đ'; return; }
  const step = t => { const p = Math.min(1, Math.max(0, (t - t0) / D)), e = 1 - Math.pow(1 - p, 4); el.textContent = fmt(from + (to - from) * e) + ' đ'; if (p < 1) el._r = requestAnimationFrame(step); };
  el._r = requestAnimationFrame(step);
}

/* ---------- tổng hợp ---------- */
/** thanh ngang có icon. rows: [{ key, label, lead (icon), v, extra, ratio (so với ngân sách), color }] */
function bars(el, rows, total, onClick) {
  const max = Math.max(1, ...rows.map(r => r.v));
  el.innerHTML = rows.length ? rows.map(r => { const st = r.ratio > 1 ? 'over' : r.ratio >= .9 ? 'warn' : '';
    return `<button type="button" class="bar" data-k="${esc(r.key)}" style="--bc:${r.color}">${r.lead}<span class="nm">${esc(r.label)}<small${r.ratio ? ` class="bud-t ${st}"` : ''}>${esc(r.extra)}</small></span>
      <span class="v">${fmt(r.v)}<small>${total ? pct1(r.v / total * 100) : ''}</small></span><span class="track"><span class="fill ${st}" style="width:${(r.ratio ? Math.min(100, r.ratio * 100) : r.v / max * 100).toFixed(1)}%"></span></span></button>`; }).join('')
    : emptyHtml('i-chart', 'Chưa có dữ liệu');
  el.onclick = e => { const b = e.target.closest('.bar'); if (b && onClick) onClick(b.dataset.k); };
  anim(el, rows.map(r => r.key + ':' + r.v).join('|'));
}
/** 2–3 vạch chia tròn số cho trục: 3.100.000 -> 1 tr, 2 tr, 3 tr */
function vach(max) {
  const mu = Math.pow(10, Math.floor(Math.log10(max || 1))), st = [.2, .25, .5, 1, 2, 2.5, 5].map(x => x * mu).find(s => max / s < 4) || mu * 5, out = [];
  for (let v = st; v <= max; v += st) out.push(v);
  return out;
}
/** biểu đồ cột dọc. rows: [{ key, label, short, v, cur, lb }]; o: { onSel(row | null), pick(row), showVal, avg, avgLbl, color, cap }
 *  chạm hoặc vuốt ngang để xem từng cột; số của cột hiện ở số lớn phía trên */
function vbars(el, rows, o) {
  const mx = Math.max(1, ...rows.map(r => r.v), o.avg || 0), tr = v => (v >= 1e6 ? (v / 1e6).toFixed(v >= 1e8 ? 0 : 1).replace('.', ',') : v ? '<1' : '');
  el.innerHTML = `<div class="vb-plot" style="--bcol:${o.color || 'var(--ac)'}" role="img" aria-label="${esc(o.aria || '')}">${o.showVal ? '' : `<div class="vb-grid">${vach(mx).map(v => `<i style="--y:${(v / mx).toFixed(3)}"><em>${compact(v).replace(',0 ', ' ')}</em></i>`).join('')}</div>`}
    ${o.avg ? `<div class="vb-avg" style="--y:${(o.avg / mx).toFixed(3)}"></div>` : ''}
    <div class="vb-wrap${rows.length > 12 ? ' many' : ''}" id="${el.id}-w">${rows.map((r, i) => `<div class="vb${r.cur ? ' cur' : ''}${r.v ? '' : ' zero'}${r.lb ? ' lb' : ''}" data-i="${i}" title="${esc(r.label)}: ${fmt(r.v)} đ">${o.showVal ? `<em>${tr(r.v)}</em>` : ''}<i style="--h:${(r.v / mx).toFixed(3)}"></i><small>${esc(r.short)}</small></div>`).join('')}</div></div>
    ${o.cap ? `<p class="vb-cap">${o.cap}</p>` : ''}`;
  const plot = el.firstElementChild, wrap = plot.querySelector('.vb-wrap'), cols = [...wrap.children]; let cur = null, x0 = 0, y0 = 0, keo = false;
  const at = x => { const r = wrap.getBoundingClientRect(); return cols[Math.max(0, Math.min(cols.length - 1, Math.floor((x - r.left) / r.width * cols.length)))]; };
  const sel = b => { if (cur === b) return; cur = b; cols.forEach(c => c.classList.toggle('sel', c === b)); wrap.classList.toggle('sel-on', !!b); o.onSel(b ? rows[+b.dataset.i] : null); };
  const chuot = matchMedia('(hover: hover) and (pointer: fine)').matches;
  plot.addEventListener('touchstart', e => { x0 = e.touches[0].clientX; y0 = e.touches[0].clientY; keo = false; }, { passive: true });
  plot.addEventListener('touchmove', e => { const t = e.touches[0]; if (!keo && Math.abs(t.clientX - x0) > 8 && Math.abs(t.clientX - x0) > Math.abs(t.clientY - y0)) keo = true; if (keo) sel(at(t.clientX)); }, { passive: true });
  plot.onclick = e => { if (keo) { keo = false; return; } const b = at(e.clientX); if (o.pick && (chuot || o.showVal)) return o.pick(rows[+b.dataset.i]); sel(cur === b ? null : b); };
  if (chuot) { plot.onmousemove = e => sel(at(e.clientX)); plot.onmouseleave = () => sel(null); }
  anim(wrap, rows.map(r => r.v).join('|'));
}
/** biểu đồ tròn: 5 hạng mục lớn nhất + phần còn lại, kèm chú thích; chạm để xem tỉ lệ từng phần */
function donut(el, rows, total) {
  const has = rows.filter(r => r.v > 0), top = has.length > 6 ? has.slice(0, 5) : has;
  if (has.length > 6) top.push({ label: 'Còn lại', v: has.slice(5).reduce((a, r) => a + r.v, 0), color: '#8b93a7' });
  if (!total) { el.innerHTML = ''; return; }
  const R = 74, C = 2 * Math.PI * R, gap = top.length > 1 ? 3 : 0, pt = v => { const x = v / total * 100; return x < 1 ? '<1%' : Math.round(x) + '%'; }; let off = 0;
  const segs = top.map((r, i) => { const len = r.v / total * C, d = Math.max(1, len - gap), s = `<circle data-i="${i}" cx="100" cy="100" r="${R}" fill="none" stroke="${r.color}" stroke-width="24" stroke-dasharray="${d.toFixed(2)} ${(C - d).toFixed(2)}" stroke-dashoffset="${(-off).toFixed(2)}" transform="rotate(-90 100 100)"/>`; off += len; return s; }).join('');
  el.innerHTML = `<svg class="dn" viewBox="0 0 200 200" role="img" aria-label="Tỉ lệ chi tiêu theo hạng mục"><defs><mask id="dmask"><circle class="dsweep" cx="100" cy="100" r="${R}" fill="none" stroke="#fff" stroke-width="40" stroke-dasharray="${C.toFixed(2)}" style="--c:${C.toFixed(2)}" transform="rotate(-90 100 100)"/></mask></defs>
    <circle cx="100" cy="100" r="${R}" fill="none" stroke="var(--fill)" stroke-width="24"/><g class="dsegs" mask="url(#dmask)">${segs}</g><text x="100" y="107" class="donut-c"></text><text x="100" y="128" class="donut-s"></text></svg>
    <div class="dleg">${top.map((r, i) => `<button type="button" data-i="${i}" aria-pressed="false"><i style="--c:${r.color}"></i><span>${esc(catShort(r.label))}</span><b>${pt(r.v)}</b></button>`).join('')}</div>`;
  const c = el.querySelector('.donut-c'), s = el.querySelector('.donut-s'), g = el.querySelector('.dsegs'); let cur = -1;
  const show = i => { cur = i; g.classList.toggle('has', i >= 0); el.querySelectorAll('[data-i]').forEach(x => { const on = +x.dataset.i === i; x.classList.toggle('on', on); if (x.tagName === 'BUTTON') x.setAttribute('aria-pressed', on); }); c.textContent = compact(i < 0 ? total : top[i].v); s.textContent = i < 0 ? 'tổng chi' : pt(top[i].v); };
  show(-1);
  el.onclick = e => { const x = e.target.closest('[data-i]'); if (x) show(+x.dataset.i === cur ? -1 : +x.dataset.i); };
}
function groupSum(rs, key) {
  const m = new Map();
  for (const r of rs) { const k = typeof key === 'function' ? key(r) : r[key]; const g = m.get(k) || [0, 0]; g[0] += r.tien; g[1]++; m.set(k, g); }
  return m;
}
/** % thay đổi, kèm mũi tên; tăng chi = đỏ, giảm chi = xanh */
function delta(now, before, label) {
  if (!before) return '';
  const d = (now - before) / before * 100, up = d >= 0;
  return `<span><span class="dl ${up ? 'up' : 'down'}">${up ? '▲' : '▼'} ${Math.abs(d).toFixed(Math.abs(d) < 10 ? 1 : 0).replace('.', ',')}%</span> ${label}</span>`;
}
let thAll = {};   // danh sách nào đang mở hết: { hm, top }
/** số lớn đầu tab Tổng hợp. o: { l: nhãn, v: số tiền, s: dòng dưới, link: [chữ, hàm] } */
function thHero(o, now) {
  $('#th-l').textContent = o.l; bigNum($('#th-n'), o.v, now);
  const s = $('#th-s'); s.innerHTML = (o.s || '') + (o.link ? `<button type="button" class="link">${esc(o.link[0])}</button>` : ''); const b = s.querySelector('.link'); if (b) b.onclick = o.link[1];
}
function renderSummary() {
  const all = records(), today = todayStr(), thisY = today.slice(0, 4), thisM = today.slice(0, 7), ms = monthsAvailable(), years = [...new Set(ms.map(x => x.slice(0, 4)))].sort();
  if (!years.includes(thY)) { thY = thisY; thM = thM && thisM; }
  if (thM && !ms.includes(thM)) thM = thisM;
  const y = thY, m = thM, iM = ms.indexOf(m), iY = years.indexOf(y);
  if (m) periodBar($('#th-period'), monthLabel(m), ms[iM + 1], ms[iM - 1]); else periodBar($('#th-period'), 'Cả năm ' + y, years[iY - 1], years[iY + 1]);
  fillSelect($('#th-nguoi'), [['', 'Cả nhà'], ...people().map(x => [x, x])]);
  const p = $('#th-nguoi').value;
  const byP = r => !p || r.nguoi === p;
  const rs = all.filter(r => (r.thang || '').startsWith(y) && (!m || r.thang === m) && byP(r));
  const total = rs.reduce((a, r) => a + r.tien, 0);
  const sumIf = f => all.reduce((a, r) => a + (byP(r) && f(r) ? r.tien : 0), 0);

  // bình quân + so sánh cùng kỳ
  const dim = m ? new Date(+m.slice(0, 4), +m.slice(5), 0).getDate() : 0;
  let avg, cmp = '';
  if (m) {
    avg = total / (m === thisM ? +today.slice(8) : dim);
    const pm = addMonth(m, -1);
    cmp = delta(total, sumIf(r => r.thang === pm), 'so với tháng ' + +pm.slice(5) + (m === thisM ? ' (tháng này chưa hết)' : ''));
  } else {
    avg = total / (new Set(rs.map(r => r.thang)).size || 1);
    const lastM = y === thisY ? thisM.slice(5) : '12', py = String(+y - 1);
    cmp = delta(total, sumIf(r => r.thang >= py + '-01' && r.thang <= py + '-' + lastM), y === thisY && +lastM < 12 ? `so với ${+lastM} tháng đầu ${py}` : 'so với năm ' + py);
  }
  const goc = { l: 'Tổng chi tiêu' + (p ? ' của ' + p : ''), v: total, s: cmp, link: m ? ['Cả năm ' + y, () => setPeriod('th', y)] : null };
  thHero(goc);

  // biểu đồ: theo ngày của tháng, hoặc theo tháng của năm
  const chart = $('#th-thang-bars'), color = p ? pcol(p) : 'var(--ac)'; let cao = null;
  if (m) {
    const g = groupSum(rs.filter(r => r.ngay), 'ngay'), noDay = rs.filter(r => !r.ngay).reduce((a, r) => a + r.tien, 0);
    const days = Array.from({ length: dim }, (_, i) => { const d = m + '-' + String(i + 1).padStart(2, '0'), x = g.get(d) || [0, 0]; return { key: d, label: WDF[wdOf(d)] + ' ' + dmy(d), short: String(i + 1), v: x[0], n: x[1], cur: d === today, lb: i === 0 || (i + 1) % 5 === 0 }; });
    cao = days.reduce((a, d) => (d.v > (a ? a.v : 0) ? d : a), null);
    if (g.size) vbars(chart, days, { color, avg: noDay ? 0 : avg, aria: `Chi tiêu từng ngày ${monthLabel(m)}`, cap: noDay ? `Có ${fmt(noDay)} đ từ sổ cũ không ghi ngày, không hiện trên biểu đồ.` : 'Chạm hoặc vuốt để xem từng ngày',
      pick: d => goList({ thang: m, nguoi: p, day: d.key }),
      onSel: d => (d ? thHero({ l: d.label, v: d.v, s: `<span>${d.n ? d.n + ' khoản' : 'Không chi'}</span>`, link: d.n ? ['Xem các khoản này', () => goList({ thang: m, nguoi: p, day: d.key })] : null }, true) : thHero(goc, true)) });
    else { chart.innerHTML = `<p class="vb-cap">${total ? 'Sổ cũ không ghi ngày nên không có biểu đồ theo ngày.' : 'Tháng này chưa có khoản chi nào.'}</p>`; animSig.delete(chart.id + '-w'); }
  } else {
    const g = groupSum(rs, 'thang');
    const mons = Array.from({ length: 12 }, (_, i) => { const mm = y + '-' + String(i + 1).padStart(2, '0'), x = g.get(mm) || [0, 0]; return { key: mm, label: 'Tháng ' + (i + 1) + '/' + y, short: 'T' + (i + 1), v: x[0], n: x[1], cur: mm === thisM }; });
    cao = mons.reduce((a, d) => (d.v > (a ? a.v : 0) ? d : a), null);
    vbars(chart, mons, { color, showVal: true, avg, aria: 'Chi tiêu từng tháng năm ' + y, cap: 'Số trên cột: triệu đồng. Chạm vào cột để mở tháng đó.',
      pick: d => ms.includes(d.key) && setPeriod('th', d.key), onSel: d => (d ? thHero({ l: d.label, v: d.v, s: `<span>${d.n} khoản</span>`, link: d.n ? ['Mở tháng này', () => setPeriod('th', d.key)] : null }, true) : thHero(goc, true)) });
  }
  $('#th-facts').innerHTML = `<div style="flex-grow:1.42"><dt>${chart.querySelector('.vb-avg') ? '<i class="dash"></i>' : ''}Trung bình ${m ? 'ngày' : 'tháng'}</dt><dd>${fmt(avg)} đ</dd></div><div style="flex-grow:.76"><dt>Số khoản</dt><dd>${fmt(rs.length)}</dd></div>${cao ? `<div style="flex-grow:1.24"><dt>Cao nhất, ${m ? dmy(cao.key) : cao.short}</dt><dd>${fmt(cao.v)} đ</dd></div>` : ''}`;

  // tiền ra: chi tiêu + trả nợ theo lịch các khoản vay
  const loans = conf().loans || [], fc = $('#th-flow-card'); fc.hidden = !(loans.length && !p);
  if (!fc.hidden) {
    const gs = debtByGroup(loans, y, m), parts = [{ l: 'Chi tiêu', v: total, c: 'var(--ac)' }, ...gs.map((g, j) => ({ l: 'Trả nợ ' + g.short, v: g.goc + g.lai, c: GCOL[j % GCOL.length], s: `gốc ${fmt(g.goc)}, lãi ${fmt(g.lai)}` }))], sum = parts.reduce((a, x) => a + x.v, 0), no = gs.reduce((a, g) => a + g.duNo, 0);
    $('#th-flow-title').textContent = m ? 'Tiền ra tháng ' + +m.slice(5) : 'Tiền ra năm ' + y; $('#th-flow-sum').textContent = fmt(sum) + ' đ';
    $('#th-flow').innerHTML = `${sum ? `<div class="stack" aria-hidden="true">${parts.filter(x => x.v > 0).map((x, k) => `<i style="--w:${Math.max(.02, x.v / sum).toFixed(4)};--c:${x.c};--k:${k}">${x.v / sum >= .13 ? Math.round(x.v / sum * 100) + '%' : ''}</i>`).join('')}</div>` : ''}
      <div class="legend">${parts.map(x => `<div><i style="--c:${x.c}"></i><span>${esc(x.l)}${x.s ? `<small>${x.s}</small>` : ''}</span><b>${fmt(x.v)}</b></div>`).join('')}<div><span>Dư nợ hiện tại <b>${compact(no)}</b></span><button type="button" class="link" data-th-no>Xem nợ vay</button></div></div>`;
    anim($('#th-flow'), parts.map(x => x.v).join('|'));
  }

  // theo hạng mục
  const bud = m && !p ? conf().budgets || {} : {};
  const cats = [...groupSum(rs, 'hangmuc')].sort((a, b) => b[1][0] - a[1][0]);
  const row = (c, v, n) => ({ key: c, label: c, lead: catTile(c), v, extra: (n ? n + ' khoản' : 'chưa chi') + (bud[c] ? `, ${v > bud[c] ? 'vượt' : 'ngân sách'} ${v > bud[c] ? Math.round((v / bud[c] - 1) * 100) + '% ngân sách ' : ''}${fmt(bud[c])}` : ''), ratio: bud[c] ? Math.max(.001, v / bud[c]) : 0, color: catCol(c) });
  const catRows = cats.map(([c, g]) => row(c, g[0], g[1]));
  Object.keys(bud).forEach(c => { if (bud[c] && !catRows.some(r => r.key === c)) catRows.push(row(c, 0, 0)); });
  donut($('#th-donut'), catRows, total);
  anim($('#th-donut'), total + '|' + catRows.slice(0, 6).map(r => r.v).join('|'));
  const gonHm = !thAll.hm && catRows.length > 7;
  bars($('#th-hangmuc'), gonHm ? catRows.slice(0, 6) : catRows, total, c => goList({ hangmuc: c, nguoi: p, thang: m || y }));
  const mh = $('#th-hm-more'); mh.hidden = !gonHm; mh.textContent = `Xem đủ ${catRows.length} hạng mục`;

  // theo người; đang lọc một người thì chia theo loại
  const ppl = people();
  $('#th-nguoi-title').textContent = p ? p + ' chi theo loại' : 'Theo người';
  if (p) bars($('#th-nguoi-bars'), [...groupSum(rs, 'loai')].map(([k, g]) => ({ key: k, label: k, lead: dotHtml(p), v: g[0], extra: g[1] + ' khoản', color: pcol(p) })), total, () => goList({ nguoi: p, thang: m || y }));
  else bars($('#th-nguoi-bars'), [...groupSum(rs, 'nguoi')].sort((a, b) => ppl.indexOf(a[0]) - ppl.indexOf(b[0])).map(([n, g]) => ({ key: n, label: n, lead: dotHtml(n), v: g[0], extra: g[1] + ' khoản', color: pcol(n) })), total, n => goList({ nguoi: n, thang: m || y }));

  renderCompare();
  const pend = pendingIds(), top = [...rs].sort((a, b) => b.tien - a.tien).slice(0, 10), gonTop = !thAll.top && top.length > 5, mt = $('#th-top-more');
  $('#th-top').innerHTML = (gonTop ? top.slice(0, 5) : top).map(r => recHtml(r, pend, 'top')).join('') || `<li>${emptyHtml('i-list', 'Chưa có dữ liệu')}</li>`;
  mt.hidden = !gonTop; mt.textContent = `Xem đủ ${top.length} khoản lớn nhất`;
}

/* ---------- cài đặt, nạp dữ liệu, xuất CSV ---------- */
const cfgUrlErr = v => (!v ? 'Dán địa chỉ Web App vào đây' : /^https:\/\/script\.google\.com\/(a\/[^/]+\/)?macros\/s\/[\w-]{20,}\/exec$/.test(v) || /^http:\/\/(localhost|127\.0\.0\.1):\d+\/exec$/.test(v) ? ''
  : /\/dev$/.test(v) ? 'Đây là link thử (/dev). Lấy link kết thúc bằng /exec ở Triển khai, Quản lý triển khai' : 'Sai địa chỉ: phải dạng https://script.google.com/macros/s/…/exec');
const cfgKeyErr = v => (!v ? 'Nhập mã bí mật SECRET' : v !== v.trim() ? 'Có khoảng trắng ở đầu hoặc cuối, xóa đi' : '');
/** nút và lời nhắc chuyển kết nối sang app khác */
function renderCfgTip() {
  const co = !!(state.cfg.url && state.cfg.key); $('#cfgCopy').hidden = !co;
  $('#cfgTip').textContent = co ? 'Cài lại app hoặc dùng thêm máy: bấm Chép cả hai, sang app kia dán vào một trong hai ô.' : 'Đang dùng app ở nơi khác thì vào Cài đặt bên đó bấm Chép cả hai, rồi dán vào một trong hai ô này.';
}
/** hiện hoặc ẩn mã bí mật; tự ẩn khi rời tab Cài đặt hoặc cất app */
function hienMa(on) {
  const b = $('#keyEye'); $('#cfg-key').type = on ? 'text' : 'password'; b.setAttribute('aria-pressed', on); b.setAttribute('aria-label', on ? 'Ẩn mã' : 'Hiện mã');
  b.querySelector('use').setAttribute('href', on ? '#i-eyeoff' : '#i-eye');
}
async function chepCfg(text, msg) { const ok = await chep(text); hien(ok ? msg : 'Máy không cho chép. Bấm hình con mắt, giữ vào mã rồi chọn Sao chép', ok ? 'ok' : 'err'); }
/** chữ chép từ nút "Chép cả hai" gồm địa chỉ và mã: tách ra để điền vào hai ô; không phải dạng đó thì trả về null */
function tachCfg(t) { const m = /(https:\/\/script\.google\.com\/\S+\/exec)\s+(\S[^\r\n]*)/.exec(t || ''); return m && { url: m[1], key: m[2].trim() }; }
async function saveConfig() {
  const ui = $('#cfg-url'), ki = $('#cfg-key'), url = ui.value.trim(), key = ki.value, info = $('#cfg-info'), b = $('#cfg-save');
  if (!vShow(ui.closest('.coll-i'), [[ui, cfgUrlErr(url)], [ki, cfgKeyErr(key)]])) return;
  state.cfg = { url, key };
  save(LS.cfg, state.cfg);
  b.disabled = true; info.className = 'muted'; info.textContent = 'Đang kiểm tra kết nối…';
  try { await apiGet({ action: 'ping' }); info.className = 'muted ok-text'; info.textContent = 'Kết nối thành công.'; await sync(); }
  catch (e) { info.className = 'muted err-text'; info.textContent = 'Không kết nối được: ' + (/failed to fetch|load failed/i.test(e.message) ? 'kiểm tra mạng và đường dẫn /exec' : e.message) + '.'; }
  finally { b.disabled = false; }
}
async function importSeed(file) {
  const info = $('#seedInfo');
  if (!state.cfg.url) { toast('Cấu hình Google Sheet trước', 'err'); return; }
  if (file.size > 30e6) { info.className = 'muted err-text'; info.textContent = 'File quá lớn (trên 30 MB), kiểm tra lại có đúng file dữ liệu không.'; return; }
  let data;
  try { data = JSON.parse(await file.text()); } catch (e) { info.textContent = 'File không đúng định dạng JSON.'; info.className = 'muted err-text'; return; }
  if (!data || !Array.isArray(data.records)) { info.textContent = 'File không có danh sách khoản chi (records).'; info.className = 'muted err-text'; return; }
  const bad = data.records.map((r, i) => [r, i]).filter(([r]) => !r || !r.id || !r.ten || !r.nguoi || !(Number.isFinite(+r.tien) && +r.tien > 0)
    || !((r.ngay && V.isDate(r.ngay)) || (!r.ngay && V.isMonth(r.thang))));
  if (bad.length) { info.className = 'muted err-text'; info.textContent = `File có ${fmt(bad.length)} khoản sai dữ liệu (thiếu id/tên/người, số tiền ≤ 0 hoặc ngày sai), ví dụ dòng ${bad.slice(0, 3).map(x => x[1] + 1).join(', ')}. Chưa nạp gì.`; return; }
  if (data.phanloai && !Array.isArray(data.phanloai)) { info.className = 'muted err-text'; info.textContent = 'Mục phanloai trong file phải là danh sách.'; return; }
  info.className = 'muted'; info.textContent = 'Đang nạp ' + fmt(data.records.length) + ' khoản…';
  const recs = data.records || [], maps = data.phanloai || [];
  const prog = $('#seedProg'); prog.hidden = false; const bar = prog.firstElementChild;
  const B = 250, steps = Math.ceil(recs.length / B) + Math.ceil(maps.length / B);
  let done = 0;
  try {
    for (const [name, value] of Object.entries(data.config || {})) await apiPost({ action: 'setConfig', name, value });
    for (let i = 0; i < maps.length; i += B) { await apiPost({ action: 'setMap', items: maps.slice(i, i + B) }); bar.style.width = (++done / steps * 100) + '%'; }
    for (let i = 0; i < recs.length; i += B) { await apiPost({ action: 'upsert', records: recs.slice(i, i + B), noBook: true }); bar.style.width = (++done / steps * 100) + '%'; }
    const msg = 'Đã nạp ' + fmt(recs.length) + ' khoản và ' + fmt(maps.length) + ' tên phân loại lúc ' + new Date().toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' }) + '.';
    toast(msg, 'ok'); info.className = 'muted ok-text'; info.textContent = msg;
    await sync(true, true);
  } catch (e) { toast('Nạp dữ liệu lỗi: ' + e.message, 'err'); info.className = 'muted err-text'; info.textContent = 'Lỗi: ' + e.message + '. Có thể nạp lại, không bị trùng.'; }
}
function exportCsv() {
  const cols = ['ngay', 'thang', 'nguoi', 'loai', 'ten', 'tien', 'hangmuc', 'ghichu'];
  const lines = [cols.join(',')].concat(records().sort((a, b) => (a.ngay || a.thang).localeCompare(b.ngay || b.thang))
    .map(r => cols.map(c => '"' + String(r[c] ?? '').replace(/"/g, '""') + '"').join(',')));
  const blob = new Blob(['﻿' + lines.join('\n')], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = 'chi-tieu-' + todayStr() + '.csv'; a.click();
}

/* ---------- cảnh báo ở đầu trang Nhập: gọn một dòng, bấm để mở đủ ---------- */
let alertsOpen = false;
/** ẩn những cảnh báo đã biết tới hết hôm nay; có cảnh báo mới (hoặc chuyển từ sắp hết sang vượt) thì hiện lại */
const alertHid = () => { const h = load('cthn.alerthid', {}); return h.d === todayStr() ? h.k || [] : []; };
function renderAlerts() {
  const today = todayStr(), c = conf(), out = [];
  for (const l of c.loans || []) {
    let s; try { s = LoanEngine.schedule(l, today); } catch (e) { continue; }
    const k = s.ky_toi; if (!k) continue;
    const truoc = l.nhac_truoc === '' || l.nhac_truoc == null ? 5 : +l.nhac_truoc;
    if (s.con_ngay <= truoc) {
      const khi = s.con_ngay === 0 ? 'hôm nay' : `còn ${s.con_ngay} ngày`, ten = baseName(l.ten);
      out.push({ k: 'vay:' + l.id + ':' + k.ngay + ':' + (s.con_ngay <= 1), red: s.con_ngay <= 1, ic: 'i-bank', gon: `${esc(ten)} đến hạn ${khi}: ${fmt(k.tong)} đ`, du: `<b>${esc(ten)}</b> đến hạn ${fmtD(k.ngay)} (${khi}): gốc ${fmt(k.goc)} + lãi ${fmt(k.lai)} = <b>${fmt(k.tong)} đ</b>` });
    }
  }
  const bud = c.budgets || {}, month = today.slice(0, 7), spent = {};
  for (const r of records()) if (r.thang === month) spent[r.hangmuc] = (spent[r.hangmuc] || 0) + r.tien;
  for (const [cat, b] of Object.entries(bud)) {
    if (!b) continue; const v = spent[cat] || 0, vuot = v > b;
    if (v >= b * 0.9) out.push({ k: 'ns:' + cat + ':' + vuot, red: vuot, ic: 'i-wallet', gon: `${esc(catShort(cat))}: ${vuot ? 'vượt ngân sách' : 'sắp hết ngân sách'} (${Math.round(v / b * 100)}%)`, du: `<b>${esc(cat)}</b>: ${vuot ? 'vượt' : 'sắp hết'} ngân sách tháng, đã chi ${fmt(v)} trên ${fmt(b)} đ (${Math.round(v / b * 100)}%)` });
  }
  const hid = alertHid(), ds = out.filter(a => !hid.includes(a.k)).sort((a, b) => b.red - a.red);
  const line = (a, full, more) => `<button type="button" class="strip${a.red ? ' red' : ''}${full ? '' : ' one'}" aria-expanded="${full}">${icon(a.ic)}<span>${full ? a.du : a.gon}</span>${more ? `<em>+${more}</em>` : ''}${full ? '' : icon('i-down', 'chev')}</button>`;
  if (!ds.length) alertsOpen = false;
  $('#alerts').dataset.k = JSON.stringify(ds.map(a => a.k));
  $('#alerts').innerHTML = !ds.length ? '' : alertsOpen ? ds.map(a => line(a, true)).join('') + '<button type="button" class="strip-x" data-an>Đã biết, ẩn đến ngày mai</button>' : line(ds[0], false, ds.length - 1);
}
const fmtD = s => s ? s.slice(8, 10) + '/' + s.slice(5, 7) + '/' + s.slice(0, 4) : '';

/* ---------- khung trượt dùng chung ---------- */
let modalAfter = null, modalSig = '';
/** chụp giá trị các ô trong khung để biết có thay đổi chưa lưu hay không */
const sigModal = () => { const b = $('#modalBody'); return [...b.querySelectorAll('input:not([type=search]), select')].map(i => (i.type === 'checkbox' ? i.checked : i.value)).join('|') + (b.contains($('#form')) ? state.form.nguois.join() + state.form.loai : ''); };
const markClean = () => { modalSig = sigModal(); };
/** trả nội dung mượn (form nhập) về chỗ cũ; chạy một lần, khi khung đóng xong hoặc ngay trước khi mở khung khác */
function traNode() { if (modalAfter) { const f = modalAfter; modalAfter = null; f(); } }
function openModal(title, html) {
  const m = $('#modal'), box = m.querySelector('.modal-box'), body = $('#modalBody');
  traNode();
  $('#modalTitle').textContent = title; body.innerHTML = html; body.scrollTop = 0; body.onclick = null;
  sheetIn(m, box); document.body.classList.add('lock'); markClean();
  const f = body.querySelector('input:not([type=checkbox]), select');
  if (f && !matchMedia('(pointer: coarse)').matches) f.focus({ preventScroll: true }); else $('#modalX').focus({ preventScroll: true });
  return body;
}
/** đưa một khối có sẵn (form Nhập) vào khung trượt; đóng khung thì trả về chỗ cũ */
function openNode(title, node, after) {
  traNode();
  const home = node.parentNode; openModal(title, '').appendChild(node);
  modalAfter = () => { home.appendChild(node); after(); };
}
function closeModal() {
  if (document.activeElement && $('#modal').contains(document.activeElement)) document.activeElement.blur();
  document.body.classList.remove('lock');
  sheetOut($('#modal'), $('#modal .modal-box'), () => { traNode(); $('#modalBody').innerHTML = ''; $('#modalBody').onclick = null; });
}
/** khung đang mở còn thay đổi chưa lưu thì hỏi lại; trả về true nếu bỏ được */
async function boDuoc() {
  if ($('#modal').hidden || sigModal() === modalSig) return true;
  $('#modal .modal-box').style.transform = '';
  return ask('Bỏ các thay đổi?', 'Những gì vừa sửa sẽ không được lưu.', { ok: 'Bỏ thay đổi', no: 'Sửa tiếp', danger: true });
}
/** người dùng bấm ×, kéo xuống hoặc chạm ra ngoài */
async function guardClose() { if (!$('#modal').hidden && await boDuoc()) closeModal(); }

/* ---------- danh sách thông báo (nút chuông) ---------- */
const TB_MAX = 80;
let tbs = load('cthn.tb', []);   // mới nhất đứng đầu: { t: lúc hiện, k: 'ok' | 'err' | '', m: nội dung, d: chi tiết, n: số lần, moi: lỗi chưa xem, tam: lỗi tự hết khi đồng bộ lại được }
const tbGio = t => new Date(t).toLocaleTimeString('vi-VN', { hour: '2-digit', minute: '2-digit' });
const tbNgay = t => { const d = new Date(t); d.setMinutes(d.getMinutes() - d.getTimezoneOffset()); return d.toISOString().slice(0, 10); };
function ghiTB(m, k, d, tam) {
  const t = Date.now(), dau = tbs[0], lap = dau && dau.m === m && dau.d === d && tbNgay(dau.t) === tbNgay(t);
  if (lap) tbs.shift();   // vừa báo y hệt trong ngày: gộp lại, ghi số lần
  tbs.unshift({ t, k: k || '', m, d, n: lap ? (dau.n || 1) + 1 : undefined, moi: d ? 1 : undefined, tam: tam ? 1 : undefined });
  tbs = tbs.slice(0, TB_MAX); save('cthn.tb', tbs); renderTB();
  const list = $('#tbList'); if (list) list.innerHTML = tbHtml();
}
/** đồng bộ lại được: lỗi gửi, tải trước đó coi như xong */
function xongTB() {
  const cho = tbs.filter(x => x.tam); if (!cho.length) return;
  cho.forEach(x => { delete x.tam; delete x.moi; x.d += '\nĐã đồng bộ lại được lúc ' + tbGio(Date.now()) + '.'; }); save('cthn.tb', tbs); renderTB();
}
/** số lỗi chưa xem trên nút chuông */
function renderTB() {
  const n = tbs.filter(x => x.moi).length, el = $('#tbN'), hon = n > (+el.textContent || 0);
  el.hidden = !n; el.textContent = n || ''; $('#tbBtn').setAttribute('aria-label', 'Thông báo' + (n ? `, ${n} lỗi chưa xem` : ''));
  if (hon) { const b = $('#tbBtn'); b.classList.remove('rung'); void b.offsetWidth; b.classList.add('rung'); }
}
function tbHtml() {
  if (!tbs.length) return '<p class="muted">Chưa có thông báo nào. App lưu, sửa, xóa khoản chi hay gặp lỗi khi gửi lên Google Sheet đều được ghi lại ở đây.</p>';
  let cu = '';
  return tbs.map(x => {
    const ngay = tbNgay(x.t), h = ngay === cu ? '' : `<h3 class="tb-d">${dayTitle(ngay)}</h3>`; cu = ngay;
    return `${h}<div class="tb${x.k ? ' t-' + x.k : ''}${x.moi ? ' moi' : ''}">${icon(x.k === 'err' ? 'i-warn' : x.k === 'ok' ? 'i-check' : 'i-bell')}<div><b>${esc(x.m)}</b>${x.d ? `<p>${esc(x.d)}</p>` : ''}</div><time>${tbGio(x.t)}${x.n ? `<br>${x.n} lần` : ''}</time></div>`;
  }).join('');
}
async function openTB() {
  if (!await boDuoc()) return;
  openModal('Thông báo', `<div id="tbList">${tbHtml()}</div>`);
  tbs.forEach(x => { delete x.moi; }); save('cthn.tb', tbs); renderTB();
}

/* ---------- khoản vay ---------- */

function loanCtx(l, i, today) { try { return { l, i, s: LoanEngine.schedule(l, today) }; } catch (e) { return { l, i, err: e.message }; } }
/** Gom theo nhóm khoản vay (các khoản đảo nợ cùng nhóm tính chung): trả gốc, trả lãi trong kỳ đang xem, dư nợ hiện tại */
function debtByGroup(loans, y, m) {
  const map = new Map();
  loans.forEach((l, i) => {
    const c = loanCtx(l, i, todayStr()); if (!c.s) return;
    const key = l.nhom || l.id, name = baseName(l.ten);
    if (!map.has(key)) map.set(key, { key, name, short: /ô tô|oto|\bxe\b/i.test(name) ? 'xe' : /nhà/i.test(name) ? 'nhà' : name, goc: 0, lai: 0, duNo: 0 });
    const g = map.get(key);
    g.duNo += c.s.du_no_hien_tai;
    c.s.rows.forEach(r => { if (r.thang.startsWith(y) && (!m || r.thang === m)) { g.goc += cg(r) + r.tra_truoc; g.lai += r.lai; } });
  });
  return [...map.values()];
}
const cg = r => (r.dao_no ? 0 : r.goc); // gốc trả bằng tiền thật (đảo nợ thì gốc do khoản vay mới trả)
const rowRates = r => [...new Set(r.chi_tiet_lai.map(p => p.lai_suat))].map(pc).join(', ');
const currentRate = (l, today) => (l.lai_suat || []).filter(r => r.tu_ngay <= today).sort((a, b) => a.tu_ngay.localeCompare(b.tu_ngay)).pop();

function loanBadge(c) {
  const { l, s } = c, k = s.ky_toi;
  const truoc = l.nhac_truoc === '' || l.nhac_truoc == null ? 5 : +l.nhac_truoc;
  return k ? `<span class="badge${s.con_ngay <= 1 ? ' red' : s.con_ngay <= truoc ? ' warn' : ''}">${s.con_ngay === 0 ? 'Đến hạn hôm nay' : 'Còn ' + s.con_ngay + ' ngày đến hạn'}</span>` : '<span class="badge">Đã tất toán</span>';
}
function loanKv(c, today) {
  const { l, s } = c, k = s.ky_toi; if (!k) return '';
  const rate = currentRate(l, today), paid = s.rows.filter(r => r.da_qua);
  const gocDaTra = paid.reduce((a, r) => a + cg(r) + r.tra_truoc, 0), laiDaTra = paid.reduce((a, r) => a + r.lai, 0);
  const doan = k.chi_tiet_lai, tinh = doan.map(p => `<small>${dmy(p.tu)} đến ${dmy(p.den)}: ${p.so_ngay} ngày × ${fmt(p.du_no)} × ${pc(p.lai_suat)} / 365${doan.length > 1 ? ' = ' + fmt(p.lai) : ''}</small>`).join('');
  return `<div class="kv">
    <div><span>Gốc kỳ tới</span><b>${fmt(k.goc)}</b></div>
    <div><span>Lãi kỳ tới</span><b>${fmt(k.lai)}</b>${tinh}</div>
    <div><span>Dư nợ hiện tại</span><b>${fmt(s.du_no_hien_tai)}</b></div>
    <div><span>Lãi suất hiện tại</span><b class="rate">${rate ? pc(rate.nam) + '/năm' : '?'}</b></div>
    <div><span>Lãi tạm tính đến hôm nay</span><b>${fmt(s.lai_tam_tinh)}</b></div>
    <div><span>Đáo hạn</span><b>${s.dao_han ? fmtD(s.dao_han) : 'chưa nhập'}</b></div>
    <div><span>Đã trả gốc</span><b>${fmt(gocDaTra)}</b></div>
    <div><span>Đã trả lãi</span><b>${fmt(laiDaTra)}</b></div>
    <div><span>Lãi còn phải trả${s.dao_han ? '' : ' (24 tháng tới)'}</span><b>${fmt(s.lai_con_lai)}</b></div>
  </div>`;
}
/** Chia lịch trả nợ theo từng mốc lãi suất: số ngày, tiền lãi đã trả, tiền lãi dự kiến */
function ratePeriods(l, s) {
  const today = todayStr();
  const rates = (l.lai_suat || []).map((r, idx) => ({ tu_ngay: r.tu_ngay, nam: r.nam, idx })).sort((a, b) => a.tu_ngay.localeCompare(b.tu_ngay));
  return rates.map((r, j) => {
    const den = rates[j + 1] ? rates[j + 1].tu_ngay : null;
    let lai = 0, laiTra = 0, ngay = 0;
    for (const row of s.rows) for (const p of row.chi_tiet_lai) {
      if (p.tu >= r.tu_ngay && (!den || p.tu < den)) { lai += p.lai; ngay += p.so_ngay; if (row.da_qua) laiTra += p.lai; }
    }
    return { ...r, den, lai, laiTra, ngay, status: r.tu_ngay > today ? 'next' : (!den || den > today ? 'now' : 'old') };
  });
}
function rateTableHtml(c) {
  const { l, i, s } = c, today = todayStr(), per = ratePeriods(l, s);
  const stTxt = { now: 'Đang áp dụng', next: 'Sắp tới', old: 'Đã qua' };
  const nut = (idx, tu) => `<button type="button" class="btn sm" data-rt="edit" data-loan="${i}" data-idx="${idx}">${icon('i-edit')}Sửa</button><button type="button" class="btn sm danger" data-rt="del" data-loan="${i}" data-idx="${idx}" aria-label="Xóa mốc lãi suất từ ${fmtD(tu)}">${icon('i-trash')}</button>`;
  const paidLai = s.rows.filter(r => r.da_qua).reduce((a, r) => a + r.lai, 0);
  const moc = per.map(r => `<li class="${r.status === 'old' ? 'past' : ''}"><b class="pt">${pc(r.nam)}/năm</b><span class="st ${r.status}">${stTxt[r.status]}</span>
      <span class="ps">${fmtD(r.tu_ngay)} đến ${r.den ? fmtD(r.den) : (l.so_thang ? 'đáo hạn' : 'khi có mức mới')}<br>${r.ngay ? `<span>${fmt(r.ngay)} ngày,</span> ` : ''}<span>lãi <b>${fmt(r.lai)}</b>${r.lai && !r.laiTra ? ' (dự kiến)' : ''}</span>${r.laiTra && r.lai - r.laiTra > 0 ? `<br><span>đã trả ${fmt(r.laiTra)},</span> <span>dự kiến ${fmt(r.lai - r.laiTra)}</span>` : ''}</span>
      <button type="button" class="pr rate-b" data-rt="edit" data-loan="${i}" data-idx="${r.idx}" aria-label="Sửa mốc lãi suất từ ${fmtD(r.tu_ngay)}">Sửa${icon('i-edit')}</button></li>`).join('')
    + `<li class="total"><b class="pt">Tổng lãi${l.so_thang ? '' : ' (24 tháng dự kiến)'}</b><b class="pv">${fmt(s.tong_lai)}</b><span class="ps">đã trả ${fmt(paidLai)}</span></li>`;
  const rows = per.map(r => {
    const sub = r.laiTra && r.lai - r.laiTra > 0 ? `<br><small>đã trả ${fmt(r.laiTra)}, dự kiến ${fmt(r.lai - r.laiTra)}</small>` : (r.lai && !r.laiTra ? '<br><small>dự kiến</small>' : '');
    return `<tr><td>${fmtD(r.tu_ngay)}</td><td>${r.den ? fmtD(r.den) : (l.so_thang ? 'đáo hạn' : 'chưa xác định')}</td><td class="rate">${pc(r.nam)}/năm</td><td>${r.ngay ? fmt(r.ngay) : '–'}</td><td><b>${fmt(r.lai)}</b>${sub}</td>
      <td><span class="st ${r.status}">${stTxt[r.status]}</span></td>
      <td class="act">${nut(r.idx, r.tu_ngay)}</td></tr>`;
  }).join('');
  const curR = currentRate(l, today), nextR = per.find(r => r.status === 'next');
  return coll('rate-' + l.id, icon('i-pct') + 'Lãi suất và tiền lãi', `<button type="button" class="btn sm" data-rt="add" data-loan="${i}">${icon('i-plus')}Thêm mốc đổi lãi suất</button>
    ${isPhone() ? `<ul class="pay">${moc}</ul>` : `<div class="tablewrap"><table class="tbl"><tr><th>Từ ngày</th><th>Đến ngày</th><th>Lãi suất</th><th>Số ngày</th><th>Tiền lãi</th><th>Trạng thái</th><th></th></tr>${rows}
      <tr class="total"><td colspan="4">Cộng toàn lịch${l.so_thang ? '' : ' (24 tháng dự kiến)'}</td><td>${fmt(s.tong_lai)}<br><small>đã trả ${fmt(paidLai)}</small></td><td colspan="2"></td></tr></table></div>`}
    <p class="muted">Ngân hàng báo đổi lãi từ ngày nào thì thêm mốc ở ngày đó, kể cả ngày trong tương lai. Tiền lãi các kỳ sau, lịch trả nợ và tổng hợp tự tính lại.</p>`,
    { cls: 'sub', sub: `Đang áp dụng <b>${curR ? pc(curR.nam) + '/năm' : '?'}</b>${nextR ? ', từ ' + fmtD(nextR.tu_ngay) + ' là ' + pc(nextR.nam) : ''}. Tổng lãi ${fmt(s.tong_lai)}` });
}

/* ---------- khối thu gọn dùng chung (collapse) ---------- */
// các mục con của khoản vay luôn thu gọn khi mở app (mục khác như ngân sách, danh mục vẫn nhớ trạng thái)
const collOpen = new Set(load('cthn.coll', []).filter(k => !/^(rate-|sched-|done-loans)/.test(k)));
/** key: ghi nhớ trạng thái mở; opts: { sub, extra, lead, cls, open (mặc định), acc (thu gọn kiểu chỉ mở 1 khoản vay) } */
function coll(key, title, body, opts = {}) {
  const open = opts.acc ? opts.open : collOpen.has(key);
  return `<div class="coll ${opts.cls || ''}${open ? ' open' : ''}" data-coll="${esc(key)}"><button type="button" class="coll-h"${opts.acc ? ` data-acc="${esc(opts.acc)}"` : ''} aria-expanded="${open}">${opts.lead || ''}<span class="coll-t"><b>${title}</b>${opts.sub ? `<small>${opts.sub}</small>` : ''}</span>${opts.extra || ''}${icon('i-down', 'chev')}</button>
    <div class="coll-b"><div class="coll-i">${body}</div></div></div>`;
}
const setColl = (c, open) => { c.classList.toggle('open', open); c.querySelector('.coll-h').setAttribute('aria-expanded', open); };
function onCollClick(e) {
  const h = e.target.closest('.coll-h'); if (!h || h.dataset.acc || h.dataset.nguoi) return;
  const c = h.parentElement, k = c.dataset.coll, open = !c.classList.contains('open');
  setColl(c, open);
  if (k) { open ? collOpen.add(k) : collOpen.delete(k); save('cthn.coll', [...collOpen]); }
}

/* ---------- kiểm tra dữ liệu nhập trong popup ---------- */
/** 'YYYY-MM-DD' chuẩn hóa lại để loại ngày không tồn tại như 31/02 */
const iso0 = v => { const t = new Date(v + 'T00:00'); return isNaN(t) ? '' : t.getFullYear() + '-' + String(t.getMonth() + 1).padStart(2, '0') + '-' + String(t.getDate()).padStart(2, '0'); };
const addDays = (v, n) => { const t = new Date(v + 'T00:00'); t.setDate(t.getDate() + n); return t.getFullYear() + '-' + String(t.getMonth() + 1).padStart(2, '0') + '-' + String(t.getDate()).padStart(2, '0'); };
const V = {
  money: v => parseInt(String(v || '').replace(/[^\d]/g, ''), 10) || 0,
  num: v => { const t = String(v ?? '').trim().replace(',', '.'); return t === '' || !/^-?\d+(\.\d+)?$/.test(t) ? NaN : +t; },
  isDate: v => /^(20\d{2}|2100)-\d{2}-\d{2}$/.test(v || '') && !isNaN(new Date(v + 'T00:00')) && iso0(v) === v,
  /** kiểm tra ngày: trống / sai / ngoài khoảng [min, max] */
  dateErr(v, req, min, max, what = 'Ngày') {
    if (!v) return req ? 'Chọn ' + what.toLowerCase() : '';
    if (!V.isDate(v)) return what + ' không hợp lệ (năm từ 2000 đến 2100)';
    if (min && v < min) return 'Không được trước ' + fmtD(min);
    if (max && v > max) return 'Không được sau ' + fmtD(max);
    return '';
  },
  isMonth: v => /^\d{4}-(0[1-9]|1[0-2])$/.test(v || ''),
  /** 'MM/YYYY' -> 'YYYY-MM'; '' nếu trống; '!' nếu sai */
  mon(v) { const t = String(v || '').trim(); if (!t) return ''; const m = /^(\d{1,2})\/(\d{4})$/.exec(t); if (!m) return '!'; const mm = +m[1], yy = +m[2];
    return mm >= 1 && mm <= 12 && yy >= 2000 && yy <= 2100 ? yy + '-' + String(mm).padStart(2, '0') : '!'; },
  monErr(v, req) { const r = V.mon(v); if (r === '' ) return req ? 'Nhập tháng theo dạng MM/YYYY, ví dụ 02/2027' : ''; return r === '!' ? 'Sai định dạng: nhập tháng/năm dạng MM/YYYY, ví dụ 02/2027 (tháng 01–12)' : ''; },
  rate(v) { if (String(v ?? '').trim() === '') return 'Nhập lãi suất'; const n = V.num(v); if (isNaN(n)) return 'Chỉ nhập số, ví dụ 9,8 (không gõ dấu %)'; if (n <= 0 || n > 30) return 'Lãi suất năm phải từ 0,01 đến 30'; return ''; },
  day(v) { const n = V.num(v); if (String(v ?? '').trim() === '') return 'Nhập ngày trả'; if (!Number.isInteger(n) || n < 1 || n > 31) return 'Nhập số nguyên từ 1 đến 31'; return ''; },
};
/** một ô nhập kèm nhãn, hướng dẫn và chỗ báo lỗi */
const fld = (label, input, hint, cls = '') => `<label class="fld ${cls}"><span class="fl">${label}</span>${input}${hint ? `<small class="hint">${hint}</small>` : ''}<small class="err"></small></label>`;
const monTxt = ym => (ym && /^\d{4}-\d{2}$/.test(ym) ? ym.slice(5) + '/' + ym.slice(0, 4) : '');
const monIn = (attrs, val, ph = 'MM/YYYY') => `<input type="text" inputmode="numeric" autocomplete="off" maxlength="7" data-month ${attrs} value="${monTxt(val)}" placeholder="${ph}">`;
/** ô số nguyên: chỉ gõ được chữ số, báo lỗi ngay khi rời ô nếu ngoài khoảng min–max */
const intIn = (attrs, val, min, max, ph = '') => `<input type="text" inputmode="numeric" autocomplete="off" maxlength="${String(max).length}" data-int="${min},${max}" ${attrs} value="${esc(val ?? '')}" placeholder="${ph}">`;
function intErr(t) {
  const [min, max] = t.dataset.int.split(',').map(Number), v = t.value.trim();
  if (v === '') return t.hasAttribute('data-req') ? 'Không được để trống' : '';
  const n = +v; return n < min || n > max ? `Chỉ nhập số từ ${min} đến ${max}` : '';
}
/** ngày trả thật phải nằm trong tháng đã chọn */
function doiNgayErr(thang, ngay, ngayTra) {
  const m = ngay.slice(0, 7), dd = +ngay.slice(8);
  if (m === thang && dd >= 1) return '';
  return 'Ngày trả thật phải nằm trong tháng ' + monTxt(thang);
}
/** ô chọn ngày trong đúng tháng đã chọn: chỉ liệt kê các ngày của tháng đó nên không thể chọn sang tháng khác */
const WDL = ['CN', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7'];
function dayOptsHtml(thang, sel, ngayTra) {
  if (!V.isMonth(thang)) return '<option value="">Nhập tháng</option>';
  const [y, mo] = thang.split('-').map(Number), last = new Date(y, mo, 0).getDate(), due = dueOf(thang, ngayTra);
  if (!sel || sel.slice(0, 7) !== thang) sel = due;
  let h = '';
  for (let d = 1; d <= last; d++) {
    const v = thang + '-' + String(d).padStart(2, '0'), wd = new Date(y, mo - 1, d).getDay();
    h += `<option value="${v}"${v === sel ? ' selected' : ''}>${String(d).padStart(2, '0')}/${String(mo).padStart(2, '0')} ${WDL[wd]}${v === due ? ' ★' : ''}</option>`;
  }
  return h;
}
const curNgayTra = () => { const e = $('#le-ngay_tra'); return e && +e.value >= 1 && +e.value <= 31 ? +e.value : 15; };
/** ngày trả theo lịch của một tháng (chưa tính dời thứ 7, CN) */
function dueOf(thang, ngayTra) {
  const [y, mo] = thang.split('-').map(Number), last = new Date(y, mo, 0).getDate();
  return thang + '-' + String(Math.min(ngayTra || 15, last)).padStart(2, '0');
}
const moneyIn = (attrs, val) => `<input type="text" inputmode="numeric" autocomplete="off" data-money ${attrs} value="${val ? fmt(val) : ''}" placeholder="0">`;
const rateIn = (attrs, val) => `<input type="text" inputmode="decimal" autocomplete="off" maxlength="5" data-rate ${attrs} value="${esc(String(val ?? '').replace('.', ','))}" placeholder="VD: 9,8">`;
function vClear(box) { box.querySelectorAll('.invalid').forEach(x => { x.classList.remove('invalid'); const e = x.querySelector(':scope > .err'); if (e) e.textContent = ''; }); }
/** errs: [[ô input, thông báo]] – đánh dấu ô lỗi, cuộn tới ô đầu tiên; trả về true nếu không có lỗi */
function vShow(box, errs) {
  vClear(box);
  errs = errs.filter(x => x[0] && x[1]);
  errs.forEach(([inp, msg]) => { const w = inp.closest('.fld, .lrow'); if (!w) return; w.classList.add('invalid'); const e = w.querySelector(':scope > .err'); if (e && !e.textContent) e.textContent = msg; });
  if (errs.length) { const f = errs[0][0]; f.scrollIntoView({ block: 'center', behavior: 'smooth' }); f.focus({ preventScroll: true }); hien(errs.length > 1 ? 'Còn ' + errs.length + ' chỗ cần sửa, xem chữ đỏ' : errs[0][1], 'err'); }
  return !errs.length;
}
/** định dạng tiền khi gõ, xóa báo lỗi khi sửa */
function onModalInput(e) {
  const t = e.target; if (!t.matches || t.matches('#f-tien, #f-ngay, #f-ten')) return;   // ba ô này của màn Nhập tự kiểm tra lấy
  if (t.matches('[data-money]')) { const n = V.money(t.value); t.value = n ? fmt(n) : ''; }
  if (t.matches('[data-month]')) { // chỉ nhận số, tự chèn dấu "/" sau tháng: 022027 -> 02/2027
    let d = t.value.replace(/\D/g, '').slice(0, 6);
    if (d.length === 1 && +d > 1) d = '0' + d;
    t.value = d.length > 2 ? d.slice(0, 2) + '/' + d.slice(2) : d;
  }
  if (t.matches('[data-rate]')) { let v = t.value.replace('.', ',').replace(/[^\d,]/g, ''); const k = v.indexOf(','); if (k >= 0) v = v.slice(0, k + 1) + v.slice(k + 1).replace(/,/g, '').slice(0, 2); t.value = v; }
  if (t.matches('[data-money]')) { const d = t.value.replace(/\D/g, '').slice(0, 11); t.value = d ? fmt(+d) : ''; }
  if (t.matches('[data-int]')) t.value = t.value.replace(/\D/g, '').slice(0, t.maxLength > 0 ? t.maxLength : 3);
  // Đổi ngày trả: gõ xong tháng thì điền sẵn ngày trả theo lịch để chỉ cần sửa
  if (t.matches('fieldset[data-list="doi_ngay"] [data-k="thang"]')) {
    const sel = t.closest('.lrow').querySelector('select[data-dayof]'), th = /^\d{2}\/\d{4}$/.test(t.value) ? V.mon(t.value) : '';
    if (sel) { const ok = V.isMonth(th); sel.innerHTML = dayOptsHtml(ok ? th : '', sel.value, curNgayTra()); sel.disabled = !ok; }
  }
  // đổi ngày trả hằng tháng: cập nhật nhãn "(theo lịch)" của các ô đổi ngày chưa chọn khác
  if (t.id === 'le-ngay_tra') document.querySelectorAll('select[data-dayof]:not(:disabled)').forEach(sel => { sel.innerHTML = dayOptsHtml(sel.value.slice(0, 7), sel.value, curNgayTra()); });
  const w = t.closest('.fld, .lrow'); if (!w) return;
  const msg = quaMuc(t) ? fieldErr(t) : '', er = w.querySelector(':scope > .err');   // đang gõ: xóa lỗi cũ, vượt mức tối đa thì báo luôn
  w.classList.toggle('invalid', !!msg); if (er) er.textContent = msg;
}
/** kiểm tra một ô theo loại dữ liệu; undefined: ô không có quy tắc riêng */
function fieldErr(t) {
  const req = t.hasAttribute('data-req');
  if (t.matches('[data-int]')) return intErr(t);
  if (t.type === 'date') return V.dateErr(t.value, req, t.min, t.max);
  if (t.matches('[data-month]')) return V.monErr(t.value, req);
  if (t.matches('[data-rate]')) return t.value || req ? V.rate(t.value) : '';
  if (!t.matches('[data-money]')) return undefined;
  const n = V.money(t.value), mn = +t.dataset.min || 0, mx = +t.dataset.max || 0;
  return !n ? (req ? 'Nhập số tiền' : '') : mn && n < mn ? 'Tối thiểu ' + fmt(mn) + ' đ' : mx && n > mx ? 'Quá lớn, tối đa ' + fmt(mx) + ' đ' : '';
}
/** giá trị đang gõ chắc chắn sai dù gõ thêm: vượt mức tối đa, hoặc gõ đủ tháng/năm mà tháng không có thật */
function quaMuc(t) {
  if (t.matches('[data-money]')) return +t.dataset.max > 0 && V.money(t.value) > +t.dataset.max;
  if (t.matches('[data-int]')) return +t.value > +t.dataset.int.split(',')[1];
  if (t.matches('[data-rate]')) return V.num(t.value) > 30;
  return t.matches('[data-month]') && t.value.length === 7;
}
/** rời ô thì kiểm tra ngay, không đợi bấm Lưu */
function onModalBlur(e) {
  const t = e.target; if (!t.matches || !t.matches('input:not(#f-ngay-pick)')) return;
  const msg = fieldErr(t); if (msg === undefined) return;
  const w = t.closest('.fld, .lrow'); if (!w) return;
  if (!msg && w.querySelectorAll('input').length > 1 && w.classList.contains('lrow')) return; // dòng nhiều ô: để nút Lưu kiểm tra
  w.classList.toggle('invalid', !!msg); const er = w.querySelector(':scope > .err'); if (er) er.textContent = msg;
}
const monthOf = d => (d || '').slice(0, 7);
const addMonth = (m, n) => { const t = new Date(m + '-01T00:00'); t.setMonth(t.getMonth() + n); return t.getFullYear() + '-' + String(t.getMonth() + 1).padStart(2, '0'); };
/* ---------- lịch trả nợ ---------- */
function scheduleHtml(c) {
  const { s } = c, k = s.ky_toi;
  const row = r => `<tr class="${r.da_qua ? 'past' : k && r.ky === k.ky ? 'next' : ''}"><td>${r.ky}</td><td>${fmtD(r.ngay)}</td><td class="rate">${rowRates(r)}</td><td>${fmt(r.du_no_dau)}</td><td>${fmt(r.goc)}${r.tra_truoc ? '<br><small>+' + fmt(r.tra_truoc) + ' trả trước</small>' : ''}${r.dao_no ? '<br><small>đảo nợ: khoản vay mới trả gốc</small>' : ''}</td><td>${fmt(r.lai)}</td><td>${fmt(r.tong)}</td>
      <td class="act">${r.da_qua ? '' : `<button type="button" class="btn sm" data-rt="from" data-loan="${c.i}" data-date="${r.tu_ngay}" title="Đổi lãi suất áp dụng từ đầu kỳ này">${icon('i-pct')}Đổi lãi</button>`}</td></tr>`;
  const sap = s.rows.filter(r => !r.da_qua), da = s.rows.filter(r => r.da_qua).reverse(); // sắp tới: gần nhất trước; đã trả: mới nhất trước
  const li = r => `<li class="${r.da_qua ? 'past' : k && r.ky === k.ky ? 'next' : ''}"><b class="pt">${fmtD(r.ngay)} <small>kỳ ${r.ky}</small></b><b class="pv">${fmt(r.tong)}</b>
      <span class="ps"><span>gốc ${fmt(r.goc)},</span> <span>lãi ${fmt(r.lai)}</span>${r.tra_truoc ? `<br>trả trước thêm ${fmt(r.tra_truoc)}` : ''}${r.dao_no ? '<br>đảo nợ, khoản vay mới trả gốc' : ''}<br>dư nợ đầu kỳ ${fmt(r.du_no_dau)}</span>
      ${r.da_qua ? `<span class="pr rate">${rowRates(r)}</span>` : `<button type="button" class="pr rate-b" data-rt="from" data-loan="${c.i}" data-date="${r.tu_ngay}" aria-label="Đổi lãi suất từ kỳ ${fmtD(r.ngay)}, đang ${rowRates(r)}">${rowRates(r)}${icon('i-edit')}</button>`}</li>`;
  const nhom = (t, n) => `<li class="grp">${t} (${n} kỳ)</li>`;
  const grp = (t, n) => `<tr class="grp"><td colspan="8">${t} (${n} kỳ)</td></tr>`;
  const body = isPhone() ? `<ul class="pay">${sap.length ? nhom('Sắp tới', sap.length) + sap.map(li).join('') : ''}${da.length ? nhom('Đã trả', da.length) + da.map(li).join('') : ''}</ul>` : `<div class="tablewrap"><table class="tbl"><tr><th>Kỳ</th><th>Ngày</th><th>Lãi suất</th><th>Dư nợ đầu kỳ</th><th>Gốc</th><th>Lãi</th><th>Tổng</th><th></th></tr>${
    (sap.length ? grp('Sắp tới', sap.length) + sap.map(row).join('') : '') + (da.length ? grp('Đã trả', da.length) + da.map(row).join('') : '')}</table></div>`;
  return coll('sched-' + c.l.id, icon('i-cal') + 'Lịch trả nợ', body, { cls: 'sub', sub: `${s.rows.length} kỳ, còn ${sap.length} kỳ${k ? ', kỳ tới ' + fmtD(k.ngay) : ''}` });
}
let openLoan = null;
const loanDone = c => c.s && !c.s.ky_toi && c.s.rows.length > 0;
const baseName = t => String(t || '').replace(/\s*\(.*\)\s*$/, '');
/** dòng mô tả chuỗi khoản vay nối tiếp (đảo nợ) */
function chainInfo(c, loans, today) {
  const g = c.l.nhom; if (!g) return '';
  const others = loans.map((l, i) => loanCtx(l, i, today)).filter(x => x.l.nhom === g && x.i !== c.i && x.s);
  if (!others.length) return '';
  const lai = [c, ...others].reduce((a, x) => a + x.s.rows.filter(r => r.da_qua).reduce((b, r) => b + r.lai, 0), 0);
  return `<p class="muted chain">Nối tiếp ${others.length} khoản vay trước (đảo nợ). Tổng lãi đã trả cả chuỗi: <b>${fmt(lai)} đ</b></p>`;
}

/* ---------- popup đảo nợ ---------- */
function rollFormHtml(c) {
  const { l, i, s } = c, cur = currentRate(l, todayStr());
  return `<div class="roll" id="roll-${i}"><p class="muted">Ngân hàng giải ngân khoản mới để trả gốc khoản cũ. Nếu khoản mới giải ngân trước ngày khoản cũ đáo hạn, những ngày chồng nhau sẽ tính lãi cả hai khoản (giống sheet).</p>
    <div class="grid2 f">
      ${fld('Ngày đáo hạn khoản cũ *', `<input type="date" data-rl="end" data-req min="${addDays(l.ngay_giai_ngan, 1)}" max="${addDays(todayStr(), 366)}" value="${esc(l.ngay_ket_thuc || '')}">`, `Ngày ngân hàng thu nốt lãi và tất toán khoản cũ. Phải sau ${fmtD(l.ngay_giai_ngan)}.`)}
      ${fld('Ngày giải ngân khoản mới *', `<input type="date" data-rl="start" data-req min="${addDays(l.ngay_giai_ngan, 1)}" max="${addDays(todayStr(), 366)}">`, 'Bằng hoặc trước ngày đáo hạn khoản cũ, sớm hơn tối đa 31 ngày.')}
      ${fld('Số tiền vay mới (đ) *', moneyIn('data-rl="amt" data-req data-min="1000000" data-max="10000000000"', s.du_no_hien_tai || l.so_tien_vay), `Thường bằng dư nợ khoản cũ: ${fmt(s.du_no_hien_tai || l.so_tien_vay)} đ.`)}
      ${fld('Lãi suất khoản mới (%/năm) *', rateIn('data-rl="rate" data-req', cur ? cur.nam : ''), 'Lãi suất năm, ví dụ 8,8.')}
      ${fld('Ngày trả hằng tháng *', intIn('data-rl="day" data-req', l.ngay_tra || 15, 1, 31), 'Từ 1 đến 31.')}
      ${fld('Tháng trả kỳ đầu', monIn('data-rl="ky"', ''), 'Dạng MM/YYYY, ví dụ 12/2026. Để trống: tháng liền sau tháng giải ngân.')}
    </div>
    <div class="actions modal-act"><button type="button" class="btn primary" data-rl-save="${i}">${icon('i-check')}Lưu khoản vay mới</button><button type="button" class="btn" data-rl-cancel>Hủy</button></div></div>`;
}
function applyRoll(i, box) {
  const q = k => box.querySelector(`[data-rl=${k}]`), v = k => q(k).value.trim();
  const loans = JSON.parse(JSON.stringify(conf().loans || [])), old = loans[i];
  const end = v('end'), start = v('start'), amt = V.money(v('amt')), rate = V.num(v('rate')), day = V.num(v('day'));
  const E = [];
  const maxD = addDays(todayStr(), 366), endE = V.dateErr(end, true, addDays(old.ngay_giai_ngan, 1), maxD, 'Ngày đáo hạn');
  E.push([q('end'), endE]);
  const stE = V.dateErr(start, true, addDays(old.ngay_giai_ngan, 1), maxD, 'Ngày giải ngân khoản mới');
  if (stE) E.push([q('start'), stE]);
  else if (!endE && start > end) E.push([q('start'), 'Không được sau ngày đáo hạn khoản cũ (' + fmtD(end) + ')']);
  else if (!endE && start < addDays(end, -31)) E.push([q('start'), 'Sớm hơn ngày đáo hạn quá 31 ngày, kiểm tra lại']);
  if (!amt) E.push([q('amt'), 'Nhập số tiền vay mới']); else if (amt < 1e6) E.push([q('amt'), 'Tối thiểu 1.000.000 đ']); else if (amt > 10e9) E.push([q('amt'), 'Số tiền quá lớn, kiểm tra lại số 0']);
  E.push([q('rate'), V.rate(v('rate'))]);
  E.push([q('day'), V.day(v('day'))]);
  let ky = V.mon(v('ky'));
  if (ky === '!') E.push([q('ky'), V.monErr(v('ky'))]);
  else if (ky && !stE && ky < monthOf(start)) E.push([q('ky'), 'Không được trước tháng giải ngân (' + monTxt(monthOf(start)) + ')']);
  else if (ky && !stE && ky > addMonth(monthOf(start), 12)) E.push([q('ky'), 'Không được quá 12 tháng sau tháng giải ngân']);
  if (!vShow(box, E)) return;
  const nhom = old.nhom || old.id, base = baseName(old.ten);
  if (!ky) ky = addMonth(monthOf(start), 1);
  Object.assign(old, { nhom, ngay_ket_thuc: end, dao_no: true, ten: `${base} (${fmtD(old.ngay_giai_ngan)} – ${fmtD(end)})` });
  loans.push({ id: nhom + '-' + start, nhom, ten: `${base} (từ ${fmtD(start)})`, kieu: old.kieu, so_tien_vay: amt, ngay_giai_ngan: start, so_thang: null,
    ngay_tra: day, goc_moi_ky: old.kieu === 'tra_gop' ? old.goc_moi_ky : 0, ky_dau: ky, lui_ngay_nghi: old.lui_ngay_nghi, nhac_truoc: old.nhac_truoc,
    lai_suat: [{ tu_ngay: start, nam: rate }], tra_truoc: [], tam_dung_goc: [], doi_ngay: {} });
  try { loans.forEach(l => LoanEngine.schedule(l, todayStr())); } catch (e) { toast('Cấu hình chưa hợp lệ: ' + e.message, 'err'); return; }
  closeModal(); openLoan = nhom + '-' + start; setConf('loans', loans);
  toast('Đã ghi đáo hạn khoản cũ ngày ' + fmtD(end) + ' và khoản vay mới từ ' + fmtD(start), 'ok');
}
/* ---------- thẻ khoản vay ---------- */
/** vòng tròn tiến độ trả gốc */
function ringHtml(pct, color) {
  const R = 24, C = 2 * Math.PI * R, len = Math.max(pct > 0 ? 2 : 0, C * Math.min(100, pct) / 100);
  return `<svg class="ring" viewBox="0 0 58 58" style="--gc:${color}" role="img" aria-label="Đã trả ${pct}% gốc"><circle class="bgc" cx="29" cy="29" r="${R}"/>${pct > 0 ? `<circle class="fg" cx="29" cy="29" r="${R}" stroke-dasharray="${len.toFixed(1)} ${(C - len).toFixed(1)}" style="--c:${len.toFixed(1)}" transform="rotate(-90 29 29)"/>` : ''}<text x="29" y="35.5">${pct}%</text></svg>`;
}
const pctOf = (a, b) => (b ? Math.round(a / b * 100) : 0);
function loanCardHtml(c, loans, today, gs) {
  const { l, i, s } = c, k = s.ky_toi, g = gs.find(x => x.key === (l.nhom || l.id)), color = g ? g.color : 'var(--g0)';
  const body = `${chainInfo(c, loans, today)}${loanKv(c, today)}${rateTableHtml(c)}${scheduleHtml(c)}
    <div class="actions" style="margin-top:14px">
      <button type="button" class="btn sm" data-roll="${i}">${icon('i-sync')}Đảo nợ</button>
      <button type="button" class="btn sm" data-edit="${i}">${icon('i-edit')}Sửa khoản vay</button></div>`;
  return coll('loan-' + l.id, esc(l.ten), body, { acc: l.id, open: openLoan === l.id, cls: 'loan', lead: ringHtml(g ? pctOf(g.paidG, g.totG) : 0, color),
    sub: k ? `Kỳ tới ${fmtD(k.ngay)}: <b>${fmt(k.tong)} đ</b><br>Dư nợ ${compact(s.du_no_hien_tai)}` : 'Đã tất toán', extra: loanBadge(c) });
}
function doneCardHtml(c) {
  const { l, s } = c, last = s.rows[s.rows.length - 1];
  const lai = s.rows.reduce((a, r) => a + r.lai, 0);
  return `<div class="loan done"><div class="loan-h"><h3>${esc(l.ten)}</h3><span class="badge mute">${l.dao_no ? 'Đã đáo hạn, đảo nợ' : 'Đã tất toán'}</span></div>
    <div class="kv"><div><span>Giải ngân</span><b>${fmtD(l.ngay_giai_ngan)}</b></div><div><span>Đáo hạn</span><b>${fmtD(last.ngay)}</b></div>
      <div><span>Số tiền vay</span><b>${fmt(l.so_tien_vay)}</b></div><div><span>Lãi suất</span><b class="rate">${(l.lai_suat || []).map(r => pc(r.nam)).join(', ')}</b></div>
      <div><span>Tổng lãi đã trả</span><b>${fmt(lai)}</b></div><div><span>Số kỳ</span><b>${s.rows.length}</b></div></div>
    ${scheduleHtml(c)}
    <p class="muted locked">${icon('i-check')}Khoản vay đã kết thúc nên chỉ xem, không sửa được.</p></div>`;
}
/** một dòng kỳ trả: màu khoản vay, tên, ngày, số tiền, gốc / lãi */
const dueHtml = (color, ten, duoi, tien, phai) => `<div class="due" style="--gc:${color}"><i></i><b>${esc(ten)}</b><span class="v">${fmt(tien)} đ</span><small>${duoi}</small><small class="r">${phai}</small></div>`;
/* Tổng quan trên cùng: tiền phải trả nợ của một tháng (gốc thật bỏ ra + lãi), tách từng khoản vay. Mở tab là tháng hiện tại; vuốt ngang, bấm mũi tên hoặc chọn tháng để xem tháng khác */
let vayThang = '', vayGs = [];             // vayThang: 'YYYY-MM', '' là tháng hiện tại
let vuotKe = load('cthn.vuotke', 0);       // chiều vuốt sang tháng kế (1 phải, -1 trái): lấy theo lần vuốt đầu tiên, vuốt ngược lại là tháng trước
const traThang = () => { const m = new Map(); vayGs.forEach(g => g.rows.forEach(r => m.set(r.thang, (m.get(r.thang) || 0) + r.cash + r.lai))); return m; };
/** các tháng xem được: liền nhau từ kỳ trả đầu tiên đến kỳ cuối của mọi khoản vay */
function vayMs() {
  const nay = todayStr().slice(0, 7), co = [...traThang().keys(), nay].sort(), ms = [];
  for (let m = co[0]; m <= co[co.length - 1]; m = addMonth(m, 1)) ms.push(m);
  return ms;
}
/** tháng cách tháng đang xem n tháng, '' nếu ngoài lịch */
const vayKe = n => { const ms = vayMs(); return ms[ms.indexOf(vayThang || todayStr().slice(0, 7)) + n] || ''; };
const buocVuot = s => (s === (vuotKe || s) ? 1 : -1);
/** nhớ chiều vuốt sang tháng kế và báo cho biết, kèm nút đổi lại phòng khi lần đầu vuốt nhầm */
function nhoChieuVuot(s) {
  vuotKe = s; save('cthn.vuotke', s);
  hien(`Vuốt sang ${s > 0 ? 'phải' : 'trái'} là tháng kế`, 'ok', { label: 'Đổi chiều', run: () => nhoChieuVuot(-s) });
}
function doiThangVay(m) {
  const nay = todayStr().slice(0, 7), cu = vayThang || nay; if (!m || m === cu) return;
  slideX($('#loanHero'), (m > cu ? 1 : -1) * (vuotKe || -1), () => { vayThang = m === nay ? '' : m; renderMonthDue(todayStr(), vayGs); });
}
function renderMonthDue(today, gs) {
  vayGs = gs; const nay = today.slice(0, 7), ms = vayMs(); if (!ms.includes(vayThang)) vayThang = '';
  const mm = vayThang || nay, i = ms.indexOf(mm), t = r => r.cash + r.lai, bar = $('#vay-period');
  const items = gs.flatMap(g => g.rows.filter(r => r.thang === mm).map(r => ({ g, r }))).sort((a, b) => a.r.ngay.localeCompare(b.r.ngay));
  const tot = items.reduce((a, x) => a + t(x.r), 0), paid = items.filter(x => x.r.da_qua).reduce((a, x) => a + t(x.r), 0), con = tot - paid;
  bar.hidden = !gs.length; if (gs.length) periodBar(bar, monthLabel(mm), ms[i - 1], ms[i + 1]);
  const tt = !items.length ? '<span>Không có kỳ trả nợ nào.</span>' : mm > nay ? '<span>Dự kiến theo lịch</span>' : con <= 0 ? `<span class="badge">${mm === nay ? 'Đã trả đủ tháng này' : 'Đã trả đủ'}</span>` : `<span>Đã trả <b>${fmt(paid)} đ</b></span><span>Còn phải trả <b>${fmt(con)} đ</b></span>`;
  $('#loanHero').innerHTML = `<div class="hero mdue"><span class="hero-l">${mm < nay ? 'Đã trả nợ' : 'Phải trả nợ'}</span><b class="num mdue-v">${fmt(tot)} đ</b>
    <span class="hero-s">${tt}${mm === nay ? '' : `<button type="button" class="link" data-venay>Về tháng này</button>`}</span></div>
    ${items.length ? `<div class="dues">${items.map(({ g, r }) => dueHtml(g.color, g.short, `gốc ${fmt(r.cash)}, lãi ${fmt(r.lai)}`, t(r), r.da_qua ? `<span class="done">Đã trả ${dmy(r.ngay)}</span>` : `${dmy(r.ngay)}, ${fmtLeft(r.ngay)}`)).join('')}</div>` : ''}`;
  noteLoan.set(tot);
}
function renderLoans() {
  const today = todayStr(), loans = conf().loans || [], gs = loans.length ? debtModel() : [];
  renderMonthDue(today, gs);
  if (!loans.length) { $('#loanCards').innerHTML = `<div class="card">${emptyHtml('i-bank', 'Chưa có khoản vay. Nạp file dữ liệu ban đầu ở Cài đặt hoặc bấm “Thêm khoản vay”.')}</div>`; return; }
  const ctx = loans.map((l, i) => loanCtx(l, i, today));
  const active = ctx.filter(c => !loanDone(c)), done = ctx.filter(loanDone);
  if (openLoan === null) openLoan = '';   // lần đầu: thu gọn hết, xem nhanh ở phần tổng quan phía trên
  let html = active.map(c => c.s ? loanCardHtml(c, loans, today, gs)
    : `<div class="loan err"><div class="loan-h"><h3>${esc(c.l.ten)}</h3><button type="button" class="btn sm" data-edit="${c.i}">${icon('i-edit')}Sửa</button></div><p class="err-text">Cấu hình lỗi: ${esc(c.err)}</p></div>`).join('');
  if (done.length) html += coll('done-loans', 'Đã tất toán, đã đảo nợ', done.map(doneCardHtml).join(''), { cls: 'loan', lead: `<span class="tile" style="--cc:#7f8f94">${icon('i-check')}</span>`, sub: `${done.length} khoản, tổng lãi đã trả ${fmt(done.reduce((a, c) => a + c.s.rows.reduce((b, r) => b + r.lai, 0), 0))} đ` });
  const box = $('#loanCards'); box.innerHTML = html; anim(box, gs.map(g => g.paidG + ',' + g.totG).join('|'));
  box.onclick = e => {
    const b = e.target.closest('button'); if (!b) return;
    if (b.dataset.edit) openLoanEditor(+b.dataset.edit);
    if (b.dataset.roll) { const i = +b.dataset.roll, c = loanCtx(loans[i], i, today); openModal('Đảo nợ sang khoản mới', rollFormHtml(c)); }
    if (b.dataset.acc) { // mỗi lúc chỉ mở một khoản vay
      openLoan = openLoan === b.dataset.acc ? '' : b.dataset.acc;
      box.querySelectorAll(':scope > .coll').forEach(c => { const h = c.querySelector('.coll-h'); if (h.dataset.acc) setColl(c, h.dataset.acc === openLoan); });
    }
  };
}

/* ---- sửa mốc lãi suất ---- */
function applyLoanEdit(i, mutate, okMsg) {
  const loans = JSON.parse(JSON.stringify(conf().loans || [])), today = todayStr();
  const before = loanCtx(loans[i], i, today).s;
  mutate(loans[i]);
  let after;
  try { after = LoanEngine.schedule(loans[i], today); } catch (err) { toast('Cấu hình chưa hợp lệ: ' + err.message, 'err'); return false; }
  closeModal(); setConf('loans', loans);
  const nk = after.ky_toi;
  const dl = before ? after.lai_con_lai - before.lai_con_lai : 0;
  toast(okMsg + ' Lãi còn lại ' + (dl >= 0 ? '+' : '') + fmt(dl) + ' đ' + (nk ? '. Kỳ tới ' + fmtD(nk.ngay) + ': ' + fmt(nk.tong) + ' đ' : ''), 'ok');
  return true;
}
/** mức lãi đầu tiên (phủ ngày giải ngân): bắt buộc phải có, xóa đi thì những kỳ đầu thành 0% */
const mocDau = (l, k) => l.lai_suat[k].tu_ngay <= l.ngay_giai_ngan && !l.lai_suat.some((x, j) => j !== k && x.tu_ngay <= l.ngay_giai_ngan);
const loanEnd = l => { try { return LoanEngine.schedule(l, todayStr()).dao_han; } catch (e) { return null; } };
function openRateModal(i, idx, date) {
  const l = (conf().loans || [])[i], today = todayStr(), r = idx === 'new' ? null : l.lai_suat[idx], cur = currentRate(l, today), end = loanEnd(l);
  const list = (l.lai_suat || []).slice().sort((a, b) => a.tu_ngay.localeCompare(b.tu_ngay)).map(x => `${fmtD(x.tu_ngay)}: ${pc(x.nam)}`).join(', ');
  openModal(idx === 'new' ? 'Thêm mốc đổi lãi suất' : 'Sửa mốc lãi suất', `<p class="muted">${esc(l.ten)}<br>Các mốc hiện có: ${list || 'chưa có'}</p>
    <div class="row">
      ${fld('Áp dụng từ ngày *', `<input type="date" data-rf="date" data-req min="${l.ngay_giai_ngan}"${end ? ` max="${end}"` : ''} value="${esc(r ? r.tu_ngay : date || today)}">`, `Ngày ngân hàng bắt đầu tính lãi mới (xem tin nhắn hoặc app ngân hàng). Từ ${fmtD(l.ngay_giai_ngan)}${end ? ' đến ' + fmtD(end) : ''}.`)}
      ${fld('Lãi suất (%/năm) *', rateIn('data-rf="rate" data-req', r ? r.nam : cur ? cur.nam : ''), 'Lãi suất năm, ví dụ 9,8. Không gõ dấu %.')}
    </div>
    <p class="muted">Tiền lãi các kỳ sau ngày này, lịch trả nợ và số liệu tổng hợp sẽ tự tính lại.</p>
    <div class="actions modal-act"><button type="button" class="btn primary" data-rt="save" data-loan="${i}" data-idx="${idx}">${icon('i-check')}Lưu lãi suất</button><button type="button" class="btn" data-rt="cancel">Hủy</button>${idx !== 'new' && !mocDau(l, idx) ? `<button type="button" class="btn danger" data-rt="del" data-loan="${i}" data-idx="${idx}">${icon('i-trash')}Xóa mốc này</button>` : ''}</div>`);
}
async function onRateClick(e) {
  const b = e.target.closest('[data-rt]'); if (!b) return;
  const op = b.dataset.rt, i = +b.dataset.loan, idx = b.dataset.idx === 'new' ? 'new' : +b.dataset.idx;
  if (op !== 'cancel' && op !== 'save' && loanDone(loanCtx((conf().loans || [])[i], i, todayStr()))) { toast('Khoản vay đã tất toán / đảo nợ, chỉ xem, không sửa được', 'err'); return; }
  if (op === 'add' || op === 'from' || op === 'edit') { openRateModal(i, op === 'edit' ? idx : 'new', op === 'from' ? b.dataset.date : null); return; }
  if (op === 'cancel') { guardClose(); return; }
  if (op === 'del') {
    const l = (conf().loans || [])[i];
    if ((l.lai_suat || []).length <= 1) { toast('Phải còn ít nhất một mức lãi suất', 'err'); return; }
    const r = l.lai_suat[idx];
    if (mocDau(l, idx)) { toast('Đây là mức lãi đầu tiên, tính từ ngày giải ngân nên không xóa được. Nếu nhập sai thì bấm Sửa', 'err'); return; }
    if (await ask('Xóa mốc lãi suất?', pc(r.nam) + '/năm, áp dụng từ ' + fmtD(r.tu_ngay) + '.\nCác kỳ sau sẽ tính theo mức lãi của mốc trước đó.', { ok: 'Xóa mốc này', danger: true })) applyLoanEdit(i, x => x.lai_suat.splice(idx, 1), 'Đã xóa mốc lãi suất.');
  } else if (op === 'save') {
    const box = b.closest('.modal-b'), di = box.querySelector('[data-rf=date]'), ri = box.querySelector('[data-rf=rate]'), date = di.value, nam = V.num(ri.value);
    const l = (conf().loans || [])[i], end = loanEnd(l), E = [];
    if (!V.isDate(date)) E.push([di, date ? 'Ngày không hợp lệ' : 'Chọn ngày áp dụng']);
    else if (date < l.ngay_giai_ngan) E.push([di, 'Không được trước ngày giải ngân (' + fmtD(l.ngay_giai_ngan) + ')']);
    else if (end && date > end) E.push([di, 'Không được sau ngày đáo hạn (' + fmtD(end) + ')']);
    else if ((l.lai_suat || []).some((r, k) => r.tu_ngay === date && k !== idx)) E.push([di, 'Đã có mốc ngày ' + fmtD(date) + ', hãy bấm Sửa ở dòng đó']);
    E.push([ri, V.rate(ri.value)]);
    if (idx !== 'new' && date !== l.lai_suat[idx].tu_ngay && mocDau(l, idx))
      E.push([di, 'Đây là mức lãi đầu tiên, phải giữ từ ngày giải ngân ' + fmtD(l.ngay_giai_ngan)]);
    if (!vShow(box, E)) return;
    applyLoanEdit(i, x => { if (idx === 'new') x.lai_suat.push({ tu_ngay: date, nam }); else x.lai_suat[idx] = { ...x.lai_suat[idx], tu_ngay: date, nam }; x.lai_suat.sort((a, c2) => a.tu_ngay.localeCompare(c2.tu_ngay)); },
      idx === 'new' ? 'Đã thêm mốc lãi suất ' + pc(nam) + ' từ ' + fmtD(date) + '.' : 'Đã cập nhật lãi suất.');
  }
}

/* ---------- popup thêm / sửa khoản vay ---------- */
const LIST_DEFS = {
  lai_suat: { title: 'Lãi suất *', hint: 'Mỗi lần ngân hàng đổi lãi thì thêm một dòng. Dòng đầu tiên phải từ ngày giải ngân.',
    fields: [['tu_ngay', 'date', 'Từ ngày'], ['nam', 'rate', '%/năm, VD 9,8']] },
  tra_truoc: { title: 'Trả trước gốc', hint: 'Những lần trả bớt gốc ngoài lịch (ngày, số tiền, ghi chú).',
    fields: [['ngay', 'date', 'Ngày trả'], ['so_tien', 'money', 'Số tiền'], ['ghi_chu', 'text', 'Ghi chú']] },
  tam_dung_goc: { title: 'Tạm dừng trả gốc', hint: 'Các tháng chỉ trả lãi, không trả gốc (từ tháng … đến tháng …).',
    fields: [['tu_ky', 'month', 'Từ tháng'], ['den_ky', 'month', 'Đến tháng']] },
  doi_ngay: { title: 'Đổi ngày trả một tháng', hint: 'Khi ngân hàng thu khác ngày thường (lễ, Tết, hệ thống trễ…): gõ tháng trước, ô bên cạnh chỉ cho chọn các ngày trong đúng tháng đó (★ là ngày theo lịch). Lãi kỳ này và kỳ sau tự tính lại theo số ngày thực tế.',
    fields: [['thang', 'month', 'Tháng'], ['ngay', 'dayof', 'Ngày trả thật']] },
};
function openLoanEditor(idx) {
  const loans = conf().loans || [];
  if (idx != null && loanDone(loanCtx(loans[idx], idx, todayStr()))) { toast('Khoản vay đã tất toán / đảo nợ, chỉ xem, không sửa được', 'err'); return; }
  const l = idx == null ? { id: 'vay-' + Date.now().toString(36), ten: '', kieu: 'tra_gop', so_tien_vay: '', ngay_giai_ngan: todayStr(), so_thang: '', ngay_tra: 15, goc_moi_ky: '', ky_dau: '', lui_ngay_nghi: true, nhac_truoc: 5, lai_suat: [{ tu_ngay: todayStr(), nam: '' }], tra_truoc: [], tam_dung_goc: [], doi_ngay: {} } : JSON.parse(JSON.stringify(loans[idx]));
  const lists = { ...l, doi_ngay: Object.entries(l.doi_ngay || {}).map(([thang, ngay]) => ({ thang, ngay })) };
  const inp = (k, type, ph, val, row = {}) => type === 'dayof' ? `<select data-k="${k}" data-dayof title="${ph}"${V.isMonth(row.thang) ? '' : ' disabled'}>${dayOptsHtml(row.thang, val, l.ngay_tra)}</select>`
    : type === 'month' ? monIn(`data-k="${k}" title="${ph}"`, val, 'MM/YYYY') : type === 'money' ? moneyIn(`data-k="${k}" title="${ph}"`, val) : type === 'rate' ? rateIn(`data-k="${k}" title="${ph}"`, val)
    : `<input data-k="${k}" type="${type}" placeholder="${ph}" title="${ph}"${type === 'text' ? ' maxlength="100"' : ''} value="${esc(val ?? '')}">`;
  const rowHtml = (def, r) => `<div class="lrow${def.fields.length === 3 ? ' three' : ''}">${def.fields.map(([k, t, ph]) => inp(k, t, ph, r[k], r)).join('')}<button type="button" data-delrow aria-label="Xóa dòng này">${icon('i-trash')}</button><small class="err"></small></div>`;
  const listHtml = key => {
    const def = LIST_DEFS[key], rows = lists[key] || [];
    return `<fieldset data-list="${key}"><legend>${def.title}</legend><small class="hint">${def.hint}</small>
      <div class="lhead${def.fields.length === 3 ? ' three' : ''}">${def.fields.map(f => `<span>${f[2]}</span>`).join('')}<span></span></div>
      ${rows.map(r => rowHtml(def, r)).join('')}
      <div class="actions"><button type="button" class="btn sm" data-addrow="${key}">${icon('i-plus')}Thêm dòng</button></div></fieldset>`;
  };
  const ti = (id, type, val, extra = '') => `<input id="le-${id}" type="${type}" value="${esc(val ?? '')}" ${extra}>`;
  const ed = openModal(idx == null ? 'Thêm khoản vay' : 'Sửa: ' + l.ten, `
    ${fld('Tên khoản vay *', ti('ten', 'text', l.ten, 'maxlength="60" placeholder="VD: Vay mua ô tô"'), 'Tên ngắn để nhận ra khoản vay, tối đa 60 ký tự.')}
    <div class="grid2 f">
      ${fld('Cách trả *', `<select id="le-kieu"><option value="tra_gop">Trả góp: gốc đều hằng tháng + lãi</option><option value="tra_lai">Hằng tháng trả lãi, gốc trả cuối kỳ</option></select>`, 'Vay mua xe thường là trả góp; vay thế chấp ngắn hạn thường chỉ trả lãi.')}
      ${fld('Số tiền vay (đ) *', moneyIn('id="le-so_tien_vay" data-req data-min="1000000" data-max="10000000000"', l.so_tien_vay), 'Số tiền ngân hàng giải ngân, ví dụ 450.000.000.')}
      ${fld('Ngày giải ngân *', ti('ngay_giai_ngan', 'date', l.ngay_giai_ngan, `data-req min="2000-01-01" max="${addDays(todayStr(), 366)}"`), 'Ngày bắt đầu tính lãi, không quá 1 năm sau hôm nay.')}
      ${fld('Thời hạn (tháng)', intIn('id="le-so_thang"', l.so_thang, 1, 480, 'VD: 84'), 'Ví dụ 84 tháng = 7 năm (tối đa 480). Để trống nếu dùng "Ngày đáo hạn cụ thể" hoặc chưa biết.')}
      ${fld('Ngày trả hằng tháng *', intIn('id="le-ngay_tra" data-req', l.ngay_tra, 1, 31, 'VD: 15'), 'Từ 1 đến 31. Tháng không có ngày đó thì trả ngày cuối tháng.')}
      ${fld('Gốc mỗi kỳ (đ)', moneyIn('id="le-goc_moi_ky" data-min="10000"', l.goc_moi_ky), 'Bắt buộc với trả góp, ví dụ 5.350.000. Bỏ trống nếu chỉ trả lãi.')}
      ${fld('Tháng trả kỳ đầu', monIn('id="le-ky_dau"', l.ky_dau), 'Dạng MM/YYYY, ví dụ 06/2024. Từ tháng giải ngân đến 12 tháng sau. Để trống: tháng liền sau tháng giải ngân.')}
      ${fld('Nhắc trước (ngày)', intIn('id="le-nhac_truoc"', l.nhac_truoc, 0, 30, '5'), 'Cảnh báo trên trang và Telegram trước hạn bao nhiêu ngày (0–30).')}
      ${fld('Ngày đáo hạn cụ thể', ti('ngay_ket_thuc', 'date', l.ngay_ket_thuc), 'Nếu ngân hàng ghi rõ ngày đáo hạn. Nhập ngày này thì để trống "Thời hạn" (hoặc nhập thời hạn khớp với ngày này).')}
      ${fld('Nhóm', ti('nhom', 'text', l.nhom, 'maxlength="30" placeholder="VD: nha"'), 'Các khoản đảo nợ nối tiếp nhau dùng chung một nhóm (chữ không dấu, không khoảng trắng).')}
    </div>
    <label class="chk"><input id="le-dao" type="checkbox" ${l.dao_no ? 'checked' : ''}> Gốc cuối kỳ trả bằng khoản vay mới (đảo nợ)</label>
    <label class="chk"><input id="le-lui" type="checkbox" ${l.lui_ngay_nghi !== false ? 'checked' : ''}> Rơi vào thứ 7, chủ nhật thì dời sang thứ 2</label>
    ${Object.keys(LIST_DEFS).map(listHtml).join('')}
    <div class="actions modal-act"><button type="button" class="btn primary" id="le-save">${icon('i-check')}Lưu khoản vay</button>${idx == null ? '<button type="button" class="btn" id="le-cancel">Hủy</button>' : `<button type="button" class="btn danger" id="le-del">${icon('i-trash')}Xóa</button>`}</div>`);
  $('#le-kieu').value = l.kieu || 'tra_gop'; markClean();
  ed.onclick = e => {
    const b = e.target.closest('button'); if (!b) return;
    if (b.dataset.addrow) { const key = b.dataset.addrow; b.closest('.actions').insertAdjacentHTML('beforebegin', rowHtml(LIST_DEFS[key], {})); const n = [...b.closest('fieldset').querySelectorAll('.lrow')].pop().querySelector('input'); if (n) n.focus(); }
    if (b.hasAttribute('data-delrow')) b.closest('.lrow').remove();
  };
  if ($('#le-cancel')) $('#le-cancel').onclick = guardClose;
  if ($('#le-del')) $('#le-del').onclick = async () => {
    if (!await ask('Xóa khoản vay?', l.ten + '\nToàn bộ lịch trả nợ của khoản này sẽ mất. Không ảnh hưởng dữ liệu chi tiêu.', { ok: 'Xóa khoản vay', danger: true })) return;
    const next = loans.slice(); next.splice(idx, 1); closeModal(); setConf('loans', next);
  };
  $('#le-save').onclick = () => {
    const g = id => $('#le-' + id), val = id => g(id).value.trim(), E = [];
    const out = { ...l, ten: val('ten'), kieu: val('kieu'), so_tien_vay: V.money(val('so_tien_vay')), ngay_giai_ngan: val('ngay_giai_ngan'),
      so_thang: val('so_thang') ? V.num(val('so_thang')) : null, ngay_tra: V.num(val('ngay_tra')), goc_moi_ky: V.money(val('goc_moi_ky')), ky_dau: V.mon(val('ky_dau')),
      nhac_truoc: val('nhac_truoc') === '' ? 5 : V.num(val('nhac_truoc')), lui_ngay_nghi: g('lui').checked,
      ngay_ket_thuc: val('ngay_ket_thuc') || undefined, nhom: val('nhom') || undefined, dao_no: g('dao').checked || undefined };
    const gd = out.ngay_giai_ngan, okGd = V.isDate(gd) && !V.dateErr(gd, true, '2000-01-01', addDays(todayStr(), 366));
    if (!out.ten) E.push([g('ten'), 'Nhập tên khoản vay']);
    else if (out.ten.length > 60) E.push([g('ten'), 'Tối đa 60 ký tự']);
    if (!out.so_tien_vay) E.push([g('so_tien_vay'), 'Nhập số tiền vay']); else if (out.so_tien_vay < 1e6) E.push([g('so_tien_vay'), 'Tối thiểu 1.000.000 đ']); else if (out.so_tien_vay > 10e9) E.push([g('so_tien_vay'), 'Số tiền quá lớn, kiểm tra lại số 0']);
    E.push([g('ngay_giai_ngan'), V.dateErr(gd, true, '2000-01-01', addDays(todayStr(), 366), 'Ngày giải ngân')]);
    if (out.so_thang != null && (!Number.isInteger(out.so_thang) || out.so_thang < 1 || out.so_thang > 480)) E.push([g('so_thang'), 'Nhập số tháng nguyên từ 1 đến 480']);
    E.push([g('ngay_tra'), V.day(val('ngay_tra'))]);
    if (out.kieu === 'tra_gop') {
      if (!out.goc_moi_ky) E.push([g('goc_moi_ky'), 'Trả góp cần nhập gốc mỗi kỳ']);
      else if (out.goc_moi_ky < 10000) E.push([g('goc_moi_ky'), 'Tối thiểu 10.000 đ']);
      else if (out.goc_moi_ky > out.so_tien_vay) E.push([g('goc_moi_ky'), 'Gốc mỗi kỳ không được lớn hơn số tiền vay']);
    }
    if (out.ky_dau === '!') E.push([g('ky_dau'), V.monErr(val('ky_dau'))]);
    else if (out.ky_dau && okGd && out.ky_dau < monthOf(gd)) E.push([g('ky_dau'), 'Không được trước tháng giải ngân']);
    else if (out.ky_dau && okGd && out.ky_dau > addMonth(monthOf(gd), 12)) E.push([g('ky_dau'), 'Không được quá 12 tháng sau tháng giải ngân']);
    if (!Number.isInteger(out.nhac_truoc) || out.nhac_truoc < 0 || out.nhac_truoc > 30) E.push([g('nhac_truoc'), 'Nhập số ngày nguyên từ 0 đến 30']);
    if (out.ngay_ket_thuc) {
      const m = V.dateErr(out.ngay_ket_thuc, false, okGd ? addDays(gd, 1) : '', okGd ? addDays(gd, 365 * 40) : '', 'Ngày đáo hạn');
      if (m) E.push([g('ngay_ket_thuc'), m]);
      else if (okGd && out.so_thang && addMonth(monthOf(gd), out.so_thang) !== monthOf(out.ngay_ket_thuc))
        E.push([g('so_thang'), `Không khớp ngày đáo hạn ${fmtD(out.ngay_ket_thuc)}. Để trống ô này hoặc sửa cho khớp`]);
    }
    // ngày cuối cùng còn tính lãi (để giới hạn các dòng bên dưới)
    const endD = out.ngay_ket_thuc && V.isDate(out.ngay_ket_thuc) ? out.ngay_ket_thuc : okGd && out.so_thang > 0 ? dueOf(addMonth(monthOf(gd), out.so_thang), +gd.slice(8)) : '';
    const endM = endD ? monthOf(endD) : '', firstM = out.ky_dau && out.ky_dau !== '!' ? out.ky_dau : okGd ? addMonth(monthOf(gd), 1) : '';
    if (out.nhom && !/^[a-z0-9_-]+$/i.test(out.nhom)) E.push([g('nhom'), 'Chỉ dùng chữ không dấu, số, gạch ngang (VD: nha)']);
    // các danh sách
    const rowsOf = key => [...ed.querySelectorAll(`fieldset[data-list="${key}"] .lrow`)].map(row => {
      const o = { _row: row }; row.querySelectorAll('input, select').forEach(i => { const raw = i.value.trim(); o[i.dataset.k] = i.matches('[data-month]') ? V.mon(raw) : raw; o['_' + i.dataset.k] = i; }); return o;
    }).filter(o => LIST_DEFS[key].fields.some(([k]) => o[k]));
    const inRange = d => (!okGd || d >= gd) && (!endD || d <= endD);
    const rangeTxt = (okGd ? ' (từ ' + fmtD(gd) : ' (') + (endD ? ' đến ' + fmtD(endD) : '') + ')';
    const ls = rowsOf('lai_suat');
    if (!ls.length) E.push([ed.querySelector('[data-addrow=lai_suat]'), 'Cần ít nhất một mức lãi suất']);
    ls.forEach(r => {
      if (!V.isDate(r.tu_ngay)) E.push([r._tu_ngay, 'Dòng lãi suất: chọn ngày']); else if (!inRange(r.tu_ngay)) E.push([r._tu_ngay, 'Ngày đổi lãi phải trong thời gian vay' + rangeTxt]);
      const m = V.rate(r.nam); if (m) E.push([r._nam, 'Dòng lãi suất: ' + m.toLowerCase()]);
    });
    const dates = ls.map(r => r.tu_ngay).filter(Boolean);
    ls.forEach(r => { if (r.tu_ngay && dates.filter(d => d === r.tu_ngay).length > 1) E.push([r._tu_ngay, 'Trùng ngày với một dòng lãi suất khác']); });
    if (okGd && dates.length && !dates.some(d => d <= gd)) E.push([ls[0]._tu_ngay, 'Phải có một mức lãi từ ngày giải ngân ' + fmtD(gd)]);
    const tt = rowsOf('tra_truoc');
    tt.forEach(r => {
      if (!V.isDate(r.ngay)) E.push([r._ngay, 'Chọn ngày trả trước']); else if (!inRange(r.ngay)) E.push([r._ngay, 'Ngày trả trước phải trong thời gian vay' + rangeTxt]);
      const n = V.money(r.so_tien); if (!n) E.push([r._so_tien, 'Nhập số tiền trả trước']); else if (n > out.so_tien_vay) E.push([r._so_tien, 'Lớn hơn số tiền vay']);
    });
    const sumTT = tt.reduce((a, r) => a + V.money(r.so_tien), 0);
    if (tt.length && out.so_tien_vay && sumTT >= out.so_tien_vay) E.push([tt[tt.length - 1]._so_tien, 'Tổng trả trước (' + fmt(sumTT) + ' đ) phải nhỏ hơn số tiền vay']);
    const td = rowsOf('tam_dung_goc');
    td.forEach(r => {
      if (!V.isMonth(r.tu_ky)) E.push([r._tu_ky, V.monErr(r._tu_ky.value, true).replace('Nhập tháng', 'Nhập tháng bắt đầu')]);
      if (!V.isMonth(r.den_ky)) E.push([r._den_ky, V.monErr(r._den_ky.value, true).replace('Nhập tháng', 'Nhập tháng kết thúc')]);
      else if (V.isMonth(r.tu_ky) && r.den_ky < r.tu_ky) E.push([r._den_ky, '"Đến tháng" phải sau hoặc bằng "Từ tháng"']);
      if (V.isMonth(r.tu_ky) && firstM && r.tu_ky < firstM) E.push([r._tu_ky, 'Không được trước kỳ trả đầu tiên ' + monTxt(firstM)]);
      if (V.isMonth(r.den_ky) && endM && r.den_ky > endM) E.push([r._den_ky, 'Không được sau tháng đáo hạn ' + monTxt(endM)]);
    });
    td.forEach((r, i) => { if (td.some((x, j) => j < i && V.isMonth(x.tu_ky) && V.isMonth(x.den_ky) && r.tu_ky <= x.den_ky && r.den_ky >= x.tu_ky)) E.push([r._tu_ky, 'Chồng lên một khoảng tạm dừng khác']); });
    const dn = rowsOf('doi_ngay');
    dn.forEach(r => {
      if (!V.isMonth(r.thang)) E.push([r._thang, V.monErr(r._thang.value, true)]);
      else if (firstM && r.thang < firstM) E.push([r._thang, 'Không được trước kỳ trả đầu tiên ' + monTxt(firstM)]);
      else if (endM && r.thang > endM) E.push([r._thang, 'Không được sau tháng đáo hạn ' + monTxt(endM)]);
      if (!V.isDate(r.ngay)) E.push([r._ngay, r.ngay ? 'Ngày không hợp lệ' : 'Chọn ngày trả thật']);
      else if (V.isMonth(r.thang)) { const m = doiNgayErr(r.thang, r.ngay, out.ngay_tra); if (m) E.push([r._ngay, m]); }
    });
    if (new Set(dn.map(r => r.thang)).size < dn.length) E.push([dn[dn.length - 1]._thang, 'Trùng tháng với dòng khác']);
    if (!vShow(ed, E)) return;
    out.lai_suat = ls.map(r => ({ tu_ngay: r.tu_ngay, nam: V.num(r.nam) })).sort((a, b) => a.tu_ngay.localeCompare(b.tu_ngay));
    out.tra_truoc = tt.map(r => ({ ngay: r.ngay, so_tien: V.money(r.so_tien), ghi_chu: r.ghi_chu || '' }));
    out.tam_dung_goc = td.map(r => ({ tu_ky: r.tu_ky, den_ky: r.den_ky }));
    out.doi_ngay = Object.fromEntries(dn.map(r => [r.thang, r.ngay]));
    if (out.kieu === 'tra_lai') out.goc_moi_ky = 0;
    let sc; try { sc = LoanEngine.schedule(out, todayStr()); } catch (e) { toast('Cấu hình chưa hợp lệ: ' + e.message, 'err'); return; }
    // ngày trả đã đổi không được trùng hoặc vượt qua kỳ liền trước / liền sau
    const E2 = [];
    sc.rows.forEach((r, i) => {
      if (r.so_ngay > 0) return;
      const prevTh = i ? sc.rows[i - 1].thang : null, row = dn.find(x => x.thang === r.thang) || dn.find(x => x.thang === prevTh);
      if (row) E2.push([row._ngay, i ? `Phải sau ngày trả kỳ trước (${fmtD(r.tu_ngay)}) và trước kỳ sau` : `Phải sau ngày giải ngân (${fmtD(r.tu_ngay)})`]);
    });
    if (!vShow(ed, E2)) return;
    const next = loans.slice(); if (idx == null) next.push(out); else next[idx] = out;
    closeModal(); if (idx == null) openLoan = out.id; setConf('loans', next); toast('Đã lưu khoản vay', 'ok');
  };
}
/* ---------- Tổng hợp › Nợ vay ---------- */
let thView = load('cthn.thview', 'ct'), debtYear = null;
const GCOL = ['var(--g0)', 'var(--g1)', 'var(--g2)', 'var(--g3)'];   // màu khoản vay, khai báo trong styles.css
/** Gom các khoản vay theo nhóm (khoản đảo nợ nối tiếp tính chung) và tính số liệu tổng/đã trả/còn lại */
function debtModel() {
  const today = todayStr(), loans = conf().loans || [], map = new Map();
  loans.forEach((l, i) => {
    const c = loanCtx(l, i, today); if (!c.s) return;
    const key = l.nhom || l.id, name = baseName(l.ten);
    if (!map.has(key)) map.set(key, { key, name, short: /ô tô|oto|\bxe\b/i.test(name) ? 'Ô tô' : /nhà/i.test(name) ? 'Nhà' : name, ctx: [], rows: [] });
    const g = map.get(key); g.ctx.push(c);
    c.s.rows.forEach(r => g.rows.push({ ...r, loan: l, cash: cg(r) + r.tra_truoc }));
  });
  const gs = [...map.values()];
  gs.forEach((g, j) => {
    g.color = GCOL[j % GCOL.length];
    g.rows.sort((a, b) => a.ngay.localeCompare(b.ngay));
    const paid = g.rows.filter(r => r.da_qua), fut = g.rows.filter(r => !r.da_qua);
    const act = g.ctx.filter(c => c.s.ky_toi);
    g.paidG = paid.reduce((a, r) => a + r.cash, 0); g.paidL = paid.reduce((a, r) => a + r.lai, 0);
    g.duNo = act.reduce((a, c) => a + c.s.du_no_hien_tai, 0);
    g.remG = g.duNo; g.remL = fut.reduce((a, r) => a + r.lai, 0);
    g.totG = g.paidG + g.remG; g.totL = g.paidL + g.remL;
    g.accrued = act.reduce((a, c) => a + c.s.lai_tam_tinh, 0);
    g.next = act.map(c => ({ ...c.s.ky_toi, loan: c.l, con_ngay: c.s.con_ngay })).sort((a, b) => a.ngay.localeCompare(b.ngay))[0] || null;
    g.openEnded = act.some(c => !c.s.dao_han);
    g.lastDate = g.rows.length ? g.rows[g.rows.length - 1].ngay : null;
    g.daoHan = act.map(c => c.s.dao_han).filter(Boolean).sort().pop() || null;
    g.loanOrig = g.ctx[0] ? g.ctx[0].l.so_tien_vay : 0;
  });
  return gs;
}
/** Các mốc sắp tới: đổi lãi suất, hết tạm dừng trả gốc, đáo hạn */
function debtMilestones(gs) {
  const today = todayStr(), out = [];
  gs.forEach(g => g.ctx.filter(c => c.s.ky_toi).forEach(c => {
    const l = c.l;
    (l.lai_suat || []).filter(r => r.tu_ngay > today).forEach(r => out.push({ d: r.tu_ngay, g, t: `Đổi lãi suất sang <b>${pc(r.nam)}/năm</b>` }));
    (l.tam_dung_goc || []).forEach(t => {
      const r = c.s.rows.find(x => x.thang > t.den_ky && x.goc > 0);
      if (r && !r.da_qua) out.push({ d: r.ngay, g, t: `Hết tạm dừng, trả gốc trở lại <b>${fmt(r.goc)} đ</b>/kỳ (kỳ này tổng <b>${fmt(r.tong)} đ</b>)` });
    });
    if (c.s.dao_han && c.s.dao_han > today) {
      const last = c.s.rows[c.s.rows.length - 1];
      out.push({ d: c.s.dao_han, g, t: l.dao_no ? `Đáo hạn, đảo nợ ${fmt(last.goc)} đ sang khoản vay mới` : `Đáo hạn, tất toán. Kỳ cuối trả <b>${fmt(last.tong)} đ</b>` });
    }
  }));
  return out.sort((a, b) => a.d.localeCompare(b.d));
}
const daysTo = d => Math.round((new Date(d + 'T00:00') - new Date(todayStr() + 'T00:00')) / 864e5);
/** 25 -> "còn 25 ngày"; 82 -> "còn ~3 tháng"; 1638 -> "còn ~4 năm 6 tháng" */
function fmtLeft(d) {
  const n = daysTo(d); if (n < 0) return 'đã qua'; if (n === 0) return 'hôm nay'; if (n <= 60) return 'còn ' + n + ' ngày';
  const mo = Math.round(n / 30.44); if (mo < 12) return 'còn ~' + mo + ' tháng';
  const y = Math.floor(mo / 12), r = mo % 12; return 'còn ~' + y + ' năm' + (r ? ' ' + r + ' tháng' : '');
}
function renderDebtView() {
  const el = $('#th-no'), face = $('#th-no-face'), gs = debtModel();
  if (!gs.length) { face.innerHTML = `<div class="hero"><b class="num">0 đ</b><span class="hero-s">Chưa có khoản vay nào.</span></div>`; el.innerHTML = `<div class="card">${emptyHtml('i-bank', 'Vào tab Khoản vay để thêm khoản vay đầu tiên.')}</div>`; return; }
  const today = todayStr(), sum = k => gs.reduce((a, g) => a + g[k], 0);
  const T = { paidG: sum('paidG'), paidL: sum('paidL'), remG: sum('remG'), remL: sum('remL'), totG: sum('totG'), totL: sum('totL'), duNo: sum('duNo') };
  const open = gs.some(g => g.openEnded);

  // 1) Kỳ trả sắp tới
  const nx = gs.filter(g => g.next), dau = nx.map(g => g.next.ngay).sort()[0], tong = nx.reduce((a, g) => a + g.next.tong, 0);
  if (!$('#no-n')) face.innerHTML = '<div class="hero"><span class="hero-l">Kỳ trả nợ sắp tới</span><b class="num" id="no-n"></b><span class="hero-s" id="no-s"></span></div><div class="dues" id="no-d"></div>';
  bigNum($('#no-n'), tong);
  $('#no-s').innerHTML = dau ? `<span>${fmtD(dau)}, ${fmtLeft(dau)}</span><span>Lãi tính đến hôm nay <b>${fmt(sum('accrued'))} đ</b></span>` : 'Đã trả hết các khoản vay.';
  $('#no-d').innerHTML = nx.map(g => { const n = g.next, cls = n.con_ngay <= 1 ? ' red' : n.con_ngay <= 5 ? ' warn' : '';
    return dueHtml(g.color, g.short, `gốc ${fmt(n.goc)}, lãi ${fmt(n.lai)}${n.chi_tiet_lai.length > 1 ? `<br>${n.chi_tiet_lai.map(p => `${pc(p.lai_suat)}: ${fmt(p.lai)}`).join(' + ')}` : ''}`, n.tong, cls ? `<span class="badge${cls}">${n.con_ngay === 0 ? 'Hôm nay' : 'Còn ' + n.con_ngay + ' ngày'}</span>` : dmy(n.ngay)); }).join('');

  // 2) Tổng quan nợ: tổng / đã trả / còn lại, tách ô tô - nhà, gốc - lãi
  const gonTr = v => compact(v).replace(',0 ', ' ');
  const mx = d => `<table class="mx"><tr><th></th><th>Tổng phải trả</th><th>Đã trả</th><th>Còn lại</th></tr>${[['Gốc', 'G'], ['Lãi', 'L']].map(([t, k]) => `<tr><td>${t}</td><td>${fmt(d['tot' + k])}</td><td>${fmt(d['paid' + k])}</td><td class="rem">${fmt(d['rem' + k])}</td></tr>`).join('')}<tr><td>Cộng</td><td>${fmt(d.totG + d.totL)}</td><td>${fmt(d.paidG + d.paidL)}</td><td class="rem">${fmt(d.remG + d.remL)}</td></tr></table>`;
  const card = (title, color, d, note) => `<div class="debt-card"><div class="dc-h">${ringHtml(pctOf(d.paidG, d.totG), color)}<div><h3>${esc(title)}</h3><p>Dư nợ <b>${fmt(d.duNo)} đ</b><br>Đã trả ${gonTr(d.paidG)} trên ${gonTr(d.totG)} gốc</p></div></div>${mx(d)}${note ? `<p class="muted dc-note">${note}</p>` : ''}</div>`;
  let html = `<h2 class="sec">Tổng quan nợ</h2><div class="debt-cards">` + gs.map(g => card(g.name, g.color, g,
    `${g.daoHan && !g.openEnded ? 'Đáo hạn ' + fmtD(g.daoHan) + '. ' : ''}${g.openEnded ? `Chưa có ngày đáo hạn nên lãi còn lại tạm tính 24 tháng, đến ${fmtD(g.lastDate)}. Gốc trả khi đáo hạn hoặc đảo nợ. ` : ''}${g.ctx.length > 1 ? `Gồm ${g.ctx.length} khoản vay nối tiếp, gốc đảo nợ không tính là tiền bỏ ra.` : ''}`)).join('')
    + (gs.length > 1 ? card('Tổng các khoản vay', 'var(--ac)', T, open ? 'Lãi còn lại của khoản vay chưa có ngày đáo hạn là số tạm tính.' : '') : '') + '</div>';

  // 3) Mốc quan trọng
  const ms = debtMilestones(gs);
  if (ms.length) html += `<h2 class="sec">Mốc sắp tới</h2><div class="card"><ul class="ms">${ms.map(m => `<li style="--gc:${m.g.color}"><span class="ms-d"><b>${fmtD(m.d)}</b><small>${fmtLeft(m.d)}</small></span><span class="ms-t"><b>${esc(m.g.short)}</b>${m.t}</span></li>`).join('')}</ul></div>`;

  // 4) Theo năm
  const years = [...new Set(gs.flatMap(g => g.rows.map(r => r.thang.slice(0, 4))))].sort();
  const thisY = today.slice(0, 4);
  if (!debtYear || !years.includes(debtYear)) debtYear = years.includes(thisY) ? thisY : years[years.length - 1];
  const noPlan = (g, y) => g.openEnded && g.lastDate && y > g.lastDate.slice(0, 4);   // khoản chưa có ngày đáo hạn: chỉ có lịch 24 tháng tới
  const yData = years.map(y => ({ y, st: y < thisY ? 'Đã trả' : y > thisY ? 'Dự kiến' : 'Đang trả', v: gs.map(g => g.rows.filter(r => r.thang.startsWith(y)).reduce((a, r) => ({ g: a.g + r.cash, l: a.l + r.lai }), { g: 0, l: 0 })) }));
  const tot = v => v.reduce((a, x) => a + x.g + x.l, 0);
  const yList = `<div class="ylist">${yData.map(({ y, v, st }) => `<button type="button" class="yi${y === debtYear ? ' on' : ''}" data-y="${y}" aria-pressed="${y === debtYear}"><span class="yi-h"><b>${y}</b><small>${st}</small><b class="yi-t">${fmt(tot(v))}</b></span>
      ${gs.map((g, j) => noPlan(g, y) ? `<span class="yi-r" style="--gc:${g.color}"><i></i>${esc(g.short)}<span class="np">chưa có lịch (chưa biết ngày đáo hạn)</span></span>`
      : `<span class="yi-r" style="--gc:${g.color}"><i></i>${esc(g.short)}<span>gốc <b>${fmt(v[j].g)}</b></span><span>lãi <b>${fmt(v[j].l)}</b></span></span>`).join('')}</button>`).join('')}</div>`;
  const yRows = yData.map(({ y, v, st }) => `<tr class="${y === debtYear ? 'next' : y < thisY ? 'past' : ''}" data-y="${y}"><td><b>${y}</b></td>${v.map((x, j) => noPlan(gs[j], y) ? '<td colspan="2"><small>chưa có lịch</small></td>' : `<td>${fmt(x.g)}</td><td>${fmt(x.l)}</td>`).join('')}<td><b>${fmt(tot(v))}</b></td><td>${st}</td></tr>`).join('');
  html += `<h2 class="sec">Phải trả theo năm</h2>
    ${yList}<div class="tablewrap ydesk"><table class="tbl clickable" id="debt-years"><tr><th>Năm</th>${gs.map(g => `<th>${esc(g.short)} gốc</th><th>${esc(g.short)} lãi</th>`).join('')}<th>Tổng</th><th>Trạng thái</th></tr>${yRows}
    <tr class="total"><td>Cộng</td>${gs.map(g => `<td>${fmt(g.rows.reduce((a, r) => a + r.cash, 0))}</td><td>${fmt(g.rows.reduce((a, r) => a + r.lai, 0))}</td>`).join('')}<td>${fmt(gs.reduce((a, g) => a + g.rows.reduce((b, r) => b + r.cash + r.lai, 0), 0))}</td><td></td></tr></table></div>
    <p class="muted" style="margin:0 4px">Bấm một năm để xem từng kỳ bên dưới. Gốc là tiền thật bỏ ra, không gồm gốc đảo nợ.</p>`;

  // 5) Từng kỳ trong năm
  const months = Array.from({ length: 12 }, (_, i) => debtYear + '-' + String(i + 1).padStart(2, '0'));
  let cum = 0; const phone = isPhone();
  const mRows = months.map(mm => {
    const parts = gs.map(g => g.rows.filter(r => r.thang === mm));
    if (!parts.some(p => p.length)) return '';
    const t = parts.flat().reduce((a, r) => a + r.cash + r.lai, 0); cum += t;
    const done = parts.flat().every(r => r.da_qua), soon = parts.flat().some(r => !r.da_qua && daysTo(r.ngay) <= 31);
    if (phone) return `<li class="${done ? 'past' : soon ? 'next' : ''}"><b class="pt">Tháng ${+mm.slice(5)} <small>${done ? 'đã trả' : 'dự kiến'}</small></b><b class="pv">${fmt(t)}</b>
      ${parts.map((p, j) => p.map(r => `<span class="pk" style="--gc:${gs[j].color}"><i></i><span>${esc(gs[j].short)} ${dmy(r.ngay)}<small>gốc ${fmt(r.cash)}, lãi ${fmt(r.lai)} (${rowRates(r)})${r.dao_no ? `<br>đảo nợ ${fmt(r.goc)}` : ''}</small></span><b>${fmt(r.cash + r.lai)}</b></span>`).join('')).join('')}
      <span class="ps">Cộng dồn từ đầu năm ${fmt(cum)}</span></li>`;
    return `<tr class="${done ? 'past' : soon ? 'next' : ''}"><td><b>Tháng ${+mm.slice(5)}/${mm.slice(0, 4)}</b></td>${parts.map(p => `<td>${p.length ? p.map(r => `<b>${fmt(r.cash + r.lai)}</b><small>${dmy(r.ngay)}: gốc ${fmt(r.cash)}, lãi ${fmt(r.lai)} (${rowRates(r)})${r.dao_no ? ', đảo nợ ' + fmt(r.goc) : ''}</small>`).join('') : '–'}</td>`).join('')}
      <td><b>${fmt(t)}</b></td><td>${fmt(cum)}</td><td>${done ? 'Đã trả' : 'Dự kiến'}</td></tr>`;
  }).join('');
  html += `<h2 class="sec" id="ky-nam">Từng kỳ năm ${debtYear}</h2><div class="chips yr">${years.map(y => `<button type="button" class="chip${y === debtYear ? ' on' : ''}" data-dy="${y}" aria-pressed="${y === debtYear}">${y}</button>`).join('')}</div>
    ${phone ? `<ul class="pay box" id="debt-months">${mRows}</ul>` : `<div class="tablewrap debt-wrap"><table class="tbl debt-months" id="debt-months"><tr><th>Tháng</th>${gs.map(g => `<th>${esc(g.short)}</th>`).join('')}<th>Tổng tháng</th><th>Cộng dồn năm</th><th>Trạng thái</th></tr>${mRows}</table></div>`}`;
  el.innerHTML = html;
  anim(el, gs.map(g => [g.duNo, g.paidG, g.totG, g.next ? g.next.tong : 0].join(',')).join('|') + today);
  const chip = el.querySelector('.chips.yr .on'); if (chip) chip.parentNode.scrollLeft = chip.offsetLeft - 120;
}

/* ---------- so sánh các năm ---------- */
/** đường chi tiêu 12 tháng của từng năm: năm nay đậm màu, các năm trước nhạt dần */
function cmpChart(el, years, cell) {
  const W = Math.max(240, el.clientWidth || 311), H = matchMedia('(min-width: 900px)').matches ? 200 : 150, l = 6, rP = 44, t = 12, b = 20, x = i => l + i * (W - l - rP) / 11, mx = Math.max(1, ...years.flatMap(y => Array.from({ length: 12 }, (_, i) => cell(y, i + 1)))), yy = v => t + (H - t - b) * (1 - v / mx);
  const col = j => (j === years.length - 1 ? 'var(--ac)' : j === years.length - 2 ? 'var(--tx2)' : 'color-mix(in srgb, var(--tx3) 50%, var(--card))');
  const path = y => { let d = '', pen = false; for (let i = 0; i < 12; i++) { const v = cell(y, i + 1); if (!v) { pen = false; continue; } d += (pen ? 'L' : 'M') + x(i).toFixed(1) + ' ' + yy(v).toFixed(1); pen = true; } return d; };
  const cap = i => (i < 0 ? years.map((y, j) => `<span class="lg-i"><i style="--c:${col(j)}"></i>${y}</span>`).join('') : `<b>Tháng ${i + 1}</b>` + years.map((y, j) => `<span class="lg-i"><i style="--c:${col(j)}"></i>${y}: ${cell(y, i + 1) ? compact(cell(y, i + 1)) : 'chưa có'}</span>`).join(''));
  el.innerHTML = `<p class="ln-cap"></p><svg class="ln" viewBox="0 0 ${W} ${H}" role="img" aria-label="Chi tiêu từng tháng của các năm ${years.join(', ')}">
    ${vach(mx).map(v => `<line class="grid" x1="0" x2="${W - 36}" y1="${yy(v).toFixed(1)}" y2="${yy(v).toFixed(1)}"/><text x="${W}" y="${(yy(v) + 4).toFixed(1)}" text-anchor="end">${compact(v).replace(',0 ', ' ')}</text>`).join('')}
    ${Array.from({ length: 12 }, (_, i) => `<text x="${x(i).toFixed(1)}" y="${H - 5}" text-anchor="${i === 0 ? 'start' : i === 11 ? 'end' : 'middle'}">${i % 2 && W < 500 ? '' : 'T' + (i + 1)}</text>`).join('')}
    <line class="cur" y1="${t - 6}" y2="${H - b}" x1="-9" x2="-9"/>${years.map((y, j) => `<path pathLength="1" d="${path(y)}" stroke="${col(j)}"/>`).join('')}<g class="pts"></g></svg>`;
  const c = el.querySelector('.ln-cap'), sv = el.querySelector('svg'), ln = sv.querySelector('.cur'), pts = sv.querySelector('.pts'); c.innerHTML = cap(-1);
  const sel = i => { c.innerHTML = cap(i); ln.setAttribute('x1', i < 0 ? -9 : x(i)); ln.setAttribute('x2', i < 0 ? -9 : x(i)); pts.innerHTML = i < 0 ? '' : years.map((y, j) => (cell(y, i + 1) ? `<circle cx="${x(i).toFixed(1)}" cy="${yy(cell(y, i + 1)).toFixed(1)}" r="4.5" fill="${col(j)}" stroke="var(--card)" stroke-width="2"/>` : '')).join(''); };
  const at = cx => { const r = sv.getBoundingClientRect(); return Math.max(0, Math.min(11, Math.round(((cx - r.left) / r.width * W - l) / ((W - l - rP) / 11)))); };
  let x0 = 0, y0 = 0; sv.addEventListener('touchstart', e => { x0 = e.touches[0].clientX; y0 = e.touches[0].clientY; }, { passive: true });
  sv.addEventListener('touchmove', e => { const p = e.touches[0]; if (Math.abs(p.clientX - x0) > Math.abs(p.clientY - y0)) sel(at(p.clientX)); }, { passive: true });
  sv.onclick = e => sel(at(e.clientX)); if (matchMedia('(hover: hover) and (pointer: fine)').matches) { sv.onmousemove = e => sel(at(e.clientX)); sv.onmouseleave = () => sel(-1); }
}
function renderCompare() {
  const p = $('#th-nguoi').value, hm = $('#cmp-hm').value, ch = $('#cmp-chart');
  const rs = records().filter(r => (!p || r.nguoi === p) && (!hm || r.hangmuc === hm));
  const years = [...new Set(rs.map(r => r.thang.slice(0, 4)))].sort();
  if (!years.length) { ch.innerHTML = emptyHtml('i-chart', 'Chưa có dữ liệu'); $('#cmp-table').innerHTML = ''; return; }
  const sum = {};
  for (const r of rs) sum[r.thang] = (sum[r.thang] || 0) + r.tien;
  const cell = (y, mm) => sum[y + '-' + String(mm).padStart(2, '0')] || 0;
  cmpChart(ch, years, cell); anim(ch, rs.length + '|' + p + hm + Object.values(sum).join());
  let html = '<tr><th>Tháng</th>' + years.map(y => `<th>${y}</th>`).join('') + '</tr>';
  const nay = todayStr().slice(0, 7);
  for (let i = 1; i <= 12; i++) {
    html += `<tr${years[years.length - 1] + '-' + String(i).padStart(2, '0') === nay ? ' class="now"' : ''}><td><span class="lg">Tháng&nbsp;</span><span class="sm">T</span>${i}</td>` + years.map((y, j) => {
      const v = cell(y, i), prev = j ? cell(years[j - 1], i) : 0;
      const pct = j && v && prev ? ` <small class="${v > prev ? 'up' : 'down'}">${v > prev ? '+' : '−'}${Math.abs(Math.round((v - prev) / prev * 100))}%</small>` : '';
      return `<td>${v ? fmt(v) : '–'}${pct}</td>`;
    }).join('') + '</tr>';
  }
  const ytot = y => rs.filter(r => r.thang.startsWith(y)).reduce((a, r) => a + r.tien, 0);
  const ymon = y => new Set(rs.filter(r => r.thang.startsWith(y)).map(r => r.thang)).size || 1;
  html += '<tr class="total"><td>Cả năm</td>' + years.map(y => `<td>${fmt(ytot(y))}</td>`).join('') + '</tr>';
  html += '<tr class="total"><td>Trung bình tháng</td>' + years.map(y => `<td>${fmt(ytot(y) / ymon(y))}</td>`).join('') + '</tr>';
  html += '<tr><td>Số tháng có dữ liệu</td>' + years.map(y => `<td>${ymon(y)}</td>`).join('') + '</tr>';
  $('#cmp-table').innerHTML = html;
}

/* ---------- ngân sách ---------- */
function renderBudgetForm() {
  if (document.activeElement && document.activeElement.closest && document.activeElement.closest('#budgetForm')) return;
  const b = conf().budgets || {};
  $('#budgetForm').innerHTML = catsAll().filter(c => c !== 'Chưa rõ').map(c =>
    `<label class="fld bud">${catTile(c, 's')}<span>${esc(c)}</span><input type="text" data-cat="${esc(c)}" data-money data-min="1000" data-max="1000000000" inputmode="numeric" autocomplete="off" placeholder="Không đặt" value="${b[c] ? fmt(b[c]) : ''}" aria-label="Ngân sách ${esc(c)}"><small class="err"></small></label>`).join('');
  const n = Object.values(b).filter(Boolean).length;
  $('#budgetSub').textContent = n ? `Đã đặt ${n} hạng mục, tổng ${fmt(Object.values(b).reduce((a, x) => a + (+x || 0), 0))} đ/tháng` : 'Chưa đặt hạng mục nào';
  setColl($('#budgetColl'), collOpen.has('budget'));
}
function saveBudgets() {
  const out = {}, E = [];
  document.querySelectorAll('#budgetForm input').forEach(i => {
    const n = V.money(i.value); if (!n) return;
    if (n < 1000) E.push([i, 'Tối thiểu 1.000 đ']); else if (n > 1e9) E.push([i, 'Quá lớn, kiểm tra lại số 0']); else out[i.dataset.cat] = n;
  });
  if (!vShow($('#budgetForm'), E)) return;
  setConf('budgets', out); toast('Đã lưu ngân sách ' + Object.keys(out).length + ' hạng mục', 'ok');
}

/* ---------- thành viên & hạng mục thêm ---------- */
function renderCatalog() {
  if (document.activeElement && document.activeElement.closest && document.activeElement.closest('#catalogColl')) return;
  const c = conf(), ppl = people().filter(x => x !== 'Chung'), extra = c.cats_extra || [];
  $('#cfg-people').value = ppl.join(', ');
  $('#cfg-cats').value = extra.join(', ');
  $('#catalogSub').textContent = `${ppl.length} thành viên và Chung${extra.length ? ', ' + extra.length + ' hạng mục thêm' : ''}`;
  setColl($('#catalogColl'), collOpen.has('catalog'));
}
const tachTen = v => [...new Set(v.split(/[,;\n]/).map(x => x.trim().replace(/\s+/g, ' ')).filter(Boolean))];
const trungTen = arr => arr.filter((x, i) => arr.findIndex(y => fold(y) === fold(x)) !== i);
const docPeople = () => tachTen($('#cfg-people').value).filter(x => x.toLowerCase() !== 'chung');
/** kiểm tra danh sách thành viên (dùng cả khi rời ô lẫn khi bấm Lưu) */
function peopleErr() {
  const ppl = docPeople(), used = x => records().filter(r => r.nguoi === x).length;
  if (!ppl.length) return 'Cần ít nhất 1 thành viên';
  if (trungTen(ppl).length) return 'Trùng tên: ' + trungTen(ppl).join(', ');
  if (ppl.some(x => !/^[\p{L}\d][\p{L}\d .'-]*$/u.test(x))) return 'Tên chỉ gồm chữ, số, khoảng trắng';
  if (ppl.some(x => x.length > 20)) return 'Mỗi tên tối đa 20 ký tự';
  if (ppl.length > 12) return 'Tối đa 12 thành viên';
  const lost = people().filter(x => x !== 'Chung' && !ppl.includes(x) && used(x));
  return lost.length ? `Không bỏ được ${lost.join(', ')} vì đã có khoản chi (${lost.map(x => fmt(used(x))).join(', ')} khoản)` : '';
}
function catsErr() {
  const cats = tachTen($('#cfg-cats').value), dup = cats.filter(x => CATS.some(c => fold(c) === fold(x)));
  if (dup.length) return 'Trùng hạng mục có sẵn: ' + dup.join(', ');
  if (trungTen(cats).length) return 'Trùng tên: ' + trungTen(cats).join(', ');
  if (cats.length > 20) return 'Tối đa 20 hạng mục thêm';
  if (cats.some(x => x.length > 50)) return 'Mỗi hạng mục tối đa 50 ký tự';
  const lost = (conf().cats_extra || []).filter(x => !cats.includes(x) && records().some(r => r.hangmuc === x));
  return lost.length ? 'Không bỏ được ' + lost.join(', ') + ' vì đang có khoản chi thuộc hạng mục này' : '';
}
function saveCatalog() {
  const ppl = docPeople(), cats = tachTen($('#cfg-cats').value);
  if (!vShow($('#catalogColl'), [[$('#cfg-people'), peopleErr()], [$('#cfg-cats'), catsErr()]])) return;
  setConf('people', ppl); setConf('cats_extra', cats); rebuildCatOptions();
  toast('Đã lưu ' + ppl.length + ' thành viên và ' + cats.length + ' hạng mục thêm', 'ok');
}
/** dựng lại danh sách hạng mục trong các ô chọn khi cấu hình thay đổi */
let catSig = '';
function rebuildCatOptions() {
  const cats = catsAll(), sig = cats.join('|'); if (sig === catSig) return; catSig = sig;
  const opts = cats.map(c => `<option>${esc(c)}</option>`).join('');
  const keep = (q, first) => { const el = $(q), v = el.value; el.innerHTML = (first || '') + opts; el.value = [...el.options].some(o => o.value === v) ? v : (first ? '' : 'Chưa rõ'); };
  keep('#f-hangmuc'); keep('#ds-hangmuc', '<option value="">Mọi hạng mục</option>'); keep('#cmp-hm', '<option value="">Mọi hạng mục</option>');
}
/* ---------- điều hướng ---------- */
const TITLES = { 'tab-nhap': 'Nhập chi tiêu', 'tab-ds': 'Danh sách', 'tab-th': 'Tổng hợp', 'tab-vay': 'Khoản vay', 'tab-cd': 'Cài đặt' };
function showTab(id) {
  const nav = $('#nav'), h = $('#pageTitle'), was = document.querySelector('.tab.active').id;
  document.querySelectorAll('.tab').forEach(t => t.classList.toggle('active', t.id === id));
  nav.querySelectorAll('button').forEach((b, i) => { const on = b.dataset.tab === id; b.classList.toggle('active', on); on ? b.setAttribute('aria-current', 'page') : b.removeAttribute('aria-current'); if (on) nav.style.setProperty('--i', i); });
  nav.classList.toggle('on-add', id === 'tab-nhap');
  if (h.textContent !== TITLES[id]) { h.textContent = TITLES[id] || ''; h.classList.remove('swap'); void h.offsetWidth; h.classList.add('swap'); }
  animSig.clear(); if (was !== id) { thAll = {}; hienMa(false); vayThang = ''; }
  renderAll(); window.scrollTo({ top: 0 });
  if (id === 'tab-nhap') noteHero.refresh(true); if (id === 'tab-vay') noteLoan.refresh();
}
function renderAll() {
  renderSync();
  const active = document.querySelector('.tab.active').id;
  if (document.activeElement && document.activeElement.matches && document.activeElement.matches('.modal input, .modal select')) return;   // đang gõ trong khung trượt thì chưa vẽ lại
  rebuildCatOptions();
  if (active === 'tab-nhap') {
    if ($('#formHome').contains($('#form'))) { state.form.nguois = state.form.nguois.filter(p => people().includes(p)); renderFormChips(); renderQuickNames(); }
    renderToday(); renderAlerts();
  }
  if (active === 'tab-vay') renderLoans();
  if (active === 'tab-cd') { renderBudgetForm(); renderCatalog(); setColl($('#connColl'), collOpen.has('conn') || !state.cfg.url); renderCfgTip(); $('#cfg-ghiso').checked = conf().ghi_so !== false; seg($('#themeSeg'), 't', themeMode()); }
  if (active === 'tab-ds') renderList();
  if (active === 'tab-th') {
    seg($('#th-view'), 'v', thView); const ct = thView === 'ct';
    $('#th-ct').hidden = $('#th-ct-face').hidden = !ct; $('#th-no').hidden = $('#th-no-face').hidden = ct;
    if (ct) renderSummary(); else renderDebtView();
  }
}

/** bỏ dấu, chữ thường: "Phở bò" -> "pho bo" (nhớ kết quả vì gọi lại rất nhiều khi tìm) */
const foldMemo = new Map();
const fold = t => { t = String(t); let v = foldMemo.get(t); if (v === undefined) { v = t.normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/đ/g, 'd').replace(/Đ/g, 'D').toLowerCase(); foldMemo.set(t, v); } return v; };
/** Biến <select> thành ô chọn đồng nhất trên mọi thiết bị (giữ select gốc để code dùng .value / change).
 *  opts.title: tiêu đề khung chọn; opts.clear: giá trị khi bấm × (bỏ chọn); opts.onClear: hàm riêng khi bấm ×;
 *  opts.cat: hiện icon hạng mục; opts.tag: hàm trả về chữ nhỏ bên phải; opts.gon: rút gọn tên hạng mục trên nút.
 *  Khung chọn gắn ngay vào body để không bị khung cha cắt mất. */
function comboSelect(sel, opts = {}) {
  const wrap = document.createElement('div'), bg = document.createElement('div'), pop = document.createElement('div'); wrap.className = 'combo'; bg.className = 'combo-bg'; pop.className = 'combo-pop'; bg.hidden = pop.hidden = true;
  sel.parentNode.insertBefore(wrap, sel); wrap.appendChild(sel); sel.classList.add('combo-src'); sel.tabIndex = -1;
  const canClear = opts.clear !== undefined || !!opts.onClear, name = sel.getAttribute('aria-label') || opts.title || 'Chọn';
  wrap.insertAdjacentHTML('beforeend', `<button type="button" class="combo-btn" aria-haspopup="listbox" aria-expanded="false"><span></span>${icon('i-down')}</button>${canClear ? `<button type="button" class="combo-clr" aria-label="Bỏ chọn" hidden>${icon('i-x')}</button>` : ''}`);
  pop.innerHTML = `<div class="combo-head"><span class="grab" aria-hidden="true"></span>${esc(opts.title || 'Chọn')}<button type="button" class="combo-x" aria-label="Đóng">${icon('i-x')}</button></div>
    <label class="search">${icon('i-search')}<input type="search" placeholder="Tìm…" autocomplete="off" aria-label="Tìm trong danh sách"></label><ul role="listbox" aria-label="${esc(name)}"></ul>`;
  document.body.append(bg, pop);
  const btn = wrap.querySelector('.combo-btn'), clr = wrap.querySelector('.combo-clr'), q = pop.querySelector('input'), ul = pop.querySelector('ul'), touch = matchMedia('(pointer: coarse)').matches;   // màn cảm ứng: không tự bật bàn phím
  const isCat = v => opts.cat && v && (CATS.includes(v) || (conf().cats_extra || []).includes(v));
  const isDefault = () => (opts.onClear ? !!opts.isDefault?.() : sel.value === opts.clear);
  const refresh = () => {
    const o = sel.options[sel.selectedIndex], t = o ? o.text : '', tag = opts.tag ? opts.tag() : '';
    btn.innerHTML = `${isCat(sel.value) && opts.cat !== 'list' ? catTile(sel.value, 's') : ''}<span>${esc(opts.gon ? catShort(t) : t)}</span>${tag ? `<em>${esc(tag)}</em>` : ''}${icon('i-down')}`; btn.setAttribute('aria-label', name + ': ' + t);
    if (clr) { clr.hidden = isDefault(); wrap.classList.toggle('has-clr', !clr.hidden); }
  };
  const d = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
  Object.defineProperty(sel, 'value', { get() { return d.get.call(this); }, set(v) { d.set.call(this, v); refresh(); } });
  new MutationObserver(refresh).observe(sel, { childList: true });
  let hi = 0;
  const list = () => {
    const f = fold(q.value.trim()), all = [...sel.options], opt = all.filter(o => !f || fold(o.text).includes(f));
    pop.querySelector('.search').hidden = all.length <= 15;   // danh sách ngắn (≤ 15) thì không cần ô tìm
    hi = Math.min(hi, Math.max(0, opt.length - 1));
    ul.innerHTML = opt.map((o, i) => `<li role="option" data-v="${esc(o.value)}" aria-selected="${o.value === sel.value}" class="${o.value === sel.value ? 'sel' : ''}${i === hi && !touch ? ' hi' : ''}">${isCat(o.value) ? catTile(o.value, 's') : ''}<span>${esc(o.text)}</span>${o.value === sel.value ? icon('i-check') : ''}</li>`).join('') || '<li class="none">Không có lựa chọn phù hợp</li>';
  };
  const off = () => { bg.hidden = true; wrap.classList.remove('open'); btn.setAttribute('aria-expanded', 'false'); if ($('#modal').hidden) document.body.classList.remove('lock'); };
  const close = () => { if (pop.hidden || pop.classList.contains('closing')) return; off(); if (isPhone()) sheetOut(pop, pop); else pop.hidden = true; };
  const pick = v => { if (v == null) return; sel.value = v; sel.dispatchEvent(new Event('change', { bubbles: true })); close(); btn.focus({ preventScroll: true }); };
  const place = () => { // máy tính: đặt sát nút, không tràn mép phải / mép dưới
    const r = btn.getBoundingClientRect(), w = Math.max(r.width, 270), h = Math.min(400, pop.scrollHeight); pop.style.width = w + 'px'; pop.style.left = Math.max(8, Math.min(r.left, innerWidth - w - 8)) + 'px';
    pop.style.top = (r.bottom + 6 + h > innerHeight - 8 ? Math.max(8, r.top - h - 6) : r.bottom + 6) + 'px';
  };
  bg.onclick = close; pop.querySelector('.combo-x').onclick = close; dragClose(pop.querySelector('.combo-head'), pop, close);
  if (clr) clr.onclick = e => { e.preventDefault(); e.stopPropagation(); close(); if (opts.onClear) { opts.onClear(); refresh(); } else pick(opts.clear); };
  btn.onclick = e => {
    e.preventDefault(); if (!pop.hidden) return close();
    if (document.activeElement && document.activeElement.matches('input')) document.activeElement.blur();   // cất bàn phím trước khi mở danh sách
    q.value = ''; hi = Math.max(0, sel.selectedIndex); list(); wrap.classList.add('open'); btn.setAttribute('aria-expanded', 'true');
    if (isPhone()) { bg.hidden = false; document.body.classList.add('lock'); sheetIn(pop, pop); } else { pop.hidden = false; place(); }
    if (!touch && !pop.querySelector('.search').hidden) q.focus({ preventScroll: true });
    const s2 = ul.querySelector('.sel'); if (s2) ul.scrollTop = s2.offsetTop - ul.offsetTop - ul.clientHeight / 2 + 24;   // cuộn trong danh sách, không kéo cả trang
  };
  btn.onkeydown = e => { if (e.key === 'ArrowDown' && pop.hidden) { e.preventDefault(); btn.click(); } };
  q.oninput = () => { hi = 0; list(); };
  const keys = e => {
    const n = ul.querySelectorAll('li[data-v]').length;
    if (e.key === 'ArrowDown') { hi = Math.min(n - 1, hi + 1); list(); e.preventDefault(); }
    else if (e.key === 'ArrowUp') { hi = Math.max(0, hi - 1); list(); e.preventDefault(); }
    else if (e.key === 'Enter') { const li = ul.querySelectorAll('li[data-v]')[hi]; if (li) pick(li.dataset.v); e.preventDefault(); }
    else if (e.key === 'Escape') { close(); btn.focus(); e.stopPropagation(); }
  };
  pop.addEventListener('keydown', keys);
  ul.onclick = e => { const li = e.target.closest('li[data-v]'); if (li) pick(li.dataset.v); };
  document.addEventListener('click', e => { if (!pop.hidden && !wrap.contains(e.target) && !pop.contains(e.target)) close(); });
  addEventListener('scroll', () => { if (!pop.hidden && !isPhone()) close(); }, { passive: true });
  sel.addEventListener('change', refresh);
  refresh();
  return { refresh };
}

/* ---------- nền sáng / tối ---------- */
const themeMode = () => { try { const t = localStorage.getItem('cthn.theme'); return t === 'light' || t === 'dark' ? t : 'auto'; } catch (e) { return 'auto'; } };
/** t: 'light' | 'dark' | 'auto' (theo máy); bỏ trống: chỉ áp dụng lại cài đặt đang lưu */
function setTheme(t) {
  try { if (t === 'auto') localStorage.removeItem('cthn.theme'); else if (t) localStorage.setItem('cthn.theme', t); } catch (e) {}
  const m = t || themeMode(), next = m === 'auto' ? (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light') : m, r = document.documentElement;
  if (r.dataset.theme !== next) { r.classList.add('theming'); setTimeout(() => r.classList.remove('theming'), 360); r.dataset.theme = next; Note.all.forEach(n => n.refresh()); }
  const mt = document.querySelector('meta[name=theme-color]'); if (mt) mt.content = next === 'light' ? '#fcfefd' : '#000000';
  $('#themeBtn use').setAttribute('href', next === 'dark' ? '#i-sun' : '#i-moon'); $('#themeBtn').setAttribute('aria-label', next === 'dark' ? 'Chuyển sang nền sáng' : 'Chuyển sang nền tối');
  seg($('#themeSeg'), 't', themeMode());
}

function init() {
  noteHero = new Note($('#noteCv')); noteLoan = new Note($('#loanCv'));
  rebuildCatOptions();
  $('#appVer').textContent = APP_VERSION;
  $('#quickAmt').innerHTML = QUICK_AMT.map(v => `<button type="button" data-v="${v}" aria-pressed="false" aria-label="${docSo(v)}" style="--c:var(--m${menhGia(v)})">${kGon(v)}</button>`).join('') + `<button type="button" data-xoa aria-label="Xóa số tiền">${icon('i-back')}</button>`;
  $('#quickAmt').onclick = e => { const b = e.target.closest('button'); if (b) setAmt(b.dataset.v ? +b.dataset.v : 0); };
  // ô chọn đồng nhất; × để bỏ chọn
  hmCombo = comboSelect($('#f-hangmuc'), { title: 'Chọn hạng mục', cat: true, gon: true, isDefault: () => !state.form.catTouched, tag: () => ($('#f-ten').value.trim() && !state.form.catTouched && $('#f-hangmuc').value !== 'Chưa rõ' ? 'tự động' : ''),
    onClear: () => { state.form.catTouched = false; state.form.catUser = false; autoCategory(); } });
  comboSelect($('#ds-hangmuc'), { title: 'Lọc theo hạng mục', cat: 'list', gon: true, clear: '' });
  comboSelect($('#th-nguoi'), { title: 'Xem chi tiêu của', clear: '' });
  comboSelect($('#cmp-hm'), { title: 'So sánh theo hạng mục', cat: 'list', gon: true, clear: '' });

  // Nhập
  $('#f-nguoi').onclick = e => { const b = e.target.closest('button'); if (b) setPerson(b.dataset.v); };
  $('#f-loai').onclick = e => { const b = e.target.closest('button'); if (b) setKind(b.dataset.v); };
  $('#quickNames').onclick = e => { const b = e.target.closest('button'); if (b) pickName(b); };
  $('#alerts').onclick = e => {
    if (e.target.closest('[data-an]')) { save('cthn.alerthid', { d: todayStr(), k: alertHid().concat(JSON.parse($('#alerts').dataset.k)) }); alertsOpen = false; } else alertsOpen = !alertsOpen;
    renderAlerts();
  };
  const tien = $('#f-tien'), ten = $('#f-ten'), ngay = $('#f-ngay');
  tien.addEventListener('input', () => { const n = parseInt(tien.value.replace(/[^\d]/g, '').slice(0, 10), 10); tien.value = n ? fmt(n) : ''; setErr(tien, n && parseAmount(tien.value) > 2e9 ? amtErr(n) : ''); syncAmt(); });
  tien.addEventListener('blur', () => { const n = parseAmount(tien.value); tien.value = n ? fmt(n) : ''; syncAmt(); });
  $('#f-chia').addEventListener('change', updateShare);
  ten.addEventListener('input', () => { setErr(ten, ten.value.trim() ? tenErr(ten.value.trim()) : ''); autoCategory(); renderQuickNames(); });
  ten.addEventListener('focus', renderQuickNames);
  ten.addEventListener('blur', () => { if (ten.value && !ten.value.trim()) ten.value = ''; setTimeout(renderQuickNames, 280); });   // chờ một nhịp để cú chạm vào ô bên dưới không bị trượt
  $('#tenClr').onclick = () => { ten.value = ''; state.form.catTouched = false; state.form.catUser = false; setErr(ten, ''); autoCategory(); renderQuickNames(); ten.focus(); };
  $('#f-hangmuc').addEventListener('change', () => { state.form.catTouched = true; state.form.catUser = true; autoCategory(); });
  ngay.addEventListener('input', () => {   // tự chèn dấu / khi gõ: 28112026 -> 28/11/2026
    const d = ngay.value.replace(/\D/g, '').slice(0, 8);
    ngay.value = d.length > 4 ? d.slice(0, 2) + '/' + d.slice(2, 4) + '/' + d.slice(4) : d.length > 2 ? d.slice(0, 2) + '/' + d.slice(2) : d;
    setErr(ngay, d.length === 8 ? ngayErr() : ''); syncDay(); if (ngayVal() && !ngayErr()) renderToday();
  });
  ngay.addEventListener('focus', () => ngay.select());
  ngay.addEventListener('blur', () => { setErr(ngay, ngayErr()); syncDay(); });
  const lich = $('#f-ngay-pick');   // ô ngày thật nằm trong suốt đè lên nút lịch để mở bộ chọn của máy
  lich.addEventListener('click', () => { lich.min = NGAY_MIN; lich.max = ngayMax(); lich.value = ngayVal() || todayStr(); });
  lich.addEventListener('change', () => { if (!lich.value) return; setNgay(lich.value); setErr(ngay, ngayErr()); renderToday(); });
  $('#dayPrev').onclick = () => stepDay(-1); $('#dayNext').onclick = () => stepDay(1);
  $('#form').addEventListener('submit', onSubmit);
  $('#deleteBtn').onclick = onDelete;
  ['#todayList', '#dsList', '#th-top'].forEach(s => {
    $(s).addEventListener('click', e => { const li = e.target.closest('li[data-id]'); if (li) editRecord(li.dataset.id); });
    $(s).addEventListener('keydown', e => { const li = e.target.closest('li[data-id]'); if (li && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); editRecord(li.dataset.id); } });
  });

  // Danh sách
  const ky = (host, which) => { $(host).onclick = e => { const b = e.target.closest('button'); if (!b) return; if (b.classList.contains('per-l')) openPeriod(which); else if (b.dataset.go) setPeriod(which, b.dataset.go); }; };
  ky('#ds-period', 'ds'); ky('#th-period', 'th'); ky('#vay-period', 'vay');
  $('#ds-hangmuc').addEventListener('change', renderList);
  $('#ds-tim').addEventListener('input', renderList);
  $('#ds-people').onclick = e => { const b = e.target.closest('button'); if (b) { dsPerson = dsPerson === b.dataset.v ? '' : b.dataset.v; renderList(); } };
  $('#ds-clear').onclick = () => { dsPerson = ''; renderList(); };
  $('#ds-view').onclick = e => { const b = e.target.closest('button'); if (b) { dsView = b.dataset.view; save('cthn.dsview', dsView); renderList(); } };
  $('#dsList').addEventListener('click', e => {
    const h = e.target.closest('[data-nguoi]'), het = e.target.closest('[data-mohet]');
    if (h) {
      const sec = h.parentElement, y = sec.getBoundingClientRect().top, hd = $('#topbar').getBoundingClientRect().bottom;
      moNguoi(sec); nhanMoHet();
      if (y < hd && !sec.classList.contains('open')) window.scrollTo({ top: scrollY + y - hd - 10 });   // đang ở giữa danh sách dài: đóng lại thì đưa về đúng mục đó
      return;
    }
    if (het) { const mo = !!$('#dsList .nguoi:not(.open)'); document.querySelectorAll('#dsList .nguoi').forEach(x => moNguoi(x, mo)); nhanMoHet(); return; }
    const b = e.target.closest('.more'); if (!b) return;
    if (b.hasAttribute('data-noloc')) { dsPerson = ''; $('#ds-hangmuc').value = ''; $('#ds-tim').value = ''; } else { const k = b.dataset.more; dsLimit[k] = (dsLimit[k] || (k === 'ngay' ? 300 : 80)) + 200; }
    renderList();
  });

  // Tổng hợp
  $('#th-view').onclick = e => { const x = e.target.closest('button'); if (x) { thView = x.dataset.v; save('cthn.thview', thView); animSig.clear(); renderAll(); window.scrollTo({ top: 0 }); } };
  $('#th-nguoi').addEventListener('change', () => { thAll = {}; renderSummary(); });
  $('#cmp-hm').addEventListener('change', renderCompare);
  $('#th-hm-more').onclick = () => { thAll.hm = true; renderSummary(); }; $('#th-top-more').onclick = () => { thAll.top = true; renderSummary(); };
  $('#th-flow').addEventListener('click', e => { if (e.target.closest('[data-th-no]')) $('#th-view [data-v=no]').click(); });
  $('#th-no').addEventListener('click', e => {
    const y = e.target.closest('[data-dy]') || e.target.closest('#debt-years tr[data-y]') || e.target.closest('.yi[data-y]');
    if (y) { debtYear = y.dataset.dy || y.dataset.y; const top = !y.dataset.dy; renderDebtView(); if (top) { const h = $('#ky-nam'); window.scrollTo({ top: h.getBoundingClientRect().top + scrollY - $('#topbar').offsetHeight - 4, behavior: 'smooth' }); } }
  });

  // Khoản vay: vuốt ngang phần tổng quan để xem tháng kế, tháng trước
  swipeX($('#loanFace'), $('#loanHero'), s => !!vayKe(buocVuot(s)), s => { const m = vayKe(buocVuot(s)); doiThangVay(m); if (!vuotKe) nhoChieuVuot(s); });
  $('#loanHero').addEventListener('click', e => { if (e.target.closest('[data-venay]')) doiThangVay(todayStr().slice(0, 7)); });

  // khung trượt, thu gọn, kiểm tra ô nhập
  document.addEventListener('click', onRateClick);
  document.addEventListener('click', onCollClick);
  document.addEventListener('input', onModalInput);
  document.addEventListener('focusout', onModalBlur);
  $('#modalX').onclick = guardClose; dragClose($('#modal .modal-h'), $('#modal .modal-box'), guardClose);
  $('#modal').addEventListener('click', e => {
    if (e.target === $('#modal')) return guardClose();
    const b = e.target.closest('button'); if (!b) return;
    if (b.hasAttribute('data-rl-cancel')) guardClose();
    if (b.dataset.rlSave) applyRoll(+b.dataset.rlSave, $('#modalBody'));
  });
  document.addEventListener('keydown', e => { if (e.key !== 'Escape') return; if (askEnd) askEnd(false); else guardClose(); });
  $('#loanAdd').onclick = () => openLoanEditor(null);

  // điều hướng, nền, đồng bộ
  document.querySelectorAll('.nav button').forEach(b => (b.onclick = () => { if (b.classList.contains('active')) window.scrollTo({ top: 0, behavior: 'smooth' }); else showTab(b.dataset.tab); }));
  $('#themeBtn').onclick = () => setTheme(isDark() ? 'light' : 'dark');
  $('#themeSeg').onclick = e => { const b = e.target.closest('button'); if (b) setTheme(b.dataset.t); };
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => { if (themeMode() === 'auto') setTheme(); });
  $('#tbBtn').onclick = openTB; renderTB();
  $('#syncBtn').onclick = () => sync(); $('#syncHero').onclick = e => { if (e.target.closest('[data-sync]')) sync(); };
  addEventListener('scroll', () => $('#topbar').classList.toggle('stuck', window.scrollY > 3), { passive: true });
  let rs, dt = isPhone(); addEventListener('resize', () => { clearTimeout(rs); rs = setTimeout(() => { Note.all.forEach(n => n.refresh(true)); if (dt !== isPhone()) { dt = isPhone(); renderAll(); } else if (thView === 'ct' && $('#tab-th').classList.contains('active')) renderCompare(); }, 180); });
  initKeyboard(); initPull(() => sync(false, true));

  // Cài đặt
  const cu = $('#cfg-url'), ck = $('#cfg-key'); cu.value = state.cfg.url; ck.value = state.cfg.key;
  cu.addEventListener('blur', () => setErr(cu, cu.value.trim() ? cfgUrlErr(cu.value.trim()) : '')); ck.addEventListener('blur', () => setErr(ck, ck.value ? cfgKeyErr(ck.value) : ''));
  $('#cfg-people').addEventListener('blur', e => setErr(e.target, peopleErr())); $('#cfg-cats').addEventListener('blur', e => setErr(e.target, catsErr()));
  $('#cfg-save').onclick = saveConfig;
  $('#keyEye').onclick = () => hienMa(ck.type === 'password');
  $('#keyCopy').onclick = () => { const e = cfgKeyErr(ck.value); setErr(ck, e); if (!e) chepCfg(ck.value, 'Đã chép mã bí mật'); };
  $('#cfgCopy').onclick = () => { if (vShow(cu.closest('.coll-i'), [[cu, cfgUrlErr(cu.value.trim())], [ck, cfgKeyErr(ck.value)]])) chepCfg(cu.value.trim() + '\n' + ck.value, 'Đã chép địa chỉ và mã. Sang app kia dán vào một trong hai ô'); };
  [cu, ck].forEach(el => el.addEventListener('paste', e => {   // dán một lần được cả hai ô
    const x = tachCfg(e.clipboardData && e.clipboardData.getData('text')); if (!x) return;
    e.preventDefault(); cu.value = x.url; ck.value = x.key; setErr(cu, cfgUrlErr(x.url)); setErr(ck, cfgKeyErr(x.key)); toast('Đã điền địa chỉ và mã. Bấm Lưu và kiểm tra', 'ok');
  }));
  $('#seedFile').onchange = e => { if (e.target.files[0]) importSeed(e.target.files[0]); e.target.value = ''; };
  $('#exportBtn').onclick = exportCsv;
  $('#reloadBtn').onclick = () => sync(false, true);
  $('#budgetSave').onclick = saveBudgets; $('#catalogSave').onclick = saveCatalog;
  $('#cfg-ghiso').onchange = e => { setConf('ghi_so', e.target.checked); toast(e.target.checked ? 'Đã bật tự ghi vào sổ tháng' : 'Đã tắt tự ghi vào sổ tháng', 'ok'); };
  $('#ghiBuBtn').onclick = ghiBu;
  $('#tgTest').onclick = async e => { const b = e.currentTarget; b.disabled = true; try { await apiPost({ action: 'testTelegram' }); toast('Đã gửi tin nhắn thử qua Telegram', 'ok'); } catch (x) { toast(x.message, 'err'); } finally { b.disabled = false; } };

  window.addEventListener('online', () => { renderSync(); sync(true, true); }); window.addEventListener('offline', renderSync);
  // mở lại app (đang chạy nền) thì lấy dữ liệu mới từ máy khác; qua ngày mới thì ô ngày về hôm nay
  let ngayMo = todayStr();
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') { hienMa(false); return; }
    if (todayStr() !== ngayMo) {
      const cu = ngayMo.slice(0, 7), nay = todayStr().slice(0, 7);
      if (ngayVal() === ngayMo && !isEditing()) setNgay(todayStr());
      if (dsMonth === cu) dsMonth = nay; if (thM === cu) { thM = nay; thY = nay.slice(0, 4); }   // sang tháng mới thì hai tab cũng chuyển theo
      ngayMo = todayStr(); renderAll();
    }
    if (state.cfg.url && Date.now() - lastPull > 60000) sync(true, true);
  });
  setTheme(); resetForm();
  if (!state.cfg.url) showTab('tab-cd'); else { showTab('tab-nhap'); sync(true); }
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
}
document.addEventListener('DOMContentLoaded', init);
