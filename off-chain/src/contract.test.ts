import {
  MeshWallet,
  deserializeAddress,
  serializeData,
  type Data,
  type Utxo,
} from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import {
  MIN_ESCROW_LOVELACE,
  closeRedeemer,
  createOrderParts,
  createRedeemer,
  decodeEscrowDatum,
  deriveOrder,
  escrowAddress,
  escrowDatumToData,
  escrowScript,
  findOrderUtxo,
  getBundledValidators,
  hasBundledBlueprint,
  hexToText,
  orderFromUtxo,
  refundRedeemer,
  releaseRedeemer,
  resolveRedeemer,
  textToHex,
  type OrderDescriptor,
  type OrderTerms,
} from "./contract.js";

// This suite needs the blueprint bundled before tests run (the npm `pretest`
// hook regenerates it from ../blueprint/plutus.json), so it is skipped until the
// on-chain component has been built. Nothing here touches the network: script
// derivation and data encoding are pure, so they pin the ABI the validators see.
const bundled = hasBundledBlueprint();

// A deterministic throwaway wallet — only used to obtain well-formed addresses
// and key hashes offline.
const MNEMONIC =
  "test test test test test test test test test test test test test test test test test test test test test test test sauce";

async function wallet(seed: string): Promise<MeshWallet> {
  const created = new MeshWallet({
    networkId: 0,
    key: { type: "mnemonic", words: seed.split(" ") },
  });
  await created.init();
  return created;
}

describe.runIf(bundled)("TraceFI contract bindings", () => {
  it("bundles the escrow and the order policy", () => {
    const { escrow, orderPolicy } = getBundledValidators();
    expect(escrow.length).toBeGreaterThan(0);
    expect(orderPolicy.length).toBeGreaterThan(0);
  });

  it("derives a stable escrow script address per network", () => {
    const testnet = escrowAddress(0);
    const mainnet = escrowAddress(1);
    expect(testnet.startsWith("addr_test")).toBe(true);
    expect(mainnet.startsWith("addr1")).toBe(true);

    // The address is a script address whose hash is the escrow script's.
    expect(deserializeAddress(testnet).scriptHash).toBeDefined();
    expect(escrowAddress(0)).toBe(testnet);
  });

  it("derives the order policy, unit and datum of an order", async () => {
    const buyer = await wallet(MNEMONIC);
    const seller = await wallet(MNEMONIC);
    const buyerCredential = {
      kind: "key" as const,
      hash: deserializeAddress(await buyer.getChangeAddress()).pubKeyHash!,
    };
    const terms: OrderTerms = {
      buyer: buyerCredential,
      seller: await seller.getChangeAddress(),
      refundTo: await buyer.getChangeAddress(),
      amount: 25_000_000n,
      deadline: Date.UTC(2026, 11, 31, 23, 59, 59),
      arbiter: buyerCredential,
    };
    const order: OrderDescriptor = {
      orderId: textToHex("TF_ORDER_000001"),
      seed: {
        txHash: "11".repeat(32),
        outputIndex: 3,
      },
      terms,
    };

    const derived = deriveOrder(order, 0);
    expect(derived.policyId).toMatch(/^[0-9a-f]{56}$/);
    expect(derived.unit).toBe(`${derived.policyId}${order.orderId}`);
    expect(derived.datum.order.policyId).toBe(derived.policyId);
    expect(derived.datum.seed).toEqual(order.seed);
    expect(derived.datum.terms).toEqual(terms);

    // Pure and deterministic.
    expect(deriveOrder(order, 0).unit).toBe(derived.unit);

    // A different seed gives a different policy: that is the one-shot guarantee.
    const otherSeed = deriveOrder(
      { ...order, seed: { ...order.seed, outputIndex: 4 } },
      0,
    );
    expect(otherSeed.policyId).not.toBe(derived.policyId);

    // So does a different buyer or amount (they are policy parameters too).
    expect(
      deriveOrder({ ...order, terms: { ...terms, amount: 26_000_000n } }, 0)
        .policyId,
    ).not.toBe(derived.policyId);
  });

  it("locks the agreed amount and the order NFT in one escrow output", () => {
    const order: OrderDescriptor = {
      orderId: textToHex("TF_ORDER_000003"),
      seed: { txHash: "77".repeat(32), outputIndex: 0 },
      terms: {
        buyer: { kind: "key", hash: "88".repeat(28) },
        seller: "addr_test1vqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqd9tg5t",
        refundTo:
          "addr_test1vqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqd9tg5t",
        amount: 7_000_000n,
        deadline: 1_800_000_000_000,
        arbiter: { kind: "key", hash: "99".repeat(28) },
      },
    };
    const derived = deriveOrder(order, 0);

    const parts = createOrderParts({
      order,
      seedUtxo: {
        input: { txHash: order.seed.txHash, outputIndex: 0 },
        output: {
          address: order.terms.seller,
          amount: [{ unit: "lovelace", quantity: "20000000" }],
        },
      },
    });

    // R03 is checked on-chain against the *output* value, so the mint must land
    // in the escrow output — not in the buyer's change.
    const outputs = parts.filter(
      (part) => part !== null && part.kind === "output",
    ) as { output: { address: string; amount: Record<string, unknown> } }[];
    const escrow = outputs.find(
      (part) => part.output.address === derived.escrowAddress,
    );
    expect(escrow).toBeDefined();

    const amount = escrow!.output.amount as {
      coin: string;
      multiasset?: Record<string, Record<string, string | bigint>>;
    };
    expect(amount.coin).toBe("7000000");
    expect(String(amount.multiasset?.[derived.policyId]?.[order.orderId])).toBe(
      "1",
    );
  });

  it("encodes the ABI exactly as lib/tracefi.ak declares it", () => {
    const datum = escrowDatumToData({
      order: { policyId: "aa".repeat(28), tokenName: "54465f4f52444552" },
      seed: { txHash: "bb".repeat(32), outputIndex: 1 },
      terms: {
        buyer: { kind: "key", hash: "cc".repeat(28) },
        seller: "addr_test1vqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqd9tg5t",
        refundTo:
          "addr_test1vqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqd9tg5t",
        amount: 5_000_000n,
        deadline: 1_800_000_000_000,
        arbiter: { kind: "script", hash: "dd".repeat(28) },
      },
    }) as { alternative: number; fields: Data[] };

    expect(datum.alternative).toBe(0);
    expect(datum.fields).toHaveLength(3);

    const [order, seed, terms] = datum.fields as {
      alternative: number;
      fields: Data[];
    }[];
    expect(order!.alternative).toBe(0);
    expect(order!.fields).toHaveLength(2);
    expect(seed!.alternative).toBe(0);
    expect(seed!.fields).toEqual(["bb".repeat(32), 1]);

    expect(terms!.alternative).toBe(0);
    expect(terms!.fields).toHaveLength(6);
    // Credential::VerificationKey = Constr 0 [hash]; Script = Constr 1 [hash].
    expect((terms!.fields[0] as { alternative: number }).alternative).toBe(0);
    expect((terms!.fields[5] as { alternative: number }).alternative).toBe(1);
    const seller = terms!.fields[1] as { alternative: number; fields: Data[] };
    expect(seller.alternative).toBe(0);
    expect(seller.fields).toHaveLength(2);
    // No stake credential on an enterprise address: Option::None = Constr 1 [].
    expect((seller.fields[1] as { alternative: number }).alternative).toBe(1);
    expect(terms!.fields[3]).toBe(5_000_000n);
    expect(terms!.fields[4]).toBe(1_800_000_000_000);

    // Redeemers: Release = Constr 0, Refund = Constr 1, Resolve = Constr 2 [Bool].
    expect(createRedeemer()).toEqual({ alternative: 0, fields: [] });
    expect(closeRedeemer()).toEqual({ alternative: 1, fields: [] });
    expect(releaseRedeemer()).toEqual({ alternative: 0, fields: [] });
    expect(refundRedeemer()).toEqual({ alternative: 1, fields: [] });
    expect(resolveRedeemer(true)).toEqual({
      alternative: 2,
      fields: [{ alternative: 0, fields: [] }],
    });
    expect(resolveRedeemer(false)).toEqual({
      alternative: 2,
      fields: [{ alternative: 1, fields: [] }],
    });
  });

  it("round-trips an escrow datum through CBOR", async () => {
    const buyer = await wallet(MNEMONIC);
    const seller = await wallet(
      "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about",
    );
    const buyerAddress = await buyer.getChangeAddress();
    const buyerCredential = {
      kind: "key" as const,
      hash: deserializeAddress(buyerAddress).pubKeyHash!,
    };
    const terms: OrderTerms = {
      buyer: buyerCredential,
      seller: await seller.getChangeAddress(),
      refundTo: buyerAddress,
      amount: 12_345_678n,
      deadline: 1_800_000_000_000,
      arbiter: {
        kind: "key",
        hash: deserializeAddress(await seller.getChangeAddress()).pubKeyHash!,
      },
    };
    const datum = {
      order: { policyId: "ab".repeat(28), tokenName: textToHex("TF_ORDER_7") },
      seed: { txHash: "cd".repeat(32), outputIndex: 2 },
      terms,
    };

    const cbor = serializeData(escrowDatumToData(datum));
    expect(decodeEscrowDatum(cbor, 0)).toEqual(datum);
  });

  it("rebuilds an order descriptor from an escrow UTxO", () => {
    const order: OrderDescriptor = {
      orderId: textToHex("TF_ORDER_9"),
      seed: { txHash: "ef".repeat(32), outputIndex: 0 },
      terms: {
        buyer: { kind: "key", hash: "11".repeat(28) },
        seller: "addr_test1vqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqd9tg5t",
        refundTo:
          "addr_test1vqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqd9tg5t",
        amount: 3_000_000n,
        deadline: 1_800_000_000_000,
        arbiter: { kind: "key", hash: "22".repeat(28) },
      },
    };
    const derived = deriveOrder(order, 0);
    const utxo: Utxo = {
      input: { txHash: "33".repeat(32), outputIndex: 0 },
      output: {
        address: derived.escrowAddress,
        amount: [
          { unit: "lovelace", quantity: "3000000" },
          { unit: derived.unit, quantity: "1" },
        ],
        plutusData: serializeData(escrowDatumToData(derived.datum)),
      },
    };

    expect(findOrderUtxo([utxo], derived.unit)).toBe(utxo);
    expect(findOrderUtxo([utxo], "00".repeat(28))).toBeUndefined();

    const rebuilt = orderFromUtxo(utxo, 0);
    expect(rebuilt.orderId).toBe(order.orderId);
    expect(rebuilt.seed).toEqual(order.seed);
    expect(rebuilt.terms).toEqual(order.terms);
    expect(deriveOrder(rebuilt, 0).policyId).toBe(derived.policyId);
  });

  it("refuses to lock less than the escrow output's min-UTxO", () => {
    const order: OrderDescriptor = {
      orderId: textToHex("TF_ORDER_000002"),
      seed: { txHash: "44".repeat(32), outputIndex: 0 },
      terms: {
        buyer: { kind: "key", hash: "55".repeat(28) },
        seller: "addr_test1vqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqd9tg5t",
        refundTo:
          "addr_test1vqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqqd9tg5t",
        amount: MIN_ESCROW_LOVELACE - 1n,
        deadline: 1_800_000_000_000,
        arbiter: { kind: "key", hash: "66".repeat(28) },
      },
    };

    expect(() =>
      createOrderParts({
        order,
        seedUtxo: {
          input: { txHash: order.seed.txHash, outputIndex: 0 },
          output: { address: order.terms.seller, amount: [] },
        },
      }),
    ).toThrow(/min-UTxO/);
  });

  it("encodes order ids as UTF-8 hex", () => {
    expect(textToHex("TF_ORDER_000001")).toBe("54465f4f524445525f303030303031");
    expect(textToHex("TF_ORDER_000001")).toHaveLength(30);
    expect(hexToText("54465f4f524445525f303030303031")).toBe("TF_ORDER_000001");
    // Non-UTF-8 names (allowed on-chain) are shown as hex instead of mojibake.
    expect(hexToText("deadbeef")).toBe("deadbeef");
  });
});
