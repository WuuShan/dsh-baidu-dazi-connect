/**
 * dsh-baidu-dazi-connect / client.js —— 浏览器半段
 *
 * 两个座位：
 *  1. `conversation.input.right`（出厂零占用）：只读积分胶囊，且只在会话选中百度搭子时出现；
 *  2. `settings.section` + `settings.section.icon`：设置 → 百度搭子，五个分栏
 *     账号 / 积分 / 模型 / 能力 / 诊断。照 dsh-connect-workbuddy 的分栏思路，
 *     但只放搭子真有的能力 —— 上游没给的倍率、我们没有的账号池自动换号，一律不做。
 *
 * 实践规则（照 DSH 插件实践）：不 require 任何 Harness 客户端包，markup/CSS 自带；
 * 颜色走 DSH 现行主题变量 --dsw-alias-*（见 client Theme token 清单）并有兜底值；浮层 portal 到 document.body；不碰别人的 DOM。
 * 数据全部来自插件自己的同源接口 /api/dumate/state，写操作走 /api/dumate/action。
 */
window.__ModuleLoader__.load({
  id: "dsh-baidu-dazi-connect",
  factory(require) {
    const React = require("react");
    const { createElement: h, useState, useEffect, useCallback, useRef } = React;

    const NS = "settings.dazi";
    const SECTION_ID = "dsh-baidu-dazi-connect";
    const COPY = {
      zh: {
        "nav.panel": "百度搭子",
        "capsule.title": "百度搭子积分",
        "capsule.unavailable": "搭子未就绪",
        "tab.status": "状态",
        "tab.accounts": "账号",
        "tab.credits": "积分详情",
        "tab.models": "上下文窗口",
        "tab.capabilities": "能力",
        "tab.doctor": "诊断",
        "page.title": "接入使用 百度搭子（DuMate）模型与积分",
        "page.subtitle": "在 DSH 中使用本机登录的百度搭子：模型目录与对话走搭子自己的云端模型网关，因此 App 不用开着；积分余额、积分包、每日签到与近 7 天消耗都是只读查询。插件不写搭子 App 的任何文件。",
        "accounts.hint": "这里列的是本机搭子登录过的账号档。选哪一个只影响本插件用谁的凭据；搭子 App 自己登录的是谁，插件不动。",
        "accounts.use": "使用",
        "accounts.inuse": "本插件在用",
        "accounts.appactive": "App 当前登录",
        "accounts.read": "读所有账号积分",
        "accounts.reading": "读取中…",
        "accounts.balance": "余额",
        "accounts.signed": "签到",
        "accounts.unusable": "Cookie 解不开：多半是 App 重装后换了密钥，需要在搭子里重新登录",
        "login.title": "登录方式",
        "login.subtitle": "这个插件不注册账号、不代你登录，只复用这台机器上已有的登录态。两条路，装完默认走第一条。",
        "login.auto": "自动（优先桌面版，拿不到再用手动导入）",
        "login.app": "只用桌面版 App",
        "login.manual": "只用手动导入 Cookie",
        "login.detected": "当前检测",
        "login.appYes": "找到桌面版登录态",
        "login.appNo": "没找到桌面版登录态",
        "login.manualHas": "手动导入",
        "login.manualUnits": "条 Cookie",
        "login.manualNone": "手动 Cookie：未导入",
        "login.keyBroken": "手动 Cookie：导入过，但本机密钥文件不可用（多半被同步盘截断或改写过），密文解不开。重新导入一次即可",
        "login.missing": "缺",
        "login.howto": "怎么取这两个 Cookie（不装桌面版时用）",
        "login.step1": "用浏览器登录 https://console.bce.baidu.com（用你搭子同一个百度账号）。",
        "login.step2": "按 F12 打开 DevTools → Application（应用）→ Cookies → 选中 https://console.bce.baidu.com。",
        "login.step3": "找到 bce-sessionid 与 bce-user-info 两行，把它们的 Value 复制下来。",
        "login.step4": "在下面的框里粘成 bce-sessionid=…; bce-user-info=… 的形式（也接受 JSON 数组或 cookies.txt）。",
        "login.httponly": "注意：bce-sessionid 是 HttpOnly，浏览器控制台里 document.cookie 读不到它，必须按上面从 DevTools 复制。",
        "login.placeholder": "粘在这里，例如：bce-sessionid=001d…; bce-user-info=\"2026-…|…\"",
        "login.import": "导入并验证",
        "login.clear": "清除手动 Cookie",
        "login.okPrefix": "已导入并验证通过（",
        "login.okSuffix": " 条）",
        "login.storage": "存法：Cookie 用随机密钥（AES-256-GCM）加密后写进 ~/.dsh/dazi-state.json，密钥单独放 ~/.dsh/dazi-cookies.key，明文只在内存里短暂存在、不写日志也不回传给页面。这和桌面版自己的保护水平一样：能挡住「备份/截图/贴日志时带出去」这类意外，挡不住能读你用户目录里这两个文件的程序。不想留就点清除。",
        "credits.available": "可用积分",
        "credits.granted": "积分合计（含已用）",
        "credits.usedTotal": "其中已用",
        "credits.24h": "24 小时消耗",
        "credits.7d": "7 天消耗",
        "credits.packages": "积分包",
        "credits.expire": "到期",
        "credits.longterm": "长期",
        "credits.bonus.signed": "今日已签到",
        "credits.bonus.unsigned": "今日未签到",
        "credits.bonus.claim": "领取今日签到",
        "credits.bonus.note": "签到会真实领取上游积分，一天一次；可点此按钮，也可在「能力」栏开启每天自动签到。",
        "credits.recent": "近 7 天消耗明细",
        "credits.refresh": "刷新",
        "models.hint": "勾选是即时生效的（不落「草稿」）：关掉的路由不会出现在模型选择器里。上下文窗口与图片能力都取自上游目录原值，插件不改。",
        "models.refresh": "重新读目录",
        "models.enabled": "启用",
        "models.image": "图片输入",
        "models.name": "自定义名",
        "models.real": "后端",
        "models.ctx": "上下文",
        "models.router": "自动路由别名：这一行不指向固定模型，每次请求由上游挑一个落",
        "models.reset": "恢复默认勾选",
        "models.resetNote": "清掉本插件记下的勾选、图片开关、显示名覆盖与自动签到开关；不动上游、不动 DSH 配置。",
        "models.realHint": "显示名 = 上游说的真实模型名 + 括号里中转站返回的 id。真实名只在这台机器真发过一次请求之后才知道（来自响应头），在那之前先显示 id 原文。",
        "models.observed": "探测时间",
        "models.thinking": "推理能力",
        "models.thinking.note": "来自上游目录的 thinking.mode 原值；可选档位要靠下面的「检测」真实探测才知道。",
        "models.probe": "检测推理档位",
        "models.probing": "检测中…",
        "models.probe.note": "检测会向该模型发送少量真实请求（按当前账号扣少量积分），宿主据此开放可选档位；只记录上游确实接受的档位，不编造。",
        "models.probe.validating": "可用档位",
        "models.probe.nonvalidating": "上游不接受档位参数",
        "models.probe.unknown": "未能确定（通道不可用或上游报错）",
        "models.probe.at": "检测于",
        "models.ratio.note": "个人版上游目录不提供逐模型积分倍率，插件不显示、也不编造。",
        "models.recommend": "推荐（按后端去重）",
        "models.recommendNote": "每个互不相同的后端只留一行（实测 glm-5、ernie-4.5-turbo-vl-32k、qwen2.5-vl-32b-instruct、deepseek-v4-flash-0731、deepseek-v41-flash 落的是同一个模型，全开着就是五个名字不同、行为一样的行）；同组留上下文窗口最大的，自动路由档位一律关。",
        "models.all": "全选",
        "models.none": "全不选",
        "models.inPicker": "选择器里",
        "cap.mode": "通道",
        "cap.mode.auto": "自动（先云端网关，拿不到 token 再退回本机 App 代理）",
        "cap.mode.gateway": "只用云端网关（App 可以完全不开）",
        "cap.mode.local": "只用 App 自带的本地代理（App 必须开着）",
        "cap.poll": "积分刷新间隔",
        "cap.autocheckin": "每天自动签到",
        "cap.autocheckin.note": "开启后插件每天替当前账号档领一次：先读状态，已签过的不重复领，所以重启也不会多领。关闭：不点按钮就什么都不会发生。默认关闭。",
        "cap.lastcheckin": "上次自动签到日期",
        "doctor.hint": "这一栏只读，存在的唯一理由是能整段贴进问题反馈。里面没有任何会改设置的控件。",
        "doctor.copy": "复制诊断 JSON",
        "doctor.copied": "已复制",
        "common.error": "读数失败",
        "common.actionFailed": "刚才那个操作没有生效",
        "common.loading": "读取中…",
        // 面板与零散标签：原先硬写成中文，导致英文界面下设置页是英文、点开胶囊却全是中文
        "panel.account": "账号",
        "panel.available": "可用积分",
        "panel.consumed24": "24 小时消耗",
        "panel.consumed7d": "7 天消耗",
        "panel.signed": "今日已签到",
        "panel.unsigned": "今日未签到",
        "panel.claim": "领取今日签到",
        "panel.refresh": "刷新",
        "panel.channelGateway": "通道：云端模型网关（搭子 App 不用开着）",
        "panel.channelLocal": "通道：本机搭子代理",
        "panel.channelNone": "两条通道都不通",
        "panel.tokenLeft": "网关 token 剩",
        "panel.tokenMinutes": "分钟",
        "panel.expiringSoon": "三天内过期",
        "panel.bonusTotal": "累计",
        "panel.bonusTimes": "次",
        "panel.bonusPoints": "分",
        "panel.noProfile": "本机没有账号档",
        "panel.channelUnavailable": "通道不可用",
        "models.colModel": "模型",
        "models.leaveEmpty": "留空 =",
        "cap.currentChannel": "当前通道",
        "cap.none": "无",
        "cap.never": "从未",
        "poll.m1": "1 分钟",
        "poll.m5": "5 分钟",
        "poll.m10": "10 分钟",
        "poll.m30": "30 分钟",
        "poll.h1": "60 分钟",
        "credits.unrecognized": "上游有积分包的状态字段读不懂，这些没有算进余额",
        "credits.expiredHeld": "另有已过期的包仍被上游标为可用，未计入余额",
        "login.inUseIs": "实际在用：",
        "login.inUseApp": "桌面版登录态",
        "login.inUseManual": "手动导入的 Cookie",
        "login.configuredAs": "配置选的是",
        "status.hint": "这一栏把个人版真实提供的东西和「看着有、其实没有」的东西当面摆在一起，全部只读。",
        "status.credit.title": "账号",
        "status.credit.account": "当前账号",
        "status.credit.granted": "积分合计（含已用）",
        "status.credit.available": "可用积分",
        "status.credit.used": "已用积分",
        "status.credit.expiring": "即将到期",
        "status.credit.expire": "积分包到期",
        "status.credit.period": "统计口径",
        "status.credit.periodValue": "合计/可用/已用来自当前积分包；消耗明细为近 7 天，签到为当日。",
        "status.model.title": "模型",
        "status.model.list": "选择器中的模型（勾选即出现）",
        "status.model.ctx": "上下文窗口",
        "status.model.thinking": "推理能力（上游标记）",
        "status.model.image": "图片输入",
        "status.model.none": "当前没有勾选任何模型",
        "status.missing.title": "个人版没有的能力",
        "status.missing.multiconfig": "多配置档位切换（个人版只有当前登录账号这一档）",
        "status.missing.autorenew": "自动续费/套餐档位管理（需到搭子 App 或控制台）",
        "status.missing.reasoning": "可选的推理强度档位（现在可在「上下文窗口」栏对每个模型真实检测）",
        "status.missing.admin": "账号管理员/多成员管理（个人版不适用）",
        "status.missing.verbose": "完整逐条用量流水（插件只展示近 7 天聚合与签到汇总）",
        "panel.daysLeft": "天",
        "panel.tooltipReady": "百度搭子积分",
        "panel.tooltipPrefix": "百度搭子",

      },
      en: {
        "nav.panel": "DuMate",
        "capsule.title": "DuMate credits",
        "capsule.unavailable": "DuMate unavailable",
        "tab.status": "Status",
        "tab.accounts": "Accounts",
        "tab.credits": "Credits",
        "tab.models": "Context windows",
        "tab.capabilities": "Capabilities",
        "tab.doctor": "Diagnostics",
        "page.title": "Baidu DuMate models and credits",
        "page.subtitle": "Use the DuMate account signed in on this machine from DSH. The catalog and chat go through DuMate's own cloud model gateway, so the app can stay closed; balances, packages, daily check-in and 7-day spend are read-only. The plugin never writes DuMate's files.",
        "accounts.hint": "Accounts this machine has signed into DuMate with. Picking one only changes which credentials this plugin uses; the app's own login is untouched.",
        "accounts.use": "Use",
        "accounts.inuse": "used by plugin",
        "accounts.appactive": "app's current login",
        "accounts.read": "Read every account's credits",
        "accounts.reading": "Reading…",
        "accounts.balance": "Balance",
        "accounts.signed": "Check-in",
        "accounts.unusable": "Cookies unreadable: the key file changed, sign in inside DuMate again",
        "login.title": "Sign-in method",
        "login.subtitle": "This plugin never registers an account and never signs in for you — it reuses the login state already on this machine. Two ways; the first is the default.",
        "login.auto": "Auto (prefer the desktop app, fall back to pasted cookies)",
        "login.app": "Desktop app only",
        "login.manual": "Pasted cookies only",
        "login.detected": "Detected",
        "login.appYes": "desktop login found",
        "login.appNo": "no desktop login found",
        "login.manualHas": "Pasted",
        "login.manualUnits": "cookies",
        "login.manualNone": "Pasted cookies: none",
        "login.keyBroken": "Pasted cookies: imported before, but this machine's key file is unreadable (likely truncated or rewritten by a sync client) so the ciphertext can't be opened. Paste them again.",
        "login.missing": "missing",
        "login.howto": "How to get those two cookies (if you don't install the app)",
        "login.step1": "Sign in at https://console.bce.baidu.com in a browser, with the same Baidu account DuMate uses.",
        "login.step2": "Press F12 → Application → Cookies → select https://console.bce.baidu.com.",
        "login.step3": "Copy the Value of the two rows bce-sessionid and bce-user-info.",
        "login.step4": "Paste them below as bce-sessionid=…; bce-user-info=… (a JSON array or cookies.txt also work).",
        "login.httponly": "Note: bce-sessionid is HttpOnly, so document.cookie in the console cannot see it — copy it from DevTools as above.",
        "login.placeholder": "Paste here, e.g. bce-sessionid=001d…; bce-user-info=\"2026-…|…\"",
        "login.import": "Import and verify",
        "login.clear": "Clear pasted cookies",
        "login.okPrefix": "Imported and verified (",
        "login.okSuffix": " cookies)",
        "login.storage": "How it is stored: the cookies are encrypted with a random AES-256-GCM key into ~/.dsh/dazi-state.json, the key lives separately in ~/.dsh/dazi-cookies.key, and plaintext exists only briefly in memory — never logged, never sent back to the page. That is the same protection level as the desktop app itself: it stops accidents like backups, screenshots or pasted logs, not a program that can already read both files in your user directory. Press clear if you would rather not keep it.",
        "credits.available": "Available credits",
        "credits.granted": "Total granted (incl. used)",
        "credits.usedTotal": "Used so far",
        "credits.24h": "Spend (24h)",
        "credits.7d": "Spend (7d)",
        "credits.packages": "Packages",
        "credits.expire": "Expires",
        "credits.longterm": "no expiry",
        "credits.bonus.signed": "Checked in today",
        "credits.bonus.unsigned": "Not checked in today",
        "credits.bonus.claim": "Claim daily check-in",
        "credits.bonus.note": "Claiming really grants upstream credits, once a day; press the button, or enable daily auto check-in in the Capabilities tab.",
        "credits.recent": "Last 7 days of spend",
        "credits.refresh": "Refresh",
        "models.hint": "Toggles apply immediately: a disabled route disappears from the picker. Context windows and image capability come straight from the upstream catalog.",
        "models.refresh": "Reload catalog",
        "models.enabled": "On",
        "models.image": "Image input",
        "models.name": "Custom name",
        "models.real": "Backend",
        "models.ctx": "Context",
        "models.router": "Auto-routing alias: this row is not a fixed model; the upstream picks one per request",
        "models.reset": "Reset toggles",
        "models.resetNote": "Clears what this plugin remembered: enable flags, image toggles, name overrides and auto check-in. Touches neither upstream nor DSH config.",
        "models.realHint": "Name = the real model the upstream reported, plus the relay's own id in parentheses. The real name is only known after this machine has actually sent one request (it comes from a response header); until then the id stands alone.",
        "models.observed": "Observed",
        "models.thinking": "Reasoning",
        "models.thinking.note": "Raw thinking.mode from the upstream catalog; selectable tiers must be discovered with the real probe below.",
        "models.probe": "Probe tiers",
        "models.probing": "Probing…",
        "models.probe.note": "Probing sends a few small real requests to that model (a few credits are charged to the current account); the host then enables the tiers the upstream actually accepts. Nothing is invented.",
        "models.probe.validating": "Accepted tiers",
        "models.probe.nonvalidating": "Upstream ignores tier parameter",
        "models.probe.unknown": "Undetermined (channel unavailable or upstream error)",
        "models.probe.at": "Probed at",
        "models.ratio.note": "The personal-edition catalog publishes no per-model credit multiplier; none is shown or invented.",
        "models.recommend": "Recommended (dedupe by backend)",
        "models.recommendNote": "Keeps one row per distinct backend — five ids (glm-5, ernie-4.5-turbo-vl-32k, qwen2.5-vl-32b-instruct, deepseek-v4-flash-0731, deepseek-v41-flash) measurably serve the same model, so enabling all five just gives the picker five differently named copies of one row. Within a group the largest context window wins; auto-routing tiers stay off.",
        "models.all": "Select all",
        "models.none": "Select none",
        "models.inPicker": "In picker",
        "cap.mode": "Channel",
        "cap.mode.auto": "Auto (cloud gateway first, fall back to the local app proxy)",
        "cap.mode.gateway": "Cloud gateway only (the app can stay closed)",
        "cap.mode.local": "Local app proxy only (the app must be running)",
        "cap.poll": "Credit refresh interval",
        "cap.autocheckin": "Daily auto check-in",
        "cap.autocheckin.note": "When on, the plugin claims once a day for the selected account: it reads the state first and never re-claims a day already signed, so a restart cannot double-claim. Off means nothing happens unless you press the button. Default off.",
        "cap.lastcheckin": "Last auto check-in date",
        "doctor.hint": "Read-only. This tab exists so the whole block can be pasted into a bug report; it holds no controls that change anything.",
        "doctor.copy": "Copy diagnostics JSON",
        "doctor.copied": "Copied",
        "common.error": "Read failed",
        "common.actionFailed": "That action did not take effect",
        "common.loading": "Loading…",
        "panel.account": "Account",
        "panel.available": "Available credits",
        "panel.consumed24": "Spend (24h)",
        "panel.consumed7d": "Spend (7d)",
        "panel.signed": "Checked in today",
        "panel.unsigned": "Not checked in today",
        "panel.claim": "Claim daily check-in",
        "panel.refresh": "Refresh",
        "panel.channelGateway": "Channel: cloud model gateway (app can stay closed)",
        "panel.channelLocal": "Channel: local app proxy",
        "panel.channelNone": "Neither channel is reachable",
        "panel.tokenLeft": "gateway token left",
        "panel.tokenMinutes": "min",
        "panel.expiringSoon": "Expiring within 3 days",
        "panel.bonusTotal": "Total",
        "panel.bonusTimes": "times",
        "panel.bonusPoints": "pts",
        "panel.noProfile": "No account profile on this machine",
        "panel.channelUnavailable": "Channel unavailable",
        "models.colModel": "Model",
        "models.leaveEmpty": "Empty =",
        "cap.currentChannel": "Current channel",
        "cap.none": "none",
        "cap.never": "never",
        "poll.m1": "1 min",
        "poll.m5": "5 min",
        "poll.m10": "10 min",
        "poll.m30": "30 min",
        "poll.h1": "60 min",
        "credits.unrecognized": "Some credit packages have an unrecognized status and are not counted in the balance",
        "credits.expiredHeld": "Some expired packages are still marked usable upstream and are not counted",
        "login.inUseIs": "Actually in use: ",
        "login.inUseApp": "desktop app session",
        "login.inUseManual": "manually imported cookies",
        "login.configuredAs": "configured as",
        "status.hint": "This tab puts what the personal edition really has next to what looks present but isn't. Read-only.",
        "status.credit.title": "Account",
        "status.credit.account": "Current account",
        "status.credit.granted": "Total granted (incl. used)",
        "status.credit.available": "Available credits",
        "status.credit.used": "Used credits",
        "status.credit.expiring": "Expiring soon",
        "status.credit.expire": "Package expiry",
        "status.credit.period": "Reporting window",
        "status.credit.periodValue": "Granted/available/used come from current packages; usage is last 7 days, check-in is today.",
        "status.model.title": "Models",
        "status.model.list": "Models in the picker (enabled ones)",
        "status.model.ctx": "Context window",
        "status.model.thinking": "Reasoning (upstream flag)",
        "status.model.image": "Image input",
        "status.model.none": "No model is enabled right now",
        "status.missing.title": "Not in the personal edition",
        "status.missing.multiconfig": "Multiple configuration profiles (only the signed-in account exists)",
        "status.missing.autorenew": "Auto-renew / plan-tier management (use the DuMate app or console)",
        "status.missing.reasoning": "Selectable reasoning-intensity tiers (you can now probe each model in the Context windows tab)",
        "status.missing.admin": "Account admin / multi-member management (N/A for personal)",
        "status.missing.verbose": "Full per-call usage log (only 7-day aggregates and check-in totals are shown)",
        "panel.daysLeft": "d",
        "panel.tooltipReady": "DuMate credits",
        "panel.tooltipPrefix": "Baidu DuMate",

      },
    };

    const num = v => {
      // Number(null) / Number("") 都是 0 —— 于是「没读到数」和「真的是 0 分」长得一模一样，
      // 胶囊会显示 DM · 0，用户以为积分用光了。缺值必须显示成占位符。
      if (v === null || v === undefined || v === "") return "—";
      const n = Number(v);
      return Number.isFinite(n) ? n.toLocaleString("zh-CN", { maximumFractionDigits: 2 }) : "—";
    };
    const fmtDate = sec => {
      const s = Number(sec);
      if (!s || s > 4102444800) return "";
      const d = new Date(s * 1000);
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    };
    const fmtTokens = n => {
      const v = Number(n);
      if (!Number.isFinite(v)) return "?";
      return v >= 1_000_000 ? `${(v / 1_000_000).toFixed(v % 1_000_000 ? 2 : 0)}M` : v >= 1000 ? `${Math.round(v / 1000)}K` : String(v);
    };

    const style = {
      pill: {
        display: "inline-flex", alignItems: "center", gap: 6,
        height: 24, padding: "0 9px", borderRadius: 999,
        border: "1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.35))",
        background: "var(--dsw-alias-bg-layer-1, rgba(128,128,128,.08))",
        color: "var(--dsw-alias-label-primary, inherit)",
        fontSize: 12, lineHeight: "22px", cursor: "pointer", whiteSpace: "nowrap",
      },
      dot: ok => ({ width: 7, height: 7, borderRadius: "50%", background: ok ? "var(--dsw-alias-state-success-primary, #2ea36b)" : "var(--dsw-alias-state-warn-primary, #d8a13a)" }),
      mask: { position: "fixed", inset: 0, zIndex: 1200, background: "rgba(0,0,0,.28)", display: "flex", alignItems: "center", justifyContent: "center" },
      card: {
        width: "min(560px, 92vw)", maxHeight: "82vh", overflowY: "auto",
        background: "var(--dsw-alias-bg-overlay, #fff)", color: "var(--dsw-alias-label-primary, #222)",
        border: "1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.3))",
        borderRadius: 12, padding: "14px 16px", fontSize: 13, lineHeight: 1.5, boxShadow: "0 18px 48px rgba(0,0,0,.24)",
      },
      page: { fontSize: 13, lineHeight: 1.55, color: "var(--dsw-alias-label-primary, #222)", maxWidth: 760, padding: "4px 2px 24px" },
      h1: { fontSize: 17, fontWeight: 700, margin: "2px 0 6px" },
      sub: { fontSize: 12, opacity: .72, margin: "0 0 14px" },
      tabs: { display: "flex", gap: 18, borderBottom: "1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.28))", marginBottom: 14 },
      tab: active => ({
        padding: "6px 2px 8px", cursor: "pointer", fontSize: 13, fontWeight: active ? 650 : 450,
        color: active ? "var(--dsw-alias-label-primary, #222)" : "var(--dsw-alias-label-secondary, rgba(128,128,128,.85))",
        borderBottom: active ? "2px solid var(--dsw-alias-brand-primary, #3b82f6)" : "2px solid transparent",
        marginBottom: -1,
      }),
      section: { border: "1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.28))", borderRadius: 10, padding: "12px 14px", marginBottom: 12 },
      sectionTitle: { fontWeight: 650, marginBottom: 4 },
      hint: { fontSize: 11.5, opacity: .7, margin: "2px 0 10px" },
      row: { display: "flex", justifyContent: "space-between", gap: 12, padding: "3px 0" },
      label: { opacity: .68 },
      big: { fontSize: 22, fontWeight: 700, letterSpacing: ".2px" },
      btn: {
        height: 26, padding: "0 12px", borderRadius: 7, cursor: "pointer", fontSize: 12,
        border: "1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.35))",
        background: "var(--dsw-alias-bg-layer-1, rgba(128,128,128,.08))", color: "var(--dsw-alias-label-primary, inherit)",
      },
      // 文字色必须用 brand-primary-invert：DSH 暗色主题的 brand-primary 近白(#f9fafb)，
      // 写死 #fff 会白底白字。invert token 与主色成对，明暗两套主题都保证可读。
      btnPrimary: { height: 26, padding: "0 12px", borderRadius: 7, cursor: "pointer", fontSize: 12, border: "1px solid transparent", background: "var(--dsw-alias-brand-primary, #3b82f6)", color: "var(--dsw-alias-brand-primary-invert, #fff)" },
      modelRow: { display: "grid", gridTemplateColumns: "22px minmax(150px,1fr) 78px 84px 1fr", gap: 8, alignItems: "center", padding: "4px 0" },
      small: { fontSize: 11, opacity: .62 },
      mono: { fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace", fontSize: 11.5, whiteSpace: "pre-wrap", wordBreak: "break-all" },
      input: {
        height: 24, fontSize: 12, padding: "0 6px", borderRadius: 6, width: "100%",
        border: "1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.35))",
        background: "var(--dsw-alias-bg-layer-1, rgba(128,128,128,.06))", color: "inherit",
      },
      select: { height: 26, fontSize: 12, borderRadius: 6, padding: "0 6px", border: "1px solid var(--dsw-alias-border-l2, rgba(128,128,128,.35))", background: "var(--dsw-alias-bg-overlay, #fff)", color: "inherit" },
    };

    async function readState(view) {
      // view：把浏览器这边的可见性判定回报给宿主，/dazi doctor 才说得出「为什么没出现」。
      const q = view ? `?view=${encodeURIComponent(view)}` : "";
      const res = await fetch(`/api/dumate/state${q}`, { credentials: "same-origin", headers: { accept: "application/json" } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.json();
    }
    async function postAction(body) {
      const res = await fetch("/api/dumate/action", {
        method: "POST", headers: { "Content-Type": "application/json" }, credentials: "same-origin", body: JSON.stringify(body),
      });
      const json = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
      if (!res.ok || json.ok === false) throw new Error(json.error || `HTTP ${res.status}`);
      return json;
    }

    /** 两个座位共用的一份数据 + 一套动作，避免卡片和设置页各读各的。 */
    function useDumate(viewRef) {
      const [state, setState] = useState(null);
      const [busy, setBusy] = useState(false);
      const [error, setError] = useState(null);
      // 读请求有两个源头（轮询 + 打开面板）再加动作后的自读，**没有任何一方知道对方在飞**。
      // 没有序号保护时，先发的请求后回来会把新状态整片盖回去：实测面板先显示新余额，
      // 几秒后被挂载时那个旧响应覆盖成旧值。这里让「最后发起那一次」才有资格写 state。
      const seqRef = useRef(0);

      const reload = useCallback(async (quiet = true) => {
        const my = ++seqRef.current;
        try {
          const next = await readState(viewRef?.current ? String(viewRef.current) : "");
          if (my !== seqRef.current) return; // 已经有更晚发起的读取，丢弃这次
          setState(next);
          setError(next?.creditError ?? null);
        } catch (e) {
          if (my !== seqRef.current) return;
          setError(String(e?.message ?? e));
        } finally {
          // busy 只由**最新那一次**清，否则旧请求先完会把还在飞的按钮放开
          if (!quiet && my === seqRef.current) setBusy(false);
        }
      }, [viewRef]);

      const run = useCallback(async (body, quiet = true) => {
        if (!quiet) setBusy(true);
        const my = ++seqRef.current;
        try {
          const json = await postAction(body);
          if (my !== seqRef.current) return json; // 有更新的动作/读取在写，这次的结果不再覆盖
          if (json.state) setState(json.state);
          else await reload(true);
          setError(null);
          return json;
        } catch (e) {
          if (my === seqRef.current) setError(String(e?.message ?? e));
          return { ok: false, error: String(e?.message ?? e) };
        } finally {
          if (!quiet && my === seqRef.current) setBusy(false);
        }
      }, [reload]);

      return { state, setState, busy, error, setError, reload, run };
    }

    // <!--GATE-START：胶囊可见性的纯判定；tests/pill-visibility.test.mjs 会把这段抠出来直接测-->
    /**
     * 当前会话选中的 provider id。
     * `next` 是刚提交还没落地的选择，`lastUsed` 是已生效的 —— 优先看 next，
     * 这样「刚切到百度搭子」的那一帧胶囊就该出现（照 dsh-connect-workbuddy 的判定）。
     */
    function selectedProviderOf(projection) {
      const provider = (projection?.next ?? projection?.lastUsed)?.provider;
      return typeof provider === "string" && provider !== "" ? provider : null;
    }

    /**
     * 只有会话选中本插件的 provider 时才显示读数；别的模型一律不出现，
     * 也不启动轮询 —— 用其它 provider 的人不该看到一串和自己计费无关的数字，
     * 也不该为此每几分钟打一次上游。
     */
    function shouldShowPill(projection, providerIds) {
      const provider = selectedProviderOf(projection);
      return provider !== null && Array.isArray(providerIds) && providerIds.includes(provider);
    }
    // <!--GATE-END-->

    /* ---------------------------------------------------------------- 设置页：五个分栏 */

    function StatusTab({ t, state }) {
      // 「状态」只做一件事：把个人版真有的，和参照产品有、但这里没有的，当面摆在一起。
      // 全部取自已有 state，不发任何新请求、不放任何写控件。
      const credit = state?.credit;
      const enabledModels = (state?.models ?? []).filter(m => m.enabled);
      const channelLabel = state?.channelKind === "gateway" ? t("panel.channelGateway")
        : state?.channelKind === "local" ? t("panel.channelLocal") : t("panel.channelNone");
      return h("div", null,
        h("div", { style: style.hint }, t("status.hint")),
        h("div", { style: style.section },
          h("div", { style: style.sectionTitle }, t("status.credit.title")),
          h("div", { style: style.row }, h("span", { style: style.label }, t("status.credit.account")), h("span", null, credit?.account || state?.account || "—")),
          h("div", { style: style.row }, h("span", { style: style.label }, t("status.credit.granted")), h("span", null, num(credit?.grantedTotal))),
          h("div", { style: style.row }, h("span", { style: style.label }, t("status.credit.available")), h("span", null, num(credit?.available))),
          h("div", { style: style.row }, h("span", { style: style.label }, t("status.credit.used")), h("span", null, num(credit?.usedTotal))),
          (credit?.expiringSoon ?? []).length ? h("div", { style: { ...style.row, color: "var(--dsw-alias-state-warn-primary, #b8860b)" } },
            h("span", { style: style.label }, t("status.credit.expiring")),
            h("span", null, credit.expiringSoon.map(p => `${num(p.remain)}（${p.daysLeft} ${t("panel.daysLeft")}）`).join("、"))) : null,
          (credit?.packages ?? []).length ? h("div", { style: { marginTop: 6 } }, credit.packages.map(p => h("div", { key: p.packageId, style: style.row },
            h("span", { style: style.label }, `${p.packageType} / ${p.source}`),
            h("span", null, t("status.credit.expire") + " " + (p.expireDate > 4102444800 ? t("credits.longterm") : fmtDate(p.expireDate)))))) : null,
          h("div", { style: style.small }, `${t("status.credit.period")}：${t("status.credit.periodValue")}`)),
        h("div", { style: style.section },
          h("div", { style: style.sectionTitle }, t("status.model.title")),
          h("div", { style: style.small }, channelLabel),
          h("div", { style: style.sectionTitle, marginTop: 6 }, t("status.model.list")),
          h("div", { style: style.small }, t("models.ratio.note")),
          enabledModels.length === 0 ? h("div", { style: style.small }, t("status.model.none")) : null,
          enabledModels.map(m => h("div", { key: m.key, style: { ...style.row, flexWrap: "wrap" } },
            h("span", null, m.displayName || m.key),
            h("span", { style: style.small },
              `${t("status.model.ctx")} ${fmtTokens(m.contextInput ?? m.context)} · ${t("status.model.thinking")} ${m.thinkingMode || "—"} · ${t("status.model.image")} ${m.imageInput ? "✓" : "—"}`,
              m.reasoningProbe?.validation === "validating" && (m.reasoningProbe.efforts ?? []).length
                ? h("div", { style: style.small }, `${t("models.probe.validating")}: ${m.reasoningProbe.efforts.join(" / ")}`)
                : null))),
          h("div", { style: style.small }, t("models.thinking.note"))),
        h("div", { style: style.section },
          h("div", { style: style.sectionTitle }, t("status.missing.title")),
          [t("status.missing.multiconfig"), t("status.missing.autorenew"), t("status.missing.reasoning"),
            t("status.missing.admin"), t("status.missing.verbose")]
            .map((label, i) => h("div", { key: i, style: style.small }, `· ${label}`))));
    }

    function AccountsTab({ t, state, busy, run }) {
      const profiles = state?.profiles ?? [];
      const accounts = state?.accounts;
      const login = state?.login ?? null;
      const rowOf = id => (accounts?.rows ?? []).find(r => r.profileId === id);
      const [paste, setPaste] = useState("");
      const [notice, setNotice] = useState(null);

      async function doImport() {
        // 不能在这里调 setBusy —— 它是 useDumate 的局部名，不在本组件作用域。
        // 而 doImport 是 async，ReferenceError 会变成未捕获 rejection：按钮看起来完全没反应。
        // `run(body, false)` 自己会置 busy / 清 busy（见 useDumate），这里什么都不用做。
        const r = await run({ action: "login", kind: "import", text: paste }, false);
        if (r.ok) { setNotice({ ok: true, text: `${t("login.okPrefix")}${r.count}${t("login.okSuffix")} ${r.note || ""}` }); setPaste(""); }
        else setNotice({ ok: false, text: r.error || t("common.error") });
      }

      return h("div", null,
        // ---- 登录方式（两条路）----
        h("div", { style: style.section },
          h("div", { style: style.sectionTitle }, t("login.title")),
          h("div", { style: style.hint }, t("login.subtitle")),
          h("div", { style: { display: "flex", gap: 8, flexWrap: "wrap", margin: "6px 0 10px" } },
            [["auto", t("login.auto")], ["app", t("login.app")], ["manual", t("login.manual")]].map(([v, label]) => h("label", { key: v, style: { display: "flex", alignItems: "center", gap: 5, cursor: "pointer" } },
              h("input", {
                type: "radio", name: "dazi-auth-source", value: v,
                checked: (login?.authSource ?? "auto") === v, disabled: busy,
                onChange: () => run({ action: "login", kind: "source", value: v }, false),
              }), h("span", null, label)))),
          h("div", { style: style.small },
            `${t("login.detected")}：${login?.app?.available ? t("login.appYes") : t("login.appNo")}`,
            login?.manual?.present
              ? ` · ${t("login.manualHas")} ${login.manual.count} ${t("login.manualUnits")}${login.manual.sufficient ? "" : `（${t("login.missing")} ${login.manual.missing.join("、")}）`}`
              : ` · ${login?.manual?.state === "key-missing" || login?.manual?.state === "cipher-undecryptable"
                  ? t("login.keyBroken")
                  : t("login.manualNone")}`,
            // 配置值与实际生效值不一致时，一定要说出来 —— 否则用户以为换了账号
            login?.inUse && login.inUse !== login.authSource
              ? h("div", { style: { ...style.small, color: "var(--dsw-alias-state-warn-primary, #b8860b)", marginTop: 4 } },
                  `${t("login.inUseIs")} ${login.inUse === "app" ? t("login.inUseApp") : login.inUse === "manual" ? t("login.inUseManual") : t("cap.none")}（${t("login.configuredAs")} ${login.authSource}）`)
              : null),
          h("details", { style: { margin: "8px 0 0" } },
            h("summary", { style: { cursor: "pointer", fontSize: 12 } }, t("login.howto")),
            h("ol", { style: { margin: "6px 0 0", paddingLeft: 18, fontSize: 11.5, lineHeight: 1.7, opacity: .82 } },
              h("li", null, t("login.step1")),
              h("li", null, t("login.step2")),
              h("li", null, t("login.step3")),
              h("li", null, t("login.step4"))),
            h("div", { style: { ...style.small, marginTop: 6, color: "var(--dsw-alias-state-warn-primary, #b8860b)" } }, t("login.httponly"))),
          h("textarea", {
            style: { ...style.input, height: 62, resize: "vertical", fontFamily: "ui-monospace, Menlo, Consolas, monospace", padding: 6 },
            placeholder: t("login.placeholder"), value: paste, spellCheck: false, autoComplete: "off",
            onChange: e => setPaste(e.target.value),
          }),
          h("div", { style: { display: "flex", gap: 8, marginTop: 6, alignItems: "center", flexWrap: "wrap" } },
            h("button", { style: style.btnPrimary, disabled: busy || !paste.trim(), onClick: () => doImport() }, t("login.import")),
            login?.manual?.present ? h("button", { style: style.btn, disabled: busy, onClick: () => run({ action: "login", kind: "clear" }, false) }, t("login.clear")) : null,
            notice ? h("span", { style: { ...style.small, color: notice.ok ? "var(--dsw-alias-state-success-primary, #2ea36b)" : "var(--dsw-alias-state-error-primary, #d33)" } }, notice.text) : null),
          h("div", { style: { ...style.hint, marginTop: 6 } }, t("login.storage"))),
        // ---- 账号档 ----
        h("div", { style: style.hint }, t("accounts.hint")),
        profiles.length === 0 ? h("div", { style: style.small }, state?.reasons?.join("；") || t("panel.noProfile")) : null,
        profiles.map(p => {
          const acc = rowOf(p.profileId);
          const selected = p.selected || (!state?.profiles.some(q => q.selected) && p.active);
          return h("div", { key: p.profileId, style: { ...style.section, padding: "10px 12px" } },
            h("div", { style: { display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" } },
              h("span", { style: style.dot(p.usable) }),
              h("strong", null, p.displayName),
              p.active ? h("span", { style: style.small }, t("accounts.appactive")) : null,
              selected ? h("span", { style: { ...style.small, color: "var(--dsw-alias-brand-primary, #3b82f6)" } }, t("accounts.inuse")) : null,
              h("span", { style: { flex: 1 } }),
              acc?.available !== undefined ? h("span", { style: { fontWeight: 650 } }, `${t("accounts.balance")} ${num(acc.available)}`) : null,
              acc?.bonus ? h("span", { style: style.small }, `${t("accounts.signed")} ${acc.bonus.todaySigned ? "✓" : "—"}`) : null,
              selected ? null : h("button", {
                style: style.btn, disabled: busy || !p.usable,
                onClick: () => run({ action: "knobs", activeProfileId: p.profileId }, false),
              }, t("accounts.use"))),
            p.usable ? null : h("div", { style: { ...style.small, marginTop: 6, color: "var(--dsw-alias-state-error-primary, #d33)" } }, t("accounts.unusable")),
            acc?.error ? h("div", { style: { ...style.small, marginTop: 6 } }, acc.error) : null,
            acc?.packages?.length ? h("div", { style: { marginTop: 6 } }, acc.packages.map((q, i) => h("div", { key: i, style: style.row },
              h("span", { style: style.label }, `${q.type} / ${q.source}`),
              h("span", null, `${num(q.remain)} / ${num(q.total)} · ${q.expireDate > 4102444800 ? t("credits.longterm") : fmtDate(q.expireDate)}`)))) : null);
        }),
        h("div", { style: { display: "flex", gap: 8, marginTop: 4 } },
          h("button", { style: style.btnPrimary, disabled: busy || !profiles.length, onClick: () => run({ action: "accounts" }, false) },
            busy ? t("accounts.reading") : (accounts ? t("credits.refresh") : t("accounts.read"))),
          accounts?.at ? h("span", { style: { ...style.small, alignSelf: "center" } }, new Date(accounts.at).toLocaleTimeString("zh-CN")) : null));
    }

    function CreditsTab({ t, state, busy, error, run, reload }) {
      const credit = state?.credit;
      return h("div", null,
        h("div", { style: { display: "flex", gap: 8, marginBottom: 10 } },
          h("button", { style: style.btn, disabled: busy, onClick: () => reload(false) }, t("credits.refresh"))),
        error ? h("div", { style: { ...style.small, color: "var(--dsw-alias-state-error-primary, #d33)", marginBottom: 8 } }, `${t("common.error")}：${error}`) : null,
        !credit ? h("div", { style: style.small }, t("common.loading")) : h("div", null,
          h("div", { style: style.section },
            h("div", { style: style.row }, h("span", { style: style.label }, t("panel.account")), h("span", null, credit.account || "—")),
            h("div", { style: { ...style.row, fontSize: 20, fontWeight: 700 } },
              h("span", { style: style.label }, t("credits.available")), h("span", null, num(credit.available))),
            credit.grantedTotal !== undefined ? h("div", { style: style.row }, h("span", { style: style.label }, t("credits.granted")), h("span", null, num(credit.grantedTotal))) : null,
            credit.usedTotal !== undefined ? h("div", { style: style.row }, h("span", { style: style.label }, t("credits.usedTotal")), h("span", null, num(credit.usedTotal))) : null,
            h("div", { style: style.row }, h("span", { style: style.label }, t("credits.24h")), h("span", null, num(credit.consumed24h))),
            h("div", { style: style.row }, h("span", { style: style.label }, t("credits.7d")), h("span", null, num(credit.consumed7d))),
            credit.expiringSoon?.length ? h("div", { style: { ...style.row, color: "var(--dsw-alias-state-warn-primary, #b8860b)" } },
              h("span", null, t("panel.expiringSoon")), h("span", null, credit.expiringSoon.map(p => `${num(p.remain)}（${p.daysLeft} ${t("panel.daysLeft")}）`).join("、"))) : null),
          // 余额可能不完整这件事，必须显示在余额旁边而不是只在诊断页
          credit.unrecognizedStatus?.length ? h("div", { style: { ...style.row, color: "var(--dsw-alias-state-warn-primary, #b8860b)" } },
            h("span", { style: style.label }, t("credits.unrecognized")), h("span", null, credit.unrecognizedStatus.join("、"))) : null,
          credit.expiredHeld > 0 ? h("div", { style: { ...style.row, color: "var(--dsw-alias-state-warn-primary, #b8860b)" } },
            h("span", { style: style.label }, t("credits.expiredHeld")), h("span", null, num(credit.expiredHeld))) : null,
          h("div", { style: style.section },
            h("div", { style: style.sectionTitle }, t("credits.packages")),
            (credit.packages ?? []).map(p => h("div", { key: p.packageId, style: style.row },
              h("span", { style: style.label }, `${p.packageType} / ${p.source}`),
              h("span", null, `${num(p.remain)} / ${num(p.total)} · ${t("credits.expire")} ${p.expireDate > 4102444800 ? t("credits.longterm") : fmtDate(p.expireDate)}`)))),
          h("div", { style: style.section },
            h("div", { style: { display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" } },
              h("strong", null, credit.bonus ? (credit.bonus.todaySigned ? t("credits.bonus.signed") : t("credits.bonus.unsigned")) : t("common.loading")),
              credit.bonus ? h("span", { style: style.small }, `${t("panel.bonusTotal")} ${credit.bonus.totalTimes} ${t("panel.bonusTimes")} / ${num(credit.bonus.totalPoints)} ${t("panel.bonusPoints")}`) : null,
              h("span", { style: { flex: 1 } }),
              credit.bonus?.todaySigned ? null : h("button", { style: style.btnPrimary, disabled: busy, onClick: () => run({ action: "claim" }, false) }, t("credits.bonus.claim"))),
            h("div", { style: { ...style.hint, marginTop: 6 } }, t("credits.bonus.note"))),
          (credit.recentUsage ?? []).length ? h("div", { style: style.section },
            h("div", { style: style.sectionTitle }, t("credits.recent")),
            credit.recentUsage.map((r, i) => h("div", { key: i, style: style.row },
              h("span", { style: style.label }, `${new Date((r.at || 0) * 1000).toLocaleString("zh-CN")} · ${r.kind}${r.conversation ? ` · ${r.conversation}` : ""}`),
              h("span", null, num(r.points))))) : null));
    }

    function ModelsTab({ t, state, busy, run }) {
      const models = state?.models ?? [];
      const [probingKey, setProbingKey] = useState(null);
      const doProbe = async key => {
        setProbingKey(key);
        try { await run({ action: "probeReasoning", key }, false); }
        finally { setProbingKey(null); }
      };
      const probeText = p => {
        if (!p) return t("models.probe");
        if (p.validation === "validating") return `${t("models.probe.validating")}: ${(p.efforts ?? []).join(" / ") || "—"}${p.at ? ` · ${t("models.probe.at")} ${new Date(p.at).toLocaleString("zh-CN")}` : ""}`;
        if (p.validation === "non-validating") return `${t("models.probe.nonvalidating")}${p.at ? ` · ${new Date(p.at).toLocaleString("zh-CN")}` : ""}`;
        return t("models.probe.unknown");
      };
      return h("div", null,
        h("div", { style: style.hint }, t("models.hint")),
        h("div", { style: style.hint }, t("models.ratio.note")),
        h("div", { style: style.hint }, t("models.thinking.note")),
        h("div", { style: style.hint }, t("models.probe.note")),
        h("div", { style: style.hint }, t("models.realHint"),
          state?.realNamesObservedAt ? ` · ${t("models.observed")} ${new Date(state.realNamesObservedAt).toLocaleString("zh-CN")}` : ""),
        h("div", { style: { display: "flex", gap: 8, marginBottom: 10, flexWrap: "wrap" } },
          h("button", { style: style.btnPrimary, disabled: busy, title: t("models.recommendNote"), onClick: () => run({ action: "defaults", kind: "recommended" }, false) }, t("models.recommend")),
          h("button", { style: style.btn, disabled: busy, onClick: () => run({ action: "defaults", kind: "all" }, false) }, t("models.all")),
          h("button", { style: style.btn, disabled: busy, onClick: () => run({ action: "defaults", kind: "none" }, false) }, t("models.none")),
          h("button", { style: style.btn, disabled: busy, onClick: () => run({ action: "refresh" }, false) }, t("models.refresh")),
          h("button", { style: style.btn, disabled: busy, title: t("models.resetNote"), onClick: () => run({ action: "reset" }, false) }, t("models.reset")),
          h("span", { style: { ...style.small, alignSelf: "center" } }, `${t("models.inPicker")} ${state?.pickerCount ?? "?"} / ${models.length} · ${state?.catalogSource ?? "?"}`)),
        models.length === 0 ? h("div", { style: style.small }, "—") : null,
        h("div", { style: style.section },
          h("div", { style: { ...style.modelRow, ...style.small, fontWeight: 650 } },
            h("span", null, t("models.enabled")), h("span", null, t("models.colModel")), h("span", null, t("models.ctx")), h("span", null, t("models.image")), h("span", null, t("models.name"))),
          models.map(m => h("div", { key: m.key, style: style.modelRow },
            h("input", { type: "checkbox", checked: m.enabled, onChange: () => run({ action: "model", key: m.key, enabled: !m.enabled }) }),
            // 主名已经是「真实模型名 (中转站 id)」，不再另打一遍 key
            h("span", null, m.displayName,
              m.isRouter ? h("div", { style: style.small }, t("models.router")) : null),
            h("span", { style: style.small }, fmtTokens(m.contextInput ?? m.context),
              m.thinkingMode ? h("div", { style: style.small, title: t("models.thinking") }, `${t("models.thinking")}: ${m.thinkingMode}`) : null),
            h("input", { type: "checkbox", checked: !!m.imageInput, onChange: () => run({ action: "model", key: m.key, imageInput: !m.imageInput }) }),
            h("div", null,
              // 输入框只放「你自己起的覆盖名」；上游给的名字走文字，不混进可编辑框
              h("input", {
                style: style.input,
                placeholder: m.nameSource === "override" ? "" : `${t("models.leaveEmpty")} ${m.displayName}`,
                defaultValue: m.nameSource === "override" ? m.displayName : "",
                onBlur: e => { const value = e.target.value.trim(); const current = m.nameSource === "override" ? m.displayName : ""; if (value !== current) run({ action: "name", key: m.key, displayName: value }); },
              }),
              m.realModel ? h("div", { style: style.small }, `${t("models.real")}: ${m.realModel}`) : null,
              m.isRouter ? null : h("div", { style: { display: "flex", gap: 6, alignItems: "center", marginTop: 4, flexWrap: "wrap" } },
                h("button", {
                  style: style.btn, disabled: busy || probingKey !== null,
                  title: t("models.probe.note"),
                  onClick: () => doProbe(m.key),
                }, probingKey === m.key ? t("models.probing") : t("models.probe")),
                m.reasoningProbe ? h("span", { style: style.small }, probeText(m.reasoningProbe)) : null))))));
    }

    function CapabilitiesTab({ t, state, busy, run }) {
      const mode = state?.mode ?? "auto";
      const poll = state?.pollIntervalMs ?? 300000;
      return h("div", null,
        h("div", { style: style.section },
          h("div", { style: style.sectionTitle }, t("cap.mode")),
          h("select", {
            style: style.select, value: mode, disabled: busy,
            onChange: e => run({ action: "knobs", mode: e.target.value }, false),
          },
            h("option", { value: "auto" }, t("cap.mode.auto")),
            h("option", { value: "gateway" }, t("cap.mode.gateway")),
            h("option", { value: "local" }, t("cap.mode.local"))),
          h("div", { style: { ...style.hint, marginTop: 6 } }, `${t("cap.currentChannel")}：${state?.channelKind ?? t("cap.none")} · ${state?.baseURL ?? "-"}`)),
        h("div", { style: style.section },
          h("div", { style: style.sectionTitle }, t("cap.poll")),
          h("select", {
            style: style.select, value: String(poll), disabled: busy,
            onChange: e => run({ action: "knobs", pollIntervalMs: Number(e.target.value) }, false),
          }, [[60000, t("poll.m1")], [300000, t("poll.m5")], [600000, t("poll.m10")], [1800000, t("poll.m30")], [3600000, t("poll.h1")]]
            .map(([ms, label]) => h("option", { key: ms, value: String(ms) }, label)))),
        h("div", { style: style.section },
          h("label", { style: { display: "flex", alignItems: "center", gap: 8, cursor: "pointer" } },
            h("input", { type: "checkbox", checked: !!state?.autoCheckIn, disabled: busy, onChange: () => run({ action: "knobs", autoCheckIn: !state?.autoCheckIn }, false) }),
            h("strong", null, t("cap.autocheckin"))),
          h("div", { style: { ...style.hint, marginTop: 6 } }, t("cap.autocheckin.note")),
          h("div", { style: style.small }, `${t("cap.lastcheckin")}：${state?.lastAutoCheckInDate || t("cap.never")}`)));
    }

    function DoctorTab({ t, state, copied, setCopied }) {
      const payload = {
        at: new Date().toISOString(),
        ok: state?.ok, mode: state?.mode, channelKind: state?.channelKind, baseURL: state?.baseURL,
        reasons: state?.reasons, gatewayToken: state?.gatewayToken, hostView: state?.hostView,
        account: state?.account, profiles: (state?.profiles ?? []).map(p => ({ name: p.displayName, active: p.active, usable: p.usable, selected: p.selected })),
        enabledModels: (state?.models ?? []).filter(m => m.enabled).length, totalModels: (state?.models ?? []).length,
        catalogSource: state?.catalogSource, creditError: state?.creditError, lastUpstreamError: state?.lastUpstreamError,
        knobs: { mode: state?.mode, pollIntervalMs: state?.pollIntervalMs, autoCheckIn: state?.autoCheckIn },
        stateFile: state?.stateFile,
      };
      const json = JSON.stringify(payload, null, 1);
      return h("div", null,
        h("div", { style: style.hint }, t("doctor.hint")),
        h("div", { style: { display: "flex", gap: 8, marginBottom: 10 } },
          h("button", {
            style: style.btn,
            onClick: async () => {
              try { await navigator.clipboard.writeText(json); setCopied(true); setTimeout(() => setCopied(false), 1500); } catch { /* 剪贴板不可用时下面就是全文 */ }
            },
          }, copied ? t("doctor.copied") : t("doctor.copy"))),
        (state?.checks ?? []).map(row => h("div", { key: String(row[0]), style: style.row },
          h("span", { style: style.label }, row[0]), h("span", null, String(row[1])))),
        h("pre", { style: { ...style.mono, marginTop: 10 } }, json));
    }

    function SettingsPage(props) {
      const t = withT(props);
      const { state, busy, error, reload, run } = useDumate();
      const [tab, setTab] = useState("accounts");
      const [copied, setCopied] = useState(false);
      useEffect(() => { void reload(false); }, [reload]);

      const tabs = [["status", t("tab.status")], ["accounts", t("tab.accounts")], ["credits", t("tab.credits")], ["models", t("tab.models")], ["capabilities", t("tab.capabilities")], ["doctor", t("tab.doctor")]];
      return h("div", { style: style.page },
        h("div", { style: style.h1 }, t("page.title")),
        h("div", { style: style.sub }, t("page.subtitle")),
        state && !state.ok ? h("div", { style: { ...style.section, borderColor: "var(--dsw-alias-state-warn-primary, #d8a13a)" } },
          h("div", { style: { fontWeight: 650 } }, state.reasons?.[0] || t("panel.channelUnavailable")),
          h("div", { style: style.hint }, state.reasons?.slice(1).join("；") || "")) : null,
        h("div", { style: style.tabs }, tabs.map(([key, label]) => h("div", { key, style: style.tab(tab === key), onClick: () => setTab(key) }, label))),
        // 动作失败横幅：放在设置页这一层，五个分栏都看得见。
        // 原先只有积分分栏拿到 error，于是「改了勾选但没存进去」在界面上毫无痕迹。
        error ? h("div", { style: { ...style.hint, marginTop: 8, padding: "6px 8px", border: "1px solid var(--dsw-alias-state-error-primary, #c0392b)", borderRadius: 6 } },
          h("div", { style: { fontWeight: 650 } }, t("common.actionFailed")),
          h("div", { style: style.small }, String(error).slice(0, 300))) : null,
        tab === "status" ? h(StatusTab, { t, state }) : null,
        tab === "accounts" ? h(AccountsTab, { t, state, busy, run }) : null,
        tab === "credits" ? h(CreditsTab, { t, state, busy, error, run, reload }) : null,
        tab === "models" ? h(ModelsTab, { t, state, busy, run }) : null,
        tab === "capabilities" ? h(CapabilitiesTab, { t, state, busy, run }) : null,
        tab === "doctor" ? h(DoctorTab, { t, state, copied, setCopied }) : null);
    }

    /* ---------------------------------------------------------------- 胶囊 */

    /**
     * 文案函数兜底：座位没把 `t` 注进来（宿主改了注入方式）时退回内置 zh 表。
     * 这里绝不能让它抛 —— 上一版 `Capsule` 裸用了 apply() 作用域里的 `t`，
     * 一点开就 ReferenceError，React 把整个座位拆掉，症状是「胶囊不点还在、点一下就整枚消失」。
     */
    const fallbackT = key => COPY.zh?.[key] ?? String(key);
    const withT = props => (typeof props?.t === "function" ? props.t : fallbackT);

    function Panel({ t, state, busy, error, onClose, onRefresh, onClaim }) {
      const credit = state?.credit;
      const models = Array.isArray(state?.models) ? state.models : [];
      return h("div", { style: style.mask, onClick: onClose, role: "dialog", "aria-label": t("capsule.title") },
        h("div", { style: style.card, onClick: e => e.stopPropagation() },
          h("div", { style: { display: "flex", justifyContent: "space-between", alignItems: "center" } },
            h("strong", null, t("page.title")),
            h("button", { style: style.btn, onClick: onClose }, "×")),
          state ? null : h("div", { style: { padding: "12px 0" } }, t("common.loading")),
          error ? h("div", { style: { padding: "8px 0", color: "var(--dsw-alias-state-error-primary, #d33)" } }, `${t("common.error")}：${error}`) : null,
          state && !state.ok ? h("div", { style: { padding: "8px 0" } }, state.reasons?.length ? state.reasons.join("；") : t("panel.channelUnavailable")) : null,
          state ? h("div", { style: { ...style.small, padding: "2px 0" } },
            state.channelKind === "gateway" ? t("panel.channelGateway")
              : state.channelKind === "local" ? `${t("panel.channelLocal")} · ${state.baseURL ?? ""}` : t("panel.channelNone"),
            state.channelKind === "gateway" && state.gatewayToken?.expiresAt
              ? ` · ${t("panel.tokenLeft")} ${Math.max(0, Math.round((state.gatewayToken.expiresAt - Date.now()) / 60000))} ${t("panel.tokenMinutes")}` : null) : null,
          credit ? h(React.Fragment, null,
            h("hr", { style: { height: 1, background: "var(--dsw-alias-border-l2, rgba(128,128,128,.25))", margin: "10px 0", border: 0 } }),
            h("div", { style: style.row }, h("span", { style: style.label }, t("panel.account")), h("span", null, credit.account || "—")),
            h("div", { style: { ...style.row, fontSize: 16, fontWeight: 700 } }, h("span", { style: style.label }, t("panel.available")), h("span", null, num(credit.available))),
            credit.grantedTotal !== undefined ? h("div", { style: style.row }, h("span", { style: style.label }, t("credits.granted")), h("span", null, num(credit.grantedTotal))) : null,
            credit.usedTotal !== undefined ? h("div", { style: style.row }, h("span", { style: style.label }, t("credits.usedTotal")), h("span", null, num(credit.usedTotal))) : null,
            h("div", { style: style.row }, h("span", { style: style.label }, t("panel.consumed24")), h("span", null, num(credit.consumed24h))),
            h("div", { style: style.row }, h("span", { style: style.label }, t("panel.consumed7d")), h("span", null, num(credit.consumed7d))),
            h("hr", { style: { height: 1, background: "var(--dsw-alias-border-l2, rgba(128,128,128,.25))", margin: "10px 0", border: 0 } }),
            (credit.packages || []).map(p => h("div", { key: p.packageId, style: style.row },
              h("span", { style: style.label }, `${p.packageType} / ${p.source}`),
              h("span", null, `${num(p.remain)} / ${num(p.total)}`))),
            credit.bonus ? h("div", { style: { display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, marginTop: 8 } },
              h("span", null, credit.bonus.todaySigned ? t("panel.signed") : t("panel.unsigned")),
              credit.bonus.todaySigned ? null : h("button", { style: style.btnPrimary, disabled: busy, onClick: () => onClaim() }, t("panel.claim"))) : null,
            h("div", { style: { display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 12 } },
              h("button", { style: style.btn, disabled: busy, onClick: () => onRefresh() }, t("panel.refresh")))) : null));
    }

    function Capsule(props) {
      const { useProjection } = props ?? {};
      const t = withT(props);
      const [probedId, setProbedId] = useState(null);
      const probedOnce = useRef(false);
      const viewRef = useRef(null);
      const { state, busy, error, reload, run } = useDumate(viewRef);
      const [open, setOpen] = useState(false);
      const timerRef = useRef(null);

      // 会话当前选中的是哪个 provider —— 决定这枚胶囊到底出不出现。
      // 默认认 dazi；宿主那边若把 providerId 改了，靠下面那次一次性探测补进来
      // （不可见时也要探一次，否则「要先可见才知道 id」会成死循环）。
      const projection = typeof useProjection === "function" ? useProjection("modelSelection") : undefined;
      const myIds = [...new Set(["dazi", state?.providerId, probedId].filter(Boolean))];
      const selected = selectedProviderOf(projection);
      // 安全阀：这个座位压根没把 useProjection 注进来时（宿主换了 props 形状），
      // 一律显示比永远不显示好 —— 静默消失是最难查的那种坏法。
      const canTell = typeof useProjection === "function";
      const visible = canTell ? shouldShowPill(projection, myIds) : true;
      // 把浏览器这边的判定原样带回去，/dazi doctor 才答得出「为什么没出现」。
      viewRef.current = `canTell=${canTell};selected=${selected ?? "-"};visible=${visible}`;

      useEffect(() => {
        if (visible || probedOnce.current) return;
        probedOnce.current = true;
        readState().then(s => { if (typeof s?.providerId === "string") setProbedId(s.providerId); }).catch(() => {});
      }, [visible]);

      // 没选中百度搭子：不发请求、不起定时器。切回来的那一帧才拉第一次。
      // 定时器与「取数」分成两个 effect：原先把 state?.pollIntervalMs 放进取数 effect 的依赖，
      // 于是首帧响应把 undefined 变成 300000 → 依赖变化 → effect 重跑 → **每次挂载必然发两次请求**。
      useEffect(() => {
        if (!visible) return undefined;
        void reload(false);
        return () => { clearInterval(timerRef.current); timerRef.current = null; };
      }, [visible, reload]);

      // 间隔来自宿主，单独一个 effect 只管定时器，不再触发取数
      useEffect(() => {
        if (!visible) return undefined;
        const ms = Number(state?.pollIntervalMs) || 300000;
        clearInterval(timerRef.current);
        timerRef.current = setInterval(() => void reload(true), ms);
        return () => clearInterval(timerRef.current);
      }, [visible, reload, state?.pollIntervalMs]);

      useEffect(() => { if (open && visible) void reload(true); }, [open, visible, reload]);

      const credit = state?.credit;
      const ready = !!state?.ok && !!credit;
      // hooks 全部跑完才做条件返回（React 的规则），所以这里只影响渲染，不影响钩子顺序。
      if (!visible) return null;

      const pillText = ready ? num(credit.available) : (state?.ok === false ? t("capsule.unavailable") : "…");

      return h(React.Fragment, null,
        h("button", {
          className: "dsm-dazi-capsule", style: style.pill,
          title: ready ? `${t("panel.tooltipReady")} · ${state?.account ?? ""}` : `${t("panel.tooltipPrefix")}：${(state?.reasons?.[0] ?? t("common.loading")).slice(0, 90)}`,
          onClick: () => setOpen(v => !v),
        }, h("span", { style: style.dot(state?.ok === true) }), h("span", null, `DM · ${pillText}`)),
        open ? h("div", { id: "dsh-dazi-overlay-root" },
          h(Panel, {
            t, state, busy, error,
            onClose: () => setOpen(false),
            onRefresh: () => reload(false),
            onClaim: async () => { await run({ action: "claim" }, false); },
          })) : null);
    }

    /* ---------------------------------------------------------------- 注册 */

    function DaziIcon(props) {
      const size = props?.size ?? 16;
      return h("svg", { width: size, height: size, viewBox: "0 0 36 36", fill: "none", "aria-hidden": "true" },
        h("path", { d: "M14.6 7.4c3.9 0 7.1 2.9 7.5 6.7", stroke: "#2F6FED", strokeWidth: 2.6, strokeLinecap: "round" }),
        h("path", { d: "M21.4 28.6c-3.9 0-7.1-2.9-7.5-6.7", stroke: "#2F6FED", strokeWidth: 2.6, strokeLinecap: "round" }),
        h("path", { d: "M21.4 7.4c3.9 0 7.1 2.9 7.5 6.7", stroke: "#18B47E", strokeWidth: 2.6, strokeLinecap: "round" }),
        h("path", { d: "M28.9 20.1c-0.4 3.8-3.6 6.7-7.5 6.7", stroke: "#18B47E", strokeWidth: 2.6, strokeLinecap: "round" }),
        h("circle", { cx: 17.9, cy: 18, r: 3.4, stroke: "#2F6FED", strokeWidth: 2.2 }),
        h("path", { d: "M17.9 16.2v3.6", stroke: "#2F6FED", strokeWidth: 1.8, strokeLinecap: "round" }));
    }

    return {
      inject: ["slots", "locale"],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, COPY), "dazi: copy");
        const t = ctx.locale.bind(NS);

        // 设置页 + 图标：两个注册共用同一个 id，图标只在页面存在时可寻址。
        ctx.slots.inject("settings.section", () => {
          const disposePage = ctx.slots.register({
            name: "settings.section", id: SECTION_ID, order: 36,
            label: () => t("nav.panel"), locale: NS,
            inject: () => ({ t }),
          }, SettingsPage);
          const disposeIcon = ctx.slots.inject("settings.section.icon", () => ctx.slots.register({
            name: "settings.section.icon", id: SECTION_ID, locale: NS,
          }, props => h(DaziIcon, { size: props?.size ?? 16 })));
          return () => { try { disposeIcon(); } catch {} try { disposePage(); } catch {} };
        });

        ctx.slots.inject("conversation.input.right", () => ctx.slots.register({
          name: "conversation.input.right",
          id: "dsh-baidu-dazi-connect-credits",
          order: 4,
          label: () => t("capsule.title"),
          locale: NS,
          inject: () => ({ t }),
        }, Capsule));
      },
    };
  },
});
