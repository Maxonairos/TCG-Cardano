import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { loadEnv } from "./node.js";

// These tests pin the *precedence* of the connection seam: they never touch
// the network or a real dotenv file (an empty file list), only `process.env`,
// which each test snapshots and restores. This is the contract every consumer
// relies on — a blank or absent key must degrade, not crash.

const KEYS = [
  "CARDANO_NETWORK",
  "INDEXER_URL",
  "YACI_ADMIN_URL",
  "UTXORPC_URL",
  "UTXORPC_API_KEY",
  "DEMETER_API_KEY",
  "MNEMONIC",
] as const;

let saved: Record<string, string | undefined>;

beforeEach(() => {
  saved = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
  for (const key of KEYS) delete process.env[key];
});

afterEach(() => {
  for (const key of KEYS) {
    const value = saved[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

describe("loadEnv (connection seam precedence)", () => {
  it("prefers a local Yaci devnet over every public provider", () => {
    Object.assign(process.env, {
      CARDANO_NETWORK: "preprod",
      INDEXER_URL: "http://localhost:8080/api/v1/",
      YACI_ADMIN_URL: "http://localhost:10000/",
      UTXORPC_URL: "https://cardano-preprod.utxorpc-m1.demeter.run",
      UTXORPC_API_KEY: "utxorpc-key",
      MNEMONIC: "one two three",
    });

    const result = loadEnv([]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // Trailing slashes are normalised so URLs concatenate predictably.
    expect(result.env.provider).toEqual({
      kind: "yaci",
      baseUrl: "http://localhost:8080/api/v1",
      adminUrl: "http://localhost:10000",
    });
    expect(result.env.network).toBe("preprod");
  });

  it("uses a Demeter UTxO RPC endpoint when no devnet is configured", () => {
    Object.assign(process.env, {
      CARDANO_NETWORK: "preprod",
      UTXORPC_URL: "https://cardano-preprod.utxorpc-m1.demeter.run/",
      UTXORPC_API_KEY: "utxorpc-key",
      MNEMONIC: "one two three",
    });

    const result = loadEnv([]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.env.provider).toEqual({
      kind: "utxorpc",
      url: "https://cardano-preprod.utxorpc-m1.demeter.run",
      apiKey: "utxorpc-key",
    });
  });

  it("falls back to a Blockfrost-compatible INDEXER_URL", () => {
    Object.assign(process.env, {
      CARDANO_NETWORK: "preview",
      INDEXER_URL: "https://cardano-preview.blockfrost.io/api/v0",
      MNEMONIC: "one two three",
    });

    const result = loadEnv([]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.env.provider).toEqual({
      kind: "blockfrost",
      baseUrl: "https://cardano-preview.blockfrost.io/api/v0",
    });
  });

  it("builds Demeter's Blockfrost URL from the key when nothing else is set", () => {
    Object.assign(process.env, {
      CARDANO_NETWORK: "preprod",
      DEMETER_API_KEY: "dmtr-key",
      MNEMONIC: "one two three",
    });

    const result = loadEnv([]);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.env.provider).toEqual({
      kind: "blockfrost",
      baseUrl:
        "https://dmtr-key.cardano-preprod.blockfrost-m1.demeter.run/api/v0",
    });
  });

  it("reports what is missing instead of throwing", () => {
    const result = loadEnv([]);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.missing.join(" ")).toMatch(/MNEMONIC/);
    expect(result.missing.join(" ")).toMatch(/INDEXER_URL/);
  });

  it("refuses a UTxO RPC URL without a key", () => {
    Object.assign(process.env, {
      CARDANO_NETWORK: "preprod",
      UTXORPC_URL: "https://cardano-preprod.utxorpc-m1.demeter.run",
      MNEMONIC: "one two three",
    });

    const result = loadEnv([]);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.missing.join(" ")).toMatch(/UTXORPC_API_KEY/);
  });
});
