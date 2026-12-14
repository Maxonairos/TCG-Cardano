/**
 * Node-only helpers: configuration from the environment, a Mesh provider and
 * wallet, and a `TraceFiClient` that builds, signs and submits whole operations.
 *
 * The chain this talks to is decided entirely by the shared `../.env`, the
 * cardano-init interface contract's connection seam — this code never names the
 * tool that wrote it:
 *
 *   • INDEXER_URL + YACI_ADMIN_URL → a local Yaci DevKit devnet (the admin URL
 *     supplies the devnet's genesis and its faucet).
 *   • INDEXER_URL alone            → any Blockfrost-compatible endpoint.
 *   • neither                      → Demeter's Blockfrost-compatible API, which
 *                                    needs DEMETER_API_KEY.
 *
 * Importing this module pulls in `node:fs` (via dotenv), so frontends import
 * the package root (`./contract`) instead and build their own provider/wallet.
 */

import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import {
  BlockfrostProvider,
  KoiosProvider,
  MeshWallet,
  TxBuilder,
  U5CProvider,
  YaciProvider,
  customNetwork,
  deserializeAddress,
  type NetworkInput,
  type PartEntry,
  type UTxO,
} from "@meshsdk/core";

import {
  deriveOrder,
  escrowAddress,
  findOrderUtxo,
  networkIdOf,
  orderFromUtxo,
  textToHex,
  type Credential,
  type DerivedOrder,
  type OrderDescriptor,
  type OrderTerms,
} from "./contract.js";
import {
  createOrderParts,
  refundParts,
  releaseParts,
  resolveParts,
} from "./contract.js";

// --- Environment -------------------------------------------------------------

export type Network = "preview" | "preprod" | "mainnet";

const NETWORKS: readonly Network[] = ["preview", "preprod", "mainnet"];

/** How this project reaches the chain, as configured by `../.env`. */
export type ProviderConfig =
  | { kind: "yaci"; baseUrl: string; adminUrl: string }
  | { kind: "utxorpc"; url: string; apiKey: string }
  | { kind: "blockfrost"; baseUrl: string };

export type TraceFiEnv = {
  network: Network;
  provider: ProviderConfig;
  mnemonic: string;
};

export type EnvResult =
  | { ok: true; env: TraceFiEnv }
  | { ok: false; missing: string[] };

const trimSlash = (url: string) => url.replace(/\/+$/, "");

// Demeter's Blockfrost-compatible API, authenticated by the key in the hostname.
const demeterUrl = (network: Network, apiKey: string) =>
  `https://${apiKey}.cardano-${network}.blockfrost-m1.demeter.run/api/v0`;

/**
 * Load configuration from the dotenv files, without overriding anything already
 * in `process.env`: the shared `../.env` for the connection details, the
 * gitignored `.env.local` for secrets and overrides (loaded first, so it wins).
 *
 * `CARDANO_NETWORK` is optional (preview | preprod | mainnet; default preview).
 *
 * Provider precedence: a local devnet (`INDEXER_URL` + `YACI_ADMIN_URL`) →
 * Demeter UTxO RPC (`UTXORPC_URL` + `UTXORPC_API_KEY`) → any
 * Blockfrost-compatible `INDEXER_URL` → Demeter's Blockfrost API
 * (`DEMETER_API_KEY`). A signing wallet needs `MNEMONIC` in every mode.
 */
export function loadEnv(
  envFiles = ["../.env.local", ".env.local", "../.env", ".env"],
): EnvResult {
  for (const path of envFiles) {
    if (existsSync(path)) loadDotenv({ path, override: false });
  }

  const network = (process.env.CARDANO_NETWORK ?? "preview").trim() as Network;
  const mnemonic = (process.env.MNEMONIC ?? "").trim();
  const indexerUrl = trimSlash((process.env.INDEXER_URL ?? "").trim());
  const adminUrl = trimSlash((process.env.YACI_ADMIN_URL ?? "").trim());
  const utxoRpcUrl = trimSlash((process.env.UTXORPC_URL ?? "").trim());
  const utxoRpcKey = (process.env.UTXORPC_API_KEY ?? "").trim();

  const missing: string[] = [];
  if (!NETWORKS.includes(network)) {
    missing.push("CARDANO_NETWORK (one of preview|preprod|mainnet)");
  }

  let provider: ProviderConfig;
  if (indexerUrl && adminUrl) {
    provider = { kind: "yaci", baseUrl: indexerUrl, adminUrl };
  } else if (utxoRpcUrl && utxoRpcKey) {
    provider = { kind: "utxorpc", url: utxoRpcUrl, apiKey: utxoRpcKey };
  } else if (indexerUrl) {
    provider = { kind: "blockfrost", baseUrl: indexerUrl };
  } else {
    const apiKey = (process.env.DEMETER_API_KEY ?? "").trim();
    if (!apiKey) {
      missing.push(
        "UTXORPC_URL + UTXORPC_API_KEY, DEMETER_API_KEY, or a local devnet (INDEXER_URL)",
      );
    }
    provider = {
      kind: "blockfrost",
      baseUrl: demeterUrl(
        NETWORKS.includes(network) ? network : "preview",
        apiKey,
      ),
    };
  }

  if (utxoRpcUrl && !utxoRpcKey) {
    missing.push("UTXORPC_API_KEY (UTXORPC_URL is set without a key)");
  }

  if (!mnemonic) missing.push("MNEMONIC");
  if (missing.length > 0) return { ok: false, missing };

  return { ok: true, env: { network, provider, mnemonic } };
}

// --- Provider, network, wallet ----------------------------------------------

export type MeshProvider = YaciProvider | BlockfrostProvider | UtxoRpcProvider;

export type ChainConnection = {
  provider: MeshProvider;
  /** TxBuilder network: a public name, or the devnet's genesis-derived config. */
  network: NetworkInput;
  networkId: 0 | 1;
  providerKind: ProviderConfig["kind"];
};

/**
 * Demeter UTxO RPC (U5C) is a gRPC-web endpoint: it reads UTxOs and submits
 * transactions, but its protocol parameters carry no Plutus cost models, which
 * the builder needs to evaluate scripts. This provider takes those (and the
 * parameters) from Koios — public, no key — and everything else from U5C.
 */
class UtxoRpcProvider extends U5CProvider {
  readonly #protocol: KoiosProvider;

  constructor(url: string, apiKey: string, network: Network) {
    super({ url, headers: { "dmtr-api-key": apiKey } });
    this.#protocol = new KoiosProvider(network);
  }

  override fetchProtocolParameters(
    epoch?: number,
  ): ReturnType<U5CProvider["fetchProtocolParameters"]> {
    return this.#protocol.fetchProtocolParameters(epoch);
  }

  override fetchCostModels(
    epoch?: number,
  ): ReturnType<U5CProvider["fetchCostModels"]> {
    return this.#protocol.fetchCostModels(epoch);
  }
}

// Yaci DevKit's fixed chain parameters (see its genesis defaults).
const YACI_PROTOCOL_MAGIC = 42;
const YACI_EPOCH_LENGTH = 500;
const YACI_SLOT_LENGTH_MS = 1_000;

type YaciGenesis = {
  systemStart: string;
  slotLength: number;
  epochLength?: number;
};

/** The live Shelley genesis, on CLI versions that expose it (0.11+). */
async function fetchYaciGenesis(adminUrl: string): Promise<YaciGenesis | null> {
  try {
    const res = await fetch(
      `${trimSlash(adminUrl)}/local-cluster/api/admin/devnet/genesis/shelley`,
      { signal: AbortSignal.timeout(15_000) },
    );
    if (!res.ok) return null;
    return (await res.json()) as YaciGenesis;
  } catch {
    return null;
  }
}

/**
 * Yaci DevKit's slot clock → Mesh `customNetwork`.
 *
 * The current CLI serves its live Shelley genesis over the admin API. The
 * published Docker image (`bloxbean/yaci-devkit`, the only option on Windows)
 * ships an older CLI without that route, so fall back to a recent block: Yaci
 * forges one block per slot from `systemStart` and stamps each block with its
 * slot time, which makes `systemStart = block.time - block.slot × slotLength`
 * exact for the slot length it uses (1 s).
 */
async function yaciNetworkConfig(
  adminUrl: string,
  baseUrl: string,
): Promise<NetworkInput> {
  const genesis = await fetchYaciGenesis(adminUrl);
  if (genesis) {
    return customNetwork({
      name: "yaci-devnet",
      networkId: 0,
      magic: YACI_PROTOCOL_MAGIC,
      systemStart: genesis.systemStart,
      slotLengthMs: genesis.slotLength * 1000, // seconds → milliseconds
      epochLength: genesis.epochLength ?? YACI_EPOCH_LENGTH,
    });
  }

  const res = await fetch(`${trimSlash(baseUrl)}/blocks/latest`, {
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) {
    throw new Error(
      `Fetching the devnet genesis and its latest block both failed ` +
        `(latest block: HTTP ${res.status}).`,
    );
  }
  const block = (await res.json()) as { time?: number; slot?: number };
  const time = Number(block.time);
  const slot = Number(block.slot);
  if (!Number.isFinite(time) || !Number.isFinite(slot)) {
    throw new Error("The devnet's latest block has no usable time/slot.");
  }
  return customNetwork({
    name: "yaci-devnet",
    networkId: 0,
    magic: YACI_PROTOCOL_MAGIC,
    systemStart: (time - (slot * YACI_SLOT_LENGTH_MS) / 1000) * 1000,
    slotLengthMs: YACI_SLOT_LENGTH_MS,
    epochLength: YACI_EPOCH_LENGTH,
  });
}

/**
 * Build the provider and network config described by the environment. A Yaci
 * devnet's slot clock comes from its live genesis (it resets on restart), so
 * this is async.
 */
export async function createConnection(
  env: Pick<TraceFiEnv, "network" | "provider">,
): Promise<ChainConnection> {
  if (env.provider.kind === "yaci") {
    const provider = new YaciProvider(env.provider.baseUrl, env.provider.adminUrl);
    return {
      provider,
      network: await yaciNetworkConfig(
        env.provider.adminUrl,
        env.provider.baseUrl,
      ),
      networkId: 0,
      providerKind: "yaci",
    };
  }
  if (env.provider.kind === "utxorpc") {
    return {
      provider: new UtxoRpcProvider(
        env.provider.url,
        env.provider.apiKey,
        env.network,
      ),
      network: env.network,
      networkId: networkIdOf(env.network),
      providerKind: "utxorpc",
    };
  }
  return {
    provider: new BlockfrostProvider(env.provider.baseUrl),
    network: env.network,
    networkId: networkIdOf(env.network),
    providerKind: "blockfrost",
  };
}

/** Derive a signing Mesh wallet from a BIP-39 mnemonic. */
export async function walletFromMnemonic(
  connection: Pick<ChainConnection, "provider" | "networkId">,
  mnemonic: string,
): Promise<MeshWallet> {
  const wallet = new MeshWallet({
    networkId: connection.networkId,
    fetcher: connection.provider,
    submitter: connection.provider,
    key: { type: "mnemonic", words: mnemonic.split(/\s+/).filter(Boolean) },
  });
  await wallet.init();
  return wallet;
}

// --- Client ------------------------------------------------------------------

export type OpenedOrder = {
  order: OrderDescriptor;
  /** Derived scripts, policy id and NFT unit. */
  derived: DerivedOrder;
  /** Hash of the create transaction. */
  txHash: string;
};

export type TraceFiClientOptions = {
  connection: ChainConnection;
  wallet: MeshWallet;
  networkId?: 0 | 1;
};

/**
 * One wallet, one chain. Offers the whole protocol at the granularity a
 * backend or a CLI needs: open an operation, then release, refund or resolve it.
 *
 * Every method submits a real transaction; use `parts` from `./contract.js`
 * directly if you need to build for a CIP-30 wallet instead.
 */
export class TraceFiClient {
  readonly connection: ChainConnection;
  readonly wallet: MeshWallet;
  readonly networkId: 0 | 1;

  constructor(options: TraceFiClientOptions) {
    this.connection = options.connection;
    this.wallet = options.wallet;
    this.networkId = options.networkId ?? options.connection.networkId;
  }

  /** Build + sign + submit a transaction from contract parts. */
  async submit(parts: PartEntry[]): Promise<string> {
    const builder = new TxBuilder({
      network: this.connection.network,
      provider: this.connection.provider,
      submitter: this.connection.provider,
    });
    const built = await builder.build(parts, { payer: this.wallet });
    await built.sign({ signers: [this.wallet] });
    await built.submit();
    return built.txHash;
  }

  /** The wallet's own bech32 address (its change address). */
  address(): Promise<string> {
    return this.wallet.getChangeAddress();
  }

  /** The wallet's payment credential, for a buyer/arbiter datum field. */
  async credential(): Promise<Credential> {
    const { pubKeyHash } = deserializeAddress(await this.address());
    if (!pubKeyHash) {
      throw new Error("The wallet address has no payment key hash.");
    }
    return { kind: "key", hash: pubKeyHash };
  }

  /** The escrow script address for this network. */
  escrowAddress(): string {
    return escrowAddress(this.networkId);
  }

  /**
   * On a local Yaci devnet, fund the wallet from the built-in faucet. A no-op on
   * any other provider. `ada` is in ADA (Yaci's topup unit).
   */
  async topup(ada: number): Promise<boolean> {
    if (this.connection.providerKind !== "yaci") return false;
    const provider = this.connection.provider as YaciProvider;
    await provider.addressTopup(await this.address(), String(ada));
    return true;
  }

  /** Wait until the wallet can see `count` UTxOs (the faucet is asynchronous). */
  async waitForFunds(count = 2, timeoutMs = 120_000): Promise<UTxO[]> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const utxos = await this.wallet.getUtxos();
      if (utxos.length >= count) return utxos;
      if (Date.now() > deadline) {
        throw new Error(
          `The wallet still has ${utxos.length} UTxO(s) after ${timeoutMs} ms; ` +
            "fund it (devnet faucet or a testnet faucet) and retry.",
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 2_000));
    }
  }

  /** A pure-ADA UTxO with enough lovelace to seed an order. */
  async pickSeed(utxos?: readonly UTxO[]): Promise<UTxO> {
    const all = utxos ?? (await this.wallet.getUtxos());
    const pureAda = all
      .filter((utxo) => utxo.output.amount.every((a) => a.unit === "lovelace"))
      .sort((a, b) => lovelaceOf(b) - lovelaceOf(a));
    const seed = pureAda[0];
    if (!seed) {
      throw new Error("No pure-ADA UTxO in the wallet to use as the order seed.");
    }
    return seed;
  }

  /**
   * CU06: open an operation. Mints the order NFT and locks `terms.amount`
   * at the escrow script. The wallet must be the buyer named in `terms`.
   */
  async createOrder(
    orderId: string,
    terms: OrderTerms,
    options?: { seedUtxo?: UTxO },
  ): Promise<OpenedOrder> {
    const seedUtxo = options?.seedUtxo ?? (await this.pickSeed());
    const order: OrderDescriptor = {
      orderId: textToHex(orderId),
      seed: {
        txHash: seedUtxo.input.txHash,
        outputIndex: seedUtxo.input.outputIndex,
      },
      terms,
    };
    const derived = deriveOrder(order, this.networkId);
    const txHash = await this.submit(
      createOrderParts({ order, seedUtxo, networkId: this.networkId }),
    );
    return { order, derived, txHash };
  }

  /** All UTxOs at the escrow script. */
  escrowUtxos(): Promise<UTxO[]> {
    return this.connection.provider.fetchAddressUTxOs(this.escrowAddress());
  }

  /** Wait until the order's escrow UTxO is indexed, then return it. */
  async waitForOrder(unit: string, timeoutMs = 180_000): Promise<UTxO> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const utxo = findOrderUtxo(await this.escrowUtxos(), unit);
      if (utxo) return utxo;
      if (Date.now() > deadline) {
        throw new Error(
          `No escrow UTxO carrying ${unit} after ${timeoutMs} ms; is the create ` +
            "transaction confirmed?",
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 3_000));
    }
  }

  /** Find an order's escrow UTxO and rebuild its descriptor from the datum. */
  async findOrder(unit: string): Promise<{
    escrowUtxo: UTxO;
    order: OrderDescriptor;
    derived: DerivedOrder;
  }> {
    const utxo = findOrderUtxo(await this.escrowUtxos(), unit);
    if (!utxo) throw new Error(`No escrow UTxO carrying ${unit}.`);
    const order = orderFromUtxo(utxo, this.networkId);
    return { escrowUtxo: utxo, order, derived: deriveOrder(order, this.networkId) };
  }

  /** CU09-CU10: release the funds to the seller (buyer signs). */
  release(escrowUtxo: UTxO, order: OrderDescriptor): Promise<string> {
    return this.submit(
      releaseParts({ escrowUtxo, order, networkId: this.networkId }),
    );
  }

  /** CU11: refund the buyer after the deadline (buyer signs). */
  refund(escrowUtxo: UTxO, order: OrderDescriptor): Promise<string> {
    return this.submit(
      refundParts({ escrowUtxo, order, networkId: this.networkId }),
    );
  }

  /** CU12: the arbiter resolves the dispute (arbiter signs). */
  resolve(
    escrowUtxo: UTxO,
    order: OrderDescriptor,
    toSeller: boolean,
  ): Promise<string> {
    return this.submit(
      resolveParts({ escrowUtxo, order, toSeller, networkId: this.networkId }),
    );
  }
}

function lovelaceOf(UTxO: UTxO): number {
  const entry = UTxO.output.amount.find((asset) => asset.unit === "lovelace");
  return entry ? Number(entry.quantity) : 0;
}

/**
 * Wire up provider + wallet + contract from the environment (optionally
 * overriding the mnemonic, e.g. a backend per-user wallet).
 */
export async function createTraceFiClientFromEnv(options?: {
  env?: TraceFiEnv;
  mnemonic?: string;
}): Promise<TraceFiClient> {
  let env = options?.env;
  if (!env) {
    const loaded = loadEnv();
    if (!loaded.ok) {
      throw new Error(
        `Missing required configuration: ${loaded.missing.join(", ")}. ` +
          "See .env.example.",
      );
    }
    env = loaded.env;
  }
  const connection = await createConnection(env);
  const wallet = await walletFromMnemonic(
    connection,
    options?.mnemonic ?? env.mnemonic,
  );
  return new TraceFiClient({ connection, wallet });
}
