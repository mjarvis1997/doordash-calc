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
    return res.json();
  };

  const results = [];
  const errors = [];
  const collected = [];
  const excluded = [];
  let scanned = 0;

  // a. + b. + c. Page through the list, filtering group orders in range.
  let offset = 0;
  let stop = false;
  try {
    while (!stop && scanned < maxOrders) {
      const json = await gql(
        "getConsumerOrdersWithDetails",
        { offset, limit: pageSize, includeCancelled: false },
        cfg.listQuery
      );
      if (!json || !json.data || !json.data.getConsumerOrdersWithDetails) {
        if (offset === 0) {
          return {
            ok: false,
            results: [],
            excluded: [],
            scanned: 0,
            errors: [
              "not-logged-in-or-api-error: " +
                (json && json.errors
                  ? JSON.stringify(json.errors)
                  : "no data in list response"),
            ],
          };
        }
        break;
      }

      const page = json.data.getConsumerOrdersWithDetails;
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
        if (scanned >= maxOrders) break;
      }

      // Oldest entry in the page is the last (newest-first ordering).
      const oldest = page[page.length - 1].submittedAt;
      if (page.length < pageSize || oldest < startIso) {
        stop = true;
      }
      offset += pageSize;
    }
  } catch (e) {
    if (offset === 0) {
      return {
        ok: false,
        results: [],
        excluded: [],
        scanned,
        errors: ["not-logged-in-or-api-error: " + (e && e.message ? e.message : String(e))],
      };
    }
    errors.push("list-pagination-error: " + (e && e.message ? e.message : String(e)));
  }

  // d. Fetch each receipt sequentially, sleeping between calls.
  for (let i = 0; i < collected.length; i++) {
    const order = collected[i];
    if (i > 0 && delayMs > 0) await sleep(delayMs);
    try {
      const json = await gql(
        "getConsumerOrderReceipt",
        { orderCartId: order.orderUuid },
        cfg.receiptQuery
      );
      const receipt =
        json && json.data ? json.data.getConsumerOrderReceipt : null;
      if (!receipt) {
        errors.push("receipt-empty: " + order.orderUuid);
        continue;
      }
      results.push({ order, receipt });
    } catch (e) {
      errors.push(
        "receipt-error: " +
          order.orderUuid +
          ": " +
          (e && e.message ? e.message : String(e))
      );
    }
  }

  return { ok: true, results, excluded, scanned, errors };
}
