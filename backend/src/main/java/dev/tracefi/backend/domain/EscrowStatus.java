package dev.tracefi.backend.domain;

/** State of the funds as the escrow UTxO reflects them. */
public enum EscrowStatus {
    /** ADA + the order NFT are locked at the script. */
    LOCKED,
    /** Paid to the producer. */
    RELEASED,
    /** Returned to the buyer. */
    REFUNDED,
    /** The arbiter resolved the dispute. */
    RESOLVED
}
