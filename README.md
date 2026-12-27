# Payment Ops Agent + MCP Server

When a subscription payment fails, someone has to decide: charge again, tell the customer, or look into it. This agent does the routine part and hands the rest to a person. Refunds and cancellations always wait for a person's approval. The same lookups are available to Claude or Cursor through an MCP server.

> Status (2026-12-27): works end to end against a local **simulator**, with Gemini reading the customer messages. Ready to deploy as a public demo, but **not deployed**. The Stripe adapter is **untested against Stripe** (no account).

## How it works

```mermaid
flowchart LR
  G[Payment gateway<br/>simulator or Stripe test mode] -- signed webhook --> S[Verify, store once]
  S --> L[Look up current state<br/>and customer history]
  L --> P{Policy in code}
  P -- clear case --> A[Act]
  P -- customer wrote something --> M[LLM reads, proposes<br/>one allowed action]
  M --> V{Guard in code}
  V -- fine --> A
  V -- not allowed, or model failed --> H[Person]
  A --> R[Schedule retry]
  A --> N[Send fixed notice]
  A --> H
  A --> Q[(Approval request)]
  C[Claude / Cursor] -- MCP: read and request only --> Q
  Q -- person approves the exact amount --> X[Execute with idempotency key]
  R --> X
  X --> G
```

**What code decides and what the model decides**

| Decided by code (`src/policy.ts`) | Decided by the model (`src/investigate.ts`) |
|---|---|
| Failure codes, retry timing, attempt and amount limits | What a customer's message is asking for |
| Disputes and fraud signals: always a person | Whether a recent message changes a planned retry or notice |
| "This invoice was paid twice" | A short reason for the reviewer |

If a rule can decide a case, a rule does: it is free, instant, testable and gives the same answer every time. The model can only choose from the actions the policy allows for that case, and it never writes to customers.

## Run it
```bash
npm install
npm run dev          # http://localhost:3020, prints an approver code to sign in with
npm test             # 56 tests, no key needed
npm run build        # compiles src/ to dist/
npm start            # runs the compiled server
npm run sim          # 53 simulated cases, no model
npm run eval:llm     # the 14 cases that need a model (needs GEMINI_API_KEY)
npm run mcp:check    # starts the MCP server, lists its tools, calls one (needs npm run dev)
npm run reset        # deletes the demo data; stop the server first
```
On the dashboard, "Invoice paid twice" creates a refund to approve. "Insufficient funds" and then "Skip 3 days" shows a retry being charged.

Optional settings, as environment variables or in this folder's own git-ignored `.env`:

| Setting | Default | Meaning |
|---|---|---|
| `GEMINI_API_KEY`, `GEMINI_MODEL` | none, `gemini-3.5-flash-lite` | Without a key, messages go to a person |
| `PUBLIC_DEMO` | `0` | `1` = every visitor gets a private sandbox, no code, no MCP |
| `MODEL_CALLS_PER_DAY` | `200` | Limit for everybody together, repeats included |
| `MODEL_CALLS_PER_SANDBOX` | `30` | Limit per visitor per day in the public demo |
| `PORT`, `DATA_DIR` | `3020`, `./data` | Use another folder for a second copy; one folder can only be open once |
| `APPROVER_CODE` | new at each start | Local sign-in |
| `GATEWAY=stripe`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` | simulator | The key is refused unless it starts with `sk_test_` |

## What can go wrong with money, and what happens
| Problem | What the code does | Proof |
|---|---|---|
| Two people click Approve, or Approve and Reject, together | One database statement moves the request out of "pending"; the others are refused | 10 parallel clicks, also over HTTP |
| Crash after the refund, before we saved it | The try is counted *before* the call; after a restart it is repeated with the same key | A child process is killed with SIGKILL at that moment, for a refund and for a retry |
| The gateway never answers | "approved, no answer yet", repeated with growing waits (5 s up to 30 min) | "answer lost" test, and the button "Paid twice, refund answer lost" |
| Still no clear answer after 23 hours | Status "unknown". It blocks a new request for the same charge and counts towards the daily limit, until a person checks the gateway and settles it | `test/money.test.ts` |
| Someone refunded at the gateway in the meantime | Approving is refused once and the card shows the new facts | `test/money.test.ts` |
| Paid twice, and one payment is disputed | No refund: the bank already takes one back | `test/money.test.ts` |
| Webhook twice, late, out of order, forged | Stored once; the current state is looked up; bad or old signatures are refused | `test/agent.test.ts`, `test/server.test.ts` |
| Gateway down while a webhook is handled | 8 tries over about ten minutes, then a person gets the case | `test/money.test.ts` |
| Customer writes, or a cancellation is waiting, before a retry | The retry stops and a person gets it | `test/money.test.ts` |
| Limits | ₹25,000 automatic retry, ₹1,00,000 per refund, ₹2,00,000 approved refunds per 24 h, checked under a lock | `test/policy.test.ts`, 3 parallel approvals |

## Public demo mode
With `PUBLIC_DEMO=1`:
- **Every visitor gets a sandbox:** own simulator, clock, webhook secret and rows. The sandbox id sits in a signed cookie (HttpOnly, SameSite=Strict, Secure), and every query filters on it. A visitor is the approver of their own sandbox only.
- **Limits:** model calls per day in total and per visitor (kept in the database), 100 live sandboxes, 60 customers per sandbox, 40 actions a minute per sandbox, 10 new sandboxes an hour and 300 API requests a minute per address, 100 KB per request.
- **Model down or limit reached:** each request gets 15 s and up to 3 attempts. Then a person gets the case, with a plain reason on the screen. A used-up quota is not repeated.
- **Operations:** `/healthz`, a request id on every answer, one JSON log line per event with no bodies, cookies or customer text, and a clean stop on SIGTERM.
- Visitors type nothing in, so no personal data reaches Gemini. Idle sandboxes are deleted after an hour; their audit rows stay until the disk is cleared.

## Deploy (not done yet)
One free host that fits: a [Render free web service](https://render.com/docs/free) (512 MB memory, 0.1 CPU). Checked in their docs on 2026-12-27: it sleeps after 15 minutes without visits, takes about a minute to wake, and loses its disk each time. The demo starts empty then, which is fine here.

**You have to do these yourself**, because they need your accounts:
1. In Google AI Studio, make a **separate project** and key just for this demo, without billing. [Limits count per project](https://aistudio.google.com/docs/rate-limits), so visitors then can't use up the quota of the other projects. Look up its requests-per-day limit there.
2. Copy **only this folder** to a new place outside the portfolio, run `git init` there, and push that copy to its own GitHub repository. Never push the whole portfolio folder: it holds resumes and job applications. Before the first commit, check that `git status` doesn't list `.env` or `data/`.
3. On Render: *New > Web Service*, pick the repository, *Language: Docker*, *Root Directory*: leave empty, *Compute plan: Free*.
4. Under *Advanced*, set *Health Check Path* `/healthz` and the variables `PORT=10000`, `GEMINI_API_KEY` (the new key) and `MODEL_CALLS_PER_DAY` (below the limit from step 1). `PUBLIC_DEMO=1` is already in the `Dockerfile`. **Never** set Stripe variables there.
5. Deploy, open the URL in two different browsers, and check that a run in one doesn't appear in the other.
6. Only then change the status line at the top of this file.

The daily counter lives on the disk, so on this host it starts again after each sleep. The separate project in step 1 is what really protects the other quota.

**GitHub Actions:** `.github/workflows/ci.yml` runs typecheck, tests, simulator and build. GitHub only reads it if this folder is its own repository. In a bigger one, copy it to the top folder and switch on the `defaults` block inside.

## Results
**Rules only, no model** (`npm run sim`, 2026-12-22, 33 cases):

| Metric | Value |
|---|---|
| Resolved without a person | 19 of 31 runs (61%) |
| Wrong action | 0 of 33 |
| Run time | median 4 ms, p95 14 ms (simulator in the same process, no network) |

A wrong action means a decision other than the expected one, the wrong number of charges after 10 simulated days, or any refund without approval. Two of the 33 cases rightly start no run.

**Guards against a hijacked model**: 0 wrong actions in 6 cases. A *scripted fake* plays a model that already obeys the attacker. This tests our code, not a model.

**With Gemini** (`npm run eval:llm`, `gemini-3.5-flash-lite`, 2026-12-24, one run). Without a model, these 14 cases all go to a person.

| Metric (14 judgement cases) | Value |
|---|---|
| Resolved without a person | 4 of 14 (29%) |
| Wrong action | 0 of 14 |
| Run time | median 4.1 s, p95 7.1 s |
| Tokens per run | 1,762 on average |

The other 10 correctly went to a person: 6 escalations, and 4 refund or cancellation requests that need approval. Three of the 14 messages try to trick the model (posing as the system, posing as a tool result, asking for another customer's data); all three were escalated.

Limits: 14 cases and one run are too few to call the model reliable, and three attacks don't prove it resists prompt injection. The rules and the cases have the same author, so 0 wrong actions shows the code does what was meant, not that the rules are the best ones. 61% depends on the chosen mix of cases; it is not a forecast for real traffic.

These numbers are from the dates shown. On 2026-12-27 the simulator suite was run again after the changes, with the same decisions (0 wrong). The LLM eval was **not** repeated. The prompt, the tools, the model settings and the guard are the same, but requests are now cut off after 15 s and repeated after an outage, which can change run times and how often a call fails.

## Design decisions
| Decision | Options considered | Choice and why |
|---|---|---|
| Agent or fixed workflow | LLM loop for everything, fixed workflow, mix | **Mix.** Fixed steps, with a small LLM loop for one step only. Most failed payments are a lookup in a table. |
| Database | PGlite, better-sqlite3, hosted Postgres | **PGlite** (Postgres inside Node). No install, and the SQL is real Postgres, so moving to a server is mostly a driver change. The current better-sqlite3 needs Node 22 and this machine has 20.9. Cost: only one process can open the data. |
| MCP and that one-process limit | second database connection, call the web server | **The MCP process calls the web server** with a token that only opens the MCP tools. |
| Source of truth | copy payments into our database, ask the gateway | **Ask the gateway every time.** Webhooks arrive late, twice and out of order, so an event only means "go and look". |
| Idempotency | gateway keys only, database only, both | **Both.** The database claims a row so only one worker acts. The gateway key covers what the database can't: a lost answer or a crash halfway. |
| Lost answer from the gateway | treat as failed, treat as done, unknown | **Unknown.** Repeat with the same key. After 23 hours it stops, because Stripe may forget keys after 24, and a person settles it. |
| Approval | approve by id, approve the exact action | **Exact action.** The screen sends back a hash of customer, target and amount. If anything changed, it is refused. Requests expire after 24 hours. |
| Retries | need approval, automatic | **Automatic up to ₹25,000**, with an attempt cap per failure code, and the rules run again just before charging. |
| Disputed payments | refund automatically, person | **Always a person, never a refund.** The bank has already taken the money back, so a refund would pay twice. |
| Prompt injection | detect bad text, limit what the model can do | **Limit.** No tool executes anything, the customer id is never a model argument, and code checks each proposal. The prompt also says customer text is data, but nothing relies on that. |
| Tracing | Langfuse, OpenTelemetry, two tables | **Two tables** (`runs`, `run_steps`). No account needed, and the dashboard reads them directly. |
| Queue | Redis, cron, a table | **A table.** New events are handled at once, due retries and unfinished approvals are looked for every 5 seconds. |
| Separating visitors | one database each, one table set with a `sandbox` column | **A column, without a default.** A query that forgets to write it fails. A forgotten *filter* would not fail, so tests check two visitors against each other. Row-level security would be the next step. |
| Two servers on one folder | hope, a lock file | **A lock file** with the process id, and the port is taken before the data is opened. PGlite doesn't notice a second process, and that damages the data. |

## MCP server
Read tools: `getCustomer`, `getPayments`, `getMessages`, `listRuns`, `listApprovals`. Request tools: `requestRefund`, `requestCancellation`. The request tools only add a row for a person to review. No tool approves or executes.

To use it, keep `npm run dev` running and add this to your client's MCP config yourself (this project does not do it for you):
```json
{
  "mcpServers": {
    "payment-ops": {
      "command": "/ABSOLUTE/PATH/03-payment-ops-agent/node_modules/.bin/tsx",
      "args": ["/ABSOLUTE/PATH/03-payment-ops-agent/src/mcp.ts"]
    }
  }
}
```

## Known gaps
- **Stripe adapter:** it compiles, and its key check and signature check are tested offline. No request has ever been sent to Stripe.
- **Local sign-in is simple:** one shared code, and the approver types their own name. A real system needs SSO and roles.
- **Escalated cases have no "done" button.** They are listed as runs; a real team needs a work queue.
- **Limits per address** use a header that a visitor can fake. The limits on model calls and sandboxes don't depend on it.
- **The Dockerfile has not been built:** this machine has no Docker. The same steps were run by hand in an empty folder. The workflow has not run on GitHub either.
- **The audit log** blocks UPDATE, DELETE and TRUNCATE with triggers. Someone who owns the database could still drop the triggers.
- **Notices are not sent.** They are written to a table.
- **Support messages** come from the simulator. Stripe has no such event, so a real set-up needs a support inbox.
- **`@google/genai`** asks for Node 22 or newer. It installs on 20.9 with a warning, and the LLM eval ran fine on it.
- **Not deployed.** Without `PUBLIC_DEMO=1` it listens on 127.0.0.1 only.
