/* 这台电视上登录的是谁 —— 或者没有人。
 *
 * 会话就是引擎全局 jar 里 douyin.com 名下的 cookie：扫码登录时由官网自己的登录页种下
 * （见 login.js），签名桥框里发的请求自然带上。我们看不见也碰不到它（HttpOnly），只能问。
 *
 * **判据是 login_time 这个 cookie 在不在。** 前两个判据都在设备上被推翻了，而且推翻的方式
 * 一样：匿名时它们也给出「像登录了」的回答。
 *   ① query/user 的 user_uid 非空 —— 匿名电视照样回 19 位（登录态桌面 16 位），user_uid_type
 *      两边都是 0：那是访客 ID，不是账号。
 *   ② 关注流 status_code=0 —— 匿名电视照样回 0，还给了 11 条视频。
 * 登录态桌面浏览器里脚本可读的 cookie 有一个 login_time，名字就是它的用途；会话本身
 * （sessionid 一类）是 HttpOnly 的，读不到。签名桥的框就在 www.douyin.com 上，读 document.cookie
 * 就行，不用发请求。每次判断都把框里 cookie 的**名字**全部报上来（不碰值），匿名和登录后各
 * 一行对照 —— 前两次都是靠原样报出的原始值才看见判据错了。
 */
var Account = (function () {
    "use strict";

    var state = {known: false, loggedIn: false};
    /* 这一次没问成（签名桥没起来、两个接口都连不上）：登录态是猜的，网络回来要再问一次（app.js 的 waitForDouyin，2026-12-09）。
     * 原来两个接口都「连接失败」也判成未登录 —— 登录着的人断网开机，回来以后「我」、关注是二维码。 */
    var unsure = false;
    /* 第一次查清楚登录态时兑现。启动时第一条视频比登录态先到（有缓存时签名桥在第一帧之后才起），它的观看历史要等这个。 */
    var markKnown;
    var knownP = new Promise(function (r) { markKnown = r; });

    /* 判据：观看历史（history/read）的 status_code。未登录时它回 8 +「用户未登录」，语义就是
     * 我们要的那个布尔值。notice/count 同时问一次当对照，cookie 名字也照旧列出来 —— 每一样
     * 都原样报，登录前后对照。只在启动和登录后各问一次：2026-09-29 在桌面浏览器里密集调
     * 接口做实验，把那个会话推进了滑块验证码。 */
    function check(why) {
        return Bridge.ready().then(function () {
            return Promise.all([
                Bridge.get("/aweme/v1/web/history/read/", {max_cursor: "0", count: "1"}).catch(function (e) { return {status_code: "错误:" + e.message}; }),
                Bridge.get("/aweme/v1/web/notice/count/", {}).catch(function (e) { return {status_code: "错误:" + e.message}; })
            ]);
        }).then(function (r) {
            var h = r[0], n = r[1];
            var names = Bridge.cookieNames();
            var asked = !/^错误:/.test(String(h.status_code)) || !/^错误:/.test(String(n.status_code));
            unsure = !asked;
            state = {known: true, loggedIn: asked ? h.status_code === 0 : state.loggedIn};
            markKnown();
            Log.report("account", why + " → history/read status_code=" + h.status_code + " " + (h.status_msg || "") +
                       " | notice/count status_code=" + n.status_code + " " + (n.status_msg || "") +
                       (asked ? " → 判为" : " → 两个都没问成，先按") + (state.loggedIn ? "已登录" : "未登录") + (asked ? "" : "处理，网络回来再问") +
                       " | 框里可见的 cookie（" + names.length + " 个）：" + names.sort().join(","));
            return state;
        }, function (e) {
            /* 也算「已知」—— 不然等登录态的标签会一直等下去。 */
            Log.report("account", why + " → 签名桥没起来（" + e.message + "），按" + (state.loggedIn ? "已登录" : "未登录") + "处理");
            state = {known: true, loggedIn: state.loggedIn};
            unsure = true;
            markKnown();
            return state;
        });
    }

    /* 自己的资料：「我」页的头部，还有「喜欢」列表要的 sec_uid。2026-10-18 电视上登录态 status_code=0（同一个接口在登录态
     * 的桌面浏览器里回过 8，那边缺官网会带的签名头；电视上不缺什么）。五分钟内复用，登录 / 退出时作废。 */
    var profileP = null, profileAt = 0;
    function profile() {
        if (profileP && Date.now() - profileAt < 300000) { return profileP; }
        profileAt = Date.now();
        profileP = Bridge.get("/aweme/v1/web/user/profile/self/", {source: "channel_pc_web", personal_center_strategy: "1"}).then(function (j) {
            var u = j.user;
            if (j.status_code !== 0 || !u || !u.sec_uid) { throw new Error("status_code=" + j.status_code + (j.status_msg ? " " + j.status_msg : "") + (u ? "" : "，没有 user")); }
            return u;
        });
        profileP.catch(function () { profileP = null; });
        return profileP;
    }

    /* 退出：先让服务器作废会话，再清掉引擎的 jar（连匿名的 ttwid 一起 —— 重建签名桥时
     * 会重新拿），最后重建签名桥。websetting 权限缺失时清 jar 会失败，照实说。 */
    function logout() {
        return Bridge.plain("/passport/web/logout/").then(function (status) {
            Log.report("account", "登出接口 HTTP " + status);
            return new Promise(function (ok) {
                try {
                    tizen.websetting.removeAllCookies(function () { ok("已清"); }, function (e) { ok("失败 " + e.name); });
                } catch (e) { ok("不可用 " + e.message); }
            });
        }).then(function (jar) {
            Log.report("account", "清 cookie jar：" + jar);
            state = {known: true, loggedIn: false};
            profileP = null;
            return Bridge.reset();
        });
    }

    return {
        check: check,
        logout: logout,
        profile: profile,
        forgetProfile: function () { profileP = null; },
        loggedIn: function () { return state.loggedIn; },
        whenKnown: function () { return knownP; },
        known: function () { return state.known; },
        unsure: function () { return unsure; }
    };
})();
