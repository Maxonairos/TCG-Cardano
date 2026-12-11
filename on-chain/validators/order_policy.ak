//// TraceFi order policy — one-shot minting policy for the `TRACEFI_ORDER` NFT.
////
//// Every commercial operation gets its own policy instance, parameterised by
//// the escrow address, the order identifier, the seed UTxO that makes it
//// one-shot, the buyer credential and the agreed amount. Minting therefore
//// enforces the three creation rules of the proposal at once:
////
////   R01  only the buyer can initiate the deposit (buyer must authorize),
////   R02  the deposited amount must match the accepted offer (exact lovelace),
////   R03  the funds (and the NFT) stay locked at the escrow script.
////
//// Because the policy is unique per order, a second NFT for the same order is
//// impossible: the seed UTxO can only be spent once, and even within that
//// transaction the quantity is pinned to 1.

use aiken/collection/dict
use aiken/collection/list
use cardano/address.{Address, Credential, VerificationKey}
use cardano/assets.{PolicyId, from_asset, zero}
use cardano/transaction.{InlineDatum, OutputReference, Transaction, placeholder}
use contracts_library/authorization
use helpers.{
  arbiter_vkh, buyer_vkh, lovelace, lovelace_with_nft, mock_address, mock_input,
  mock_output, mock_output_reference, test_policy_id, test_token_name,
}
use tracefi.{Close, Create, OrderAction, has_inline_datum}

validator order_policy(
  escrow_address: Address,
  order_id: ByteArray,
  seed: OutputReference,
  buyer: Credential,
  amount: Int,
) {
  mint(redeemer: OrderAction, policy_id: PolicyId, tx: Transaction) {
    let  
        Transaction {
          inputs,
          outputs,
          mint,
          extra_signatories,
          withdrawals,
          ..
        }
      = tx
    // Exactly one asset name for this policy must be minted/burned, and it must
    // be the order identifier this policy was created for.
    expect [Pair(asset_name, quantity)] = mint
      |> assets.tokens(policy_id)
      |> dict.to_pairs()
    expect asset_name == order_id

    when redeemer is {
      Create -> and {
          // One NFT per order. (R02, test "emitir dos tokens")
          quantity == 1,
          amount > 0,
          // One-shot: the parameterised seed UTxO must be consumed. (R02)
          list.any(inputs, fn(input) { input.output_reference == seed }),
          // Only the buyer can open the operation. (R01)
          authorization.is_authorized(buyer, extra_signatories, withdrawals),
          // The funds and the NFT land at the escrow script, with exactly the
          // agreed amount and a public (inline) datum. (R02, R03)
          list.any(
            outputs,
            fn(output) {
              and {
                output.address == escrow_address,
                assets.lovelace_of(output.value) == amount,
                assets.quantity_of(output.value, policy_id, order_id) == 1,
                has_inline_datum(output.datum),
              }
            },
          ),
        }
      // Closing is allowed only by destroying the single NFT. The escrow
      // validator demands this burn on every resolution, so it is what makes an
      // operation final. (R07)
      Close -> quantity == -1
    }
  }

  else(_) {
    fail
  }
}

// ------------------------------- TESTS ---------------------------------------
// Mirrors the "create escrow" and "issue two tokens" lines of the test plan
// (proposal §7).

const amount = 1_000_000_000

fn escrow_address() -> Address {
  mock_address(arbiter_vkh)
}

fn seed() -> OutputReference {
  mock_output_reference(0)
}

/// A transaction that creates the escrow: buyer authorizes, the seed is spent
/// and the funds + NFT land at the escrow address with an inline datum.
fn create_tx(policy_id: PolicyId) -> Transaction {
  Transaction {
    ..placeholder,
    inputs: [mock_input(seed(), lovelace(5_000_000))],
    outputs: [
      mock_output(
        escrow_address(),
        lovelace_with_nft(amount, policy_id, test_token_name),
        InlineDatum(0),
      ),
    ],
    mint: from_asset(policy_id, test_token_name, 1),
    extra_signatories: [buyer_vkh],
  }
}

test create_escrow_with_the_agreed_amount_succeeds() {
  let policy_id = test_policy_id
  let tx = create_tx(policy_id)
  order_policy.mint(
    escrow_address(),
    test_token_name,
    seed(),
    VerificationKey(buyer_vkh),
    amount,
    Create,
    policy_id,
    tx,
  )
}

test fail_create_escrow_with_the_wrong_amount() fail {
  let policy_id = test_policy_id
  let tx = Transaction {
    ..create_tx(policy_id),
    outputs: [
      mock_output(
        escrow_address(),
        lovelace_with_nft(amount - 1, policy_id, test_token_name),
        InlineDatum(0),
      ),
    ],
  }
  order_policy.mint(
    escrow_address(),
    test_token_name,
    seed(),
    VerificationKey(buyer_vkh),
    amount,
    Create,
    policy_id,
    tx,
  )
}

test fail_create_escrow_without_buyer_authorization() fail {
  let policy_id = test_policy_id
  let tx = Transaction { ..create_tx(policy_id), extra_signatories: [] }
  order_policy.mint(
    escrow_address(),
    test_token_name,
    seed(),
    VerificationKey(buyer_vkh),
    amount,
    Create,
    policy_id,
    tx,
  )
}

test fail_create_escrow_without_the_seed_utxo() fail {
  let policy_id = test_policy_id
  let tx = Transaction {
    ..create_tx(policy_id),
    inputs: [mock_input(mock_output_reference(1), lovelace(5_000_000))],
  }
  order_policy.mint(
    escrow_address(),
    test_token_name,
    seed(),
    VerificationKey(buyer_vkh),
    amount,
    Create,
    policy_id,
    tx,
  )
}

test fail_create_escrow_without_locking_the_funds() fail {
  let policy_id = test_policy_id
  let tx = Transaction { ..create_tx(policy_id), outputs: [] }
  order_policy.mint(
    escrow_address(),
    test_token_name,
    seed(),
    VerificationKey(buyer_vkh),
    amount,
    Create,
    policy_id,
    tx,
  )
}

test fail_mint_two_tokens_for_the_same_order() fail {
  let policy_id = test_policy_id
  let tx = Transaction {
    ..create_tx(policy_id),
    mint: from_asset(policy_id, test_token_name, 2),
  }
  order_policy.mint(
    escrow_address(),
    test_token_name,
    seed(),
    VerificationKey(buyer_vkh),
    amount,
    Create,
    policy_id,
    tx,
  )
}

test fail_mint_with_a_different_asset_name() fail {
  let policy_id = test_policy_id
  let tx = Transaction {
    ..create_tx(policy_id),
    mint: from_asset(policy_id, "TF_ORDER_999999", 1),
  }
  order_policy.mint(
    escrow_address(),
    test_token_name,
    seed(),
    VerificationKey(buyer_vkh),
    amount,
    Create,
    policy_id,
    tx,
  )
}

test close_order_by_burning_the_nft_succeeds() {
  let policy_id = test_policy_id
  let tx = Transaction {
    ..placeholder,
    mint: from_asset(policy_id, test_token_name, -1),
  }
  order_policy.mint(
    escrow_address(),
    test_token_name,
    seed(),
    VerificationKey(buyer_vkh),
    amount,
    Close,
    policy_id,
    tx,
  )
}

test fail_close_without_burning() fail {
  let policy_id = test_policy_id
  let tx = Transaction { ..placeholder, mint: zero }
  order_policy.mint(
    escrow_address(),
    test_token_name,
    seed(),
    VerificationKey(buyer_vkh),
    amount,
    Close,
    policy_id,
    tx,
  )
}
