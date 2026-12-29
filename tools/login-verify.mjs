/* 扫码登录（app/js/login.js）扫了码之后那一段的离线验证。deploy.sh、release.sh 卡着它。
 *
 * douyin-tizen#2（2026-12-27）：Tizen 10「手机扫完就没了」，电视一条日志也没传 —— 那时扫了码之后卡住的样子都不传日志，
 * 框落到错误页一律当断网重开。真扫码要拿真账号，这里用假的框（假页面、假时钟、假的 PerformanceObserver）把各种样子走一遍：
 *   - 正常：回答长度 131 → 185 连着两次算扫了码，提示去手机上确认；落到 robots.txt 交给 app.js（done），不传日志；
 *   - 出码之后框落到错误页（确认后要去的页面不许嵌入）：问登录态（maybe，换码），不当断网重开；出码之前落到错误页照旧重开；
 *     读不到回答长度（桌面 Chrome 加了 --disable-web-security 就是这样，电视上不知道）也一样；
 *   - 扫了码 2 分钟没登上：问一次登录态（不换码）；官网不再问 check_qrconnect：问登录态、换码；电视挂起过不算；
 *   - 过期：点「刷新」（不点到 script 里的字），30 秒没新码就重开；
 *   - 页面上多出风控 / 验证这类话：原话给电视，传一次日志（日志里只有类别，没有原话），同一种第二次不传；
 *   - 扫了码之后那句「在手机上确认 · 取消」是正常的一步，不算卡住；真的取消 / 拒绝了才算（2026-12-28 三台误报）；
 *   - 框里的二维码没了：电视上也收起来，回来了再出；502 的回答长度不算扫了码。
 *
 *   node tools/login-verify.mjs
 */
import fs from "node:fs";
import vm from "node:vm";
import assert from "node:assert/strict";

const src = fs.readFileSync(new URL("../app/js/login.js", import.meta.url), "utf8");
const QR = "data:image/png;base64,AAAA";
const BASE_TEXT = "扫码登录 如何扫码 打开「抖音APP」点击左上角 扫一扫 验证码登录 密码登录 获取验证码 登录 登录即代表同意用户协议和隐私政策";

/* 一台假电视：login.js 跑在里面，框是假的。page 是框里现在的样子，测试直接改它。 */
function television() {
  let now = 1000000, tick = null;
  const logs = [], incidents = [], states = [], frames = [];
  const page = { href: "about:blank", qr: false, qrSrc: QR, panel: "如何扫码 打开「抖音APP」点击左上角 扫一扫", body: "", connected: true,
                 leaves: [], observers: [], clicked: [] };
  function el(text, tag, onclick) { return { tagName: tag || "SPAN", children: [], textContent: text, click() { page.clicked.push(tag || "SPAN"); if (onclick) { onclick(); } } }; }
  function makeDoc() {
    const panel = { get innerText() { return page.panel; }, get isConnected() { return page.connected; }, parentElement: { parentElement: null } };
    const p3 = { parentElement: panel }, p2 = { parentElement: p3 }, p1 = { parentElement: p2 };
    const img = { get src() { return page.qrSrc; }, parentElement: p1, getBoundingClientRect() { return { width: 178, height: 178 }; } };
    return {
      get body() { return { get innerText() { return page.body; } }; },
      querySelectorAll(sel) { return /img/.test(sel) ? (page.qr ? [img] : []) : page.leaves; }
    };
  }
  function makeWin() {
    const w = {
      get location() { return { href: page.href }; },
      PerformanceObserver: function (cb) { this.cb = cb; }
    };
    w.PerformanceObserver.prototype.observe = function () { page.observers.push(this); };
    w.PerformanceObserver.prototype.disconnect = function () { page.observers = page.observers.filter((o) => o !== this); };
    return w;
  }
  const doc = { body: { appendChild(f) { f.parentNode = doc.body; frames.push(f); page.observers = []; page.doc = makeDoc(); page.win = makeWin(); }, removeChild(f) { f.parentNode = null; } },
    createElement() { return { setAttribute() {}, get contentDocument() { return page.href === "about:blank" && !page.loaded ? null : page.doc; }, get contentWindow() { return page.win; } }; } };
  const ctx = {
    document: doc, encodeURIComponent, Math, Object, String,
    Date: { now: () => now },
    setInterval(f) { tick = f; return 1; }, clearInterval() { tick = null; },
    Log: { report(tag, s) { logs.push(tag + ": " + s); } },
    Diag: { priv(s) { return "«" + s + "»"; }, incident(r) { incidents.push(r); } }
  };
  vm.createContext(ctx);
  vm.runInContext(src + "\nthis.Login = Login;", ctx);
  const tv = {
    logs, incidents, states, frames, page,
    get now() { return now; },
    start() { ctx.Login.start((s) => states.push(s)); },
    /* 走 ms 毫秒：每 800ms 跳一次（电视挂起时 gap 设大） */
    run(ms) { const end = now + ms; while (now + 800 <= end) { now += 800; if (tick) { tick(); } } now = end; },
    /* 框里来了一个请求（PerformanceObserver 交过来） */
    req(path, size, status) { const e = { name: "https://" + path + "?x=1", decodedBodySize: size || 0, responseStatus: status || 200, initiatorType: "xmlhttprequest" };
      page.observers.forEach((o) => o.cb({ getEntries: () => [e] })); },
    /* 官网登录页加载好、出了码 */
    load() { page.href = "https://www.douyin.com/login_page?service=x"; page.loaded = true; page.body = BASE_TEXT; page.qr = true; },
    phases() { return states.map((s) => s.phase); },
    advance(ms) { now += ms; }
  };
  return tv;
}

let failures = 0;
function t(name, fn) {
  try { fn(); console.log("  ✓ " + name); }
  catch (e) { failures++; console.log("  ✗ " + name + "\n    " + String(e && e.stack || e).split("\n").slice(0, 5).join("\n    ")); }
}
/* 官网每 1.5 秒问一次 check_qrconnect，回答 size 字节，问 n 次 */
function polls(tv, n, size, status) { for (let i = 0; i < n; i++) { tv.req("www.douyin.com/passport/web/check_qrconnect/", size, status); tv.run(1500); } }
function ready(tv) { tv.start(); tv.run(800); tv.load(); tv.run(800); tv.req("www.douyin.com/passport/web/get_qrcode/", 2138); tv.run(800); }

t("正常：回答 131 → 185 连着两次算扫了码、提示去手机上确认；落到 robots.txt 交给 app.js，不传日志", () => {
  const tv = television(); ready(tv);
  assert.deepEqual(tv.phases(), ["qr"]);
  polls(tv, 4, 131);
  assert.ok(tv.logs.some((l) => /check_qrconnect 回答 131 字节/.test(l)));
  polls(tv, 2, 185);
  assert.ok(tv.states.some((s) => s.phase === "status" && /已扫码/.test(s.msg)), JSON.stringify(tv.states));
  tv.page.href = "https://www.douyin.com/robots.txt"; tv.run(800);
  assert.equal(tv.phases().pop(), "done");
  assert.equal(tv.incidents.length, 0);
  assert.ok(!tv.phases().includes("maybe"));
});

t("出码之后框落到错误页：问登录态、换码（maybe restart），不当断网重开；只问一次", () => {
  const tv = television(); ready(tv);
  polls(tv, 3, 131);
  tv.page.href = "chrome-error://chromewebdata/"; tv.run(800);
  const m = tv.states.filter((s) => s.phase === "maybe");
  assert.equal(m.length, 1);
  assert.equal(m[0].restart, true);
  assert.equal(m[0].report, true);
  assert.match(m[0].why, /chrome-error/);
  tv.run(8000);
  assert.equal(tv.states.filter((s) => s.phase === "maybe").length, 1);
  assert.equal(tv.frames.length, 1, "没有重开");
});

t("读不到回答长度的引擎上一样：出码之后落到错误页就问登录态；长度读不到说一次", () => {
  const tv = television(); ready(tv);
  polls(tv, 4, 0);
  assert.equal(tv.logs.filter((l) => /回答长度读不到/.test(l)).length, 1);
  tv.page.href = "chrome-error://chromewebdata/"; tv.run(800);
  assert.equal(tv.states.filter((s) => s.phase === "maybe").length, 1);
});

t("出码之前落到错误页（断网）：照旧重开，不问登录态", () => {
  const tv = television(); tv.start(); tv.run(800);
  tv.page.href = "chrome-error://chromewebdata/"; tv.page.loaded = true; tv.run(800);
  assert.equal(tv.frames.length, 2);
  assert.ok(!tv.phases().includes("maybe"));
});

t("扫了码之后框到了别的页面：等 10 秒（也许是跳转半路），还在那儿才问", () => {
  const tv = television(); ready(tv);
  polls(tv, 2, 131); polls(tv, 2, 185);
  tv.page.href = "https://sso.douyin.com/passport/callback/"; tv.run(8000);
  assert.ok(!tv.phases().includes("maybe"));
  tv.run(3200);
  assert.equal(tv.states.filter((s) => s.phase === "maybe").length, 1);
});

t("扫了码 2 分钟没登上：问一次登录态，不换码；之后不再问", () => {
  const tv = television(); ready(tv);
  polls(tv, 2, 131); polls(tv, 85, 185);
  const m = tv.states.filter((s) => s.phase === "maybe");
  assert.equal(m.length, 1, JSON.stringify(m));
  assert.equal(m[0].restart, false);
  assert.match(m[0].why, /120 秒还没登上/);
  polls(tv, 40, 185);
  assert.equal(tv.states.filter((s) => s.phase === "maybe").length, 1);
});

t("官网不再问 check_qrconnect、框也没跳：30 秒后问登录态、换码；没扫过的也问（读不到长度时分不出）", () => {
  const tv = television(); ready(tv);
  polls(tv, 3, 131);
  tv.run(29000);
  assert.ok(!tv.phases().includes("maybe"));
  tv.run(2400);
  const m = tv.states.filter((s) => s.phase === "maybe");
  assert.equal(m.length, 1);
  assert.equal(m[0].restart, true);
  assert.doesNotMatch(m[0].why, /扫了码/);
});

t("电视把 App 挂起过（一跳隔了 40 秒）：官网那边也停过，不当它不问了", () => {
  const tv = television(); ready(tv);
  polls(tv, 3, 131);
  tv.advance(40000); tv.run(800);
  polls(tv, 3, 131);
  assert.ok(!tv.phases().includes("maybe"), JSON.stringify(tv.states));
});

t("过期：点「刷新」不点到 script 里的字；30 秒没新码就重开；过期那段不问登录态", () => {
  const tv = television(); ready(tv);
  tv.page.leaves = [{ tagName: "SPAN", children: [], textContent: "点击刷新", click() { tv.page.clicked.push("SPAN"); } },
                    { tagName: "SCRIPT", children: [], textContent: "var s='二维码已失效 点击刷新'", click() { tv.page.clicked.push("SCRIPT"); } }];
  polls(tv, 3, 131);
  tv.page.panel = "二维码已失效 点击刷新"; tv.run(800);
  assert.deepEqual(tv.page.clicked, ["SPAN"]);
  assert.ok(tv.states.some((s) => s.phase === "status" && /过期/.test(s.msg)));
  tv.run(25000);
  assert.ok(!tv.phases().includes("maybe"));
  assert.equal(tv.frames.length, 1);
  tv.run(8000);
  assert.equal(tv.frames.length, 2, "点了刷新 30 秒没新码：重开");
  assert.ok(!tv.phases().includes("maybe"));
});

t("扫了码之后官网换了一张新码：传一次日志（只说秒数）", () => {
  const tv = television(); ready(tv);
  polls(tv, 2, 131); polls(tv, 2, 185);
  tv.req("www.douyin.com/passport/web/get_qrcode/", 2138); tv.page.qrSrc = QR + "BB"; tv.run(800);
  assert.equal(tv.incidents.length, 1);
  assert.match(tv.incidents[0], /换了一张新码/);
  assert.equal(tv.phases().filter((p) => p === "qr").length, 2);
});

t("页面上多出风控的话：原话给电视，日志里只有类别；同一种第二次不传", () => {
  const tv = television(); ready(tv);
  polls(tv, 2, 131);
  tv.page.body = BASE_TEXT.replace("如何扫码 打开「抖音APP」点击左上角 扫一扫", "当前登录环境存在风险，请稍后再试"); tv.run(800);
  const st = tv.states.filter((s) => s.phase === "status").pop();
  assert.equal(st.msg, "当前登录环境存在风险，请稍后再试");
  assert.equal(tv.incidents.length, 1);
  assert.match(tv.incidents[0], /风控/);
  assert.doesNotMatch(tv.incidents[0], /当前登录环境/);
  assert.ok(tv.logs.every((l) => !/当前登录环境/.test(l.replace(/«[^»]*»/g, ""))), "原话都包在 Diag.priv 里");
  tv.page.body = BASE_TEXT; tv.run(800);
  tv.page.body = BASE_TEXT + " 操作频繁，请稍后再试"; tv.run(800);
  assert.equal(tv.incidents.length, 1);
});

t("扫了码之后页面上的「在手机上确认 · 取消」（14 个字）是正常的一步：提示去手机上确认，不传日志（2026-12-28）", () => {
  const tv = television(); ready(tv);
  polls(tv, 2, 131);
  tv.page.body = BASE_TEXT + " 请在手机上确认登录 取消"; tv.run(800);
  assert.equal(tv.incidents.length, 0, tv.incidents.join(" / "));
  assert.equal(tv.states.filter((s) => s.phase === "status").pop().msg, "已扫码，请在手机上点「确认登录」");
});

t("真的取消了、拒绝了，或者「确认」旁边还有风控 / 验证：照旧原话给电视、传一次", () => {
  for (const [said, kind] of [["你已取消登录 请重新扫码确认", "取消"], ["手机上拒绝了登录确认", "取消"], ["登录已取消", "取消"], ["请确认是本人操作 当前环境存在风险 取消", "风控"], ["请完成短信验证后确认 取消", "验证"]]) {
    const tv = television(); ready(tv);
    polls(tv, 2, 131);
    tv.page.body = BASE_TEXT + " " + said; tv.run(800);
    assert.equal(tv.incidents.length, 1, said);
    assert.match(tv.incidents[0], new RegExp(kind));
    assert.ok(!tv.states.some((s) => /已扫码/.test(s.msg || "")), said);
  }
});

t("「验证码登录」「获取验证码」是登录页本来就有的字：不算验证", () => {
  const tv = television(); ready(tv);
  tv.page.body = BASE_TEXT + " 验证码登录"; tv.run(800);
  assert.equal(tv.incidents.length, 0);
});

t("框里的二维码没了：连着三次没找到才收（带上多出来的话）；回来了再出", () => {
  const tv = television(); ready(tv);
  tv.page.qr = false; tv.run(1600);
  assert.ok(!tv.phases().includes("noqr"));
  tv.page.body = BASE_TEXT + " 扫码成功 请在手机上确认"; tv.run(800);
  const g = tv.states.find((s) => s.phase === "noqr");
  assert.ok(g, JSON.stringify(tv.states));
  tv.page.qr = true; tv.run(800);
  assert.equal(tv.phases().filter((p) => p === "qr").length, 2);
});

t("502 这类回答的长度不算扫了码，状态码说一次", () => {
  const tv = television(); ready(tv);
  polls(tv, 2, 131); polls(tv, 3, 120, 502); polls(tv, 1, 131);
  assert.ok(!tv.states.some((s) => s.phase === "status" && /已扫码/.test(s.msg)));
  assert.equal(tv.logs.filter((l) => /HTTP 502/.test(l)).length, 1);
});

t("出码之后头一回的请求各记一行，只到路径，静态文件不记", () => {
  const tv = television(); ready(tv);
  tv.req("www.douyin.com/passport/web/xxx_verify/?secret=1", 50); tv.req("www.douyin.com/passport/web/xxx_verify/", 50);
  tv.req("lf.example.com/a/b.js", 50); tv.run(800);
  const l = tv.logs.filter((x) => /头一回的请求/.test(x) && !/get_qrcode/.test(x));
  assert.equal(l.length, 1);
  assert.match(l[0], /www\.douyin\.com\/passport\/web\/xxx_verify\/（/);
  assert.doesNotMatch(l[0], /secret/);
});

console.log(failures ? "✗ " + failures + " 个失败" : "✓ 扫码登录全部通过");
process.exit(failures ? 1 : 0);
