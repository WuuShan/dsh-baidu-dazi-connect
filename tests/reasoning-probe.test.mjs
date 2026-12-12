// 推理档位探测算法的离线单测。
//
// 探测本身要打真实网关，没法在回归里跑；但「怎么判读响应」是纯逻辑，
// 必须从源码里把那段抠出来跑一遍完整矩阵，否则拼错拒绝码、把空 200 当成功
// 这类错误只能等用户点了探测才发现。
// 抠源码而不是复制实现：复制一份迟早和 index.js 漂。
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ROOT = path.join(import.meta.dirname, "..");
const idx = fs.readFileSync(path.join(ROOT, "index.js"), "utf8");

const startMark = "const PROBE_EFFORT_CANDIDATES";
const endMark = "后端 id → 上游亲口给过的名字";
const si = idx.indexOf(startMark);
assert.ok(si > 0, "index.js 里找不到探测算法起点");
const ei = idx.lastIndexOf("/**", idx.indexOf(endMark, si));
assert.ok(ei > si, "index.js 里找不到探测算法终点");
const block = idx.slice(si, ei);

const tmp = path.join(require("os").tmpdir(), `probe-algo-${Date.now()}.cjs`);
fs.writeFileSync(tmp, `const crypto = require("crypto");\n${block}\nmodule.exports = { PROBE_EFFORT_CANDIDATES, probeModelReasoning, probeErrorCodeOf, probeReadFirstEvent, probeIsEffortRejection, probeIsAcceptance };\n`);
const {
  PROBE_EFFORT_CANDIDATES, probeModelReasoning, probeErrorCodeOf,
  probeReadFirstEvent, probeIsEffortRejection, probeIsAcceptance,
} = require(tmp);
fs.rmSync(tmp, { force: true });

const ok = (over = {}) => ({ status: 200, streamed: true, ...over });
const reject = { status: 400, streamed: false, errorCode: "invalid_reasoning_effort" };
const isSentinel = e => typeof e === "string" && e.startsWith("probe_sentinel_");

// 0. 常量与顺序：必须低→高，否则 defaultEffort 会挑错档
assert.deepEqual(PROBE_EFFORT_CANDIDATES, ["low", "medium", "high", "xhigh", "max"]);
console.log("  ok   候选顺序低→高");

// 1. baseline 非 200：什么都不下结论，1 次请求
{
  const r = await probeModelReasoning({ send: async () => ok({ status: 500 }) });
  assert.equal(r.validation, "unknown");
  assert.deepEqual(r.efforts, []);
  assert.equal(r.requests, 1);
}
// 2. baseline 200 但没流：空 200 不是证据
{
  const r = await probeModelReasoning({ send: async () => ok({ streamed: false }) });
  assert.equal(r.validation, "unknown");
  assert.equal(r.requests, 1);
}
console.log("  ok   baseline 失败/空 200 → unknown");

// 3. sentinel 也 200+流：上游根本不校验，逐档结果全是假阳性
{
  const r = await probeModelReasoning({ send: async () => ok() });
  assert.equal(r.validation, "non-validating");
  assert.deepEqual(r.efforts, []);
  assert.equal(r.requests, 2);
}
// 4. sentinel 非拒绝码（500）：无法归因 → unknown
{
  const r = await probeModelReasoning({ send: async e => e === undefined ? ok() : ok({ status: 500 }) });
  assert.equal(r.validation, "unknown");
  assert.equal(r.requests, 2);
}
console.log("  ok   sentinel 通过 → non-validating，异常 → unknown");

// 5. 全档接受：validating，efforts 保持低→高，baseline+sentinel+5 档 = 7 次
{
  const r = await probeModelReasoning({
    send: async e => e === undefined ? ok() : isSentinel(e) ? reject : ok(),
  });
  assert.equal(r.validation, "validating");
  assert.deepEqual(r.efforts, ["low", "medium", "high", "xhigh", "max"]);
  assert.equal(r.requests, 7);
}
// 6. 部分拒绝：只收接受的档，顺序仍低→高
{
  const r = await probeModelReasoning({
    send: async e => e === undefined ? ok() : isSentinel(e) || e === "xhigh" || e === "max" ? reject : ok(),
  });
  assert.equal(r.validation, "validating");
  assert.deepEqual(r.efforts, ["low", "medium", "high"]);
}
console.log("  ok   全接受/部分拒绝 → validating，档位低→高");

// 7. 逐档途中出现非拒绝错误：立刻 unknown，不拿半截结果冒充能力
{
  const r = await probeModelReasoning({
    send: async e => e === undefined ? ok()
      : isSentinel(e) ? reject
      : e === "high" ? ok({ status: 400, errorCode: "bad_param" }) : ok(),
  });
  assert.equal(r.validation, "unknown");
  assert.deepEqual(r.efforts, []);
  assert.match(r.detail, /level high/);
}
// 8. onAttempt 回调每请求一次（baseline 成功 + sentinel 拒绝 + 5 档拒绝 = 7 次）
{
  let n = 0;
  await probeModelReasoning({
    send: async e => e === undefined ? ok() : reject,
    onAttempt: () => { n += 1; },
  });
  assert.equal(n, 7);
}
console.log("  ok   中途异常 → unknown，回调计次准确");

// 9. 拒绝码提取只认 extError.code，正文摘要不误判为拒绝
assert.deepEqual(probeErrorCodeOf(JSON.stringify({ extError: { code: "invalid_reasoning_effort" } })),
  { errorCode: "invalid_reasoning_effort", detail: "invalid_reasoning_effort" });
assert.deepEqual(probeErrorCodeOf("nonsense body"), { detail: "nonsense body" });
assert.ok(probeIsEffortRejection({ status: 400, errorCode: "invalid_reasoning_effort" }));
assert.ok(probeIsEffortRejection({ status: 400, errorCode: "invalid_parameter_value" }));
assert.ok(!probeIsEffortRejection({ status: 400, errorCode: "bad_param" }));
assert.ok(!probeIsEffortRejection({ status: 200, errorCode: "invalid_reasoning_effort" }));
assert.ok(probeIsAcceptance(ok()));
assert.ok(!probeIsAcceptance(ok({ streamed: false })));
console.log("  ok   拒绝码/接受判定边界正确");

// 10. 只要第一块带 data: 就算流到；空流不算
{
  const streamOf = chunks => new ReadableStream({
    start(controller) {
      for (const c of chunks) controller.enqueue(new TextEncoder().encode(c));
      controller.close();
    },
  });
  assert.equal(await probeReadFirstEvent({ body: streamOf(["data: {\"a\":1}\n\n"]) }), true);
  assert.equal(await probeReadFirstEvent({ body: streamOf([": keepalive\n\n", "data: x\n\n"]) }), true);
  assert.equal(await probeReadFirstEvent({ body: streamOf([]) }), false);
  assert.equal(await probeReadFirstEvent({ body: null }), false);
}
console.log("  ok   SSE 首帧判定：有 data: 才算流到");

console.log("\nPASS：推理档位探测算法矩阵全过（baseline / sentinel / 逐档 / 拒绝码 / SSE）");
process.exit(0);
