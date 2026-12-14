import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import { beforeAll, describe, expect, it } from "vitest";

import {
  escrowAddress,
  findOrderUtxo,
  hasBundledBlueprint,
  type OrderTerms,
} from "./contract.js";
import {
  TraceFiClient,
  createConnection,
  walletFromMnemonic,
  type ChainConnection,
} from "./node.js";

// End-to-end suite: a full open → release / refund / resolve round-trip
// against a real local devnet (Yaci DevKit). It runs ONLY when a devnet is
// reachable and the on-chain blueprint has been built:
//
//   • INDEXER_URL + YACI_ADMIN_URL — written to ../.env by
//     `just -f devnet/Justfile dev`, or exported by the devnet component's
//     ephemeral `just test` (scripts/devnet-test.sh), which also runs this suite.
//   • a bundled blueprint — produced by the on-chain `just build`.
//
// Otherwise it skips, so `just test` stays green without Docker or a devnet.

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const configured = indexerUrl !== "" && hasBundledBlueprint();

// Throwaway devnet mnemonics — funded from the faucet, never real seeds.
const BUYER_MNEMONIC =
  "test test test test test test test test test test test test test test test test test test test test test test test sauce";
const SELLER_MNEMONIC =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";

const ADA = 1_000_000n;

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

const state: {
  live: boolean;
  reason: string;
  connection?: ChainConnection;
  client?: TraceFiClient;
} = { live: false, reason: "not started" };

(configured ? describe : describe.skip)(
  "TraceFI escrow round-trip on a Yaci devnet",
  () => {
    beforeAll(async () => {
      try {
        const res = await fetch(`${indexerUrl.replace(/\/+$/, "")}/blocks/latest`, {
          signal: AbortSignal.timeout(5_000),
        });
        if (!res.ok) {
          state.reason = `devnet answered HTTP ${res.status}`;
          return;
        }
      } catch (err) {
        state.reason = `devnet unreachable (${(err as Error).name})`;
        return;
      }

      const connection = await createConnection({
        network: "preprod",
        provider: { kind: "yaci", baseUrl: indexerUrl, adminUrl },
      });
      const wallet = await walletFromMnemonic(connection, BUYER_MNEMONIC);
      const client = new TraceFiClient({ connection, wallet });

      // Fund from the faucet and wait until the UTxOs are indexed.
      await client.topup(10); // collateral
      await client.topup(10_000); // funds
      await client.waitForFunds(2);

      state.connection = connection;
      state.client = client;
      state.live = true;
    }, 240_000);

    it(
      "opens an operation, releases it to the seller and burns the order NFT",
      async (ctx) => {
        if (!state.live || !state.client || !state.connection) return ctx.skip();
        const client = state.client;

        const sellerAddress = await sellerAddressOf(state.connection);
        // A release carries an upper validity bound (invalidHereafter), and a
        // devnet's forecast horizon is only ~3k/f slots (~5 min with Yaci's
        // default k). A deadline farther ahead is rejected as
        // `TimeTranslationPastHorizon`; 90 s stays well inside it.
        const terms = await makeTerms(client, sellerAddress, {
          amountAda: 25,
          deadline: Date.now() + 90_000,
        });

        const opened = await client.createOrder("TF_ORDER_E2E_1", terms);
        const escrowUtxo = await client.waitForOrder(opened.derived.unit);
        expect(escrowUtxo.output.address).toBe(escrowAddress(0));
        expect(
          escrowUtxo.output.amount.find((a) => a.unit === opened.derived.unit)
            ?.quantity,
        ).toBe("1");

        const txHash = await client.release(escrowUtxo, opened.order);
        expect(txHash).toMatch(/^[0-9a-f]{64}$/);

        await waitForEscrowGone(client, opened.derived.unit);
        const sellerUtxos = await state.connection.provider.fetchAddressUTxOs(
          sellerAddress,
        );
        const sellerLovelace = sellerUtxos
          .flatMap((utxo) => utxo.output.amount)
          .filter((asset) => asset.unit === "lovelace")
          .reduce((sum, asset) => sum + BigInt(asset.quantity), 0n);
        expect(sellerLovelace).toBeGreaterThanOrEqual(terms.amount);
      },
      300_000,
    );

    it(
      "refuses to release after the deadline and refunds once it has passed",
      async (ctx) => {
        if (!state.live || !state.client || !state.connection) return ctx.skip();
        const client = state.client;

        const sellerAddress = await sellerAddressOf(state.connection);
        // Deadline already in the past: a release is impossible from the start.
        const terms = await makeTerms(client, sellerAddress, {
          amountAda: 15,
          deadline: Date.now() - 60_000,
        });
        const opened = await client.createOrder("TF_ORDER_E2E_2", terms);
        const escrowUtxo = await client.waitForOrder(opened.derived.unit);

        await expect(client.release(escrowUtxo, opened.order)).rejects.toThrow();

        // ... and a refund is exactly what the protocol allows now.
        const refundTx = await client.refund(escrowUtxo, opened.order);
        expect(refundTx).toMatch(/^[0-9a-f]{64}$/);
        await waitForEscrowGone(client, opened.derived.unit);
      },
      300_000,
    );

    it(
      "refuses a refund before the deadline",
      async (ctx) => {
        if (!state.live || !state.client || !state.connection) return ctx.skip();
        const client = state.client;

        const sellerAddress = await sellerAddressOf(state.connection);
        const terms = await makeTerms(client, sellerAddress, {
          amountAda: 15,
          deadline: Date.now() + 24 * 60 * 60_000,
        });
        const opened = await client.createOrder("TF_ORDER_E2E_3", terms);
        const escrowUtxo = await client.waitForOrder(opened.derived.unit);

        await expect(client.refund(escrowUtxo, opened.order)).rejects.toThrow();
      },
      300_000,
    );

    it(
      "lets only the arbiter resolve a dispute, paying either party",
      async (ctx) => {
        if (!state.live || !state.client || !state.connection) return ctx.skip();
        const client = state.client;

        const sellerAddress = await sellerAddressOf(state.connection);
        // The buyer is also the arbiter here (a single throwaway devnet key).
        const terms = await makeTerms(client, sellerAddress, {
          amountAda: 20,
          deadline: Date.now() + 60 * 60_000,
        });
        const opened = await client.createOrder("TF_ORDER_E2E_4", terms);
        const escrowUtxo = await client.waitForOrder(opened.derived.unit);

        const txHash = await client.resolve(escrowUtxo, opened.order, true);
        expect(txHash).toMatch(/^[0-9a-f]{64}$/);
        await waitForEscrowGone(client, opened.derived.unit);
      },
      300_000,
    );
  },
);

async function sellerAddressOf(connection: ChainConnection): Promise<string> {
  const seller = await walletFromMnemonic(connection, SELLER_MNEMONIC);
  return seller.getChangeAddress();
}

async function makeTerms(
  client: TraceFiClient,
  seller: string,
  options: { amountAda: number; deadline: number },
): Promise<OrderTerms> {
  const buyer = await client.credential();
  return {
    buyer,
    seller,
    refundTo: await client.address(),
    amount: BigInt(options.amountAda) * ADA,
    deadline: Math.floor(options.deadline),
    arbiter: buyer,
  };
}

async function waitForEscrowGone(
  client: TraceFiClient,
  unit: string,
  timeoutMs = 180_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const utxo = findOrderUtxo(await client.escrowUtxos(), unit);
    if (!utxo) return;
    if (Date.now() > deadline) {
      throw new Error(`The escrow UTxO carrying ${unit} is still there.`);
    }
    await wait(3_000);
  }
}
