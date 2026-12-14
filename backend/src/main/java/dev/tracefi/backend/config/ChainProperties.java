package dev.tracefi.backend.config;

import org.springframework.boot.context.properties.ConfigurationProperties;

/**
 * How to reach the off-chain chain service (`off-chain/`, `npm run serve`).
 *
 * <p>The backend has no Cardano keys and no transaction builder: it delegates
 * every chain action to that service, which owns the blueprint, the providers
 * and the signing wallet. When the service is unreachable the API still works
 * for the commercial data and reports the chain as not configured.
 */
@ConfigurationProperties(prefix = "tracefi.chain")
public record ChainProperties(String baseUrl, String token, int timeoutSeconds) {

    public ChainProperties {
        if (baseUrl == null || baseUrl.isBlank()) {
            baseUrl = "http://localhost:4000";
        }
        if (token == null) {
            token = "";
        }
        if (timeoutSeconds <= 0) {
            timeoutSeconds = 120;
        }
        baseUrl = baseUrl.replaceAll("/+$", "");
    }
}
