'use strict';
/* Thành phần giao diện dùng chung (nạp trước app.js, không đụng tới dữ liệu):
 *   docSo      đọc số tiền thành chữ, để nhìn là biết có gõ thừa / thiếu số 0
 *   Note       dải hoa văn "tờ tiền": màu mực đổi theo mệnh giá, mỗi số tiền một hoa văn
 *   sheetIn / sheetOut / dragClose   khung trượt từ dưới lên, kéo xuống để đóng
 *   swipeX / slideX   vuốt ngang để sang trang khác, nội dung cũ trượt ra, nội dung mới trượt vào
 *   ask        hộp hỏi lại (thay confirm của Safari)
 *   toast / baoLoi   thông báo; trên iPhone X trượt ra từ tai thỏ, có thể kèm nút Hoàn tác, và được lưu lại ở nút chuông (ghiTB, openTB trong app.js)
 *   seg        nút chọn 1 trong vài mục, có ô trượt
 *   initKeyboard, initPull   nút Lưu nổi trên bàn phím; kéo trang xuống để đồng bộ
 * Chỉ dùng tính năng có trên iOS 16 (bản cao nhất của iPhone X). */

const isPhone = () => matchMedia('(max-width: 640px)').matches;
const reduceMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
const isDark = () => document.documentElement.dataset.theme === 'dark';
const icon = (id, cls = '') => `<svg class="ic${cls ? ' ' + cls : ''}" aria-hidden="true"><use href="#${id}"/></svg>`;

/* ---------- icon và tên gọn của hạng mục (tên lưu trong dữ liệu giữ nguyên) ---------- */
const CAT_UI = {
  'Đi chợ – siêu thị – thực phẩm': ['c-cho', 'Đi chợ, siêu thị'], 'Ăn sáng': ['c-sang', 'Ăn sáng'], 'Ăn uống – Putin & Út': ['c-con', 'Ăn uống Putin, Út'],
  'Ăn vặt – quán ăn – nhà hàng': ['c-quan', 'Ăn vặt, quán ăn'], 'Nhậu – bia rượu – karaoke': ['c-nhau', 'Nhậu, karaoke'], 'Thuốc lá': ['c-thuocla', 'Thuốc lá'],
  'Sữa – bỉm – đồ dùng em bé': ['c-sua', 'Sữa bỉm, em bé'], 'Giáo dục – học tập': ['c-hoc', 'Học tập'], 'Y tế – sức khỏe': ['c-yte', 'Y tế, sức khỏe'],
  'Gia đình – bạn bè': ['c-ban', 'Gia đình, bạn bè'], 'Hiếu hỉ – biếu tặng – cúng lễ – đóng góp': ['c-hieu', 'Hiếu hỉ, biếu tặng'],
  'Giải trí – vui chơi – du lịch': ['c-choi', 'Vui chơi, du lịch'], 'Quần áo – chăm sóc cá nhân': ['c-ao', 'Quần áo, cá nhân'],
  'Đồ gia dụng – nhà bếp – sửa nhà': ['c-gia', 'Gia dụng, sửa nhà'], 'Điện – nước – điện thoại – mạng': ['c-dien', 'Điện nước, mạng'],
  'Xe cộ – đi lại': ['c-xe', 'Xe cộ, đi lại'], 'Phí – dịch vụ – công nghệ': ['c-phi', 'Phí, dịch vụ'], 'Khác': ['c-khac', 'Khác'], 'Chưa rõ': ['c-chua', 'Chưa rõ'],
};
const catShort = c => (CAT_UI[c] ? CAT_UI[c][1] : c);
const catTile = (c, cls = '') => `<span class="tile${cls ? ' ' + cls : ''}" style="--cc:${catCol(c)}">${icon(CAT_UI[c] ? CAT_UI[c][0] : 'i-tag')}</span>`;

/* ---------- đọc số tiền thành chữ ---------- */
const DOC = ['không', 'một', 'hai', 'ba', 'bốn', 'năm', 'sáu', 'bảy', 'tám', 'chín'];
/** đọc nhóm 3 chữ số; day = true khi đứng sau nhóm khác (phải đọc cả "không trăm", "linh") */
function doc3(n, day) {
  const h = Math.floor(n / 100), t = Math.floor(n % 100 / 10), u = n % 10, s = [];
  if (h || day) s.push(DOC[h], 'trăm');
  if (t > 1) { s.push(DOC[t], 'mươi'); if (u) s.push(u === 1 ? 'mốt' : u === 4 ? 'tư' : u === 5 ? 'lăm' : DOC[u]); }
  else if (t === 1) { s.push('mười'); if (u) s.push(u === 5 ? 'lăm' : DOC[u]); }
  else if (u) { if (h || day) s.push('linh'); s.push(DOC[u]); }
  return s.join(' ');
}
/** 40000 -> "Bốn mươi nghìn đồng" */
function docSo(n) {
  n = Math.round(n) || 0; if (n <= 0) return '';
  const dv = ['', 'nghìn', 'triệu', 'tỷ', 'nghìn tỷ'], g = [];
  while (n > 0) { g.push(n % 1000); n = Math.floor(n / 1000); }
  const out = [];
  for (let i = g.length - 1; i >= 0; i--) if (g[i]) out.push(doc3(g[i], i < g.length - 1), dv[i]);
  const s = out.filter(Boolean).join(' ') + ' đồng';
  return s[0].toUpperCase() + s.slice(1);
}

/* ---------- tờ tiền sống ---------- */
/** mệnh giá lớn nhất (nghìn đồng) không vượt quá số tiền: 40.000 -> 20, 300.000 -> 200 */
const menhGia = v => (v > 0 ? [500, 200, 100, 50, 20, 10].find(m => v >= m * 1000) || 1 : 0);
/** mỗi mệnh giá hai màu mực, pha dần từ trái sang phải như in trên tờ polymer; nền tối: màu phát sáng dưới đèn cực tím */
const MUC = {
  light: { 0: ['#9fb0b4', '#b9c6c7'], 1: ['#6a55a6', '#a8548c'], 10: ['#8a6a12', '#5e8a2c'], 20: ['#1f5fae', '#0e8e8b'], 50: ['#b03478', '#5b55c9'], 100: ['#1e7a45', '#8a8a12'], 200: ['#b4451f', '#c0337a'], 500: ['#0a7390', '#2e57c7'] },
  dark: { 0: ['#3f4d52', '#2c383c'], 1: ['#b9a5ff', '#ff9ad5'], 10: ['#f2c94c', '#9be15d'], 20: ['#6fb1ff', '#4df0d0'], 50: ['#ff7ac2', '#8e8bff'], 100: ['#5cf29a', '#e4f25c'], 200: ['#ff9166', '#ff6fb5'], 500: ['#4fe3ff', '#6e9bff'] },
};
const hexRgb = h => [1, 3, 5].map(i => parseInt(h.slice(i, i + 2), 16));

class Note {
  constructor(cv) { this.cv = cv; this.g = cv.getContext('2d'); this.v = null; this.p = null; this.raf = 0; Note.all.push(this); }
  /** hoa văn sinh từ chính số tiền: cùng số tiền luôn ra cùng hình */
  goal(v) {
    let s = (v + 7) | 0; const r = () => { s = (Math.imul(s ^ (s >>> 15), 2246822507) + 0x9e3779b9) | 0; return (s >>> 0) / 4294967296; };
    const [a, b] = MUC[isDark() ? 'dark' : 'light'][menhGia(v)];
    return v > 0 ? [1.1 + r() * 1.1, 2.2 + r() * 2, r() * 6.28, 34 + r() * 14, 8 + r() * 9, 22, isDark() ? .72 : .58, ...hexRgb(a), ...hexRgb(b)]
      : [1, 2, 1.2, 15, 4, 16, isDark() ? .9 : .6, ...hexRgb(a), ...hexRgb(b)];
  }
  size() {
    const w = this.cv.clientWidth, h = this.cv.clientHeight; if (!w || !h) return false;
    const d = Math.min(3, window.devicePixelRatio || 1);
    if (this.W !== w || this.H !== h || this.D !== d) { this.W = w; this.H = h; this.D = d; this.cv.width = Math.round(w * d); this.cv.height = Math.round(h * d); }
    return true;
  }
  /** đổi số tiền: hoa văn và màu mực chuyển dần sang hình mới */
  set(v, now) {
    if (v === this.v && !now) return; const first = this.p === null; this.v = v;
    if (!this.size()) return;
    const to = this.goal(v), from = first ? to.map((x, i) => (i === 3 || i === 4 ? 0 : x)) : this.p.slice();
    cancelAnimationFrame(this.raf);
    if (now || reduceMotion()) { this.p = to; this.draw(); return; }
    const t0 = performance.now(), D = first ? 1100 : 640;
    const step = t => {
      const k = Math.min(1, Math.max(0, (t - t0) / D)), e = 1 - Math.pow(1 - k, 4);
      this.p = to.map((x, i) => from[i] + (x - from[i]) * e); this.draw();
      if (k < 1) this.raf = requestAnimationFrame(step);
    };
    this.raf = requestAnimationFrame(step);
  }
  /** vẽ lại khi đổi nền sáng / tối, xoay máy, chuyển form sang chỗ khác */
  refresh(now) { if (this.v === null) return; const v = this.v; this.v = null; this.set(v, now); }
  draw() {
    const { g, W, H, D, p } = this, [f1, f2, ph, A, B, sp, al] = p, col = i => `rgb(${p.slice(i, i + 3).map(Math.round).join(',')})`;
    g.setTransform(D, 0, 0, D, 0, 0); g.clearRect(0, 0, W, H);
    const gr = g.createLinearGradient(0, 0, W, 0); gr.addColorStop(0, col(7)); gr.addColorStop(1, col(10));
    g.strokeStyle = gr; g.globalAlpha = al; g.lineWidth = isDark() ? .75 : .65;
    const N = 30, st = W > 560 ? 6 : 3.5, xs = [], env = [];
    for (let x = -st; x <= W + st; x += st) { xs.push(x); const u = x / W; env.push(.34 + .66 * (1 - Math.exp(-Math.pow((u - .5) * 3, 2)))); }   // thắt lại ở giữa cho dễ đọc số
    for (let i = 0; i < N; i++) {
      const t = i / (N - 1), a = ph + t * Math.PI, b = -ph + t * 2 * Math.PI, dy = H * .5 + (t - .5) * sp;
      g.beginPath();
      for (let j = 0; j < xs.length; j++) {
        const u = xs[j] / W, y = dy + env[j] * (A * Math.sin(6.2832 * f1 * u + a) + B * Math.sin(6.2832 * f2 * u + b));
        j ? g.lineTo(xs[j], y) : g.moveTo(xs[j], y);
      }
      g.stroke();
    }
  }
}
Note.all = [];

/** sau khi lưu: tờ tiền nhỏ bay về tab Danh sách để biết khoản vừa nhập nằm ở đâu */
function flyNote(v) {
  const src = document.querySelector('#amtBox'), dst = document.querySelector('.nav [data-tab=tab-ds] .ic');
  if (!src || !dst || reduceMotion() || !src.animate) return;
  const a = src.getBoundingClientRect(), b = dst.getBoundingClientRect(), [c1, c2] = MUC[isDark() ? 'dark' : 'light'][menhGia(v)];
  if (!a.width || a.bottom < 0) return;
  const el = document.createElement('div'); el.className = 'fly'; el.style.background = `linear-gradient(100deg, ${c1}, ${c2})`; document.body.appendChild(el);
  const x0 = a.left + a.width / 2 - 38, y0 = a.top + a.height / 2 - 20, x1 = b.left + b.width / 2 - 38, y1 = b.top + b.height / 2 - 20;
  el.animate([
    { transform: `translate(${x0}px, ${y0}px) scale(1.5)`, opacity: 0 },
    { transform: `translate(${x0}px, ${y0 - 14}px) scale(1.5) rotate(-4deg)`, opacity: 1, offset: .22 },
    { transform: `translate(${x1 + (x0 - x1) * .35}px, ${y0 + (y1 - y0) * .55}px) scale(.95) rotate(6deg)`, opacity: 1, offset: .62 },
    { transform: `translate(${x1}px, ${y1}px) scale(.24)`, opacity: .2 },
  ], { duration: 720, easing: 'cubic-bezier(.45, 0, .3, 1)' }).onfinish = () => {
    el.remove(); dst.animate([{ transform: 'none' }, { transform: 'translateY(-4px) scale(1.18)' }, { transform: 'none' }], { duration: 320, easing: 'ease-out' });
  };
}

/* ---------- khung trượt ---------- */
/** hiện khung: điện thoại trượt từ dưới lên, máy tính hiện nhẹ ở giữa */
function sheetIn(root, box) {
  root._k = (root._k || 0) + 1; clearTimeout(root._t);   // _k: số lần mở, để hiệu ứng đóng còn dở không ẩn nhầm khung vừa mở lại
  if (box.getAnimations) box.getAnimations().forEach(a => a.cancel());
  root.classList.remove('closing'); root.hidden = false; box.style.transform = '';
  if (reduceMotion() || !box.animate) return;
  box.animate(isPhone() ? [{ transform: 'translateY(100%)' }, { transform: 'none' }] : [{ transform: 'translateY(10px) scale(.985)', opacity: 0 }, { transform: 'none', opacity: 1 }],
    { duration: isPhone() ? 400 : 180, easing: 'cubic-bezier(.2, .9, .25, 1)' });
}
/** ẩn khung rồi gọi done; đang kéo dở thì trượt tiếp từ chỗ đang đứng */
function sheetOut(root, box, done) {
  if (root.hidden) return; const k = root._k;
  const fin = () => { if (root._k !== k || root.hidden) return; root.hidden = true; root.classList.remove('closing'); box.style.transform = ''; if (done) done(); };
  if (reduceMotion() || !box.animate) return fin();
  root.classList.add('closing');
  box.animate(isPhone() ? [{ transform: box.style.transform || 'none' }, { transform: 'translateY(105%)' }] : [{ opacity: 1 }, { opacity: 0 }], { duration: isPhone() ? 240 : 130, easing: 'cubic-bezier(.4, 0, .8, .4)', fill: 'forwards' }).onfinish = e => { clearTimeout(root._t); fin(); e.target.cancel(); };
  root._t = setTimeout(fin, 500);   // phòng khi trình duyệt không báo kết thúc hiệu ứng
}
/** kéo phần đầu khung xuống để đóng (nút × vẫn luôn có) */
function dragClose(handle, box, close) {
  let y0 = null, dy = 0, t0 = 0;
  handle.addEventListener('touchstart', e => { if (!isPhone() || e.touches.length > 1 || e.target.closest('button, input')) return; y0 = e.touches[0].clientY; dy = 0; t0 = e.timeStamp; }, { passive: true });
  handle.addEventListener('touchmove', e => { if (y0 === null) return; dy = Math.max(0, e.touches[0].clientY - y0); box.style.transform = `translateY(${dy}px)`; if (e.cancelable) e.preventDefault(); }, { passive: false });
  const end = e => {
    if (y0 === null) return; y0 = null;
    if (dy > 110 || (dy > 36 && dy / Math.max(1, e.timeStamp - t0) > .5)) return close();
    const from = box.style.transform; box.style.transform = '';
    if (dy && box.animate && !reduceMotion()) box.animate([{ transform: from }, { transform: 'none' }], { duration: 260, easing: 'cubic-bezier(.2, .9, .25, 1)' });
  };
  handle.addEventListener('touchend', end); handle.addEventListener('touchcancel', end);
}

/* ---------- hỏi lại ---------- */
let askEnd = null;
/** hỏi lại trước việc quan trọng; trả về Promise<boolean>. opt: { ok, no, danger } */
function ask(title, msg, opt = {}) {
  if (askEnd) askEnd(false);
  const root = document.querySelector('#ask'), box = root.querySelector('.modal-box'), ok = document.querySelector('#askOk'), no = document.querySelector('#askNo'), back = document.activeElement;
  document.querySelector('#askTitle').textContent = title; document.querySelector('#askMsg').textContent = msg || '';
  ok.textContent = opt.ok || 'Đồng ý'; no.textContent = opt.no || 'Hủy'; ok.className = 'btn ' + (opt.danger ? 'primary bad' : 'primary');
  sheetIn(root, box); document.body.classList.add('lock'); no.focus({ preventScroll: true });
  return new Promise(res => {
    askEnd = v => { askEnd = null; sheetOut(root, box); if (document.querySelector('#modal').hidden) document.body.classList.remove('lock'); if (back && back.focus && !v) back.focus({ preventScroll: true }); res(v); };
    ok.onclick = () => askEnd && askEnd(true); no.onclick = () => askEnd && askEnd(false);
    root.onclick = e => { if (e.target === root && askEnd) askEnd(false); };
  });
}

/* ---------- thông báo ---------- */
let toastTimer, toastSau = null;
/** hiện và lưu vào danh sách Thông báo. type: 'ok' | 'err'; act: { label, run } – nút bên phải, ví dụ Hoàn tác */
function toast(msg, type, act) { ghiTB(msg, type); hien(msg, type, act); }
/** lỗi khi gửi, tải ở phía sau: chỉ hiện ý chính kèm nút Xem, phần dài nằm trong danh sách Thông báo. tam: lỗi tự hết khi đồng bộ lại được */
function baoLoi(msg, chiTiet, tam) { ghiTB(msg, 'err', chiTiet, tam); hien(msg, 'err', { label: 'Xem', run: openTB }, true); }
/** chỉ hiện, không lưu lại: nhắc ngay tại ô nhập, đã chép… */
function hien(msg, type, act, nen) {
  const el = document.querySelector('#status');
  if (nen && !el.hidden && el.querySelector('button')) { toastSau = [msg, type, act]; return; }   // việc chạy nền: chờ, không che mất nút Hoàn tác
  clearTimeout(toastTimer); toastSau = null;
  el.className = 'status' + (type ? ' t-' + type : ''); el.hidden = true;
  el.innerHTML = `${icon(type === 'err' ? 'i-warn' : type === 'ok' ? 'i-check' : 'i-bell')}<span>${esc(msg)}</span>${act ? `<button type="button">${esc(act.label)}</button>` : ''}`;
  void el.offsetWidth; el.hidden = false;
  const xong = () => { el.hidden = true; el.classList.remove('out'); if (toastSau) hien(...toastSau); };
  const hide = () => { clearTimeout(toastTimer); if (el.hidden) return; if (reduceMotion()) return xong(); el.classList.add('out'); toastTimer = setTimeout(xong, 220); };
  el.onclick = e => { if (e.target.closest('button')) { hide(); act.run(); } else hide(); };
  toastTimer = setTimeout(hide, Math.max(act ? 5500 : type === 'err' ? 6500 : 3600, 2000 + msg.length * 70));   // câu dài thì hiện lâu hơn cho kịp đọc
}

/* ---------- vuốt ngang ---------- */
/** Vuốt ngang trên vùng el: box chạy theo ngón tay, thả ra đủ xa hoặc đủ nhanh thì gọi go(s), không thì bật về chỗ cũ. Vuốt dọc vẫn cuộn trang (cần touch-action: pan-y).
 *  s: 1 khi ngón tay đi sang phải, -1 khi sang trái; can(s): phía đó còn trang để sang không */
function swipeX(el, box, can, go) {
  let x0 = 0, y0 = 0, dx = 0, on = false, vet = [];   // on: null là chưa rõ ngang hay dọc; vet: vài điểm chạm cuối để đo tốc độ lúc thả tay
  const ve = () => { const from = { transform: box.style.transform, opacity: box.style.opacity }; box.style.transform = box.style.opacity = ''; if (box.animate && !reduceMotion()) box.animate([from, { transform: 'none', opacity: 1 }], { duration: 260, easing: 'cubic-bezier(.2, .9, .25, 1)' }); };
  el.addEventListener('touchstart', e => { if (on === true) ve(); on = e.touches.length > 1 ? false : null; dx = 0; x0 = e.touches[0].clientX; y0 = e.touches[0].clientY; vet = [[e.timeStamp, x0]]; }, { passive: true });
  el.addEventListener('touchmove', e => {
    if (on === false) return; const t = e.touches[0], dy = t.clientY - y0; dx = t.clientX - x0; vet.push([e.timeStamp, t.clientX]); if (vet.length > 8) vet.shift();
    if (on === null) { if (Math.abs(dx) < 9 && Math.abs(dy) < 9) return; on = Math.abs(dx) > Math.abs(dy) * 1.2; if (!on) return; }
    const x = can(dx > 0 ? 1 : -1) ? dx : dx * .2;   // hết trang thì chỉ nhích nhẹ
    box.style.transform = `translateX(${x.toFixed(1)}px)`; box.style.opacity = Math.max(.3, 1 - Math.abs(x) / 380).toFixed(2);
  }, { passive: true });
  el.addEventListener('touchend', e => {
    if (on !== true) return; on = false; const s = dx > 0 ? 1 : -1, gan = vet.filter(v => e.timeStamp - v[0] < 120), a = gan[0], b = gan[gan.length - 1];
    const toc = gan.length > 1 ? (b[1] - a[1]) * s / Math.max(8, b[0] - a[0]) : 0;   // px mỗi mili giây, dương là vẫn đang đi tiếp
    if (can(s) && toc > -.2 && (Math.abs(dx) > 64 || (Math.abs(dx) > 24 && toc > .35))) go(s); else ve();
  });
  el.addEventListener('touchcancel', () => { if (on === true) { on = false; ve(); } });
}
/** đổi nội dung của box (hàm change) kèm hiệu ứng trượt theo chiều s; đổi ngay nên bấm hay vuốt liên tiếp không bị sót */
function slideX(box, s, change) {
  const x = box.style.transform || 'none', o = box.style.opacity || 1; box.style.transform = box.style.opacity = '';
  if (reduceMotion() || !box.animate) return change();
  const cu = box.cloneNode(true); cu.removeAttribute('id'); cu.setAttribute('aria-hidden', 'true');
  cu.style.cssText = `position:absolute;margin:0;left:${box.offsetLeft}px;top:${box.offsetTop}px;width:${box.offsetWidth}px;pointer-events:none`;
  box.parentNode.querySelectorAll('.ra-di').forEach(c => c.remove()); cu.classList.add('ra-di'); box.after(cu); change();
  cu.animate([{ transform: x, opacity: o }, { transform: `translateX(${s * 60}%)`, opacity: 0 }], { duration: 220, easing: 'ease-out', fill: 'forwards' }); setTimeout(() => cu.remove(), 230);
  box.animate([{ transform: `translateX(${-s * 42}%)`, opacity: 0 }, { transform: 'none', opacity: 1 }], { duration: 340, easing: 'cubic-bezier(.22, 1, .36, 1)' });
}

/** chép chữ vào bộ nhớ tạm; trả về true nếu chép được */
async function chep(text) {
  try { await navigator.clipboard.writeText(text); return true; } catch (e) { /* trình duyệt chặn: dùng cách cũ bên dưới */ }
  const o = document.createElement('textarea'); o.value = text; o.readOnly = true; o.style.cssText = 'position:fixed;top:0;left:0;opacity:0;font-size:16px';
  document.body.appendChild(o); o.select(); o.setSelectionRange(0, text.length);
  let ok = false; try { ok = document.execCommand('copy'); } catch (e) { /* báo thất bại */ } o.remove(); return ok;
}

/* ---------- nút chọn 1 trong vài mục ---------- */
/** đánh dấu mục đang chọn và trượt ô nền tới đó. key: tên thuộc tính data-… của nút */
function seg(el, key, val) {
  const bs = [...el.querySelectorAll('button')]; el.style.setProperty('--n', bs.length);
  bs.forEach((b, i) => { const on = b.dataset[key] === val; b.classList.toggle('on', on); b.setAttribute('aria-pressed', on); if (on) el.style.setProperty('--i', i); });
}

/* ---------- bàn phím iPhone ---------- */
/** Safari không thu nhỏ trang khi bàn phím mở: đo phần bị che (--kb) để nút Lưu nổi ngay trên bàn phím, thanh dưới tạm ẩn */
function initKeyboard() {
  const vv = window.visualViewport; if (!vv) return;
  const upd = () => {
    const kb = Math.round(window.innerHeight - vv.height - vv.offsetTop), open = kb > 140 && Math.abs(vv.scale - 1) < .05;
    document.documentElement.style.setProperty('--kb', open ? kb + 'px' : '0px'); document.body.classList.toggle('kb', open);
  };
  vv.addEventListener('resize', upd); vv.addEventListener('scroll', upd);
}

/** iPhone: kéo trang quá đỉnh rồi thả thì đồng bộ (nút đồng bộ ở góc phải vẫn dùng như cũ) */
function initPull(run) {
  const el = document.querySelector('#pull'); let armed = false;
  addEventListener('scroll', () => { const y = -window.scrollY; el.style.setProperty('--py', y > 6 ? Math.min(1, y / 74).toFixed(2) : 0); armed = y > 74; el.classList.toggle('ready', armed); }, { passive: true });
  addEventListener('touchend', () => { if (armed) { armed = false; run(); } }, { passive: true });
}
