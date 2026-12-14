package dev.tracefi.backend.domain;

/** Lifecycle of a published offer. */
public enum OfferStatus {
    /** Visible in the marketplace. */
    OPEN,
    /** A buyer accepted it and an order exists. */
    ACCEPTED,
    CANCELLED
}
