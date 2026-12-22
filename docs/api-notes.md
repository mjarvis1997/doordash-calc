# DoorDash internal API notes

> **Anonymized.** Names, consumer IDs, card IDs / last-4s, order UUIDs and some store names
> in this file and in `test/fixtures/` are placeholders, not real account data. Amounts and
> response shapes are as captured.

Captured live on 2026-08-22 from an authenticated doordash.com session (Chrome, logged in as the
account owner, consumerId `100000001`). All findings below were verified empirically
by replaying custom requests from page context — not guessed from docs.

## Endpoint & auth

```
POST https://www.doordash.com/graphql/<operationName>?operation=<operationName>
Content-Type: application/json
```

- **Auth is session cookies only.** From any same-origin context (content script, injected
  function, page console) a plain `fetch(..., { credentials: 'include' })` works.
- **No CSRF token required** (verified: requests succeed with only `content-type` set).
- **The server accepts arbitrary GraphQL query text.** DoorDash's own client sends the full
  query string in the body (not locked persisted-query hashes), and hand-written minimal
  queries return 200 with data. This means we control the exact fields we request.
- Body shape: `{ "operationName": "<op>", "variables": {...}, "query": "<GraphQL text>" }`

## Operation 1: order history list

Operation name: `getConsumerOrdersWithDetails`

Minimal query (verified working):

```graphql
query getConsumerOrdersWithDetails($offset: Int!, $limit: Int!, $includeCancelled: Boolean) {
  getConsumerOrdersWithDetails(offset: $offset, limit: $limit, includeCancelled: $includeCancelled) {
    orderUuid
    submittedAt
    isGroup
    store { name }
    grandTotal { unitAmount displayString }
  }
}
```

The extension also requests `cancelledAt`, `paymentCard` and `orders` (see below and
`src/lib/queries.js`).

Variables: `{ "offset": 0, "limit": 25, "includeCancelled": false }`

- Results are **newest first**. Paginate with `offset`/`limit` (DoorDash's own client uses
  limit 10; limit 25 verified fine).
- `submittedAt` is UTC ISO 8601 (e.g. `"2026-08-21T12:44:18.828Z"`) — lexicographic string
  comparison is safe for date filtering. Stop paginating once a page's oldest entry is older
  than the requested start date, or a page comes back short/empty.
- `isGroup: true` reliably marks group orders (no DOM inspection needed).
- Money everywhere: `unitAmount` = integer **cents**, plus `displayString` like `"$69.54"`.
- `orders` on a list entry has each person's items: `creator { id firstName lastName }` (no
  `localizedNames` here) and `items { name quantity originalItemPrice orderItemExtras }`. An item
  costs (`originalItemPrice` + option prices) x `quantity`, where options nest
  (`orderItemExtras { orderItemExtraOptions { price quantity orderItemExtras } }`). This matched
  the receipt's item totals for every person on 25 of 25 group orders (2026-12-22).
- `cancelledAt` is set on cancelled orders, which are returned even with `includeCancelled: false`.
- Other fields exist on `ConsumerOrderWithDetails` if ever needed: `id`, `deliveryUuid`,
  `createdAt`, `fulfilledAt`, `isPickup`, `creator`, `orders`, `paymentCard`, etc.

## Operation 2: receipt with per-person split

Operation name: `getConsumerOrderReceipt`. Takes the **orderUuid** from the list as `orderCartId`.

Minimal query (verified working):

```graphql
query getConsumerOrderReceipt($orderCartId: ID!) {
  getConsumerOrderReceipt(orderCartId: $orderCartId) {
    storeName
    splitBillLineItems {
      consumerId
      lineItems { label chargeId finalMoney { unitAmount displayString } }
    }
    orders {
      creator {
        id
        localizedNames { formalName informalName formalNameAbbreviated }
      }
      orderItemLineDetails { itemName subTotal { unitAmount displayString } }
    }
  }
}
```

- `splitBillLineItems`: one entry per participant (`consumerId`), each with line items keyed by
  `chargeId`: `SUBTOTAL`, `DELIVERY_FEE`, `SERVICE_FEE`, `TAX`, `TIP`, `TOTAL`.
  **`TOTAL` is the participant's all-in share (fees/tax/tip already allocated by DoorDash).**
- `orders`: one entry per participant; `creator.id` matches `splitBillLineItems[].consumerId`;
  `localizedNames` gives e.g. `{ formalName: "Sam Carter", informalName: "Sam",
  formalNameAbbreviated: "Sam C" }`. Items under `orderItemLineDetails`.
- Full order-level line items also exist under a `lineItems` field (same shape; used for refunds) plus
  `receiptOrders`, `paymentChargeDetailsList` etc. — not needed.
- The split data is returned unconditionally; the web UI's "View as split receipt" toggle is
  display-only. **Reading via API triggers no notifications** (the UI toggle pops a
  "notify your group?" modal — an API client never touches that).

## Edge cases (observed in real history)

- **Solo-participant group orders**: group carts where only the host added items.
  `splitBillLineItems` comes back null/empty (treat both as absent) and `orders` has a single
  creator. 2 of 58 group orders in history are like this
  (`bdd640fb-0667-4ad1-9c80-317fa3b1799d` 2026-07-14, `bd9c66b3-ad3c-4d6d-9a3d-1fa7bc8960a9`
  2026-06-30). Orders with a single creator are skipped — nothing to split.
- **Splits disappear on older orders** (observed 2026-12-22): `splitBillLineItems` was empty for
  all 10 group orders from 2026-09-11 and earlier, and present from 2026-10-03 on. This includes
  the 2026-08-21 Chick-fil-A order whose split was captured on 2026-08-22. An empty split
  therefore does not imply a solo order; see `estimateShares` in `src/lib/aggregate.js`.
- DashPass discounts show as `finalMoney` 0 with non-zero `originalMoney` (e.g. Delivery Fee
  `$0.00`, was `$1.50`) — always use `finalMoney`.
- Participant split totals sum exactly to the order `grandTotal` (verified to the cent),
  except after a refund or cancellation.
- **Refunds vs. discounts** (verified 2026-12-22): both have a positive `unitAmount` in
  `lineItems`. `PROMOTION_DISCOUNT` is also allocated in each person's split. `REFUND` is
  order-level only: `grandTotal` is net of it, the splits are not, and neither these fields
  nor the order page identifies the item or person.

## Payment card (payer identification) — captured 2026-08-22

The order list entries expose which card was charged — this is how we tell "orders Alex
paid for" apart from "group orders on Alex's account that a friend paid for":

```graphql
paymentCard { id last4 type }
```

- Type is `ConsumerOrderPaymentCard`. Introspection is disabled on the endpoint; fields were
  probed one by one — **only `id`, `last4`, `type` exist** (tried and rejected: `lastFour`,
  `brand`, `cardType`, `network`, `expMonth`, `label`, `displayString`, `kind`).
- Alex's card: **Visa `...0000`** (`id: "-1000000001"`). Friend's card on the account:
  **MasterCard `...4242`** (`id: "1000000002"`).
- Tally over all 82 group orders in history: 72 Visa...0000, 9 MasterCard...4242, and 1 with
  `paymentCard: null` — order `17fc695a-07a0-4a6e-8822-e8f36c031199` (2026-08-07, Chick-fil-A,
  grandTotal **$0.00**, fully covered by credits/refund). Treat null card as "not my card".
- Confirmed against user-provided examples: `972a8469…` (Chipotle, Alex paid) → Visa...0000;
  `9a1de644…` (Example Tea, friend paid) → MasterCard...4242.
- **Ground-truth caveat:** the original ground-truth order `23b8c1e9…` (Chick-fil-A,
  Sam $17.26 / Alex $52.28) was paid with the **MasterCard ...4242** — it is EXCLUDED
  when filtering for Visa...0000. Filtered ground truth for 2026-08-19..2026-08-22, card 0000:
  Chipotle `972a8469…` Alex **$16.36**, and Chick-fil-A `c241330b-01a9-471f-9e8a-774bcf36d58b`
  (Visa...0000) Alex **$31.44**. Verified live by running the collector with
  `cardLast4: "0000"` from page context.
- `test/fixtures/orders-list.json` now includes `paymentCard` values (anonymized).

## Scale & rate limits

- History scanned: 150 orders back to 2026-06-10; 58 group orders.
- 150 list rows + 58 receipt fetches, sequential from page context, all succeeded — no
  throttling observed (2026-08-22). On 2026-12-22, 8-10 of 25 receipts failed per run in one
  browser while all succeeded in another; cause not identified. The collector slows down after
  a failure and retries failed receipts in later passes. Still, be polite: sequential with
  ~150 ms delay.

## Verified ground truth (for end-to-end testing)

| orderUuid | date (local) | store | participant | expected share |
|---|---|---|---|---|
| `23b8c1e9-3924-46de-beb1-3b9046685257` | 2026-08-21 | Chick-fil-A | Alex Rivera | $52.28 (5228¢) |
| `23b8c1e9-3924-46de-beb1-3b9046685257` | 2026-08-21 | Chick-fil-A | Sam Carter | $17.26 (1726¢) |
| `972a8469-1641-4f82-8b9d-2434e465e150` | 2026-08-20 | Chipotle Mexican Grill | Jordan Lee | $30.77 (3077¢) |
| `972a8469-1641-4f82-8b9d-2434e465e150` | 2026-08-20 | Chipotle Mexican Grill | Alex Rivera | $16.36 (1636¢) |

Order grand totals: Chick-fil-A $69.54, Chipotle $47.13.
Known participants across history: Alex Rivera (owner), Sam Carter, Jordan Lee.

Chick-fil-A order per-person line detail (Sam): Subtotal $13.49 + Delivery $0.00 + Service
$0.68 + Tax $1.05 + Tip $2.04 = **$17.26**.

## Fixtures

- `test/fixtures/orders-list.json` — captured response page, anonymized (limit 10 → first 5 entries kept),
  contains 1 group order among solo orders.
- `test/fixtures/receipt-group.json` — captured receipt (anonymized) for the Chick-fil-A group order above.
- `test/fixtures/receipt-solo-group.json` — solo-participant group order receipt (reconstructed
  to match observed shape: empty `splitBillLineItems`).

## Risks

- These are private, undocumented endpoints; DoorDash may change them at any time. If a query
  starts erroring, re-capture by watching a `graphql/` request on doordash.com/orders in
  DevTools (the full query text is visible in the request body).
- Personal-use automation of one's own data; low practical risk but technically against
  DoorDash ToS. Keep request volume small and sequential.
