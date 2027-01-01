# 三星电视（Tizen）上刷抖音

兄弟项目 `../bilibili-tizen` 的平台结论（设备、证书、部署、日志通道、AVPlay 的坑）
这里全部适用，**先读那份 CLAUDE.md**。这份只记抖音自己的事。

## 已经测定的事实（2026-09-29，开发机 + 登录态 Chrome）

**播放不需要任何凭证。** `https://www.douyin.com/aweme/v1/play/?video_id=<play_addr.uri>&ratio=1080p`
不签名、不带 Referer、不带 cookie、连 curl 默认 UA 都放行，302 到 `v3-dy-o.zjcdn.com`
返回 206。`aweme.snssdk.com` 上的同一路径同样可用。拿到的是 1920×1080 H.264 渐进式 MP4，
moov 在文件头，开发机 7.1 MB/s。**形状和 bilibili 的 `durl` 一样，AVPlay 或 `<video>` 直接吃。**

**列表接口给的 CDN 直链反而是 403。** `play_addr.url_list` 前两项（`v3-web-prime.douyinvod.com`）
从官网页面里发、带不带 Referer、带不带 Range，一律 403（238B 的 HTML 错误页，却标着
`video/mp4`）。第三项才是上面那个跳转接口。**别用前两项。**

**列表接口必须带 `a_bogus`，登录了也一样。** `/aweme/v1/web/tab/feed/`：

| 请求 | 结果 |
|---|---|
| curl，浏览器 UA，无 cookie，不签 | 200，正文 `blocked` |
| 官网页面里、带登录 cookie、用未被挂钩的 XHR，不签 | 200，正文 `blocked` |
| 官网页面里、被 SDK 挂钩的 XHR（自动加 `a_bogus`） | 200，推荐流 JSON |

`/aweme/v1/web/module/feed/` 不签则返回空正文。官网的每个 `/aweme/v1/web/*` 请求都带
`a_bogus`（外加 `webid`、`uifid`、`verifyFp` 等指纹参数），签名是页面里的 SDK 挂钩
`XMLHttpRequest.prototype.open` 自动加的。

**所以整个项目只卡在一件事上：电视上怎么产出有效的 `a_bogus`。**

### 用抖音自己的签名 SDK：签得出来，但服务器只认「页面在 douyin.com 上」（2026-09-29）

官网的组装方式：页面加载 `secsdk runtime_bundler`、`webmssdk.es5.js`、`sdk-glue.js`，
调 `window._SdkGlueInit(c, a)`（`c` 里是 `bdms: {aid: 6383, pageId: 6241, paths, ddrt: 8.5, ic: 8.5}`
和 `verifyCenter` 配置，`a` 是脚本地址列表），glue 自己再去拉 `bdms_*.js` 和验证码 SDK。
匿名访客的 `ttwid` 走 `ttwid.bytedance.com/ttwid/union/register/`（`service: www.douyin.com`），
它回的 `redirect_url` 指向 `www.douyin.com/ttwid/union/register/callback/`，由它在
`douyin.com` 名下种 `ttwid`（`SameSite=None`，跨域带凭证的 XHR 收得下）。

测试台：Playwright 的 Chrome for Testing，关掉跨域检查、全新 profile、正常桌面 UA，
页面照上面组装，跨域直连 `www.douyin.com` —— 也就是「刚装好 App 的电视」的样子。
全部匿名，每组 3 次：

| 页面在哪 | Referer | douyin.com 名下的 cookie | 推荐流 |
|---|---|---|---|
| localhost | 无 | 无 | 空正文 |
| localhost | 无 | ttwid | `blocked` |
| localhost | `http://localhost…` | ttwid | `blocked` |
| localhost | 网络层强改成 `https://www.douyin.com/` | ttwid | `blocked` |
| localhost | 同上 | ttwid + 把页面写的 `s_v_web_id`/`UIFID_TEMP` 镜像过去 | `blocked` |
| **路由伪装成 `www.douyin.com`** | **有（douyin）** | ttwid + 页面自己写的 | **3/3 拿到推荐流** |
| 路由伪装成 `www.douyin.com` | 无 | 同上 | `blocked` |

读法：SDK 在别的域名上照样加签（`a_bogus`、`verifyFp`、`fp`），组装本身是对的 ——
同一份页面放在 douyin.com 上就能用。**Referer 是必要条件**（唯一差别是去掉 Referer，
3/3 成功变成 3/3 `blocked`），**但不充分**：Referer 和 cookie 都补齐、只有页面地址还是
localhost，照样 `blocked`。剩下的变量是签名本身看得见的页面地址 —— SDK 把
`location` 编进了签名，服务器拿它和 Referer 对账。这一条是排除法得出的，没有直接证明。

**⟶ 同一天在电视上找到了出口，见下一节。** 以下是桌面上当时的判断：Referer 是 forbidden header，widget 改不了（bilibili 那边 `Cookie` 头
被静默丢掉是同一回事），widget 的页面地址也不可能是 douyin.com。所以「widget 里加载
官网 SDK、直连接口」这条路在桌面模拟里是死的。**重放不能用来判别变量**：官网页面里签好的
地址原样重放、cookie 和 Referer 都带上，也是 `blocked` —— 签名一次性。

其他：
- 首页 HTML 对 curl 是 `__ac_nonce` / `__ac_signature` 的 JS 挑战页。
- `iesdouyin.com/share/video/<id>/` 仍返回 `_ROUTER_DATA`，但测试那条 id 的
  `videoInfoRes` 是空的 —— 分享页那条免签名的老路可能已经关了，未对多条 id 复核。
- 推荐流条目：`aweme_list[].video.{duration(ms),width,height,play_addr.uri,bit_rate[]}`，
  `bit_rate` 里有 mp4 和 dash 两种 `format`，本次样本都是 H.264。

## 电视上的出口：widget 能对 www.douyin.com 的 iframe 执行脚本（2026-09-29 设备实测）

`spike/tv` 装到参考机（Tizen 9.0 / Chromium 120，同 bilibili 那台）上跑的结果，原样：

```
env location=file:///index.html origin=file:// referrer=(空)
ECHO xhr-朴素                     referer=(无)  origin=(无)
ECHO xhr-setRequestHeader-Referer referer=(无)  x-probe=custom-ok
ECHO fetch-referrer选项           referer=(无)
play xhr status=206 65536B 513ms 落到=v3-dy-o.zjcdn.com
play <video> t=5.2 1920x1080 readyState=4 error=无
ttwid 回调 status=200
iframe 可以访问！location=https://www.douyin.com/robots.txt body=User-agent: Googlebot …
iframe SDK 装载方式=tag,tag,tag _SdkGlueInit=function
iframe bdms=object
iframe 推荐流 第1次 status=200 len=246898 items=2 … | 加上的参数=a_bogus,verifyFp,fp
iframe 推荐流 第2次 status=200 len=188913 items=2 … | 加上的参数=a_bogus,uifid,verifyFp,fp
端到端 推荐流第一条 <video> t=5.4 1758x1080 readyState=4 error=无
```

- **Tizen 的 widget 不受同源策略约束去访问跨域 iframe。** 主 realm 直接读
  `iframe.contentWindow.location` / `document`，往框里的文档塞 `<script>` 也照样执行。
  框里的脚本就是「在 www.douyin.com 上的页面」：Referer、`location`、`document.cookie`
  全是 douyin.com 的 —— 正好是桌面上唯一拿到推荐流的那个条件。
- **框里装的是 `robots.txt`**：纯文本、没有脚本、不会跳转，是 douyin.com 上最轻的一份
  文档。官网 SDK（secsdk、webmssdk、sdk-glue → bdms）以 `<script>` 注入，挂钩的是框
  自己的 `XMLHttpRequest`，所以 API 调用都用 `frame.contentWindow.XMLHttpRequest`
  以相对路径发。
- **匿名 `ttwid` 在 widget 主 realm 里拿**（主 realm 不受 CORS 约束；框是真正的
  https 远程页面，受不受不确定，没测），两步：`ttwid.bytedance.com` 注册 →
  `withCredentials` 请求 douyin.com 上的回调。cookie 进引擎的全局 jar，框里的请求带得上。
  这一步是不是必要的**没有单独测**。
- **Referer 伪造不了，和预测一致**：`setRequestHeader('Referer')` 和 fetch 的 `referrer`
  选项都被静默丢弃（不抛异常），自定义头（`X-Probe`）照发。widget 的请求**不带
  Referer 也不带 Origin**。
- **widget 主 realm 的 CSP 是 `script-src 'self'`**：「直连」对照组注入远程 SDK 失败、
  退回 eval 也被拒，这一组因此没跑成 —— 不影响结论，iframe 这条路已经通了。
  **⟶ 2026-09-30 查清：开关就是 `<tizen:allow-navigation>`。** `config.xml` 里出现它（或任何
  `<tizen:content-security-policy*>`）应用就进「CSP 模式」，没写 CSP 时套默认策略；三样都没有是「WARP 模式」，
  没有 CSP —— bilibili 就是这样，所以它的远程脚本、`new Function`、`blob:` 脚本都能用。官方
  Web Runtime 文档里写着。设备实测（同一个探测 widget 只改一个变量，4 个变体）：有 `allow-navigation` 的两个
  全拦（含 `data:` 图片和 HTML 内联 `style` 属性），没有的两个全放，权限多少无关。
- 推荐流请求 `count=10`，每次只回 2 条，桌面上也一样。

## 客户端（app/，2026-09-29 起）

**最低 Tizen 5.5**（`config.xml` 的 `required_version`，1.4.9 起；9-29 起一直是 6.0，没记过理由）：诊断日志里一台 Tizen 5.5（GJVQ-AQWS，
装的 1.4.6，怎么装上的不知道）推荐照常刷、出画面两三百毫秒；Apps2Samsung 按这个数拦安装（issue #1：Tizen 3.0 的 Q8C 被它拦下）。**再往下不放**：
`player.js` 等用了 `async/await`（Chromium 55 起），而框里抖音自己的签名 SDK 也要电视的引擎跑得动 —— Tizen 5.0（Chromium 63）上一台别人改的
源码构建推荐能刷、作者主页和选集次次 403（见「作者主页」），3.0、4.0 没有任何样本。5.5 / 5.0 的那几次 403 是 secsdk 引用了 Chrome 71 才有的
`globalThis`，`bridge.js` 在框里补上它（2026-12-20，见「作者主页」）—— **签名 SDK 在老引擎上坏掉，先看「框里脚本出错」那一行**。

顶部五个标签：直播 · 精选 · 关注 · 推荐 · 我（直播在精选左边，用户 10-22 要求），默认进推荐。直播、关注、推荐上下刷，各记各的位置，切回来接着看；精选是 16:9 三列
网格、挑着看（2026-10-22 用户要求，见「精选、直播」）。
视频上的信息照手机摆（用户要求，2026-10-22；之前是右下角居右）：左下 @作者、简介、合集那一条，右边一列头像 · 赞 · 评论 ·
收藏 · 分享（分享只显示数字）。两块是两层（`#info`、`#rail`），不包整屏容器，一起出来、一起淡出；竖屏视频时贴屏幕边、落在黑边上，
和官网大屏一样。数字那行的行高写死 —— 「64.7万」和「1599」字体行高不同，不写的话换一条整列跳 20px（桌面测试台看出来的）。
电视上 `--author` 7 步全过、`--me` 评论那几步全过（10-22）。
**标签栏只在切标签和暂停时出来**，上下刷的时候不出来（用户要求：刷的时候顶部冒出导航是打扰）；
作者、标题那层每次换视频都出来，5 秒后淡出。自测里「下一条」「暂停」两步各盯着这件事。

```
app/
  js/config.js   REPORT_TO、SELFTEST、UPDATE_MANIFEST、DIAG_TO（deploy.sh 打包前写入、打包后或中途退出都改回去）
  js/boot.js     这次跑哪份代码：安装包的，还是自动更新下载、验过签名的新版本；信任根（公钥），永远不随更新下发。
                 index.html 只剩 config.js、boot.js 两个标签，**新加脚本加进 boot.js 的 SCRIPTS**（lint 从那里读顺序）
  js/update.js   查新版本、下载、验签名、存进 localStorage；本身随更新下发。见「自动更新」
  js/diag.js     诊断日志：每一行去掉身份记进一圈，出事或手动时传给开发者；接收地址在这里（config.js 不随更新下发）。见「诊断日志」
  js/log.js      上报到 tools/collect.mjs（:8098），令牌桶限速，连败五次睡五分钟；每一行也交给 diag.js
  js/bridge.js   隐藏 iframe（douyin.com/robots.txt）+ 官网签名 SDK；所有接口经它发（GET/POST）
  js/feed.js     视频流工厂：推荐 / 精选 / 关注各一个实例，前方不足 4 条就补；过滤图文/直播/广告
  js/account.js  登录态（history/read 的 status_code）；自己的资料（profile/self）；退出登录
  js/login.js    扫码登录：隐藏框开官网 login_page，把二维码搬到电视上；扫了码之后卡住了先问登录态、传日志（见「登录」）
  js/grid.js     网格页：作者主页、「我」（观看历史 · 喜欢 · 收藏）、合集选集共用 —— 头部 + 作品网格（4 列 398×531，3:4），焦点、滚动、往下翻取下一页
  js/comments.js 评论侧栏（只读）：评论、展开回复
  js/act.js      点赞、收藏的写请求 —— 没有 ticket guard 头时不发（不带头发过一次，服务器作废了登录，见「「我」页、合集、评论、点赞」）
  js/player.js   一个 <video>，三种放法：默认 MSE（js/mse.js），放不了的那一条换 src，直播间走 mpegts.js（FLV）；心跳看门狗 12 秒无进展算放不了
  js/mse.js      MSE 常驻管线：每条视频一个时间槽，预热 = 取开头、转 fMP4、append 进槽，切换 = seek
  js/vendor/mp4box.js  渐进式 MP4 → fMP4（0.5.4，包了一层函数，见下文）
  js/vendor/mpegts.js  直播的 FLV（H.265）→ fMP4 → MSE（1.8.2，包了一层函数，第一次进直播间才执行，见「精选、直播」）
  js/app.js      按键与界面
  js/selftest.js 自测（SELFTEST 非 false 才跑）；js/msespike.js 是 --mse 那个探测
```

遥控器：下键 / 频道减 → 下一条，上键 / 频道加 → 上一条，确认 / 播放暂停 → 暂停，
**左右键 → 不管暂不暂停都是 ∓10 秒**（和快进 / 快退键一样；直播不能跳），返回键按两次退出。播完自动下一条。
**切标签：暂停后上键 → 焦点到顶上的标签栏**（当前标签变红底块），左右键切、下键 / 确认键 / 返回键回来；精选、「我」的网格最上面一行再往上
也到标签栏；精选网格左右两边按到头照旧切到隔壁标签。（2026-10-22 用户要求，原来是播着的时候左右键切标签、暂停时才是快进快退。）
播着的时候快进快退，进度条和时间亮 3 秒。
**暂停时下键 → 选中右边那一列的头像**（不再是下一条；频道减键照旧是下一条），上下键按 头像 · 评论 · 合集（左下那一条）的顺序走，
左右键在右边那一列和合集之间跳，确认键做，返回键 / 在头像上按上键取消；选中的图标左边冒出「确认键……」。
头像 → 作者主页，合集 → 选集，评论 → 右边的评论侧栏。「我」顶上一排：观看历史 · 喜欢 · 收藏 · 诊断日志：开 · 上传诊断日志 · 退出登录（退出要按两次确认）；没登录时「我」是二维码，诊断日志那两项在它最底下，下键选中。
网格页（作者主页、「我」、选集）叠成一摞，返回键一层层退。见下面「作者主页」和「「我」页、合集、评论、点赞」。

```bash
node tools/collect.mjs | tee <日志文件>   # 终端 1
zsh tools/deploy.sh                      # 终端 2；--spike 装可行性探测那个
zsh tools/deploy.sh --selftest           # 自己派发按键把「刷」走一遍，逐步上报 PASS/FAIL（37 步，约 5 分钟）
zsh tools/deploy.sh --livemse            # 直播：mpegts.js 放 FLV，每个直播间开始到动起来、之后 15 秒卡不卡（约 3 分钟）
zsh tools/deploy.sh --splice             # 切换能不能不 seek：WebCodecs 软解第一帧、剪接、对照 seek（探测，见「上下滑还能多快」）
zsh tools/deploy.sh --abseek             # 切换时 seek 在动画第 200 / 130ms 发，逐条轮换连刷 30 条，顺带看软解第一帧用上几次（约 4 分钟）
zsh tools/deploy.sh --author             # 只走作者主页那 7 步，1 分钟
zsh tools/deploy.sh --grid               # 作者主页网格上下翻，同一轮轮换三种做法比掉帧，2 分钟
zsh tools/deploy.sh --soak               # 连刷 20 分钟 + 登录页挂 6 分钟，看风控和二维码轮换
zsh tools/deploy.sh --mem                # 扫码页占多少内存、先拆掉视频管线省多少、回到视频要多久（7 步，约 2 分钟），见「扫码页和内存」
zsh tools/deploy.sh --me                 # 「我」三排、合集选集、评论侧栏；要已登录，只读，30 秒
zsh tools/deploy.sh --mix                # 推荐里找一条带合集的，把选集走一遍，只读，1–3 分钟
zsh tools/deploy.sh --probe              # 登录态下把「我」、合集、评论的接口各问一次，只报形状，只读，20 秒
zsh tools/deploy.sh --like               # 点赞、收藏各一来一回 —— 真的写到账号上，只在用户同意时跑
node tools/update-verify.mjs             # 自动更新离线验证（deploy、release 都卡着它）
node tools/update-e2e.mjs                # 自动更新在桌面 Chrome 里带着 config.xml 的 CSP 走一遍（不碰抖音）
zsh tools/deploy.sh --tall               # 假装电视的 H.264 解不了高过 1088 的画面：竖屏片学到上限、矮一档放起来；宽过 1920 的横屏片卡在第一帧也学到（3 步，约 2 分钟；推荐里 20 条没刷到宽片就记一行跳过），见「老电视的竖屏片」
node tools/h264cap-verify.mjs            # 横屏宽不过 1920、宽片卡在第一帧学到上限的离线验证（deploy、release 都卡着它）
zsh tools/deploy.sh --away               # 还没出画面就切到别的应用，回来不许跳过（8 步，约 4 分钟）：日志说「等着离开」时 tizen run 开别的应用、等够再开回来，见「离开的时间不算等」
node tools/away-verify.mjs               # 同上的离线验证：真的 feed / mse / player、假时钟（deploy、release 都卡着它）
node tools/login-verify.mjs              # 扫码登录扫了码之后那一段的离线验证：假框、假时钟（deploy、release 都卡着它）
zsh tools/deploy.sh --uifid              # 装成 Tizen 5.5（签名 SDK 看不见 UIFID_TEMP）：作品列表被拦成 Uifid Not Found → 学到自己带、签名前带上 uifid 放行（2 步，20 秒），见「作者主页」
zsh tools/deploy.sh --globalthis         # 框里删掉 globalThis（Tizen 5.5 没有它）：不补 → Uifid Not Found，自己带 uifid → Signature Not Found，补上 → 放行、SDK 自己加了 timestamp 和签名（3 步，约 40 秒），见「作者主页」
zsh tools/deploy.sh --lateuid            # 签名后面多一个 uid：不去掉 → Sign Invalid，去掉 → 放行（3 步，约 30 秒），见「作者主页」
zsh tools/deploy.sh --stuck              # 预热取到第二个关键帧、重放不盖住播放头、解码器停住（装的）自己接上（5 步，约 2 分钟）
zsh tools/deploy.sh --locked             # 抖音不给播放地址的短剧：说清楚、跳过，连着五条停下、不说成网络问题（4 步，约 1 分钟）
zsh tools/deploy.sh --livecodec          # 假装问询说高的 H.265 不行 / H.265 解码失败 / 什么都解不了：直播挑档、降档、停下来说解不了（4 步，约 2 分钟），见「直播的 H.265」
node tools/live-verify.mjs               # 直播挑档、降档、mpegts 出错时不当场拆的离线验证（deploy、release 都卡着它）
node tools/bridge-verify.mjs             # 签名桥离线验证：重建时在途的请求、Argus 的 403、放行时加了哪些参数、Uifid Not Found 学到自己带 uifid、框里补 globalThis、框里脚本出错、断网页的 ERR_（deploy、release 都卡着它）
zsh tools/deploy.sh --diag               # 诊断日志：「我」里手动传、关掉再开、造一次出事自动传（6 步，1 分钟）；先开 node ../bilibili-tizen/tools/diag-local.mjs
DOUYIN_UPDATE_MANIFEST=… zsh tools/deploy.sh --wakeupdate   # 醒来时换上下好的版本：查到测试版本后用 tizen run 开别的应用一分多钟再开回来，应当重新加载（2 步）
node tools/diag-verify.mjs               # 诊断日志离线验证：去隐私、什么时候传、源码里没包起来的作者名和文案（deploy、release 都卡着它）
node ../bilibili-tizen/tools/diag-logs.mjs --app douyin-tizen   # 读别人电视传上来的（--device 编号 / <id>）
```

收集器断过（哪怕几秒）要重装一次：`log.js` 连撞五次就睡五分钟，正在跑的自测一个字都报不上来。

**自测构建不能留在电视上**：它每次打开都自己换视频、暂停、快进。`deploy.sh` 打完包就把
源码里的 `SELFTEST` 改回 `false`，跑完记得 `zsh tools/deploy.sh` 装回正常构建。自测的判据
全部来自播放头（`currentTime` 在不在走），不看界面 —— 第一版的卡死就是界面一切正常、
播放头停在 2 秒。「卡住」只算「同一条、已出画面、没暂停、播放头不动」，短视频播完自动
换下一条不算（第一版自测把 6 秒长的视频播完读成了失败）。

**上设备要读的几行**：`bridge: 就绪 Nms`（框 + SDK 装好用了多久）、
`feed: 第N次 …ms 回 k 条，新增 …，跳过 …`、
`到画面 Nms（元数据 … 首帧数据 … 可播 …）预热=好了（…）/在途/无`。**动切换路径之前先读它。**

**这台电视只有一个硬件解码器 —— 不要用第二个 `<video>` 预载（2026-09-29 设备实测）。**
第一版是两个元素轮换，备用元素在开播 1.5 秒后 `load()` 下一条。结果每一条都在开播
2–3 秒后冻住：

```
卡住: 12 秒没进展 t=3.4 readyState=1 前方缓冲=21.8s networkState=1
到画面: 54ms 预载=命中（切换时 readyState=4）
卡住: 12 秒没进展 t=2.4 readyState=1 前方缓冲=31.7s networkState=1
```

读法：前方缓冲几十秒说明字节都在，`readyState=1` 说明解码没在出帧；备用元素却解到了
`readyState=4` —— 解码器被它拿走了。冻住的时刻正好落在预载启动之后。切换时 13–54ms 的
「到画面」好看，是拿当前这条的死换的。现在只用一个元素，预热不创建媒体元素。

**切换时画面上不许有 CSS 滤镜（2026-09-29 设备实测）。** 切换到出画面一开始是 3.5–4.4 秒，
其中大头不是网络（预热 512KB 只要 300–500ms），是两层 `filter: blur(40px)`：底层背景和
切换时盖上的封面，每换一次图，这块 GPU 就要重新光栅化一张 2000 像素的模糊图，和解码器抢
时间。在**同一轮自测里轮换做法**（排除网络波动，每种 5–6 个样本）量出来的中位数：

| 做法 | 按下到出画面 |
|---|---|
| 背景 blur + 封面 blur | 3673ms |
| 背景 blur，封面不模糊 | 2584ms |
| 背景 blur，不盖封面 | 2464ms |
| 背景 blur（封面不模糊，下同） | 2575ms |
| **背景用 48×27 小画布拉伸** | **1256ms** |
| 没有背景 | 1233ms |

小画布：封面画进一张 48×27 的 canvas，CSS 拉伸到全屏，缩小本身就是模糊，压暗用 opacity。
效果和滤镜差不多，代价和没有背景一样。清理后的版本 17 次切换中位 1.5 秒，剩下的主要是
元数据 ~0.5 秒 + 解码器出首帧。**跨两轮比较会被网络骗**：第一次注意到变慢是隔了几分钟的
两轮对比，同轮轮换才分得开。

**bdms 有三台镜像，必须全给（2026-09-29）。** 只抄了第一台（`p-pc-weboff.byteimg.com`）的
那一版，17:45 撞上它整台超时（开发机上同样超时），glue 重试两次就放弃，App 起不来 —— 而
半小时前同一个地址两次正常。现在 glue 拿到全部三台（`lf-c-flwb.bytetos.com` 排第一：glue 和
webmssdk 就从它加载，走到这一步它就是活的），glue 20 秒还没装上时我们自己按顺序逐台试，
并在日志里报框里 bdms 相关的资源记录（`bridge: glue 20 秒没装上 bdms，资源记录[…]`）。

**冷启动：8–9 秒 → 2.7 秒（2026-09-29）。** `boot:` 那行从页面加载算起报第一帧、签名桥、
登录态各在第几毫秒，**动启动路径前先读它**。三步：

| 改动 | 第一帧 |
|---|---|
| 原样：等签名桥（串行装三个 SDK）→ 等第一批推荐 → 起播 | 6.9 秒（桥 2.3，推荐 ~2，起播 ~2.5） |
| 三个 SDK 改 `async=false` 并行下载、按序执行 | 桥 2.2 → 2.0 秒，SDK 段 0.6–0.8 秒 |
| 推荐 / 精选把「已取到、还没看」的条目存 localStorage（12 小时），启动先放缓存 | 3.7 秒 —— 但那一条光元数据 2.3 秒 |
| 有缓存时等第一帧出来再起签名桥（最多等 4 秒） | **2.7 秒** |

播放地址不签名，所以缓存里的条目不需要桥就能放。**localStorage 能活过重新安装**（同一个
应用 id，设备实测）。第三行那个「元数据 2.3 秒」是缓存条目和签名桥同时起步、抢这台电视
本来就不快的链路 —— 桥不急（缓存里还有好几条），就让它等。关注流不缓存（跟登录的人有关），
登录 / 退出时 `Feed.clearCache()` 全清。

**长时间连刷不会被拦（2026-09-29，`zsh tools/deploy.sh --soak`）。** 匿名，每 10 秒一条连刷
20 分钟：103 条、0 次失败、出画面中位 1.5 秒；没有一次 `blocked`、桥重建或推荐流失败。
之后登录页挂 6 分钟：**二维码每 66 秒自动换一张**（官网登录页自己换，我们跟着搬；login.js
里「点刷新」的后备一次没用上），结束时二维码仍可见。

## 三种视频流（2026-09-29 从官网抓、在官网页面里用它自己的签名问过）

| 标签 | 接口 | 翻页 | 备注 |
|---|---|---|---|
| 推荐 | `GET /aweme/v1/web/tab/feed/` | `refresh_index` 递增 | count 写 10，实际 2–6 条 |
| 精选 | `POST /aweme/v2/web/module/feed/` | `refresh_index` | `module_id=3003101`，正文空也行，每页 20 条，横屏长片居多 |
| 关注 | `GET /aweme/v1/web/follow/feed/` | `cursor`（应答里给） | 条目在 `data[].aweme` |

**匿名时关注流也有内容**：电视未登录时 `status_code=0`、11 条。所以「关注」要不要出二维码
看的是登录态，不是看关注流空不空。

## 登录（2026-09-29）

**登录接口自己调不动。** `login.douyin.com/passport/web/get_qrcode` 除了 `a_bogus` 还要登录 SDK
自己算的 `sign` / `qs` / `p_*` 和一段服务器下发的 `challenge` 脚本（77KB），不带就回
`4031`「您正在尝试访问的网站存在安全风险……已阻止此次访问」。`sso.douyin.com/get_qrcode`
回 JS 反爬页。这套 SDK 打包在官网主程序里，不是单独的脚本。

**哪些官网页面能被嵌入**（模拟电视实测，看 `DOCHDR` 和 `ERR_BLOCKED_BY_RESPONSE`）：

| 页面 | 能嵌入 | 原因 |
|---|---|---|
| 主站 SPA（`/`、`/jingxuan` …） | 否 | `X-Frame-Options: DENY` + `frame-ancestors` 只放行字节内部域名；第一次是 `__ac` 挑战页（能加载），挑战通过后重载真页面被拦 |
| `sso.douyin.com/login/` | 能加载但没用 | 已弃用：代码无条件跳回主站（`douyin-web-login.*.js`） |
| **`www.douyin.com/login_page?service=…`** | **能** | 没有 XFO；框里官网代码自己调 `get_qrcode` 成功，二维码是 `img[src^="data:image/png"]`（512px） |
| `robots.txt` | 能 | 签名桥用的就是它 |

所以 `login.js` 在一个**屏幕内、完全透明**的框里开 `login_page`（挪到屏幕外的跨域框会被
Chromium 节流），`service` 指向 `robots.txt` —— 确认后官网跳到 service，主站页会被拦而
robots.txt 不会；框落到 robots.txt 就算登录完成。二维码图片搬到我们的界面上放大，状态只读
二维码往上四层的容器（整页正文里本来就有「验证码登录」，拿它匹配「验证」会误报）。框带
`sandbox`（不给 `allow-top-navigation`），挡住官网把整个 App 跳走。设备实测：出码 5–12 秒。

**登录判据换了四次，前三次各错在一侧 —— 每次都只测了一侧就下了结论。**

| 判据 | 匿名 | 登录后 | 结果 |
|---|---|---|---|
| `query/user` 的 `user_uid` 非空 | 电视回 19 位 | 桌面回 16 位 | ✗ 匿名也有（访客 ID） |
| 关注流 `status_code=0` | 电视回 0，还有 11 条 | 0 | ✗ 匿名也是 0 |
| 框里有 `login_time` cookie | 电视没有 | **电视扫码后也没有**（桌面有） | ✗ 登录后没有 |
| **`history/read` 的 `status_code`** | **8**（全新匿名浏览器；`notice/count` 同时回 8「用户未登录」） | **0**（电视扫码后；`notice/count` 也是 0） | ✓ 两侧都实测过 |

`login_time` 那次最贵：用户扫码确认、官网面板显示「正在登录...」、框跳到 robots.txt、cookie 从
13 个变 21 个 —— 登录明明成功了，我们判成「未登录」又换了一张码，在电视上看就是扫了码没反应。
登录后新增的 cookie 是 `passport_assist_user`、`_bd_ticket_crypt_cookie`、`bd_ticket_guard_*`、
`is_dbsc` 等；**同一个网站两台设备的 cookie 集合不一样，别再拿 cookie 名字当登录判据。**
`account:` 那行现在同时报 history/read、notice/count 和 cookie 名字，**这一行别删**。

**二维码页停在哪一步（2026-11-25，诊断日志）**：一台 Tizen 5.5 二十分钟换了七张码也没登上，日志里只有七次「二维码到了」和一串
「整页文字：…」（原文是私人的，上传时成了「…」）—— 分不出是没人扫、扫了没确认、确认后卡在「正在登录」，还是要验证。现在 `login.js`
在页面文字变了时报类别和长度（`类别 已扫码·确认·登录中·过期·验证·风控 / 其他，N 字`；「验证码登录」「获取验证码」先拿掉再判「验证」），
二维码往上四层那块单独一行（带上我们给观众的提示），框换了地址报一行（只到路径）。**不报原文**。

**扫了码之后（2026-12-27，douyin-tizen#2）。** 一台新的 Tizen 10「手机扫完就没了」，电视一条日志也没传：那时扫了码之后卡住的
样子都不当出事，框落到错误页一律当断网重开。翻两次成功的登录（11-26 Tizen 5.5、10-31 Tizen 6.0）：从出码到落到 robots.txt，
**整页文字和二维码那块一个字都没变** —— 官网的「已扫码」状态读文字读不出来。现在 `login.js` 另外看框里的请求：

- **只看不碰**：PerformanceObserver 收框里的 Resource Timing（不挂钩官网的 XHR —— 桌面上挂得上、读得到 `check_qrconnect` 的
  JSON，可字节的安全 SDK 查得出被改过的原生函数，可能反倒招来风控）。官网隔一会儿问一次 `check_qrconnect`（桌面一两秒，参考电视 Tizen 9 上约 9.5 秒），同源，回答长度
  `new` 是 131 字节，换成别的长度连着两次算扫了码（偶尔一次 502 不算；`responseStatus` 不是 200 的长度不看）。
  **桌面 Chrome 加了 `--disable-web-security` 长度一律是 0**（不加是 131）。参考电视（Tizen 9）读得到：日志里「check_qrconnect 回答 131 字节」
  就是读得到，「回答长度读不到」就是读不到 —— 读不到时「已扫码」的提示和「扫了码 2 分钟」那条不会出，别的几条不靠长度。
  码过期那一下回答约 1920 字节（1917 / 1921 / 1929，每次不一样），只出一次，接着官网就换了码，不会被当成扫了码。
- **出码之后框离开了登录页**（又不是 robots.txt）就问登录态：登录页是单页应用，断网时框不会自己跳，会跳的只有确认之后
  官网的跳转。落到错误页马上问，别的页面等 10 秒（也许是跳转半路）。出码之前落到错误页照旧当断网重开。不靠回答长度。
- **官网 30 秒没再问 `check_qrconnect`、框也没跳**：这页停了，再扫也没反应 —— 问登录态，没登上换一张码。过期了的等「刷新」，
  点了 30 秒没新码就重开。电视把 App 挂起过（我们的 0.8 秒一跳隔了 5 秒以上）不算。起初是 15 秒，电视上官网约 9.5 秒才问一次，
  慢一次就会把正在扫的码换掉，放到 30 秒。
- **扫了码 2 分钟还没登上**：问一次登录态，不换码（也许还在手机上确认）。**扫了码之后官网换了一张新码**：传日志。
- **页面上多出来的话**（比二维码出来那一刻整页文字多出来的词）里有验证、短信、风控、失败、取消这类：原话放到电视上，传日志。
  **「确认」旁边的「取消」不算**（12-29）：扫了码之后官网那句「在手机上确认」就带一个「取消」按钮，三台都当卡住传了日志，一台 8 秒后就登上了；现在当作扫了码。真的「已取消」「拒绝」照旧。
  日志、出事原因里只有类别，原话包在 `Diag.priv` 里。
- 框里的二维码没了（连着三次没找到）电视上也收起来、框调暗（和「正在生成」那个空白框分开）；回来了再出。
- 问登录态（app.js 收到 `maybe`）：已经登上了就照登录成功走；没登上传一次日志（「扫码登录卡住：…」，每种一次运行只传一次）。
- 出码之后框里头一回见到的请求各记一行（只到路径，静态文件不记，一页最多 30 行）：扫了码之后官网去了哪儿，日志里看得见。
- `clickRefresh` 不点 script / style（它们也是没有子元素的「叶子」，假页面上就点到了 script）。

验证：`node tools/login-verify.mjs`（假框、假时钟，15 项，改之前的代码 12 项不过）；桌面上 `FAKE_LOGIN=<情形> INCIDENTS=1 node
spike/desktop-harness/app-emu.mjs`（假的官网登录页，ok / stall / quiet / risk / away / fast / expire / dead，`FAKE_NOSIZE=1`
装作读不到长度），每种都照上面走了；对着真官网（Tizen 10 的 UA）挂 4 分钟：官网自己换了 4 张码（每 61–62 秒），没有一条
「卡住了」、没当成扫了码、没重开。参考电视（Tizen 9，`--qr`）挂了 4 分钟：长度读得到（131），66 秒问 7 次，官网每 66 秒自己换码，
同样一条「卡住了」也没有。

> **别在用户自己登录着的浏览器里密集调接口做实验。** 2026-09-29 晚上在用户的 Chrome 里
> 连着问了十几个接口（部分不带官网会带的签名头），那个会话被推进了滑块验证码，之后
> history/read 等接口在那里一律回「用户未登录」—— 既打扰了用户，又污染了测量。对照实验
> 放在 `spike/desktop-harness` 的全新匿名环境（`HOSTED=douyin`）或电视上做。

昵称没拿到：`user/profile/self` 在登录态桌面上也回 `status_code=8`，passport 的 `account/info`
回 error —— 都要额外的签名头，暂不追。「我」页只写「已登录」。

退出登录：框里请求 `/passport/web/logout/`，再 `tizen.websetting.removeAllCookies`（要
`websetting` 权限，已加），再重建签名桥。**没在设备上测过。**

**widget 的默认 CSP 不许 `data:` 图片（2026-09-29 设备实测）。** 登录页的二维码是
`data:image/png`，在官网框里好好的，搬到我们界面上是个破图标 —— 而自测判「出二维码」PASS，
因为它只看了 src 和可见性。`securitypolicyviolation` 报出的默认策略原文：
`default-src *; script-src 'self'; style-src 'self'; object-src 'none';` —— 图片落在
`default-src *`，而 `*` 不含 `data:`。`config.xml` 里用 `<tizen:content-security-policy>` 照抄
默认、只给 `img-src` 加 `data:`，设备上生效（二维码 512×512 解码成功）。
- `log.js` 现在把每一次 CSP 拦截都报成 `csp:` 一行 —— 这类拦截不抛异常，只有这一行说得出来。
- 自测判二维码要 `naturalWidth > 0`。**判据要落在观众看得见的结果上，不是落在代码做了什么上。**
- `zsh tools/deploy.sh --qr`：启动后直接去「我」、只测二维码，30 秒出结果。

**切换时画面闪、封面跳（2026-09-29 用户反馈，同晚修掉）。** 三个来源，「封面」那行日志
（`图 Nms 到，比例 封面 / 接口给的视频 / 实际解码`）量出了其中两个：
- **封面几乎全是 4:3**（20 次切换里 19 次比例 1.33），视频却是 16:9 或 9:16。旧版封面层按封面
  自己的比例 contain 摆放，于是每次都是先一张 1440×1080 的封面、视频出来再跳成全屏或窄竖条。
  现在封面按**接口给的视频宽高**算出视频将占的区域、cover 裁切进去 —— 接口宽高和实际解码
  宽高 20 次全对得上，可以提前信它。
- **封面图一半要 170–420ms 才到**，旧版封面层是黑底，这段就是一块黑屏。现在透明底、图到了才显示。
- 背景画布每次先 `fillRect` 黑再等新图 —— 现在不刷黑，新图到了直接覆盖。
视频元素在切换期间 `visibility: hidden`，出画面再亮，不露上一条残留的最后一帧。出画面速度没受影响
（连刷十条中位 1.4 秒）。**竖屏视频的封面是把 4:3 图的中间裁成竖条**，出画面前那一秒看着偏窄，
`origin_cover` / `dynamic_cover` 的比例还没查过，也许有更合适的那张。

**切换时先停在一张图上、抖一下才开始播（同晚第二轮）。** 两处：
- **封面换成 `origin_cover`**：按比例挑和视频最接近的那张 —— `cover` 常是 720×720 或 4:3，
  `origin_cover` 在 21 次切换里每一次都和视频同比例（1.78 / 0.56 / 1.33 各自对上），接近首帧。
  缓存里的旧条目没有它，放完就换过来。
- **撤封面等播放头真的走起来**：`playing` 之后播放头要再过 105–430ms（中位 ~180ms）才前进
  0.1 秒 —— 这一两百毫秒画面是卡着的，旧版在 `playing` 就撤封面，正好把这段卡顿露出来。
  现在在 `timeupdate` 里等 `currentTime` 比 playing 时多 0.1 秒再撤（兜底 0.8 秒），「封面」
  那行报「比 playing 晚 Nms」。
- **`requestVideoFrameCallback` 在这台电视上从不回调**（21 次全是 1 秒兜底）：视频走硬件视频层，
  不经过网页的合成器。别再拿它判断首帧。
- 挡上一条残帧不再靠把 `<video>` 设 `visibility:hidden` 再亮起来（那一藏一亮本身可疑），改为
  切换期间把背景画布提到视频上面（`#bgc.over`）。

**竖屏两侧纯黑、进度条只在暂停时出来（2026-09-29 用户要求）。** 封面拉伸出来的模糊彩色背景
抢注意力，去掉了；切换时挡上一条残帧的那层换成纯黑的 `#mask`。

**像抖音 App 那样提前缓存接下来几条：能做的部分做了，做不到的部分量过了。** 手机上丝滑靠的是
后台已经解码好的下一条（多个解码器）；这台电视只有一个，第二个媒体元素会冻住正在放的那条
（见上面）。能做的是把字节提前拿到。同一轮自测里轮换两种预热比较（按下到出画面）：

| 预热 | 次数 | 中位 | 其中元数据 |
|---|---|---|---|
| 无 | 6 | 1623ms | 834ms |
| 开头 512KB（XHR range，焐热 CDN + 拿到最终地址） | 8 | **1234ms** | 659ms |
| 整段下进内存、放 `blob:` 地址 | 2 | 1082ms | 472ms |
| 整段，但超过 30MB 放弃 | 6 | 1508ms | 779ms |

整段只再快一两百毫秒，而且推荐里的视频多是 32–216MB，多数用不上 —— **剩下的 ~1 秒是解码器
冷启动出首帧，字节提前到得再早也省不掉。** 默认用「开头 512KB」，改成预热**接下来两条**（第二条
晚 2 秒发），连着快速下划时第二条也是热的。`blob` 模式的代码留着（`PRELOAD_MODE`），CSP 为它加了
`media-src * blob:` —— `*` 不含 `blob:`，和 `data:` 图片是同一个坑。

**又一次按锚点删块带走了函数（同晚）。** 删旧背景画布时「从那段注释开头删到 show()」，而上一轮
留下的旧注释在 `render()`/`fitBox()` 上面 —— 两个函数一起没了。`node --check` 全过，电视上第一条
视频永远不出画面、没有任何报错：异常在推荐流的 Promise 回调里抛出，`window.onerror` 接不到。
两处补上：`tools/lint.mjs`（抄自 bilibili，抓「调用了不存在的东西」，`deploy.sh` 卡发布）；
`log.js` 监听 `unhandledrejection`。**自测启动失败时会把播放器状态整个报上来**，这次就是靠
`"id":"","sinceSwitch":巨大` 一眼看出「播放器根本没被调用」。

**每个 `play()` 都要接住它的 Promise（`lint.mjs` 卡着，2026-10-23）。** 暂停键那个 `play()` 没接：快进到没缓冲的地方（`readyState=1`、
在 seek）时 `play()` 要等数据才落定，这时再按暂停、离开视频页或换下一条，它就被 `pause()` 打断成 `AbortError`，没人接就是「未处理的
Promise 异常」、当出事上传 —— 一台电视一上午传了三次，画面其实一秒后就接着走了。**有数据时打断不了**：这台电视上暂停着 `play()` 紧跟
`pause()`，`play()` 照样成功，第一版自测就是这么测的，对照答「成功」，那一步什么都证明不了。现在自测先跳到缓冲外面再连按两下，同一刻在元素上
`play()` 紧跟 `pause()` 做对照，对照得是 `AbortError` 才算数。

> 统计日志时别用 BSD grep 的 `[^（ ]*` 这类带中文的字符类 —— 它把所有行都算成了「预热=无」，
> 差点又当成一个 bug 去修。用 python 的 re。

**上滑动画（2026-09-29 用户要求）。** 下键 / 播完自动下一条：新封面从底部滑上来；上键：从顶部滑下来；
切标签和启动不动。0.25 秒，只用 `transform`（合成层上做），`app.js` 的 `slideIn()`。它不让视频更快
出来，是把解码器冷启动那一秒藏在动画里。旧画面不跟着滑走 —— 那得把新视频的加载推迟 0.25 秒。
加上之后出画面没变慢：预热过的中位 1263ms（加之前 1234ms），22 次切换全部中位 1316ms。

**往上推的动画，三条路（2026-09-29 同晚）。** 用户要的是旧画面往上走、新画面从下面跟上来。

| 做法 | 结果 |
|---|---|
| 只让新封面滑进来，旧画面先被黑幕盖掉 | 看着是整屏先闪黑一下 |
| 按键时 `drawImage` 旧视频当前帧到画布，让截图滑走 | **截到的全是黑的**：13 次可读的截图中心亮度全 0 —— 视频走硬件视频层，画布拿不到帧。读像素本身还要 CORS：跳转接口那一跳 302 不带 ACAO（CDN 那一跳带 `*`），而且画布画过一次跨域内容就永久不可读，量亮度得每次新建小画布 |
| **`PUSH_MODE="video"`：`<video>` 自己 transform 滑走，250ms 后再换源** | 真的推；但移动过视频元素之后起播慢 0.3–0.4 秒（从换源算 1566–1654ms，平时 1160–1260），`will-change` 去掉也一样。按键到出画面 **2.2 秒** |
| `PUSH_MODE="cover"`：旧视频原地继续播，新封面从下面盖上来，250ms 后换源 | 不是推，是「盖上来」；起播不受影响（从换源算 1208ms），按键到出画面 **1.6 秒** |

不加动画是 1.4 秒。先装了 `video` 给用户看，看过嫌太慢，**默认改为 `cover`**。
`video` 模式的代码留着；硬件视频层跟着 transform 移动顺不顺，没有得到答案。

## 切换慢在哪、MSE 常驻管线（2026-09-30 设备实测）

**换 `src` 这条路已经贴着底了。** 09-29 晚 cover 模式、预热过的 34 次切换（中位）：按键 → 换源 250ms（动画）
→ 元数据 528ms（359–1063，网络 + 建播放器）→ 首帧数据 +670ms（568–758，很稳，解码器冷启动）→ playing 后
播放头再走 185ms。按键到画面动起来 ~1.6 秒，观众看到的是 ~1.4 秒不动的封面。整段放 `blob:`（一个字节不走
网络）也要 1082ms（2 个样本）—— 预热再多字节最多再省一两百毫秒。长视频的 moov 很大（26 分钟那条 1.27MB，
开头 512KB 的预热连元数据都盖不住），日志里 15 分钟以上的视频元数据中位 715ms、30 秒以下 538ms。

**MSE 常驻管线：切换 = 一次 seek，226ms（`zsh tools/deploy.sh --mse`，`js/msespike.js`）。** 整个会话一个
`<video>` + 一个 MediaSource，第 k 条 append 进从 k×1000 秒开始的时间槽（mp4box.js 把渐进式 MP4 的开头
—— moov + 之后 3MB —— 转成 fMP4 分段），切换只做 `currentTime = 槽起点`。同一轮、同一个元素上：

| | 中位 | 样本 |
|---|---|---|
| 换 `src`（app 现在的做法，CDN 最终地址、边缘是热的） | 1180ms | 8 次，1081–1488 |
| MSE 冷启动（第一条：建 MediaSource + append + 首帧） | 773ms / 1432ms | 两轮各 1 次；第二轮 append 用了 1190ms，正撞上签名桥起步 |
| **seek 到预先 append 好的槽** | **226ms / 251ms** | 两轮 14 + 12 次，184–274，**没有一次失败、丢帧 0** |
| 其中横↔竖 / 同方向 / 同一条回开头 | 238 / 211 / 226ms | 第一轮 |
| 播放中往别的槽 append 3 条 | 每条 50–142ms，**播放头最长停顿 0ms** | 两轮 |

（「动起来」= 播放头比起点多走 0.1 秒，和 app 撤封面同一个判据，所以其中 ~100ms 是正常播放。）
- 往 SourceBuffer 里 append 的字节不碰解码器 —— 和「第二个 `<video>` 预载把正在放的冻住」不是一回事。
- 横竖屏、不同分辨率（1920x1080 / 1440x1080 / 1080x1920）、不同 H.264 level（`avc1.640028` / `640032`）混在
  一个 SourceBuffer 里都能放，seek 不因此变慢。
- **`videoWidth/Height` 永远停在第 0 条的尺寸，一次 `resize` 事件都没有**（两轮 26 次全是）。元素按它 contain 摆放，
  换了比例的视频画面比例会不对。修正（用户 09-30 看过，横竖交替刷比例是对的）：每次 seek 前把元素的框直接摆成这一条该占的区域（`fitBox`）、
  `object-fit: fill` —— 同一轮交替量过，修正 251ms / 不修正 249ms，改框不拖慢 seek。
- 音频全是 HE-AAC v2（`mp4a.40.29`，44.1kHz），`isTypeSupported` 为 true、append 不报错、`buffered` 里音视频交集
  正常。**有声音**（用户 09-30 在 MSE 播放器上听过）。
- mp4box.js 在电视上转一条（moov 0.1–0.9MB + 3MB）要 160–800ms，只能放在预热里做。
- **mp4box.js 的 dist 在顶层声明了 `var Log`**，直接 `<script>` 装进来会覆盖我们的 `Log`。`js/vendor/mp4box.js`
  外面包了一层函数，只往全局放 `MP4Box`。

**换 `src` 这条路上的两个小改动（2026-09-30，`zsh tools/deploy.sh --ab`：同一轮连刷 50 条、两种做法轮换）。**

| 改动 | 结果 | 处理 |
|---|---|---|
| **按键就换源**（`PUSH_MODE="early"`：旧视频停在最后一帧，一整屏黑底 + 封面滑上来，动画和起播重叠） | 按键→撤封面 early **1429** / cover 1750ms，换源→playing 1246 / 1261（动画没拖慢起播）；另一轮 1522 / 1539 | **默认改为 early** |
| 预热补取到 moov 末尾 + 512KB（`MOOV_TOPUP`） | 元数据中位 补取 627 / 不补 613ms，按 moov 大小、切换方式分开看方向来回翻 | 噪声，**默认关**，代码留着 |

- 第一轮 `--ab` 两个实验锁在了一起：moov 分组按预热次数轮换，而每次切换正好发一次新预热 —— cover 全是补取、
  early 全是不补，读出来的「补取让元数据快 180ms」是假的。现在按视频 id 奇偶分组。**同一轮里轮换两个实验时，
  先确认两个分组变量互相独立。**
- early 模式下旧视频停住的那 250ms 画面上是什么（最后一帧还是黑），日志看不出来，要人眼确认。

## MSE 做成播放器（2026-09-30 起默认，`js/mse.js`）

`player.js` 默认走 MSE：整个会话一个 MediaSource，第 k 条视频放进从 k×20000 秒开始的槽（6 个槽按最近使用
循环复用）。预热 = 取开头（先 1MB 找 moov，再补到 moov 后 1.5MB）、mp4box 转 fMP4、append 进槽；切换 =
seek 到槽起点；正在放的那条边放边续取（保持前方 30 秒）；切走的那条只留开头 8 秒。放不了的那一条（非
avc1/mp4a、缺轨、moov 不在开头、比槽长）换 src；管线一次会话坏 3 次，整场改走 src。换 src 时按键到出画面
1.2–1.6 秒，MSE 下切到预热好的槽 0.2–0.5 秒（自测每 200ms 看一次，数字偏粗）。

**MediaSource 没打开就换一个新的重开（2026-11-25，诊断日志）。** 一台 Tizen 9 启动后第一条「MediaSource 5 秒没打开」，之后每一条都在
一秒内报同样的错，「按下键重试」也是，直到重开应用：`open()` 把那个失败的 Promise 缓存着，只有 `detach` 才清。现在超时就作废（下一次
`prepare` 新建一个 MediaSource、重设 src）。**为什么没打开还不知道**：超时那行（`mse: MediaSource 第 N 次 5 秒没打开：页面 visible/hidden、
MediaSource 状态、元素 readyState / networkState / error、src 还是不是它、页面开了几秒`）和晚到的 sourceopen（`打开用了 Nms（已经当失败了）`）
留给下一份日志判。
**MSE 取数据 HTTP 失败那行带上是谁回的**：`HTTP 503（www.douyin.com 跳转接口没跳走 text/html 1234B）` / `HTTP 404（某台 CDN 主机 …）`。
一台新装的 Tizen 8 每条视频一秒内 503 / 404（2026-11-24），原来那行只有状态码，分不出是跳转接口自己回的还是 CDN。

**几条的数据交错着 append，回到某一条要把它最后一个 GOP 重放一遍。** 第一版自测「连按三下」挂了：第三条
放到 3.35 秒停住 4.4 秒，前方缓冲 0，队列里还积着 30 段、已经取了 36MB。
- 原因：两条之间时间戳一跳，SourceBuffer 按规范当成不连续，丢帧丢到下一个关键帧为止。mp4box 0.5.4
  **没实现 `rapAlignement`**（参数收了不用），每 30 个样本切一段，多半从 GOP 中间开始。预热分两次取，两次之间
  插进了别的条目的数据，第二次开头那几秒的帧全丢了 —— 槽里留下一个缺口，正好在第一块的末尾。探测
  （msespike）里每条是一次整批塞进去的，从没交错过，所以没暴露。
- 修法（`pump` 里的 replay）：换到另一条的数据时，要是这一段不从关键帧开始，先重放这条最后一个 GOP 里已经
  append 过的段。重放开头的帧照样被丢到关键帧为止，但那些本来就在缓冲里；从关键帧起的帧和已有的重叠、
  替换成一样的。修好后一轮 17 步里重放 1 次 0.7MB，各槽缓冲都是连续的一段。
- **重放不能盖住播放头**（2026-12-30，诊断日志 JA8M-NTQC，俄罗斯 Tizen 6.0）：预热 1.5MB 常常不到一个 GOP（6–7 秒），切过去续取时要从
  第一个关键帧重放，正好盖住正在放的那几秒。这台的解码器就停了：t≈1 秒、readyState=1、前方缓冲十几秒、不会自己好，观众只能切走。
  第一个 GOP 没取完的 60 次切换停了 15 次，取完的 81 次停了 1 次；别的电视几乎没有。现在：备好之后接着取到第二个关键帧（`extend`，
  moov 之后最多 5MB；只有一个关键帧的短片取整条），「备好」不等它；切走留的开头也至少到第二个关键帧（`headOf`），整条还在槽里的切回来不重取。
  还是停住（有缓冲、readyState<3、不在 seek）：1.5 秒原地 seek，4 秒跳到下一个关键帧（`nudge`，日志「解码器停住了，第 N 次重接」）。
  **seek 在那台电视上救不救得回来还不知道**，看它更新后的日志。自测 `--stuck`（停住是装的）；`HEAD_GOP` 改成负数再跑就能看到「盖住播放头」。
- 切走的那条马上停续取、作废队列里还没 append 的段（`gen`），少交错一次。
- 保险：播放头停在一段缓冲的末尾、同一个槽 10 秒内还有下一段，就跳过去并报「跳过缺口」。修好之后没触发过
  —— **真出现了说明还有别的缺口来源，别当正常。**
- 「备好」和停顿那几行都报「槽里」的缓冲段（相对这条的时间），缺口一眼看得出来。

**切过去的那一条被挤出槽、或者看着上一个住户的缓冲当成自己的（2026-12-01，诊断日志）。** 一台沙特的 Tizen 9 连按三下下键，
切过去的那条「备好 槽1 … 槽里 0.0–8.0」，可那 8 秒是上一条留下的开头（`KEEP_HEAD`），窗口里一次「段 video 槽1」都没有；
seek 过去之后旧数据删掉，槽里空了（t=0.02 前方缓冲 0，readyState=1 一直 seeking），一秒半后关了应用。两处：
- `drop(e, forE)`：腾槽时删旧数据那两条 remove 算进新住户的 pending，**旧的真删掉了才算「备好」**。原来不算，删旧的排在别的条目的 append 后面还没轮到，
  新的这条一段都没 append（现取、第一块凑不满一段）也报了「备好」。另外 `show()` 见槽里有缓冲、这一条却一段都没 append 过（`e.appends`），
  当没有、续取：`切过去的这一条还没 append 过，槽N里的缓冲（…）是别的条目留下的，重新取`。
- `takeSlot` 不挤正在切过去的那一条（`showing`）：`show()` 等它备好的那一两秒里 `cur` 还是上一条，它要是最久没用的，别的条目一来就把它挤掉。
  等的时候还是被挤掉了（`prepare` 见 `dead`）就重取一次：`切过去的这一条等的时候被挤出了槽，重新取一次`。
  那台到底是哪一种，日志说不清；两种都不该发生。电视上 `--selftest` 跑了三轮：第一轮一步没过（精选里下一条 21 秒没出画面，那条从预热起一行日志都没有，
  像是那次下载慢），后两轮全过（36 步）；补了「没备好就不再护着它」之后又一轮全过。

**一条放不了只算一次（2026-12-09，诊断日志）。** zzxgjkhv、pttr6mbm：看门狗的「卡住」和 MSE 的「15 秒没收到新字节」同一秒都报给 app，
数成「连续第 1、2 条」、排两个「出错跳过」，下一条一次都没试就跳过了（直播是「卡住」+ mpegts NetworkError，11-29 7dv3jmak）。现在 player.js 的
`fail()` 一次 play（一个 `gen`）只交一次，后来的那次记一行「同一条又报了一次放不了…，不再算」，看门狗在这一条报过之后不再响；app.js 的 800ms
「出错跳过」只在那时还停在放不了的这一条上才跳（观众自己按了键就不替他跳）。桌面测试台把视频请求全吊住：每条只算一次、只跳一次。

**离开的时间不算等（2027-01-01，1.4.23，诊断日志）。** 切到别的应用时电视把这一页整个停住：计时器不跳、请求不走，回来时墙上的钟已经过去几分钟。
g8ekhyex（Tizen 5.5）：刚打开、第一条还没出画面就离开 60 秒，回来时开头早转好了，看门狗却说「切过来 60 秒还没出画面」，当「太慢」跳过；5tfzmz2r（Tizen 9）
离开 160 秒也跳过了（那次网络本来也不好），看门狗还比 visibilitychange 早跑一秒，在途的请求当场「120 秒没回完」。现在 `mse.js` 的 `away()` 累计离开了
多久：藏起来的那段，加上没藏起来、两次之间却隔了 3 秒以上的那段；每次问都先结一次账，所以回来时谁先跑都对。用它的地方：
- 看门狗的 12 秒、60 秒（player.js）、「卡住了 / 卡了 N ms」和重接（mse.js 的心跳）都减掉它；
- 取开头（`getHead`）时离开过、请求断了 → 重新取，最多三次（刚回来网络可能还没通）：`mse: 取开头时页面离开了 N 秒，请求断了（…），第 n 次重新取`；
  续取断了不算进「连续三次就放弃」。没离开过的失败照旧当场算放不了；
- 「到画面」那行带「其中离开了 N 秒」—— 以前 61231ms 那种数字看着像网慢。
验证：`node tools/away-verify.mjs`（真的 feed / mse / player，假时钟；改之前的代码 8 项里 7 项不过）、`zsh tools/deploy.sh --away`（电视上真的切走再切回来）。

**离开视频页时还没备好的那一条，备好后会在「我」后面放起来（2026-12-09，诊断日志）。** w6ym9qts：从直播往右连按，路过推荐停在「我」，
推荐那条要现取（直播拆了点播管线），4 秒后备好、`Mse.show` 照样 seek、`play()` —— 视频带着声音在扫码页后面放。`Player.stop()` 在 MSE 下只暂停、
只加自己的 `gen`，管不到 `Mse.show` 的 `showGen`。现在 stop 调 `Mse.cancelShow()`（作废等着的 show，槽里的数据和 `cur` 不动，回到同一条照旧
不 seek 接着放）；兜底：`item` 是空的时候元素 `playing` 了就暂停、记一行「离开视频页后元素自己放起来了」。桌面上改之前复现（离开后播放头
3.5 → 11.5 秒），改之后一直停着；`--selftest` 加了一步「路过推荐停在「我」，视频没在后面放起来」（直播 → 右四下，隔 300ms）。

**跳转对齐到关键帧：中位 966ms → 258ms**（`zsh tools/deploy.sh --seek`，同一轮 ±120 秒跳转，每两次轮换开 / 关，
各 16 次）。不对齐时，用时跟「目标离前一个关键帧多远」一起涨：0.1 秒→258ms，1.3→1098，2.7→1283，6.6→1488 ——
解码器要从关键帧一路解到目标。**抖音的关键帧间隔 6.4–7 秒**。
- 快进 / 快退对齐到最近的关键帧，±10 秒实际落在 ±6.5–13.5 秒。
- 「从中间接着放」（切回标签）**不对齐**：退到前一个关键帧最多退 7 秒，5.2 秒处离开的回来成了从头放（自测
  抓到的）。位置要对，多花 ~1 秒解码。
- 去「我」、登录页、空页时 `Player.stop()` 只暂停、不拆管线（那几页是不透明的整屏面板，盖得住停着的画面），还在等备好的那一条作废（见上「离开视频页时…」）；
  回到同一条、位置对得上就不 seek，直接接着放。拆管线的那一版，从「我」回来要 ~2.5 秒（冷启动 + 从中间 seek），
  现在 201ms；同一轮自测里进「关注」4.1 → 2.9 秒、进「精选」1.8–2.2 → 0.9 秒（各一个样本）。18 步全过。

**排除掉的：「seek 进行中不停地 append 拖慢了 seek」。** 冷启动从中间接着放时，目标后面 0.5 秒内就有 22 秒缓冲，
seek 却又拖了 2 秒，那段时间 append 了 77 段 —— 看着像。做了节流（seek 没完成时只续取 3 秒），同一轮轮换 12 对 12：
中位 1183 / 1223ms，没区别，删了。再给每次 append 计时：慢的那几次跳转，目标早就在缓冲里、期间一次 append 都
没有，照样 1.2–1.5 秒。**先弄清慢的那段时间里到底在发生什么，再动手改** —— 这次就是后一个实验才对上真正的变量。

**MSE 下的切换动画（2026-09-30：early 模式按下键那一刻，画面先冻在最后一帧、再黑一下，新视频才推上来盖住）。**
`zsh tools/deploy.sh --ab`，同一轮逐条轮换，各 15 次，按键→画面动起来（撤封面）中位：

| 做法 | 按键→动起来 | 屏幕上 |
|---|---|---|
| early：按键就 seek，整页（黑底 + 封面）滑上来 | 486 → 336ms | seek 一开始硬件视频层就冻在最后一帧、再黑，整页还没盖满 —— 看到的冻帧、黑屏就是这个 |
| video：`<video>` 自己往上滑走，新的一页贴着推上来，推完才 seek | **1661ms** | **移动过 `<video>` 之后 seek 慢 ~1.1 秒、起播后还卡 ~1 秒**（换 src 时代慢 0.3–0.4 秒，MSE 下更重）。**别动 `<video>` 的位置** |
| **cover（默认）**：旧视频原地接着播，整页盖上来，盖到 ~99%（200ms）才 seek | 805 → **506ms** | 没有冻结、没有黑屏 |

箭头后面是同一天的两处改动，两种做法都受益：
- **撤封面改成每 20ms 看一次播放头、走过 0.04 秒就撤**：只靠 `timeupdate` 的话它 ~250ms 才来一次，「比 playing 晚」
  ~250ms → 40–60ms。
- **cover 模式不再把黑幕提到视频上面**（整页黑底已经盖满）：seek→playing ~309 → ~224ms，和 early 一样了。**这是跨两轮
  的比较**（同一轮对照组 early 两轮都是 ~230ms，比较稳，但那一轮同时改了撤封面的判法），不是同轮对照 ——
  「黑幕盖住视频拖慢 seek」只是推测。
- 封面图在预热时下好、`decode()`、Image 对象留住（`coverPre`），推的时候同步贴上 —— 之前只 `new Image()` 了一下没留住，
  渲染时还要再等 60–230ms，推的前半段是个黑框。现在 30/30 当场就有。

**横竖切换时画面抖一下：盖在视频上的层不许完全不透明**（2026-09-30，用户确认修好）。MSE 下每换一条都要把
`<video>` 的框摆成这一条的比例（`videoWidth/Height` 停在第一条）。撤封面提前到 playing 后 ~40ms 之后，用户看到横竖
切换时新视频先按上一条的框画一下：竖屏的拉满全屏、横屏的挤成竖条，再弹回来。
- 先把改框从 `seeked` 提前到 seek 发出的同一刻（撤封面前 250–430ms 就改好了，「封面」那行报「改框→撤封面」）——
  用户看还是抖。
- 再把 `#cover`、`#mask` 设成 `opacity: 0.99` —— 不抖了。解释（没有直接观测过）：硬件视频层的位置尺寸是合成器画
  视频那一层时送给播放器的；被完全不透明的层盖住，合成器按遮挡跳过这一层，新框一直没送，撤封面那一刻才送、
  播放器再异步应用。0.99 不算遮挡，底下透出的 1% 看不出来。
- **以后往视频上面盖东西，都别用完全不透明的层**，不然盖着的时候改的框、位置都不生效。

**用户 09-30 看过、听过**：cover 模式明显好了；有声音（HE-AAC v2 经 MSE）；横竖屏交替刷比例对
（`videoWidth/Height` 停在第一条，框由 `place()` 按这一条的尺寸摆、`object-fit: fill`）。

## 作者主页（2026-09-30 用户要求，设备自测 25 步全过）

暂停时下键选中右边那一列的头像（套一圈红，左边一句提示），确认 → 作者主页：头像、昵称、关注 / 粉丝 / 获赞 / 作品数、签名，
下面是作品网格（置顶的排最前）。网格里上下左右选、确认从这一条开始放，放着的时候上下键在 TA 的作品里刷，顶上那行
换成「@谁 的作品 · 返回键回到 TA 的主页」，左右键不切标签。返回键一层层退：取消选中 → 回网格（焦点在刚才放的那条，
再点它接着放）→ 回原来的标签、原来那一条接着放（进来时记了续播点，管线只是暂停着，出画面 ~0.2 秒）。
TA 的最后一个作品自己放完就停住（不停的话 MSE 播放头停在槽尾，12 秒后看门狗当卡住）。

| 接口 | 参数 | 匿名 | 登录（电视） |
|---|---|---|---|
| `GET /aweme/v1/web/user/profile/other/` | `sec_user_id` | 0，资料齐全 | 0 |
| `GET /aweme/v1/web/aweme/post/` | `sec_user_id`、`max_cursor`（上一页最后一条发布时间 ×1000） | **只给第一页**（18–21 条） | **能翻页**（35 个作品全拿到；另一位 18 → 54） |

`sec_uid` 在推荐 / 精选 / 关注条目的 `author` 里就有。
- **匿名第二页只回 `{"status_code":0}`**（没有 `aweme_list`、没有 `has_more`）：`need_time_list`、`from_user_page`、
  自己拿最后一条 `create_time` 当游标……五种参数都一样（测试台 `MODE=author`）。界面上底下写「没登录只能看到前 N 个作品」。
- **作品列表要 `uifid`，推荐流和作者资料不查。** 缺了回 403 `Blocked by ArgusSecurityPlugin Uifid Not Found`。SDK 从
  `UIFID_TEMP` 这个 cookie 取，而它是**服务器在推荐流应答里 Set-Cookie 种的**（一年有效、没写 SameSite）。电视上存得下
  （设备上框里看得见它）；桌面测试台顶层是 localhost、框里的请求算跨站，Chrome 按 Lax 不存 —— `app-emu.mjs` 照电视的
  样子手动补进 jar。`bridge.js` 的 HTTP 错误现在带正文开头，这种 403 一眼能看出原因。
  **「电视上存得下」不等于电视上能用（2026-10-28）**：一台 Tizen 5.0（别人自己改的源码构建，没登录）作者主页、选集次次 403
  `Uifid Not Found`，而 `account:` 那行列出的 cookie 里 **UIFID_TEMP 就在**。剩下两种分不开：签名 SDK 在这个引擎上没往请求里加
  `uifid`，还是加了、服务器不认匿名的这类客户端。手上也没有一份「没登录的真电视拿到过作品列表」的日志（参考机成功那次是登录着的）。
  现在被 Argus 拦下时记一行 `被 Argus 拦下（…）：加上的参数[a_bogus,msToken,…] UIFID_TEMP 在，和 uifid 一样/不一样`（只说是不是，
  不报值），下一份这样的日志就分得开。Argus 的 403 每次都一样，**不计入「连续 3 次失败就重建签名桥」**（那台电视上它把桥重建了一遍
  又一遍）；屏幕上说「抖音的安全检查没放行」，不放原文。
  **那一行答了一半（2026-11-18/19，1.4.9 的诊断日志）**：两台没登录的 Tizen 5.5（Chromium 69）作者主页次次 403 `Uifid Not Found`，
  `加上的参数[verifyFp,fp,a_bogus]` / `[verifyFp,fp,msToken,a_bogus]`、`UIFID_TEMP 在` —— **签名 SDK 在这个引擎上没往请求里加 `uifid`**，
  cookie 是在的。同一段时间一台没登录的 Tizen 6.0（Chromium 76）作品列表拿到了 18 条；参考机（Tizen 9）09-29 的探测里第二次请求就加上了
  `uifid`。6.0 那次加没加、加了什么不知道 —— 所以现在**放行了也报一次**：`bridge: 放行了（aweme/post/）：加上的参数[…] UIFID_TEMP 在 …`
  （作品列表、选集、推荐流，每个接口每次运行一次，不报值；`bridge-verify` 卡着）。下一份 5.5 / 6.0 的日志放在一起比，才知道 SDK 是看引擎版本、
  还是看别的条件决定加不加 uifid。**没修**：自己往请求里补 uifid 是猜（签名之后再改参数会怎样，没测过）。
  **测过了（2026-12-13，1.4.16，桌面测试台对着真服务器，`spike/desktop-harness/uifid-probe.mjs`）**：12-06 一台没登录的 Tizen 6.5 放行了，
  SDK 加的是 `[verifyFp,fp,a_bogus,uifid]`；5.5 上偶尔加了也是加在最前面（`[uifid,msToken,a_bogus,…]`），被拦成 `Signature Not Found`。
  桌面上看全参数：SDK 最后一层在 a_bogus 后面接 **`uifid,timestamp,x-secsdk-web-signature`**，这个签名连 uifid 一起签。所以「在 SDK 底下把 uifid
  补到 a_bogus 后面」**不行**：底下补 → `Signature Not Found`；SDK 自己加的拿掉、原样放回同一处 → `Sign Invalid`；挪到最前 → `Sign Invalid`。
  装成 5.5（把框里的 `document.cookie` 换成看不见 `UIFID_TEMP` 的）：SDK 不加 uifid、**也不加 timestamp 和那个签名**，`Uifid Not Found` —— 和 5.5 的日志
  一个样子。这时由我们**在签名之前**把 `uifid=UIFID_TEMP` 放进参数：SDK 照样接上 timestamp 和签名，**放行（18–21 条）**；照常的环境里先带上也放行、
  SDK 不重复加。**修法**（`bridge.js` 的 `wantUifid`）：作品列表、选集被拦成 `Uifid Not Found`、框里有 `UIFID_TEMP` 时，学到「这台电视要自己带」
  （`dy.uifidpre`，30 天），当场带上再发一次、只一次；之后都带，别的接口不带。日志 `bridge: 签名 SDK 在这个引擎上不加 uifid、UIFID_TEMP 在框里：…`，
  被拦 / 放行那行带「uifid 是自己带的（签名前）」。`bridge-verify` 加了这几条；`--uifid` 在参考机上装成 5.5 走一遍（桌面 2 步全过）。
  **5.5 上够不够不知道**：5.5 上 SDK 偶尔自己加了 uifid 照样 `Signature Not Found`，说明那一层签名在 5.5 上可能也起不来；下一份 5.5 的日志看
  「自己带的」那行是放行还是 `Signature Not Found`。
  **不够；真正的原因是框里没有 `globalThis`（2026-12-20）**。avvvfaky（突尼斯那台 Tizen 5.5，12-19）：学到了、带上 uifid 重发，
  `被 Argus 拦下（aweme/post/）：加上的参数[uifid,verifyFp,fp,msToken,a_bogus] …，uifid 是自己带的（签名前）` → `Signature Not Found`。
  读 secsdk 的源码（`runtime_bundler_34_v2.js`，`@byted/secsdk-strategy v1.0.42`，四个 UMD 模块拼成，按 ES5 解析得了）：第 3 个模块顶层一句字节码 VM 的调用，
  实参对象里直接写着 `2:globalThis`（别的项都用 getter / `typeof` 护着）。**Chrome 71 才有 `globalThis`**，5.5 是 Chromium 69、5.0 是 63：这里抛
  ReferenceError，整个脚本停住 —— 加 uifid / timestamp / x-secsdk-web-signature 的 `"webSign"` 策略和改写 XHR、fetch 的钩子全在它后面。glue、webmssdk、
  bdms 里的 `globalThis` 都有 `typeof` 护着（bdms 里的 core-js 之后还会自己补一个，太晚了）。
  **桌面上分得开**（`NOGT=1 MODES='off,pre,' node spike/desktop-harness/uifid-probe.mjs`：框的文档一建好就删掉 `globalThis`，cookie 不动）：改之前的代码 ——
  框里 `ReferenceError: globalThis is not defined @runtime_bundler_34_v2.js:19:124308`，推荐流 `[verifyFp,fp,a_bogus]` 没有 uifid，作品列表 off →
  `Uifid Not Found`，pre → `Signature Not Found`（`[uifid,verifyFp,fp,msToken,a_bogus]`，a_bogus 后面什么都没有），照常 → 学到、重发、`Signature Not Found`
  —— 和 5.5 的日志一字不差。对照（不删）三种都放行（21 条）。所以「藏 UIFID_TEMP」那个装法只是碰巧装出了同一个表面现象。
  **修法**（`bridge.js` 的 `fixGlobalThis`）：装 SDK 之前框里没有 `globalThis` 就补成框自己的 window，一次运行说一行
  `bridge: 框里没有 globalThis（Chrome 71 以前的引擎）：补上了，签名 SDK 才装得全`。同样删掉再跑：作品列表 off / pre / 照常都放行，SDK 自己加了
  `[verifyFp,fp,a_bogus,uifid,timestamp,x-secsdk-web-signature]`；不删的对照照旧放行、不说那一行。`wantUifid` 留着（先带上也放行），学到的 30 天后自己忘。
  顺带：「加上的参数」改成列**我们没放的**那些（原来是白名单，timestamp、x-secsdk-web-signature 看不见）；框里的脚本错误每个框记前三条
  （`bridge: 框里脚本出错：… @文件:行:列`；SDK 在别的主机上，电视上可能只有 `Script error.`）；Argus 的 403 不再在 feed.js 里重试三轮（原来白等 4.5 秒）。
  测：`bridge-verify` 加了四项（补 globalThis、脚本错误、断网页的 ERR_、加上的参数），拿改之前的 bridge.js 跑第一项就红；桌面测试台
  `SELFTEST='"globalthis"'` 3 步全过；`zsh tools/deploy.sh --globalthis` 是电视上的同一套（框里先删掉再装：不补 → `Uifid Not Found`、自己带 →
  `Signature Not Found`、补上 → 放行且 SDK 自己加了签名）。**电视上还没跑过；5.5 上补上之后后面那段还缺不缺别的，要看下一份 5.5 的日志**
  （「放行了（aweme/post/）」那行、有没有「框里脚本出错」）。经过见 `docs/诊断日志复查-2026-12-20.md`。
- **签名后面多出来的 `uid`（2026-12-29）**：BXAJ-4AJA（Tizen 10）、FSR5-GDVM（Tizen 6.5）作者主页、选集 403 `Sign Invalid`，加上的参数最后多一个 `uid`；
  日志里 `uid` 在签名后面的 5 次全被拦，在签名前面的 3 次、没有 `uid` 的都放行。它也是 secsdk 加的（`diggParams` 策略接 `uid=MD5(…)`，`webSign` 策略接
  `uifid,timestamp,x-secsdk-web-signature`，签的是整条地址），两个策略谁先谁后不一定，同一台电视昨天好今天坏。**修法**（`bridge.js` 的 `fixLateUid`）：
  装 SDK 之前换掉框里的 `open`，把接在签名**后面**的那个 `uid` 去掉，签名签的还是原来那条；前面的不动。一次运行说一行。桌面（`uifid-probe.mjs`
  `MODES='late:bare,late:fix,'`）和电视（`--lateuid`）对着真服务器都是：补一个不去掉 → `Sign Invalid`，去掉 → 放行。
- **重建签名桥时还没回来的请求**：旧框被拿掉，框里的 XHR 一个回调都不来，只能等外面那 15 秒 —— 同一台电视上作者资料 11 次里
  8 次「超时」，每次都在重建之后正好 15 秒。现在重建时当场拒掉，GET 在新框上再发一次，写请求不重发（旧框里那一下可能已经到了服务器）。
  `node tools/bridge-verify.mjs`（假框，deploy、release 卡着）测这两件，改之前的代码在第一项上就是那个 15 秒超时。
- **缓存 key 升到 v2**：旧版存进 localStorage 的条目没有 `secUid`，更新后头几条选不中作者 —— 第一次上设备自测就撞上了
  （启动放的是缓存）。改条目形状时要升 key。
- 网格：4 列 398×531 的 3:4 竖卡片（用户先嫌 6 列小，又要求和抖音官方一样用 3:4）。封面用 `cover.url_list[0]`，它本身就是
  官方裁好的 3:4 小图（`~tplv-dy-cropcenter:323:430.jpeg`，签名地址，改不了尺寸）。一屏只放得下一整行，焦点行钉在 y=120
  （上面露一截上一行、下面露大半行下一行），上下键每次正好滚一行；滚到底不再往上推，最后一行和底下那行字贴着屏幕下沿。

**网格滚动卡顿（2026-09-30 用户反馈，`--grid` 同一轮轮换、电视上各滚 24 次，按键后 450ms 里的 rAF 间隔）：**

| 做法 | 最长帧间隔中位 | 掉帧 | 主线程长任务 |
|---|---|---|---|
| 原样：`#ap-scroll` 做 transform 过渡、焦点卡片 scale 过渡 | **167ms** | 264 | 3872ms |
| `#ap-scroll` 加 `will-change: transform` | 33ms | 37 | 341ms |
| **再加焦点卡片放大不做过渡（默认）** | 33ms | 22 | 0 |

读法：不常驻合成层时，每次滚动都要把整块网格提成一个层、滚完放下、整屏重新光栅化 —— 250ms 的动画里卡住六分之一秒。
卡片 scale 的过渡同理（过渡期间那张卡片被临时提成层）。**这台电视上要动的大块内容，先给它常驻一个层。** 桌面上三种都不掉帧，
量不出来。平时每滚 10 次报一行「作者: 滚动 10 次」。

**一条视频 12 秒没出画面被跳过 —— 怀疑过「老视频走冷存储慢」，`--cold` 实测推翻了（2026-09-30）。** 作者主页的一条 2025 年 1 月
的视频被看门狗跳掉，播放接口把它跳到 `v26-colds.douyinvod.com`。`zsh tools/deploy.sh --cold` 在作者主页里挑了 8 条 408–498 天前的
视频（每条只量一次，取过一次边缘就热了）：全走 `v9/v11/v26-colds`，第一段首字节 0.6–1.5 秒，**出画面中位 1.8 秒、最慢 3.4 秒**。
被跳的那一次更像是当时网络整体慢：同一分钟推荐流一次请求 6.2 秒（平时 1.5–2.8），两分钟前一次启动第一帧 10.7 秒。
仍然改了的（网慢时有用，自测 25 步全过）：
- 看门狗：还没出画面、或前方缓冲不到 2 秒时，**这一条的字节还在来就算有进展**，字节也停了 12 秒才算卡；切过来 60 秒还没出画面放弃。
  解码器卡死（字节都在、前方缓冲几十秒）照旧 12 秒判掉。
- MSE 请求：「整个 20 秒没取完」改为「15 秒没收到新字节」（总上限 120 秒）。
- 切换 2.5 秒还没出画面就转圈（`#loading` 原来没设 z-index，被封面层盖着，看不见）。
- 「卡住」那行附上 MSE 里这一条的状态：第一段请求在途多久、收到多少字节、哪台主机。**下次撞上先读它。**

**桌面上把整个 App 跑起来看界面**（`spike/desktop-harness/app-emu.mjs`，2026-09-30）：`python3 -m http.server 8766 -d app/`，
Playwright 的 Chrome 关掉跨域检查，按 `STEPS` 派发按键、截图；`SELFTEST='"author"'` 可以先在桌面上把自测本身走一遍。
- 页面必须是 `http://localhost`：`file://` 页面在桌面 Chrome 里访问不了跨域框（电视上可以）。
- 注入 `no-referrer`：桌面页面发的请求带 `Referer: http://localhost…`，CDN 见了就 403（302 之后那一跳不经过 `page.route`，改不了头）。
- **只用来看界面和走流程，不能用来判断风控**：用电视的 UA 在桌面上跑，推荐流直接 `blocked`（指纹对不上）；桌面 UA 才放行。

自测的坑：网格里挑的那一条可能**正好就是进来前看的那条**（作者最新的作品），「等换了 id」会超时 —— 判据改成「等挑的
那条出画面」。

## 「我」页、合集、评论、点赞（2026-10-18）

用户要的四样：「我」页列出观看历史 / 喜欢 / 收藏、合集连播、点赞收藏、只读的评论侧栏。前三样和评论做成了，点赞收藏的接口被拒，界面上先关着。

**接口都照官网前端代码问**：在全新匿名浏览器里打开 douyin.com，把加载到的 JS 全存下来，按路径搜调用点、读参数（比在登录态浏览器里抓包
安全 —— 见上面「别在用户自己登录着的浏览器里密集调接口」）。然后在电视上用登录态问一次（`zsh tools/deploy.sh --probe`，只读，只报形状）：

| 用途 | 接口 | 结果（电视、登录态） |
|---|---|---|
| 观看历史 | `GET /aweme/v1/web/history/read/` max_cursor、count=20 | 0；每页 20 条（图文跳过后常剩 12 左右），`max_cursor` 翻页，另给 `aweme_date`（id → 看的时间） |
| 自己的资料 | `GET /aweme/v1/web/user/profile/self/` source=channel_pc_web、personal_center_strategy=1 | 0（同一个接口在登录态桌面浏览器里回过 8）；给 `sec_uid`、昵称、头像、获赞 / 喜欢数 |
| 喜欢 | `GET /aweme/v1/web/aweme/favorite/` 自己的 sec_user_id、max_cursor、min_cursor=0、count | 0，`max_cursor` 翻页 |
| 收藏 | `POST /aweme/v1/web/aweme/listcollection/` 正文 cursor、count | 0（这个账号收藏是空的，只验了空列表的形状） |
| 合集 | `GET /aweme/v1/web/mix/aweme/` mix_id、cursor、count=12 | 0；**cursor 是集数偏移**：cursor=55 从第 56 集开始，任意值都行 |
| 评论 | `GET /aweme/v1/web/comment/list/` aweme_id、cursor、count=20 | 0（匿名也是 0），`total` 和视频的 comment_count 对得上 |
| 评论回复 | `GET /aweme/v2/web/comment/list/reply/` item_id、comment_id、cursor、count | 0 —— **用 v2**，见下 |

条目自己就带着登录账号的状态：`user_digged`（赞过没有，喜欢列表里全是 1）、`collect_stat`、`statistics.collect_count`，还有合集的
`mix_info`（`statis.current_episode` 第几集、`updated_to_episode` 更新到第几集；当时 41 条里 8 条带）。缓存 key 因此升到 v3。

**v1 的评论回复接口会让请求永远悬着。** `/aweme/v1/web/comment/list/reply/` 回 200 + 空正文 + `bdturing-verify` 头（解开是
`{"code":"10000","type":"verify","subtype":"text",…}`，人机验证）。官网的验证 SDK 挂钩着框里的 XHR，收到这个头就把请求扣住、等验证码
—— 验证码弹在看不见的框里，于是 onload、ontimeout、onerror 一个都不来（`x.timeout` 也不灵，它设在被挂钩的那层上）。电视上 --probe
和桌面测试台都是这样。v2 正常回数据。顺带：签名桥的每个请求外面现在都包一层 15 秒（`bridge.js`），这类悬着的请求变成一个报错，不再是一直转圈。

**点赞、收藏被拒，而且第一个点赞请求让服务器作废了电视上的登录（--like，用户同意后跑的）。**

| 请求 | 结果 |
|---|---|
| `POST /aweme/v1/web/commit/item/digg/` aweme_id、type=1、item_type=0 | 空正文；再试一次 HTTP 403 |
| `POST /aweme/v1/web/aweme/collect/` aweme_id、action=1、aweme_type=0 | status_code=8「用户未登录」 |

账号上什么都没写进去，但**代价是登录没了**：02:39:01 启动时 history/read 是 0，02:39:06 发出第一个点赞（回空正文），之后收藏回
「用户未登录」，下一次启动 history/read 也是 8 —— 要重新扫码。看起来是服务器把「没有 ticket guard 头的点赞」当成会话被盗用，直接
作废。官网发这两个时带 `bd-ticket-guard-client-data` 这套头 —— 另一个安全 SDK（ticket guard）
算的，`commit/item/digg`、`aweme/collect` 都在它管的路径表里。它打包在官网主程序的 webpack 模块里（还要再动态拉几个
`uc-secure-*` 的 UMD 包），不像签名那三个 SDK 能单独注入框里。登录时官网登录页已经在 douyin.com 名下存了它的密钥
（框里看得见 `bd_ticket_guard_client_data`、`__security_mc_1_s_sdk_*` 这些 cookie），所以理论上在框里跑起这个 SDK 就能签 —— **没做**，
要把那个模块从 webpack 包里抠出来，量大、成不成没把握。**`js/act.js` 在 `SIGNED` 为 false 时一个写请求都不发**（连 `--like`
也发不出去），界面上点赞、收藏两项跟着不能选，数字照常显示。做出签名头之前别动 `SIGNED`；做出来之后先在一个不要紧的账号上跑 `--like`。

**合集为什么要分组。** 第一版选集从第 1 集一页 12 集往后取，直到取到正在看的那一集（最多 15 页）。设备上第一条就撞上一个 462 集的合集、
看的是第 461 集 —— 取满 15 页才到第 174 集。现在超过 48 集的分组（顶上一排「1–48 · 49–96 · …」，像抖音 App 的选集），每组一个流、
从组的开头取，打开时在这一集所在的那一组，最多 4 页就找到。放到一组的最后一集，流接着往后取（下键、播完都是下一集），只是网格每组最多画 48 张。

**设备自测（同一天）**：`--me` 11 步全过（「我」头部和观看历史、点一条能播、评论侧栏、展开回复、喜欢 / 收藏 / 退出登录三排、左键回推荐），
`--mix` 5 步全过（31 集的合集：焦点在第 30 集、从刚才的位置接着放、下键第 31 集、返回两次回到原来那一条）。分组那一版的合集只在桌面测试台上走过。

## 推荐里反复刷到看过的视频（2026-09-30 用户反馈：同一条刷到三次）

**原因：我们从来不告诉服务器看过什么。** 本地缓存只存「取到了、还没看」的条目，同一次打开里按 id 去重，都不会让看过的回来；
跨几次打开重复出现，是服务器不知道这台电视看过它。官网一开始放就发两个请求（从官网的 JS 里读出来的，全新匿名浏览器存下的 bundle）：

| 请求 | 正文 | 什么时候 | 回 |
|---|---|---|---|
| `POST /aweme/v2/web/aweme/stats/` | `aweme_type、item_id、source=0、play_delta=1` | 每条开始放（「videoPlay」） | 电视上 `status_code=0`；桌面测试台 200 + 空正文 |
| `POST /aweme/v1/web/history/write/` | `aweme_id、author_id`（作者 uid）`、pre_item_id`（上一条）`、pre_item_seen`（上一条看到 ≥95% 为 1） | 登录时才发 | 电视（登录）`0`；匿名 `8 用户未登录` |

另外精选流（`module/feed`）官网在正文里带 `encoded_pre_item_ids`（加密的「之前给过的 id」）和 `pre_log_id / pre_item_from`，我们没带。

现在（`Feed.played`，每条第一次出画面时）：
- 照官网发这两个。**观看历史要等登录态查清楚**：启动时第一条视频比登录态先到，第一版把它当「未登录」漏写了。
  电视上实测 `stats=0 history/write=0`，这一条会出现在手机抖音的「观看历史」里。
- 本地记最近 2000 条看过的 id（`dy.watched.v1`，localStorage 活得过重装），推荐 / 精选里再出现直接跳过，feed 那行报
  「电视上看过 N」。**这个数往后降没降，就是服务器认没认上报的证据。** 作者主页、关注不过滤（在那里重看是有意的）。
- 自测构建既不上报也不记：它几秒一条地刷，记进账号的观看历史会带偏推荐。
- **本地过滤该不该留，看启动那行「看过:」**（按理去重是服务器自己的事，但没量过；官网另外还往
  `mcs.zijieapi.com` 发整套行为日志，我们没发，服务器可能只去重一部分）。推荐 / 精选每回一页按天记「新的 / 电视上看过的」，
  每天放了几条，存在电视上（`dy.watched.stats.v1`，留 30 天），启动时报累计和按天明细。收集器平时不开，哪天开着打开一次
  App 就读得到。看过的一直是 0 → 服务器自己去重了，删掉本地过滤；不是 0 → 它在兜底，留着。2026-09-30 20:25 起计。
- 签名桥的 `Bridge.report`：空正文算成功，失败不计入「连续 3 次失败就重建框」。

## 多账号：不做，为什么（2026-10-18）

用户问能不能像 bilibili / telegram-tizen 那样一台电视好几个账号、应用里切换。查下来**应用内切换做不了**，用户决定先不做。
以后要做，从这里接着往下想，别从头查：

- **会话在引擎全局的 cookie 罐里，一个应用同一时间只装得下一个人。** 登录是框里开官网 `login_page`、官网自己种 cookie（见「登录」）；
  这正是 bilibili 那边「一台电视，好几个人」踩的坑 —— 全局一个坑位，第二个人登录就把第一个人挤掉。
- **存不下来，也换不回去。** 真正的会话 cookie（`sessionid`、`sid_tt` 这一类）是 HttpOnly 的，框里的脚本读不到 —— 「登录」那节记的
  登录后新增 cookie（`passport_assist_user`、`_bd_ticket_crypt_cookie`、`bd_ticket_guard_*`、`is_dbsc`）里就没有它们（这条是从那份名单推断的，
  没单独测过）。Tizen 给 widget 的 `tizen.websetting` 只有 `removeAllCookies` 和 `setUserAgentString`，读不出、写不进某个 cookie。
  bilibili 能做多账号，是因为它的 TV 登录接口用 JSON 把凭证交回来（`access_key` 走 query）；telegram-tizen 能做，是因为 mtcute 的会话存在
  每个账号各自的 IndexedDB 库里。这边两样都没有。
- **就算搬得动也危险。** 会话和 ticket guard 的设备密钥绑在一起，服务器会作废它觉得被盗用的会话 —— 一个不带 ticket guard 头的点赞请求
  就把电视上的登录弄掉过（见「「我」页、合集、评论、点赞」）。把 cookie 在两个人之间来回换，很可能被当成同一种情况。
- **可行的两条路（都没做），第三条不考虑：**
  1. **装两份**：同一个客户端用不同的应用编号和名字打两个包（「抖音」「抖音 2」），每份各自登录一个人。三星的每个应用有自己的数据目录，
     cookie、localStorage、IndexedDB 应该是各存各的 —— **没在电视上验证过**，要用两个账号各扫一次码、两份都回 `history/read` 0、
     `profile/self` 回不同的 `sec_uid` 才算。代码几乎不用改，`deploy.sh` 加个参数换 `config.xml` 的编号和名字；卸载、重装要按两份算
     （动电视上的应用之前先列出来对照，telegram-tizen 的 CLAUDE.md 记过一次误卸）。
  2. **切换 = 退出再扫码**：应用里记几个人、各自的本地记录分开存，但每次切换都要退出、拿那个人的手机重扫（出码 5–12 秒）。麻烦，
     频繁登出登入也可能招风控。
  3. 自己逆向抖音电视版那种带 token 的登录：要它 App 的私有签名，工作量和风险都不成比例，不考虑。

## 自动更新（2026-10-20，用户要求，照搬 bilibili）

和 bilibili 那套是同一份代码（那边 `docs/自动更新.md` 有完整的来龙去脉）：签名过的 `update/manifest.json` 从 master 取，
更新包按 tag 取，下载时验 ECDSA 签名和 sha256，存进 localStorage，**下次打开生效**；`boot.js` 在页面解析期间用
`document.write` 写脚本；走不到首页的更新包下次启动标坏、退回安装包。**已经装着的电视要先侧载一次 1.2.0**，之后才会自己更新。

**这里多出来的一件事：这个应用是「CSP 模式」**（`config.xml` 里有 `allow-navigation`，签名桥要它），bilibili 不是。
默认策略 `script-src 'self'` 静默拦掉 `blob:` 脚本 —— 更新包的代码正是从 localStorage 拿出来、以 `blob:` 地址交给页面的。
所以 `config.xml` 的 `script-src`、`style-src` 各加了 `blob:`，样式也改成 `blob:` 的 `<link>`（bilibili 用内联 `<style>`，
这里会被拦；没加 `'unsafe-inline'`）。`update-verify` 卡着 CSP 里有这两个 `blob:`。

| 测量 | 结果 |
|---|---|
| 桌面 e2e，CSP 作为响应头，策略原样取自 config.xml | 下载 → 下次打开跑新代码（脚本、DOM、样式三样记号都在，脚本在 load 之前跑完），没有 CSP 拦截 |
| 对照：同一个更新包，策略去掉 `blob:` | 一个脚本都没跑、应用起不来；下次打开退回安装包，原因写着「CSP 拦了 style-src-elem blob…」 |
| 电视（Tizen 9.0），装标成 1.1.9 的开发构建、更新源指到开发机 | 开机一分钟 `已下载 1.2.0，下次打开生效（490KB …，160ms）` |
| 杀掉再开 | `这次跑的是更新 1.2.0（安装包 1.1.9）`，签名桥、登录态、出画面都正常，没有 `csp:` / `onerror` |
| 再杀再开 | 还是 1.2.0（`Boot.ok()` 清掉了 booting） |
| 装回正式的 1.2.0 | `下载过的 1.2.0 不比安装包 1.2.0 新，删掉了` |
| 冷启动第一帧，安装包 vs 更新包 | 安装包 2.5 / 5.7 / 3.3 秒，更新包 3.4 / 5.2 秒 —— 同一个范围，看不出更新包的开销（差别是网络） |

和 bilibili 不同的地方：

- **钥匙是自己的**：私钥 `~/.douyin-tizen-update-key.pem`、口令 `~/.douyin-tizen-update-password`（都 600、都在仓库外），
  公钥指纹 `1bc5:f76f:620b:998d:0aaf:2bc8:c9d7:3e52`。不和 bilibili 共用：漏了一把，不该两个应用一起开门。**丢了**，以后发更新就得让
  所有人重装一个换了公钥的包；**泄露了**，谁都能往每台装着它的电视推代码，而这个应用拿着登录好的抖音会话。
- **不避开播放**：这里一直在播放。manifest 不到 1KB；更新包约 490KB，每个版本只下一次。
- **没有设置页**：没有开关、没有「现在检查」。第一次跑一个新下载的版本时屏幕正中提示一次「已更新到 x.y.z」（4 秒），
  这是观众唯一知道更新到了的途径。
- 启动检查：onload 走完、之后两秒没有 `window.onerror` 才 `Boot.ok()`（`Log.errors()` 数着）。不等第一条视频：断网不是代码坏了。
- **醒来时换上**（2026-12-01，1.4.13，三个应用一起）：原来只在下次启动生效，可 Tizen 多半是挂起不是重开（11-30 bilibili 那边一台电视下好 1.6.2
  之后挂起 23 小时醒来，整晚还跑 1.6.0）。update.js 自己认醒来（页面藏起来又回来，或者心跳停跳 —— 照 bilibili 的 `wokeUp`，不到一分钟的不算），
  `Update.onWake(fn)` 告诉 app.js；**离开半小时以上**（`Update.RELOAD_AWAY`）、有下好的版本（`Update.pending()`：比正在跑的新、shell 认得、没标坏）
  就 `Update.applyNow` 重新加载页面（日志 `update: 醒来（离开了 N 分钟）：重新加载页面，换上下好的 X（正在跑 Y）`），换上之后照常提示「已更新到 X」。
  刷视频的地方（推荐、关注、直播、精选）当场换；扫码页、作者主页、选集、「我」不换，等下次醒来或打开。测过：`update-verify` 五条（`pending()`）；
  `update-e2e` 一段（页面藏起来、时钟拨 5 分钟不换，拨 31 分钟自己重新加载跑上 9.0.7、提示「已更新到 9.0.7」）；电视上
  `DOUYIN_UPDATE_MANIFEST=… zsh tools/deploy.sh --wakeupdate`：查到测试版本 1.4.12.1、门槛临时降到一分钟，`tizen run` 开别的应用 77 秒再开回来
  （同一个进程，是恢复不是重开）→ `醒来：离开了 77 秒` → 重新加载，跑的是 1.4.12.1、1.6 秒出画面。
- **醒来先等网络**（2026-12-01，1.4.14，三个应用一起）：醒来头几秒网络常常还没回来（bilibili 那边量过 6–20 秒），那一刻 reload，新页面自己就加载不出来。
  `Update.applyWhenOnline(why, opts)` 代替 `applyNow`：先问更新源（manifest 加 `?online=…`，4 秒超时），没答每 2 秒再问，答了（任何状态码）一秒后 reload，
  日志 `update: 醒来（离开了 N 分钟）：网络通了（2.3 秒，问了 2 次），重新加载页面，换上下好的 X（正在跑 Y）`；40 秒还没网、等的时候观众按了键、
  或者进了扫码页 / 作者主页 / 选集 / 「我」（`opts.ok` 就是 app.js 的 `!keepPage()`），这次就不换（`…，下好的 X 这次不换`），等下次醒来或打开。
  测过：`update-e2e` 加了断网醒来（不 reload、网络回来才 reload）、等的时候按键（这次不换）；电视上 `--wakeupdate` 切回来的那一刻本机更新源扣着不答，
  14 秒后再答（12-01）：`醒来：离开了 80 秒` → `网络通了（17.4 秒，问了 4 次），重新加载页面，换上下好的 1.4.13.2` → 跑的是 1.4.13.2、1.2 秒出画面。
- 在电视上测更新：`DOUYIN_UPDATE_MANIFEST=http://<这台电脑>:<端口>/manifest.json zsh tools/deploy.sh` 装一个去那里查的开发构建
  （只有 REPORT_TO 非空的构建认它）；更新包用 `node tools/update-release.mjs --worktree --base http://<这台电脑>:<端口>/ --out <目录>` 打，
  `config.xml` 和 `boot.js` 的 `PACKAGED_FALLBACK` 临时改低一档再部署，测完改回、删掉那份测试 manifest。

### 发一版

1. 改 `app/config.xml` 的版本号和 `app/js/boot.js` 的 `PACKAGED_FALLBACK`（要一致，update-verify 卡着），提交。
2. `node tools/update-release.mjs`（取自 `git archive HEAD`，`app/` 有未提交改动就拒绝），
   `git add update && git commit -m "更新包 x.y.z" && git tag vx.y.z && git push origin master vx.y.z`
   —— tag 要一起推：manifest 从 master 取，bundle 从 tag 取。
3. `zsh tools/release.sh` 出 wgt，`gh release create`。
4. 规则：改了 boot.js 对更新包的约定，`SHELL` 加一（旧电视跳过那一版，要重装）。**往 `config.xml` 的 CSP 里删 `blob:` 等于关掉自动更新**，
   而且只在下一次打开时才看得出来。
5. 不用管 Apps2Samsung 的社区目录（README 里推荐的装法）：它每天按 `releases/latest` 自己取新的 wgt
   （`Apps2Samsung/tizen-community-packages` 的 `packages/titlog__douyin-tizen.json`，按 `douyin-tizen-.*[.]wgt$` 挑资产），
   所以 wgt 要一直叫 `douyin-tizen-<版本>.wgt`。

## 精选、直播（2026-10-22，用户要求）

**精选**：不上下滑，像手机上一样挑着看，布局照 bilibili-tizen 的三列。不缓存（挑着看时「只存位置之后的」那条缓存规则会扔掉没看过的）；
一张卡片都没有时确认键整个重来。标签自己的页就是网格（`Grid.jingxuan`，和「我」一样是 root 页），
16:9 宽卡片三列，尺寸照 bilibili-tizen 首页（576 宽、间距 32、左右各 64，图 556×313、两行标题、一行灰字 @作者 · 赞 · 多久以前、时长贴右下）。
**卡片用作者做的封面**（`card` = `video.universal_cover_horizontal169`，853×480，大字都在上面；没有横版的退到 `thumb` = `video.cover`，
4:3）。第一版用的 `origin_cover` 是视频里抽的一帧、没有字，和手机上的精选对不上；有一条的截帧还是全黑的。
`_big` 是 1760×990，电视上一张解码 7MB，一屏二十张不划算。（切换时盖着的封面照旧用 `origin_cover`：那里要的是和视频画面一致。）
确认键放、放着上下键接着刷、返回键回网格（焦点跟着刚才那条）。页对象一直留着，切走再回来焦点和列表都在。标签栏不能选，**最左边那一列
再按左键到「直播」、最右边那一列再按右键到「关注」** —— 这是离开精选的路。
顶上垫一条渐变底色，往下翻时卡片不从标签栏后面露出来。

**直播**：上下键换直播间。

| 问题 | 结果（全新匿名测试台 / 电视） |
|---|---|
| 接口 | 官网直播首页只问 `GET /webcast/feed/`，一次 20 个直播间，要 a_bogus。**主站的签名桥直接问 `www.douyin.com/webcast/feed/` 就行**（不用去 live.douyin.com、不用第二个框；live 页的 SDK 是 pageId 7571，试过不需要） |
| 参数 | **要照抄官网那一次的值**（`action=load_more`、`is_ssr=true`、`enter_source=web_homepage_hot_web_live_card`……，见 feed.js 的 `LIVE_Q`）。不照抄：签名对、200、`status_code=0`、data 是空的 `{}` —— 一开始以为是页面地址的事，逐项加 cookie 都没用，换成官网的参数值第一步就有了 |
| 翻页 | 上一页 `extra.max_time` 当 `maxtime`；每页约一半重复，按房间号去重 |
| 拉流 | 房间里直接有 `flv_pull_url`、`hls_pull_url_map` 各四档（蓝光 1088p…标清），**不签名、不认 Referer、不要 cookie**（curl 直接取到）；每个地址带自己的 `sign`，FLV 不能从 HLS 地址改出来（403） |
| 编码 | **几乎全是 H.265**（`live_core_sdk_data` 里各档 VCodec，只有 md 那档（360p / 240p）是 H.264，见下面「直播的 H.265」；不声明 HEVC 也一样）。HLS 是 TS 分片 ~3.7 秒，音频 AAC-LC |
| `<video>` 直接放 m3u8 | 电视：HEVC 解得出，但 playing 之后**播放头停在 0 不动 5–10 秒**（缓冲里已经 12 秒、readyState=4），8 个直播间 3 个被看门狗跳掉；`seekable` 是空的，往回退做不了（`--live` 量的，那个探测和往回退的代码后来删了）。平台播放器要先攒一大截，`<video>` 没开关。现在只在直播间没有 FLV 地址时退回它 |
| `<video>` 直接放 FLV | 电视：8 秒没动 |
| AVPlay | bilibili 用它 + `setBufferingParam` 压到 ~1 秒，但**我们的 CSP 有 `object-src 'none'`，它的 `<object>` 会被拦，而 CSP 跟安装包走、不跟自动更新走** —— 已经装着的电视都用不了，没试 |
| **mpegts.js（FLV → MSE）** | 电视（`--livemse`，同一轮 8 个直播间）：默认配置**开始到动起来中位 1.0 秒**（741–1050ms），之后 15 秒 4 个里 3 个一次没停；「低延迟」配置中位 0.75 秒但 4 个里 3 个停了 0.4–0.6 秒。**用默认配置** |

- mpegts.js 1.8.2（Apache-2.0，275KB）包了一层函数（`MpegtsLib.get()` 第一次才执行），在 SCRIPTS 里 —— 自动更新包只带 SCRIPTS 里的
  文件，用到时再装的话靠自动更新上来的电视没有这个文件。
- 每个直播间新建一个 mpegts 播放器（它自己的 MediaSource），和点播的 Mse 管线共用一个 `<video>`，换过去之前拆另一边。**从点播进直播间
  先等 350ms 再动管线**（`FLV_DELAY`，直播间之间换台不等）：自测连按三下右键穿过直播，点播管线被拆、直播的建了又拆、点播冷启动再从中间
  seek，那一下 seek 卡了 12 秒被看门狗跳过；路过不拆就没事，回推荐原地接着放。等的那段（`pendingLive`）点播管线的事件、暂停键都不算在
  直播间头上。`Player.stop()` 对直播是真停（暂停了 FLV 也一直在下）。
- 看门狗看「字节还在不在来」只认 mpegts 统计信息里 `speed > 0`：统计信息是定时器每 600ms 发的、不管有没有字节，只数事件的话 CDN 连接
  吊住时永远不报（桌面测试台把 FLV 请求吊住：现在 14 秒报卡住、跳下一个）。一个直播间只报一次错（`failFlv`），主播下播（`ended`）就换下一个。
  **`failFlv` 不在 mpegts 自己的回调里当场拆它**，拆和往下走放到下一轮（见「直播的 H.265」最后两段）。
- 离开直播超过 10 分钟再回来换一批直播间（那一批多半下播了）。**一直待在直播间里也一样**：往下走（下键、下播、出错跳过）时下一个直播间
  是 10 分钟以前拿到的（条目的 `got`），先换一批、跳过正在放的那个（`Feed.create("live", {skip})`）—— 2026-11-29 一台 Tizen 6.5 在一个直播间
  看了 6 小时，主播下播后往下走的全是 6 小时前的拉流地址，FLV 连着五个 404，屏幕上说「可能是网络问题」。`--selftest` 有一步把下一个的
  `got` 往前拨 11 分钟、按下键。直播间不当观看历史的「上一条」（编号是 room…，不是作品 id）。
- 界面：头像套红圈、「直播」标签，左下第三行「● 直播中 · N 人在看」，赞评论收藏分享不显示；暂停时下键只有头像（进主播主页），评论 /
  弹幕没接（要另接 WebSocket）；不能快进快退；暂停超过 20 秒再继续就重新连（照 bilibili）。观看不上报（`Feed.played` 跳过直播间）。
- 设备自测 30 步全过（「直播」能播：出画面 1.4 秒、之后 6 秒不停；换直播间 1.7 秒不停）。

## 直播的 H.265：一类 Tizen 5.5 解不了（2026-11-25，诊断日志）

1.4.9 之后 21 台电视的启动行里，4 台答 `hev1 1080x1920=否`，全是 Tizen 5.5（Chromium 69）；这 4 台**每个直播间都放不了**：
`到画面 … 1080x1920`（720x1280 也一样），一秒内 `直播: 放不了：元素报错 3` 或 `mpegts MediaError MediaMSEError … appendBuffer … error attribute is not null`。
答「是」的 Tizen 5.5 竖屏直播照常。分不开的两种：H.265 根本解不了，还是高过 1088 的才解不了（720x1280 也高过 1088；点播 H.264 就是卡在
1088，见「老电视的竖屏片」）。**都还没有直接证据**，下面的改法两种都接得住，并且日志会说是哪一种。

**直播间给了哪几档**（开发机上匿名问了一次官网直播首页，20 个直播间；字段见 feed.js 的 `liveStreams`）：

| 档 | 编码 | 竖屏尺寸 | flv_pull_url 里 |
|---|---|---|---|
| origin（有的另有 uhd） | H.265（20 个里 1 个是 H.264） | 1080x1920 / 1088x1920 / 720x1280，帧率到 59 | FULL_HD1（现在默认放的） |
| hd | H.265 | 720x1280 | HD1 |
| sd | H.265 | 540x960 | SD2 |
| ld | H.265 | 480x853 | SD1 |
| **md** | **H.264** | 360x640 或 240x4xx，15fps | **没有**，只在 `stream_data` 里，FLV 在 https 的另一台主机上 |

各取了一段开头确认过：md 的视频是 AVC，sd 的是 HEVC；和别的档一样不要 Referer、cookie。

**改法**（player.js 的 `pickLive`）：
- **只有启动问询答 hev1 1080x1920=否的电视才挑档**；答「是」的照旧放 flv 那一档。一台 Tizen 6.0 上两个直播间次次元素报错 3、别的照常 ——
  原因不知道，不拿它学。
- 挑问询说解得了的最大一档：H.265 按它自己的尺寸问（`isTypeSupported('…; width=…; height=…')`），H.264 不高于 1088 的都算（高过的要这台
  电视放成过竖屏 H.264）。日志 `直播: 挑档 sd H.265 540x960 30fps（跳过 origin、hd）`。
- 挑的那档还没放成 2 秒就解码失败 → **同一个直播间换下一档**：失败的是不高于 1088 的 H.265 → 这次运行不再挑 H.265；高的 → 只挑比它矮的。
  一档都没有了 → `直播：解不了`。放成 2 秒的报 `直播: 放成了 …`（每种编码 + 尺寸一次）。**下一份日志读这几行**：sd 放成了 = 只是高的不行；
  `解不了 sd …`、md 放成了 = H.265 不行。
- 「到画面」「放不了」两行对直播带上 `· 流 origin H.265 1080x1920 59fps，解出 hvc1.… 1080x1920 30fps`（后半是 mpegts 的 MEDIA_INFO）。
  启动那行多问了 hev1 720x1280 / 540x960 / 1920x1080 / 不带尺寸、hvc1 1080x1920。
- md 是 360x640、15fps，65 吋上糊，但比一个直播间都放不了强。
- **这条路在参考机上走不到**（它答「是」、什么都解得了）：`zsh tools/deploy.sh --livecodec` 假装着走 4 步（问询说高的不行 → 挑一档不高于
  1088 的真放起来；H.265 假装解码失败 → 同一个直播间降到 H.264；下一个直播间直接 H.264；什么都失败 → 停下来说解不了）；
  `node tools/live-verify.mjs`（deploy、release 卡着）在设备之外测挑档、降档。**两个都还没在电视上跑过。**

**连着失败要数得到 5**（app.js）：`errorsInRow` 原来在 playing 就清零，这几台的直播间都是先出画面再报错，计数永远到不了 5，直播页每两秒
自己换一个台、没完没了，屏幕上只有「这条放不了」。现在**出画面后播放头走过 2 秒才清零**；连着五个都是直播解码失败（元素报错 3 / 4、
mpegts MediaError、解不了）时说「这台电视解不了这些直播的画面，换个标签看看吧」，不说「可能是网络问题」。

**mpegts 排着的检查要自己取消**（2027-01-01，1.4.23）：dy9n59gt（Tizen 10）一个直播间播完、换下一个时「Cannot read properties of null (reading
'currentTime')」，观众看不见，当出事传了一份。播放头落到没缓冲的地方（seeking）时 mpegts 的 SeekingHandler 用 setTimeout 50ms 一次地查，满 100ms 才动手，
`destroy()` 不取消它，到点读的元素已经是 null。桌面 Chrome 里用真的 mpegts 复现过（seek 到缓冲之外、10ms 后拆）。`stopFlv` 拆之前把它记的时刻清成 null，
它就什么都不做；用的是 vendor 里的内部名字，换版本时 `live-verify.mjs` 会查出来。
**mpegts 出错时不当场拆它**：三台 Tizen 5.5 传上来「未处理的 Promise 异常：Cannot read property 'notifyBufferedPositionChanged' / 'emit' of null」。
MediaMSEError 是 mpegts 在 appendMediaSegment 里同步发出来的，`failFlv` 当场 destroy，回到它那个回调的下一句 `_loading_controller` 已经是 null；
转封装器 `Promise.resolve().then` 排着的回调再碰已经拆掉的 `_emitter`。观众看不见，每次都当出事上传。现在 `failFlv` 记一行，拆和往下走都放到
下一轮（`setTimeout 0`，排着的 Promise 回调先跑完）。`live-verify` 拿改之前的 player.js 跑，这一项当场红。

**看了很久直播之后点播解不了**（2026-11-20，一个样本，1.4.6）：一台 Tizen 6.5 在一个直播间待了 42 分钟，回到点播：MSE 三次元素报错 3
（消息是空的）、改走 src 也是 3，连着五条；再进直播又放得了。同一天早些时候它放成过竖屏 H.264，不是 1088 那件事。**没改行为**，只让下一份
日志分得开：「MSE 管线坏了」那行带上编码和尺寸，src 出错新加一行（元素的 code + message、走的跳转接口还是 CDN、出没出过画面），两行都带
「N 秒前离开直播（在那个直播间待了 M 秒）」；离开直播（包括去「我」、网格页）都报「离开」那行。

## 上下滑还能多快（2026-10-22：切换时先停在一张图上、再突然开始播，要直接就动起来）

日志里 39 次按下键（MSE、cover 动画）：按键 → 封面滑上来（250ms）→ 第 200ms 才 seek → 解码器 110–380ms（中位 ~230）出新画面 → 再 ~40ms
播放头走起来撤封面，**按键到动起来中位 ~490ms**。观众看到的是：动画结束后封面静止 ~250ms，再换成视频；封面（`origin_cover`）不一定是
第一帧，换的那一下画面会跳。39 次里 4 次撤封面晚了 120–180ms（那一刻主线程在解推荐流的 JSON / mp4box 转封装，20ms 一次的计时器被顶住），
视频在封面下面已经走了 0.15 秒，一撤就是一跳。

手机为什么丝滑：下一条早在另一个解码器里解好了第一帧（多个硬件解码器），滑动时两层视频一起动，松手直接播。这台电视只有一个解码器，
第二个媒体元素会冻住正在放的那条（见上）。`--splice` 在同一轮里量了两条出路：

| 想法 | 电视上 |
|---|---|
| **剪接**：不 seek，在播放头之后 δ 秒处 `remove` 掉当前这条、把下一条 append 在那里，解码器不停 | **不行**：只要删播放头前面的缓冲，播放就整个冻住（readyState→1，6 秒不恢复，δ 从 1.5 到 0.25 秒 10 次全是），之后 seek 也救不回来。桌面 Chrome 上 10 次全顺 —— 电视的硬件管线早把前面的数据读进去了 |
| **封面换成真第一帧**：WebCodecs 解出下一条的第一个关键帧，画进 canvas 当封面（和 seek 之后硬件出的第一帧一模一样，撤封面就不会跳） | **可以，但只能软件解**：`prefer-software` 出帧 76ms、正在放的那条播放头一动不动；`no-preference` / `prefer-hardware` 抢了唯一的解码器，正在放的那条停了 100–272ms、readyState 掉到 1。画进 canvas 又 ~150ms（576×1024），得在预热时做，不能在按键那一刻 |

做了的三样（`zsh tools/deploy.sh --abseek`：同一轮连刷 30 条，seek 时刻 200 / 130ms 逐条轮换）：

- **封面换成软解的第一帧**（mse.js 的 `decodeFirst`）：转封装时把第 0 个样本（关键帧）抄下来，备好之后 `VideoDecoder`（只许
  prefer-software）解、`createImageBitmap` 缩到画面大小、画进 canvas，最多留 3 张。切过去从头放时 `#cover .img` 里贴这张 canvas
  （从中间接着放的不用）。电视上解一帧 82–99ms + 缩放画布 11–21ms，30 次切换 30 次用上。「封面」那行报「软解第一帧（解+画 ms）」或
  「封面图（为什么没有）」。
- **seek 提前到 130ms**（`COVER_SEEK_MS`）：两轮按键→画面动起来中位 453 / 507ms、462 / 574ms（130 / 200）。
- **切换那一秒主线程让出来**：seek 之后 1 秒内不续取（`HOLD_MS`，前方缓冲 ≥3 秒时），预热回来的数据先不转封装、软解第一帧也等（`QUIET_MS`，
  正在切过去的那条标 `urgent` 不等）。只做前一半时撤封面晚 >100ms 还是 4/30 —— 每次同一秒里都有一条「备好 … 转封装 220–470ms」：预热的
  下一两条正好在切换那一刻回来；两半都做之后 **0/30**。
- 合起来：按键→画面动起来中位 ~490 → ~450ms，撤封面不再跳（同一帧）、不再偶发晚。**还要用户看**：seek 提前后顶上 ~5% 那一条旧画面冻住 /
  变黑 ~120ms 看不看得出来；软解的第一帧和硬件画出来的第一帧颜色亮度有没有差（电视对视频层有画质处理，对网页层没有）。

## 老电视的竖屏片：H.264 解码器只到 1088 高（2026-10-27，诊断日志）

一台 Tizen 6.5（Chromium 85）的诊断日志：推荐、关注里**竖屏的 1080x1920 一条都没放出来** —— MSE 下元素报错 3、重建两次、第三次整场
改走 src，src 下还是 3 或 4；横屏的 1920x1080、1440x1080、1748x1080 照常；**同一台电视直播的 1088x1920 / 1080x1920（H.265）照常**。
屏幕上一直是「连续好几条都放不了，可能是网络问题」。telegram 那边四台 Tizen 5.5 / 6.0 是同一件事：高过 1088 的 H.264 十四次全是
出画面前 code=3，不高于的十次全成（720x1166 失败、1080x1080 成功 —— 看的是高，不是像素数）；Tizen 9（参考机）放得了竖屏 H.264。
竖屏片失败之后紧跟着的几条横屏片也报 4、隔一会儿才好 —— 这台电视只有一个解码器，被拖住了。

- **改法**：`ratio` 按短边给档，竖屏 1080p 就是 1080x1920。电视学到上限（`feed.js` 的 `h264Cap`，1088）之后，竖屏片挑流不高于
  上限的最高一档（`Feed.urlOf`，9:16 是 540p）。**540p 实际给的是 576x1024**（`--tall` 在参考机上量的）。播放、预热、MSE 取数据
  都走 `Feed.urlOf`，条目里的 `url` 留着 1080p 那档（缓存里的旧条目也一样）。
- **怎么学**：H.264 流高过 1088、元素报错 3 或 4、这一条还没放成 2 秒、而这台电视**从没放成过**这么高的 H.264 —— 记下上限
  （localStorage，30 天后作废重测），这一条立刻矮一档重放（「到画面」那行带 `·矮一档 档=540p`），**不算管线坏**（一条竖屏片曾把整场
  会话赶去 src）。高过 1088 的 H.264 出画面后走了 2 秒 = 放成过，以后不再学（参考机第一条竖屏就放成了）。**不拿「到画面」当放成**：
  那台 Tizen 6.5 上竖屏片先报了到画面（播放头挪了一点），紧接着才解码失败。日志：「这台电视的 H.264 解码器放不了 1920 高的画面」。
- **记的是放成过多高，不是放没放成过**（2026-12-30，1.4.20）：QRHP-7G6K（Tizen 6.5）放成过一条 1080x1440，旧版就当它多高都行、从此不学；
  每条 1080x1920 都在 MSE 里报错 3，三次之后整场改走 src，横屏片也跟着放不了（src 129 次失败 26 次，MSE 15 次 1 次；失败的那 8 条从开发机都取得到）。
  现在 `dy.h264tall` 存放成过的最大高度，比它高的失败照样学；上限记着那次失败的流有多高，放成过那么高才作废；旧版存的 "1" 当没放成过。
  启动那行 `解码:` 多了「放成过 N 高」。`--tall` 第 1 步装成只放成过 1440 高的；`h264cap-verify` 加了 3 项（改之前的代码都不过）。
- **不能事先问**：启动那行 `解码:` 用 Tizen 的扩展写法（`isTypeSupported('…; width=1080; height=1920')`，Shaka 在 Tizen 上就这么问）
  问了几种尺寸 —— **参考机答 avc1 1080x1920=否，可它放得了**。拿它判会把好电视也降档；先攒别的电视的答案。
- **还没做**：竖屏片在这些电视上要 H.265 的话就不用降档（直播的 H.265 竖屏放得了），可点播的 H.265 地址怎么要、MSE 那条路认不认，
  都还没测。
- **Tizen 5.0 也是这样**（2026-10-28，一台别人自己改的源码构建，代码在这次修之前）：竖屏 1080x1920 H.264 走 MSE 元素报错 3、连着三次，
  改走 src 后出了画面、播放头只走了 0.1 秒 —— 不算放得了。
- `zsh tools/deploy.sh --tall`：参考机放得了，所以假装 —— 从没放成过高的（`Feed.stTall("learn")`），高过 1088 的 H.264 一到画面就当
  解码失败（`Player.stFailTall`）；刷到竖屏片要学到上限、矮一档放起来，下一条竖屏片直接要矮一档。2 步全过（10-27）。
- **横屏也管宽（2026-12-13，1.4.16）**：y3rrw5dv（突尼斯，Tizen 5.5，已经学到上限）一条 2538x1080 的 H.264 出了画面、播放头 26 秒没走，
  整条 5.9MB 都在缓冲里、readyState=3、**没有报错**，被看门狗当「放不了（卡住）」跳过。别的 47 份日志里宽过 1920 的 H.264（2400、2522、2346 宽）
  只出现在 Tizen 9 / 10 上，都放得了 —— **只有这一个样本**。上限当成 1920x1088 这个框：有上限时横屏片挑宽不过 1920 的最高一档
  （2.35:1 的 1080p 是 2538 宽 → 720p 1692x720；1922x1080 也算宽，宏块按 16 对齐）；看门狗遇到「宽过 1920 的 H.264、从出画面起播放头一点没走、
  不在等数据」就当解不了（`player.js` 的 `wideStuck`）：学到上限、拆掉 MSE 重建、这一条矮一档重放，日志
  「这台电视的 H.264 解码器放不了 2538 宽的画面（出画面后播放头 12 秒没走，前方缓冲 13.9s，readyState=3）：以后竖屏片高不过 1088、横屏片宽不过 1920，这一条要 720p 重放」。
  走过一段再停的、缓冲不够的、H.265 的、放成过高的电视（tallOk）照旧报卡住。元素报错 3 / 4 的那条路（`tallFailed`）也认宽。启动那行 `解码:` 写
  「H.264 上限 高 1088、宽 1920」。`node tools/h264cap-verify.mjs`（假 MSE、假时钟，12 项）。`--tall` 加了第 3 步：
  1080p 那档宽过 1920 的横屏片假装卡在第一帧（`stFailTall` 直接停元素），要学到上限、这一条矮一档放起来。**电视上还没跑过。**

## 抖音不给播放地址的短剧（2026-12-30，1.4.20）

TYMV-Q5HB（Tizen 5.5）观看历史里连着五条短剧，跳转接口 `/aweme/v1/play/` 一律 404（`跳转接口没跳走 application/json 0B`），屏幕上说「可能是网络问题」。
开发机上问是一样的（各档都 404）；四条的单条详情 `charge_info.is_charge_content` 是 true（「购买后可看」、看广告解锁），一条没标、原因不明。
- **付费标记只有单条详情里有**，列表（作者作品）里没有这个字段；列表里看得出的是 `play_addr.url_list` 没有 `www.douyin.com` 那一个（`gated`），
  但没标的那条在详情里有它、照样 404。所以不提前拦，真的 404 了才问一次详情（`Feed.refusedWhy`，签名桥好了之后最多等 3 秒，一共 8 秒；没问到的日志写「没问到」）。
- 屏幕：要解锁的「这条要在抖音 App 里付费或看广告解锁，跳到下一条」，没标的「抖音没给这条的播放地址，跳到下一条」。不算进「连续好几条放不了」、不问网络；
  连着五条就停下，其中有要解锁的不当出事，全是没标的才传日志。src 那条路看不见 404，只认 `gated` 又报 code 4 的。
- **列表里给的签名直链取得到整集，刻意不用**：那等于绕过人家的付费。
- `zsh tools/deploy.sh --locked`（4 步，用的就是那五条，对着真服务器）。

## 诊断日志（2026-10-21，用户要求，照搬 bilibili）

装发布包的电视出了事，开发者这边一个字都看不到（收集器只有开发构建有）。所以 `log.js` 的每一行也交给 `diag.js`，记进一圈
（600 行 / 16 万字，存在 localStorage，活过重启），**出了观众看得见的事**、或观众在「我」里按「上传诊断日志」时传上去。
默认开，「我」里能关；关了什么都不记、不存、不传。接收端、限流、保留期和 bilibili 共用一套（bilibili-tizen 的 `server/`，
按 `app` 分开），设计和测量在那边的 `server/README.md`、`docs/调试与日志.md`。
**没传上的，下次启动一分钟后补传一次**（10-25，1.4.4，照 bilibili 1.4.6：接收端 404 了八小时，那段时间的全丢了）：最近一行上传记录是
「没传上」就把那一圈再传一次，原因写「补传：…」；旧版本写的那行也认；400 / 413 不补；计入一天 12 份、不占三分钟间隔。电视上的实测在 bilibili 那边。

- **出事** = `trouble(文字)`（提示 + `Diag.incident`）或直接 `Diag.incident`：连不上抖音（签名桥起不来 —— 启动时起不来要等到**第三次**，
  推荐流自己最多三轮、会接上同一次：2026-10-28 一台 Tizen 9 第一次打开框 15 秒没加载完，推荐流自己重试 8 秒后就好了；11-14 一台埃及的
  Tizen 9 两次「脚本 webmssdk.es5.js 超时」就传了，第三次 1.6 秒就起来、视频照放，那两份上传都是白传的）、一个标签取不到内容 /
  加载失败、连续五条放不了、扫码之后仍判为未登录、退出登录失败、网格列表（连不上抖音一类的先等网络，见下）/ 评论加载失败、js 错误和没人接的 Promise 异常、
  更新包被标坏。**新的失败出口用 `trouble()`，不用 `toast()`。** 单独一条放不了、跳下一条不算（太常见）。
- **连不上抖音先等网络，等满一分钟才算出事**（2026-12-09）：sfj8pmjr（土耳其 Tizen 9）签名桥的框落在 Chrome 的断网页（`chromewebdata`）上，onload 照来、
  SDK 照装（在别的主机上），报了「就绪」；推荐三次「连接失败」4 秒用完重试，停在「这里暂时没有内容」、传了一份，再也不自己试。现在：
  框不在 `*.douyin.com` 上算没加载上（`框没加载上 www.douyin.com（落在 …）`，`bridge-verify` 卡着）；推荐空着又是连接一类的失败（`NET_RE`）、
  或启动时签名桥第三次也起不来，屏幕说「连不上抖音，网络通了会自己重试」，`waitForDouyin` 每 3 秒（一分钟后每 15 秒）在主 realm 问一次
  `www.douyin.com/robots.txt`，通了就重建签名桥、登录态没问成的再问（`Account.unsure()`：两个接口都连不上不再判成未登录）、还在空页上就重新进标签；
  日志 `网络: 连不上抖音（…）` → `网络: 通了（等了 N 秒，问了 k 次）`。通了重试又失败的，下一轮晚一点再问。桌面测试台开头 25 秒断掉抖音：
  27 秒通了、1.4 秒后出画面。
- **看到一半连不上抖音也等网络**（2026-12-13，1.4.16）：y3rrw5dv（突尼斯 Tizen 5.5）放着放着抖音的接口、视频 CDN 都没了回音（同一刻诊断日志
  传得出去，不是电视断网），一分半钟里一条条「放不了（卡住）」往下跳（计数被中间放了几秒的预热条目清了两回，一直没到 5），推荐又取不到下一条，
  停在「推荐加载失败，按下键重试」、当出事传了一份，网络回来也不自己再试。现在（`app.js` 的 `waitMidway`，用同一个 `waitForDouyin`）：
  - 往下取的时候连不上（`NET_RE`）：放着的这条照放，提示「连不上抖音，网络通了会自己往下放」，通了重建签名桥、用同样的 cause 再取一次；
  - **连着第 2 条卡住 / 收不到字节**（`STALL_RE`）：先停下、问一次 `robots.txt` —— 通的就照旧跳（这一轮不再问），不通就等，通了从停下的地方接着放这一条；
  - 等网络期间又有一条卡住：不往下跳，停下等；连续 5 条（不是直播解码）：先问，通的、或者两轮等网络之间一条都没放成，照旧「连续好几条都放不了」并上传；
  - 等的时候观众自己换了条、换了页：不替他接着放（日志「通了，观众已经换过视频或页面」）；一分钟还不通才当出事（`waitForDouyin` 原来的规矩）。
  桌面测试台（`app-emu.mjs` 加了 `BLOCK_FROM` / `BLOCK_HANG`：从第 m 毫秒起吊住 n 毫秒）：看着看着吊住抖音和 CDN 90 秒 → 第 2 条卡住时进入等待、
  只跳过 2 条，通了 1.1 秒出画面、接着放停下的那条；只吊住视频 CDN（抖音是通的）→ 第 2、第 5 条各问一次都是通的，照旧跳、第 5 条说「连续好几条都放不了」，
  不会一轮轮等下去。**电视上还没跑过。**
- **网格页也等网络；等满一分钟说清是哪种；同一类一天只传一份**（2026-12-20）。三份日志：
  - 4rgfpdy4（伊朗，Tizen 9，新装）：启动 5 秒框就落在断网页上（像被拦），推荐照规矩在等；观众切到「精选」，精选三次失败、`grid.js` 当场 `Diag.incident`，
    启动 25 秒就传了一份，屏幕上是原文「加载失败（框没加载上 …），按确认键重试」，网络回来也不自己再取。现在网格列表（精选、作者主页、「我」、选集）
    失败是连接一类（`Bridge.NET_RE`，从 app.js 挪到 bridge.js 共用）的，交给 `waitForDouyin`（`Grid.onNet`），底下那行「连不上抖音，网络通了会自己重试」，
    通了、这一页还在、还是这个错就自己再取（`gridResume`，和视频那边的 `resume` 分开放）；Argus 和别的照旧说、照旧传。
  - 4rgfpdy4、bzajhcy8（俄罗斯，那会儿诊断日志、更新清单都取得到）：网是通的，「网络通了会自己重试」不对。等满一分钟时再问一次我们的更新源
    （`Update.reachable`：按顺序问 manifest 地址，答了任何状态码就算通）：通的 → 日志 `网络: 等了一分钟抖音还不通；别的网站（…）是通的：这台电视能上网，只是连不上抖音`，
    屏幕（空页的那行 / 网格底下那行 / 视频上提示）换成「这台电视能上网，但连不上抖音（连上了会自己重试）」，照旧接着等、通了照旧重试；不通 → `更新源也连不上：像是整个断网`。
  - 出事照旧等满一分钟才算，**同一类（「能上网，连不上抖音」/「连不上抖音」）一台电视一天只传一份**（`dy.netinc.v1`，按电视上的日期）：被拦的地区每次打开都会等满一分钟，
    一份份都一样。第二份记一行 `「…」今天已经传过一份，这次不传`。
  - 框落在断网页上时，那一页自己写着是哪种错误（`loadTimeData` / 正文里的 `ERR_…`），带进原因：`框没加载上 www.douyin.com（落在 chromewebdata，ERR_NAME_NOT_RESOLVED）`。
  - MSE 取数据的 `timeout` 事件不只在 120 秒到了时来：**Chromium 把网络层的 ERR_TIMED_OUT 也当 timeout 发**（桌面测试台 `BLOCK_ERR=timedout`：当场就来）。
    bzajhcy8 开机 30 秒内报了两条「120 秒没回完」，不带「超时」，STALL_RE 认不出，正在等网络时没停下等、往下跳了。现在不到 120 秒的说
    「连接超时（N 秒，收到 …）」（`mse.js`）。签名桥那边的「12 秒无响应」同理会提前来，它本来就在 NET_RE 里。
  桌面测试台（桌面 UA，`INCIDENTS=1` 把 `Diag.incident` 换成打一行；`app-emu.mjs` 加了 `BLOCK_ERR`、`LS`）：断掉抖音 40 秒、8 秒时切到精选 → 精选底下「连不上抖音，网络通了会自己重试」，
  没有出事，43 秒通了、自己取回 12 条；断 80 秒 → 60 秒时「能上网」那句、传一份；`LS` 里先放一份今天的 → 「今天已经传过一份」、不传；连更新源一起断 → 「像是整个断网」、传一份；
  看着看着抖音和 CDN 以 ERR_TIMED_OUT 失败 → 「连接超时（0 秒…）」、第 2 条就停下等，通了接着放停下的那条。**电视上还没跑过。**
- **扫码页和内存**（2026-12-31，1.4.22）：fnk8tpy8（Tizen 5.5，1.4.21）三次、y3rrw5dv（5.5，1.4.15）一次，停在扫码页十几秒应用就没了，没退出、没藏起来。
  扫码页要在隐藏框里开整个官网登录页，参考电视（Tizen 9）上量**多占 79MB**（404 → 325），桌面约 80MB，一直不放；5.5 的电视放着片时常常只剩 20–100MB
  （telegram-tizen 的日志，4 台里 3 台最低 21–77MB）—— **多半是内存不够被系统杀掉，还没有直接证据**，下一份日志的「上一次」那行会说。
  不是 1.4.21 才有的（y3rrw5dv 是 1.4.15；旧版那些进扫码页的多数只停了 1–12 秒，说明不了什么）。做了两样：
  - 进扫码页时剩不到 200MB（`LOW_MEM`）就**先把视频管线真拆掉**（`Player.stop(true)`），0.8 秒后再开登录页。参考电视上照样量：只少了 16MB（330 → 314），
    15 秒后反而剩 419MB；二维码 5.9 秒出来（照旧 7.1 秒）；回到视频 1.8 秒（照旧 0.3 秒，所以内存够的电视不拆）。
  - **在扫码页每秒记一次**（`Diag.watch`）：还活着、内存剩多少、计时器两跳最长多隔多久、最后按的键，死在那里的话下次启动「上一次」那行接着说
    `；在扫码页待了 10 秒，最后活着 …，那时内存剩 18MB（进来时 150MB，最低 18MB），计时器两跳最长多隔 0.0 秒，最后按的是返回键（…）`。
    内存见底 = 被杀掉；内存还多、最后按的是返回键 = 观众自己关的；两样都不是 = 卡死或者崩溃。活着的话第 5、15、60 秒各记一行 `login: 进扫码页 N 秒：内存剩 …`。
  验证：`tools/diag-verify.mjs`（两项）、`zsh tools/deploy.sh --mem`。
  1.4.22 之后的第一批日志（2027-01-01）：jwva89a7（Tizen 6.0）剩 101–139MB，六次都先拆了管线，停在扫码页 18、16 秒，最低 71MB，没死；它等了那么久二维码也没出来
  （计时器两跳最长隔 5–6 秒，官网登录页太重；以前的 Tizen 6.0 是 17–21 秒）。g8ekhyex（5.5）进来时剩 271MB，没拆，41 秒没死。5.5 上内存紧的还没等到。
- **上一次是怎么结束的**（2026-12-13，1.4.16）：y3rrw5dv 里一次「新的一次启动」前面既没有「藏起来了」也没有「退出」—— 停在扫码登录页，42 秒后就是下一次启动，
  分不清崩溃、被系统杀掉还是那几行没存下来（这一圈 15 秒才存一次）。`diag.js` 在 localStorage（`dy.run.v1`）放一条小记录：启动时间、在哪（`app.js` 给的
  视图、标签 / 页、扫码页）、最后一次心跳（每 30 秒、每次 `setView`），退出（`Diag.ending("退出")`）、藏起来、为了换新版本重新加载（`update.js`）时写上；
  下次启动在「新的一次启动」后面说一行：`上一次: 没正常结束：没退出、没藏起来就没了（最后在 login，我，扫码页，最后一次心跳 11:10:04，14 秒前，开了 60 秒）`
  / `观众按两次返回键退出（…）` / `藏起来以后没再回来（藏起来时在 …，开了 N 秒，藏起来之后还活了 M 秒）` / `为了换上 1.4.16 重新加载（…）`。`diag-verify` 测了这几种。
- **观众退出、页面藏起来 / 回来各记一行**（2026-12-09）：三台 Tizen 9 在刚备好一个槽、刚进直播间之后几秒「新的一次启动」，分不清是崩溃、
  被系统关掉还是按了两次返回键。`退出: 观众按两次返回键退出（视图，标签）`、`页面: 藏起来了 / 回来了（离开了 N 秒）`，记完马上 `Diag.flush()`。
- **往 `Log.report()` 里放作者名、文案、昵称、合集名、页名、登录页上的字，一律包 `Diag.priv()`**：上传时换成「…」，收集器那边
  照样是原文。`diag-verify` 从源码里查 `Log.report` / `Diag.incident` / `R` / `pushPage` / `trouble` 的参数，卡着 `.desc`、`.author`、
  `.nickname`、`.title`、`Grid.name()`、`mix.name`、`body.slice`；sec_uid、uid、签名和指纹参数（`a_bogus`、`msToken`、`verifyFp`、
  `webid`……）、cookie 值由 `scrub()` 兜底，cookie 名字留着（account 那行判登录态要它）。视频 id 留着。
- **没有设置页**，开关和上传放在「我」：登录了是顶上那一排的两项（底下那行字写说明、这台电视的编号、上次上传的结果），没登录是
  二维码页最底下那一排（下键选中，左右换，确认做，上键 / 返回键取消；只在「我」的二维码页上，「关注」的没有）。按下去的回答是
  那行字变了，不弹提示。
- **从源码装的构建也传**（2026-10-23，照 bilibili 1.4.1：别人的源码构建出了事，一行都到不了我们这），和发布包一样传到 `diag.js` 的 `ENDPOINT`；
  自测构建不传，`DOUYIN_DIAG_TO=off` 不传（**这台开发机的 `~/.bilibili-tizen.conf` 里写着**，换电脑要补上），`DOUYIN_DIAG_TO=<地址>` 传到那里，
  `--diag` 没给地址（或是 off）就传到这台电脑的 :8097。**桌面浏览器（UA 里没有 Tizen）一律不传**：10-22 桌面测试台没拦接收端，
  跑写到一半的代码报的 `abSeek is not defined` 传上去两条，像两台新电视。`release.sh` 卡着 `ENDPOINT` 是 https、`DIAG_TO` 是空串。`diag.js` 排在 SCRIPTS 最前（`log.js` 一加载就用它）。
- **手动上传要日志里有点东西**（2026-11-14，1.4.8）：不到 5 行不传，那行字说「日志里还没什么东西（N 行）：用一会儿、遇到问题之后再传」。
  关着的时候不记，刚打开那一圈里只有「诊断日志=开」—— 11-07…14 十份手动上传里四份就只有这一行，都是没登录的人在二维码页最底下那一排
  先打开再按上传。按钮的位置没动（要按下键才走得到，不在默认焦点上）。`diag-verify` 卡着；`--diag` 自测打开之后先记几行再按上传。
- 测量（同一天）：电视 `--diag` 6 步全过（手动传、关掉缓冲清空、再开、造一次出事 8 秒后自动传、回推荐接着放），读回传上去的那份：
  作者名、文案全是「…」，签名参数、sec_uid 一个没有；完整 `--selftest` 26 步全过。电视登录着，二维码页那一排在桌面测试台
  （Playwright，抖音的请求全拦掉）里走过：签名桥起不来 → 「连不上抖音」自动传了一份，那一排的选中、上传、开关、返回键都对。
