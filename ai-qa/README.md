# Independent AI-Powered QA System (`ai-qa`)

A standalone black-box verification & AI-assisted testing harness for the FlytBase Live Incident Response Cockpit. It has zero imports from `backend/`, `simulator/`, `frontend/`, or `protocol/` and interacts strictly via HTTP APIs, Socket.IO, and a real browser (Playwright).

## Prerequisites

Start the application stack first (either Docker on `:4010` or local Node dev on `:5173`):

```bash
npm run dev
```

Install `ai-qa` dependencies once:

```bash
npm install --prefix ai-qa
```

## Commands

- **Basic 7-point browser smoke test**:
  ```bash
  npm --prefix ai-qa run smoke
  ```
- **Full scripted QA suite** (writes `artifacts/qa-report.md` and `artifacts/qa-report.json`):
  ```bash
  npm --prefix ai-qa run qa
  ```
- **Independent Blind Agentic QA suite** (Chaos Director injects undisclosed faults; Blind QA Agent diagnoses from user-perspective observations only; writes `artifacts/blind-qa-report.md` and `artifacts/blind-qa-report.json`):
  ```bash
  npm --prefix ai-qa run blind-qa
  ```

## Enabling Live AI Vision Oracle & Scenario Planning

Without an API key, `ai-qa` runs in `heuristic` mode (deterministic black-box invariants + DOM/state checks). To enable multimodal screenshot evaluation and AI edge-case planning, set either:

- `GEMINI_API_KEY=...` (optional `GEMINI_MODEL=gemini-2.5-flash`)
- `OPENAI_API_KEY=...` (optional `OPENAI_MODEL=gpt-4o-mini`, `OPENAI_BASE_URL=...`)

Additional environment overrides:
- `COCKPIT_URL` (default `http://localhost:5173`; set `http://localhost:4010` when running Docker)
- `API_URL` (default `http://localhost:4000`)
- `HEADLESS=false` to watch the browser live
