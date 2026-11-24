#!/usr/bin/env python3
"""C1 入场漏斗分析（#678；RESEARCH ONLY）。

从 run 目录的 samples.jsonl 按 /me 预检实际状态码分类（driver 的
verifyKind=me-401-expected 不校验状态码——T-SHARED 69 个 429 误标教训，
RESULTS §2.3；本脚本是对账口径的实现：一切分类读原始 status 字段）。

输出：
  <run>/me-funnel.json — 入场漏斗：/me 分类（401 预期 / 200 已登录 /
  429 限流 / 其他）+ 各入场动作（branding/me/login/unread/exams/
  exam-detail/start/take）的成功/429/其他失败计数与延迟分位 + 429 按
  endpoint 全量分类（拒绝分类 §5.2 的入场漏斗视图）。

用法：python3 me-funnel-678.py <run-dir> [<run-dir> ...]（每目录写一个
me-funnel.json；stdout 人类可读摘要）。
"""
import json
import os
import sys

FUNNEL_ORDER = [
    "branding", "me", "login", "unread", "exams", "exam-detail",
    "start", "take",
]


def pct(arr, p):
    if not arr:
        return None
    s = sorted(arr)
    return s[min(len(s) - 1, int(len(s) * p / 100))]


def dist(latencies):
    return {
        "n": len(latencies),
        "p50Ms": pct(latencies, 50),
        "p95Ms": pct(latencies, 95),
        "p99Ms": pct(latencies, 99),
        "maxMs": max(latencies) if latencies else None,
    }


def analyze(run_dir):
    samples = []
    with open(os.path.join(run_dir, "samples.jsonl")) as f:
        for line in f:
            line = line.strip()
            if line:
                samples.append(json.loads(line))

    def classify(row):
        st = row.get("status")
        if st == 401:
            return "me401Expected"
        if st == 200:
            return "me200PostLogin"
        if st == 429:
            return "me429RateLimited"
        if st is None:
            return "meNoResponse"
        return "meOther"

    me_rows = [r for r in samples if r.get("path") == "/api/auth/me"]
    me_by_class = {}
    me_latency_by_class = {}
    for r in me_rows:
        c = classify(r)
        me_by_class[c] = me_by_class.get(c, 0) + 1
        if r.get("latencyMs") is not None:
            me_latency_by_class.setdefault(c, []).append(r["latencyMs"])
    me_section = {c: {"count": n, "latency": dist(me_latency_by_class.get(c, []))}
                  for c, n in sorted(me_by_class.items())}

    stages = {}
    for kind in FUNNEL_ORDER:
        rows = [r for r in samples if r.get("kind") == kind or
                (kind == "me" and r.get("path") == "/api/auth/me")]
        if kind == "me":
            rows = me_rows
        ok = [r for r in rows if r.get("verified") is True]
        r429 = [r for r in rows if r.get("status") == 429]
        other = [r for r in rows if r.get("verified") is not True and r.get("status") != 429]
        lat = [r["latencyMs"] for r in rows if r.get("latencyMs") is not None]
        stages[kind] = {
            "total": len(rows),
            "verifiedOk": len(ok),
            "status429": len(r429),
            "otherFail": len(other),
            "latencyAll": dist(lat),
            "otherFailDetail": [
                {"status": r.get("status"), "errorClass": r.get("errorClass"),
                 "verifyKind": r.get("verifyKind")} for r in other[:10]],
        }

    # 429 按 endpoint 全量分类（§5.2 拒绝分类 × 入场漏斗视图）
    all429 = [r for r in samples if r.get("status") == 429]
    by_endpoint = {}
    for r in all429:
        by_endpoint[r.get("path")] = by_endpoint.get(r.get("path"), 0) + 1

    funnel = {
        "runId": samples[0].get("runId") if samples else os.path.basename(run_dir),
        "topology": samples[0].get("topology") if samples else None,
        "mePrecheck": me_section,
        "entryStages": stages,
        "status429ByEndpoint": dict(sorted(by_endpoint.items(),
                                           key=lambda kv: -kv[1])),
        "status429Total": len(all429),
    }
    return funnel


def main():
    for run_dir in sys.argv[1:]:
        funnel = analyze(run_dir)
        out = os.path.join(run_dir, "me-funnel.json")
        with open(out, "w") as f:
            json.dump(funnel, f, ensure_ascii=False, indent=1)
        me = funnel["mePrecheck"]
        me_summary = " ".join(
            "%s=%d" % (c, v["count"]) for c, v in me.items())
        print("[me-funnel] %s: /me %s | 429 total=%d by=%s" % (
            funnel["runId"], me_summary or "(no /me rows)",
            funnel["status429Total"],
            json.dumps(funnel["status429ByEndpoint"], ensure_ascii=False)))
        print("[me-funnel]   entry stages: " + " ".join(
            "%s(ok=%d/429=%d/other=%d)" % (k, v["verifiedOk"], v["status429"],
                                           v["otherFail"])
            for k, v in funnel["entryStages"].items()))


if __name__ == "__main__":
    main()
