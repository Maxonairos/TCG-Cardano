package dev.tracefi.backend.domain;

import java.time.Instant;

import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.FetchType;
import jakarta.persistence.GeneratedValue;
import jakarta.persistence.GenerationType;
import jakarta.persistence.Id;
import jakarta.persistence.ManyToOne;
import jakarta.persistence.Table;

/** Evidence that the producer delivered (CU08). */
@Entity
@Table(name = "deliveries")
public class Delivery {

    @Id
    @GeneratedValue(strategy = GenerationType.IDENTITY)
    private Long id;

    @ManyToOne(optional = false, fetch = FetchType.LAZY)
    private TradeOrder order;

    /** Link to the evidence (photo, remito, certificate). */
    @Column(nullable = false)
    private String evidenceUrl;

    private String notes;

    @Column(nullable = false)
    private Instant deliveredAt = Instant.now();

    protected Delivery() {
    }

    public Delivery(String evidenceUrl, String notes) {
        this.evidenceUrl = evidenceUrl;
        this.notes = notes;
    }

    public Long getId() {
        return id;
    }

    public TradeOrder getOrder() {
        return order;
    }

    void setOrder(TradeOrder order) {
        this.order = order;
    }

    public String getEvidenceUrl() {
        return evidenceUrl;
    }

    public String getNotes() {
        return notes;
    }

    public Instant getDeliveredAt() {
        return deliveredAt;
    }
}
