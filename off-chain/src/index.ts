// Library entry point. Re-exports the framework-agnostic core so the package
// can be imported from a backend or a frontend:
//
//   import { GiftCardContract, getGiftCardValidators } from "TCG-Cardano-off-chain";
//
// Node-only helpers (reading configuration from the environment, building a
// Blaze instance with a mnemonic wallet) live behind the
// "TCG-Cardano-off-chain/node" subpath so they never reach a browser
// bundle. `createGiftCard` / `redeemGiftCard` return unsigned transactions, so
// a backend can build with a read-only `ColdWallet` (the user's address) and
// leave signing to the user's wallet; a frontend uses a `WebWallet` (CIP-30).
export * from "./contract.js";
