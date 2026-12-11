/**
 * Runnable entry point for `just dev` / `npm start` and the protocol commands.
 *
 *   npm start                     # status: blueprint + environment readiness
 *   npx tsx src/cli.ts address
 *   npx tsx src/cli.ts create TF_ORDER_000001 \
 *       --seller addr_test1... --amount 25 --deadline 2026-12-31T23:59:59Z
 *   npx tsx src/cli.ts show     <unit>
 *   npx tsx src/cli.ts release  <unit>
 *   npx tsx src/cli.ts refund   <unit>
 *   npx tsx src/cli.ts resolve  <unit> --to seller|buyer
 *
 * `<unit>` is the order NFT unit printed by `create` (policy id + asset name).
 * Resolution commands rebuild the order from the on-chain datum, so no local
 * state is needed: anyone who can read the chain can act on an order.
 */

import { deserializeAddress } from "@meshsdk/core";

import {
  MIN_ESCROW_LOVELACE,
  escrowAddress,
  getBundledValidators,
  hasBundledBlueprint,
  hexToText,
  type Credential,
  type OrderDescriptor,
  type OrderTerms,
} from "./contract.js";
import {
  createTraceFiClientFromEnv,
  loadEnv,
  type TraceFiClient,
} from "./node.js";

const ADA = 1_000_000;

function usage(): string {
  return [
    "usage:",
    "  address",
    "  create <orderId> --seller <address> --amount <ada> --deadline <iso|ms> [--arbiter <address|keyhash>] [--refund-to <address>]",
    "  show <unit>",
    "  release <unit>",
    "  refund <unit>",
    "  resolve <unit> --to seller|buyer",
  ].join("\n");
}

/** `--flag value` pairs, with the remaining words as positionals. */
function parseArgs(args: readonly string[]): {
  positional: string[];
  flags: Map<string, string>;
  booleans: Set<string>;
} {
  const positional: string[] = [];
  const flags = new Map<string, string>();
  const booleans = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const name = arg.slice(2);
    const next = args[i + 1];
    if (next === undefined || next.startsWith("--")) booleans.add(name);
    else {
      flags.set(name, next);
      i++;
    }
  }
  return { positional, flags, booleans };
}

function requireFlag(flags: Map<string, string>, name: string): string {
  const value = flags.get(name);
  if (value === undefined) throw new Error(`Missing --${name}.\n${usage()}`);
  return value;
}

/** An arbiter is either a bech32/key address (its payment key signs) or a key hash. */
function credentialFrom(value: string): Credential {
  if (/^[0-9a-fA-F]{56}$/.test(value)) {
    return { kind: "key", hash: value.toLowerCase() };
  }
  // A script address would need its approving script to authorize; this CLI
  // only supports key credentials, which is what `deserializeAddress` reports.
  return { kind: "key", hash: paymentKeyHash(value) };
}

function paymentKeyHash(address: string): string {
  const { pubKeyHash } = deserializeAddress(address);
  if (!pubKeyHash) throw new Error(`${address} has no payment key hash.`);
  return pubKeyHash;
}

function parseDeadline(value: string): number {
  if (/^\d+$/.test(value)) return Number(value);
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) {
    throw new Error(`Cannot read --deadline "${value}" as ISO time or ms.`);
  }
  return ms;
}

function parseAmount(value: string): bigint {
  const amount = Math.round(Number(value) * ADA);
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error(`Cannot read --amount "${value}" as ADA.`);
  }
  if (BigInt(amount) < MIN_ESCROW_LOVELACE) {
    throw new Error(
      `An order needs at least ${Number(MIN_ESCROW_LOVELACE) / ADA} ADA ` +
        "(the escrow output's min-UTxO).",
    );
  }
  return BigInt(amount);
}

async function termsFrom(
  client: TraceFiClient,
  flags: Map<string, string>,
): Promise<OrderTerms> {
  const buyer = await client.credential();
  const seller = requireFlag(flags, "seller");
  return {
    buyer,
    seller,
    refundTo: flags.get("refund-to") ?? (await client.address()),
    amount: parseAmount(requireFlag(flags, "amount")),
    deadline: parseDeadline(requireFlag(flags, "deadline")),
    arbiter: flags.get("arbiter")
      ? credentialFrom(flags.get("arbiter")!)
      : buyer,
  };
}

function printOrder(order: OrderDescriptor, unit: string, escrow: string): void {
  const { terms } = order;
  console.log(`  order id:  ${hexToText(order.orderId)} (${order.orderId})`);
  console.log(`  unit:      ${unit}`);
  console.log(`  escrow:    ${escrow}`);
  console.log(`  amount:    ${Number(terms.amount) / ADA} ADA`);
  console.log(
    `  deadline:  ${new Date(terms.deadline).toISOString()} (${terms.deadline})`,
  );
  console.log(`  seller:    ${terms.seller}`);
  console.log(`  refund to: ${terms.refundTo}`);
  console.log(`  buyer:     ${terms.buyer.kind}:${terms.buyer.hash}`);
  console.log(`  arbiter:   ${terms.arbiter.kind}:${terms.arbiter.hash}`);
  console.log(`  seed:      ${order.seed.txHash}#${order.seed.outputIndex}`);
}

async function client(): Promise<TraceFiClient> {
  const env = loadEnv();
  if (!env.ok) {
    throw new Error(
      `Missing required configuration: ${env.missing.join(", ")}. See .env.example.`,
    );
  }
  return createTraceFiClientFromEnv({ env: env.env });
}

function printStatus(): void {
  if (!hasBundledBlueprint()) {
    console.log("No blueprint bundled.");
    console.log("Build the on-chain component first:  just -f ../on-chain/Justfile build");
    return;
  }
  const { escrow, orderPolicy } = getBundledValidators();
  console.log("Bundled on-chain blueprint:");
  console.log(`  escrow       (spend): ${escrow.length} hex chars`);
  console.log(`  order_policy (mint):  ${orderPolicy.length} hex chars`);
  console.log(`  escrow address:       ${escrowAddress(0)}`);
  console.log("");

  const env = loadEnv();
  if (env.ok) {
    console.log(`Environment ready (${env.env.network}, ${env.env.provider.kind}).`);
  } else {
    console.log("To submit transactions, set the following (see .env.example):");
    for (const key of env.missing) console.log(`  - ${key}`);
  }
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  const args = parseArgs(rest);

  switch (command) {
    case undefined:
    case "status":
      printStatus();
      return;

    case "address": {
      const tracefi = await client();
      console.log(await tracefi.address());
      console.log(`escrow: ${tracefi.escrowAddress()}`);
      return;
    }

    case "create": {
      const [orderId] = args.positional;
      if (!orderId) throw new Error(`Missing <orderId>.\n${usage()}`);
      const tracefi = await client();
      const terms = await termsFrom(tracefi, args.flags);

      const topped = await tracefi.topup(10);
      if (topped) {
        console.log("Funded the wallet from the devnet faucet.");
        await tracefi.waitForFunds(2);
      }

      const opened = await tracefi.createOrder(orderId, terms);
      console.log(`Order "${orderId}" created in ${opened.txHash}.`);
      printOrder(opened.order, opened.derived.unit, opened.derived.escrowAddress);
      console.log("\nWait for confirmation, then resolve it with:");
      console.log(`  npx tsx src/cli.ts release ${opened.derived.unit}`);
      console.log(`  npx tsx src/cli.ts refund  ${opened.derived.unit}`);
      return;
    }

    case "show": {
      const unit = args.positional[0];
      if (!unit) throw new Error(`Missing <unit>.\n${usage()}`);
      const tracefi = await client();
      const found = await tracefi.findOrder(unit);
      console.log(`Order at ${found.escrowUtxo.input.txHash}#${found.escrowUtxo.input.outputIndex}:`);
      printOrder(found.order, unit, found.derived.escrowAddress);
      return;
    }

    case "release": {
      const unit = args.positional[0];
      if (!unit) throw new Error(`Missing <unit>.\n${usage()}`);
      const tracefi = await client();
      const { escrowUtxo, order } = await tracefi.findOrder(unit);
      const txHash = await tracefi.release(escrowUtxo, order);
      console.log(`Released ${Number(order.terms.amount) / ADA} ADA to the seller in ${txHash}.`);
      return;
    }

    case "refund": {
      const unit = args.positional[0];
      if (!unit) throw new Error(`Missing <unit>.\n${usage()}`);
      const tracefi = await client();
      const { escrowUtxo, order } = await tracefi.findOrder(unit);
      const txHash = await tracefi.refund(escrowUtxo, order);
      console.log(`Refunded ${Number(order.terms.amount) / ADA} ADA to the buyer in ${txHash}.`);
      return;
    }

    case "resolve": {
      const unit = args.positional[0];
      if (!unit) throw new Error(`Missing <unit>.\n${usage()}`);
      const to = args.flags.get("to");
      if (to !== "seller" && to !== "buyer") {
        throw new Error(`--to must be "seller" or "buyer".\n${usage()}`);
      }
      const tracefi = await client();
      const { escrowUtxo, order } = await tracefi.findOrder(unit);
      const txHash = await tracefi.resolve(escrowUtxo, order, to === "seller");
      console.log(`Arbiter resolved the order in favour of the ${to} in ${txHash}.`);
      return;
    }

    default:
      throw new Error(`Unknown command "${command}".\n${usage()}`);
  }
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
