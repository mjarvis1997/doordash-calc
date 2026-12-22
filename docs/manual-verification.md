# Manual verification checklist

> **Anonymized example.** The names, card numbers, order IDs and amounts below are
> placeholders showing the *shape* of a good check. Substitute orders, participants and
> card last-4 from your own DoorDash history (the verification CSV makes this easy).

Run these in Chrome after **Load unpacked** (see README). Ground-truth values are cross-checked
against [`api-notes.md`](api-notes.md). Requires being logged in at doordash.com as the account whose
history contains these orders.

- [ ] **Loads cleanly.** Load unpacked; open the popup. On `chrome://extensions`, click the
      extension's **service worker / inspect** and confirm the popup opens with no console
      errors.
> **Card filter note:** items below assume the "Paid with card ending in" field is **blank**
> unless stated. The Chick-fil-A ground-truth order `23b8c1e9…` was paid with the friend's
> MasterCard ...4242, so it disappears when filtering for Visa ...0000 — that's correct.

- [ ] **Single participant, single day.** Logged in, card filter blank, range `2026-08-21` ..
      `2026-08-21`, name `sam` → exactly **one** row (Chick-fil-A) with total **$17.26**.
- [ ] **Different participant.** Range `2026-08-20` .. `2026-08-20`, name `jordan` → one
      **Chipotle** row, total **$30.77**.
- [ ] **Multi-order range for the owner.** Card filter blank, range `2026-08-19` ..
      `2026-08-22`, name `alex` → includes a Chick-fil-A row **$52.28** and a Chipotle row
      **$16.36** (plus any other group orders in range where Alex appears).
- [ ] **Card filter keeps own-card orders.** Card filter `0000`, range `2026-08-19` ..
      `2026-08-22`, name `alex` → Chipotle **$16.36** and Chick-fil-A (order `c241330b…`)
      **$31.44**; the friend-paid Chick-fil-A `23b8c1e9…` ($52.28) is listed under **skipped**
      as "paid with a different card (MasterCard ...4242)", not in totals.
- [ ] **Card filter excludes friend-paid order.** Card filter `0000`, range `2026-08-05` ..
      `2026-08-05`, any name → the Example Tea order `9a1de644…` appears under **skipped** as
      paid with MasterCard ...4242 (this is the known friend-paid example), zero rows.
- [ ] **CSV shows exclusions.** After a card-filtered run, the verification CSV has a
      `payment_card` column, and excluded orders appear as rows with check
      `excluded (not paid with your card)`.
- [ ] **Solo group order is skipped.** A range covering `2026-07-14` (solo group order
      `bdd640fb-0667-4ad1-9c80-317fa3b1799d`) → that order appears under **skipped** as a solo
      group order ("nothing to split"), **not** in the totals.
- [ ] **Missing split is estimated.** A range covering group orders more than ~3 months old →
      those rows are marked `~`, and the CSV marks them `ESTIMATED`. With **divide fees by** set
      to `3`, each share is the person's items + a third of (order total - all items). With it
      blank, fees are divided by the number of people in the order.
- [ ] **Partial refund.** A range covering an order with a partial refund → the share is
      unchanged, a note gives the refund amount, and the CSV check reads
      `OK; REFUND ... (not assigned to anyone)`.
- [ ] **Cancelled order.** A cancelled group order shows **$0.00** with a note that nobody owes
      anything, and the CSV has no `MISMATCH` for it.
- [ ] **Unreadable receipts.** In DevTools on the doordash.com tab, block requests matching
      `getConsumerOrderReceipt` (Network request blocking) and calculate a range not run before →
      every order still appears, marked `≈`, with the reason under the table. Unblock and
      calculate again → the `≈` marks are gone.
- [ ] **Repeat runs agree.** Calculate the same range twice → same rows and total.
- [ ] **Logged out.** In a signed-out browser profile, run any range → friendly
      "make sure you're logged in" message, no crash.
- [ ] **Name not in any order.** Nonsense name `zzz` over a range that does contain group
      orders → results empty, and the **skipped** section lists
      "participant-not-in-order" entries for those orders.
