// GraphQL query strings + payload builders (pure). See docs/api-notes.md.

// Item options can carry prices of their own, and nest.
const extras = (depth) =>
  `orderItemExtras { orderItemExtraOptions { price quantity ${depth > 1 ? extras(depth - 1) : ""} } }`;

// Operation: getConsumerOrdersWithDetails — order history list, newest first.
// `orders` (who ordered what, at what price) lets a share be estimated even when
// the order's receipt can't be read.
export const LIST_QUERY = `query getConsumerOrdersWithDetails($offset: Int!, $limit: Int!, $includeCancelled: Boolean) {
  getConsumerOrdersWithDetails(offset: $offset, limit: $limit, includeCancelled: $includeCancelled) {
    orderUuid
    submittedAt
    isGroup
    cancelledAt
    store { name }
    grandTotal { unitAmount displayString }
    paymentCard { id last4 type }
    orders {
      creator { id firstName lastName }
      items { name quantity originalItemPrice ${extras(3)} }
    }
  }
}`;

// Operation: getConsumerOrderReceipt — receipt with per-person split.
export const RECEIPT_QUERY = `query getConsumerOrderReceipt($orderCartId: ID!) {
  getConsumerOrderReceipt(orderCartId: $orderCartId) {
    storeName
    lineItems { label chargeId finalMoney { unitAmount displayString } }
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
}`;

// Pure: assemble a GraphQL request body. Pinned by tests.
export function buildPayload(operationName, variables, query) {
  return { operationName, variables, query };
}
