/**
 * HTTP API for the TraceFI escrow — the "TypeScript" layer of the architecture.
 *
 * The proposal splits responsibilities four ways: React for the participants'
 * interface, Spring Boot for business rules and persistence, TypeScript for
 * building, signing, submitting and tracking transactions, and Aiken for
 * validating funds. This module is that third layer: a small JSON server over
 * the same `TraceFiClient` the CLI uses, so the Java backend never re-implements
 * transaction construction and cannot drift from the blueprint.
 *
 *   npm run serve                     # CHAIN_API_PORT (default 4000)
 *
 *   GET  /health                      provider, network, escrow address, wallet
 *   GET  /orders                      every order currently locked in escrow
 *   GET  /orders/:unit                one order, rebuilt from its on-chain datum
 *   POST /orders                      {orderId, seller, amountAda, deadline, ...}
 *   POST /orders/:unit/release        R04-R05: pay the seller before the deadline
 *   POST /orders/:unit/refund         R06: return the funds after the deadline
 *   POST /orders/:unit/resolve        {toSeller}: the arbiter resolves a dispute
 *   POST /topup                       {ada}: fund the wallet from a devnet faucet
 *
 * The chain is decided by the shared `../.env` (see `node.ts`); nothing here
 * names a provider. Every mutating route submits a real transaction with the
 * server wallet, so it is only as safe as that wallet's key: keep it on a
 * throwaway network, and set `CHAIN_API_TOKEN` to stop anything else on the
 * machine from driving it.
 */

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

import { deserializeAddress } from "@meshsdk/core";

import {
  MIN_ESCROW_LOVELACE,
  escrowAddress,
  getBundledValidators,
  hasBundledBlueprint,
  hexToText,
  type Credential,
  type OrderTerms,
} from "./contract.js";
import {
  createTraceFiClientFromEnv,
  loadEnv,
  type TraceFiClient,
} from "./node.js";

const ADA = 1_000_000;
const PORT = Number(process.env.CHAIN_API_PORT ?? 4_000);
const TOKEN = (process.env.CHAIN_API_TOKEN ?? "").trim();

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

// --- One client, one wallet, one transaction at a time -----------------------
// A UTxO is single-use: two transactions built from the same wallet inputs at
// the same time both get rejected (or, worse, only one lands and the caller
// believes both did). Requests are therefore serialised behind this queue.
let chain: Promise<unknown> = Promise.resolve();
function exclusive<T>(operation: () => Promise<T>): Promise<T> {
  const run = chain.then(operation, operation);
  chain = run.catch(() => undefined);
  return run;
}

let client: TraceFiClient | undefined;
let networkName = "";

async function tracefi(): Promise<TraceFiClient> {
  if (!client) {
    const env = loadEnv();
    if (!env.ok) {
      throw new HttpError(
        503,
        `Chain access is not configured (missing ${env.missing.join(", ")}). See .env.example.`,
      );
    }
    networkName = env.env.network;
    client = await createTraceFiClientFromEnv({ env: env.env });
  }
  return client;
}

// --- Request/response shapes -------------------------------------------------

type Json = Record<string, unknown>;

async function readJson(req: IncomingMessage): Promise<Json> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > 64 * 1024) throw new HttpError(413, "Request body too large.");
    chunks.push(chunk as Buffer);
  }
  if (chunks.length === 0) return {};
  const text = Buffer.concat(chunks).toString("utf-8").trim();
  if (!text) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      throw new Error("not an object");
    }
    return parsed as Json;
  } catch {
    throw new HttpError(400, "Body must be a JSON object.");
  }
}

function text(body: Json, key: string): string | undefined {
  const value = body[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new HttpError(400, `"${key}" must be a string.`);
  return value.trim();
}

/** A non-negative whole number, as a bigint (lovelace, millis, …). */
function uint(body: Json, key: string): bigint | undefined {
  const raw = body[key];
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "number" && typeof raw !== "string") {
    throw new HttpError(400, `"${key}" must be a non-negative whole number.`);
  }
  if (!/^\d+$/.test(String(raw))) {
    throw new HttpError(400, `"${key}" must be a non-negative whole number.`);
  }
  return BigInt(String(raw));
}

function ada(value: bigint): string {
  return (Number(value) / ADA).toString();
}

/** A bech32/key address (its payment key) or a 28-byte key hash. */
function credential(value: string): Credential {
  if (/^[0-9a-f]{56}$/i.test(value)) return { kind: "key", hash: value.toLowerCase() };
  const { pubKeyHash } = deserializeAddress(value);
  if (!pubKeyHash) {
    throw new HttpError(400, `${value} has no payment key hash.`);
  }
  return { kind: "key", hash: pubKeyHash };
}

/** Terms for the server wallet as buyer, with the same defaults as the CLI. */
async function termsFrom(tracefi: TraceFiClient, body: Json): Promise<OrderTerms> {
  const buyer = await tracefi.credential();
  const seller = text(body, "seller");
  if (!seller) throw new HttpError(400, `"seller" is required.`);

  const amountLovelace = uint(body, "amountLovelace");
  const amountAda = text(body, "amountAda");
  let amount = amountLovelace;
  if (amount === undefined && amountAda !== undefined) {
    const parsed = Math.round(Number(amountAda) * ADA);
    if (!Number.isFinite(parsed)) throw new HttpError(400, `"amountAda" must be a number.`);
    amount = BigInt(parsed);
  }
  if (amount === undefined || amount <= 0n) {
    throw new HttpError(400, `"amountAda" (or "amountLovelace") is required.`);
  }
  if (amount < MIN_ESCROW_LOVELACE) {
    throw new HttpError(
      400,
      `An order needs at least ${ada(MIN_ESCROW_LOVELACE)} ADA (the escrow min-UTxO).`,
    );
  }

  const deadline = deadlineFrom(body);
  const arbiter = text(body, "arbiter");

  return {
    buyer,
    seller,
    refundTo: text(body, "refundTo") ?? (await tracefi.address()),
    amount,
    deadline,
    arbiter: arbiter ? credential(arbiter) : buyer,
  };
}

function deadlineFrom(body: Json): number {
  const millis = uint(body, "deadlineMillis");
  if (millis !== undefined) return Number(millis);
  const iso = text(body, "deadline");
  if (iso) {
    const parsed = Date.parse(iso);
    if (Number.isNaN(parsed)) {
      throw new HttpError(400, `"deadline" must be an ISO-8601 time or "deadlineMillis".`);
    }
    return parsed;
  }
  throw new HttpError(400, `"deadline" (ISO-8601) or "deadlineMillis" is required.`);
}

/** An order as JSON: strings only, so any client can read it without bigints. */
function orderJson(unit: string, order: {
  orderId: string;
  terms: OrderTerms;
  seed: { txHash: string; outputIndex: number };
}): Json {
  const { terms } = order;
  return {
    unit,
    orderId: hexToText(order.orderId),
    orderIdHex: order.orderId,
    buyer: `${terms.buyer.kind}:${terms.buyer.hash}`,
    seller: terms.seller,
    refundTo: terms.refundTo,
    arbiter: `${terms.arbiter.kind}:${terms.arbiter.hash}`,
    amountLovelace: terms.amount.toString(),
    amountAda: ada(terms.amount),
    deadlineMillis: terms.deadline,
    deadline: new Date(terms.deadline).toISOString(),
    seed: `${order.seed.txHash}#${order.seed.outputIndex}`,
  };
}

function utxoJson(utxo: { input: { txHash: string; outputIndex: number }; output: {
  address: string;
  amount: { unit: string; quantity: string }[];
} }): Json {
  const coin = utxo.output.amount.find((asset) => asset.unit === "lovelace");
  return {
    txHash: utxo.input.txHash,
    outputIndex: utxo.input.outputIndex,
    address: utxo.output.address,
    lovelace: coin?.quantity ?? "0",
  };
}

// --- Routes ------------------------------------------------------------------

type Route = (req: IncomingMessage, params: string[]) => Promise<Json>;

const routes: { method: string; pattern: RegExp; route: Route }[] = [
  {
    method: "GET",
    pattern: /^\/health$/,
    route: async () => {
      const t = await tracefi();
      const validators = hasBundledBlueprint() ? getBundledValidators() : undefined;
      return {
        ok: true,
        network: networkName,
        provider: t.connection.providerKind,
        networkId: t.networkId,
        escrowAddress: t.escrowAddress(),
        address: await t.address(),
        blueprint: validators ? { escrow: validators.escrow } : null,
      };
    },
  },
  {
    method: "GET",
    pattern: /^\/orders$/,
    route: () =>
      exclusive(async () => {
        const t = await tracefi();
        const utxos = await t.escrowUtxos();
        const orders: Json[] = [];
        for (const utxo of utxos) {
          const unit = utxo.output.amount.find(
            (asset) => asset.unit !== "lovelace" && asset.quantity === "1",
          )?.unit;
          if (!unit) continue;
          try {
            const found = await t.findOrder(unit);
            orders.push({
              ...orderJson(unit, found.order),
              escrow: utxoJson(found.escrowUtxo),
            });
          } catch {
            // Not an order UTxO (or an ABI this build cannot read): skip it.
          }
        }
        return { escrowAddress: t.escrowAddress(), orders };
      }),
  },
  {
    method: "GET",
    pattern: /^\/orders\/([0-9a-f]+)$/,
    route: (_req, [unit]) =>
      exclusive(async () => {
        const t = await tracefi();
        try {
          const found = await t.findOrder(unit!);
          return {
            ...orderJson(unit!, found.order),
            escrow: utxoJson(found.escrowUtxo),
          };
        } catch {
          throw new HttpError(404, `No escrow UTxO carrying ${unit}.`);
        }
      }),
  },
  {
    method: "POST",
    pattern: /^\/orders$/,
    route: async (req) =>
      exclusive(async () => {
        const body = await readJson(req);
        const orderId = text(body, "orderId");
        if (!orderId) throw new HttpError(400, `"orderId" is required.`);
        if (!/^[A-Za-z0-9_-]{1,64}$/.test(orderId)) {
          throw new HttpError(400, `"orderId" must be 1-64 of [A-Za-z0-9_-].`);
        }

        const t = await tracefi();
        const terms = await termsFrom(t, body);

        // The faucet is asynchronous and only exists on a devnet; funding here
        // keeps a fresh devnet usable without a manual top-up step.
        if (t.connection.providerKind === "yaci" && body.topup !== false) {
          await t.topup(10);
          await t.waitForFunds(2);
        }

        const opened = await t.createOrder(orderId, terms);
        return {
          unit: opened.derived.unit,
          policyId: opened.derived.policyId,
          escrowAddress: opened.derived.escrowAddress,
          txHash: opened.txHash,
          ...orderJson(opened.derived.unit, opened.order),
        };
      }),
  },
  {
    method: "POST",
    pattern: /^\/orders\/([0-9a-f]+)\/release$/,
    route: (_req, [unit]) =>
      exclusive(async () => {
        const t = await tracefi();
        const found = await findOrder(t, unit!);
        const txHash = await t.release(found.escrowUtxo, found.order);
        return { unit, txHash, action: "release", to: found.order.terms.seller };
      }),
  },
  {
    method: "POST",
    pattern: /^\/orders\/([0-9a-f]+)\/refund$/,
    route: (_req, [unit]) =>
      exclusive(async () => {
        const t = await tracefi();
        const found = await findOrder(t, unit!);
        const txHash = await t.refund(found.escrowUtxo, found.order);
        return { unit, txHash, action: "refund", to: found.order.terms.refundTo };
      }),
  },
  {
    method: "POST",
    pattern: /^\/orders\/([0-9a-f]+)\/resolve$/,
    route: async (req, [unit]) => {
      const body = await readJson(req);
      const toSeller = body.toSeller;
      if (typeof toSeller !== "boolean") {
        throw new HttpError(400, `"toSeller" must be boolean.`);
      }
      return exclusive(async () => {
        const t = await tracefi();
        const found = await findOrder(t, unit!);
        const txHash = await t.resolve(found.escrowUtxo, found.order, toSeller);
        return { unit, txHash, action: "resolve", toSeller };
      });
    },
  },
  {
    method: "POST",
    pattern: /^\/topup$/,
    route: async (req) =>
      exclusive(async () => {
        const body = await readJson(req);
        const requested = uint(body, "ada");
        const t = await tracefi();
        if (t.connection.providerKind !== "yaci") {
          throw new HttpError(409, "Only a local Yaci devnet has a faucet.");
        }
        const amount = requested === undefined ? 100 : Number(requested);
        await t.topup(amount);
        await t.waitForFunds(1);
        return { funded: true, ada: amount, address: await t.address() };
      }),
  },
];

async function findOrder(t: TraceFiClient, unit: string) {
  try {
    return await t.findOrder(unit);
  } catch {
    throw new HttpError(404, `No escrow UTxO carrying ${unit}.`);
  }
}

// --- Server ------------------------------------------------------------------

function send(res: ServerResponse, status: number, body: Json): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(payload),
    "cache-control": "no-store",
  });
  res.end(payload);
}

const server = createServer((req, res) => {
  const method = (req.method ?? "GET").toUpperCase();
  const path = (req.url ?? "/").split("?")[0]!.replace(/\/+$/, "") || "/";

  if (TOKEN && method !== "GET" && req.headers["x-chain-token"] !== TOKEN) {
    send(res, 401, { error: "Missing or wrong X-Chain-Token." });
    return;
  }

  for (const { method: routeMethod, pattern, route } of routes) {
    const match = pattern.exec(path);
    if (!match || routeMethod !== method) continue;
    route(req, match.slice(1))
      .then((body) => send(res, method === "POST" ? 201 : 200, body))
      .catch((err: unknown) => {
        const status = err instanceof HttpError ? err.status : 500;
        const message = err instanceof Error ? err.message : String(err);
        if (status >= 500) console.error(`${method} ${path} failed:`, err);
        send(res, status, { error: message });
      });
    return;
  }

  send(res, 404, { error: `No route for ${method} ${path}.` });
});

/** Fail early with a clear message instead of on the first POST. */
async function ready(): Promise<void> {
  // Validate the environment early: a clear message at boot beats a POST 503.
  const env = loadEnv();
  if (!env.ok) {
    console.warn(`Chain access not configured yet (missing ${env.missing.join(", ")});`);
    console.warn("GET /health will report 503 until .env (or .env.local) is filled in.");
  } else {
    const t = await tracefi();
    console.log(
      `Chain: ${env.env.network} via ${env.env.provider.kind}; ` +
        `wallet ${await t.address()}; escrow ${t.escrowAddress()}.`,
    );
  }
  server.listen(PORT, () => {
    console.log(`TraceFI chain API listening on http://localhost:${PORT}${TOKEN ? " (token required)" : ""}`);
  });
}

ready().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
