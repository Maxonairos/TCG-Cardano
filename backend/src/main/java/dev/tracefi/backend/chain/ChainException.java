package dev.tracefi.backend.chain;

/**
 * The chain service refused the operation, or could not be reached.
 *
 * <p>{@code status} is the HTTP status to surface: 502 for an unreachable or
 * failing service, 404 when the order is no longer on chain, 409 when the
 * validator rejected the transaction.
 */
public class ChainException extends RuntimeException {

    private final int status;

    public ChainException(int status, String message) {
        super(message);
        this.status = status;
    }

    public int status() {
        return status;
    }

    public static ChainException unavailable(String message, Throwable cause) {
        ChainException exception = new ChainException(502, message);
        exception.initCause(cause);
        return exception;
    }
}
