package dev.tracefi.backend.chain;

/** Provider/network identity of the chain service. */
public record ChainHealth(
        boolean configured,
        String provider,
        String network,
        String escrowAddress,
        String address,
        String error) {

    public static ChainHealth unavailable(String error) {
        return new ChainHealth(false, null, null, null, null, error);
    }
}
