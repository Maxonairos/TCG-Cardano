package dev.tracefi.backend.domain;

import java.time.Instant;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.EnumType;
import jakarta.persistence.Enumerated;
import jakarta.persistence.FetchType;
import jakarta.persistence.GeneratedValue;
import jakarta.persistence.GenerationType;
import jakarta.persistence.Id;
import jakarta.persistence.ManyToOne;
import jakarta.persistence.Table;

/** A producer's commercial offer (CU03, CU04). */
@Entity
@Table(name = "offers")
public class Offer {

    @Id
    @GeneratedValue(strategy = GenerationType.IDENTITY)
    private Long id;

    @ManyToOne(optional = false, fetch = FetchType.LAZY)
    private Product product;

    /** The producer publishing it. */
    @ManyToOne(optional = false, fetch = FetchType.LAZY)
    private User producer;

    @Column(nullable = false)
    private long quantity;

    /** Price of one {@link Product#getUnit() unit}, in lovelace. */
    @Column(nullable = false)
    private long priceLovelacePerUnit;

    @Column(nullable = false)
    private Instant deliveryDeadline;

    @Enumerated(EnumType.STRING)
    @Column(nullable = false)
    private OfferStatus status = OfferStatus.OPEN;

    @Column(nullable = false)
    private Instant createdAt = Instant.now();

    protected Offer() {
    }

    public Offer(Product product, User producer, long quantity, long priceLovelacePerUnit, Instant deliveryDeadline) {
        this.product = product;
        this.producer = producer;
        this.quantity = quantity;
        this.priceLovelacePerUnit = priceLovelacePerUnit;
        this.deliveryDeadline = deliveryDeadline;
    }

    public Long getId() {
        return id;
    }

    public Product getProduct() {
        return product;
    }

    public User getProducer() {
        return producer;
    }

    public long getQuantity() {
        return quantity;
    }

    public long getPriceLovelacePerUnit() {
        return priceLovelacePerUnit;
    }

    public Instant getDeliveryDeadline() {
        return deliveryDeadline;
    }

    public OfferStatus getStatus() {
        return status;
    }

    public void setStatus(OfferStatus status) {
        this.status = status;
    }

    public Instant getCreatedAt() {
        return createdAt;
    }

    /** Total amount of the operation, in lovelace. */
    public long totalLovelace() {
        return Math.multiplyExact(quantity, priceLovelacePerUnit);
    }
}
