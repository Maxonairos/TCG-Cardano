package dev.tracefi.backend.domain;

import java.time.Instant;
import java.util.ArrayList;
import java.util.List;

import jakarta.persistence.CascadeType;
import jakarta.persistence.Column;
import jakarta.persistence.Entity;
import jakarta.persistence.EnumType;
import jakarta.persistence.Enumerated;
import jakarta.persistence.FetchType;
import jakarta.persistence.GeneratedValue;
import jakarta.persistence.GenerationType;
import jakarta.persistence.Id;
import jakarta.persistence.ManyToOne;
import jakarta.persistence.OneToMany;
import jakarta.persistence.OneToOne;
import jakarta.persistence.Table;

/** One commercial operation between a buyer and a producer (CU05–CU13). */
@Entity
@Table(name = "trade_orders")
public class TradeOrder {

    @Id
    @GeneratedValue(strategy = GenerationType.IDENTITY)
    private Long id;

    @ManyToOne(optional = false, fetch = FetchType.LAZY)
    private Offer offer;

    @ManyToOne(optional = false, fetch = FetchType.LAZY)
    private User buyer;

    @ManyToOne(optional = false, fetch = FetchType.LAZY)
    private User seller;

    @Column(nullable = false)
    private long quantity;

    /** The exact amount the escrow locks, in lovelace. */
    @Column(nullable = false)
    private long amountLovelace;

    /** The on-chain identifier, e.g. {@code TF_ORDER_000001}. */
    @Column(nullable = false, unique = true)
    private String chainOrderId;

    /** The order NFT unit (policy id + asset name), once it has been minted. */
    private String nftUnit;

    private String policyId;

    /** The deadline the escrow datum carries. Releasing is only possible before it. */
    @Column(nullable = false)
    private Instant deadline;

    @Enumerated(EnumType.STRING)
    @Column(nullable = false)
    private OrderStatus status = OrderStatus.CREATED;

    @OneToOne(mappedBy = "order", cascade = CascadeType.ALL, orphanRemoval = true)
    private Escrow escrow;

    @OneToMany(mappedBy = "order", cascade = CascadeType.ALL, orphanRemoval = true)
    private List<Delivery> deliveries = new ArrayList<>();

    @OneToMany(mappedBy = "order", cascade = CascadeType.ALL, orphanRemoval = true)
    private List<BlockchainTransaction> transactions = new ArrayList<>();

    @OneToMany(mappedBy = "order", cascade = CascadeType.ALL, orphanRemoval = true)
    private List<Dispute> disputes = new ArrayList<>();

    @Column(nullable = false)
    private Instant createdAt = Instant.now();

    @Column(nullable = false)
    private Instant updatedAt = Instant.now();

    protected TradeOrder() {
    }

    public TradeOrder(Offer offer, User buyer, User seller, String chainOrderId) {
        this.offer = offer;
        this.buyer = buyer;
        this.seller = seller;
        this.quantity = offer.getQuantity();
        this.amountLovelace = offer.totalLovelace();
        this.chainOrderId = chainOrderId;
        this.deadline = offer.getDeliveryDeadline();
    }

    public Long getId() {
        return id;
    }

    public Offer getOffer() {
        return offer;
    }

    public User getBuyer() {
        return buyer;
    }

    public User getSeller() {
        return seller;
    }

    public long getQuantity() {
        return quantity;
    }

    public long getAmountLovelace() {
        return amountLovelace;
    }

    public String getChainOrderId() {
        return chainOrderId;
    }

    public String getNftUnit() {
        return nftUnit;
    }

    public void setNftUnit(String nftUnit) {
        this.nftUnit = nftUnit;
    }

    public String getPolicyId() {
        return policyId;
    }

    public void setPolicyId(String policyId) {
        this.policyId = policyId;
    }

    public Instant getDeadline() {
        return deadline;
    }

    public OrderStatus getStatus() {
        return status;
    }

    public void setStatus(OrderStatus status) {
        this.status = status;
        this.updatedAt = Instant.now();
    }

    public Escrow getEscrow() {
        return escrow;
    }

    public void setEscrow(Escrow escrow) {
        this.escrow = escrow;
        escrow.setOrder(this);
    }

    public List<Delivery> getDeliveries() {
        return deliveries;
    }

    public void addDelivery(Delivery delivery) {
        deliveries.add(delivery);
        delivery.setOrder(this);
        this.updatedAt = Instant.now();
    }

    public List<BlockchainTransaction> getTransactions() {
        return transactions;
    }

    public void addTransaction(BlockchainTransaction transaction) {
        transactions.add(transaction);
        transaction.setOrder(this);
        this.updatedAt = Instant.now();
    }

    public List<Dispute> getDisputes() {
        return disputes;
    }

    public void addDispute(Dispute dispute) {
        disputes.add(dispute);
        dispute.setOrder(this);
        this.updatedAt = Instant.now();
    }

    public Instant getCreatedAt() {
        return createdAt;
    }

    public Instant getUpdatedAt() {
        return updatedAt;
    }
}
