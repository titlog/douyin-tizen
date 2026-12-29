/* 签名桥（app/js/bridge.js）的离线验证。deploy.sh、release.sh 卡着它。
 *
 * 假的框和假的 XHR，测两件只在出事时才走到、在电视上造不出来的事：
 *   - 重建签名桥时还没回来的请求：当场拒掉，GET 在新框上再发一次、由新框答（以前等满外面那 15 秒报「超时」——
 *     2026-10-28 一台电视作者资料 11 次里 8 次这样），写请求不重发；
 *   - Argus 的 403 不计入「连续 3 次失败就重建」，并且那一行说清签名 SDK 加了哪些参数、UIFID_TEMP 在不在（不报值）；
 *   - 作品列表放行了也报一次加了哪些参数（每个接口每次运行一次，不报值），和被拦的那行对得上（2026-11-25）；
 *   - 框落在 Chrome 的断网页（chromewebdata）上不算就绪：不装 SDK、ready() 拒掉，网络回来再建一次就好（2026-12-09，sfj8pmjr）；
 *   - 作品列表被拦成 Uifid Not Found、框里有 UIFID_TEMP：学到「自己带」，当场带上 uifid（签名前，在交给框的地址里）再发一次、只一次，
 *     之后作品列表、选集都带，别的接口不带；框里没有 UIFID_TEMP 的不学（2026-12-13）；
 *   - 框里没有 globalThis（Chromium 69 / Tizen 5.5）：装 SDK 之前补上（指框自己的 window），一次运行说一行；有的不动；
 *     自测的 "bare" / "poly"（2026-12-20）；
 *   - 框里的脚本错误记前三条；落在断网页上时把错误页里的 ERR_xxx 带进那句话；「加上的参数」列的是我们没放的那些
 *     （timestamp、x-secsdk-web-signature 也看得见，我们自己带的 uifid 不算 SDK 加的）（2026-12-20）。
 *   - 签名 SDK 把 uid 接在签名后面的（403 Sign Invalid）：交给原生 open 之前去掉，签名前面的 uid、别的参数、没有签名的地址都不动；
 *     自测的 "bare" / "fix"（2026-12-29）。
 *
 *   node tools/bridge-verify.mjs
 */
import fs from "node:fs";
import vm from "node:vm";
import assert from "node:assert/strict";
const src = fs.readFileSync(new URL("../app/js/bridge.js", import.meta.url), "utf8");
const logs = [];
const pending = [];          // XHRs that have not answered, per frame
let mode = "hang", frameNo = 0, argusBody = "", landOn = "www.douyin.com", injected = 0, jar = "ttwid=1; UIFID_TEMP=abc";
let sdkTail = "";            // 签名 SDK 往地址后面接的
let hasGT = false, errCode = "";   // 新建的框里本来有没有 globalThis；断网页里写的 ERR_xxx
const gtAtInject = [];      // 每注入一个 SDK 脚本时，框里的 globalThis 是不是框自己
const wins = [];
const opened = [];           // 交给框里 XHR 的地址（签名 SDK 改之前的）
function makeWin(n) {
  const win = { n, bdms: undefined, _SdkGlueInit() { win.bdms = { init() {} }; } };
  class XHR {
    open(m, url) { this.m = m; this.url = url; opened.push(url);
      this.responseURL = "https://www.douyin.com" + url + (mode === "argus" ? "&a_bogus=x&msToken=y" : mode === "signed" ? "&a_bogus=x" + (/[?&]uifid=/.test(url) ? "" : "&uifid=abc") + "&verifyFp=v" :
                          /^secsdk/.test(mode) ? "&verifyFp=v&a_bogus=x" + (/[?&]uifid=/.test(url) ? "" : "&uifid=abc") + "&timestamp=1&x-secsdk-web-signature=s" : ""); }
    setRequestHeader() {}
    send() {
      if (mode === "hang") { pending.push(this); return; }
      setTimeout(() => {
        if (mode === "argus" || mode === "secsdk403") { this.status = 403; this.responseText = argusBody; }
        else { this.status = 200; this.responseText = JSON.stringify({ frame: n }); }
        this.onload();
      }, 5);
    }
  }
  win.XMLHttpRequest = XHR;
  /* 签名 SDK 装上时把 open 包一层，往地址后面接参数（真的 secsdk 就是这样）；sdkTail 是它接的那一串 */
  win.hook = () => { if (win.hooked || !sdkTail) { return; } win.hooked = true; const o = XHR.prototype.open;
    XHR.prototype.open = function (m, url, ...rest) { return o.call(this, m, url + sdkTail, ...rest); }; };
  win.document = { head: { appendChild(s) { injected++; win.hook(); gtAtInject.push(win.globalThis === win); setTimeout(() => s.onload(), 1); } }, createElement() { return {}; }, get cookie() { return jar; } };
  win.location = landOn === "www.douyin.com" ? { href: "https://www.douyin.com/robots.txt", host: "www.douyin.com" } : { href: "chrome-error://" + landOn + "/", host: landOn };
  if (landOn !== "www.douyin.com" && errCode) { win.loadTimeData = { data_: { errorCode: errCode } }; }
  if (hasGT) { win.globalThis = win; }
  win.listeners = {};
  win.addEventListener = (type, fn) => { (win.listeners[type] = win.listeners[type] || []).push(fn); };
  wins.push(win);
  win.performance = { getEntriesByType() { return []; } };
  return win;
}
const document = {
  body: { appendChild(f) { f.parentNode = document.body; f.contentWindow = makeWin(++frameNo); f.contentDocument = f.contentWindow.document; setTimeout(() => f.onload(), 1); },
          removeChild(f) { f.parentNode = null; } },
  createElement() { return {}; },
};
class MainXHR { open() {} setRequestHeader() {} send() { setTimeout(() => { this.responseText = "{}"; this.status = 200; this.onload(); }, 1); } }
/* 请求外面那层 15 秒的计时器在测完之后还挂着：不让它们拖住进程 */
const later = (f, ms) => { const t = setTimeout(f, ms); if (ms >= 1000) { t.unref(); } return t; };
const sandbox = { document, XMLHttpRequest: MainXHR, setTimeout: later, clearTimeout, Promise, Date, JSON, Error, String, Math, encodeURIComponent, decodeURIComponent,
  Log: { report: (k, l) => logs.push(k + ": " + l) } };
vm.createContext(sandbox);
vm.runInContext(src + "\nthis.Bridge = Bridge;", sandbox);
const B = sandbox.Bridge;
await B.ready();
assert.equal(frameNo, 1);

// 1. A GET in flight when the bridge is rebuilt: rejected at once, re-sent on the new frame, answered by it.
mode = "hang";
const t0 = Date.now();
const p = B.get("/aweme/v1/web/user/profile/other/", { sec_user_id: "x" });
await new Promise((r) => setTimeout(r, 20));
assert.equal(pending.length, 1, "the GET is out on frame 1");
mode = "ok";
B.reset();
const got = await p;
assert.equal(got.frame, 2, "answered by the rebuilt frame");
assert.ok(Date.now() - t0 < 2000, "not the 15 s timeout: " + (Date.now() - t0) + "ms");
assert.ok(logs.some((l) => /重建时还有 1 个请求在途/.test(l)), logs.join("\n"));

// 2. A POST in flight is rejected, not re-sent.
mode = "hang";
const q = B.post("/aweme/v1/web/commit/item/digg/", {}, "a=1").then(() => "ok", (e) => e.message);
await new Promise((r) => setTimeout(r, 20));
mode = "ok";
B.reset();
assert.equal(await q, "签名桥重建了");

// 3. Argus 403s: said with what the SDK added, and three of them do not rebuild the bridge.
await B.ready();
const framesBefore = frameNo;
mode = "argus"; argusBody = "Blocked by ArgusSecurityPlugin Sign Invalid";
for (let i = 0; i < 4; i++) { await B.get("/aweme/v1/web/aweme/post/", {}).catch(() => {}); }
await new Promise((r) => setTimeout(r, 30));
assert.equal(frameNo, framesBefore, "Argus 403s did not rebuild the bridge");
const line = logs.find((l) => /被 Argus 拦下/.test(l));
assert.ok(line && /加上的参数\[a_bogus,msToken\] UIFID_TEMP 在/.test(line), line);
assert.ok(!/abc/.test(line), "no cookie value in the line");

// 4. Other failures still rebuild after three.
mode = "argus"; argusBody = "something else";
for (let i = 0; i < 3; i++) { await B.get("/aweme/v1/web/aweme/post/", {}).catch(() => {}); }
await new Promise((r) => setTimeout(r, 30));
assert.equal(frameNo, framesBefore + 1, "three ordinary failures rebuild");

// 5. A list that got through says once what the SDK added (2026-11-25: to compare with the Argus line), without the values.
mode = "signed";
await B.get("/aweme/v1/web/aweme/post/", {});
await B.get("/aweme/v1/web/aweme/post/", {});
const passed = logs.filter((l) => /放行了（aweme\/post\/）/.test(l));
assert.equal(passed.length, 1, "once per path per run: " + passed.join(" / "));
assert.ok(/加上的参数\[a_bogus,uifid,verifyFp\] UIFID_TEMP 在，和 uifid 一样/.test(passed[0]), passed[0]);
assert.ok(!/abc|=x/.test(passed[0]), "no values in the line: " + passed[0]);
// 6. The frame lands on Chrome's offline page (chromewebdata): onload still fires, but that is not ready — no SDK goes in, ready()
//    rejects (it used to say 就绪 and every request then failed in a few hundred ms). Once the network is back a rebuild works.
landOn = "chromewebdata";
const inj0 = injected;
const offline = await B.reset().then(() => "ready", (e) => e.message);
assert.equal(offline, "框没加载上 www.douyin.com（落在 chromewebdata）");
assert.equal(injected, inj0, "no SDK injected into the offline page");
const viaGet = await B.get("/aweme/v1/web/tab/feed/", {}).then(() => "ok", (e) => e.message);
assert.equal(viaGet, "框没加载上 www.douyin.com（落在 chromewebdata）", "a request fails with the same reason");
landOn = "www.douyin.com"; mode = "ok";
await B.reset();
assert.equal((await B.get("/aweme/v1/web/tab/feed/", {})).frame, frameNo, "back online: the rebuilt frame answers");
// 7. Uifid Not Found with UIFID_TEMP in the frame (Tizen 5.5: the SDK does not add uifid): learnt once, the same request goes again
//    with uifid=UIFID_TEMP in the URL handed to the frame (before the SDK signs), once; from then on the lists carry it, other paths do not.
//    Without UIFID_TEMP nothing is learnt.
mode = "argus"; argusBody = "Blocked by ArgusSecurityPlugin Uifid Not Found";
jar = "ttwid=1";
opened.length = 0;
await B.get("/aweme/v1/web/aweme/post/", { sec_user_id: "s" }).catch(() => {});
assert.equal(opened.length, 1, "no UIFID_TEMP: not re-sent");
assert.ok(!logs.some((l) => /自己带上/.test(l)), "no UIFID_TEMP: nothing learnt");
jar = "ttwid=1; UIFID_TEMP=abc";
opened.length = 0;
const r7 = await B.get("/aweme/v1/web/aweme/post/", { sec_user_id: "s" }).then(() => "ok", (e) => e.message);
assert.equal(opened.length, 2, "re-sent once: " + opened.join(" | "));
assert.ok(!/[?&]uifid=/.test(opened[0]) && /[?&]uifid=abc(&|$)/.test(opened[1]), "the second carries uifid before signing: " + opened.join(" | "));
assert.equal(r7, "HTTP 403 Blocked by ArgusSecurityPlugin Uifid Not Found", "still blocked here (the fake server): no loop");
assert.ok(logs.some((l) => /^bridge: 签名 SDK 在这个引擎上不加 uifid、UIFID_TEMP 在框里：以后作品列表、选集签名前自己带上（记 30 天），这一次带上再发$/.test(l)), logs.join("\n"));
const carried = logs.filter((l) => /被 Argus 拦下（aweme\/post\/）/.test(l)).pop();
assert.ok(/uifid 是自己带的（签名前）/.test(carried) && !/abc/.test(carried), carried);
mode = "ok"; opened.length = 0;
await B.get("/aweme/v1/web/mix/aweme/", { mix_id: "m" });
await B.get("/aweme/v1/web/tab/feed/", {});
assert.ok(/[?&]uifid=abc(&|$)/.test(opened[0]), "选集 carries it: " + opened[0]);
assert.ok(!/[?&]uifid=/.test(opened[1]), "推荐流 does not: " + opened[1]);
B.stUifid("off"); opened.length = 0;
await B.get("/aweme/v1/web/aweme/post/", {});
assert.ok(!/[?&]uifid=/.test(opened[0]), "off: not carried");
B.stUifid("");

// 8. No globalThis in the frame (Chromium 69, Tizen 5.5: the secsdk throws on it and never adds uifid/timestamp/signature):
//    set to the frame's own window before any SDK script goes in, said once per run; a frame that has it is left alone.
//    The very first frame above had none: it was patched, and every later frame too, with one line.
const gtLines = () => logs.filter((l) => /框里没有 globalThis/.test(l));
assert.equal(gtLines().length, 1, "said once per run: " + gtLines().join(" / "));
assert.equal(gtLines()[0], "bridge: 框里没有 globalThis（Chrome 71 以前的引擎）：补上了，签名 SDK 才装得全");
assert.ok(gtAtInject.length > 0 && gtAtInject.every(Boolean), "globalThis is the frame's window at every SDK injection: " + gtAtInject.join(","));
hasGT = true; gtAtInject.length = 0;
await B.reset();
const own = wins[wins.length - 1];
assert.ok(own.globalThis === own && gtAtInject.every(Boolean), "a frame that has it keeps its own");
// 自测 --globalthis: "bare" deletes it and does not patch (looks like Tizen 5.5 on the reference TV); "poly" deletes and patches.
B.stGlobalThis("bare"); gtAtInject.length = 0;
await B.reset();
assert.ok(!("globalThis" in wins[wins.length - 1]) && gtAtInject.every((v) => !v), "bare: removed, not patched");
B.stGlobalThis("poly"); gtAtInject.length = 0;
await B.reset();
assert.ok(gtAtInject.length > 0 && gtAtInject.every(Boolean), "poly: removed, then patched");
B.stGlobalThis(""); hasGT = false;
await B.reset();

// 9. Script errors in the frame: the first three of each frame are logged (message @file:line:col), the rest are not.
const fw = wins[wins.length - 1];
assert.ok(fw.listeners.error && fw.listeners.error.length === 1, "an error listener is on the frame before the SDK loads");
for (let i = 0; i < 5; i++) { fw.listeners.error[0]({ message: "Uncaught ReferenceError: globalThis is not defined", filename: "https://lf-security.bytegoofy.com/obj/security-secsdk/runtime_bundler_34_v2.js?x=1", lineno: 19, colno: 124308 }); }
const errLines = logs.filter((l) => /框里脚本出错/.test(l));
assert.equal(errLines.length, 3, errLines.join(" / "));
assert.equal(errLines[0], "bridge: 框里脚本出错：Uncaught ReferenceError: globalThis is not defined @runtime_bundler_34_v2.js:19:124308");
fw.listeners.error[0]({ message: "Script error.", filename: "" });
assert.equal(logs.filter((l) => /框里脚本出错/.test(l)).length, 3, "still three for this frame");

// 10. The offline page says which network error it was: carried into the reason (still matches NET_RE).
landOn = "chromewebdata"; errCode = "ERR_NAME_NOT_RESOLVED";
const coded = await B.reset().then(() => "ready", (e) => e.message);
assert.equal(coded, "框没加载上 www.douyin.com（落在 chromewebdata，ERR_NAME_NOT_RESOLVED）");
assert.ok(B.NET_RE.test(coded), "a network-class failure");
landOn = "www.douyin.com"; errCode = ""; mode = "ok";
await B.reset();

// 11. 「加上的参数」 lists what we did not put in, in order — the secsdk's timestamp and x-secsdk-web-signature too; a uifid we
//     carried ourselves is ours, not the SDK's. Bridge.lastAdded() gives the same for the selftest.
B.stUifid("off");
mode = "argus"; argusBody = "Blocked by ArgusSecurityPlugin Signature Not Found";
B.stUifid("pre");
await B.get("/aweme/v1/web/aweme/post/", { sec_user_id: "s" }).catch(() => {});
const preLine = logs.filter((l) => /被 Argus 拦下（aweme\/post\/）/.test(l)).pop();
assert.ok(/加上的参数\[a_bogus,msToken\] UIFID_TEMP 在，和 uifid 一样，uifid 是自己带的（签名前）/.test(preLine), preLine);
B.stUifid("off"); B.stUifid("forget");
mode = "secsdk403"; argusBody = "Blocked by ArgusSecurityPlugin Sign Invalid";
await B.get("/aweme/v1/web/mix/aweme/", { mix_id: "m" }).catch(() => {});
const mixLine = logs.filter((l) => /被 Argus 拦下（mix\/aweme\/）/.test(l)).pop();
assert.ok(/加上的参数\[verifyFp,a_bogus,uifid,timestamp,x-secsdk-web-signature\] UIFID_TEMP 在，和 uifid 一样$/.test(mixLine), mixLine);
assert.ok(!/abc|=s|=1/.test(mixLine), "no values: " + mixLine);
mode = "secsdk";
await B.get("/aweme/v1/web/aweme/post/", { sec_user_id: "s" });
assert.deepEqual([...B.lastAdded()], ["verifyFp", "a_bogus", "uifid", "timestamp", "x-secsdk-web-signature"]);
B.stUifid("");

// 12. The SDK sometimes appends uid after x-secsdk-web-signature, which signs the whole address (403 Sign Invalid): it is dropped
//     below the SDK, right before the native open. A uid before the signature is signed: untouched. Said once per run.
const POST = "/aweme/v1/web/aweme/post/", lateLines = () => logs.filter((l) => /uid 接在了签名后面/.test(l));
const sent = async (tail, path = POST) => { sdkTail = tail; mode = "ok"; await B.reset(); await B.get(path, { sec_user_id: "s" }); return opened[opened.length - 1]; };
const SIG = "&a_bogus=x&uifid=abc&timestamp=1&x-secsdk-web-signature=s";
const plainUrl = await sent(SIG);
assert.ok(plainUrl.endsWith(SIG), plainUrl); assert.equal(lateLines().length, 0);
assert.equal(await sent(SIG + "&uid=0123abcd"), plainUrl, "the late uid is dropped, the signed part is byte for byte the same");
assert.equal(lateLines().length, 1); assert.ok(!/0123abcd/.test(lateLines()[0]), "no value in the line");
assert.equal(await sent(SIG + "&uid=0123abcd&z=1"), plainUrl + "&z=1", "only the uid goes");
assert.equal(lateLines().length, 1, "said once");
const early = "&a_bogus=x&uid=0123abcd&uifid=abc&timestamp=1&x-secsdk-web-signature=s";
assert.ok((await sent(early)).endsWith(early), "a uid before the signature stays");
assert.ok((await sent("&uid=0123abcd")).endsWith("&uid=0123abcd"), "no signature: untouched");
sdkTail = SIG; await B.reset();
B.stLateUid("bare"); await B.get(POST, { sec_user_id: "s" });
assert.match(opened[opened.length - 1], /x-secsdk-web-signature=s&uid=/, "bare: put there and left");
B.stLateUid("fix"); await B.get(POST, { sec_user_id: "s" });
assert.equal(opened[opened.length - 1], plainUrl, "fix: put there and dropped");
B.stLateUid(""); sdkTail = ""; await B.reset();

console.log("✓ bridge: rebuild rejects in-flight (GET re-sent, POST not), Argus not counted, Argus line names params, a pass says once what was added, offline page is not ready, Uifid Not Found → carry uifid before signing, " +
  "globalThis patched before the SDK, frame errors logged, offline page names its ERR_ code, added params beyond the whitelist, a uid after the signature dropped\n  " +
  line + "\n  " + passed[0] + "\n  " + gtLines()[0] + "\n  " + errLines[0] + "\n  " + mixLine);
