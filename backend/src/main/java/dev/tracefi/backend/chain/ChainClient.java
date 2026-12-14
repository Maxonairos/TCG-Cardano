package dev.tracefi.backend.chain;

/**
 * The transaction half of the protocol, as this backend needs it.
 *
 * <p>Implemented by {@link HttpChainClient}, which calls the off-chain
 * TypeScript service. Kept as an interface so the business rules can be tested
 * (and later re-pointed at another transaction layer) without a chain.
 */
public interface ChainClient {

    /** Provider, network, escrow address and the signing wallet, or an error. */
    ChainHealth health();

    /** Mint the order NFT and lock {@code amountLovelace} at the escrow script. */
    OpenedOrder openOrder(OpenOrder command);

    /** Pay the seller, entirely before the deadline. Returns the tx hash. */
    String release(String unit);

    /** Return the funds to the buyer, entirely after the deadline. */
    String refund(String unit);

    /** The arbiter pays the seller ({@code toSeller}) or the buyer. */
    String resolve(String unit, boolean toSeller);

    /** The live on-chain view of an order (CU07: locked funds). */
    ChainOrder order(String unit);
}
