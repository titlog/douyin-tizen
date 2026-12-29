// 作品列表的 uifid（2026-12-13）：对着真服务器，在桌面上把 App 跑起来（先 python3 -m http.server 8766 -d app/），等推荐流起来，
// 拿第一条的作者问 aweme/post，报每次的结果和最终地址里参数的顺序（a_bogus 后面接了什么）。模式写成 [5.5:]<Bridge.stUifid 的值>：
//   "5.5:" 前缀：框里的 document.cookie 换成看不见 UIFID_TEMP 的 —— 签名 SDK 拿不到它，不加 uifid，也不加 timestamp 和
//               x-secsdk-web-signature（Tizen 5.5 上日志里的样子：[verifyFp,fp,(msToken,)a_bogus]、403 Uifid Not Found）
//   off ：从不自己带                  5.5:off → 403 Uifid Not Found（对上 5.5 的日志）
//   ""  ：被拦成 Uifid Not Found 就学到、签名前自己带上再发（修法）   5.5: → 放行
//   pre ：总是自己带（签名前）         桌面照常的环境里也放行、SDK 不重复加
// 第一版试的是「在 SDK 底下把 uifid 补到 a_bogus 后面」，不行：SDK 最后一层在 a_bogus 后面接 uifid,timestamp,x-secsdk-web-signature，
// 那个签名连 uifid 一起签；底下补 → Signature Not Found，原样拿掉再放回 → Sign Invalid（结果记在 CLAUDE.md）。
// 桌面 UA（电视 UA 在桌面上推荐流直接 blocked，见 CLAUDE.md）。每种之间隔几秒，别密集。
//   node uifid-probe.mjs                       MODES='5.5:off,5.5:,pre,' node uifid-probe.mjs
// NOGT=1（2026-12-20）：框（www.douyin.com）一建好、SDK 装进去之前就把 globalThis 删掉 —— Chromium 69（Tizen 5.5）没有它（Chrome 71 才有）。
// secsdk 的 runtime_bundler 第 3 个模块顶层直接引用 globalThis，没有就抛 ReferenceError，后面加 uifid / timestamp / x-secsdk-web-signature
// 的那段一行都不执行。这一项装得比「藏 UIFID_TEMP」像：cookie 照样看得见。框里的脚本错误（FRAMEERR）、推荐流的参数顺序也一起报。
//   NOGT=1 MODES='off,pre,' node uifid-probe.mjs
// "late:bare" / "late:fix"（2026-12-29）：签名后面补一个 uid，不去掉 → Sign Invalid；照常去掉 → 放行（bridge.js 的 fixLateUid）
//   MODES='late:bare,late:fix,' node uifid-probe.mjs
import { chromium } from 'playwright-core';
import os from 'node:os';

const exe = os.homedir() + '/Library/Caches/ms-playwright/chromium-1217/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing';
const browser = await chromium.launch({executablePath: exe, headless: true, args: ['--disable-web-security', '--disable-site-isolation-trials', '--disable-features=IsolateOrigins,site-per-process,BlockThirdPartyCookies', '--autoplay-policy=no-user-gesture-required']});
const ctx = await browser.newContext({viewport: {width: 1920, height: 1080}, userAgent: process.env.UA || 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36'});
// 每个框的文档一建好就跑（在页面自己的脚本之前）；只动 www.douyin.com 上的框
await ctx.addInitScript((nogt) => {
  if (location.host !== 'www.douyin.com') return;
  if (nogt) { try { delete self.globalThis; } catch (e) {} console.log('PROBE 框里删掉了 globalThis：typeof=' + typeof self.globalThis); }
  self.addEventListener('error', (e) => { console.log('FRAMEERR ' + e.message + ' @' + String(e.filename || '').split('/').pop() + ':' + e.lineno + ':' + e.colno); });
}, !!process.env.NOGT);
const page = await ctx.newPage();
const t0 = Date.now();
const ts = () => ((Date.now() - t0) / 1000).toFixed(1) + 's';
page.on('console', m => { const t = m.text(); if (/^(bridge|feed|作者|网格): |^(FRAMEERR|PROBE) /.test(t)) console.log(ts(), t.slice(0, 300)); });
// 最终地址里参数的顺序（只看签名相关的几个）
page.on('request', q => {
  const u = new URL(q.url());
  if (!/\/aweme\/v1\/web\/(aweme\/post|tab\/feed)\//.test(u.pathname)) return;
  const keys = [...u.searchParams.keys()];
  const at = keys.indexOf('a_bogus');
  console.log(ts(), 'REQ ' + u.pathname.replace(/^\/aweme\/v1\/web\//, '') + ' 参数顺序', keys.filter(k => /^(a_bogus|uifid|verifyFp|fp|msToken|webid)$/.test(k)).join(','), '| a_bogus 之后的全部：', keys.slice(at + 1).join(',') || '（没有）', '| 共', keys.length, '个');
});
await page.route(/localhost:8766\/index\.html/, async r => {
  const res = await r.fetch();
  r.fulfill({response: res, body: (await res.text()).replace('<meta charset="utf-8">', '<meta charset="utf-8"><meta name="referrer" content="no-referrer">')});
});
// 照 app-emu.mjs：UIFID_TEMP 是推荐流应答里种的，桌面上顶层是 localhost、Chrome 不存，照电视的样子补进 jar
page.on('response', async r => {
  const sc = (await r.allHeaders().catch(() => ({})))['set-cookie'] || '';
  const m = /UIFID_TEMP=([^;]+)/.exec(sc);
  if (m) await ctx.addCookies([{name: 'UIFID_TEMP', value: m[1], domain: 'www.douyin.com', path: '/', secure: true, sameSite: 'None'}]);
});
await page.route(/diag\.titdev\.nl/, r => r.abort());
await page.goto('http://localhost:8766/index.html');
await page.waitForFunction(() => window.__app && window.__app.current && window.__app.current() && window.__app.current().secUid, null, {timeout: 40000});
await page.waitForTimeout(4000);
const results = [];
for (const mode of (process.env.MODES || '5.5:off,5.5:,pre,').split(',')) {
  const r = await page.evaluate(async (mode0) => {
    /* "5.5:" 前缀：框里 document.cookie 看不见 UIFID_TEMP（签名 SDK 拿不到它、不加 uifid —— Tizen 5.5 上的样子），然后按后面的处理 */
    const as55 = mode0.indexOf('5.5:') === 0, late = mode0.indexOf('late:') === 0, mode = as55 ? mode0.slice(4) : late ? '' : mode0;
    Bridge.stLateUid(late ? mode0.slice(5) : '');
    const win = document.querySelector('iframe.bridge').contentWindow, d = win.document;
    const desc = Object.getOwnPropertyDescriptor(win.Document.prototype, 'cookie');
    if (as55) Object.defineProperty(d, 'cookie', {configurable: true, get() { return desc.get.call(d).split('; ').filter(c => c.indexOf('UIFID_TEMP=') !== 0).join('; '); }, set(v) { desc.set.call(d, v); }});
    const raw = desc.get.call(d).split('; ').filter(c => c.indexOf('UIFID_TEMP=') === 0)[0] || '';
    const enc = raw ? (encodeURIComponent(raw.slice(11)) === raw.slice(11) ? '（cookie 值转义前后一样）' : '（cookie 值转义后不一样）') : '（没有 UIFID_TEMP）';
    Bridge.stUifid(mode);
    const it = window.__app.current();
    try {
      const j = await Bridge.get('/aweme/v1/web/aweme/post/', {
        sec_user_id: it.secUid, max_cursor: '0', locate_query: 'false', show_live_replay_strategy: '1', need_time_list: '1', time_list_query: '0',
        whale_cut_token: '', cut_version: '1', count: '18', publish_video_strategy_type: '2'});
      return 'status_code=' + j.status_code + ' 作品 ' + (j.aweme_list ? j.aweme_list.length : '无') + enc;
    } catch (e) { return '失败：' + e.message + enc; } finally { Bridge.stUifid(''); if (as55) delete d.cookie; }
  }, mode);
  console.log(ts(), 'RESULT', JSON.stringify(mode || '照常'), r);
  results.push([mode || '照常', r]);
  await page.waitForTimeout(3000);
}
console.log('SUMMARY ' + results.map(([m, r]) => m + ' → ' + r).join(' | '));
await browser.close();
