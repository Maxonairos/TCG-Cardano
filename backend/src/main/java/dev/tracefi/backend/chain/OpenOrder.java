package dev.tracefi.backend.chain;

import java.util.Map;

/** Everything the chain needs to open one order (CU06). */
public record OpenOrder(
        String orderId,
        String seller,
        long amountLovelace,
        long deadlineMillis,
        Map<String, Object> options) {

    public static OpenOrder of(String orderId, String seller, long amountLovelace, long deadlineMillis) {
        return new OpenOrder(orderId, seller, amountLovelace, deadlineMillis, Map.of());
    }
}
