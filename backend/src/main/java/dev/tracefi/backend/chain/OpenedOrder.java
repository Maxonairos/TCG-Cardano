package dev.tracefi.backend.chain;

/** The result of opening an order: its NFT unit and the create transaction. */
public record OpenedOrder(
        String unit,
        String policyId,
        String escrowAddress,
        String txHash,
        String orderId) {
}
