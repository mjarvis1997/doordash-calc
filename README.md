# DoorDash Group Order Calculator

A Chrome extension (Manifest V3, vanilla JS, **zero dependencies, zero build step**) that,
given a date range and a participant's name, finds all of your DoorDash **group orders** in
that range and sums what that person owes — using DoorDash's own per-person split
(`splitBillLineItems`), which already allocates delivery/service fees, tax, and tip.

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
   API as card `0000`, regardless of the digits the mobile app shows.
4. Click **Calculate**. The extension reads your order history in a doordash.com tab
   (opening one in the background if none is open), fetches each group-order receipt, and
   shows one row per order plus the total that participant owes.
5. Click **Copy summary** to put a plain-text summary on your clipboard.
6. Click **Download verification CSV** to save a spot-check file: one row per participant
   per group order in the range (all participants, not just the one you searched), with
   DoorDash's own per-person subtotal/fees/tax/tip/total, the items each person ordered,
   and a `check` column that verifies the participant shares sum exactly to the order's
   grand total (`OK` / `MISMATCH`). Compare a few rows against the split receipts on
   [doordash.com/orders](https://www.doordash.com/orders) to confirm scraped values.

## How it works

DoorDash's own web app talks to a private GraphQL API; this extension calls the same two
read-only operations (`getConsumerOrdersWithDetails` for the order list,
`getConsumerOrderReceipt` for each receipt) from within a logged-in doordash.com tab, using
your existing session cookies. Each receipt's `splitBillLineItems` already allocates every
fee, tax, and tip per participant, so the extension just sums each person's `TOTAL` — no math
guesswork. **It only reads:** it never posts, notifies your group, or modifies any order (the
website's "View as split receipt" toggle shows a "notify your group?" modal; an API read never
touches that).

## Troubleshooting

- **"Make sure you're logged in"** — the order-list request came back with no data. Open
  doordash.com, sign in, and try again.
- **Some orders "couldn't be read and were left out"** — a receipt request failed (transient
  network/API hiccup). Re-run the range; sequential requests are polite (~150 ms apart) to
  avoid throttling.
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
