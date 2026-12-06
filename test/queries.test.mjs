import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { LIST_QUERY, RECEIPT_QUERY, buildPayload } from "../lib/queries.js";
import { collectGroupOrders } from "../lib/collector.js";

const fixture = (name) =>
  JSON.parse(
    readFileSync(
      fileURLToPath(new URL(`../research/fixtures/${name}`, import.meta.url)),
      "utf8"
    )
  );

test("LIST_QUERY contains required field names", () => {
  for (const field of ["orderUuid", "submittedAt", "isGroup", "paymentCard", "last4"]) {
    assert.ok(LIST_QUERY.includes(field), `LIST_QUERY missing ${field}`);
  }
  assert.ok(LIST_QUERY.includes("getConsumerOrdersWithDetails"));
});

test("RECEIPT_QUERY contains required field names", () => {
  for (const field of [
    "splitBillLineItems",
    "consumerId",
    "chargeId",
    "finalMoney",
    "localizedNames",
  ]) {
    assert.ok(RECEIPT_QUERY.includes(field), `RECEIPT_QUERY missing ${field}`);
  }
  assert.ok(RECEIPT_QUERY.includes("getConsumerOrderReceipt"));
});

test("buildPayload returns the pinned shape", () => {
  const vars = { offset: 0, limit: 25, includeCancelled: false };
  const p = buildPayload("getConsumerOrdersWithDetails", vars, LIST_QUERY);
  assert.deepEqual(Object.keys(p), ["operationName", "variables", "query"]);
  assert.equal(p.operationName, "getConsumerOrdersWithDetails");
  assert.equal(p.variables, vars);
  assert.equal(p.query, LIST_QUERY);
});

test("collectGroupOrders is self-contained source", () => {
  const src = collectGroupOrders.toString();
  assert.ok(!/\bimport\b/.test(src), "collector must not use import");
  assert.ok(!/\brequire\b/.test(src), "collector must not use require");
  // Configuration flows in through cfg only.
  assert.ok(src.includes("cfg.listQuery"), "must read cfg.listQuery");
  assert.ok(src.includes("cfg.receiptQuery"), "must read cfg.receiptQuery");
  assert.ok(src.includes("cfg.startIso"), "must read cfg.startIso");
  // Helpers are defined inside the body.
  assert.ok(/const sleep\s*=/.test(src), "must define its own sleep");
  assert.ok(/const gql\s*=/.test(src), "must define its own gql");
});

test("collectGroupOrders pairs the group order with its receipt (fixture-driven)", async () => {
  const list = fixture("orders-list.json");
  const receipt = fixture("receipt-group.json");

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const target = String(url);
    let body;
    if (target.includes("getConsumerOrdersWithDetails")) {
      body = list;
    } else if (target.includes("getConsumerOrderReceipt")) {
      body = receipt;
    } else {
      throw new Error("unexpected url: " + target);
    }
    return { json: async () => body };
  };

  try {
    const out = await collectGroupOrders({
      listQuery: LIST_QUERY,
      receiptQuery: RECEIPT_QUERY,
      startIso: "2026-08-21T00:00:00.000Z",
      endIso: "2026-08-21T23:59:59.999Z",
      delayMs: 0,
    });

    assert.equal(out.ok, true);
    assert.deepEqual(out.errors, []);
    assert.equal(out.results.length, 1);
    assert.deepEqual(out.excluded, []);
    const pair = out.results[0];
    assert.equal(pair.order.orderUuid, "23b8c1e9-3924-46de-beb1-3b9046685257");
    assert.equal(pair.receipt.splitBillLineItems.length, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("collectGroupOrders: cardLast4 filter excludes group orders on other cards", async () => {
  const list = fixture("orders-list.json");
  const receipt = fixture("receipt-group.json");

  const originalFetch = globalThis.fetch;
  let receiptCalls = 0;
  globalThis.fetch = async (url) => {
    const target = String(url);
    let body;
    if (target.includes("getConsumerOrdersWithDetails")) {
      body = list;
    } else if (target.includes("getConsumerOrderReceipt")) {
      receiptCalls++;
      body = receipt;
    } else {
      throw new Error("unexpected url: " + target);
    }
    return { json: async () => body };
  };

  try {
    const base = {
      listQuery: LIST_QUERY,
      receiptQuery: RECEIPT_QUERY,
      startIso: "2026-08-21T00:00:00.000Z",
      endIso: "2026-08-21T23:59:59.999Z",
      delayMs: 0,
    };

    // The only group order in the fixture (Chick-fil-A) was paid with
    // MasterCard ...4242 — filtering for Visa ...0000 must exclude it and
    // skip its receipt fetch entirely.
    const filtered = await collectGroupOrders({ ...base, cardLast4: "0000" });
    assert.equal(filtered.ok, true);
    assert.equal(filtered.results.length, 0);
    assert.equal(filtered.excluded.length, 1);
    assert.equal(filtered.excluded[0].orderUuid, "23b8c1e9-3924-46de-beb1-3b9046685257");
    assert.equal(filtered.excluded[0].paymentCard.last4, "4242");
    assert.equal(receiptCalls, 0);

    // Filtering for the card that actually paid keeps it.
    const matching = await collectGroupOrders({ ...base, cardLast4: "4242" });
    assert.equal(matching.results.length, 1);
    assert.deepEqual(matching.excluded, []);
    assert.equal(receiptCalls, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
