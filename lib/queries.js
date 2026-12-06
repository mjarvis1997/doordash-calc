// GraphQL query strings + payload builders (pure). See research/api-notes.md.

// Operation: getConsumerOrdersWithDetails — order history list, newest first.
export const LIST_QUERY = `query getConsumerOrdersWithDetails($offset: Int!, $limit: Int!, $includeCancelled: Boolean) {
  getConsumerOrdersWithDetails(offset: $offset, limit: $limit, includeCancelled: $includeCancelled) {
    orderUuid
    submittedAt
    isGroup
    store { name }
    grandTotal { unitAmount displayString }
    paymentCard { id last4 type }
  }
}`;

// Operation: getConsumerOrderReceipt — receipt with per-person split.
export const RECEIPT_QUERY = `query getConsumerOrderReceipt($orderCartId: ID!) {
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
}`;

// Pure: assemble a GraphQL request body. Pinned by tests.
export function buildPayload(operationName, variables, query) {
  return { operationName, variables, query };
}
