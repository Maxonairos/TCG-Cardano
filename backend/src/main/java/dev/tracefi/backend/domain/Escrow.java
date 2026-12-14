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
import jakarta.persistence.OneToOne;
import jakarta.persistence.Table;

/**
 * The indexed representation of the locked funds (CU07).
 *
 * <p>This row never authorises anything: the amounts and the state come from the
 * chain, and only the escrow validator can move the funds.
 */
@Entity
@Table(name = "escrows")
public class Escrow {

    @Id
    @GeneratedValue(strategy = GenerationType.IDENTITY)
    private Long id;

    @OneToOne(optional = false, fetch = FetchType.LAZY)
    private TradeOrder order;

    @Column(nullable = false)
    private String txHash;

    @Column(nullable = false)
    private String address;

    @Column(nullable = false)
    private long amountLovelace;

    @Column(nullable = false)
    private Instant deadline;

    @Enumerated(EnumType.STRING)
    @Column(nullable = false)
    private EscrowStatus status = EscrowStatus.LOCKED;

    @Column(nullable = false)
    private Instant createdAt = Instant.now();

    protected Escrow() {
    }

    public Escrow(String txHash, String address, long amountLovelace, Instant deadline) {
        this.txHash = txHash;
        this.address = address;
        this.amountLovelace = amountLovelace;
        this.deadline = deadline;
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

    public String getTxHash() {
        return txHash;
    }

    public String getAddress() {
        return address;
    }

    public long getAmountLovelace() {
        return amountLovelace;
    }

    public Instant getDeadline() {
        return deadline;
    }

    public EscrowStatus getStatus() {
        return status;
    }

    public void setStatus(EscrowStatus status) {
        this.status = status;
    }

    public Instant getCreatedAt() {
        return createdAt;
    }
}
