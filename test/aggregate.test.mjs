import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import {
  centsToDisplay,
  matchParticipant,
  participantTotalCents,
  buildReport,
  estimateShares,
  refundCents,
  isFullyRefunded,
  receiptFromListOrder,
} from "../src/lib/aggregate.js";

const fixture = (name) =>
  JSON.parse(
    readFileSync(
      fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)),
      "utf8"
    )
  );

const receiptOf = (name) => fixture(name).data.getConsumerOrderReceipt;

const groupReceipt = receiptOf("receipt-group.json");
const soloReceipt = receiptOf("receipt-solo-group.json");

// Order list entries paired with each receipt (as the collector would return).
const chickOrder = {
  orderUuid: "23b8c1e9-3924-46de-beb1-3b9046685257",
  submittedAt: "2026-08-21T12:44:18.828Z",
  store: { name: "Chick-fil-A" },
};
const soloOrder = {
  orderUuid: "bdd640fb-0667-4ad1-9c80-317fa3b1799d",
  submittedAt: "2026-07-14T15:00:00.000Z",
  store: { name: "Example Store" },
};

test("centsToDisplay formats cents with $ and thousands separators", () => {
  assert.equal(centsToDisplay(0), "$0.00");
  assert.equal(centsToDisplay(5), "$0.05");
  assert.equal(centsToDisplay(1726), "$17.26");
  assert.equal(centsToDisplay(6954), "$69.54");
  assert.equal(centsToDisplay(123456), "$1,234.56");
});

test("matchParticipant matches by any name form, case-insensitively", () => {
  assert.deepEqual(matchParticipant(groupReceipt, "sam"), {
    consumerId: "100000002",
    formalName: "Sam Carter",
  });
  assert.deepEqual(matchParticipant(groupReceipt, "SAM C"), {
    consumerId: "100000002",
    formalName: "Sam Carter",
  });
  assert.deepEqual(matchParticipant(groupReceipt, "alex"), {
    consumerId: "100000001",
    formalName: "Alex Rivera",
  });
});

test("matchParticipant returns null when nobody matches", () => {
  assert.equal(matchParticipant(groupReceipt, "zed"), null);
});

test("matchParticipant flags ambiguous queries", () => {
  const m = matchParticipant(groupReceipt, "a");
  assert.equal(m.ambiguous, true);
  assert.deepEqual(m.matches.sort(), ["Alex Rivera", "Sam Carter"]);
});

test("participantTotalCents returns the TOTAL line for a participant", () => {
  assert.equal(participantTotalCents(groupReceipt, "100000002"), 1726);
  assert.equal(participantTotalCents(groupReceipt, "100000001"), 5228);
  assert.equal(participantTotalCents(groupReceipt, "000000000"), null);
});

test("buildReport: single matching row, no skips", () => {
  const report = buildReport([{ order: chickOrder, receipt: groupReceipt }], "sam");
  assert.equal(report.rows.length, 1);
  assert.equal(report.rows[0].totalCents, 1726);
  assert.equal(report.rows[0].display, "$17.26");
  assert.equal(report.rows[0].participantName, "Sam Carter");
  assert.equal(report.totalCents, 1726);
  assert.deepEqual(report.skipped, []);
  assert.deepEqual(report.ambiguous, []);
});

test("buildReport: solo-participant group order lands in skipped (solo-order)", () => {
  const report = buildReport(
    [
      { order: chickOrder, receipt: groupReceipt },
      { order: soloOrder, receipt: soloReceipt },
    ],
    "alex"
  );
  assert.equal(report.rows.length, 1);
  assert.equal(report.rows[0].totalCents, 5228);
  assert.equal(report.totalCents, 5228);
  assert.equal(report.skipped.length, 1);
  assert.equal(report.skipped[0].reason, "solo-order");
  assert.equal(report.skipped[0].orderUuid, soloOrder.orderUuid);
});

test("buildReport: name absent from a valid split -> participant-not-in-order", () => {
  const report = buildReport([{ order: chickOrder, receipt: groupReceipt }], "zed");
  assert.equal(report.rows.length, 0);
  assert.equal(report.totalCents, 0);
  assert.equal(report.skipped.length, 1);
  assert.equal(report.skipped[0].reason, "participant-not-in-order");
});

test("buildReport: rows sorted newest-first by submittedAt", () => {
  const older = {
    order: {
      orderUuid: "972a8469-1641-4f82-8b9d-2434e465e150",
      submittedAt: "2026-08-20T18:00:00.000Z",
      store: { name: "Chipotle" },
    },
    receipt: groupReceipt,
  };
  const report = buildReport(
    [older, { order: chickOrder, receipt: groupReceipt }],
    "sam"
  );
  assert.equal(report.rows.length, 2);
  assert.equal(report.rows[0].orderUuid, chickOrder.orderUuid);
  assert.equal(report.rows[0].dateIso > report.rows[1].dateIso, true);
});

// Same receipt as the ground truth, but with the split gone (as DoorDash returns
// it once the order is a few months old).
const agedReceipt = { ...groupReceipt, splitBillLineItems: null };
const agedOrder = { ...chickOrder, grandTotal: { unitAmount: 6954 } };

test("buildReport: missing split with several participants is estimated", () => {
  const report = buildReport([{ order: agedOrder, receipt: agedReceipt }], "sam");
  assert.deepEqual(report.skipped, []);
  assert.equal(report.rows[0].estimated, true);
  // 13.49 of items + half of the 15.24 in fees, tax and tip.
  assert.equal(report.rows[0].totalCents, 2111);
});

test("estimateShares: shares sum exactly to the grand total", () => {
  const { shares } = estimateShares(agedOrder, agedReceipt);
  const sum = [...shares.values()].reduce((n, s) => n + s.totalCents, 0);
  assert.equal(sum, 6954);
});

test("buildReport: unusable data is reported as split-unavailable, not solo", () => {
  const unpriced = {
    ...agedReceipt,
    orders: agedReceipt.orders.map((o) => ({
      ...o,
      orderItemLineDetails: [{ itemName: "X", subTotal: null }],
    })),
  };
  for (const receipt of [unpriced, { ...agedReceipt, orders: [] }]) {
    const report = buildReport([{ order: agedOrder, receipt }], "sam");
    assert.equal(report.rows.length, 0);
    assert.equal(report.skipped[0].reason, "split-unavailable");
  }
});

// The order-level charges sum to 6954; a 1000 refund leaves grandTotal at 5954.
const charge = (chargeId, unitAmount) => ({ chargeId, finalMoney: { unitAmount } });
const refundLines = [
  charge("SUBTOTAL", 5430),
  charge("DELIVERY_FEE", 0),
  charge("SERVICE_FEE", 272),
  charge("TAX", 427),
  charge("TIP", 825),
  charge("TOTAL", 5954),
  charge("REFUND", 1000),
];
const refundedOrder = { ...chickOrder, grandTotal: { unitAmount: 5954 } };

test("refundCents: counts refunds, not promotions or missing lineItems", () => {
  assert.equal(refundCents({ lineItems: refundLines }), 1000);
  assert.equal(refundCents({ lineItems: [charge("PROMOTION_DISCOUNT", 629)] }), 0);
  assert.equal(refundCents(groupReceipt), 0);
});

test("buildReport: a refund is reported but leaves the share alone", () => {
  const receipt = { ...groupReceipt, lineItems: refundLines };
  const { rows } = buildReport([{ order: refundedOrder, receipt }], "sam");
  assert.equal(rows[0].totalCents, 1726);
  assert.equal(rows[0].refundCents, 1000);
});

test("estimateShares: estimates from the pre-refund total only when charges confirm it", () => {
  const receipt = { ...agedReceipt, lineItems: refundLines };
  assert.equal(estimateShares(refundedOrder, receipt).shares.get("100000002").totalCents, 2111);
  // grandTotal not reduced by the refund: don't add it on top.
  assert.equal(estimateShares(agedOrder, receipt).shares.get("100000002").totalCents, 2111);
});

test("isFullyRefunded: cancelled orders cost nothing, with or without a split", () => {
  const full = [...refundLines.slice(0, 5), charge("TOTAL", 6954), charge("REFUND", 6954)];
  const zeroed = groupReceipt.splitBillLineItems.map((e) => ({
    ...e,
    lineItems: [charge("TOTAL", 0)],
  }));
  assert.equal(isFullyRefunded({ splitBillLineItems: zeroed, lineItems: full }), true);
  assert.equal(isFullyRefunded({ ...groupReceipt, lineItems: refundLines }), false);

  const aged = { ...agedReceipt, lineItems: full };
  assert.equal(isFullyRefunded(aged), true);
  assert.equal(estimateShares(agedOrder, aged).shares.get("100000002").totalCents, 0);
});

test("estimateShares: feeSplit divides fees by a fixed number and reports the rest", () => {
  // 13.49 + 15.24 / 3 = 18.57; with two people, a third of the fees is left over.
  const { shares, unassignedCents } = estimateShares(agedOrder, agedReceipt, 3);
  assert.equal(shares.get("100000002").totalCents, 1857);
  assert.equal(unassignedCents, 508);
});

// An order list entry: prices sit in the base price and in (nested) options.
const listOrder = {
  orderUuid: "u",
  submittedAt: "2026-08-21T12:44:18.828Z",
  store: { name: "Example" },
  grandTotal: { unitAmount: 3000 },
  cancelledAt: null,
  orders: [
    {
      creator: { id: "1", firstName: "Alex", lastName: "Rivera" },
      items: [
        {
          name: "Burrito",
          quantity: 2,
          originalItemPrice: 0,
          orderItemExtras: [
            {
              orderItemExtraOptions: [
                {
                  price: 816,
                  quantity: 1,
                  orderItemExtras: [{ orderItemExtraOptions: [{ price: 37, quantity: 1 }] }],
                },
              ],
            },
          ],
        },
      ],
    },
    {
      creator: { id: "2", firstName: "Sam", lastName: "Carter" },
      items: [{ name: "Taco", quantity: 1, originalItemPrice: 394, orderItemExtras: [] }],
    },
  ],
};

test("receiptFromListOrder: estimates a share when the receipt is unreadable", () => {
  const receipt = receiptFromListOrder(listOrder);
  // Items: 2 x (8.16 + 0.37) = 17.06 and 3.94; fees 9.00.
  const { rows } = buildReport([{ order: listOrder, receipt }], "alex riv");
  assert.equal(rows[0].totalCents, 1706 + 450);
  assert.equal(rows[0].fromList, true);
  assert.equal(rows[0].participantName, "Alex Rivera");
});

test("receiptFromListOrder: a cancelled order costs nothing; no items gives null", () => {
  const cancelled = { ...listOrder, cancelledAt: "2026-08-21T13:00:00.000Z" };
  const { rows } = buildReport(
    [{ order: cancelled, receipt: receiptFromListOrder(cancelled) }],
    "sam"
  );
  assert.equal(rows[0].totalCents, 0);
  assert.equal(rows[0].fullyRefunded, true);
  assert.equal(receiptFromListOrder({ orderUuid: "x" }), null);
});
