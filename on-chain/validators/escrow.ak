//// TraceFi escrow validator.
////
//// Holds the buyer's funds for one commercial operation, identified by the
//// `TRACEFI_ORDER` NFT locked alongside them, until the agreed conditions are
//// met. There is no admin key and no discretion: the datum states the terms and
//// the only thing this script does is check that a resolution respects them.
////
//// Trust model (see `spec/tracefi-escrow.md`): the funds and the terms live in
//// the same UTxO and are public. Whoever deposits picks the terms, so a seller
//// must check the escrow UTxO (amount, address, deadline) before shipping. The
//// rules below guarantee that, once funds are locked, only the parties named in
//// the datum can move them.

use aiken/interval.{after, before, entirely_after}
use cardano/address.{VerificationKey}
use cardano/assets.{Assets, from_asset, zero}
use cardano/transaction.{
  Input, NoDatum, OutputReference, Transaction, find_input, placeholder,
}
use contracts_library/authorization
use helpers.{
  arbiter_vkh, buyer_vkh, lovelace, lovelace_with_nft, mock_address, mock_input,
  mock_output, mock_output_reference, seller_vkh, test_policy_id,
  test_token_name,
}
use tracefi.{
  EscrowAction, EscrowDatum, OrderRef, OrderTerms, Refund, Release, Resolve,
  burns_order_nft, holds_order_nft, paid_to,
}

validator escrow {
  spend(
    datum: Option<EscrowDatum>,
    redeemer: EscrowAction,
    own_ref: OutputReference,
    tx: Transaction,
  ) {
    expect Some(EscrowDatum { order, terms, .. }) = datum
    let  
        Transaction {
          inputs,
          outputs,
          mint,
          extra_signatories,
          withdrawals,
          validity_range,
          ..
        }
      = tx
    // The UTxO being spent must be the one holding the order NFT: that is what
    // ties this datum to this operation. (R03, R07)
    expect Some(own_input) = find_input(inputs, own_ref)
    expect holds_order_nft(own_input.output.value, order)

    // Every resolution burns the order NFT, so a finished operation can never
    // be executed again and the escrow cannot be re-created from it. (R07)
    expect burns_order_nft(mint, order)

    when redeemer is {
      Release ->
        // Buyer confirms delivery inside the agreed deadline and funds go to
        // the seller, and nowhere else. (R04, R05)
        and {
          authorization.is_authorized(
            terms.buyer,
            extra_signatories,
            withdrawals,
          ),
          interval.is_entirely_before(validity_range, terms.deadline + 1),
          paid_to(outputs, terms.seller, terms.amount),
        }
      Refund ->
        // The buyer recovers the funds once the deadline has passed without a
        // confirmation. Refunds before the deadline are rejected. (R06)
        and {
          authorization.is_authorized(
            terms.buyer,
            extra_signatories,
            withdrawals,
          ),
          interval.is_entirely_after(validity_range, terms.deadline),
          paid_to(outputs, terms.refund_to, terms.amount),
        }
      Resolve { to_seller: pay_seller } ->
        // Dispute resolution: only the authorized arbiter, and only to one of
        // the two parties already named in the datum. (R04, R08)
        and {
          authorization.is_authorized(
            terms.arbiter,
            extra_signatories,
            withdrawals,
          ),
          paid_to(
            outputs,
            if pay_seller {
              terms.seller
            } else {
              terms.refund_to
            },
            terms.amount,
          ),
        }
    }
  }

  else(_) {
    fail
  }
}

// ------------------------------- TESTS ---------------------------------------
// Each test mirrors a line of the mandatory test plan in the proposal (§7).

const amount = 1_000_000_000

const deadline = 1_700_000_000_000

fn sample_terms() -> OrderTerms {
  OrderTerms {
    buyer: VerificationKey(buyer_vkh),
    seller: mock_address(seller_vkh),
    refund_to: mock_address(buyer_vkh),
    amount,
    deadline,
    arbiter: VerificationKey(arbiter_vkh),
  }
}

fn sample_datum() -> EscrowDatum {
  EscrowDatum {
    order: OrderRef { policy_id: test_policy_id, token_name: test_token_name },
    seed: mock_output_reference(9),
    terms: sample_terms(),
  }
}

/// The escrow UTxO: the agreed amount plus the order NFT.
fn escrow_utxo(reference: OutputReference) -> Input {
  mock_input(
    reference,
    lovelace_with_nft(amount, test_policy_id, test_token_name),
  )
}

/// The order NFT burned by every successful resolution.
fn burn_order_nft() -> Assets {
  from_asset(test_policy_id, test_token_name, -1)
}

test release_to_seller_succeeds() {
  let own_ref = mock_output_reference(0)
  let tx = Transaction {
    ..placeholder,
    inputs: [escrow_utxo(own_ref)],
    outputs: [mock_output(mock_address(seller_vkh), lovelace(amount), NoDatum)],
    mint: burn_order_nft(),
    extra_signatories: [buyer_vkh],
    validity_range: before(deadline),
  }
  escrow.spend(Some(sample_datum()), Release, own_ref, tx)
}

test fail_release_to_a_different_wallet() fail {
  let own_ref = mock_output_reference(0)
  let tx = Transaction {
    ..placeholder,
    inputs: [escrow_utxo(own_ref)],
    // The seller is `seller_vkh`; paying the arbiter must not release funds.
    outputs: [mock_output(mock_address(arbiter_vkh), lovelace(amount), NoDatum)],
    mint: burn_order_nft(),
    extra_signatories: [buyer_vkh],
    validity_range: before(deadline),
  }
  escrow.spend(Some(sample_datum()), Release, own_ref, tx)
}

test fail_release_without_buyer_authorization() fail {
  let own_ref = mock_output_reference(0)
  let tx = Transaction {
    ..placeholder,
    inputs: [escrow_utxo(own_ref)],
    outputs: [mock_output(mock_address(seller_vkh), lovelace(amount), NoDatum)],
    mint: burn_order_nft(),
    extra_signatories: [],
    validity_range: before(deadline),
  }
  escrow.spend(Some(sample_datum()), Release, own_ref, tx)
}

test fail_release_after_the_deadline() fail {
  let own_ref = mock_output_reference(0)
  let tx = Transaction {
    ..placeholder,
    inputs: [escrow_utxo(own_ref)],
    outputs: [mock_output(mock_address(seller_vkh), lovelace(amount), NoDatum)],
    mint: burn_order_nft(),
    extra_signatories: [buyer_vkh],
    validity_range: after(deadline),
  }
  escrow.spend(Some(sample_datum()), Release, own_ref, tx)
}

test fail_release_without_burning_the_order_nft() fail {
  let own_ref = mock_output_reference(0)
  let tx = Transaction {
    ..placeholder,
    inputs: [escrow_utxo(own_ref)],
    outputs: [mock_output(mock_address(seller_vkh), lovelace(amount), NoDatum)],
    // Not burning the NFT would leave the operation replayable.
    mint: zero,
    extra_signatories: [buyer_vkh],
    validity_range: before(deadline),
  }
  escrow.spend(Some(sample_datum()), Release, own_ref, tx)
}

test fail_release_when_the_order_nft_is_missing() fail {
  let own_ref = mock_output_reference(0)
  let tx = Transaction {
    ..placeholder,
    // A UTxO without the NFT is not this operation: a finished (or forged)
    // escrow cannot be spent again.
    inputs: [mock_input(own_ref, lovelace(amount))],
    outputs: [mock_output(mock_address(seller_vkh), lovelace(amount), NoDatum)],
    mint: burn_order_nft(),
    extra_signatories: [buyer_vkh],
    validity_range: before(deadline),
  }
  escrow.spend(Some(sample_datum()), Release, own_ref, tx)
}

test refund_after_the_deadline_succeeds() {
  let own_ref = mock_output_reference(0)
  let tx = Transaction {
    ..placeholder,
    inputs: [escrow_utxo(own_ref)],
    outputs: [mock_output(mock_address(buyer_vkh), lovelace(amount), NoDatum)],
    mint: burn_order_nft(),
    extra_signatories: [buyer_vkh],
    validity_range: entirely_after(deadline),
  }
  escrow.spend(Some(sample_datum()), Refund, own_ref, tx)
}

test fail_refund_before_the_deadline() fail {
  let own_ref = mock_output_reference(0)
  let tx = Transaction {
    ..placeholder,
    inputs: [escrow_utxo(own_ref)],
    outputs: [mock_output(mock_address(buyer_vkh), lovelace(amount), NoDatum)],
    mint: burn_order_nft(),
    extra_signatories: [buyer_vkh],
    validity_range: before(deadline),
  }
  escrow.spend(Some(sample_datum()), Refund, own_ref, tx)
}

test fail_refund_without_buyer_authorization() fail {
  let own_ref = mock_output_reference(0)
  let tx = Transaction {
    ..placeholder,
    inputs: [escrow_utxo(own_ref)],
    outputs: [mock_output(mock_address(buyer_vkh), lovelace(amount), NoDatum)],
    mint: burn_order_nft(),
    extra_signatories: [seller_vkh],
    validity_range: entirely_after(deadline),
  }
  escrow.spend(Some(sample_datum()), Refund, own_ref, tx)
}

test resolve_dispute_by_arbiter_to_seller_succeeds() {
  let own_ref = mock_output_reference(0)
  let tx = Transaction {
    ..placeholder,
    inputs: [escrow_utxo(own_ref)],
    outputs: [mock_output(mock_address(seller_vkh), lovelace(amount), NoDatum)],
    mint: burn_order_nft(),
    extra_signatories: [arbiter_vkh],
    validity_range: before(deadline),
  }
  escrow.spend(Some(sample_datum()), Resolve { to_seller: True }, own_ref, tx)
}

test resolve_dispute_by_arbiter_to_buyer_succeeds() {
  let own_ref = mock_output_reference(0)
  let tx = Transaction {
    ..placeholder,
    inputs: [escrow_utxo(own_ref)],
    outputs: [mock_output(mock_address(buyer_vkh), lovelace(amount), NoDatum)],
    mint: burn_order_nft(),
    extra_signatories: [arbiter_vkh],
    validity_range: before(deadline),
  }
  escrow.spend(Some(sample_datum()), Resolve { to_seller: False }, own_ref, tx)
}

test fail_resolve_dispute_with_unauthorized_arbiter() fail {
  let own_ref = mock_output_reference(0)
  let tx = Transaction {
    ..placeholder,
    inputs: [escrow_utxo(own_ref)],
    outputs: [mock_output(mock_address(seller_vkh), lovelace(amount), NoDatum)],
    mint: burn_order_nft(),
    // The buyer is a party, but not the arbiter: it cannot decide the dispute.
    extra_signatories: [buyer_vkh],
    validity_range: before(deadline),
  }
  escrow.spend(Some(sample_datum()), Resolve { to_seller: True }, own_ref, tx)
}

test fail_release_without_terms_in_the_datum() fail {
  let own_ref = mock_output_reference(0)
  let tx = Transaction {
    ..placeholder,
    inputs: [escrow_utxo(own_ref)],
    outputs: [mock_output(mock_address(seller_vkh), lovelace(amount), NoDatum)],
    mint: burn_order_nft(),
    extra_signatories: [buyer_vkh],
    validity_range: before(deadline),
  }
  escrow.spend(None, Release, own_ref, tx)
}
