// 在桌面上把 app/ 整个跑起来（先 python3 -m http.server 8766 -d app/；file:// 页面在桌面 Chrome 里访问不了跨域框，关掉跨域检查 —— 和 widget 能对 douyin.com 的框执行脚本是同一个条件），
// 按 STEPS 派发遥控器按键、每步截图。看界面用，不替代设备自测：视频走的是桌面 Chrome 的解码器，不是电视的。
//   STEPS='wait:9000 key:13 wait:800 shot:paused key:40 shot:focus' OUT=dir node app-emu.mjs
import { chromium } from 'playwright-core';
import os from 'node:os';
import path from 'node:path';

const exe = os.homedir() + '/Library/Caches/ms-playwright/chromium-1217/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing';
const browser = await chromium.launch({executablePath: exe, headless: !process.env.HEADFUL, args: ['--disable-web-security', '--disable-site-isolation-trials', '--disable-features=IsolateOrigins,site-per-process,BlockThirdPartyCookies', '--autoplay-policy=no-user-gesture-required']});
const ctx = await browser.newContext({viewport: {width: 1920, height: 1080}, userAgent: process.env.UA || 'Mozilla/5.0 (SMART-TV; LINUX; Tizen 9.0) AppleWebKit/537.36 (KHTML, like Gecko) 120.0.6099.5/9.0 TV Safari/537.36'});
const page = await ctx.newPage();
const t0 = Date.now();
page.on('console', m => { const t = m.text(); if (!/^(预热|mse|封面): /.test(t) || process.env.VERBOSE) console.log(((Date.now() - t0) / 1000).toFixed(1) + 's', t.slice(0, 300)); });
if (process.env.PARAMS) page.on('request', q => { const u = new URL(q.url()); if (!u.pathname.startsWith('/aweme/v1/web/') && !u.pathname.startsWith('/aweme/v2/web/')) return; const p = u.searchParams; console.log(((Date.now() - t0) / 1000).toFixed(1) + 's', 'REQ', u.pathname, ['a_bogus', 'webid', 'uifid', 'verifyFp', 'fp', 'msToken'].map(k => k + (p.has(k) ? '=' + (p.get(k) || '(空)').slice(0, 12) : '✗')).join(' ')); });
page.on('pageerror', e => console.log('PAGEERROR', e.message));
const OUT = process.env.OUT || '.';
// widget 的请求不带 Referer（设备实测），桌面页面会带 http://localhost… —— CDN 见了就 403。302 之后那一跳不经过
// page.route，所以在页面上加 no-referrer，不在网络层改头。
await page.route(/localhost:8766\/index\.html/, async r => {
  const res = await r.fetch();
  r.fulfill({response: res, body: (await res.text()).replace('<meta charset="utf-8">', '<meta charset="utf-8"><meta name="referrer" content="no-referrer">')});
});
// 作品列表（aweme/post）要 uifid，SDK 从 UIFID_TEMP 这个 cookie 取；它是推荐流应答里服务器种的（Set-Cookie 没写 SameSite，
// 按 Lax 算）。桌面上顶层页面是 localhost，框里的请求算跨站，Chrome 不存 —— 作品列表回 403「Uifid Not Found」。
// 电视上存得下（2026-09-29 设备探测：第 2 个请求起 SDK 就加了 uifid）。这里照电视的样子补进 jar。
page.on('response', async r => {
  const sc = (await r.allHeaders().catch(() => ({})))['set-cookie'] || '';
  const m = /UIFID_TEMP=([^;]+)/.exec(sc);
  if (m) await ctx.addCookies([{name: 'UIFID_TEMP', value: m[1], domain: 'www.douyin.com', path: '/', secure: true, sameSite: 'None'}]);
});
// 诊断日志的接收端一律拦掉：这里的 UA 是电视的，diag.js 当它是电视、出事就传 —— 10-22 传上去两条、11-14 又一条，
// 在接收端看着像新电视（DIAG=1 才放行）。
if (!process.env.DIAG) await page.route(/diag\.titdev\.nl/, r => r.abort());
// HANG=<正则>：匹配的请求永远不回（模拟 CDN 连接吊住，看看门狗报不报；2026-10-22 直播 FLV 用过）。
// HANG_FIRST=n：只吊住前 n 个（11-14：签名桥前两次超时、第三次起来）。
let hung = 0;
if (process.env.HANG) await page.route(new RegExp(process.env.HANG), r => {
  if (process.env.HANG_FIRST && hung >= +process.env.HANG_FIRST) return r.continue();
  hung++;
});
// BLOCK=<正则> BLOCK_MS=n：开头 n 毫秒里匹配的请求一律断掉（模拟开机时没网 / 连不上抖音：框落在 Chrome 的断网页上，2026-12-09）。
// BLOCK_FROM=m：从第 m 毫秒起断 n 毫秒（看着看着连不上，2026-12-13）；BLOCK_HANG=1：断的时候不回（吊住），不是当场失败。
// BLOCK_ERR=timedout 之类：当场失败时用哪种网络错误（默认 internetdisconnected；timedout 是 net::ERR_TIMED_OUT，2026-12-20 看 MSE 的 timeout 事件）。
const blockFrom = Date.now() + (+process.env.BLOCK_FROM || 0), blockUntil = blockFrom + (+process.env.BLOCK_MS || 0);
if (process.env.BLOCK) await page.route(new RegExp(process.env.BLOCK), r => {
  const now = Date.now();
  if (now < blockFrom || now >= blockUntil) return r.continue();
  if (process.env.BLOCK_HANG) { setTimeout(() => r.abort('timedout').catch(() => {}), blockUntil - now); return; }
  return r.abort(process.env.BLOCK_ERR || 'internetdisconnected');
});
// LS='{"键":"值"}'：页面加载之前先写进 localStorage（2026-12-20：「今天已经传过一份」那条要一份昨天 / 今天的记录）。
if (process.env.LS) await ctx.addInitScript((ls) => { if (location.host === 'localhost:8766') { for (const k in ls) localStorage.setItem(k, ls[k]); } }, JSON.parse(process.env.LS));
// SELFTEST=author 之类：改写 config.js，桌面上先把自测本身走一遍（判据写错了在这里就能看出来）。
if (process.env.SELFTEST) await page.route(/localhost:8766\/js\/config\.js/, async r => { const res = await r.fetch(); r.fulfill({response: res, body: (await res.text()).replace(/var SELFTEST = [^;]+;/, 'var SELFTEST = ' + process.env.SELFTEST + ';')}); });
// FAKE_LOGIN=<情形>：官网登录页（login_page、get_qrcode、check_qrconnect）换成假的，把扫码之后的各种样子走一遍（2026-12-27，douyin-tizen#2）。
// 真扫码要拿真账号，这里只看 login.js / app.js 认不认得出、电视上说什么、传不传日志（配 INCIDENTS=1）。出码后 8 秒「扫了码」，然后：
//   ok      5 秒后确认，跳 robots.txt；history/read、notice/count 改回 0（装作登上了）
//   stall   一直是 scanned（官网照问）            quiet   扫了码之后官网不再问，框也不跳（像确认了却跳不出去）
//   risk    4 秒后页面上换成风控的话、二维码没了    away    4 秒后确认，跳到一个不许嵌入的页面（落到 chrome-error）
//   fast    扫码不到 1 秒就确认、跳到 chrome-error（回答长度各只变一次）
//   expire  6 秒后过期，点「刷新」换一张（第二张不再扫）    dead    没人扫，官网问了三次就不问了
// 回答长度：这里的 --disable-web-security 让 Resource Timing 的长度一律是 0（电视上读不读得到另说），假页面自己带一个 PerformanceObserver，
// 照实报长度和状态码；FAKE_NOSIZE=1 报 0，看读不到长度的电视上怎么走。
if (process.env.FAKE_LOGIN) {
  const sc = process.env.FAKE_LOGIN;
  let codeAt = 0, codes = 0, confirmed = false;
  const say = (status, extra) => JSON.stringify({data: Object.assign({captcha: '', desc_url: '', description: '', error_code: 0, extra: '', scan_app_id: 0, status}, extra || {}), message: 'success'});
  const html = `<!doctype html><meta charset="utf-8"><title>抖音</title><body>
<div><div>扫码登录</div><div class="c"><div><div><div><img id="qr" style="width:178px;height:178px"></div></div></div><div id="tip">如何扫码 打开「抖音APP」点击左上角 扫一扫</div></div>
<div>验证码登录 密码登录 获取验证码 登录</div><div>登录即代表同意用户协议和隐私政策</div></div>
<script>
var SC = ${JSON.stringify(sc)}, SIZES = ${process.env.FAKE_NOSIZE ? 'false' : 'true'}, polls = 0, scannedSeen = 0, obs = [];
window.PerformanceObserver = function (cb) { this.cb = cb; };
PerformanceObserver.prototype.observe = function () { obs.push(this); };
PerformanceObserver.prototype.disconnect = function () { var i = obs.indexOf(this); if (i >= 0) obs.splice(i, 1); };
function emit(u, x) { var e = {name: location.origin + u + '?t=1', decodedBodySize: SIZES ? x.responseText.length : 0, responseStatus: x.status, initiatorType: 'xmlhttprequest'};
  obs.forEach(function (o) { o.cb({getEntries: function () { return [e]; }}); }); }
function img() { var c = document.createElement('canvas'); c.width = c.height = 512; var g = c.getContext('2d'); g.fillStyle = '#fff'; g.fillRect(0, 0, 512, 512); g.fillStyle = '#000';
  for (var i = 0; i < 300; i++) { g.fillRect((Math.random() * 32 | 0) * 16, (Math.random() * 32 | 0) * 16, 16, 16); } return c.toDataURL('image/png'); }
function get(u, f) { var x = new XMLHttpRequest(); x.open('GET', u + '?t=' + Date.now()); x.onload = function () { emit(u, x); f(JSON.parse(x.responseText)); }; x.send(); }
function code() { get('/passport/web/get_qrcode/', function () { document.getElementById('qr').src = img(); document.getElementById('tip').textContent = '如何扫码 打开「抖音APP」点击左上角 扫一扫'; setTimeout(poll, 1500); }); }
function poll() {
  get('/passport/web/check_qrconnect/', function (j) {
    var s = j.data.status; polls++;
    if (s === 'scanned') { scannedSeen++; }
    if (s === 'confirmed') { location.href = j.data.redirect_url; return; }
    if (s === 'expired') { document.getElementById('tip').innerHTML = '二维码已失效 <span id="r">点击刷新</span>'; document.getElementById('r').onclick = code; return; }
    if (s === 'risk') { var q = document.getElementById('qr'); q.parentNode.removeChild(q); document.getElementById('tip').textContent = '当前登录环境存在风险，请稍后再试'; return; }
    if (SC === 'quiet' && scannedSeen >= 2) { return; }
    if (SC === 'dead' && polls >= 3) { return; }
    setTimeout(poll, 1500);
  });
}
code();
</script>`;
  await page.route(/www\.douyin\.com\/login_page/, r => r.fulfill({contentType: 'text/html; charset=utf-8', body: html}));
  await page.route(/www\.douyin\.com\/passport\/web\/get_qrcode\//, r => { codeAt = Date.now(); codes++; r.fulfill({contentType: 'application/json', body: say('new', {qrcode: 'x'.repeat(40)})}); });
  await page.route(/www\.douyin\.com\/passport\/web\/check_qrconnect\//, r => {
    const t = (Date.now() - codeAt) / 1000;
    let st = t < 8 || sc === 'dead' || (sc === 'expire' && codes > 1) ? 'new' : 'scanned', extra = {};
    const after = {ok: 13, risk: 12, away: 12, fast: 8.8, expire: 14}[sc];
    if (st === 'scanned' && after && t >= after) {
      st = {ok: 'confirmed', risk: 'risk', away: 'confirmed', fast: 'confirmed', expire: 'expired'}[sc];
      if (st === 'confirmed') { confirmed = sc === 'ok'; extra.redirect_url = sc === 'ok' ? 'https://www.douyin.com/robots.txt' : 'https://www.douyin.com/fake-away/'; }
    }
    if (st === 'scanned') extra.avatar_url = 'https://p3.douyinpic.com/fake.jpeg';
    console.log(((Date.now() - t0) / 1000).toFixed(1) + 's', 'FAKE check_qrconnect →', st);
    r.fulfill({contentType: 'application/json', body: say(st, extra)});
  });
  await page.route(/www\.douyin\.com\/fake-away\//, r => r.fulfill({status: 200, contentType: 'text/html', headers: {'x-frame-options': 'DENY'}, body: 'away'}));
  await page.route(/\/aweme\/v1\/web\/(history\/read|notice\/count)\//, r => confirmed ? r.fulfill({contentType: 'application/json', body: '{"status_code":0}'}) : r.continue());
}
await page.goto(process.env.APP_URL || 'http://localhost:8766/index.html');
// INCIDENTS=1：Diag.incident 换成只打一行「INCIDENT 原因」（2026-12-20）。桌面 UA（推荐流才放行）下 diag.js 一律不传，看不出出没出事；
// 电视 UA 下推荐流 blocked。这样桌面 UA 也数得清什么时候当了出事。
if (process.env.INCIDENTS) await page.evaluate(() => { Diag.incident = (r) => { console.log('INCIDENT ' + r); }; });
for (const step of (process.env.STEPS || '').split(/\s+/).filter(Boolean)) {
  const [op, arg] = step.split(':');
  if (op === 'wait') await page.waitForTimeout(+arg);
  else if (op === 'key') { await page.evaluate(k => { const e = document.createEvent('Event'); e.initEvent('keydown', true, true); e.keyCode = k; document.dispatchEvent(e); }, +arg); console.log(((Date.now() - t0) / 1000).toFixed(1) + 's', 'KEY', arg); }
  else if (op === 'shot') { await page.screenshot({path: path.join(OUT, arg + '.png')}); console.log('SHOT', arg); }
  else if (op === 'eval') console.log('EVAL', JSON.stringify(await page.evaluate(arg)));
}
await browser.close();
