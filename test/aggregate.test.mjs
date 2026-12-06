import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import {
  centsToDisplay,
  matchParticipant,
  participantTotalCents,
  buildReport,
} from "../lib/aggregate.js";

const fixture = (name) =>
  JSON.parse(
    readFileSync(
      fileURLToPath(new URL(`../research/fixtures/${name}`, import.meta.url)),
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

test("buildReport: solo-participant group order lands in skipped (no-split-data)", () => {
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
  assert.equal(report.skipped[0].reason, "no-split-data");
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
