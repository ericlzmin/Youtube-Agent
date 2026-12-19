#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""Record real YouTube Agent runs for the static web demo.

Runs the LangGraph agent from app/utils.py locally for each showcase question and
saves a step-by-step trace to web/data/runs/<id>.json, then rewrites
web/data/runs/index.json to list the recorded runs (replacing the sample data).

Usage, from the repository root with .env filled in:
    .venv/bin/python web/record_runs.py              # record every question below
    .venv/bin/python web/record_runs.py vision-pro   # record only the given ids
    .venv/bin/python web/record_runs.py --log /tmp/agent.log   # keep the backend's console output

The backend prints a lot, and some of it can contain secrets (a failed YouTube request
prints its URL, which carries the API key). While a run is in progress that output goes to
the --log file (default: discarded) with keys masked; the terminal only gets a summary.
Failed runs are not written to web/data/runs/.

What gets saved: public video metadata (title, channel, view/like/comment counts,
publish date, URL), each step's duration and result, the generated answers, the
relevance grader's verdicts, the usefulness grader's feedback, and the model name.
What never gets saved: API keys, BASE_URL, thumbnails, video descriptions.

Cost per run: about 101 YouTube Data API quota units (search.list + videos.list),
plus roughly a dozen LLM calls (10 relevance grades, 1+ generations, 2 checks) and
one embeddings batch.
"""
import argparse
import asyncio
import contextlib
import html
import importlib.util
import io
import json
import os
import re
import sys
import time
from datetime import date
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
OUT = Path(__file__).resolve().parent / "data" / "runs"
sys.path.insert(0, str(ROOT))

from dotenv import load_dotenv, find_dotenv  # noqa: E402

load_dotenv(find_dotenv())

from youtube_tools import get_youtube  # noqa: E402
from bili_server import nodes as nodes_module  # noqa: E402
from bili_server.document_loader import DocumentLoader  # noqa: E402
from bili_server.grader import GraderUtils  # noqa: E402

# The graph itself has no retry cap. To end runs that keep failing, the recorder stops
# after this many question rewrites (or generations within one round) and saves the
# last answer as a low-confidence result.
MAX_REWRITES = 2
MAX_GENERATIONS_PER_ROUND = 3

# Showcase questions (edit freely): id, scene, chip label (zh, en), question, question in Chinese.
# scene is one of: trend, opinion, creator, recommend, lowconf
QUESTIONS = [
    ("ai-agents", "trend", "本月播放最高的 AI Agent 视频", "Most-viewed AI agent videos this month",
     "What are the most-viewed AI agent videos this month, and what are they about?",
     "本月播放量最高的 AI Agent 视频有哪些，分别讲什么？"),
    ("langgraph", "trend", "最火的 LangGraph 教程", "The most popular LangGraph tutorials",
     "Which LangGraph tutorials are the most popular right now, and why do viewers like them?",
     "现在最火的 LangGraph 教程是哪些，观众为什么喜欢？"),
    ("vision-pro", "opinion", "观众怎么评价 Vision Pro", "How viewers feel about Vision Pro",
     "How do viewers feel about the Apple Vision Pro? Summarize the main praise and complaints.",
     "观众怎么评价 Apple Vision Pro？总结主要的好评和槽点。"),
    ("python-data", "creator", "持续更新 Python 数据分析的频道", "Channels that keep posting Python data analysis",
     "Which channels consistently publish Python data analysis tutorials, and how do their videos perform?",
     "哪些频道在持续更新 Python 数据分析教程，表现如何？"),
    ("chatglm", "recommend", "部署 ChatGLM 先看哪些视频", "Deploying ChatGLM: what to watch first",
     "I'm learning to deploy ChatGLM. Which videos are most positively reviewed, and which should I watch first?",
     "我在学部署 ChatGLM，哪些视频口碑最好，应该先看哪个？"),
    ("swarm-title", "creator", "给 Swarm 视频起个标题", "A title for an OpenAI Swarm video",
     "I'm making a video about OpenAI Swarm. Based on the popular videos, suggest a title.",
     "我要做一期 OpenAI Swarm 的视频，参考热门视频帮我起个标题。"),
    ("python-excel", "recommend", "用 Python 读 Excel 看哪个视频", "Best video on reading Excel with Python",
     "How do I read Excel files with Python? Recommend the best video to learn it.",
     "怎么用 Python 读 Excel？推荐最适合学习的视频。"),
    ("niche", "lowconf", "冷门问题：树莓派 5 跑 ChatGLM", "A niche one: ChatGLM on a Pi 5",
     "Which videos benchmark ChatGLM on a Raspberry Pi 5?",
     "有哪些视频测过 ChatGLM 在树莓派 5 上的性能？"),
]

EVENTS = []
STATE = {"rewrites": 0, "generations": 0}

SECRET_PATTERNS = [
    (re.compile(r"(key=)[^&\s\"'<>]+"), r"\1[REDACTED]"),
    (re.compile(r"AIza[0-9A-Za-z_\-]{20,}"), "[REDACTED]"),
    (re.compile(r"sk-[A-Za-z0-9_\-*]{8,}"), "sk-[REDACTED]"),
    (re.compile(r"(Bearer\s+)[A-Za-z0-9._\-]+"), r"\1[REDACTED]"),
]


def redact(text):
    """Mask API keys: the exact values from .env first, then anything key-shaped."""
    text = str(text)
    for name in ("OPENAI_API_KEY", "YOUTUBE_API_KEY"):
        value = os.getenv(name)
        if value and len(value) >= 8:
            text = text.replace(value, "[REDACTED]")
    for pattern, replacement in SECRET_PATTERNS:
        text = pattern.sub(replacement, text)
    return text


class RedactingWriter(io.TextIOBase):
    """A text stream that masks secrets before passing text on."""

    def __init__(self, target):
        self.target = target

    def write(self, s):
        self.target.write(redact(s))
        return len(s)

    def flush(self):
        self.target.flush()


@contextlib.contextmanager
def quiet(writer):
    """Send everything the backend prints to the masked log instead of the terminal."""
    with contextlib.redirect_stdout(writer), contextlib.redirect_stderr(writer):
        yield
    writer.flush()


class StopRun(Exception):
    """Raised inside the graph once the retry cap is reached."""


def now():
    return time.perf_counter()


def ms(t0, t1):
    return max(0, round((t1 - t0) * 1000))


def wrap(kind, chain, extract):
    """Wrap a chain so each invoke() is logged with its timing and result."""

    class Logged:
        def invoke(self, inputs, *args, **kwargs):
            t0 = now()
            out = chain.invoke(inputs, *args, **kwargs)
            EVENTS.append({"type": kind, "t0": t0, "t1": now(), **extract(inputs, out)})
            return out

    return Logged()


def install_probes():
    """Patch the agent's building blocks to log what they do. Agent behavior is unchanged."""

    orig_search = get_youtube.search_videos

    async def search_videos(keyword, max_results=25):
        t0 = now()
        videos = await orig_search(keyword, max_results)
        EVENTS.append({"type": "search", "t0": t0, "t1": now(), "query": keyword, "videos": videos})
        return videos

    get_youtube.search_videos = search_videos

    orig_get_retriever = DocumentLoader.get_retriever

    async def get_retriever(self, keywords, page):
        t0 = now()
        docs = await orig_get_retriever(self, keywords, page)
        EVENTS.append({"type": "retrieve", "t0": t0, "t1": now(), "passages": [d.page_content for d in docs]})
        return docs

    DocumentLoader.get_retriever = get_retriever

    def yes(out):
        # the graph's edges compare with == "yes", so the log does too
        return isinstance(out, dict) and out.get("score") == "yes"

    graders = {
        "create_retrieval_grader": ("grade_one", lambda i, o: {"keep": yes(o), "document": i.get("document", "")}),
        "create_hallucination_grader": ("grounded", lambda i, o: {"pass": yes(o)}),
        "create_code_evaluator": ("useful", lambda i, o: {"pass": yes(o), "feedback": str((o or {}).get("feedback", ""))[:400]}),
    }
    for name, (kind, extract) in graders.items():
        orig = getattr(GraderUtils, name)

        def factory(self, _orig=orig, _kind=kind, _extract=extract):
            return wrap(_kind, _orig(self), _extract)

        setattr(GraderUtils, name, factory)

    orig_rewriter = GraderUtils.create_question_rewriter

    def create_question_rewriter(self):
        chain = orig_rewriter(self)
        logged = wrap("rewrite", chain, lambda i, o: {"from": i.get("input", ""), "to": str(o).strip()})

        class Capped:
            def invoke(self, inputs, *args, **kwargs):
                if STATE["rewrites"] >= MAX_REWRITES:
                    raise StopRun("rewrite limit")
                STATE["rewrites"] += 1
                STATE["generations"] = 0
                return logged.invoke(inputs, *args, **kwargs)

        return Capped()

    GraderUtils.create_question_rewriter = create_question_rewriter

    orig_generate = nodes_module.create_generate_chain

    def create_generate_chain(llm):
        logged = wrap("generate", orig_generate(llm), lambda i, o: {"text": str(o)})

        class Capped:
            def invoke(self, inputs, *args, **kwargs):
                if STATE["generations"] >= MAX_GENERATIONS_PER_ROUND:
                    raise StopRun("generation limit")
                STATE["generations"] += 1
                return logged.invoke(inputs, *args, **kwargs)

        return Capped()

    nodes_module.create_generate_chain = create_generate_chain


def load_workflow():
    spec = importlib.util.spec_from_file_location("yt_agent_app_utils", ROOT / "app" / "utils.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module.create_workflow(os.getenv("OPENAI_API_KEY"), os.getenv("model"), os.getenv("BASE_URL"))


def public_video(v):
    def count(x):
        try:
            return int(x)
        except (TypeError, ValueError):
            return None

    return {
        "id": v.get("video_id"),
        "title": html.unescape(v.get("title", "")),
        "channel": html.unescape(v.get("channel", "")),
        "views": count(v.get("view_count")),
        "likes": count(v.get("like_count")),
        "comments": count(v.get("comment_count")),
        "published": (v.get("published_at") or "")[:10],
        "url": v.get("url"),
    }


def build(events):
    """Turn the event log into the step list the web page replays."""
    steps, videos, index = [], [], {}
    last_search_end = None

    def refs(text):
        found = []
        for m in re.finditer(r"watch\?v=([\w-]{11})", text):
            vi = index.get(m.group(1))
            if vi is not None and vi not in found:
                found.append(vi)
        return found

    i = 0
    while i < len(events):
        e = events[i]
        kind = e["type"]
        if kind == "search":
            for v in e["videos"]:
                if v.get("video_id") and v["video_id"] not in index:
                    index[v["video_id"]] = len(videos)
                    videos.append(public_video(v))
            steps.append({"type": "search", "ms": ms(e["t0"], e["t1"]), "query": e["query"], "count": len(e["videos"])})
            last_search_end = e["t1"]
        elif kind == "retrieve":
            start = last_search_end if last_search_end and last_search_end >= e["t0"] else e["t0"]
            steps.append({"type": "retrieve", "ms": ms(start, e["t1"]), "count": len(e["passages"])})
        elif kind == "grade_one":
            group = []
            while i < len(events) and events[i]["type"] == "grade_one":
                group.append(events[i])
                i += 1
            steps.append({
                "type": "grade", "ms": ms(group[0]["t0"], group[-1]["t1"]),
                "results": [{"keep": g["keep"], "videos": refs(g["document"])} for g in group],
            })
            continue
        elif kind == "generate":
            steps.append({"type": "generate", "ms": ms(e["t0"], e["t1"]), "text": e["text"]})
        elif kind in ("grounded", "useful"):
            step = {"type": kind, "ms": ms(e["t0"], e["t1"]), "pass": e["pass"]}
            if kind == "useful" and e.get("feedback"):
                step["feedback"] = e["feedback"]
            steps.append(step)
        elif kind == "rewrite":
            steps.append({"type": "rewrite", "ms": ms(e["t0"], e["t1"]), "from": e["from"], "to": e["to"]})
        i += 1
    return steps, videos


def cited(answer, videos, steps):
    """Videos the answer names (by URL, id or full title), in order of first mention.
    Falls back to the videos behind the passages the last relevance check kept."""
    text = (answer or "").lower()
    hits = []
    for vi, v in enumerate(videos):
        needles = [v["id"].lower()] if v.get("id") else []
        if len(v.get("title", "")) >= 12:
            needles.append(v["title"].lower())
        positions = [text.find(n) for n in needles if text.find(n) >= 0]
        if positions:
            hits.append((min(positions), vi))
    if hits:
        return [vi for _, vi in sorted(hits)], "explicit"
    grade = next((s for s in reversed(steps) if s["type"] == "grade"), None)
    ids = []
    for r in (grade or {}).get("results", []):
        if r["keep"]:
            ids += [vi for vi in r["videos"] if vi not in ids]
    return ids[:5], "context"


async def record(chain, writer, qid, scene, label_zh, label_en, question, question_zh):
    EVENTS.clear()
    STATE.update(rewrites=0, generations=0)
    started = now()
    outcome, error = None, None
    with quiet(writer):
        print(f"\n===== {qid}: {question}")
        try:
            await chain.ainvoke({"input": question}, config={"recursion_limit": 50})
        except Exception as exc:  # the retry cap, API errors, unparsable grader JSON
            if isinstance(exc, StopRun) or isinstance(exc.__cause__, StopRun):
                outcome = "retry_limit"
            else:
                outcome, error = "error", f"{type(exc).__name__}: {exc}"[:300]
                print("Run failed:", error)
    total = ms(started, now())

    steps, videos = build(EVENTS)
    if outcome == "retry_limit":
        steps.append({"type": "stop", "reason": "retry_limit"})
    elif outcome is None:
        retried = any(s["type"] == "rewrite" for s in steps) or sum(s["type"] == "generate" for s in steps) > 1
        outcome = "passed_after_retry" if retried else "passed"

    answer = next((s["text"] for s in reversed(steps) if s["type"] == "generate"), "")
    cited_ids, mode = cited(answer, videos, steps)
    run = {
        "schema": 1, "id": qid, "sample": False, "scene": scene,
        "question": question, "question_zh": question_zh,
        "recorded_at": date.today().isoformat(), "model": os.getenv("model") or None,
        "outcome": outcome, "total_ms": total,
        "steps": steps, "cited": cited_ids, "cited_mode": mode, "videos": videos,
    }
    usable = outcome != "error" and bool(answer)
    if usable:  # failed or empty runs never reach the page, and no error text is stored
        (OUT / f"{qid}.json").write_text(json.dumps(run, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    n_steps = len([s for s in steps if s["type"] != "stop"])
    summary = f"  {qid}: {outcome}, {n_steps} steps, {total / 1000:.1f}s, {len(cited_ids)} cited"
    if error:
        summary += f"  [{error}]"
    if not usable:
        summary += "  (not saved)"
    print(redact(summary), flush=True)
    return {"id": qid, "file": f"{qid}.json", "scene": scene, "label": {"zh": label_zh, "en": label_en}}, usable


async def main(only, log_path):
    missing = [k for k in ("OPENAI_API_KEY", "YOUTUBE_API_KEY", "model") if not os.getenv(k)]
    if missing:
        sys.exit("Missing in .env: " + ", ".join(missing))
    unknown = sorted(set(only) - {q[0] for q in QUESTIONS})
    if unknown:
        sys.exit("Unknown question id(s): " + ", ".join(unknown))
    OUT.mkdir(parents=True, exist_ok=True)
    with open(log_path, "a", encoding="utf-8") as log:
        writer = RedactingWriter(log)
        with quiet(writer):
            install_probes()
            chain = load_workflow()
        await record_all(chain, writer, only)


async def record_all(chain, writer, only):
    chosen = [q for q in QUESTIONS if not only or q[0] in only]
    print(f"Recording {len(chosen)} run(s) with model {os.getenv('model')}", flush=True)

    index_path = OUT / "index.json"
    previous, on_samples = {}, False
    if index_path.exists():
        old = json.loads(index_path.read_text(encoding="utf-8"))
        on_samples = bool(old.get("sample"))
        if not on_samples:
            previous = {r["id"]: r for r in old.get("runs", [])}

    recorded = 0
    for q in chosen:
        entry, usable = await record(chain, writer, *q)
        if usable:
            previous[entry["id"]] = entry
            recorded += 1
        else:
            previous.pop(entry["id"], None)  # keep failed or empty runs off the page

    if not recorded and on_samples:
        print("Nothing was recorded, so the sample index.json stays in place.")
        return

    order = [q[0] for q in QUESTIONS]
    runs = sorted(previous.values(), key=lambda r: order.index(r["id"]) if r["id"] in order else len(order))
    index_path.write_text(json.dumps({"schema": 1, "sample": False, "runs": runs}, ensure_ascii=False, indent=1) + "\n",
                          encoding="utf-8")
    print(f"Wrote {index_path.relative_to(ROOT)} with {len(runs)} run(s)")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Record real YouTube Agent runs for the web demo.")
    parser.add_argument("ids", nargs="*", help="question ids to record (default: all)")
    parser.add_argument("--log", default=os.devnull, help="file for the backend's console output, keys masked")
    args = parser.parse_args()
    asyncio.run(main(set(args.ids), args.log))
