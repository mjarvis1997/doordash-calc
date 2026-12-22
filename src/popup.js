// Popup entry point. Plan 04: wire inputs -> collector -> aggregation -> render.

import { LIST_QUERY, RECEIPT_QUERY } from "./lib/queries.js";
import { collectGroupOrders } from "./lib/collector.js";
import {
  buildReport,
  centsToDisplay,
  buildVerificationCsv,
  receiptFromListOrder,
} from "./lib/aggregate.js";

function toInputDate(d) {
  // Format a Date as YYYY-MM-DD in local time for <input type="date">.
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

// --- DOM helpers ------------------------------------------------------------

const $ = (id) => document.getElementById(id);

function setStatus(message, kind = "info") {
  const el = $("status");
  el.textContent = message || "";
  el.dataset.kind = message ? kind : "";
}

function clearResults() {
  $("results").replaceChildren();
}

function el(tag, props, children) {
  const node = document.createElement(tag);
  if (props) Object.assign(node, props);
  if (children) {
    for (const c of children) node.append(c);
  }
  return node;
}

// --- Tab discovery ----------------------------------------------------------

const DOORDASH_ORIGIN = "https://www.doordash.com";

// Resolve a www.doordash.com tab, creating an inactive one if none is open.
// Waits (up to ~15s) for a freshly created tab to finish loading. Returns the
// tab object, re-read after loading so its `url` reflects any redirects.
async function findDoorDashTab() {
  const tabs = await chrome.tabs.query({ url: DOORDASH_ORIGIN + "/*" });
  if (tabs.length) return chrome.tabs.get(tabs[0].id);

  const created = await chrome.tabs.create({
    url: DOORDASH_ORIGIN + "/orders",
    active: false,
  });
  const tabId = created.id;

  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      chrome.tabs.onUpdated.removeListener(onUpdated);
      reject(new Error("Timed out opening doordash.com"));
    }, 15000);

    function onUpdated(updatedTabId, info) {
      if (updatedTabId === tabId && info.status === "complete") {
        clearTimeout(timer);
        chrome.tabs.onUpdated.removeListener(onUpdated);
        resolve();
      }
    }
    chrome.tabs.onUpdated.addListener(onUpdated);
  });

  return chrome.tabs.get(tabId);
}

// The collector calls DoorDash's API with same-origin relative URLs and the
// manifest only grants access to www.doordash.com, so refuse to inject into a
// tab that has been redirected elsewhere (login at identity.doordash.com,
// a Cloudflare challenge, etc.). Returns null when the tab is usable.
function describeUnusableTab(tab) {
  const url = tab && tab.url;
  if (!url) {
    return (
      "Couldn't read the DoorDash tab's address. Reload the extension on " +
      "chrome://extensions and make sure its site access for doordash.com " +
      "is set to \"On all doordash.com sites\", then try again."
    );
  }
  if (url.startsWith(DOORDASH_ORIGIN + "/")) return null;
  let host = url;
  try { host = new URL(url).host; } catch (_) {}
  if (host.includes("identity.doordash.com") || url.includes("/login")) {
    return (
      "Your DoorDash session has expired — the DoorDash tab is on the login " +
      "page. Log in at doordash.com in this browser, then click Calculate again."
    );
  }
  return (
    "The DoorDash tab is on " + host + ", which this extension can't read. " +
    "Open https://www.doordash.com/orders, make sure it loads normally " +
    "(log in / complete any verification), then try again."
  );
}

// --- Saved receipts ---------------------------------------------------------
// Receipts are kept on this computer (chrome.storage.local) so that a failed read
// can use the last good copy, and so DoorDash's split outlives its removal there.

const RECEIPT_KEY = "receipt:v1:";
const SETTLED_DAYS = 30; // older receipts no longer change: don't request again

async function loadSavedReceipts() {
  const all = await chrome.storage.local.get(null);
  return new Map(
    Object.entries(all)
      .filter(([key]) => key.startsWith(RECEIPT_KEY))
      .map(([key, value]) => [key.slice(RECEIPT_KEY.length), value])
  );
}

function settledIds(saved) {
  const cutoff = new Date(Date.now() - SETTLED_DAYS * 86400000).toISOString();
  return [...saved].filter(([, v]) => v.submittedAt < cutoff).map(([id]) => id);
}

async function saveReceipts(results) {
  const entries = results.map(({ order, receipt }) => [
    RECEIPT_KEY + order.orderUuid,
    { submittedAt: order.submittedAt, receipt },
  ]);
  if (entries.length) await chrome.storage.local.set(Object.fromEntries(entries));
}

// Fill in orders whose receipt wasn't read this time: from the saved copy, else
// from the order list. Whatever is left in `failed` can't be counted.
function fillGaps(result, saved) {
  const results = [...result.results];
  for (const order of result.saved) {
    results.push({ order, receipt: saved.get(order.orderUuid).receipt });
  }
  const failed = [];
  for (const { order, error } of result.failed) {
    const copy = saved.get(order.orderUuid);
    const receipt = copy ? copy.receipt : receiptFromListOrder(order);
    if (receipt) results.push({ order, receipt });
    else failed.push({ order, error });
  }
  return { ...result, results, failed };
}

// --- Rendering --------------------------------------------------------------

function isoToDay(iso) {
  return typeof iso === "string" ? iso.slice(0, 10) : "";
}

function renderReport(report, name, bounds, result) {
  clearResults();
  const results = $("results");

  const { rows, totalCents, skipped, ambiguous } = report;
  const { excluded, failed } = result;
  const missing = describeMissing(result);

  // Never let a partial total pass for a complete one.
  if (missing) {
    results.append(
      el("div", { className: "notice notice-warn" }, [
        el("p", { textContent: "INCOMPLETE: " + missing + ". Wait a minute, then click Calculate again." }),
        ...failed.map(({ order: o }) =>
          el("p", {
            className: "muted",
            textContent: isoToDay(o.submittedAt) + " " + ((o.store && o.store.name) || "unknown store"),
          })
        ),
      ])
    );
  }

  // Ambiguous name: ask the user to be more specific before anything else.
  if (ambiguous && ambiguous.length) {
    const names = new Set();
    for (const a of ambiguous) for (const n of a.matches) names.add(n);
    results.append(
      el("div", { className: "notice notice-warn" }, [
        el("p", {
          textContent:
            'The name "' +
            name +
            '" matched more than one participant. Please enter a more specific name.',
        }),
        el("p", {
          className: "muted",
          textContent: "Candidates: " + Array.from(names).join(", "),
        }),
      ])
    );
    return;
  }

  if (!rows.length) {
    results.append(
      el("div", { className: "notice" }, [
        el("p", {
          textContent:
            'No group orders for "' + name + '" in this date range.',
        }),
      ])
    );
  } else {
    const matchedName = rows[0].participantName || name;

    const table = el("table", { className: "report" });
    const thead = el("thead", null, [
      el("tr", null, [
        el("th", { textContent: "Date" }),
        el("th", { textContent: "Store" }),
        el("th", { className: "amount", textContent: "Share" }),
      ]),
    ]);
    const tbody = el("tbody");
    for (const r of rows) {
      tbody.append(
        el("tr", null, [
          el("td", { textContent: isoToDay(r.dateIso) }),
          el("td", { textContent: r.store }),
          el("td", { className: "amount", textContent: (r.fromList ? "≈" : r.estimated ? "~" : "") + r.display }),
        ])
      );
    }
    const tfoot = el("tfoot", null, [
      el("tr", { className: "total" }, [
        el("th", {
          colSpan: 2,
          textContent: (missing ? "PARTIAL total" : "Total") + " owed by " + matchedName + ":",
        }),
        el("th", { className: "amount", textContent: centsToDisplay(totalCents) }),
      ]),
    ]);
    table.append(thead, tbody, tfoot);
    results.append(table);
    const listed = rows.filter((r) => r.fromList).length;
    if (listed) {
      const reason = (result.errors.find((e) => e.startsWith("receipt-error")) || "").split(": ").slice(2).join(": ");
      results.append(
        el("p", {
          className: "refund-note",
          textContent:
            "≈ " + listed + " receipt(s) couldn't be read (" + (reason || "unknown error") +
            "), so these were estimated from the order list. A partial refund wouldn't " +
            "show. Click Calculate again later to replace them with DoorDash's numbers.",
        })
      );
    }
    if (rows.some((r) => r.estimated && !r.fromList)) {
      results.append(
        el("p", {
          className: "muted",
          textContent:
            "~ Estimated: DoorDash no longer provides a split for this order, so " +
            "this is their items plus an even share of the fees, tax and tip, less discounts.",
        })
      );
    }
    for (const r of rows.filter((r) => r.refundCents || r.fullyRefunded)) {
      results.append(
        el("p", { className: "refund-note", textContent: refundText(r) })
      );
    }

    const copyBtn = el("button", {
      type: "button",
      className: "secondary",
      textContent: "Copy summary",
    });
    copyBtn.addEventListener("click", async () => {
      const text = buildSummaryText(report, matchedName, bounds, result);
      try {
        await navigator.clipboard.writeText(text);
        copyBtn.textContent = "Copied!";
        setTimeout(() => {
          copyBtn.textContent = "Copy summary";
        }, 1500);
      } catch (e) {
        setStatus("Couldn't copy to clipboard.", "error");
      }
    });
    results.append(copyBtn);
  }

  // Skipped orders (incl. card-filter exclusions): a small, collapsed section.
  const excludedRows = (excluded || []).map((o) => ({
    dateIso: o.submittedAt,
    store: o.store && o.store.name,
    reason: o.paymentCard
      ? "paid with a different card (" + o.paymentCard.type + " ..." + o.paymentCard.last4 + ")"
      : "no card on the order (credits/refund)",
  }));
  const allSkipped = [...(skipped || []), ...excludedRows];
  const unavailable = allSkipped.filter((s) => s.reason === "split-unavailable").length;
  if (unavailable) {
    results.append(
      el("div", { className: "notice notice-warn" }, [
        el("p", {
          textContent:
            unavailable +
            " order(s) had no usable split data and are NOT in the total. " +
            "Check them by hand (listed below).",
        }),
      ])
    );
  }
  if (allSkipped.length) {
    const reasonText = {
      "solo-order": "DoorDash lists only one participant, nothing to split",
      "split-unavailable": "no usable split data, not counted",
      "participant-not-in-order": "name not among participants",
    };
    const details = el("details", { className: "skipped" });
    details.append(
      el("summary", {
        textContent: allSkipped.length + " order(s) skipped",
      })
    );
    const ul = el("ul");
    for (const s of allSkipped) {
      const label =
        (isoToDay(s.dateIso) || "?") +
        " " +
        (s.store || "unknown store") +
        " — " +
        (reasonText[s.reason] || s.reason);
      ul.append(el("li", { textContent: label }));
    }
    details.append(ul);
    results.append(details);
  }
}

// What the totals are missing because DoorDash couldn't be read, or "".
function describeMissing({ failed, listIncomplete }) {
  const parts = [];
  if (failed.length) parts.push(failed.length + " order(s) couldn't be read and are NOT in the total");
  if (listIncomplete) parts.push("your order history couldn't be read all the way back to the start date");
  return parts.join("; ");
}

function refundText(r) {
  if (r.fullyRefunded) {
    return isoToDay(r.dateIso) + " " + r.store + ": " +
      (r.refundCents ? "fully refunded (" + centsToDisplay(r.refundCents) + ")" : "cancelled") +
      ", so nobody owes anything.";
  }
  return (
    isoToDay(r.dateIso) + " " + r.store + ": " + centsToDisplay(r.refundCents) +
    " was refunded, not assigned to anyone. DoorDash doesn't say whose item it " +
    "was for, so the share above doesn't include it."
  );
}

function buildSummaryText(report, matchedName, bounds, result) {
  const { rows, totalCents } = report;
  const header =
    "DoorDash " +
    bounds.startDay +
    ".." +
    bounds.endDay +
    " — " +
    matchedName +
    " owes " +
    centsToDisplay(totalCents) +
    " over " +
    rows.length +
    " order" +
    (rows.length === 1 ? "" : "s");
  const lines = rows.map(
    (r) => "  " + isoToDay(r.dateIso) + "  " + r.store + "  " + r.display +
      (r.fromList ? " (estimated, receipt unreadable)" : r.estimated ? " (estimated)" : "") +
      (r.fullyRefunded
        ? " (cancelled or fully refunded)"
        : r.refundCents
        ? " (order had a " + centsToDisplay(r.refundCents) + " refund, not assigned to anyone)"
        : "")
  );
  const missing = describeMissing(result);
  const warning = missing
    ? [
        "INCOMPLETE: " + missing,
        ...result.failed.map(
          ({ order: o }) => "  missing: " + isoToDay(o.submittedAt) + "  " + ((o.store && o.store.name) || "unknown store")
        ),
      ]
    : [];
  return [...warning, header, ...lines].join("\n");
}

// --- Main flow --------------------------------------------------------------

async function onCalculate() {
  const name = $("name").value.trim();
  const cardLast4 = $("card-last4").value.trim();
  const feeSplitText = $("fee-split").value.trim();
  const startDay = $("start-date").value;
  const endDay = $("end-date").value;

  // a. Validate inputs.
  if (!name) {
    setStatus("Enter a participant name.", "error");
    return;
  }
  if (cardLast4 && !/^\d{4}$/.test(cardLast4)) {
    setStatus("Card filter must be exactly 4 digits (or blank).", "error");
    return;
  }
  if (feeSplitText && !/^[1-9]\d?$/.test(feeSplitText)) {
    setStatus("\"Divide fees by\" must be a whole number from 1 to 99 (or blank).", "error");
    return;
  }
  const feeSplit = feeSplitText ? Number(feeSplitText) : undefined;
  if (!startDay || !endDay) {
    setStatus("Pick both a start and end date.", "error");
    return;
  }
  if (startDay > endDay) {
    setStatus("Start date must be on or before end date.", "error");
    return;
  }

  // b. Convert local dates to UTC ISO bounds.
  const startIso = new Date(startDay + "T00:00:00").toISOString();
  const endIso = new Date(endDay + "T23:59:59.999").toISOString();

  const button = $("calculate");
  button.disabled = true;
  clearResults();
  setStatus("Calculating… (this can take a minute for large ranges)", "info");

  try {
    // c. Find (or open) a doordash.com tab.
    const tab = await findDoorDashTab();
    const unusable = describeUnusableTab(tab);
    if (unusable) {
      setStatus(unusable, "error");
      return;
    }
    const tabId = tab.id;

    // d. Inject the self-contained collector; queries travel inside cfg.
    const saved = await loadSavedReceipts();
    const cfg = {
      skipReceipts: settledIds(saved),
      startIso,
      endIso,
      cardLast4,
      listQuery: LIST_QUERY,
      receiptQuery: RECEIPT_QUERY,
    };
    const injection = await chrome.scripting.executeScript({
      target: { tabId },
      func: collectGroupOrders,
      args: [cfg],
    });
    const raw = injection && injection[0] && injection[0].result;

    if (!raw) {
      setStatus(
        "Couldn't read your orders — the page returned nothing. Try again.",
        "error"
      );
      return;
    }

    // Collector reported a hard failure (not logged in / API error).
    if (raw.ok === false) {
      setStatus(
        "Couldn't read your orders — make sure you're logged in to " +
          "doordash.com in this browser, then try again.",
        "error"
      );
      return;
    }

    // e. Save what was read, fill in what wasn't, then aggregate and render.
    await saveReceipts(raw.results);
    const result = fillGaps(raw, saved);
    const report = buildReport(result.results, name, feeSplit);
    renderReport(report, name, { startDay, endDay }, result);

    // Verification CSV: every participant of every collected order, with
    // DoorDash's own per-person line items and a split-sum-vs-grand-total check.
    if (result.results.length || result.excluded.length || result.failed.length) {
      const csvBtn = el("button", {
        type: "button",
        className: "secondary",
        textContent: "Download verification CSV",
      });
      csvBtn.addEventListener("click", () => {
        const csv = buildVerificationCsv(
          result.results,
          result.excluded,
          result.failed.map((f) => f.order),
          feeSplit
        );
        const url = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
        const a = el("a", {
          href: url,
          download: "doordash-group-orders-" + startDay + "_" + endDay + ".csv",
        });
        a.click();
        URL.revokeObjectURL(url);
      });
      $("results").append(csvBtn);
    }

    // f. Missing orders are reported with the results; keep details for debugging.
    if (result.errors.length) console.warn("DoorDash read errors:", result.errors);
    setStatus("", "info");
  } catch (e) {
    const msg = e && e.message ? e.message : String(e);
    if (/Cannot access contents of the page/i.test(msg)) {
      setStatus(
        "Chrome blocked access to the DoorDash tab. Make sure you're logged in " +
          "at https://www.doordash.com/orders and that the extension's site " +
          "access (chrome://extensions → Details) allows doordash.com, then " +
          "try again.",
        "error"
      );
    } else {
      setStatus("Something went wrong: " + msg, "error");
    }
  } finally {
    button.disabled = false;
  }
}

document.addEventListener("DOMContentLoaded", () => {
  const end = new Date();
  const start = new Date();
  start.setDate(start.getDate() - 30);

  $("end-date").value = toInputDate(end);
  $("start-date").value = toInputDate(start);

  $("form").addEventListener("submit", (e) => {
    e.preventDefault();
    onCalculate();
  });
});
