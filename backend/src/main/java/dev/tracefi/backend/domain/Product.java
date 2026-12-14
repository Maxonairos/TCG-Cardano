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

/** A commercialised good, e.g. "Soja - Lote 12". */
@Entity
@Table(name = "products")
public class Product {

    @Id
    @GeneratedValue(strategy = GenerationType.IDENTITY)
    private Long id;

    @ManyToOne(optional = false, fetch = FetchType.LAZY)
    private Company company;

    @Column(nullable = false)
    private String name;

    private String description;

    /** Unit of measure the quantity is expressed in ("kg", "t", "units"). */
    @Column(nullable = false)
    private String unit;

    @Column(nullable = false)
    private Instant createdAt = Instant.now();

    protected Product() {
    }

    public Product(Company company, String name, String description, String unit) {
        this.company = company;
        this.name = name;
        this.description = description;
        this.unit = unit;
    }

    public Long getId() {
        return id;
    }

    public Company getCompany() {
        return company;
    }

    public String getName() {
        return name;
    }

    public String getDescription() {
        return description;
    }

    public String getUnit() {
        return unit;
    }

    public Instant getCreatedAt() {
        return createdAt;
    }
}
