package dev.tracefi.backend.chain;

import java.io.IOException;
import java.net.URI;
import java.net.http.HttpClient;
import java.net.http.HttpRequest;
import java.net.http.HttpResponse;
import java.time.Duration;
import java.util.LinkedHashMap;
import java.util.Map;

import org.springframework.stereotype.Component;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;

import dev.tracefi.backend.config.ChainProperties;

/**
 * Talks to the off-chain TypeScript service (`off-chain/src/api.ts`).
 *
 * <p>That service owns the blueprint, the providers and the signing wallet; this
 * class is a thin, honest HTTP client. Every non-2xx answer is turned into a
 * {@link ChainException} carrying the service's own message, so a validator
 * rejection ("the ledger refused the transaction…") reaches the caller instead
 * of being swallowed.
 */
@Component
public class HttpChainClient implements ChainClient {

    private final HttpClient http;
    private final ObjectMapper json;
    private final ChainProperties properties;

    public HttpChainClient(ObjectMapper json, ChainProperties properties) {
        this.json = json;
        this.properties = properties;
        this.http = HttpClient.newBuilder()
                .connectTimeout(Duration.ofSeconds(10))
                .build();
    }

    @Override
    public ChainHealth health() {
        try {
            JsonNode body = send("GET", "/health", null);
            return new ChainHealth(
                    true,
                    text(body, "provider"),
                    text(body, "network"),
                    text(body, "escrowAddress"),
                    text(body, "address"),
                    null);
        } catch (ChainException e) {
            return ChainHealth.unavailable(e.getMessage());
        }
    }

    @Override
    public OpenedOrder openOrder(OpenOrder command) {
        Map<String, Object> payload = new LinkedHashMap<>();
        payload.put("orderId", command.orderId());
        payload.put("seller", command.seller());
        payload.put("amountLovelace", String.valueOf(command.amountLovelace()));
        payload.put("deadlineMillis", String.valueOf(command.deadlineMillis()));
        payload.putAll(command.options());

        JsonNode body = send("POST", "/orders", payload);
        return new OpenedOrder(
                text(body, "unit"),
                text(body, "policyId"),
                text(body, "escrowAddress"),
                text(body, "txHash"),
                text(body, "orderId"));
    }

    @Override
    public String release(String unit) {
        return send("POST", "/orders/" + unit + "/release", Map.of()).path("txHash").asText();
    }

    @Override
    public String refund(String unit) {
        return send("POST", "/orders/" + unit + "/refund", Map.of()).path("txHash").asText();
    }

    @Override
    public String resolve(String unit, boolean toSeller) {
        return send("POST", "/orders/" + unit + "/resolve", Map.of("toSeller", toSeller))
                .path("txHash").asText();
    }

    @Override
    public ChainOrder order(String unit) {
        JsonNode body = send("GET", "/orders/" + unit, null);
        JsonNode escrow = body.path("escrow");
        return new ChainOrder(
                text(body, "unit"),
                text(body, "orderId"),
                text(body, "seller"),
                text(body, "refundTo"),
                parseLong(body.path("amountLovelace")),
                parseLong(body.path("deadlineMillis")),
                text(escrow, "txHash"),
                (int) parseLong(escrow.path("outputIndex")));
    }

    private JsonNode send(String method, String path, Object payload) {
        URI uri = URI.create(properties.baseUrl() + path);
        HttpRequest.Builder request = HttpRequest.newBuilder(uri)
                .timeout(Duration.ofSeconds(properties.timeoutSeconds()))
                .header("Accept", "application/json");
        if (!properties.token().isBlank()) {
            request.header("X-Chain-Token", properties.token());
        }
        if (payload == null) {
            request.method(method, HttpRequest.BodyPublishers.noBody());
        } else {
            try {
                request.header("Content-Type", "application/json")
                        .method(method, HttpRequest.BodyPublishers.ofString(json.writeValueAsString(payload)));
            } catch (IOException e) {
                throw ChainException.unavailable("Cannot serialise the chain request: " + e.getMessage(), e);
            }
        }

        HttpResponse<String> response;
        try {
            response = http.send(request.build(), HttpResponse.BodyHandlers.ofString());
        } catch (IOException | InterruptedException | RuntimeException e) {
            if (e instanceof InterruptedException) {
                Thread.currentThread().interrupt();
            }
            throw ChainException.unavailable(
                    "The chain service at " + properties.baseUrl() + " is unavailable: " + e.getMessage(), e);
        }

        JsonNode body = parse(response.body());
        if (response.statusCode() >= 400) {
            String message = body == null ? "" : body.path("error").asText("");
            if (message.isBlank()) {
                message = "The chain service answered HTTP " + response.statusCode() + ".";
            }
            int status = response.statusCode() == 404 ? 404
                    : response.statusCode() == 409 ? 409
                    : response.statusCode() >= 400 && response.statusCode() < 500 ? 400
                    : 502;
            throw new ChainException(status, message);
        }
        return body == null ? json.createObjectNode() : body;
    }

    private JsonNode parse(String body) {
        if (body == null || body.isBlank()) {
            return null;
        }
        try {
            return json.readTree(body);
        } catch (IOException e) {
            throw new ChainException(502, "The chain service returned a non-JSON answer.");
        }
    }

    private static String text(JsonNode node, String field) {
        JsonNode value = node == null ? null : node.get(field);
        return value == null || value.isNull() ? null : value.asText();
    }

    private static long parseLong(JsonNode node) {
        if (node == null || node.isMissingNode() || node.isNull()) {
            return 0;
        }
        if (node.isNumber()) {
            return node.asLong();
        }
        String text = node.asText("").trim();
        return text.isEmpty() ? 0 : Long.parseLong(text);
    }
}
