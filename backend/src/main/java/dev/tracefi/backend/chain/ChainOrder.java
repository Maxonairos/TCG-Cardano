package dev.tracefi.backend.chain;

/** An order as the chain reports it: the funds that are actually locked. */
public record ChainOrder(
        String unit,
        String orderId,
        String seller,
        String refundTo,
        long amountLovelace,
        long deadlineMillis,
        String txHash,
        int outputIndex) {
}
