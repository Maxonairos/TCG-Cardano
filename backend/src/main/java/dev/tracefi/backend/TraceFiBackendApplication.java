package dev.tracefi.backend;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.boot.context.properties.ConfigurationPropertiesScan;

/**
 * TraceFI backend — the business half of the MVP.
 *
 * <p>Spring Boot owns users, companies, products, offers, commercial orders and
 * the operational history. The chain owns the money: every escrow operation is
 * a transaction built and submitted by the off-chain TypeScript service, and
 * this application only records what happened. A database state change never
 * moves funds (see spec/tracefi-escrow.md).
 */
@SpringBootApplication
@ConfigurationPropertiesScan
public class TraceFiBackendApplication {

    public static void main(String[] args) {
        SpringApplication.run(TraceFiBackendApplication.class, args);
    }
}
