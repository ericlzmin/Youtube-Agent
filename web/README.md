# YouTube Agent · web demo

A bilingual (中文 / English) front end for the YouTube Agent. It replays recorded agent runs step by step: the research trail on the right shows each search, retrieval, relevance check, draft answer, grounding check, usefulness check and question rewrite as it happens, and the answer card turns the three checks into a confidence level with traceable citations.

Plain HTML, CSS and JavaScript with no build step and no external requests (no CDN, web fonts or YouTube thumbnails), so the page also loads from mainland China.

## View it locally

```bash
python3 -m http.server 8766 --directory web
```

Then open http://localhost:8766/. Opening `index.html` straight from disk won't work, because the page loads its run data with `fetch`.

Useful URL parameters:

- `?lang=en` or `?lang=zh` picks the interface language (otherwise the last choice, defaulting to 中文)
- `?run=<id>` opens a specific run from `data/runs/index.json`

## Record real runs

The runs in `data/runs/` marked `"sample": true` are made-up content used to design the interface. To replace them with real runs, fill in `.env` (`OPENAI_API_KEY`, `YOUTUBE_API_KEY`, `model`, optional `BASE_URL`) and run, from the repository root:

```bash
.venv/bin/python web/record_runs.py
```

It runs the agent from `app/utils.py` once per showcase question (edit the `QUESTIONS` list at the top of the script), logs every step with its timing and result, and rewrites `data/runs/index.json` to list the recorded runs. Pass question ids to record only some of them, e.g. `web/record_runs.py vision-pro niche`.

- Saved: public video metadata (title, channel, counts, publish date, URL), step timings and results, generated answers, grader verdicts and feedback, the model name.
- Never saved: API keys, `BASE_URL`, thumbnails, video descriptions.
- Cost per run: about 101 YouTube Data API quota units and around a dozen LLM calls.
- The graph itself has no retry cap, so the recorder stops after 2 question rewrites (or 3 generations in one round) and saves the last answer as a low-confidence result.

## Live mode (local only)

Start the backend, serve this folder, and open the page with `?live=`:

```bash
python app/server.py
```

```bash
python3 -m http.server 8766 --directory web
```

Then open http://localhost:8766/?live=http://localhost:8000. The question box becomes active and streams a real run from `/youtube_agent_chat/stream`. `app/server.py` allows cross-origin requests from `localhost` and `127.0.0.1` for this. Live mode only accepts a backend on `localhost`, `127.0.0.1` or `[::1]`.

## Files

| Path | What it is |
|---|---|
| `index.html` | Page structure and the bilingual "How it works" dialog |
| `styles.css` | Design tokens (light and dark), layout, motion (respects reduced motion) |
| `i18n.js` | Interface strings in 中文 and English |
| `app.js` | Replay engine, research trail, answer card, safe Markdown rendering, live mode |
| `data/runs/` | `index.json` plus one JSON file per run |
| `record_runs.py` | Records real runs into `data/runs/` |
| `directions/` | Three early layout explorations (A, B, C); B was chosen. Not part of the site |

## Credits

- Backend: Youtube-Agent, a three-person course project for INFO 7610, adapted for YouTube from the open-source [BiliAgent](https://github.com/fufankeji/BiliAgent).
- Front end: designed by Zimin Liu (刘自旻) and built with Claude Code through vibe coding.
