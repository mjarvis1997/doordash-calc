import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { buildVerificationCsv } from "../src/lib/aggregate.js";

const fixture = (name) =>
  JSON.parse(
    readFileSync(
      fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)),
      "utf8"
    )
  );

const groupReceipt = fixture("receipt-group.json").data.getConsumerOrderReceipt;
const soloReceipt = fixture("receipt-solo-group.json").data.getConsumerOrderReceipt;

const chickOrder = {
  orderUuid: "23b8c1e9-3924-46de-beb1-3b9046685257",
  submittedAt: "2026-08-21T12:44:18.828Z",
  store: { name: "Chick-fil-A" },
  grandTotal: { unitAmount: 6954, displayString: "$69.54" },
  paymentCard: { id: "1000000002", last4: "4242", type: "MasterCard" },
};
const soloOrder = {
  orderUuid: "bdd640fb-0667-4ad1-9c80-317fa3b1799d",
  submittedAt: "2026-07-14T15:00:00.000Z",
  store: { name: "Example Store" },
  grandTotal: { unitAmount: 2500, displayString: "$25.00" },
};

test("verification CSV: one row per participant, ground-truth amounts, check OK", () => {
  const csv = buildVerificationCsv([{ order: chickOrder, receipt: groupReceipt }]);
  const lines = csv.trim().split("\n");

  assert.equal(
    lines[0],
    "order_uuid,date,store,payment_card,participant,items,subtotal,delivery_fee,service_fee,tax,tip,participant_total,sum_of_participant_totals,order_grand_total,check"
  );
  assert.equal(lines.length, 3); // header + 2 participants

  const sam = lines.find((l) => l.includes("Sam Carter"));
  assert.ok(sam, "Sam row missing");
  assert.ok(sam.includes("MasterCard...4242"), sam);
  // Ground truth from api-notes: 13.49 + 0.00 + 0.68 + 1.05 + 2.04 = 17.26
  assert.ok(sam.includes("13.49,0.00,0.68,1.05,2.04,17.26"), sam);
  assert.ok(sam.endsWith("69.54,69.54,OK"), sam);
  assert.ok(sam.includes("Spicy Chicken Biscuit Meal"), sam);

  const alex = lines.find((l) => l.includes("Alex Rivera"));
  assert.ok(alex.includes("40.81,0.00,2.04,3.22,6.21,52.28"), alex);
});

test("verification CSV: solo group order gets a no-split-data row", () => {
  const csv = buildVerificationCsv([{ order: soloOrder, receipt: soloReceipt }]);
  const lines = csv.trim().split("\n");
  assert.equal(lines.length, 2);
  assert.ok(lines[1].startsWith(soloOrder.orderUuid + ",2026-07-14,Example Store,"));
  assert.ok(lines[1].includes("no-split-data"), lines[1]);
  assert.ok(lines[1].includes("25.00"), lines[1]);
});

test("verification CSV: split-sum mismatch is flagged", () => {
  const badOrder = { ...chickOrder, grandTotal: { unitAmount: 7000 } };
  const csv = buildVerificationCsv([{ order: badOrder, receipt: groupReceipt }]);
  assert.ok(csv.includes("MISMATCH (splits 69.54 vs grand total 70.00)"), csv);
});

test("verification CSV: card-filter-excluded orders get labeled rows", () => {
  const excludedOrder = {
    orderUuid: "9a1de644-815e-46d1-bb8f-aa1837f8a88b",
    submittedAt: "2026-08-05T22:05:22.649Z",
    store: { name: "Example Tea" },
    grandTotal: { unitAmount: 3120 },
    paymentCard: { id: "1000000002", last4: "4242", type: "MasterCard" },
  };
  const csv = buildVerificationCsv([], [excludedOrder]);
  const lines = csv.trim().split("\n");
  assert.equal(lines.length, 2);
  assert.ok(lines[1].startsWith("9a1de644-815e-46d1-bb8f-aa1837f8a88b,2026-08-05,Example Tea,MasterCard...4242,"), lines[1]);
  assert.ok(lines[1].endsWith("31.20,excluded (not paid with your card)"), lines[1]);
});

test("verification CSV: fields with commas/quotes are escaped", () => {
  const receipt = {
    storeName: "X",
    splitBillLineItems: [
      {
        consumerId: "1",
        lineItems: [{ chargeId: "TOTAL", finalMoney: { unitAmount: 100 } }],
      },
    ],
    orders: [
      {
        creator: { id: "1", localizedNames: { formalName: 'Doe, John "JD"' } },
        orderItemLineDetails: [{ itemName: "Mac & Cheese, large" }],
      },
    ],
  };
  const order = {
    orderUuid: "u",
    submittedAt: "2026-01-01T00:00:00.000Z",
    store: { name: "Store" },
    grandTotal: { unitAmount: 100 },
  };
  const csv = buildVerificationCsv([{ order, receipt }]);
  assert.ok(csv.includes('"Doe, John ""JD"""'), csv);
  assert.ok(csv.includes('"Mac & Cheese, large"'), csv);
});

test("verification CSV: missing split yields one ESTIMATED row per participant", () => {
  const receipt = { ...groupReceipt, splitBillLineItems: null };
  const lines = buildVerificationCsv([{ order: chickOrder, receipt }]).trim().split("\n");
  assert.equal(lines.length, 3);
  const sam = lines.find((l) => l.includes("Sam Carter"));
  assert.ok(sam.includes("13.49,,,,,21.11,69.54,69.54,ESTIMATED"), sam);
});

test("verification CSV: a refund explains the gap instead of a MISMATCH", () => {
  const lineItems = [{ chargeId: "REFUND", finalMoney: { unitAmount: 1000 } }];
  const receipt = { ...groupReceipt, lineItems };
  const order = { ...chickOrder, grandTotal: { unitAmount: 5954 } };
  const csv = buildVerificationCsv([{ order, receipt }]);
  assert.ok(csv.includes("69.54,59.54,OK; REFUND 10.00 (not assigned to anyone)"), csv);
  // A gap the refund doesn't account for is still flagged.
  const off = buildVerificationCsv([{ order: { ...order, grandTotal: { unitAmount: 5000 } }, receipt }]);
  assert.ok(off.includes("MISMATCH") && off.includes("REFUND 10.00"), off);
});

test("verification CSV: unread orders are listed, full refunds aren't mismatches", () => {
  const unread = buildVerificationCsv([], [], [chickOrder]);
  assert.ok(unread.includes("Chick-fil-A") && unread.includes("NOT COUNTED (couldn't read receipt)"), unread);
  const receipt = {
    ...groupReceipt,
    lineItems: [{ chargeId: "REFUND", finalMoney: { unitAmount: 6954 } }],
    splitBillLineItems: groupReceipt.splitBillLineItems.map((e) => ({
      ...e,
      lineItems: [{ chargeId: "TOTAL", finalMoney: { unitAmount: 0 } }],
    })),
  };
  const csv = buildVerificationCsv([{ order: chickOrder, receipt }]);
  assert.ok(csv.includes("FULLY REFUNDED 69.54 (nobody owes)") && !csv.includes("MISMATCH"), csv);
});
