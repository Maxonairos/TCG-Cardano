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

/** A Cardano address associated with a user (CU02). */
@Entity
@Table(name = "wallets")
public class Wallet {

    @Id
    @GeneratedValue(strategy = GenerationType.IDENTITY)
    private Long id;

    @ManyToOne(optional = false, fetch = FetchType.LAZY)
    private User user;

    @Column(nullable = false)
    private String address;

    @Column(nullable = false)
    private String network;

    @Column(nullable = false)
    private Instant createdAt = Instant.now();

    protected Wallet() {
    }

    public Wallet(String address, String network) {
        this.address = address;
        this.network = network;
    }

    public Long getId() {
        return id;
    }

    public User getUser() {
        return user;
    }

    void setUser(User user) {
        this.user = user;
    }

    public String getAddress() {
        return address;
    }

    public String getNetwork() {
        return network;
    }

    public Instant getCreatedAt() {
        return createdAt;
    }
}
