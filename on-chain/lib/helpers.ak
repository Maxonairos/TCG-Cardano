//// Test-only helpers: mock transactions, addresses and values.
////
//// Kept in `lib/` (not in the validators) so every test file builds its
//// fixtures the same way. Nothing here reaches production scripts: the
//// validators never import it.

use aiken/crypto.{VerificationKeyHash}
use cardano/address.{Address}
use cardano/assets.{AssetName, Assets, PolicyId, add, from_lovelace}
use cardano/transaction.{Datum, Input, NoDatum, Output, OutputReference}

/// A dummy order policy id (28 bytes).
pub const test_policy_id: PolicyId =
  #"00000000000000000000000000000000000000000000000000000001"

/// Order identifier / NFT asset name.
pub const test_token_name: AssetName = "TF_ORDER_000001"

/// Dummy verification key hashes (28 bytes each).
pub const buyer_vkh: VerificationKeyHash =
  #"00000000000000000000000000000000000000000000000000000002"

pub const seller_vkh: VerificationKeyHash =
  #"00000000000000000000000000000000000000000000000000000003"

pub const arbiter_vkh: VerificationKeyHash =
  #"00000000000000000000000000000000000000000000000000000004"

/// A dummy output reference. Spending it can only happen once, which is what
/// makes the order NFT policy one-shot.
pub fn mock_output_reference(index: Int) -> OutputReference {
  OutputReference {
    transaction_id: #"0000000000000000000000000000000000000000000000000000000000000000",
    output_index: index,
  }
}

/// A minimal enterprise address for a verification key hash.
pub fn mock_address(vkh: VerificationKeyHash) -> Address {
  address.from_verification_key(vkh)
}

/// An input (past output) with the given value.
pub fn mock_input(reference: OutputReference, value: Assets) -> Input {
  Input {
    output_reference: reference,
    output: Output {
      address: mock_address(buyer_vkh),
      value,
      datum: NoDatum,
      reference_script: None,
    },
  }
}

/// An output paying `value` to `recipient`.
pub fn mock_output(recipient: Address, value: Assets, datum: Datum) -> Output {
  Output { address: recipient, value, datum, reference_script: None }
}

/// `n` lovelace as an `Assets` value.
pub fn lovelace(n: Int) -> Assets {
  from_lovelace(n)
}

/// `n` lovelace plus one unit of an NFT.
pub fn lovelace_with_nft(n: Int, policy_id: PolicyId, name: AssetName) -> Assets {
  lovelace(n) |> add(policy_id, name, 1)
}
