package dev.tracefi.backend.domain;

/**
 * Where an operation stands, commercially.
 *
 * <p>Mirrors what the chain says: {@code ESCROWED} and later states only exist
 * because a transaction was submitted and the escrow UTxO reflects it. The
 * database records that; it never causes it.
 */
public enum OrderStatus {
    /** The buyer accepted the offer; the money is not locked yet. */
    CREATED,
    /** The buyer's ADA and the order NFT are locked at the escrow script. */
    ESCROWED,
    /** The producer registered delivery evidence. */
    DELIVERED,
    /** The buyer released the funds to the producer. Final. */
    RELEASED,
    /** The deadline passed without delivery and the buyer was refunded. Final. */
    REFUNDED,
    /** An arbiter was asked to resolve. */
    DISPUTED,
    /** The arbiter resolved the dispute. Final. */
    RESOLVED
}
