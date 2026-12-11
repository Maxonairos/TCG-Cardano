# TraceFI escrow — protocol specification

TraceFI settles commercial operations between an agro-industrial **producer**
(seller), a **buyer** and an optional **arbiter**. The MVP has two on-chain
scripts: a shared **escrow** validator that holds the buyer's funds, and a
per-order **minting policy** that issues the operation's unique
`TRACEFI_ORDER` NFT. The rules of the money live on-chain; the application
(backend, web) only builds the transactions.

This document is the human-readable statement of intent the validators in
`on-chain/` are reviewed against. If the code and this document disagree, one
of them is wrong.

## Actors

| Actor | Role |
|-------|------|
| Buyer | Opens the operation (locks the funds), confirms delivery, or reclaims the funds after the deadline. |
| Producer / seller | Ships the goods; receives the funds on release. Has no signing power over the escrow. |
| Arbiter | Optional third party that resolves a dispute, sending the funds to either party. |
| Anyone | Can read the chain, find an order by its NFT and inspect its terms (`CU07`, `CU13`, `CU14`). |

## Assets

- **ADA** — the escrowed amount, in lovelace.
- **`TRACEFI_ORDER` NFT** — one native asset per operation. There is no global
  `TRACEFI_ORDER` policy: every operation gets its **own** policy instance, so
  the "token of order X" is a different policy id from order Y's. The asset
  name is the order identifier, e.g. `TF_ORDER_000001` (UTF-8 text, hex-encoded
  on-chain). Quantity is always 1. It identifies the operation and links it to
  its datum and history; it is **not** a claim on the goods and does not
  guarantee payment.

## Validators

### `escrow` (`on-chain/validators/escrow.ak`) — spend

Unparameterised: one script address for every operation.

**Datum** (`EscrowDatum`, inline):

```
EscrowDatum {
  order: OrderRef { policy_id: PolicyId, token_name: AssetName },
  seed:  OutputReference,        // the UTxO that parameterises order_policy
  terms: OrderTerms {
    buyer:     Credential,
    seller:    Address,
    refund_to: Address,
    amount:    Int,              // lovelace
    deadline:  Int,              // POSIX time, milliseconds
    arbiter:   Credential,
  },
}
```

`seed` is recorded so the datum is self-contained: a resolving party can
rebuild the order policy — and therefore burn the NFT — from the escrow UTxO
alone. It is not commercial data (see *Trust model*).

**Redeemer** (`EscrowAction`):

| Constructor | Meaning | Who signs | Funds go to | When |
|-------------|---------|-----------|-------------|------|
| `Release` (0) | Buyer confirms delivery | `terms.buyer` | `terms.seller` | validity interval entirely before `deadline + 1` (the deadline is inclusive) |
| `Refund` (1) | Buyer recovers the funds | `terms.buyer` | `terms.refund_to` | validity interval entirely after `deadline` |
| `Resolve { to_seller }` (2) | Arbiter settles a dispute | `terms.arbiter` | `terms.seller` or `terms.refund_to` | any time |

Every branch requires that:
- the UTxO being spent holds exactly one unit of the order NFT (it is the
  operation's escrow), and
- the transaction **burns** that NFT (mint quantity `-1`).

Authorization goes through `contracts_library/authorization.is_authorized`, so
a `Credential` may be a plain key today and a smart wallet / multisig later
without changing this validator.

### `order_policy` (`on-chain/validators/order_policy.ak`) — mint

One instance per operation, parameterised by:

| # | Parameter | Purpose |
|---|-----------|---------|
| 1 | `escrow_address: Address` | where the funds and the NFT must land |
| 2 | `order_id: ByteArray` | the NFT asset name |
| 3 | `seed: OutputReference` | makes the policy one-shot |
| 4 | `buyer: Credential` | who may create the operation |
| 5 | `amount: Int` | the exact lovelace amount to lock |

**Redeemer** (`OrderAction`): `Create` (0) mints, `Close` (1) burns.

Because the policy is derived from `seed`, which can be spent exactly once,
there is exactly one NFT per order — and even inside that transaction `Create`
requires the minted quantity to be exactly 1.

## Transactions

### Create escrow (`CU06`, rules R01–R03)

1. Spend the **seed UTxO** (a pure-ADA UTxO the buyer owns; its reference is
   parameter 3 of the policy).
2. Mint **1** order NFT under the parameterised policy, redeemer `Create`.
3. Emit the escrow output: `escrow_address`, **exactly** `amount` lovelace, the
   NFT, and the inline `EscrowDatum`.
4. The buyer signs.

The policy enforces all four at once: buyer authorized (`R01`), exact amount,
quantity 1, seed consumed (`R02`), and the funds + NFT at the escrow script
with an inline datum (`R03`). If any step is missing the transaction is
invalid.

### Release (`CU09`, `CU10`; rules R04, R05, R07)

Spend the escrow UTxO with `Release`, burn the NFT, pay `amount` to
`terms.seller`, buyer signs, and the transaction's validity interval must be
entirely before `deadline + 1`. Paying anyone else — or paying early enough
that part of the interval is past the deadline — fails.

### Refund (`CU11`; rules R06, R07)

Spend the escrow UTxO with `Refund`, burn the NFT, pay `amount` to
`terms.refund_to`, buyer signs, and the validity interval must be entirely
after `deadline`. A refund cannot race a release: before the deadline it is
rejected, after it a release is.

### Resolve a dispute (`CU12`; rules R04, R07, R08)

Spend the escrow UTxO with `Resolve { to_seller }`, burn the NFT, pay `amount`
to the chosen party, arbiter signs. No time bound: a dispute can be settled
even after the deadline.

> The proposal suggests keeping discretionary arbitration out of the MVP. This
> protocol keeps it deliberately minimal: an optional arbiter credential named
> in the datum, one boolean choice, no fees and no appeal. Omitting it is
> possible by setting `arbiter = buyer`, which makes `Resolve` equivalent to a
> buyer-authorized payout.

### Consulting and verifying (`CU07`, `CU13`, `CU14`)

Read-only: find the UTxO carrying the order NFT (the escrow address, or an
indexer), decode the inline datum to get the terms and the policy parameters,
and check the token quantity. No transaction, no signature.

## Rules (proposal §3.1)

| Rule | Where enforced |
|------|----------------|
| R01 Only the buyer can initiate the deposit | `order_policy::Create` — `authorization.is_authorized(buyer, …)` |
| R02 The amount must match the accepted offer | `order_policy::Create` — output lovelace `== amount`, minted quantity `== 1`, seed input consumed |
| R03 The funds stay locked in the script | `order_policy::Create` — the output's address is `escrow_address`; only `escrow` can spend it later |
| R04 Only an authorized recipient gets the funds | `escrow` — `paid_to(outputs, seller \| refund_to, amount)` compares the full address |
| R05 Confirmation must respect the deadline | `escrow::Release` — `is_entirely_before(validity_range, deadline + 1)` |
| R06 The buyer recovers the funds after the deadline | `escrow::Refund` — `is_entirely_after(validity_range, deadline)` |
| R07 A finished operation cannot be executed again | every `escrow` branch requires the NFT burn, which only `order_policy::Close` allows |
| R08 Every resolution must respect the contract terms | `escrow` — redeemer branch + recipient + amount + signer come from the datum |

## Invariants

1. **One operation, one NFT, one escrow UTxO.** A policy instance cannot mint
   twice (one-shot seed), and an escrow UTxO exists only while its NFT is
   unburned.
2. **The escrow UTxO is the source of truth.** Amount, deadline, parties and
   refund address live in its datum; no off-chain state is ever consulted by
   the validators.
3. **No admin key.** Neither script has an owner: the `escrow` script only
   checks the datum's terms, and `order_policy` is parameterised per order.
4. **Resolution is final and single-use.** Every branch burns the NFT, so a
   resolved operation leaves no spendable escrow UTxO and cannot be replayed.
5. **Release and refund are mutually exclusive in time.** Their intervals do
   not overlap (release ≤ deadline < refund).
6. **The producer is never a required signer.** Funds move to `terms.seller`
   by address, so the protocol cannot be blocked by the producer going offline.

## Trust model and limitations

- **The depositor sets the terms.** Because `escrow` trusts its datum, whoever
  creates the output decides amount, seller, refund address and deadline. A
  seller must therefore verify the escrow UTxO before shipping: that it exists
  at the escrow address, carries the agreed amount, names them in `terms.seller`
  and has a sensible deadline. The web/backend flow surfaces exactly this.
- **`Create` does not verify the datum's `seed`.** The policy is parameterised
  by the seed but does not check that the inline datum repeats it. A wrong
  `seed` only makes the escrow harder to resolve for whoever deposited, so it
  harms nobody else; recording it is what makes the datum self-contained.
- **The arbiter is a datum field, not a registry.** Renaming them, adding fees
  or appeal windows is out of scope for the MVP.
- **Time is slot-based.** Deadline comparisons use the transaction's validity
  interval, so a wallet must set it (the off-chain layer does).
- **The NFT itself is not collateral.** Burning it only closes the operation;
  it never moves value.

## Mandatory test plan (proposal §7) → tests

| Scenario | On-chain test | Off-chain E2E |
|----------|---------------|---------------|
| Wrong amount | `fail_create_escrow_with_the_wrong_amount` | — |
| Release to a non-authorized wallet | `fail_release_to_a_different_wallet` | — |
| Release without conditions (wrong signer / missing terms / too late) | `fail_release_without_buyer_authorization`, `fail_release_without_terms_in_the_datum`, `fail_release_after_the_deadline` | release on an expired order is rejected, then refunded |
| Refund before the deadline | `fail_refund_before_the_deadline` | refund on a live order is rejected |
| Refund after the deadline | `refund_after_the_deadline_succeeds` | expired order is refunded |
| Double execution | `fail_release_without_burning_the_order_nft`, `fail_release_when_the_order_nft_is_missing` | escrow UTxO disappears after resolution |
| Double token mint | `fail_mint_two_tokens_for_the_same_order` | — |
| Dispute by a non-authorized arbiter | `fail_resolve_dispute_with_unauthorized_arbiter` | — |
| Happy path | `release_to_seller_succeeds`, `refund_after_the_deadline_succeeds`, `resolve_dispute_by_arbiter_to_{seller,buyer}_succeeds` | open → release / refund / resolve on a devnet |

The devnet suite (`off-chain/src/contract.integration.test.ts`) self-skips when
no devnet is reachable, so `just test` stays green without Docker; the devnet
component runs it against a real Yaci chain when one is available.
