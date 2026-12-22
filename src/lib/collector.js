// collectGroupOrders(cfg) — self-contained injected collector.
//
// This function is serialized by chrome.scripting.executeScript({ func }) and run
// inside a doordash.com tab, so it MUST NOT reference any module-scope identifier.
// Every helper (gql fetch, sleep) is defined inside the body, and all configuration
// arrives via cfg. It never throws — the return value must survive structured clone.
export async function collectGroupOrders(cfg) {
  const pageSize = cfg.pageSize || 25;
  const maxOrders = cfg.maxOrders || 300;
  const delayMs = cfg.delayMs == null ? 150 : cfg.delayMs;
  // DoorDash intermittently fails some requests; the same request succeeds later.
  // Waits before each retry of a list page, and before each extra pass over the
  // receipts that failed.
  const retryDelaysMs = cfg.retryDelaysMs || [2000, 5000, 10000];
  // orderUuids whose receipt the caller already has saved: not requested again.
  const skipReceipts = new Set(cfg.skipReceipts || []);
  const startIso = cfg.startIso;
  const endIso = cfg.endIso;
  // Optional payer filter: only include group orders charged to the card with
  // this last4 (e.g. "0000"). Orders with no card (e.g. $0, credits) don't match.
  const cardLast4 = (cfg.cardLast4 || "").trim();

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  const gql = async (operationName, variables, query) => {
    const res = await fetch(
      "/graphql/" + operationName + "?operation=" + operationName,
      {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ operationName, variables, query }),
      }
    );
    let json = null;
    try {
      json = await res.json();
    } catch (_) {
      // Non-JSON body (rate-limit or challenge page): report the status instead.
    }
    return { json, status: res.status };
  };

  // Request until data[operationName] is present. Never throws.
  // Returns { data } or { error } describing the last failure.
  const request = async (operationName, variables, query, delays) => {
    let error = "";
    for (let attempt = 0; attempt <= delays.length; attempt++) {
      if (attempt > 0) await sleep(delays[attempt - 1]);
      try {
        const { json, status } = await gql(operationName, variables, query);
        const data = json && json.data ? json.data[operationName] : null;
        if (data) return { data };
        error =
          json && json.errors
            ? "HTTP " + status + " " + String(json.errors[0] && json.errors[0].message).slice(0, 200)
            : "HTTP " + status + ", no data";
      } catch (e) {
        error = e && e.message ? e.message : String(e);
      }
    }
    return { error };
  };

  const results = [];
  const errors = [];
  const collected = [];
  const excluded = [];
  let failed = []; // [{ order, error }]: group orders whose receipt couldn't be read
  let listIncomplete = false; // order history itself couldn't be read to the end
  let scanned = 0;

  // a. + b. + c. Page through the list, filtering group orders in range.
  let offset = 0;
  let stop = false;
  while (!stop) {
    if (scanned >= maxOrders) {
      listIncomplete = true;
      errors.push("list-limit-reached: " + maxOrders);
      break;
    }
    const { data: page, error } = await request(
      "getConsumerOrdersWithDetails",
      { offset, limit: pageSize, includeCancelled: false },
      cfg.listQuery,
      retryDelaysMs
    );
    if (!page) {
      if (offset === 0) {
        return {
          ok: false,
          results: [],
          saved: [],
          excluded: [],
          failed: [],
          listIncomplete: true,
          scanned: 0,
          errors: ["not-logged-in-or-api-error: " + error],
        };
      }
      listIncomplete = true;
      errors.push("list-pagination-error: " + error);
      break;
    }
    if (!page.length) break;

    for (const order of page) {
      scanned++;
      const at = order.submittedAt;
      if (order.isGroup === true && at >= startIso && at <= endIso) {
        if (
          cardLast4 &&
          (!order.paymentCard || order.paymentCard.last4 !== cardLast4)
        ) {
          excluded.push(order); // group order in range, but not paid with our card
        } else {
          collected.push(order);
        }
      }
    }

    // Oldest entry in the page is the last (newest-first ordering).
    const oldest = page[page.length - 1].submittedAt;
    if (page.length < pageSize || oldest < startIso) stop = true;
    offset += pageSize;
  }

  // d. Fetch receipts one at a time. Slow down after a failure, and go over the
  // failed ones again after a pause. Give up early if a whole batch keeps failing.
  let pending = collected
    .filter((order) => !skipReceipts.has(order.orderUuid))
    .map((order) => ({ order }));
  let gapMs = delayMs;
  for (let pass = 0; pass <= retryDelaysMs.length && pending.length; pass++) {
    if (pass > 0) await sleep(retryDelaysMs[pass - 1]);
    failed = [];
    for (let i = 0; i < pending.length; i++) {
      const { order } = pending[i];
      if (i > 0 && gapMs > 0) await sleep(gapMs);
      const { data: receipt, error } = await request(
        "getConsumerOrderReceipt",
        { orderCartId: order.orderUuid },
        cfg.receiptQuery,
        []
      );
      if (receipt) {
        results.push({ order, receipt });
      } else {
        failed.push({ order, error });
        gapMs = Math.min(gapMs * 2, 1500);
      }
    }
    if (pass > 0 && pending.length >= 5 && failed.length === pending.length) break;
    pending = failed;
  }
  for (const { order, error } of failed) {
    errors.push("receipt-error: " + order.orderUuid + ": " + error);
  }
  const saved = collected.filter((order) => skipReceipts.has(order.orderUuid));

  return { ok: true, results, saved, excluded, failed, listIncomplete, scanned, errors };
}
