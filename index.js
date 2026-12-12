import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { createRequire } from "node:module";
import { DaziAdapter, gatewayRateState } from "./lib/adapter.js";

const require = createRequire(import.meta.url);
const upstream = require("./src/upstream.cjs");

export const name = "dsh-baidu-dazi-connect";
export const inject = ["llm"];

const PROVIDER_ID = "dazi";
const CHANNEL_TTL_MS = 30_000;          // 通道/目录重读间隔（拿 token 也算在内）
const DEFAULT_POLL_MS = 5 * 60_000;     // 积分读数刷新间隔
const POLL_STEPS_MS = [60_000, 5 * 60_000, 10 * 60_000, 30 * 60_000, 60 * 60_000];
const MODES = new Set(["auto", "gateway", "local"]);
const AUTH_SOURCES = new Set(["auto", "app", "manual"]);
const ORIGIN_POLICIES = new Set(["compat", "strict"]);

/** 插件自己的可写状态：勾选、图片开关、显示名覆盖、上游教给我们的真实模型名。 */
/**
 * 把家目录缩成 ~。理由不是好看：诊断页与 `/dazi doctor` 那一块是**设计来让人整段贴进问题反馈**的，
 * 绝对路径里带着这台机器的用户名，贴出去就等于把身份一起发走。
 * 放在模块顶层是因为 saveToggles 也在顶层 —— 原先这两个定义在 apply() 里，顶层函数够不到，
 * 于是落盘失败时那句 `EPERM ... rename 'C:\Users\<用户名>\...'` 会原样回给页面。
 */
function homePrefix() {
  try { return os.homedir() || ""; } catch { return ""; }
}
function tidyPath(p) {
  const home = homePrefix();
  const s = String(p ?? "");
  if (!home) return s;
  // 大小写不敏感：域账号 / 服务启动时 USERPROFILE 与 APPDATA 的大小写可能不一致，
  // 原先 startsWith 精确匹配会漏，实测 doctor 文本里出现用户名 3 次。
  return s.slice(0, home.length).toLowerCase() === home.toLowerCase()
    ? "~" + s.slice(home.length).replace(/\\/g, "/")
    : s;
}
function tidyText(t) {
  const home = homePrefix();
  let s = String(t ?? "");
  // home 为空时什么都不做 —— 原先 new RegExp("", "g") 会在每个字符前插一个 ~，整句报废
  if (home) s = s.replace(new RegExp(home.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"), "~");
  // 整串替换后 `~\AppData\Local\…` 已经不以 home 开头，tidyPath 不会再动它 ——
  // 于是留下「波浪号配反斜杠」的混排。只把**紧跟 ~ 的那一段路径**统一成 /，
  // 不动正文里其它反斜杠（那可能是正则示例或转义说明，改了反而错）。
  s = s.replace(/~(?:\\[\w.+-]+)+/g, seg => seg.replace(/\\/g, "/"));
  return tidyPath(s);
}

function stateFile() {
  const home = process.env.DSH_HOME || path.join(os.homedir(), ".dsh");
  return path.join(home, "dazi-state.json");
}

/**
 * 手动导入的 Cookie 存哪。
 *
 * 与 App 同一套做法：密文进状态文件，密钥单独放 `~/.dsh/dazi-cookies.key`。
 * 说清楚这挡住什么、挡不住什么：挡住「备份/截图/贴日志时把凭文带出去」这类意外，
 * 挡不住能读你用户目录里两个文件的程序 —— 那和 App 自己的保护水平一样，不多承诺。
 */
function cookieKeyFile() {
  return path.join(process.env.DSH_HOME || path.join(os.homedir(), ".dsh"), "dazi-cookies.key");
}
/**
 * 只读密钥，**绝不写盘**。
 * 这是读取路径（loginInfo → 每次 snapshot 都会走到）。原先读不到或长度不对就
 * 当场 randomBytes 覆盖旧文件 —— 那份密文从此永久解不开，而界面只显示「没导入」，
 * 用户完全不知道发生了什么。Windows 上杀软 / OneDrive / 索引器造成的瞬时 EBUSY 是常态，
 * 所以「读不到」必须是一种正常状态，不是重新造一把的理由。
 */
function readCookieKey() {
  try {
    const k = fs.readFileSync(cookieKeyFile());
    // 长度不对就是不对，别"修好"它：那多半是文件被同步盘截断，覆盖等于亲手销毁数据
    return k.length === 32 ? k : null;
  } catch { return null; }
}
/** 造/取密钥。**只允许在导入凭据这条写路径上调用** —— 它会落盘。 */
function cookieKey() {
  const have = readCookieKey();
  if (have) return have;
  const k = crypto.randomBytes(32);
  try {
    fs.mkdirSync(path.dirname(cookieKeyFile()), { recursive: true });
    fs.writeFileSync(cookieKeyFile(), k);
    try { fs.chmodSync(cookieKeyFile(), 0o600); } catch { /* Windows 上 chmod 意义有限，失败就算了 */ }
  } catch { return null; }
  return k;
}

/**
 * toggles 的**唯一形状**。
 * 原先 loadToggles 的 catch 分支只返回七个键，少了 mode / pollIntervalMs / autoCheckIn 等旋钮 ——
 * 于是「首次运行或状态文件损坏」时 `before = {...toggles}` 里根本没有这些键，
 * 写失败后的 `Object.assign(toggles, before)` 恢复不了它们：改动照样留在内存里，
 * 界面显示新值、重启弹回，更糟的是下一次成功写入会把这次「已失败」的改动一起写进盘。
 */
function defaultToggles() {
  return {
    disabledModels: [], routerEnabled: [], imageInput: {}, displayNames: {}, realNames: {},
    lastCatalog: [], catalogAt: 0,
    mode: null, pollIntervalMs: null, activeProfileId: null,
    autoCheckIn: false, lastAutoCheckInDate: null,
    // 推理档位探测结果：{ [modelKey]: { validation, efforts, at, requests?, detail? } }。
    // 只记上游亲口验证过的拼写，绝不编造档位。
    reasoningProbe: {},
    manualCookiesCipher: null, manualCookiesAt: 0, manualCookieNames: [], authSource: null,
    originPolicy: null,
  };
}

function loadToggles() {
  try {
    const raw = JSON.parse(fs.readFileSync(stateFile(), "utf8"));
    return {
      ...defaultToggles(),
      disabledModels: Array.isArray(raw.disabledModels) ? raw.disabledModels : [],
      // 自动路由别名（dm-auto-model/*）默认不进选择器，勾了才进
      routerEnabled: Array.isArray(raw.routerEnabled) ? raw.routerEnabled : [],
      imageInput: raw.imageInput && typeof raw.imageInput === "object" ? raw.imageInput : {},
      displayNames: raw.displayNames && typeof raw.displayNames === "object" ? raw.displayNames : {},
      realNames: raw.realNames && typeof raw.realNames === "object" ? raw.realNames : {},
      // 上一次成功的模型目录：冷启动时 DSH 立刻会问 listModels()，
      // 那时通道还没跑完，没有这份缓存选择器就会看到一个零模型的供应商。
      lastCatalog: Array.isArray(raw.lastCatalog) ? raw.lastCatalog : [],
      catalogAt: Number(raw.catalogAt) || 0,
      // 运行期旋钮（设置页直接改这些，不用重启；patch 里的同名字段只是出厂默认）
      mode: MODES.has(raw.mode) ? raw.mode : null,
      pollIntervalMs: POLL_STEPS_MS.includes(Number(raw.pollIntervalMs)) ? Number(raw.pollIntervalMs) : null,
      activeProfileId: typeof raw.activeProfileId === "string" ? raw.activeProfileId : null,
      autoCheckIn: raw.autoCheckIn === true,
      lastAutoCheckInDate: typeof raw.lastAutoCheckInDate === "string" ? raw.lastAutoCheckInDate : null,
      // 推理档位探测：只接受「普通对象」，逐条过滤成安全形状（不把响应体/凭据带进来）。
      reasoningProbe: raw.reasoningProbe && typeof raw.reasoningProbe === "object" && !Array.isArray(raw.reasoningProbe)
        ? Object.fromEntries(Object.entries(raw.reasoningProbe)
          .filter(([, v]) => v && typeof v === "object" && !Array.isArray(v))
          .map(([k, v]) => [k, {
            validation: ["validating", "non-validating", "unknown"].includes(v.validation) ? v.validation : "unknown",
            efforts: Array.isArray(v.efforts) ? v.efforts.filter(e => typeof e === "string") : [],
            at: Number(v.at) || 0,
            ...(Number.isFinite(v.requests) ? { requests: v.requests } : {}),
            ...(typeof v.detail === "string" ? { detail: v.detail.slice(0, 200) } : {}),
          }]))
        : {},
      // 手动导入的 Cookie：只存密文与元信息。明文不落盘、不进 snapshot、不进日志。
      manualCookiesCipher: typeof raw.manualCookiesCipher === "string" ? raw.manualCookiesCipher : null,
      manualCookiesAt: Number(raw.manualCookiesAt) || 0,
      manualCookieNames: Array.isArray(raw.manualCookieNames) ? raw.manualCookieNames : [],
      authSource: AUTH_SOURCES.has(raw.authSource) ? raw.authSource : null,
    };
  } catch {
    return defaultToggles();
  }
}

/** 只比用户真正会改的那几项 —— lastCatalog 之类缓存不参与"是否落盘"的判定。 */
const COMMITTED_KEYS = ["disabledModels", "routerEnabled", "imageInput", "displayNames",
  "mode", "pollIntervalMs", "activeProfileId", "autoCheckIn", "reasoningProbe",
  "manualCookiesCipher", "manualCookieNames", "authSource", "originPolicy"];

function saveToggles(toggles) {
  const file = stateFile();
  // 失败时的统一处理：**把内存拉回磁盘的真实内容**。
  // 单点做这件事而不是在 11 个调用点各写一遍回滚 —— 那种写法一定会漏一处，
  // 而漏掉的那处就是「界面显示新值、重启弹回、下一次成功写入把失败改动一起写进去」。
  // 磁盘读不到时**不回滚**：那等于用一次写失败顺手把用户的内存态也清空。
  const revert = () => {
    try {
      const onDisk = JSON.parse(fs.readFileSync(file, "utf8"));
      Object.assign(toggles, defaultToggles(), onDisk);
      return true;
    } catch { return false; }
  };
  const fail = error => {
    const reverted = revert();
    return {
      ok: false, file: tidyPath(file),
      error: tidyText(String(error ?? "")),
      reverted,
      // 回滚不成功时必须说清楚：现在内存和磁盘是分开的
      ...(reverted ? {} : { warning: "写入失败，且无法从磁盘回读 —— 当前界面显示的是没保存成功的状态，重启后会回到磁盘上的旧内容" }),
    };
  };
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(toggles, null, 2), "utf8");
    fs.renameSync(tmp, file);
    // **写完回读校验**（照 dsh-connect-workbuddy 的做法）。
    // 光看 writeFileSync 不抛不等于落盘成功：Windows 上杀毒软件 / OneDrive / 打开着的编辑器
    // 会短暂锁住文件，重试耗尽后写入失败**不会**报错。不回读就会给出一个
    // 「旧选择默默反驳新选择」的假确认 —— 用户看到"已保存"，重启发现没保存。
    const back = JSON.parse(fs.readFileSync(file, "utf8"));
    for (const k of COMMITTED_KEYS) {
      if (JSON.stringify(back?.[k] ?? null) !== JSON.stringify(toggles?.[k] ?? null)) {
        return fail(`${k} 写入后回读不一致`);
      }
    }
    return { ok: true, file: tidyPath(file) };
  } catch (error) {
    return fail(error?.message ?? String(error));
  }
}

/* ---------------------------------------------------------------- 推理档位探测 */
// 抄 WorkBuddy 的探测**算法**（不是代码）：baseline → sentinel → 逐档位。
// 结果是对上游行为的观察，不是能力承诺：全通过只说明上游接受了这些拼写。
const PROBE_EFFORT_CANDIDATES = ["low", "medium", "high", "xhigh", "max"]; // 已按低→高
const PROBE_TIMEOUT_MS = 30_000;
// CN 端点实测的「effort 值不被接受」拒绝码；只有 baseline 已证明同一请求能 200 时才可据此归因。
const INVALID_EFFORT_CODES = new Set(["invalid_reasoning_effort", "invalid_parameter_value"]);

function probeSentinel() {
  return `probe_sentinel_${crypto.randomBytes(12).toString("hex")}`;
}
function probeIsEffortRejection(a) {
  return a.status === 400 && a.errorCode !== undefined && INVALID_EFFORT_CODES.has(a.errorCode);
}
function probeIsAcceptance(a) {
  return a.status === 200 && a.streamed;
}
function probeUnknownReason(stage, a) {
  const code = a.errorCode === undefined ? "" : ` (${a.errorCode})`;
  const detail = a.detail === undefined ? "" : `: ${a.detail}`;
  return `${stage} status ${a.status}${code}${detail}`;
}
function probeErrorCodeOf(text) {
  try {
    const parsed = JSON.parse(text);
    const ext = parsed?.extError;
    if (ext && typeof ext === "object" && !Array.isArray(ext) && typeof ext.code === "string") {
      return { errorCode: ext.code, detail: ext.code };
    }
  } catch { /* 非 JSON 错误体，退回正文摘要 */ }
  return { detail: String(text ?? "").slice(0, 200) };
}
/** 只要读到第一块带 `data:` 的流就算成功；读不到/提前结束都算没流，空 200 不是证据。 */
async function probeReadFirstEvent(response) {
  const body = response.body;
  if (!body || typeof body.getReader !== "function") return false;
  const reader = body.getReader();
  const decoder = new TextDecoder();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return false;
      if (decoder.decode(value, { stream: true }).includes("data:")) return true;
    }
  } catch {
    return false;
  } finally {
    await reader.cancel().catch(() => {});
  }
}
/**
 * 对单个模型执行探测。`send(effort, signal)` 返回 {status,streamed,errorCode?,detail?}。
 * candidates/timeoutMs 可注入以便离线测试；生产用默认固定顺序（低→高）。
 */
async function probeModelReasoning({ send, candidates = PROBE_EFFORT_CANDIDATES, timeoutMs = PROBE_TIMEOUT_MS, onAttempt }) {
  let requests = 0;
  const attempt = async (effort) => {
    requests += 1;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let r;
    try {
      r = await send(effort, controller.signal);
    } catch (error) {
      r = { status: 0, streamed: false, detail: `transport error: ${String(error)}` };
    } finally {
      clearTimeout(timer);
    }
    onAttempt?.(r);
    return r;
  };
  // 1. baseline：证明模型/凭据/请求形状本身可用，否则后面的拒绝无从归因。
  const baseline = await attempt(undefined);
  if (!probeIsAcceptance(baseline)) {
    return { validation: "unknown", efforts: [], requests, detail: probeUnknownReason("baseline", baseline) };
  }
  // 2. sentinel：随机不可能命中的值。若也 200，说明上游根本不校验这个字段，逐档结果全是假阳性。
  const sentinel = await attempt(probeSentinel());
  if (probeIsAcceptance(sentinel)) return { validation: "non-validating", efforts: [], requests };
  if (!probeIsEffortRejection(sentinel)) {
    return { validation: "unknown", efforts: [], requests, detail: probeUnknownReason("sentinel", sentinel) };
  }
  // 3. 逐档位：接受→收入，明确拒绝→跳过，其它→unknown（不再下结论）。
  const efforts = [];
  for (const effort of candidates) {
    const r = await attempt(effort);
    if (probeIsAcceptance(r)) { efforts.push(effort); continue; }
    if (probeIsEffortRejection(r)) continue;
    return { validation: "unknown", efforts: [], requests, detail: probeUnknownReason(`level ${effort}`, r) };
  }
  return { validation: "validating", efforts, requests };
}

/**
 * 后端 id → 上游亲口给过的名字。
 * 上游只在响应头里给名字，而且不是每行都给；但同一个后端只要在任何一行给过，
 * 这个名字对其它落到同一后端的行同样成立 —— 借来用，说的还是上游的原话，不是我起名。
 */
function backendNamesOf(realNames) {
  const map = {};
  for (const entry of Object.values(realNames ?? {})) {
    if (entry?.realModel && entry.displayName && !map[entry.realModel]) map[entry.realModel] = entry.displayName;
  }
  return map;
}

/**
 * 目录键 → 展示名。规则（项目约定 2026-11-15 定）：**主名用真实模型名，括号里放中转站返回的 id**。
 *
 * 括号不能省：实测 glm-5、ernie-4.5-turbo-vl-32k、qwen2.5-vl-32b-instruct、
 * deepseek-v4-flash-0731、deepseek-v41-flash 五个 id 都落到同一个后端
 * （deepseek-v4.1-flash-low-latency-1017），只留真实名的话选择器里就是五行同名，选哪个都分不清。
 * 真实名一律来自响应头 x-dumate-gw-realmodel-displayname（或同后端借来的）；
 * 没学到之前先显示 id 原文，绝不自己起名。
 */
function labelFor(key, toggles) {
  if (toggles.displayNames[key]) return { name: toggles.displayNames[key], source: "override" };
  const real = toggles.realNames?.[key];
  if (!real?.realModel) return { name: String(key), source: "id" };
  // 只用上游说过的名字（本行给过，或同一后端在别的行给过）。
  // 上游没给过名字就退回 id 原文 —— 把 n2p5sdmw_qwen35-35b-a3b 这种内部后端串当「模型名」显示，
  // 看着像名字，其实上游从没这么叫过，那是另一种编造。完整后端 id 留在设置页那行「后端:」。
  const main = backendNamesOf(toggles.realNames)[real.realModel] ?? real.displayName ?? null;
  if (!main || String(main) === String(key)) return { name: String(key), source: main ? "upstream" : "id" };
  return { name: `${main} (${key})`, source: "upstream" };
}

// 版本号在**模块加载时取一次**并冻结。
// 原先每次调用都从磁盘重读 package.json —— 于是「文件已更新但还没重启」时
// 诊断会报 0.9.19，而内存里跑的仍是 0.9.16：这句话是假的，而且会把人引向
// 「明明显示最新版怎么还有这个 bug」的死胡同。模块只在重启时重新加载，
// 所以加载时的值就是真正在跑的那一代。
const LOADED_VERSION = (() => {
  // 归属头里的版本号必须来自清单本身，不能靠手改常量（改一次忘一次，最后发给上游的是谎话）
  try {
    const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
    return JSON.parse(fs.readFileSync(path.join(here, "package.json"), "utf8")).version ?? "";
  } catch { return ""; }
})();
// 磁盘上的版本另取一份，两者不一致就说明「改了代码没重启」—— 这本身是要显示出来的信息
function diskVersion() {
  try {
    const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
    return JSON.parse(fs.readFileSync(path.join(here, "package.json"), "utf8")).version ?? "";
  } catch { return ""; }
}
function bundleVersion() { return LOADED_VERSION; }

/** 本机当天的日期串（签到按天判断用，走本地时区不是 UTC）。 */
function localDateKey(d = new Date()) {
  const pad = n => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** 把 Node 请求体读成字符串，超大直接拒（这个面只收小 JSON 指令）。 */
function readBody(req, limit = 200_000) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", chunk => {
      data += chunk;
      if (data.length > limit) { reject(new Error("body-too-large")); req.destroy(); }
    });
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{enabled?:boolean, mode?:'auto'|'gateway'|'local', pollIntervalMs?:number, providerId?:string}} config
 */
export function apply(ctx, config = {}) {
  const providerId = typeof config.providerId === "string" && config.providerId ? config.providerId : PROVIDER_ID;
  const enabled = config.enabled !== false;
  const toggles = loadToggles();
  let claimInflight = null; // 签到单飞：并发点两次只发一次真实 POST（这是唯一会改账号状态的接口）

  /**
   * 运行期旋钮：设置页写的是状态文件，patch 里的同名字段只当出厂默认。
   * 这样「换通道 / 改刷新间隔 / 换账号档」都不用重启 DSH —— 上一版每次改都得重启，
   * 而重启会连带把别的插件的 JS 世代也换掉，代价太大。
   */
  const knobs = () => ({
    mode: toggles.mode ?? (MODES.has(config.mode) ? config.mode : "auto"),
    pollIntervalMs: toggles.pollIntervalMs ?? (POLL_STEPS_MS.includes(Number(config.pollIntervalMs)) ? Number(config.pollIntervalMs) : DEFAULT_POLL_MS),
    profileId: toggles.activeProfileId ?? null,
    autoCheckIn: toggles.autoCheckIn === true,
    authSource: toggles.authSource ?? (AUTH_SOURCES.has(config.authSource) ? config.authSource : "auto"),
    // 同源策略：compat 兼容局域网/隧道/反代（默认，避免"默默收紧把用户锁在门外"），
    // strict 只认回环与自家地址（挡住 DNS rebinding，代价是域名访问会被拒）。
    originPolicy: toggles.originPolicy === "strict" ? "strict" : "compat",
  });
  const runtime = {
    channel: null, channelAt: 0, channelError: null, inflight: null,
    credit: null, creditAt: 0, creditError: null,
    lastUpstreamError: null,
    pillView: null,
    accounts: null,
    // 桌面版登录态在不在，由第一次自检回填；设置页要靠它决定「App 那条路能不能选」
    appAvailable: false,
    checks: [],
  };

  /* ---------------------------------------------------------------- 通道与目录 */

  async function refreshChannel({ force = false } = {}) {
    if (!force && runtime.channel && Date.now() - runtime.channelAt < CHANNEL_TTL_MS) return runtime.channel;
    if (runtime.inflight) return runtime.inflight;
    runtime.inflight = doRefreshChannel().finally(() => { runtime.inflight = null; });
    return runtime.inflight;
  }

  async function doRefreshChannel() {
    if (!enabled) return runtime.channel;
    const prevSig = catalogSignature(runtime.channel?.models);
    const beforeOk = runtime.channel?.ok === true;
    try {
      const k = knobs();
      const next = await upstream.inspect({
        mode: k.mode,
        profileId: k.profileId,
        authSource: k.authSource,
        // 手动 Cookie 每次现解、只在这一刻存在于内存，用完随对象一起被回收
        // manualCookies() 现在返回的是 { cookies, why }，这里只要那份数组；
      // 直接传对象会让上游把「解不开」当成「有 Cookie」，然后报一句莫名其妙的登录失效。
      manualCookies: k.authSource === "app" ? null : manualCookies().cookies,
      });
      runtime.appAvailable = !!next.dir && (next.profiles?.length ?? 0) > 0;
      runtime.channel = next;
      runtime.channelAt = Date.now();
      runtime.channelError = null;
      // 目录是能活过重启的事实：每次成功都把它存下来，下次冷启动先拿它顶上。
      if (next.channel && next.models?.length) {
        const fingerprint = catalogFingerprint(next.models);
        if (fingerprint !== toggles.catalogFingerprint) {
          toggles.catalogFingerprint = fingerprint;
          toggles.lastCatalog = next.models;
          toggles.catalogAt = Date.now();
          const saved = saveToggles(toggles);
          if (!saved.ok) ctx.logger.warn(`dsh-baidu-dazi-connect: 模型目录没存下（${saved.error}），下次冷启动会先空一次`);
        }
      }
      if (beforeOk !== next.ok) {
        ctx.logger.info(next.ok
          ? `dsh-baidu-dazi-connect: 已接通（${next.channel?.kind === "gateway" ? "云端网关，搭子 App 无需开着" : "搭子本地代理"}）`
          : `dsh-baidu-dazi-connect: 通道不可用 —— ${next.reasons.join("；")}`);
      }
      const nextSig = catalogSignature(next.models);
      // 关键：从「空」变成「非空」也要通知。DSH 的选择器对空分组是直接隐藏的
      // （dsh-client-ui-model-selection README：Empty groups are hidden；
      //  buildModelCatalog 过滤 models.length > 0），
      // 首帧如果撞上目录还没读回来，这一组就一直看不见，除非有人再拉一次。
      if (nextSig && nextSig !== prevSig) {
        try { ctx.emit("llm/models-updated", providerId); } catch { /* 事件不可用时下次刷新自然带上 */ }
      }
      return next;
    } catch (error) {
      runtime.channelError = String(error?.message ?? error);
      runtime.lastUpstreamError = runtime.channelError;
      return runtime.channel;
    }
  }

  /* ---------------------------------------------------------------- 积分读数 */

  async function refreshCredit({ force = false } = {}) {
    // 关掉就别再动上游了。「禁用」如果只关模型注册、后台照旧每 5 分钟打一次积分接口，
    // 那用户看到的「已禁用」和实际行为是两回事（发布前必须一致）。
    if (!enabled) return null;
    if (!force && runtime.credit && Date.now() - runtime.creditAt < knobs().pollIntervalMs) return runtime.credit;
    const ch = await refreshChannel({ force: !runtime.channel });
    if (!ch?.cloud) {
      runtime.creditError = ch?.reasons?.join("；") || "本机没有可用的百度搭子登录态";
      return runtime.credit;
    }
    const nowSec = Math.floor(Date.now() / 1000);
    try {
      const [packages, bonus, usage24h, usage7d, info] = await Promise.all([
        ch.cloud.packages(),
        ch.cloud.bonusInfo().catch(() => null),
        ch.cloud.usageRecords(nowSec - 86400, nowSec, 1, 1).catch(() => null),
        ch.cloud.usageRecords(nowSec - 7 * 86400, nowSec, 1, 20).catch(() => null),
        ch.cloud.userInfo().catch(() => null),
      ]);
      const sum = upstream.summarizePackages(packages);
      runtime.credit = {
        ok: true,
        at: Date.now(),
        account: info?.displayName || ch.profiles.find(p => p.active)?.displayName || "(未命名账号)",
        // 账号主键不进 runtime.credit：它原先只是被存下来、没有任何地方用，
        // 却随 snapshot 整包发给页面 —— 纯泄漏面。别在这里加回来。
        available: sum.available,
        grantedTotal: sum.grantedTotal,
        usedTotal: sum.usedTotal,
        packages: sum.packages,
        expiringSoon: sum.expiringSoon,
        // 上游改了状态字段 / 过期包仍标可用 —— 这两件事必须能被看见，
        // 否则「余额 0」到底是真没钱还是我们没读懂，谁也分不出来。
        totalCount: sum.totalCount ?? (sum.packages?.length ?? 0),
        unrecognizedStatus: sum.unrecognizedStatus ?? [],
        expiredHeld: sum.expiredHeld ?? 0,
        consumed24h: upstream.toNum(usage24h?.consumedPoints),
        consumed7d: upstream.toNum(usage7d?.consumedPoints),
        recentUsage: (usage7d?.list ?? []).slice(0, 12).map(r => ({
          at: r.createdAt,
          points: upstream.toNum(r.pointsChange),
          conversation: r.conversationName || "",
          kind: r.skillAPICode ? "技能使用" : "模型调用",
        })),
        bonus: bonus ? {
          hasIssued: bonus.hasIssued === true,
          totalTimes: bonus.totalTimes ?? 0,
          totalPoints: bonus.totalPoints ?? 0,
          signInDays: bonus.signInDays ?? [],
          todaySigned: (bonus.signInDays ?? []).includes(localDateKey()),
        } : null,
      };
      runtime.creditAt = Date.now();
      runtime.creditError = null;
      runtime.lastUpstreamError = null;
    } catch (error) {
      runtime.creditError = String(error?.message ?? error);
      runtime.lastUpstreamError = JSON.stringify(error?.upstream ?? { message: runtime.creditError });
    }
    return runtime.credit;
  }

  /* ---------------------------------------------------------------- 模型视图 */

  /** 模型视图：通道给的最新目录优先，没有就用上次存下来的（冷启动时选择器要立刻有东西可列）。 */
  function modelViews() {
    const source = runtime.channel?.models?.length ? runtime.channel.models : (toggles.lastCatalog ?? []);
    return source
      .filter(m => upstream.isUserFacingModel(m))
      // 顺序按 key 做数字感知排序：上游数组顺序会抖，选择器却按目录顺序渲染。
      .slice().sort((a, b) => compareModelKeys(a.key, b.key))
      .map(m => ({
        key: m.key,
        upstreamId: m.id,
        displayName: labelFor(m.key, toggles).name,
        nameSource: labelFor(m.key, toggles).source,
        realModel: toggles.realNames[m.key]?.realModel ?? null,
        realObservedAt: toggles.realNames[m.key]?.observedAt ?? null,
        contextInput: m.contextInput ?? null,
        context: m.context ?? null,
        output: m.output ?? null,
        // 上游目录原样带出来的推理模式标记（如 thinking.mode），没给就是 null。
        // 只做展示，不伪装成「可选档位」——个人版没有公开的切换接口。
        thinkingMode: m.thinkingMode ?? null,
        // 真实探测到的推理档位（validating=上游确实验证了 reasoning_effort）。
        // 这是观察结果，不是能力承诺；仅作展示，是否暴露给 DSH 由 adapter.resolveModel 决定。
        reasoningProbe: toggles.reasoningProbe?.[m.key] ?? null,
        catalogImageInput: m.imageInput === true,
        imageInput: toggles.imageInput[m.key] ?? m.imageInput ?? false,
        isRouter: upstream.isAutoRouterModel(m.key),
        enabled: upstream.isAutoRouterModel(m.key)
          ? (toggles.routerEnabled.includes(m.key) && !toggles.disabledModels.includes(m.key))
          : !toggles.disabledModels.includes(m.key),
        fromCache: !runtime.channel?.models?.length,
      }));
  }

  /**
   * 目录优先，网络靠后：只要手上已经有目录（本次现读的或缓存的）就**立刻答**，
   * 绝不让 listModels 挂在网络上 —— 宿主对每个 provider 是 try/catch，
   * 上游慢或挂会把整组拖进 failures。只有「手里什么都没有」的首帧才等一次刷新，
   * 而且最多等 3 秒，等不到就用静态兜底。
   */
  async function getState({ awaitChannel = false, wait = true } = {}) {
    if (awaitChannel) {
      // 对话路径：端口/token 必须是现读的，不能拿旧通道发请求。
      await refreshChannel().catch(() => {});
    } else {
      const haveSomething = (runtime.channel?.models?.length ?? 0) > 0 || (toggles.lastCatalog?.length ?? 0) > 0;
      if (!haveSomething) {
        // **选择器这一路绝不等待网络**。适配器手里有静态兜底目录，永远不会交空数组，
        // 所以等首次自检毫无收益 —— 实测新机器（空 DSH_HOME）上这里会阻塞 1.4 秒，
        // 而宿主对零模型分组是直接隐藏的：那一组模型会凭空晚出现 1.4 秒。
        // 真实目录到了会通过 llm/models-updated 广播，选择器自己会补上。
        if (!wait) {
          if (!runtime.inflight) void refreshChannel().catch(() => {});
        } else if (runtime.inflight) {
          try { await Promise.race([runtime.inflight, new Promise(r => setTimeout(r, 3000))]); } catch { /* 用兜底答 */ }
        } else {
          await refreshChannel().catch(() => {});
        }
      } else if (Date.now() - runtime.channelAt >= CHANNEL_TTL_MS) {
        void refreshChannel().catch(() => {});        // 过期就后台刷，这一帧仍然用旧数据答
      }
    }
    const views = modelViews();
    return {
      baseURL: runtime.channel?.channel?.baseURL ?? "",
      authHeader: runtime.channel?.channel?.authHeader ?? {},
      channelKind: runtime.channel?.channel?.kind ?? null,
      port: runtime.channel?.channel?.port ?? null,
      running: runtime.channel?.ok === true,
      models: views,
      imageInput: Object.fromEntries(views.map(m => [m.key, m.imageInput])),
    };
  }

  /* ---------------------------------------------------------------- 注册供应商 */

  if (enabled) {
    const adapter = new DaziAdapter({
      version: bundleVersion(),
      // 选择器问目录：不等网络。没有缓存就用静态兜底，真目录到了再广播。
      getState: () => getState({ wait: false }),
      getLiveState: () => getState({ awaitChannel: true }),
      resolveImage: async ref => {
        const attachments = ctx.get("attachments");
        if (!attachments || !ref?.attachmentId) return null;
        try {
          const stored = await attachments.readImage({
            attachmentId: ref.attachmentId,
            mediaType: ref.mediaType ?? "image/png",
            bytes: ref.bytes ?? 0,
            width: ref.width ?? 0,
            height: ref.height ?? 0,
          });
          const data = stored?.data;
          if (!data) return null;
          const b64 = data instanceof Uint8Array ? Buffer.from(data).toString("base64") : String(data);
          return `data:${stored.ref?.mediaType ?? ref.mediaType ?? "image/png"};base64,${b64}`;
        } catch (error) {
          ctx.logger.warn(`dsh-baidu-dazi-connect: 图片读不出（${String(error?.message ?? error).slice(0, 120)}），这条按文字占位发送`);
          return null;
        }
      },
      // 上游在响应头里告诉我们这次真正路由到哪个模型；只有它给过名字，我们才用它。
      // 自动路由档位（dm-auto-model/*）不记：那一行本来就是「每次让上游挑」，
      // 记下来的名字会让人误以为它固定指向某个模型。
      onRealModel: (key, info) => {
        if (upstream.isAutoRouterModel(key)) return;
        const prev = toggles.realNames[key];
        if (prev?.realModel === info.realModel && prev?.displayName === info.displayName) return;
        toggles.realNames[key] = {
          realModel: info.realModel ?? null,
          displayName: info.displayName ?? null,
          observedAt: Date.now(),
        };
        const saved = saveToggles(toggles);
        if (!saved.ok) ctx.logger.warn(`dsh-baidu-dazi-connect: 真实模型名没存下（${saved.error}），本次只在内存里`);
      },
      onTokenStale: () => { runtime.channel?.gateway?.invalidate(); runtime.channelAt = 0; },
      // 目录异常也要出声，不能静默变成「供应商不见了」。
      onStateError: error => {
        runtime.channelError = String(error?.message ?? error);
        runtime.lastUpstreamError = runtime.channelError;
        ctx.logger.warn(`dsh-baidu-dazi-connect: 目录/通道异常，本轮用缓存或兜底目录应答（${runtime.channelError.slice(0, 160)}）`);
      },
    });

    // 生成器形式：注册在 effect 体内发生，yield 出去的才是卸载时要跑的 disposer。
    // （写成 ctx.effect(() => handle()) 会在挂载那一刻就把 handle 调用掉。）
    ctx.effect(function* () {
      const registration = ctx.llm.registerAdapter([providerId], adapter);
      yield () => registration();
    });

    // settingsNs 必须等于 Loader entry id：Models 页正是按这个键找回命名空间的。
    const settingsNs = ctx.fiber?.entry?.options?.id ?? "dsh-baidu-dazi-connect";
    try {
      ctx.effect(function* () {
        const directory = ctx.llm.registerConfigurableProviders([{
          provider: providerId,
          displayName: "百度搭子 DuMate",
          settingsNs,
          settingsPath: [],
          // declared=false：这一条是本适配器自己的路由，不是「用户自己在配置里加的门面」
          // （dsh-llm 的类型注释：false means the adapter draws the distinction and
          //  this route is one of its own）。端点每次现读，所以这里不写 defaultBaseURL。
          declared: false,
        }]);
        yield () => directory();
      });
    } catch (error) {
      ctx.logger.warn(`dsh-baidu-dazi-connect: 供应商目录条目注册失败（${String(error?.message ?? error).slice(0, 120)}），模型仍可用`);
    }
    try {
      ctx.llm.registerModelDiscovery(settingsNs, async () => {
        await refreshChannel({ force: true });
        return modelViews().filter(m => m.enabled).map(m => ({
          id: m.key,
          name: m.displayName,
          // contextWindow 一定是正整数：宿主对「解析不出窗口」的模型是**按 provider 失败**处理的，
          // 一行坏数据能把整组拖没（参考插件的注释原话）。
          contextWindow: Math.max(8192, Number(m.contextInput ?? m.context ?? 200000) || 200000),
          ...(m.output ? { maxTokens: m.output } : {}),
          inputModalities: m.imageInput ? ["text", "image"] : ["text"],
        }));
      });
    } catch (error) {
      ctx.logger.warn(`dsh-baidu-dazi-connect: 模型发现注册失败（${String(error?.message ?? error).slice(0, 120)}）`);
    }

    ctx.effect(function* () {
      void (async () => {
        await refreshChannel({ force: true });
        await refreshCredit({ force: true });
        runtime.checks = buildChecks();
      })().catch(error => ctx.logger.warn(`dsh-baidu-dazi-connect: 启动自检失败 ${String(error?.message ?? error)}`));
      // 定时器按最小档跑，真正的节流在 pollTick 里按当前旋钮判断：
      // 这样在设置页把间隔从 5 分钟改成 60 分钟，不用重建定时器也不会立刻多打一次。
      const timer = setInterval(() => { void pollTick().catch(() => {}); }, Math.min(...POLL_STEPS_MS));
      yield () => clearInterval(timer);
    });
  }

  /**
   * 一轮轮询：读积分，然后按开关决定要不要自动签到。
   * 自动签到默认关；开起来也一天最多领一次，且先读状态再决定 —— 重启不会多领。
   */
  async function pollTick() {
    const credit = await refreshCredit({});
    const k = knobs();
    if (!k.autoCheckIn || !credit?.bonus) return credit;
    const today = localDateKey();
    if (credit.bonus.todaySigned || toggles.lastAutoCheckInDate === today) return credit;
    const result = await claimCheckIn();
    if (result.ok) {
      toggles.lastAutoCheckInDate = today;
      const saved = saveToggles(toggles);
      if (!saved.ok) ctx.logger.warn(`dsh-baidu-dazi-connect: 自动签到已领但日期没记下来（${saved.error}），今天可能再领一次（上游会拒）`);
      ctx.logger.info(`dsh-baidu-dazi-connect: 自动签到${result.granted ? "已领取今日积分" : "上游未发放（今天可能已签）"}`);
    } else {
      ctx.logger.warn(`dsh-baidu-dazi-connect: 自动签到失败 —— ${result.error}`);
    }
    return runtime.credit;
  }

  /* ---------------------------------------------------------------- 把手 */

  /**
   * 宿主（DSH）版本号。取法按可靠性依次尝试，**取不到就明说取不到** ——
   * 诊断里写一个猜的版本号比空着更坏：别人照着排查会排错方向。
   *
   * 注意这些候选**只有在宿主进程里才全部可用**：普通 node 读不到 app.asar，
   * 而插件跑在 Electron 里、fs 是被打过补丁的，所以 asar 路径在这里能成。
   * 另外 DSH 至今全部版本都是预发布（-rc.N / -alpha.N），profile 的 package.json
   * 里没有 version，别指望它。
   */
  function hostVersion() {
    const tries = [
      () => ctx.meta?.version,
      () => ctx.root?.meta?.version,
      () => ctx.fiber?.app?.meta?.version,
      () => process.env.DSH_VERSION,
      // 随包安装的 base 包：它的 version 就是宿主版本（list_bundles 里能看到同一个值）
      () => require(path.join(process.env.DSH_INSTALL_DIR || "", "package.json")).version,
      () => {
        const p = path.join(process.env.DSH_PROFILE_DIR || "", "node_modules", "@deepseek-ai", "dsh-base", "package.json");
        return p.length > 40 ? JSON.parse(fs.readFileSync(p, "utf8")).version : null;
      },
      () => JSON.parse(fs.readFileSync(path.join(process.env.DSH_INSTALL_DIR || "", "..", "package.json"), "utf8")).version,
    ];
    for (const t of tries) {
      try { const v = t(); if (typeof v === "string" && v) return v; } catch { /* 换下一个 */ }
    }
    return "未能取得";
  }

  /**
   * 诊断表。**每次读取现算**，不在启动自检时算一次就冻住 ——
   * 之前「选择器内启用数」这类由勾选决定的行会停在旧值：
   * 实测点完「推荐」启用数已是 11，诊断表还显示 5，排障时这种陈旧数字比没有更坏。
   */
  function buildChecks() {
    const ch = runtime.channel;
    const login = loginInfo();
    const enabledCount = modelViews().filter(m => m.enabled).length;
    return [
      // 版本必须是表的第一行：别人报障时第一个要回答的就是"你装的哪版"。
      // 原先整张表没有版本，只有归属头里带了版本号（用户看不见），
      // 于是"我这版对不对"这个问题答不出来 —— WorkBuddy 专门为此写了一节。
      ["插件版本", bundleVersion()],
      // 加载版本与磁盘版本不一致 = 代码改了但没重启。这个信息以前只能靠人猜，
      // 而「显示最新版却有旧 bug」正是最容易把人绕死的一种现场。
      ["磁盘上的版本", diskVersion()],
      ...(diskVersion() && diskVersion() !== bundleVersion()
        ? [["⚠ 需要重启", `磁盘已是 ${diskVersion()}，内存里跑的是 ${bundleVersion()} —— 改动还没生效，重启 DSH 才会加载新 JS 世代`]]
        : []),
      ["宿主版本", hostVersion()],
      ["选定模式", `${knobs().mode}（运行期可改；出厂默认来自 patch）`],
      ["实际通道", ch?.channel?.kind === "gateway" ? "云端网关（搭子 App 可以不开）" : ch?.channel?.kind === "local" ? "搭子本地代理" : "无"],
      ["网关地址", ch?.channel?.baseURL ?? "未取到"],
      ["积分上游", "https://console.bce.baidu.com/api/dumate/…"],
      ["网关 token", ch?.gatewayTokenInfo?.present ? `有效，剩 ${ch.gatewayTokenInfo.minutesLeft} 分钟` : `无（${ch?.gatewayTokenInfo?.error ?? "未取"}）`],
      ["登录账号", runtime.credit?.account ?? ch?.profiles?.find(p => p.active)?.displayName ?? "未登录"],
      ["Cookie 条数", String(ch?.cookieCount ?? 0)],
      ["目录模型总数", String(ch?.models?.length ?? 0)],
      ["目录来源", ch?.models?.length ? "本次现读" : (toggles.lastCatalog?.length ? `上次缓存（${new Date(toggles.catalogAt || 0).toLocaleString("zh-CN")}）` : "无")],
      ["选择器内启用数", String(enabledCount)],
      ["积分刷新间隔", `${Math.round(knobs().pollIntervalMs / 1000)} 秒`],
      ["最近上游错误", runtime.lastUpstreamError ?? "无"],
      // 限流是**账号级配额**（阈值上游未公布、我也复现不出稳定数字，别再写死），
      // 界面看不见它就会觉得"莫名其妙不能用" —— 所以只报真实计数，不报百分比。
      // 把这两格摆出来，一眼能看出是快撞了还是刚撞过。
      ["近 60 秒网关请求", (() => {
        const g = gatewayRateState();
        // 只报真实计数。原先还报「实测上限约 N 次/分钟，已用 X%」—— 那个上限复现不了，
        // 拿一个不知道的量当分母，会让人按不存在的额度做决策。
        return `${g.callsLast60s} 次`;
      })()],
      ["近 60 秒撞限流", (() => {
        const g = gatewayRateState();
        return g.hits429Last60s ? `${g.hits429Last60s} 次 —— 等待会按次数递增（15s→30s→60s 封顶）` : "无";
      })()],
      ["浏览器胶囊判定", runtime.pillView ? `${runtime.pillView.raw}（${new Date(runtime.pillView.at).toLocaleTimeString("zh-CN")}）` : "浏览器还没回报过（页面没开或没加载到本插件的客户端）"],
      ["登录方式", `${knobs().authSource}（本次实际用的：${ch?.authSource ?? "还没自检"}）`],
      ["手动 Cookie", login.manual.present
        ? `已导入 ${login.manual.count} 条（${login.manual.names.join(", ") || "无名"}），${new Date(login.manual.addedAt).toLocaleString("zh-CN")}；够用=${login.manual.sufficient ? "是" : `缺 ${login.manual.missing.join("、")}`}`
        : "没导入"],
      ["找过的 App 目录", (upstream.userDataCandidates?.() ?? []).map(tidyPath).join("、") || "这台机器没有可用的候选路径"],
      // 跨平台排障必须看得见「最终命中了哪个目录」，否则只能从 reasons 串里捞
      ["命中的 App 目录", tidyPath(ch?.dir ?? upstream.userDataDir() ?? "") || "没找到"],
    ];
  }

  // tidyPath / tidyText 已提到模块顶层：saveToggles 也在顶层，放这里它够不到。

  async function snapshot(view) {
    // 浏览器半段每次读取都会把它的可见性判定带回来（canTell/selected/visible）。
    // 「胶囊怎么不见了」这件事，只有它自己知道答案，别让下次排查靠猜。
    if (typeof view === "string" && view) {
      runtime.pillView = { at: Date.now(), raw: view.slice(0, 120) };
    }
    const ch = runtime.channel;
    // 直接问宿主：这个路由到底有没有被登记进供应商表、listModels 现在给几条。
    // 「选择器里看不见」这件事靠猜没用，把宿主的答复原样带回来。
    let hostView = null;
    try {
      const providers = await ctx.llm.listProviders();
      hostView = {
        providerCount: Array.isArray(providers) ? providers.length : null,
        daziListed: Array.isArray(providers) ? providers.some(p => p?.id === providerId) : null,
        daziName: Array.isArray(providers) ? (providers.find(p => p?.id === providerId)?.name ?? null) : null,
        models: (await ctx.llm.listModels(providerId).catch(() => null))?.map(m => m.id) ?? null,
      };
    } catch (error) {
      hostView = { error: tidyText(String(error?.message ?? error)).slice(0, 200) };
    }
    return {
      ok: ch?.ok === true,
      hostView,
      mode: knobs().mode,
      // 浏览器半段靠它判断「当前会话选中的是不是本插件的 provider」
      providerId,
      reasons: !enabled
        ? ["插件已禁用（config.enabled=false）：不会向任何上游发请求，也不会注册模型路由"]
        : (ch?.reasons ?? ["还没自检过"]).map(tidyText),
      channelKind: ch?.channel?.kind ?? null,
      baseURL: ch?.channel?.baseURL ?? null,
      port: ch?.channel?.port ?? null,
      gatewayToken: ch?.gatewayTokenInfo ?? null,
      account: runtime.credit?.account ?? ch?.profiles?.find(p => p.active)?.displayName ?? null,
      // 账号主键（accountId / bceUserId）不外发：同源接口是「可能被整段贴出去」的面，
      // 昵称已经够让人认出是哪个号了，主键只是多给一条定位线索。
      // 这句必须是**无条件的事实陈述**，不能由「有没有藏起来的值」推导 ——
      // 上一版写 `runtime.credit?.accountId ? "已隐藏" : ""`，而主键就在同一份响应的
      // credit.accountId 里发出去了：那句"已隐藏"是假的，比不写更坏。
      accountIdHidden: "本接口不返回账号主键",
      // 版本号：诊断页与「复制 JSON」都要能自证是哪版报的障。
      // 原先只有归属头里带版本（用户看不见），别人问"我这版对不对"就答不出来。
      version: bundleVersion(),
      dshVersion: hostVersion(),
      profiles: ch?.profiles ?? [],
      models: modelViews(),
      // 「选择器里到底有几个」用宿主的答复，不拿自己的 enabled 数自证 ——
      // 这两件事一旦不一致，就是过滤逻辑真的坏了，得让它俩当面比。
      pickerCount: Array.isArray(hostView?.models) ? hostView.models.length : null,
      catalogSource: runtime.channel?.models?.length ? "live" : (toggles.lastCatalog?.length ? "cache" : "none"),
      catalogAt: Number(toggles.catalogAt) || null,
      credit: runtime.credit,
      creditAt: runtime.creditAt,
      // 错误串一律在**出口**收敛成家目录缩写的形态。逐个赋值点补是补不完的 ——
      // 新增一处忘了就泄，而这一栏是设计来整段贴进问题反馈的。
      creditError: tidyText(runtime.creditError),
      lastUpstreamError: tidyText(runtime.lastUpstreamError),
      pollIntervalMs: knobs().pollIntervalMs,
      autoCheckIn: knobs().autoCheckIn,
      // 探测时间以每条记录自己的 observedAt 为准：顶层字段会被旧版进程的写入丢掉。
      realNamesObservedAt: (() => {
        const stamps = Object.values(toggles.realNames ?? {}).map(v => Number(v?.observedAt) || 0);
        return stamps.length ? Math.max(...stamps) : (Number(toggles.realNamesObservedAt) || null);
      })(),
      lastAutoCheckInDate: toggles.lastAutoCheckInDate ?? null,
      accounts: runtime.accounts,
      login: loginInfo(),
      checks: buildChecks(),
      stateFile: tidyPath(stateFile()),
    };
  }

  async function claimCheckIn() {
    // 签到是本项目**唯一会改变账号状态**的写接口，而且每天只结一次。
    // 原先没有任何去重：连点两次按钮、或自动签到与手动点击撞上，就是两次真实 POST。
    // 上游会挡掉第二次，但那意味着我们在拿用户的账号试错。
    if (claimInflight) return claimInflight;
    // 当日短路只在「读数确实是今天采的、且说已签」时生效 ——
    // 拿昨天的缓存判断"今天已签"会让人永远领不到。
    if (runtime.credit?.bonus?.todaySigned === true
      && localDateKey(new Date(runtime.credit.at || 0)) === localDateKey()) {
      return { ok: true, granted: false, already: true, credit: runtime.credit,
        note: "今天已经领过了（按上游今天的签到读数判断，没有再发请求）" };
    }
    claimInflight = (async () => {
      const ch = await refreshChannel({ force: true });
      if (!ch?.cloud) return { ok: false, error: "本机没有可用的百度搭子登录态" };
      try {
        // **领之前先读一次状态**。上游 `loginBonus` 返回 `result: true` 只说明
        // 「这次调用被接受了」，不等于奖励到账 —— 把它当"已到账"报就是假确认。
        // （融合自 dsh-baidu-dazi-connect-points 的做法：Never report a claim we cannot see.）
        const before = await ch.cloud.bonusInfo().catch(() => null);
        const accepted = await ch.cloud.claimBonus();
        await refreshCredit({ force: true });
        const after = runtime.credit?.bonus ?? null;
        const signedToday = (after?.signInDays ?? []).includes(localDateKey());
        const flipped = Boolean(after && before
          && signedToday
          && !(before.signInDays ?? []).includes(localDateKey()));
        const grew = Boolean(after && before && Number(after.totalPoints) > Number(before.totalPoints));
        const claimed = accepted === true && (flipped || grew);
        return {
          ok: true,
          // 保留 granted 这个名字兼容旧客户端，但它的含义现在是**核实过的到账**
          granted: claimed,
          accepted: accepted === true,
          claimed,
          already: claimed ? false : (signedToday && !flipped),
          credit: runtime.credit,
          // 三种话术分开：真到账 / 上游接受了但看不到到账 / 今天本来就领过。
          // 合成一句「已领取」就是把不确定当成确定来汇报。
          note: claimed ? "签到成功，奖励已到账（按上游今日签到读数核实）"
            : accepted === true && after ? "上游接受了这次领取，但签到状态没有变化 —— 以余额与签到读数为准，没有把它报成成功"
            : "上游没有给出可用的签到状态，无法核实是否到账",
        };
      } catch (error) {
        return { ok: false, error: tidyText(String(error?.message ?? error)).slice(0, 200) };
      }
    })().finally(() => { claimInflight = null; });
    return claimInflight;
  }

  /**
   * 推理档位探测：对真实网关发最小 chat/completions 请求，观察上游是否验证
   * `reasoning_effort`，并把结果写进 toggles.reasoningProbe 落盘。
   * 凭据走 liveState（和对话同一通道：网关 token 或本地端口），401 会作废 token，
   * 这里不替用户自动重试两次 —— 只返回明确的中文错误，绝不把 unknown 伪装成成功。
   */
  async function probeReasoningAction({ key, model }) {
    const keyName = typeof key === "string" && key ? key : (typeof model === "string" ? model : null);
    if (!keyName) return { ok: false, error: "缺少模型 key" };
    const known = modelViews();
    const match = known.find(m => m.key === keyName)
      ?? known.find(m => m.upstreamId === keyName || m.realModel === keyName);
    if (!match) return { ok: false, error: `目录里没有「${keyName.slice(0, 40)}」这个模型，探测没有发起` };

    // 现读通道：baseURL/authHeader 必须和对话一致，否则探的不是一个端点。
    let state;
    try {
      state = await getState({ awaitChannel: true });
    } catch (error) {
      return { ok: false, error: `拿不到通道信息，探测没有发起：${tidyText(String(error?.message ?? error)).slice(0, 160)}` };
    }
    if (!state.baseURL) return { ok: false, error: "本机没有可用的百度搭子登录态（网关地址取不到），探测没有发起" };
    if (state.channelKind === "local" && !state.port) {
      return { ok: false, error: "本地代理通道没有端口，探测没有发起（请先在搭子 App 里开启本地服务）" };
    }

    const endpoint = `${String(state.baseURL).replace(/\/$/, "")}/chat/completions`;
    const headers = {
      "Content-Type": "application/json",
      Accept: "text/event-stream",
      ...(state.authHeader ?? {}),
    };
    // 探测用目录里的 key（adapter 发请求时也直接用 key），不猜真实路由名。
    const wireModel = match.key;

    const send = async (effort, signal) => {
      const payload = {
        model: wireModel,
        stream: true,
        messages: [{ role: "user", content: "hi" }],
        max_tokens: 8,
        temperature: 0,
      };
      if (effort !== undefined) payload.reasoning_effort = effort;
      let res;
      try {
        res = await fetch(endpoint, {
          method: "POST", headers, body: JSON.stringify(payload), signal,
        });
      } catch (error) {
        return { status: 0, streamed: false, detail: `transport error: ${String(error)}` };
      }
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        return { status: res.status, streamed: false, ...probeErrorCodeOf(text) };
      }
      return { status: res.status, streamed: await probeReadFirstEvent(res) };
    };

    // 401 = 凭据失效：作废 token，明确报错，不写成 unknown 成功。
    let tokenStale = false;
    const wrappedSend = async (effort, signal) => {
      const r = await send(effort, signal);
      if (r.status === 401) {
        tokenStale = true;
        runtime.channel?.gateway?.invalidate?.();
        runtime.channelAt = 0;
      }
      return r;
    };

    let result;
    try {
      result = await probeModelReasoning({ send: wrappedSend });
    } catch (error) {
      return { ok: false, error: `探测过程异常：${tidyText(String(error?.message ?? error)).slice(0, 160)}` };
    }
    if (tokenStale) {
      return { ok: false, error: "百度搭子网关的登录态已失效，已作废让下次请求重取 —— 请在搭子 App 里重新登录后再探测" };
    }

    const record = {
      validation: result.validation,
      efforts: Array.isArray(result.efforts) ? result.efforts.filter(e => typeof e === "string") : [],
      at: Date.now(),
      requests: result.requests ?? 0,
    };
    if (typeof result.detail === "string") record.detail = result.detail.slice(0, 200);
    toggles.reasoningProbe = toggles.reasoningProbe ?? {};
    toggles.reasoningProbe[match.key] = record;
    const saved = saveToggles(toggles);
    if (!saved.ok) ctx.logger.warn(`dsh-baidu-dazi-connect: 推理档位探测结果没存下（${saved.error}），本次只在内存里`);
    ctx.emit("llm/models-updated", PROVIDER_ID);
    return { ok: true, state: await snapshot(), result: record };
  }

  /** 勾选 / 图片开关 / 显示名覆盖：点一下即生效并落盘。 */
  function setModelFlags({ key, enabled, imageInput, displayName }) {
    if (typeof key !== "string" || !key) return { ok: false, error: "缺 key" };
    // key 必须是目录里真存在的模型。原先只验「是不是字符串」，于是任何客户端（写错的、
    // 被篡改的、脚本乱试的）都能往 displayNames / disabledModels 里塞任意键，
    // 而这些只会随状态文件永久堆积 —— 分发出去的东西不能这样。
    const known = modelViews();
    if (!known.some(m => m.key === key)) {
      return { ok: false, error: `这台机器的搭子目录里没有「${key.slice(0, 40)}」这个模型，改动没有应用` };
    }
    // 显示名截断 + 去掉控制字符：长名会把选择器整行撑爆，控制字符会让界面与日志变乱
    const cleanName = typeof displayName === "string"
      ? displayName.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, 80)
      : null;
    const router = upstream.isAutoRouterModel(key);
    if (enabled === false) {
      if (!toggles.disabledModels.includes(key)) toggles.disabledModels.push(key);
      if (router) toggles.routerEnabled = toggles.routerEnabled.filter(k => k !== key);
    } else if (enabled === true) {
      toggles.disabledModels = toggles.disabledModels.filter(k => k !== key);
      // 路由别名要显式点亮：光把它从 disabledModels 里摘掉还不够（默认就是关的）
      if (router && !toggles.routerEnabled.includes(key)) toggles.routerEnabled.push(key);
    }
    if (imageInput === true || imageInput === false) toggles.imageInput[key] = imageInput;
    if (cleanName !== null) {
      if (cleanName) toggles.displayNames[key] = cleanName;
      else delete toggles.displayNames[key];
    }
    const saved = saveToggles(toggles);
    return { ok: saved.ok, error: saved.ok ? null : saved.error, file: saved.file, models: modelViews() };
  }

  /**
   * 运行期旋钮的写入。**白名单外的值必须回话说清楚，不许静默丢弃** ——
   * 原先 `POLL_STEPS_MS.includes(...)` 不匹配就直接跳过并回 `ok:true`，
   * 于是设置页的下拉框会"无声跳回"，用户以为是自己没点中。
   */
  function setKnobs(patch = {}) {
    const before = { ...toggles };
    const rejected = [];
    if (patch.mode !== undefined) {
      if (MODES.has(patch.mode)) toggles.mode = patch.mode;
      else rejected.push(`mode 只认 ${[...MODES].join(" / ")}，收到「${String(patch.mode).slice(0, 24)}」没有应用`);
    }
    if (patch.pollIntervalMs !== undefined) {
      const n = Number(patch.pollIntervalMs);
      if (POLL_STEPS_MS.includes(n)) toggles.pollIntervalMs = n;
      else rejected.push(`刷新间隔只认 ${POLL_STEPS_MS.map(m => `${m / 60000} 分钟`).join(" / ")}，收到「${String(patch.pollIntervalMs).slice(0, 24)}」没有应用`);
    }
    if (patch.activeProfileId !== undefined) {
      if (patch.activeProfileId === null || patch.activeProfileId === "") toggles.activeProfileId = null;
      else {
        // 账号档必须真的存在：只验「是不是字符串」的话，任意垃圾会永久留在状态文件，
        // 而且界面「本插件在用」会指着那一档，用户以为换成了自己输的号。
        const known = (runtime.channel?.profiles ?? upstream.listProfiles()?.profiles ?? []);
        const hit = known.find(p => p.profileId === patch.activeProfileId);
        if (hit) toggles.activeProfileId = hit.profileId;
        else rejected.push(`本机没有 id 为「${String(patch.activeProfileId).slice(0, 24)}」的搭子账号档，没有切换`);
      }
    }
    if (patch.autoCheckIn !== undefined) {
      if (patch.autoCheckIn === true || patch.autoCheckIn === false) toggles.autoCheckIn = patch.autoCheckIn;
      else rejected.push(`自动签到只认 true / false，收到「${String(patch.autoCheckIn).slice(0, 24)}」没有应用`);
    }
    if (patch.authSource !== undefined) {
      if (AUTH_SOURCES.has(patch.authSource)) toggles.authSource = patch.authSource;
      else rejected.push(`登录方式只认 ${[...AUTH_SOURCES].join(" / ")}，收到「${String(patch.authSource).slice(0, 24)}」没有应用`);
    }
    // 同源策略。默认 compat 而不是 strict：strict 会拒掉域名形式的 Host，
    // 而反向代理与隧道正是那种访问方式 —— 我自己因"默默收紧"锁住过真实用户一次，不再犯。
    if (patch.originPolicy !== undefined) {
      if (ORIGIN_POLICIES.has(patch.originPolicy)) toggles.originPolicy = patch.originPolicy;
      else rejected.push(`同源策略只认 ${[...ORIGIN_POLICIES].join(" / ")}，收到「${String(patch.originPolicy).slice(0, 24)}」没有应用`);
    }
    const saved = saveToggles(toggles);
    // 不在这里手工回滚：saveToggles 失败时会自己按磁盘内容还原内存（且只在读得到磁盘时还原）。
    // 原先这里 `Object.assign(toggles, before)` 看着像回滚，但 before 是浅拷贝且缺键时救不回来。
    if (!saved.ok) return { ok: false, error: saved.error, warning: saved.warning };
    // 改了账号档或通道 = 手上的数据全部作废，强制重读
    if (before.activeProfileId !== toggles.activeProfileId || before.mode !== toggles.mode) {
      runtime.channelAt = 0; runtime.creditAt = 0;
    }
    if (rejected.length) return { ok: false, error: rejected.join("；"), knobs: knobs(), partial: true };
    return { ok: true, knobs: knobs() };
  }

  /**
   * 一键设置启用集。
   *
   * - `recommended`：**每个互不相同的后端只留一行**。实测有五个 id 落到同一个后端
   *   （glm-5 / ernie-4.5-turbo-vl-32k / qwen2.5-vl-32b-instruct / deepseek-v4-flash-0731 /
   *   deepseek-v41-flash 全是 deepseek-v4.1-flash-low-latency-1017），
   *   全开着就是选择器里五个名字不同、行为一样的行；同组里留上下文窗口最大的那行，
   *   并列时按 key 排第一（确定性，不随目录顺序抖）。自动路由档位一律关。
   * - `all` / `none`：整组开关，省得一行行点。
   */
  function applyDefaults(kind) {
    const views = modelViews();
    const userRows = views.filter(m => !m.isRouter);
    if (kind === "all") {
      toggles.disabledModels = [];
      toggles.routerEnabled = views.filter(m => m.isRouter).map(m => m.key);
    } else if (kind === "none") {
      toggles.disabledModels = views.map(m => m.key);
      toggles.routerEnabled = [];
    } else {
      const groups = new Map();
      for (const m of userRows) {
        const backend = m.realModel || m.key;
        const prev = groups.get(backend);
        const size = Number(m.contextInput ?? m.context ?? 0);
        if (!prev || size > prev.size || (size === prev.size && m.key < prev.key)) groups.set(backend, { key: m.key, size });
      }
      const keep = new Set([...groups.values()].map(g => g.key));
      toggles.disabledModels = views.filter(m => !keep.has(m.key)).map(m => m.key);
      toggles.routerEnabled = [];
    }
    const saved = saveToggles(toggles);
    if (!saved.ok) return { ok: false, error: saved.error };
    // 人主动点出来的批量改动直接广播一次：签名去重是给 5 分钟轮询用的，
    // 这里要是因为「集合大小没变」而不广播，选择器就会停在旧的一套上。
    try { ctx.emit("llm/models-updated", providerId); } catch { /* 事件不可用时下次刷新自然带上 */ }
    return { ok: true, kept: modelViews().filter(m => m.enabled).map(m => m.key) };
  }

  /**
   * 逐账号读积分（设置页那张表）。
   * 只在人点开时才发请求 —— 每档一次余额 + 一次签到状态，
   * 让它在后台按刷新间隔自动跑等于替用户多烧 N 倍请求量。
   */
  async function readAllAccounts() {
    const bundle = upstream.listProfiles();
    const rows = [];
    for (const p of bundle.profiles) {
      const row = { profileId: p.profileId, displayName: p.displayName, usable: p.usable, active: p.active, selected: p.profileId === knobs().profileId || (!knobs().profileId && p.active) };
      if (!p.usable) { row.error = "这一档的 Cookie 解不开（多半是 App 重装后换了密钥），需要在搭子里重新登录"; rows.push(row); continue; }
      try {
        const client = upstream.clientForProfile(p.profileId, bundle);
        const [packages, bonus, info] = await Promise.all([
          client.cloud.packages(),
          client.cloud.bonusInfo().catch(() => null),
          client.cloud.userInfo().catch(() => null),
        ]);
        const sum = upstream.summarizePackages(packages);
        row.available = sum.available;
        row.packages = sum.packages.map(q => ({ type: q.packageType, source: q.source, remain: q.remain, total: q.total, expireDate: q.expireDate }));
        row.account = info?.displayName || p.displayName;
        row.bonus = bonus ? { todaySigned: (bonus.signInDays ?? []).includes(localDateKey()), totalTimes: bonus.totalTimes ?? 0, totalPoints: bonus.totalPoints ?? 0 } : null;
      } catch (error) {
        // 这一行会直接渲染在设置页，也会随 accounts 进诊断面 → 必须缩家目录
        row.error = tidyText(String(error?.message ?? error)).slice(0, 160);
      }
      rows.push(row);
    }
    runtime.accounts = { at: Date.now(), rows, reason: bundle.reason ? tidyText(bundle.reason) : null };
    return runtime.accounts;
  }

  /**
   * 恢复默认：把勾选、图片开关、显示名覆盖、路由别名白名单、自动签到全部退回出厂状态。
   * 只动本插件自己的状态文件，不碰上游、不碰 DSH 配置。
   * 之所以要有这个按钮：这些开关都是点一下即生效的，试完想回到起点不该手改 JSON。
   */
  function resetToggles() {
    toggles.disabledModels = [];
    toggles.imageInput = {};
    toggles.displayNames = {};
    toggles.routerEnabled = [];
    toggles.autoCheckIn = false;
    toggles.lastAutoCheckInDate = null;
    toggles.reasoningProbe = {};
    const saved = saveToggles(toggles);
    return { ok: saved.ok, error: saved.ok ? null : saved.error, file: saved.file };
  }

  /**
   * 解出用户手动导入的 Cookie —— **只在内存里存在**，每次要用现解，不缓存在字段上，
   * 免得快照、日志、错误信息里无意间把它带出去。
   * 返回三种状态，不能都压成 null：「没导入」和「导入过但解不开」是两件完全不同的事，
   * 后者说明密钥文件出问题，用户需要重新导入，而不是以为没导。
   */
  function manualCookies() {
    if (!toggles.manualCookiesCipher) return { cookies: null, why: "none" };
    const key = readCookieKey();
    if (!key) return { cookies: null, why: "key-missing" };
    try { return { cookies: upstream.decryptCookies(toggles.manualCookiesCipher, key), why: null }; }
    catch { return { cookies: null, why: "cipher-undecryptable" }; }
  }

  /**
   * 本次实际用的是哪份凭据。取的是最近一次自检里上游认下的那条路，
   * 不是配置里写了什么 —— 配置说 auto、桌面版又可用时，真正在用的就是 app。
   */
  function authSourceUsedNow() {
    return runtime.channel?.authSource ?? null;
  }

  /** 登录方式与手动 Cookie 的对外形状：只有名字、时间、够不够，绝不带值。 */
  function loginInfo() {
    const m = manualCookies();
    const cookies = m.cookies;
    const check = cookies ? upstream.checkCookies(cookies) : null;
    return {
      authSource: knobs().authSource,
      // 配置值与**实际生效值**分开报：两者不一致时界面要能看出来，否则用户会被 auto 骗
      inUse: authSourceUsedNow(),
      manual: {
        present: !!cookies,
        // 三种状态分开报，界面才有话可说
        state: m.why ?? (check?.ok ? "ok" : "incomplete"),
        count: cookies?.length ?? 0,
        names: toggles.manualCookieNames,
        addedAt: toggles.manualCookiesAt || null,
        sufficient: check?.ok ?? false,
        missing: check?.missing ?? upstream.REQUIRED_COOKIES,
      },
      // 注意这里必须是值，不是函数引用 —— 函数在 JSON.stringify 里会被整个丢掉，
      // 界面拿到的就是 undefined，看起来像「没装 App」。
      app: { available: runtime.appAvailable },
    };
  }

  async function importManualCookies(text) {
    const parsed = upstream.parseCookieInput(text);
    if (parsed.error) return { ok: false, error: parsed.error };
    const check = upstream.checkCookies(parsed.cookies);
    if (!check.ok) {
      return {
        ok: false,
        error: `粘进来的 ${parsed.cookies.length} 条里缺 ${check.missing.join("、")}。最少要 bce-sessionid 与 bce-user-info 两个；`
          + "bce-sessionid 是 HttpOnly，浏览器控制台 document.cookie 读不到，得从 DevTools → Application → Cookies 或某个请求的 Cookie 头里复制",
        parsed: { format: parsed.format, count: parsed.cookies.length, missing: check.missing },
      };
    }
    const key = cookieKey();
    if (!key) return { ok: false, error: "造不出本地密钥文件（~/.dsh/dazi-cookies.key），先确认 DSH 数据目录可写" };
    // 先拿它去换一个真 token，成功才存 —— 存一份换不到东西的 Cookie 只会让人以为登录好了
    let verified = null;
    try {
      const probe = upstream.clientFromCookies(parsed.cookies, upstream.userDataDir());
      verified = await probe.gateway.get({ force: true });
    } catch (e) {
      return { ok: false, error: `Cookie 格式没问题，但上游不给网关 token：${String(e?.message ?? e).slice(0, 140)}`, parsed: { format: parsed.format, count: parsed.cookies.length } };
    }
    toggles.manualCookiesCipher = upstream.encryptCookies(parsed.cookies, key);
    toggles.manualCookieNames = parsed.cookies.map(c => c.name);
    toggles.manualCookiesAt = Date.now();
    const saved = saveToggles(toggles);
    if (!saved.ok) {
      toggles.manualCookiesCipher = null; toggles.manualCookieNames = []; toggles.manualCookiesAt = 0;
      return { ok: false, error: `验证通过了但存不下来：${saved.error}` };
    }
    runtime.channelAt = 0; runtime.creditAt = 0;
    await refreshNow();
    // 说清楚这份 Cookie 现在**到底有没有被用上**。auto + 桌面版可用时它只是备胎，
    // 而导入 Cookie 的人多半正是想换一个账号 —— 不写这句，他会以为已经换上了。
    const src = knobs().authSource;
    const inUse = authSourceUsedNow();
    const note = inUse === "manual"
      ? "当前正在使用手动导入的 Cookie。"
      : `已存下，但本次实际用的是「${inUse === "app" ? "桌面版登录态" : "无"}」——登录方式选的是 ${src}。想强制用手动 Cookie，把登录方式改成「只用手动导入 Cookie」。`;
    return { ok: true, verified: true, inUse, note, format: parsed.format, count: parsed.cookies.length, names: toggles.manualCookieNames };
  }

  function clearManualCookies() {
    toggles.manualCookiesCipher = null;
    toggles.manualCookieNames = [];
    toggles.manualCookiesAt = 0;
    const saved = saveToggles(toggles);
    runtime.channelAt = 0; runtime.creditAt = 0;
    return { ok: saved.ok, error: saved.ok ? null : saved.error };
  }

  async function refreshNow() {
    await refreshChannel({ force: true });
    await refreshCredit({ force: true });
    return snapshot();
  }

  /* ---------------------------------------------------------------- 命令 */

  ctx.inject(["commands"], (scoped) => {
    scoped.commands.register({
      name: "dazi",
      description: "百度搭子：连接通道、积分余额、签到状态与模型目录（只读）",
      input: { hint: "models | refresh | doctor" },
      handler: async ({ rawInput }) => {
        const sub = String(rawInput ?? "").trim().toLowerCase();
        if (sub === "models" || sub === "refresh") {
          const ch = await refreshChannel({ force: true });
          if (sub === "refresh") await refreshCredit({ force: true });
          const views = modelViews();
          const lines = views.map(m => `· ${m.displayName} (${m.key})${m.enabled ? "" : "〔未启用〕"}${m.imageInput ? "〔图片〕" : ""} ctx=${fmtTokens(m.contextInput ?? m.context)}${m.realModel ? ` → ${m.realModel}` : ""}`);
          return {
            kind: "success",
            text: `通道：${ch?.channel?.kind === "gateway" ? "云端网关（搭子 App 可以不开）" : ch?.channel?.kind === "local" ? `本地代理 ${ch.channel.baseURL}` : "不可用"}\n`
              + `token：${ch?.gatewayTokenInfo?.present ? `剩 ${ch.gatewayTokenInfo.minutesLeft} 分钟` : "无"}\n`
              + `模型 ${views.length}：\n${lines.join("\n")}\n`,
          };
        }
        if (sub === "doctor") {
          await refreshNow();
          const s = await snapshot();
          return {
            kind: "success",
            text: JSON.stringify({
              ok: s.ok, mode: s.mode, channelKind: s.channelKind, baseURL: s.baseURL, reasons: s.reasons,
              hostView: s.hostView,
              gatewayToken: s.gatewayToken, account: s.account,
              profiles: s.profiles.map(p => ({ name: p.displayName, active: p.active, hasCookies: p.hasCookies })),
              enabledModels: s.models.filter(m => m.enabled).length, totalModels: s.models.length,
              catalogSource: s.catalogSource, catalogAt: s.catalogAt,
              creditError: s.creditError, lastUpstreamError: s.lastUpstreamError,
              checks: s.checks, stateFile: s.stateFile,
              // 登录方式与手动 Cookie 的机器可读形状（只有名字与状态，没有值）——
              // 检查表里有人话版本，这一份是给贴进问题反馈时能对着看的
              login: s.login,
            }, null, 1) + "\n",
          };
        }
        const credit = await refreshCredit({ force: sub === "now" });
        if (!credit) return { kind: "error", text: `读不到积分：${runtime.creditError ?? runtime.channel?.reasons?.join("；") ?? "未知原因"}` };
        return { kind: "success", text: renderCredit(credit, runtime.channel) };
      },
    });
  });

  /* ---------------------------------------------------------------- 工具 */

  const textOutput = { schema: { type: "string" }, render: (_args, value) => [{ type: "text", text: String(value) }] };

  ctx.inject(["tools"], (scoped) => {
    scoped.tools.register({
      name: "dazi_credits",
      description: "只读查询本机百度搭子账号的积分余额、积分包构成与今日签到状态。",
      parameters: { type: "object", properties: {} },
      output: textOutput,
      async execute() {
        // 禁用不是错误状态，别抛一句「读不到积分：未知」把人绕进去 —— 直接说清是开关的事。
        if (!enabled) return "百度搭子插件当前已禁用（config.enabled=false），不会向上游发任何请求。要在 设置 → 百度搭子 里启用，或改回配置后重启 DSH。";
        const credit = await refreshCredit({});
        if (!credit) throw new Error(`读不到积分：${runtime.creditError ?? runtime.channel?.reasons?.map(tidyText).join("；") ?? "未知"}`);
        return renderCredit(credit, runtime.channel);
      },
    });

    scoped.tools.register({
      name: "dazi_models",
      description: "只读列出本机百度搭子当前可用的模型（来自云端模型网关目录），含上下文窗口与图片输入能力。",
      parameters: { type: "object", properties: {} },
      output: textOutput,
      async execute() {
        if (!enabled) return "百度搭子插件当前已禁用（config.enabled=false）。启用后再问。";
        const ch = await refreshChannel({ force: true });
        const views = modelViews();
        const text = views.map(m => `${m.key}\t${m.displayName}\tenabled=${m.enabled}\timage=${m.imageInput}\tctx=${fmtTokens(m.contextInput ?? m.context)}${m.realModel ? `\treal=${m.realModel}` : ""}`).join("\n");
        return `通道：${ch?.channel?.kind ?? "无"}（${ch?.channel?.baseURL ?? "-"}）｜token ${ch?.gatewayTokenInfo?.present ? `剩 ${ch.gatewayTokenInfo.minutesLeft} 分钟` : "无"}\n${text || "（目录为空）"}`;
      },
    });

    // 本插件唯一会花钱的能力之一：只能由人显式调用。
    scoped.tools.register({
      name: "dazi_claim_checkin",
      description: "领取百度搭子当日签到积分（真实到账，每天一次）。",
      parameters: { type: "object", properties: {} },
      output: textOutput,
      async execute() {
        if (!enabled) return "百度搭子插件当前已禁用（config.enabled=false），签到也不会执行。";
        const result = await claimCheckIn();
        if (!result.ok) throw new Error(result.error ?? "领取失败");
        return result.granted
          ? "今日签到积分已领取。"
          : `上游没有发放（今天可能已领过）。当前余额 ${fmtNum(runtime.credit?.available)} 积分。`;
      },
    });
  });

  /* ---------------------------------------------------------------- 同源 HTTP 面（给浏览器半段） */

  ctx.inject(["webServer"], (scoped) => {
    const ownOrigin = (() => { try { return scoped.webServer.getOrigin(); } catch { return null; } })();

    /**
     * 同源判定：**拿 Origin 的 host 与「这个请求自己打到的 Host」比**，不是与 getOrigin() 字符串比。
     *
     * 这是 v0.9.10 引入的一个真实回归的根因（别人装完反馈：模型勾选、导入 Cookie、签到
     * 全部报 `forbidden-origin`，而读一切正常）：`getOrigin()` 只返回一个地址
     * （通常是 `http://127.0.0.1:<端口>`），但用户完全可能用 `http://localhost:<端口>`、
     * 局域网 IP 或远程隧道打开同一个 GUI。浏览器对 **GET 不发 Origin、对 POST 必发 Origin**，
     * 于是「读得到、写全 403」—— 字符串相等这个判据本身就错了。
     *
     * Origin-vs-请求 Host 才是浏览器同源模型的定义，且天然兼容 localhost / LAN / 隧道 / 反代；
     * 而恶意本地网页**无法**伪造或不发 Origin（跨源 POST 必带 Origin），所以它照样挡住 CSRF。
     */
    const normHost = h => {
      let s = String(h ?? "").trim().toLowerCase().replace(/\.$/, "");
      if (s.startsWith("http://") || s.startsWith("https://")) { try { s = new URL(s).host; } catch { /* 原样 */ } }
      // localhost 与 127.0.0.1 在浏览器眼里是两个 origin，但对这台机器上的服务是同一个地方
      s = s.replace(/^localhost(:|$)/, "127.0.0.1$1");
      s = s.replace(/^\[::1\](:|$)/, "[::1]$1");
      return s;
    };
    const hostOf = u => { try { return normHost(new URL(u).host); } catch { return ""; } };
    const ownHost = ownOrigin ? hostOf(ownOrigin) : "";
    // 读口收到的是 Web Request（headers.get），写口收到的是 Node 风格 req（普通对象）。
    // 只按一种形状取值，另一种就会当场抛 —— 这里两种都吃。
    const hdr = (request, name) => {
      const h = request?.headers;
      if (!h) return null;
      if (typeof h.get === "function") { try { return h.get(name); } catch { return null; } }
      const keys = Object.keys(h).find(k => k.toLowerCase() === String(name).toLowerCase());
      return keys ? h[keys] : null;
    };

    // Electron 桌面壳的自有源：第二台机器实测过界面的写请求**根本不带 Origin**，
    // 而某些加载形态下带的是壳协议或沙箱 iframe 的字面量 null。
    // 这三种都必须放行，否则桌面端用户照样被锁在门外（v0.9.18 就漏了这个，
    // 由对方的修复报告补上 —— 他的探针比我远程猜测更可信）。
    const SHELL_ORIGINS = new Set(["app://app", "app://shell", "null"]);
    // 放行 `Origin: null` 的安全依据（不是"反正本机服务没人打"这种安慰）：
    //   ① 本接口只吃 application/json，跨站 JSON POST 必然触发 CORS 预检，
    //      而这里不回答 OPTIONS，浏览器根本发不到业务逻辑；
    //   ② 表单式简单请求（x-www-form-urlencoded / text/plain）不过 JSON.parse 这一关；
    //   ③ 真能不带 Origin 打到这里的只有本机进程 —— 而它本来就能直接读写
    //      ~/.dsh/dazi-state.json，拦它没有实际收益，只会拦住自家界面。
    const isShellOrigin = v => SHELL_ORIGINS.has(String(v).trim().toLowerCase());

    const originAllowed = request => {
      const reqOrigin = hdr(request, "origin");
      // 同源 GET 通常不带 Origin；非浏览器本机客户端（curl 等）也不带。
      // 浏览器**不可能**让一个跨源 POST 不带 Origin，所以「没带」只可能是本机直连，放行。
      if (!reqOrigin) return true;
      if (isShellOrigin(reqOrigin)) return true;
      const h = hostOf(reqOrigin);
      if (!h) return false;                       // Origin 存在但解析不了 = 不是正常浏览器请求
      // 判据来源取全部：Node 风格 req 有 host 头；Web Request 的 host 头是 fetch 禁止头名，
      // undici 会直接丢掉它 —— 那种情况下只能靠 request.url 的 host。少一条路就会误拒。
      const reqHost = normHost(hdr(request, "host"));
      const hosts = [reqHost, hostOf(request?.url), ownHost].filter(Boolean);
      if (!hosts.includes(h)) return false;
      // ↑ 到这一步 Origin 与请求 Host 一致 —— 但**这本身挡不住 DNS rebinding**：
      //   恶意页面把 evil.com 解析到 127.0.0.1，浏览器就会同时带上 Host: evil.com
      //   与 Origin: http://evil.com，两者"一致"，于是被放行。
      //   融合自 dsh-baidu-dazi-connect-points 的一层：Host 必须真的是回环/本机监听地址。
      //   但那条严格规则会打断反向代理与隧道访问（Host 是域名时一律拒），
      //   而我自己就犯过"默默收紧把正常用户锁在门外"的错，所以这里做成显式开关：
      //   compat（默认，兼容 LAN/隧道/反代）| strict（只认回环与自家地址）。
      if (knobs().originPolicy !== "strict") return true;
      const bare = h.replace(/^\[|\]$/g, "");
      const isLoopback = bare === "127.0.0.1" || bare === "localhost" || bare === "::1" || /^127\./.test(bare);
      const isPrivateIp = /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(bare);
      return isLoopback || isPrivateIp || (ownHost && h === ownHost);
    };

    const json = (value, status = 200) => new Response(JSON.stringify(value), {
      status, headers: { "Content-Type": "application/json; charset=utf-8" },
    });

    const disposeState = scoped.webServer.register({
      kind: "exact",
      path: "/api/dumate/state",
      resource: async request => (originAllowed(request)
        ? json(await snapshot(new URL(request.url, "http://local").searchParams.get("view")))
        : json({ error: "forbidden-origin", hint: `Origin 与本机服务地址不一致（若你用局域网 IP 或隧道访问 DSH，这是正常的，反馈时把这一行贴出来）` }, 403)),
    });

    const disposeAction = scoped.webServer.register({      kind: "exact",
      path: "/api/dumate/action",
      handler: async (req, res) => {
        const write = (status, payload) => {
          res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
          res.end(JSON.stringify(payload));
        };
        if (req.method !== "POST") return write(405, { ok: false, error: "method-not-allowed" });
        const originHeader = hdr(req, "origin");
        // 写口的判据同读口：**Origin 的 host 必须等于这个请求打到的 Host**。
        // 不再要求「必须带 Origin」—— 浏览器跨源 POST 一定带 Origin，所以「没带」只可能是
        // 本机 curl 这类非浏览器客户端；把它们拒掉正是上一版把用户锁在门外的原因之一。
        if (!originAllowed(req)) {
          return write(403, {
            ok: false, error: "forbidden-origin",
            hint: "写操作要求请求的来源与本机服务地址一致。若你用局域网 IP、localhost 或隧道打开 DSH，请把下面这行原样反馈：",
            got: originHeader ?? "(不带 Origin)", servedHost: normHost(hdr(req, "host")), ownOrigin: ownOrigin ?? "(取不到)",
          });
        }
        let body;
        try { const raw = await readBody(req); body = raw ? JSON.parse(raw) : {}; }
        catch { return write(400, { ok: false, error: "bad-json" }); }

        try {
          if (body.action === "refresh") { await refreshNow(); return write(200, { ok: true, state: await snapshot() }); }
          if (body.action === "model") {
            const r = setModelFlags({ key: body.key, enabled: body.enabled, imageInput: body.imageInput, displayName: body.displayName });
            return write(200, r.ok ? { ok: true, state: await snapshot() } : { ok: false, error: r.error });
          }
          if (body.action === "claim") {
            const r = await claimCheckIn();
            // 必须把 accepted / claimed / note 一起透传：只挑 granted 的话，
            // 「上游接受了但没到账」在界面上就退化成一次普通领取（login 分支犯过同样的错）。
            return write(200, r.ok
              ? { ok: true, granted: r.granted, accepted: r.accepted, claimed: r.claimed,
                  already: r.already, note: r.note, state: await snapshot() }
              : { ok: false, error: r.error });
          }
          if (body.action === "probeReasoning") {
            // 探测会真实发几次最小请求，消耗少量积分；界面须标注。
            const r = await probeReasoningAction({ key: body.key, model: body.model });
            return write(200, r.ok
              ? { ok: true, state: r.state, result: r.result }
              : { ok: false, error: r.error });
          }
          if (body.action === "knobs") {
            const r = setKnobs({ mode: body.mode, pollIntervalMs: body.pollIntervalMs, activeProfileId: body.activeProfileId, autoCheckIn: body.autoCheckIn, authSource: body.authSource, originPolicy: body.originPolicy });
            if (!r.ok) return write(200, { ok: false, error: r.error });
            await refreshNow();
            return write(200, { ok: true, state: await snapshot() });
          }
          if (body.action === "accounts") {
            // 逐账号读余额：只在人点开时才发这一批请求
            await readAllAccounts();
            return write(200, { ok: true, state: await snapshot() });
          }
          if (body.action === "name") {
            const r = setModelFlags({ key: body.key, displayName: body.displayName });
            return write(200, r.ok ? { ok: true, state: await snapshot() } : { ok: false, error: r.error });
          }
          if (body.action === "reset") {
            const r = resetToggles();
            if (!r.ok) return write(200, { ok: false, error: r.error });
            runtime.channelAt = 0;
            await refreshNow();
            return write(200, { ok: true, state: await snapshot() });
          }
          if (body.action === "defaults") {
            const kind = ["recommended", "all", "none"].includes(body.kind) ? body.kind : "recommended";
            const r = applyDefaults(kind);
            if (!r.ok) return write(200, { ok: false, error: r.error });
            return write(200, { ok: true, kept: r.kept.length, state: await snapshot() });
          }
          if (body.action === "login") {
            if (body.kind === "import") {
              const r = await importManualCookies(body.text);
              // 回执字段一律透传，别在这里重新拼一份 —— 上一版就是这么把 note/inUse 拼丢的，
              // 于是「存了但没用上」这件事用户在界面上永远看不到。
              return write(200, r.ok
                ? { ok: true, verified: r.verified, inUse: r.inUse, note: r.note, format: r.format, count: r.count, names: r.names, state: await snapshot() }
                : { ok: false, error: r.error, parsed: r.parsed });
            }
            if (body.kind === "clear") {
              const r = clearManualCookies();
              if (!r.ok) return write(200, { ok: false, error: r.error });
              await refreshNow();
              return write(200, { ok: true, state: await snapshot() });
            }
            if (body.kind === "source") {
              if (!AUTH_SOURCES.has(body.value)) return write(200, { ok: false, error: `登录方式只认 ${[...AUTH_SOURCES].join("/")}` });
              toggles.authSource = body.value;
              const saved = saveToggles(toggles);
              if (!saved.ok) return write(200, { ok: false, error: saved.error });
              runtime.channelAt = 0; runtime.creditAt = 0;
              await refreshNow();
              return write(200, { ok: true, state: await snapshot() });
            }
            return write(200, { ok: false, error: `login 只支持 import/clear/source` });
          }
          return write(200, { ok: false, error: `unknown action: ${String(body.action ?? "")}` });
        } catch (error) {
          return write(500, { ok: false, error: String(error?.message ?? error).slice(0, 200) });
        }
      },
    });

    // 生成器形式：注册在体内发生，yield 出去的才是卸载时要跑的 disposer。
    // 写成 ctx.effect(() => dispose()) 会在挂载那一刻就把路由拆掉（v0.1 就踩过）。
    ctx.effect(function* () {
      yield () => { disposeState(); disposeAction(); };
    });
  });
  // UI 半段只走上面这个同源面：ctx 是 Cordis 代理，插件不能往它身上挂自定义属性。
}

/**
 * 目录签名：只取会影响选择器的字段。顺序无关（先按 key 排），
 * 免得上游数组顺序抖一下就多发一次 models-updated。
 */
function catalogSignature(models) {
  if (!Array.isArray(models) || !models.length) return "";
  return models
    .map(m => `${m.key}|${m.id}|${m.imageInput ? 1 : 0}|${m.contextInput ?? m.context ?? 0}|${m.output ?? 0}`)
    .sort()
    .join(";");
}

/** 落盘用的指纹：比签名多带上顺序，因为缓存读回来要照原顺序再排一次。 */
function catalogFingerprint(models) {
  return JSON.stringify((models ?? []).map(m => [m.key, m.id, m.imageInput, m.contextInput ?? m.context ?? null, m.output ?? null]));
}

/** 上游给的顺序不稳，按「数字感知」的键名排，让选择器每次看到的次序一样。 */
function compareModelKeys(a, b) {
  const pa = String(a).split(/(\d+)/), pb = String(b).split(/(\d+)/);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] ?? "", y = pb[i] ?? "";
    if (x === y) continue;
    const nx = Number(x), ny = Number(y);
    if (String(x).match(/^\d+$/) && String(y).match(/^\d+$/)) return nx - ny;
    return x < y ? -1 : 1;
  }
  return 0;
}

function fmtTokens(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return "?";
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(v % 1_000_000 ? 2 : 0)}M`;
  if (v >= 1000) return `${Math.round(v / 1000)}K`;
  return String(v);
}

function fmtNum(n) {
  const v = Number(n);
  return Number.isFinite(v) ? v.toLocaleString("zh-CN", { maximumFractionDigits: 2 }) : "?";
}

function fmtDate(sec) {
  const s = Number(sec);
  if (!s || s > 4102444800) return "长期";
  const d = new Date(s * 1000);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function renderCredit(c, ch) {
  const lines = [];
  if (ch?.channel?.kind) {
    lines.push(`通道：${ch.channel.kind === "gateway" ? "云端网关（搭子 App 可以不开）" : `本地代理 ${ch.channel.baseURL}`}`);
  }
  lines.push(`百度搭子 · ${c.account}`);
  lines.push(`可用积分 ${fmtNum(c.available)}（24 小时花掉 ${fmtNum(c.consumed24h)}，7 天 ${fmtNum(c.consumed7d)}）`);
  for (const p of c.packages ?? []) lines.push(`· ${p.packageType}/${p.source}：余 ${fmtNum(p.remain)} / ${fmtNum(p.total)}，到期 ${fmtDate(p.expireDate)}`);
  if (c.bonus) lines.push(`签到：今日${c.bonus.todaySigned ? "已签" : "未签"}，累计 ${c.bonus.totalTimes} 次 / ${c.bonus.totalPoints} 分`);
  if (c.expiringSoon?.length) lines.push(`三天内过期：${c.expiringSoon.map(p => `${fmtNum(p.remain)}（${p.daysLeft} 天）`).join("、")}`);
  // 这两条是「余额为什么和上游不一样」的唯一线索，不写出来就只能靠人猜
  if (c.unrecognizedStatus?.length) lines.push(`⚠ 上游有 ${c.totalCount} 个积分包，其中状态字段认不出来的：${c.unrecognizedStatus.join("、")} —— 这些包没算进余额`);
  if (c.expiredHeld > 0) lines.push(`注：有 ${fmtNum(c.expiredHeld)} 分所在的包上游仍标可用、但按到期时间已过期，未计入余额`);
  return lines.join("\n") + "\n";
}
