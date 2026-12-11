//// Shared on-chain types and predicates for the TraceFi escrow protocol.
////
//// TraceFi settles commercial operations between a producer (seller), a buyer
//// and an arbiter. The money rules live on-chain: the buyer locks the agreed
//// amount together with a one-shot `TRACEFI_ORDER` NFT, and the escrow
//// validator is the only thing that can release or refund it.
////
//// This module holds the ABI shared by both validators (`escrow` and
//// `order_policy`) and the small predicates they both rely on, so the two
//// scripts cannot drift apart.

use aiken/collection/list
use cardano/address.{Address, Credential}
use cardano/assets.{AssetName, Assets, PolicyId, lovelace_of, quantity_of}
use cardano/transaction.{Datum, InlineDatum, Output, OutputReference}

/// Identity of a commercial operation: the NFT that represents it.
///
/// The policy id belongs to the per-order `order_policy` instance and the
/// `token_name` is the order identifier (e.g. `TF_ORDER_000001`). Together they
/// point at exactly one unit of the order NFT.
pub type OrderRef {
  policy_id: PolicyId,
  token_name: AssetName,
}

/// Commercial terms agreed by the parties for one operation.
///
/// Amounts are in lovelace and `deadline` is a POSIX time in milliseconds.
/// `buyer` and `arbiter` are `Credential`s so the protocol composes with any
/// authorizer (a plain key today, a smart wallet or multisig tomorrow) via
/// `contracts_library.authorization`.
pub type OrderTerms {
  buyer: Credential,
  seller: Address,
  refund_to: Address,
  amount: Int,
  deadline: Int,
  arbiter: Credential,
}

/// Inline datum locked with the escrowed funds.
///
/// `seed` is the UTxO that parameterises the order NFT policy, recorded here so
/// the datum is self-contained: anyone holding the escrow UTxO can rebuild the
/// policy — and therefore burn the NFT — without off-chain bookkeeping. It is
/// not commercial data; a wrong value only affects whoever deposited.
pub type EscrowDatum {
  order: OrderRef,
  seed: OutputReference,
  terms: OrderTerms,
}

/// How an escrow may be resolved. Every branch closes the operation: the order
/// NFT is burned, so a finished operation can never be executed twice.
pub type EscrowAction {
  /// Buyer confirms delivery before the deadline; funds go to the seller.
  Release
  /// Buyer recovers the funds once the deadline has passed without delivery.
  Refund
  /// Authorized arbiter resolves a dispute, sending funds to either party.
  Resolve { to_seller: Bool }
}

/// Redeemer of the per-order NFT policy.
pub type OrderAction {
  /// Mint the order NFT and lock the buyer's funds at the escrow script.
  Create
  /// Burn the order NFT when the operation is resolved.
  Close
}

// ## Predicates shared by the validators

/// Does this value carry exactly one unit of the operation's order NFT?
pub fn holds_order_nft(value: Assets, order: OrderRef) -> Bool {
  quantity_of(value, order.policy_id, order.token_name) == 1
}

/// Is this transaction destroying the operation's order NFT?
pub fn burns_order_nft(mint: Assets, order: OrderRef) -> Bool {
  quantity_of(mint, order.policy_id, order.token_name) == -1
}

/// Is `recipient` paid at least `amount` lovelace by one of these outputs?
///
/// Comparing the full `Address` (not just the payment credential) is what makes
/// "only the authorized recipient" airtight: no other address can satisfy it.
pub fn paid_to(outputs: List<Output>, recipient: Address, amount: Int) -> Bool {
  list.any(
    outputs,
    fn(output) {
      output.address == recipient && lovelace_of(output.value) >= amount
    },
  )
}

/// Does this output carry an inline datum? The escrow terms must be readable by
/// anyone (the counterparty, a client, an indexer), so a datum hash is not
/// enough.
pub fn has_inline_datum(datum: Datum) -> Bool {
  when datum is {
    InlineDatum(_) -> True
    _ -> False
  }
}
