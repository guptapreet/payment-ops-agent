// The page. It asks for /api/state every two seconds and redraws only the sections whose data changed.
// All text goes in through textContent, so customer or model text can never become HTML.
const h = (tag, props = {}, ...kids) => {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k in e && !k.startsWith("aria")) e[k] = v;
    else e.setAttribute(k, v);
  }
  e.append(...kids.flat().filter((k) => k !== null && k !== undefined && k !== false).map((k) => (k instanceof Node ? k : String(k))));
  return e;
};
const $ = (id) => document.getElementById(id);
const inr = (paise) => new Intl.NumberFormat("en-IN", { style: "currency", currency: "INR" }).format(paise / 100);
const time = (t) => new Date(t).toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" });
const say = (text) => ($("message").textContent = text);

async function api(path, body) {
  let r;
  try {
    r = await fetch(path, body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  } catch {
    throw new Error("The server can't be reached. Trying again.");
  }
  const data = await r.json().catch(() => ({ error: "The server gave an answer this page can't read" }));
  if (!r.ok) throw Object.assign(new Error(data.error), { status: r.status });
  return data;
}

// ---------- words for codes ----------
const ACTIONS = { retry: "Charge again later", notify: "Notice to the customer", escalate: "Sent to a person", request_refund: "Refund requested", request_cancel: "Cancellation requested", no_action: "Nothing to do" };
const CHOICES = { retry: "charge again", notify: "send a fixed notice", escalate: "send to a person", request_refund: "request a refund", request_cancel: "request a cancellation", no_action: "do nothing" };
const TRIGGERS = { "invoice.payment_failed": "Payment failed", "invoice.paid": "Payment received", "charge.dispute.created": "Dispute opened", "support.message": "Customer message", retry_worker: "Retry was due" };
const DECIDERS = { policy: "rules in code", llm: "the model, checked by code", fallback: "safe fallback" };
const EVENTS = {
  "approval.requested": "Approval requested", "approval.approved": "Approved", "approval.rejected": "Rejected", "approval.executed": "Carried out at the gateway", "approval.failed": "Failed",
  "approval.unknown": "Outcome unknown", "approval.settled": "Settled by hand", "approval.expired": "Request expired",
  "retry.attempted": "Card charged again", "retry.not_needed": "Retry not needed", "retry.no_answer": "No answer from the gateway", "event.failed": "Event could not be handled",
};
const eventName = (e) => EVENTS[e] ?? (e.startsWith("decision.") ? `Decision: ${ACTIONS[e.slice(9)] ?? e.slice(9)}` : e);

/** One investigation step in plain words. The recorded data is one click away. */
function stepText({ name, detail: d }) {
  if (d.error) return [name.startsWith("tool:") ? "A look-up failed" : name === "model" ? "Asked the model" : "This step failed", d.error];
  if (name === "look_up") return ["Looked up the facts at the gateway", `${d.invoice ? `Invoice is ${d.invoice.status}, ${d.invoice.attemptCount} attempt(s)${d.invoice.lastFailureCode ? `, last failure "${d.invoice.lastFailureCode}"` : ""}. ` : ""}${d.charges} charge(s), ${d.disputes} dispute(s), ${d.messages} message(s).`];
  if (name === "policy") return d.kind === "decided" ? ["Applied the rules", `The rules decide this case: ${d.decision.reason}.`] : ["Applied the rules", `The rules can't decide: ${d.why}. The model may only choose from: ${d.allowed.map((a) => CHOICES[a]).join(", ")}.`];
  if (name === "model") return ["Asked the model", d.asked.length ? `It asked for: ${d.asked.join(", ")}.` : "It stopped without deciding."];
  if (name.startsWith("tool:")) return [`Gave the model read-only data: ${name.slice(5)}`, ""];
  if (name === "guard") return ["Checked the model's proposal in code", d.result.blocked ? `Blocked: ${d.result.blocked}.` : `Allowed: ${ACTIONS[d.result.action]}.`];
  if (name === "act") return ["Carried out the decision", `${ACTIONS[d.did]}.`];
  return [name, ""];
}

// ---------- drawing ----------
const drawn = new Map();
/** Redraws one section if its data changed, and keeps the keyboard focus where it was. */
function section(id, data, draw) {
  const key = JSON.stringify(data);
  if (drawn.get(id) === key) return;
  drawn.set(id, key);
  const el = $(id);
  const focused = el.contains(document.activeElement) ? document.activeElement.getAttribute("data-key") ?? "" : null;
  el.replaceChildren(...draw().flat().filter(Boolean));
  if (focused !== null) (el.querySelector(`[data-key="${CSS.escape(focused)}"]`) ?? el.querySelector("h2"))?.focus();
}
const heading = (text) => h("h2", { tabIndex: -1 }, text);
const empty = (text) => h("div", { className: "card muted" }, text);
const table = (label, heads, rows) => h("div", { className: "card scroll", tabIndex: 0, role: "region", "aria-label": label }, h("table", {}, h("thead", {}, h("tr", {}, heads.map((t) => h("th", { scope: "col" }, t)))), h("tbody", {}, rows)));
const facts = (pairs) => h("dl", { className: "facts" }, pairs.flatMap(([k, v]) => [h("dt", {}, k), h("dd", {}, v)]));

function button(label, path, body = {}, className = "") {
  const b = h("button", { type: "button", className, "data-key": `${path}${JSON.stringify(body)}` }, label);
  b.onclick = async () => {
    // Not `disabled`: that would throw the keyboard focus away. The server decides what a double click means anyway.
    if (b.getAttribute("aria-disabled") === "true") return;
    b.setAttribute("aria-disabled", "true");
    try {
      const r = await api(path, body);
      say(r.status ? `${{ executed: "Done", rejected: "Rejected", failed: "Not done", approved: "Approved", unknown: "Outcome unknown" }[r.status] ?? r.status}${r.result ? `: ${r.result}` : ""}` : "Sent. The agent picks it up in a moment.");
    } catch (err) {
      say(err.message);
    }
    b.removeAttribute("aria-disabled");
    refresh();
  };
  return b;
}

function approvalCard(a) {
  const f = a.facts, refund = a.action === "refund";
  const buttons = {
    pending: () => [button(refund ? `Approve refund of ${inr(a.amount)}` : "Approve cancellation", `/api/approvals/${a.id}/approve`, { actionHash: a.action_hash }, "primary"), button("Reject", `/api/approvals/${a.id}/reject`), h("span", { className: "muted" }, `Expires ${time(a.expires_at)}`)],
    approved: () => [h("span", { className: "warn" }, `Approved, but the gateway has not answered yet (tries: ${a.tries}). It is repeated with the same key, so it can't happen twice.`)],
    unknown: () => [h("span", { className: "warn" }, a.result), button("I checked: it happened", `/api/approvals/${a.id}/settle`, { happened: true }), button("I checked: it did not happen", `/api/approvals/${a.id}/settle`, { happened: false })],
  };
  return h("article", { className: "card needs" },
    h("h3", {}, refund ? `Refund ${inr(a.amount)} to ${f.customer}` : `Cancel the subscription of ${f.customer}`),
    h("p", { className: "muted" }, "Facts, looked up by code:"),
    facts(refund ? [["Charge", a.target_id], ["Charged", inr(f.charged)], ["Already refunded", inr(f.alreadyRefunded)], ["Payments on this invoice", f.successfulChargesOnSameInvoice]] : [["Subscription", a.target_id], ["Plan", f.plan], ["Status", f.status]]),
    h("div", { className: "quote" }, h("span", { className: "muted" }, `Reason given by the ${a.requested_by === "mcp" ? "MCP client" : "agent"} (not verified): `), a.reason),
    h("div", { className: "row" }, buttons[a.status]()));
}

let chosen = null; // the run the user picked; null = always the newest
let steps = { id: null, list: [] };

function draw(s) {
  $("about").textContent = `Gateway: ${s.gateway} · Model: ${s.model ? `${s.model.name}, ${s.model.callsLeft} calls left today` : "off, so messages go to a person"} · Clock: ${time(s.now)}`;
  const open = s.approvals.filter((a) => ["pending", "approved", "unknown"].includes(a.status)), closed = s.approvals.filter((a) => !open.includes(a));
  const t = s.stats, current = s.runs.find((r) => r.id === steps.id);

  section("simulate", s.scenarios, () => s.scenarios.length ? [heading("Make something happen"), h("div", { className: "row" }, s.scenarios.map((x) => button(x.label, `/api/demo/${x.id}`)), button("Skip 3 days", "/api/demo/skip-days"))] : []);
  section("stats", t, () => [h("dl", { className: "stats" }, [["runs", t.runs], ["decided without a person", t.auto], ["sent to a person", t.person], ["errors", t.errors], ["median run time", t.median_ms === null ? "–" : `${t.median_ms} ms`], ["model calls", t.model_calls]].map(([k, v]) => h("div", {}, h("dt", {}, k), h("dd", {}, v))))]);
  section("approvals", open, () => [heading(`Needs your decision (${open.length})`), open.length ? open.map(approvalCard) : empty("Nothing to approve. Try \"Invoice paid twice\".")]);
  section("runs", [s.runs, steps.id], () => [heading("Runs"), s.runs.length ? h("ul", { className: "runs" }, s.runs.map((r) => h("li", {}, h("button", { type: "button", "data-key": `run${r.id}`, "aria-current": String(r.id === steps.id), onclick: () => { chosen = r.id; refresh(); } },
    h("strong", {}, r.status === "done" ? ACTIONS[r.action] : r.status === "running" ? "Working…" : "Stopped by an error", r.urgent && h("span", { className: "warn" }, " · urgent")), h("span", { className: "muted" }, `#${r.id}`), h("span", { className: "muted" }, `${TRIGGERS[r.trigger] ?? r.trigger} · ${r.customer_id}`))))) : empty("No runs yet. Use a button above.")]);
  section("steps", [current, steps.list], () => [heading(current ? `Investigation of run #${current.id}` : "Investigation"), current ? h("div", { className: "card" },
    h("ol", { className: "steps" }, steps.list.map((x) => {
      const [title, text] = stepText(x);
      return h("li", { className: x.detail.error || x.detail.result?.blocked ? "bad" : "" }, h("strong", {}, title), h("span", { className: "muted" }, ` ${x.ms} ms${x.tokens ? `, ${x.tokens} tokens` : ""}`), text && h("div", {}, text), h("details", {}, h("summary", { "data-key": `step${x.n}` }, "Recorded data"), h("pre", {}, JSON.stringify(x.detail, null, 2))));
    })),
    current.status === "running" ? h("p", { className: "muted" }, "Working…") : h("div", {}, h("strong", {}, current.status === "done" ? ACTIONS[current.action] : "Stopped by an error"), h("div", {}, current.reason), current.decided_by && h("div", { className: "muted" }, `Decided by ${DECIDERS[current.decided_by]}, in ${current.latency_ms} ms`))) : empty("Pick a run to see each step.")]);
  section("retries", s.retries, () => [heading("Planned charges"), s.retries.length ? table("Planned charges", ["Invoice", "Attempt", "Due"], s.retries.map((r) => h("tr", {}, h("td", {}, r.invoice_id), h("td", {}, r.attempt), h("td", {}, time(r.due_at), r.tries > 0 && h("div", { className: "warn" }, `no answer yet, tries: ${r.tries}`))))) : empty("None.")]);
  section("notices", s.notifications, () => [heading("Notices (not really sent)"), s.notifications.length ? table("Notices", ["Customer", "Text"], s.notifications.map((n) => h("tr", {}, h("td", {}, n.customer_id), h("td", { className: "wide" }, n.body)))) : empty("None.")]);
  section("closed", closed, () => [heading("Decided requests"), closed.length ? table("Decided requests", ["Request", "Status", "By", "Result"], closed.map((a) => h("tr", {}, h("td", {}, `#${a.id} ${a.action === "refund" ? `Refund ${inr(a.amount)}` : "Cancel"}`), h("td", { className: { executed: "good", failed: "bad-text" }[a.status] ?? "" }, a.status), h("td", {}, a.decided_by ?? "–"), h("td", { className: "wide" }, a.result ?? "–")))) : empty("None.")]);
  section("audit", s.audit, () => [heading("Audit log"), h("p", { className: "muted" }, "Entries can only be added. The database refuses changes and deletions."), s.audit.length ? table("Audit log", ["When", "Who", "What", "About", "Details"], s.audit.map((x) => h("tr", {}, h("td", {}, time(x.at)), h("td", {}, x.actor), h("td", {}, eventName(x.event)), h("td", {}, x.subject), h("td", { className: "wide" }, h("details", {}, h("summary", { "data-key": `audit${x.id}` }, "Show"), h("pre", {}, JSON.stringify(x.detail, null, 2))))))) : empty("Empty.")]);
}

// ---------- pages ----------
let timer, busy = false, offline = false;

async function refresh() {
  if (busy) return;
  busy = true;
  try {
    const s = await api("/api/state");
    const id = s.runs.some((r) => r.id === chosen) ? chosen : (s.runs[0]?.id ?? null);
    steps = { id, list: id === null ? [] : await api(`/api/runs/${id}`) };
    if (!timer) return; // signed out while we were waiting for the answer
    if (!$("audit")) shell(s);
    draw(s);
    if (offline) say("Connected again.");
    offline = false;
  } catch (err) {
    if (err.status === 401) return void startPage($("audit") ? "Your session has ended." : "");
    offline = true;
    say(err.message);
  } finally {
    busy = false;
  }
}

function shell(s) {
  drawn.clear();
  const place = (id) => h("section", { id });
  $("app").replaceChildren(place("simulate"), place("stats"), place("approvals"), h("div", { className: "columns" }, place("runs"), place("steps")), h("div", { className: "columns" }, place("retries"), place("notices")), place("closed"), place("audit"));
  $("who").replaceChildren(h("span", {}, `Signed in as ${s.approver}`), h("button", { type: "button", onclick: async () => { await api("/api/logout", {}).catch(() => {}); startPage("Signed out."); } }, "Leave"));
}

async function startPage(note) {
  clearInterval(timer);
  timer = null;
  say(note);
  $("about").textContent = "";
  $("who").replaceChildren();
  let info;
  try {
    info = await api("/api/info");
  } catch (err) {
    say(err.message);
    return void setTimeout(() => startPage(""), 5000);
  }
  const name = h("input", { name: "name", autocomplete: "name", required: true, maxLength: 50 }), code = h("input", { name: "code", type: "password", autocomplete: "off", required: true });
  const form = h("form", { className: "card start" },
    info.publicDemo
      ? [h("h2", {}, "Try it in your own sandbox"), h("p", {}, "An agent looks into failed payments. It handles the routine cases and asks you before any refund or cancellation."),
         h("ul", {}, h("li", {}, "Customers and payments are made up. No real money moves."), h("li", {}, "Only you can see your sandbox. It is removed after about an hour without a visit."), h("li", {}, "One cookie keeps you signed in. There is no tracking."))]
      : [h("h2", {}, "Sign in to review refunds and cancellations"), h("p", { className: "muted" }, "The code is printed in the terminal where the server was started."), h("label", {}, "Your name", name), h("label", {}, "Approver code", code)],
    h("button", { className: "primary" }, info.publicDemo ? "Open a sandbox" : "Sign in"));
  form.onsubmit = async (e) => {
    e.preventDefault();
    try {
      await api("/api/login", { name: name.value, code: code.value });
      say("");
      run();
    } catch (err) {
      say(err.message);
    }
  };
  $("app").replaceChildren(form);
}

function run() {
  clearInterval(timer);
  chosen = null;
  timer = setInterval(() => document.hidden || refresh(), 2000);
  refresh();
}
run();
