# Payment Ops Agent + MCP Server

An agent that triages failed payments and disputes in Stripe test mode, and decides whether to retry, notify the customer or escalate. Risky actions need human approval. The billing tools are also exposed as an MCP server.

> Status: planned. Target is about 2 weeks.

## Goals
- **Agent loop:** read webhook events → look up customer history → decide retry / notify / escalate.
- **Human-in-the-loop:** refunds and cancellations need approval, and every action is written to an audit log.
- **Safety:** idempotency keys (no double refunds), a cap on steps per run, and prompt-injection defences against customer-supplied text.
- **MCP server:** billing tools can be used directly from Claude or Cursor.
- **Observability:** a trace for every run, plus cost and latency per run and a success-rate dashboard.

## Planned stack
TypeScript · Stripe (test mode) · PostgreSQL · queue/cron · MCP · tracing (Langfuse or OpenTelemetry)

## Design decisions (fill in as we build)
| Decision | Options considered | Choice & why |
|---|---|---|
| Agent vs fixed workflow per step | | |
| Approval flow | | |
| Idempotency strategy | | |
| Injection defences | | |

## Results (fill in from simulated runs)
| Metric | Value |
|---|---|
| Cases resolved automatically | |
| Wrong-action rate | |
| Median run time | |
| Cost per run | |
