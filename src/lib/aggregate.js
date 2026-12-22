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
 * Refund on the order in cents (0 if none). DoorDash reports it only at order
 * level (chargeId REFUND, positive unitAmount): grandTotal is already net of it,
 * the per-person split is not, and nothing says whose item it was for.
 */
export function refundCents(receipt) {
  return ((receipt && receipt.lineItems) || [])
    .filter((li) => li && li.chargeId === "REFUND" && li.finalMoney)
    .reduce((sum, li) => sum + Math.abs(li.finalMoney.unitAmount || 0), 0);
}

// Sum of the order-level charges, net of promotions but before any refund.
function chargesCents(receipt) {
  return ((receipt && receipt.lineItems) || []).reduce((sum, li) => {
    if (!li || !li.finalMoney || li.chargeId === "TOTAL" || li.chargeId === "REFUND") return sum;
    const cents = Math.abs(li.finalMoney.unitAmount || 0);
    return li.chargeId === "PROMOTION_DISCOUNT" ? sum - cents : sum + cents;
  }, 0);
}

/**
 * True when the whole order was refunded (e.g. cancelled), so nobody owes
 * anything. DoorDash zeroes every split but leaves grandTotal at full price.
 */
export function isFullyRefunded(receipt) {
  if (receipt && receipt.cancelled) return true; // see receiptFromListOrder
  const refund = refundCents(receipt);
  if (!refund) return false;
  const split = (receipt && receipt.splitBillLineItems) || [];
  if (split.length) return split.every((e) => !chargeCents(e, "TOTAL"));
  return chargesCents(receipt) <= refund;
}

// Order total to divide when estimating: nothing if fully refunded, otherwise
// the total before the refund. Only adds the refund back when the itemized
// charges confirm that grandTotal had it deducted.
function totalToSplitCents(grand, receipt) {
  if (isFullyRefunded(receipt)) return 0;
  const refund = refundCents(receipt);
  const charges = chargesCents(receipt);
  return refund && charges === grand + refund ? charges : grand;
}

/** Price of a list item in cents: (base + options, which can nest) x quantity. */
function listItemCents(item) {
  const optionsCents = (extras) =>
    (extras || [])
      .flatMap((e) => (e && e.orderItemExtraOptions) || [])
      .reduce(
        (sum, o) => sum + ((o.price || 0) + optionsCents(o.orderItemExtras)) * (o.quantity || 1),
        0
      );
  return ((item.originalItemPrice || 0) + optionsCents(item.orderItemExtras)) * (item.quantity || 1);
}

/**
 * Stand-in for a receipt that couldn't be read, built from the order list entry,
 * so the share can still be estimated. Returns null if the entry has no items.
 */
export function receiptFromListOrder(order) {
  const orders = ((order && order.orders) || []).filter((o) => o && o.creator);
  if (!orders.length) return null;
  return {
    fromList: true,
    cancelled: !!order.cancelledAt,
    storeName: order.store && order.store.name,
    splitBillLineItems: null,
    orders: orders.map((o) => {
      const { id, firstName, lastName } = o.creator;
      return {
        creator: {
          id,
          localizedNames: {
            formalName: [firstName, lastName].filter(Boolean).join(" "),
            informalName: firstName,
          },
        },
        orderItemLineDetails: (o.items || []).map((it) => ({
          itemName: it.name,
          subTotal: { unitAmount: listItemCents(it) },
        })),
      };
    }),
  };
}

/**
 * Fallback for orders without DoorDash's own split: DoorDash stops returning it on
 * older orders, and some receipts can't be read at all. Each person owes
 *   their items + (order total - all items) / feeSplit
 * where "order total - all items" is fees + tax + tip - discounts.
 * feeSplit defaults to the number of people in the order. If it is larger, the
 * remainder is returned as unassignedCents.
 * Returns { shares: Map(consumerId -> { itemsCents, totalCents }), unassignedCents },
 * or { reason } when it can't: "solo-order" or "split-unavailable".
 */
export function estimateShares(order, receipt, feeSplit) {
  const items = new Map();
  let priced = true;
  for (const o of (receipt && receipt.orders) || []) {
    if (!o || !o.creator) continue;
    const id = o.creator.id;
    if (!items.has(id)) items.set(id, 0);
    for (const it of o.orderItemLineDetails || []) {
      const cents = it && it.subTotal && it.subTotal.unitAmount;
      if (Number.isInteger(cents)) items.set(id, items.get(id) + cents);
      else priced = false;
    }
  }
  if (items.size === 1) return { reason: "solo-order" };

  const net = order && order.grandTotal && order.grandTotal.unitAmount;
  const itemsSum = [...items.values()].reduce((a, b) => a + b, 0);
  if (!items.size || !priced || itemsSum <= 0 || !Number.isInteger(net)) {
    return { reason: "split-unavailable" };
  }

  const none = isFullyRefunded(receipt);
  const total = totalToSplitCents(net, receipt);
  const feeShare = (total - itemsSum) / (feeSplit || items.size);
  const shares = new Map(
    [...items].map(([id, itemsCents]) => [
      id,
      { itemsCents, totalCents: none ? 0 : Math.round(itemsCents + feeShare) },
    ])
  );
  const assigned = [...shares.values()].reduce((sum, s) => sum + s.totalCents, 0);
  // Ignore a cent or two of rounding.
  const left = total - assigned;
  return { shares, unassignedCents: Math.abs(left) > items.size ? left : 0 };
}

/**
 * Turn collector results [{ order, receipt }] into a report for one participant.
 * Rows are newest-first by order.submittedAt.
 */
export function buildReport(results, nameQuery, feeSplit) {
  const rows = [];
  const skipped = [];
  const ambiguous = [];

  for (const { order, receipt } of results || []) {
    const orderUuid = order && order.orderUuid;
    const dateIso = order && order.submittedAt;
    const store = (order && order.store && order.store.name) || (receipt && receipt.storeName) || "";

    const split = receipt && receipt.splitBillLineItems;
    const estimated = !split || split.length === 0;
    const estimate = estimated ? estimateShares(order, receipt, feeSplit) : null;
    if (estimate && !estimate.shares) {
      skipped.push({ orderUuid, dateIso, store, reason: estimate.reason });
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

    const totalCents = estimate
      ? estimate.shares.get(match.consumerId).totalCents
      : participantTotalCents(receipt, match.consumerId);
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
      estimated,
      fromList: !!(receipt && receipt.fromList),
      refundCents: refundCents(receipt),
      fullyRefunded: isFullyRefunded(receipt),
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
// docs/api-notes.md). Spot-check rows against receipts on doordash.com/orders.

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

function estimateNote(receipt, unassignedCents) {
  return (
    "ESTIMATED (" + (receipt.fromList ? "receipt unreadable" : "no split from DoorDash") +
    "; items + even share of fees)" +
    (unassignedCents ? "; " + centsToDollars(unassignedCents) + " of fees not assigned" : "")
  );
}

function cardLabel(order) {
  const c = order && order.paymentCard;
  return c ? (c.type || "?") + "..." + (c.last4 || "????") : "";
}

/**
 * Build a CSV over collector results [{ order, receipt }] for manual spot checks.
 * `excluded` (optional): raw list orders filtered out by the card-last4 payer
 * filter — included as rows so the exclusion itself can be spot-checked.
 * `failed` (optional): orders whose receipt couldn't be read.
 */
export function buildVerificationCsv(results, excluded, failed, feeSplit) {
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
    const refund = refundCents(receipt);
    const fullyRefunded = isFullyRefunded(receipt);
    const fullRefundNote =
      (refund ? "FULLY REFUNDED " + centsToDollars(refund) : "CANCELLED") + " (nobody owes)";
    const refundNote = refund && !fullyRefunded
      ? "; REFUND " + centsToDollars(refund) + " (not assigned to anyone)"
      : "";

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
      const { shares, reason, unassignedCents } = estimateShares(order, receipt, feeSplit);
      if (shares) {
        const sharesSum = [...shares.values()].reduce((sum, s) => sum + s.totalCents, 0);
        for (const [id, share] of shares) {
          const who = byConsumer.get(id);
          lines.push(
            [orderUuid, date, store, cardLabel(order), who.name, who.items, centsToDollars(share.itemsCents), "", "", "", "", centsToDollars(share.totalCents), centsToDollars(sharesSum), centsToDollars(grandCents), fullyRefunded ? fullRefundNote : estimateNote(receipt, unassignedCents) + refundNote]
              .map(csvEscape)
              .join(",")
          );
        }
        continue;
      }
      lines.push(
        [orderUuid, date, store, cardLabel(order), "", "", "", "", "", "", "", "", "", centsToDollars(grandCents), reason === "solo-order" ? "no-split-data (one participant)" + refundNote : "no-split-data (NOT COUNTED - check by hand)" + refundNote]
          .map(csvEscape)
          .join(",")
      );
      continue;
    }

    const splitSumCents = split.reduce((sum, e) => {
      const t = chargeCents(e, "TOTAL");
      return t == null ? sum : sum + t;
    }, 0);
    const check = fullyRefunded
      ? fullRefundNote
      : (grandCents == null
        ? "no-grand-total"
        : splitSumCents === grandCents || splitSumCents === grandCents + refund
          ? "OK"
          : "MISMATCH (splits " + centsToDollars(splitSumCents) + " vs grand total " + centsToDollars(grandCents) + ")") + refundNote;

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

  const unread = [
    ...(failed || []).map((order) => [order, "NOT COUNTED (couldn't read receipt)"]),
    ...(excluded || []).map((order) => [order, "excluded (not paid with your card)"]),
  ];
  for (const [order, note] of unread) {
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
        note,
      ]
        .map(csvEscape)
        .join(",")
    );
  }

  return lines.join("\n") + "\n";
}
