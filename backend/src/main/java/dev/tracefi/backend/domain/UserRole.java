package dev.tracefi.backend.domain;

/** What a user does in a commercial operation. */
public enum UserRole {
    /** Publishes offers and delivers the goods. */
    PRODUCER,
    /** Accepts offers and locks the funds. */
    BUYER,
    /** Funds eligible operations (out of MVP scope, present in the model). */
    FINANCIER,
    /** Verifies documents; can be the arbiter of a dispute. */
    AUDITOR,
    ADMIN
}
