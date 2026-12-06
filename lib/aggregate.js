// Pure aggregation/matching + cents math. No Chrome/DOM/fetch — unit-testable.
// All money is integer cents until centsToDisplay formats it.

/** Format integer cents as e.g. 1726 -> "$17.26", 123456 -> "$1,234.56". */
export function centsToDisplay(cents) {
  const n = Math.trunc(cents);
  const neg = n < 0;
  const abs = Math.abs(n);
  const dollars = Math.floor(abs / 100);
  const rem = abs % 100;
  const dollarsStr = dollars.toLocaleString("en-US");
  return `${neg ? "-" : ""}$${dollarsStr}.${String(rem).padStart(2, "0")}`;
}

function creatorNames(creator) {
  const ln = (creator && creator.localizedNames) || {};
  return [ln.formalName, ln.informalName, ln.formalNameAbbreviated].filter(
    (s) => typeof s === "string" && s.length > 0
  );
}

/**
 * Case-insensitive, trimmed substring match of nameQuery against each
 * participant creator's formal/informal/abbreviated names.
 * Returns { consumerId, formalName } | null, or { ambiguous, matches } when
 * more than one distinct participant matches.
 */
export function matchParticipant(receipt, nameQuery) {
  const q = String(nameQuery == null ? "" : nameQuery)
    .trim()
    .toLowerCase();
  if (!q) return null;

  const orders = (receipt && receipt.orders) || [];
  const matches = [];
  const seen = new Set();
  for (const o of orders) {
    const creator = o && o.creator;
    if (!creator) continue;
    const id = creator.id;
    if (seen.has(id)) continue;
    const names = creatorNames(creator);
    const hit = names.some((name) => name.toLowerCase().includes(q));
    if (hit) {
      seen.add(id);
      matches.push({
        consumerId: id,
        formalName: (creator.localizedNames && creator.localizedNames.formalName) || "",
      });
    }
  }

  if (matches.length === 0) return null;
  if (matches.length > 1) {
    return { ambiguous: true, matches: matches.map((m) => m.formalName) };
  }
  return { consumerId: matches[0].consumerId, formalName: matches[0].formalName };
}

/**
 * The participant's all-in share: finalMoney.unitAmount of their TOTAL line in
 * splitBillLineItems. Returns null if the participant or TOTAL line is absent.
 */
export function participantTotalCents(receipt, consumerId) {
  const split = (receipt && receipt.splitBillLineItems) || [];
  const entry = split.find((e) => e && e.consumerId === consumerId);
  if (!entry) return null;
  const line = (entry.lineItems || []).find((li) => li && li.chargeId === "TOTAL");
  if (!line || !line.finalMoney) return null;
  return line.finalMoney.unitAmount;
}

/**
 * Turn collector results [{ order, receipt }] into a report for one participant.
 * Rows are newest-first by order.submittedAt.
 */
export function buildReport(results, nameQuery) {
  const rows = [];
  const skipped = [];
  const ambiguous = [];

  for (const { order, receipt } of results || []) {
    const orderUuid = order && order.orderUuid;
    const dateIso = order && order.submittedAt;
    const store = (order && order.store && order.store.name) || (receipt && receipt.storeName) || "";

    const split = receipt && receipt.splitBillLineItems;
    if (!split || split.length === 0) {
      skipped.push({ orderUuid, dateIso, store, reason: "no-split-data" });
      continue;
    }

    const match = matchParticipant(receipt, nameQuery);
    if (match && match.ambiguous) {
      ambiguous.push({ orderUuid, matches: match.matches });
      continue;
    }
    if (!match) {
      skipped.push({ orderUuid, dateIso, store, reason: "participant-not-in-order" });
      continue;
    }

    const totalCents = participantTotalCents(receipt, match.consumerId);
    if (totalCents == null) {
      skipped.push({ orderUuid, dateIso, store, reason: "participant-not-in-order" });
      continue;
    }

    rows.push({
      orderUuid,
      dateIso,
      store,
      participantName: match.formalName,
      totalCents,
      display: centsToDisplay(totalCents),
    });
  }

  rows.sort((a, b) => (a.dateIso < b.dateIso ? 1 : a.dateIso > b.dateIso ? -1 : 0));
  const totalCents = rows.reduce((sum, r) => sum + r.totalCents, 0);

  return { rows, totalCents, skipped, ambiguous };
}

// --- Verification CSV --------------------------------------------------------
// One row per participant per collected order, with DoorDash's own per-person
// line items (subtotal/fees/tax/tip/total) and an integrity check: participant
// TOTALs must sum exactly to the order grandTotal (verified property, see
// research/api-notes.md). Spot-check rows against receipts on doordash.com/orders.

function csvEscape(value) {
  const s = value == null ? "" : String(value);
  return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

function centsToDollars(cents) {
  return cents == null ? "" : (cents / 100).toFixed(2);
}

function chargeCents(entry, chargeId) {
  const line = ((entry && entry.lineItems) || []).find(
    (li) => li && li.chargeId === chargeId
  );
  return line && line.finalMoney ? line.finalMoney.unitAmount : null;
}

function cardLabel(order) {
  const c = order && order.paymentCard;
  return c ? (c.type || "?") + "..." + (c.last4 || "????") : "";
}

/**
 * Build a CSV over collector results [{ order, receipt }] for manual spot checks.
 * `excluded` (optional): raw list orders filtered out by the card-last4 payer
 * filter — included as rows so the exclusion itself can be spot-checked.
 */
export function buildVerificationCsv(results, excluded) {
  const header = [
    "order_uuid",
    "date",
    "store",
    "payment_card",
    "participant",
    "items",
    "subtotal",
    "delivery_fee",
    "service_fee",
    "tax",
    "tip",
    "participant_total",
    "sum_of_participant_totals",
    "order_grand_total",
    "check",
  ];
  const lines = [header.join(",")];

  for (const { order, receipt } of results || []) {
    const orderUuid = (order && order.orderUuid) || "";
    const date = order && typeof order.submittedAt === "string" ? order.submittedAt.slice(0, 10) : "";
    const store =
      (order && order.store && order.store.name) || (receipt && receipt.storeName) || "";
    const grandCents =
      order && order.grandTotal ? order.grandTotal.unitAmount : null;

    // participant name + items keyed by consumerId, from receipt.orders
    const byConsumer = new Map();
    for (const o of (receipt && receipt.orders) || []) {
      if (!o || !o.creator) continue;
      byConsumer.set(o.creator.id, {
        name: (o.creator.localizedNames && o.creator.localizedNames.formalName) || o.creator.id,
        items: (o.orderItemLineDetails || [])
          .map((it) => it && it.itemName)
          .filter(Boolean)
          .join(" | "),
      });
    }

    const split = (receipt && receipt.splitBillLineItems) || [];
    if (!split.length) {
      lines.push(
        [orderUuid, date, store, cardLabel(order), "", "", "", "", "", "", "", "", "", centsToDollars(grandCents), "no-split-data (solo group order)"]
          .map(csvEscape)
          .join(",")
      );
      continue;
    }

    const splitSumCents = split.reduce((sum, e) => {
      const t = chargeCents(e, "TOTAL");
      return t == null ? sum : sum + t;
    }, 0);
    const check =
      grandCents == null
        ? "no-grand-total"
        : splitSumCents === grandCents
          ? "OK"
          : "MISMATCH (splits " + centsToDollars(splitSumCents) + " vs grand total " + centsToDollars(grandCents) + ")";

    for (const entry of split) {
      const who = byConsumer.get(entry.consumerId) || { name: entry.consumerId, items: "" };
      lines.push(
        [
          orderUuid,
          date,
          store,
          cardLabel(order),
          who.name,
          who.items,
          centsToDollars(chargeCents(entry, "SUBTOTAL")),
          centsToDollars(chargeCents(entry, "DELIVERY_FEE")),
          centsToDollars(chargeCents(entry, "SERVICE_FEE")),
          centsToDollars(chargeCents(entry, "TAX")),
          centsToDollars(chargeCents(entry, "TIP")),
          centsToDollars(chargeCents(entry, "TOTAL")),
          centsToDollars(splitSumCents),
          centsToDollars(grandCents),
          check,
        ]
          .map(csvEscape)
          .join(",")
      );
    }
  }

  for (const order of excluded || []) {
    const date =
      order && typeof order.submittedAt === "string" ? order.submittedAt.slice(0, 10) : "";
    lines.push(
      [
        (order && order.orderUuid) || "",
        date,
        (order && order.store && order.store.name) || "",
        cardLabel(order) || "no card",
        "", "", "", "", "", "", "", "",
        centsToDollars(order && order.grandTotal ? order.grandTotal.unitAmount : null),
        "excluded (not paid with your card)",
      ]
        .map(csvEscape)
        .join(",")
    );
  }

  return lines.join("\n") + "\n";
}
