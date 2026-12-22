# DoorDash Group Order Calculator

A Chrome extension (Manifest V3, vanilla JS, **zero dependencies, zero build step**) that,
given a date range and a participant's name, finds all of your DoorDash **group orders** in
that range and sums what that person owes — using DoorDash's own per-person split
(`splitBillLineItems`), which already allocates delivery/service fees, tax, and tip. When
DoorDash has no split for an order, the share is estimated and marked as such.

## Install

1. Open `chrome://extensions`.
2. Turn on **Developer mode** (top-right toggle).
3. Click **Load unpacked** and select the **`src/`** folder of this repository.
4. The "DoorDash Group Order Calculator" icon appears in the toolbar.

## Usage

1. Be **logged in** at [doordash.com](https://www.doordash.com/) in the same browser.
2. Click the extension icon to open the popup.
3. Enter a **participant name** (first name is usually enough, e.g. `sam`) and a
   **start / end date** range. Optionally enter the **last 4 digits of your card**
   (e.g. `0000`) to only count group orders *you* paid for — group orders on your account
   that someone else paid for (or $0 orders covered by credits) are then excluded and
   listed under "skipped". Orders paid with **Apple Pay** are reported by DoorDash's web
   API as card `0000`, regardless of the digits the mobile app shows. **Divide fees by**
   only affects estimated orders (see [How it works](#how-it-works)).
4. Click **Calculate**. The extension reads your order history in a doordash.com tab
   (opening one in the background if none is open), fetches each group-order receipt, and
   shows one row per order plus the total that participant owes.
5. Click **Copy summary** to put a plain-text summary on your clipboard.
6. Click **Download verification CSV** to save a spot-check file: one row per participant
   per group order in the range (all participants, not just the one you searched), with
   DoorDash's own per-person subtotal/fees/tax/tip/total, the items each person ordered,
   and a `check` column that verifies the participant shares sum exactly to the order's
   grand total (`OK` / `MISMATCH`), or flags the order as `ESTIMATED`, refunded, cancelled
   or not counted. Compare a few rows against the split receipts on
   [doordash.com/orders](https://www.doordash.com/orders) to confirm scraped values.

## How it works

DoorDash's own web app talks to a private GraphQL API; this extension calls the same two
read-only operations (`getConsumerOrdersWithDetails` for the order list,
`getConsumerOrderReceipt` for each receipt) from within a logged-in doordash.com tab, using
your existing session cookies. When a receipt has `splitBillLineItems`, it already allocates
every fee, tax, and tip per participant, so the extension just sums each person's `TOTAL`. **It only reads:** it never posts, notifies your group, or modifies any order (the
website's "View as split receipt" toggle shows a "notify your group?" modal; an API read never
touches that).

DoorDash stops returning the per-person split on older orders, and sometimes a receipt can't
be read. In both cases the extension estimates the share as:

    their items + (delivery + service + tax + tip - discounts) / N

`N` is the **divide fees by** field (3 by default; blank means the number of people in the
order). If `N` is larger than the number of people, part of the fees belongs to nobody, and the
CSV says how much. Rows marked `~` had no split; rows marked `≈` had no readable receipt and
use item prices from the order list. Both are `ESTIMATED` in the CSV.

Receipts are saved on your computer (`chrome.storage.local`) after they are read, so later runs
can fall back on them and older receipts aren't requested again. Removing the extension deletes
them.

If an order was refunded, the popup, copied summary and CSV say so. DoorDash doesn't report
whose item a refund was for, so shares are left as they were before the refund. Promotional
discounts are different: DoorDash already includes those in each person's split.

## Troubleshooting

- **"Make sure you're logged in"** — the order-list request came back with no data. Open
  doordash.com, sign in, and try again.
- **`≈` rows** — those receipts failed after several retries, so the shares are estimates. The
  reason is shown under the table. Calculate again later to replace them.
- **"INCOMPLETE"** — some orders couldn't be read or estimated, so the total is partial.
  The missing orders are listed. Wait a minute and click Calculate again.
- **Everything errors / results look wrong** — DoorDash may have changed these undocumented
  endpoints. See the **Risks** section of [`docs/api-notes.md`](docs/api-notes.md) for
  how to re-capture the current query text from DevTools and update `src/lib/queries.js`.

## Development

No build step and no dependencies. Tests use Node's built-in runner (Node 20+):

```
npm test
```

| Path | What |
|---|---|
| `src/` | The extension itself (manifest, popup, `lib/`) — this is what Chrome loads |
| `test/` | Unit tests and anonymized API fixtures |
| `docs/api-notes.md` | Notes on the DoorDash GraphQL operations the extension uses |
| `docs/manual-verification.md` | Checklist for verifying a build in Chrome |

## Notes

Personal-use tool for reconciling your own group orders. It uses **private, undocumented**
DoorDash endpoints and may break without notice. Keep request volume small and sequential.

Not affiliated with or endorsed by DoorDash.

## License

[Apache License 2.0](LICENSE). Copyright 2026 Michael Jarvis.
