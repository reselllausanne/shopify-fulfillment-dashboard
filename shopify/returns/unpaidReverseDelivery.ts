/** Same reverse delivery, for a label the customer franks himself: no tracking (he gets his own at the Post). */
export const REVERSE_DELIVERY_UNPAID_MUTATION = /* GraphQL */ `
mutation CreateReverseDeliveryWithUnpaidLabel(
  $reverseFulfillmentOrderId: ID!
  $labelFileUrl: URL!
  $notifyCustomer: Boolean!
) {
  reverseDeliveryCreateWithShipping(
    reverseFulfillmentOrderId: $reverseFulfillmentOrderId
    labelInput: { fileUrl: $labelFileUrl }
    reverseDeliveryLineItems: []
    notifyCustomer: $notifyCustomer
  ) {
    reverseDelivery {
      id
      deliverable {
        ... on ReverseDeliveryShippingDeliverable {
          label {
            publicFileUrl
          }
        }
      }
    }
    userErrors {
      code
      field
      message
    }
  }
}
`;
