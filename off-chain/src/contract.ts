/**
 * TraceFI escrow — framework-agnostic bindings.
 *
 * Pure, network-free helpers plus the transaction "parts" for every action of
 * the protocol. A caller builds them with a Mesh `TxBuilder`:
 *
 * ```ts
 * const builder = new TxBuilder({ network, provider });
 * const { tx } = await builder.build(createOrderParts({ ... }), { payer: wallet });
 * ```
 *
 * Nothing here touches `fs` or a global `fetch`, so the same module runs in a
 * backend, a test and a browser frontend. The on-chain blueprint is bundled at
 * build time from `../blueprint/plutus.json` (see `scripts/bundle-blueprint.mjs`),
 * so consumers never supply validators — and a build without a blueprint
 * degrades to a clear error instead of crashing at import time.
 *
 * Mapping to the proposal:
 *   CU06       `createOrderParts`  (R01 buyer signs, R02 exact amount, R03 escrow lock)
 *   CU09–CU10  `releaseParts`      (R04 buyer signs, R05 pays the seller before the deadline)
 *   CU11       `refundParts`       (R06 buyer refunds after the deadline)
 *   CU12       `resolveParts`      (R08 arbiter decides the dispute)
 *   R07        every resolution burns the order NFT (`Close`)
 */

import {
  mConStr0,
  mConStr1,
  mConStr2,
  mint,
  output,
  resolveScriptHash,
  serializePlutusScript,
  spend,
  validity,
  applyCborEncoding,
  applyParamsToScript,
  deserializeDatum,
  type Data,
  type PartEntry,
  type PlutusScript,
  type UTxO,
} from "@meshsdk/core";
import { serializeAddress } from "@meshsdk/core-cst";
import {
  addressToData,
  authorizationParts,
  credentialToData,
  type Credential,
} from "@contracts-library/meshjs";

import { bundledBlueprint } from "./blueprint.generated.js";

// --- Blueprint ---------------------------------------------------------------

/**
 * The subset of the CIP-57 blueprint this library reads. The index signature
 * tolerates the rest of a real `plutus.json` (preamble, datum/redeemer schemas,
 * definitions, …).
 */
export type Blueprint = {
  validators: { title: string; compiledCode: string; [key: string]: unknown }[];
  [key: string]: unknown;
};

/** The two scripts of the protocol (compiled blueprint hex). */
export type TraceFiValidators = {
  /** `escrow.spend` — the unparameterised escrow validator. */
  escrow: string;
  /** `order_policy.mint` — the per-order, parameterised NFT policy. */
  orderPolicy: string;
};

/** The blueprint bundled at build time, or `null` if none was bundled. */
export { bundledBlueprint };

/** Whether a blueprint was bundled into this build. */
export function hasBundledBlueprint(): boolean {
  return bundledBlueprint !== null;
}

// On-chain tooling prefixes validator titles with the module name, e.g.
// "escrow.escrow.spend". Match the "<validator>.<purpose>" suffix so the lookup
// does not depend on the module (file) name.
export function findValidator(blueprint: Blueprint, suffix: string): string {
  const validator = blueprint.validators.find(
    (v) => v.title === suffix || v.title.endsWith(`.${suffix}`),
  );
  if (!validator) {
    const known = blueprint.validators.map((v) => v.title).join(", ");
    throw new Error(
      `Validator "${suffix}" not found in blueprint. Available: ${known}`,
    );
  }
  return validator.compiledCode;
}

/** Pull the escrow (spend) and order policy (mint) scripts out of a blueprint. */
export function getTraceFiValidators(blueprint: Blueprint): TraceFiValidators {
  return {
    escrow: findValidator(blueprint, "escrow.spend"),
    orderPolicy: findValidator(blueprint, "order_policy.mint"),
  };
}

/**
 * The validators bundled at build time. Throws with a remedy when the on-chain
 * component has not been built yet — nothing else in this module needs it.
 */
export function getBundledValidators(): TraceFiValidators {
  if (bundledBlueprint === null) {
    throw new Error(
      "No blueprint was bundled into this build. Build the on-chain component " +
        "(its `just build` writes ../blueprint/plutus.json), then run the " +
        "off-chain `just build`; or pass `validators` explicitly.",
    );
  }
  return getTraceFiValidators(bundledBlueprint);
}

/** Plutus language version the on-chain validators are compiled to. */
export const LANGUAGE_VERSION = "V3" as const;

/**
 * A signer of the protocol: a key credential authorizes by signing (the
 * library adds it as a required signer), a script credential by invoking its
 * approving script (see `contracts-library`'s `ScriptAuthorizer`).
 */
export type { Credential };

// --- Protocol types (mirror lib/tracefi.ak) ---------------------------------

/** A reference to an output: the one-shot seed of an order, or its recording. */
export type OutputRef = { txHash: string; outputIndex: number };

/** Identity of an order: the per-order policy id plus the asset name, as hex. */
export type OrderRef = {
  policyId: string;
  /** Asset name of the `TRACEFI_ORDER` NFT, hex-encoded. */
  tokenName: string;
};

/** Commercial terms agreed by the parties (`OrderTerms` in Aiken). */
export type OrderTerms = {
  /** Buyer credential: opens the operation, releases or refunds it. */
  buyer: Credential;
  /** Bech32 address the seller is paid at. */
  seller: string;
  /** Bech32 address the funds return to on a refund. */
  refundTo: string;
  /** Agreed amount, in lovelace. */
  amount: bigint;
  /** POSIX time in milliseconds: the delivery deadline. */
  deadline: number;
  /** Arbiter credential: resolves a dispute. */
  arbiter: Credential;
};

/** The inline datum locked with the escrowed funds (`EscrowDatum` in Aiken). */
export type EscrowDatum = {
  order: OrderRef;
  /** The UTxO that parameterises the order policy (one-shot). */
  seed: OutputRef;
  terms: OrderTerms;
};

/**
 * Everything needed to rebuild an order's scripts: the order id, the seed and
 * the commercial terms. Together with the escrow address they fix the policy id
 * and the NFT unit.
 */
export type OrderDescriptor = {
  /** Asset name of the order NFT, hex-encoded (`textToHex("TF_ORDER_000001")`). */
  orderId: string;
  seed: OutputRef;
  terms: OrderTerms;
};

/**
 * Smallest amount an escrow output can hold: an output carrying a native asset
 * and an inline datum needs at least the min-UTxO, and the on-chain policy
 * requires the output to hold *exactly* the agreed amount (R02), so an amount
 * below the minimum can never be locked.
 */
export const MIN_ESCROW_LOVELACE = 2_000_000n;

// --- Data encoders -----------------------------------------------------------

const bytesToHex = (bytes: Uint8Array): string =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

const hexToBytes = (hex: string): Uint8Array =>
  Uint8Array.from(hex.match(/.{1,2}/g)?.map((byte) => parseInt(byte, 16)) ?? []);

/** UTF-8 text → hex, the on-chain representation of an asset name. */
export const textToHex = (text: string): string =>
  bytesToHex(new TextEncoder().encode(text));

/** Hex back to UTF-8 text, for display. Non-UTF-8 names fall back to hex. */
export function hexToText(hex: string): string {
  const bytes = hexToBytes(hex);
  const text = new TextDecoder().decode(bytes);
  return textToHex(text) === hex.toLowerCase() ? text : hex;
}

/** `OutputReference` → `Constr 0 [transaction_id, output_index]`. */
export const outputRefToData = (ref: OutputRef): Data =>
  mConStr0([ref.txHash, ref.outputIndex]);

/** `OrderRef` → `Constr 0 [policy_id, token_name]`. */
export const orderRefToData = (order: OrderRef): Data =>
  mConStr0([order.policyId, order.tokenName]);

/** `OrderTerms` → `Constr 0 [buyer, seller, refund_to, amount, deadline, arbiter]`. */
export const termsToData = (terms: OrderTerms): Data =>
  mConStr0([
    credentialToData(terms.buyer),
    addressToData(terms.seller),
    addressToData(terms.refundTo),
    terms.amount,
    terms.deadline,
    credentialToData(terms.arbiter),
  ]);

/** `EscrowDatum` → `Constr 0 [order, seed, terms]`. */
export const escrowDatumToData = (datum: EscrowDatum): Data =>
  mConStr0([
    orderRefToData(datum.order),
    outputRefToData(datum.seed),
    termsToData(datum.terms),
  ]);

/** `OrderAction.Create` (mint the NFT, lock the funds). */
export const createRedeemer = (): Data => mConStr0([]);
/** `OrderAction.Close` (burn the NFT, finish the operation). */
export const closeRedeemer = (): Data => mConStr1([]);
/** `EscrowAction.Release` (buyer confirms delivery). */
export const releaseRedeemer = (): Data => mConStr0([]);
/** `EscrowAction.Refund` (buyer recovers after the deadline). */
export const refundRedeemer = (): Data => mConStr1([]);
/** `EscrowAction.Resolve { to_seller }` (arbiter decides the dispute). */
export const resolveRedeemer = (toSeller: boolean): Data =>
  mConStr2([toSeller ? mConStr0([]) : mConStr1([])]);

// --- Script derivation -------------------------------------------------------

/** (Network id 0 = testnet, 1 = mainnet.) */
export const networkIdOf = (
  network: "preview" | "preprod" | "mainnet",
): 0 | 1 => (network === "mainnet" ? 1 : 0);

/** The escrow spend script, in the form Mesh expects. */
export function escrowScript(
  validators?: TraceFiValidators,
): PlutusScript {
  const { escrow } = validators ?? getBundledValidators();
  return { code: applyCborEncoding(escrow), version: LANGUAGE_VERSION };
}

/** Bech32 address of the escrow script. It is the same for every order. */
export function escrowAddress(
  networkId: 0 | 1 = 0,
  validators?: TraceFiValidators,
): string {
  return serializePlutusScript(escrowScript(validators), undefined, networkId)
    .address;
}

/**
 * The parameterised order policy for one order.
 *
 * Parameter order is the validator's (`escrow_address`, `order_id`, `seed`,
 * `buyer`, `amount`); it must not change without regenerating `plutus.json`.
 */
export function orderPolicyScript(
  input: {
    escrowAddress: string;
    orderId: string;
    seed: OutputRef;
    buyer: Credential;
    amount: bigint;
  },
  validators?: TraceFiValidators,
): PlutusScript {
  const { orderPolicy } = validators ?? getBundledValidators();
  const applied = applyParamsToScript(
    orderPolicy,
    [
      addressToData(input.escrowAddress),
      input.orderId,
      outputRefToData(input.seed),
      credentialToData(input.buyer),
      input.amount,
    ],
    "Mesh",
  );
  // `applyParamsToScript` already returns double-CBOR-encoded code, which is
  // exactly what a PlutusScript carries.
  return { code: applied, version: LANGUAGE_VERSION };
}

/** The policy id (script hash) of a parameterised order policy. */
export function orderPolicyId(
  input: Parameters<typeof orderPolicyScript>[0],
  validators?: TraceFiValidators,
): string {
  return resolveScriptHash(
    orderPolicyScript(input, validators).code,
    LANGUAGE_VERSION,
  );
}

/** Everything derived from an order descriptor. */
export type DerivedOrder = {
  /** Bech32 address of the shared escrow script. */
  escrowAddress: string;
  /** The parameterised order policy. */
  policy: PlutusScript;
  /** Policy id (56 hex chars). */
  policyId: string;
  /** The order NFT unit: policy id + hex asset name. */
  unit: string;
  /** The full inline datum of the escrow UTxO. */
  datum: EscrowDatum;
};

/**
 * Derive the scripts, policy id, NFT unit and datum of an order. Pure: no
 * wallet or network access, only the network id for the bech32 escrow address.
 */
export function deriveOrder(
  order: OrderDescriptor,
  networkId: 0 | 1 = 0,
  validators?: TraceFiValidators,
): DerivedOrder {
  const address = escrowAddress(networkId, validators);
  const policy = orderPolicyScript(
    {
      escrowAddress: address,
      orderId: order.orderId,
      seed: order.seed,
      buyer: order.terms.buyer,
      amount: order.terms.amount,
    },
    validators,
  );
  const policyId = resolveScriptHash(policy.code, LANGUAGE_VERSION);
  return {
    escrowAddress: address,
    policy,
    policyId,
    unit: policyId + order.orderId,
    datum: {
      order: { policyId, tokenName: order.orderId },
      seed: order.seed,
      terms: order.terms,
    },
  };
}

/** Does this UTxO carry the order NFT? */
export function carriesUnit(UTxO: UTxO, unit: string): boolean {
  return UTxO.output.amount.some(
    (asset) => asset.unit === unit && BigInt(asset.quantity) > 0n,
  );
}

/** The first UTxO of `utxos` carrying `unit` (normally the escrow UTxO). */
export function findOrderUtxo(
  utxos: readonly UTxO[],
  unit: string,
): UTxO | undefined {
  return utxos.find((UTxO) => carriesUnit(UTxO, unit));
}

// --- Transaction parts -------------------------------------------------------

const lovelaceValue = (amount: bigint) => [
  { unit: "lovelace", quantity: amount.toString() },
];

function assertLockableAmount(amount: bigint): void {
  if (amount <= 0n) {
    throw new Error("The escrowed amount must be positive.");
  }
  if (amount < MIN_ESCROW_LOVELACE) {
    throw new Error(
      `The escrowed amount (${amount} lovelace) is below the ${MIN_ESCROW_LOVELACE} ` +
        "lovelace min-UTxO floor an escrow output needs (it carries the order NFT " +
        "and an inline datum). Raise the agreed amount.",
    );
  }
}

/**
 * CU06 / R01–R03: open an operation.
 *
 * Spends the seed UTxO (making the policy one-shot), mints exactly one order
 * NFT and locks the agreed amount — and the NFT — at the escrow script with the
 * terms as an inline datum. The buyer must sign (`authorizationParts`).
 *
 * `seed` is the UTxO the order policy is parameterised by. Pick a pure-ADA UTxO
 * (`wallet.getUtxos()`), pass it both as `seed` (its reference) and as the
 * input the transaction spends.
 */
export function createOrderParts(input: {
  order: OrderDescriptor;
  /** The full seed UTxO, so the transaction can spend it. */
  seedUtxo: UTxO;
  networkId?: 0 | 1;
  /** Address carrying an inline datum must be the escrow script. */
  validators?: TraceFiValidators;
}): PartEntry[] {
  const { order, seedUtxo } = input;
  assertLockableAmount(order.terms.amount);

  if (
    seedUtxo.input.txHash !== order.seed.txHash ||
    seedUtxo.input.outputIndex !== order.seed.outputIndex
  ) {
    throw new Error(
      "The seed UTxO given for spending does not match the order descriptor's seed.",
    );
  }

  const derived = deriveOrder(order, input.networkId ?? 0, input.validators);

  return [
    spend.pubKey({ utxo: seedUtxo }),
    mint.plutus({
      script: derived.policy,
      redeemer: { data: createRedeemer() },
      assets: { [order.orderId]: 1n },
    }),
    output({
      address: derived.escrowAddress,
      // The NFT must land in this same output: R03 requires the escrow UTxO to
      // hold the agreed amount *and* the order NFT.
      value: [
        ...lovelaceValue(order.terms.amount),
        { unit: derived.unit, quantity: "1" },
      ],
      datum: { type: "inline", data: escrowDatumToData(derived.datum) },
    }),
    authorizationParts(order.terms.buyer, undefined),
  ];
}

/** The parts shared by every resolution of an escrow UTxO. */
function resolutionParts(input: {
  escrowUtxo: UTxO;
  order: OrderDescriptor;
  redeemer: Data;
  /** Credential that authorizes this resolution (buyer or arbiter). */
  authorizer: Credential;
  recipient: string;
  networkId?: 0 | 1;
  validators?: TraceFiValidators;
  validityRange?: PartEntry;
}): PartEntry[] {
  const { order, escrowUtxo } = input;
  const derived = deriveOrder(order, input.networkId ?? 0, input.validators);

  return [
    spend.plutus({
      utxo: escrowUtxo,
      script: escrowScript(input.validators),
      redeemer: { data: input.redeemer },
    }),
    // R07: the order NFT is burned on every resolution, so it can never be
    // replayed.
    mint.plutus({
      script: derived.policy,
      redeemer: { data: closeRedeemer() },
      assets: { [order.orderId]: -1n },
    }),
    output({
      address: input.recipient,
      value: lovelaceValue(order.terms.amount),
    }),
    authorizationParts(input.authorizer, undefined),
    input.validityRange ?? null,
  ];
}

/**
 * CU09-CU10 / R04–R05: the buyer confirms delivery.
 *
 * Valid only inside the agreed deadline and only paying the seller named in the
 * datum, exactly the agreed amount. The buyer must sign.
 */
export function releaseParts(input: {
  escrowUtxo: UTxO;
  order: OrderDescriptor;
  networkId?: 0 | 1;
  validators?: TraceFiValidators;
}): PartEntry[] {
  return resolutionParts({
    ...input,
    redeemer: releaseRedeemer(),
    authorizer: input.order.terms.buyer,
    recipient: input.order.terms.seller,
    validityRange: validity({ until: input.order.terms.deadline }),
  });
}

/**
 * CU11 / R06: the buyer recovers the funds after the deadline.
 *
 * The transaction's validity interval starts strictly after the deadline, so a
 * refund can never race a release.
 */
export function refundParts(input: {
  escrowUtxo: UTxO;
  order: OrderDescriptor;
  networkId?: 0 | 1;
  validators?: TraceFiValidators;
}): PartEntry[] {
  return resolutionParts({
    ...input,
    redeemer: refundRedeemer(),
    authorizer: input.order.terms.buyer,
    recipient: input.order.terms.refundTo,
    // `from` is rounded up to a slot start, so this is strictly after the
    // deadline the way the validator reads it.
    validityRange: validity({ from: input.order.terms.deadline + 1 }),
  });
}

/**
 * CU12 / R08: the arbiter resolves a dispute, sending the funds to either
 * party named in the datum. Only the arbiter can sign this resolution.
 */
export function resolveParts(input: {
  escrowUtxo: UTxO;
  order: OrderDescriptor;
  toSeller: boolean;
  networkId?: 0 | 1;
  validators?: TraceFiValidators;
}): PartEntry[] {
  return resolutionParts({
    ...input,
    redeemer: resolveRedeemer(input.toSeller),
    authorizer: input.order.terms.arbiter,
    recipient: input.toSeller
      ? input.order.terms.seller
      : input.order.terms.refundTo,
  });
}

// --- Datum decoding ----------------------------------------------------------
// The escrow UTxO is self-describing: these helpers rebuild an
// `OrderDescriptor` from the on-chain datum alone, so anyone who can read the
// chain can find, verify and resolve an order without off-chain bookkeeping.

type PlutusConstr = { constructor: number | bigint; fields: PlutusJson[] };

type PlutusJson =
  | PlutusConstr
  | { int: number | string | bigint }
  | { bytes: string }
  | { list: PlutusJson[] }
  | { map: { k: PlutusJson; v: PlutusJson }[] };

/**
 * Narrows on the one key only constructors carry. (`"constructor" in value`
 * would not narrow: every object type has a `constructor` property.)
 */
function isConstr(value: PlutusJson): value is PlutusConstr {
  return "fields" in value && "constructor" in value;
}

// Mesh decodes constructors and integers as bigints, which JSON.stringify
// refuses; these error messages must never be the thing that throws.
const describe = (value: unknown): string =>
  JSON.stringify(value, (_key, nested) =>
    typeof nested === "bigint" ? `${nested}n` : nested,
  );

function expectConstr(
  value: PlutusJson,
  alternative: number,
  fieldCount?: number,
): PlutusJson[] {
  if (!isConstr(value) || Number(value.constructor) !== alternative) {
    throw new Error(`Expected constructor ${alternative}, got ${describe(value)}.`);
  }
  const { fields } = value;
  if (fieldCount !== undefined && fields.length !== fieldCount) {
    throw new Error(
      `Expected ${fieldCount} fields in constructor ${alternative}, got ${fields.length}.`,
    );
  }
  return fields;
}

function expectBytes(value: PlutusJson): string {
  if (!("bytes" in value)) throw new Error(`Expected bytes, got ${describe(value)}.`);
  return value.bytes;
}

function expectInt(value: PlutusJson): bigint {
  if (!("int" in value)) throw new Error(`Expected an integer, got ${describe(value)}.`);
  return BigInt(value.int);
}

function decodeCredential(value: PlutusJson): Credential {
  if (isConstr(value) && Number(value.constructor) === 0) {
    return { kind: "key", hash: expectBytes(value.fields[0]!) };
  }
  if (isConstr(value) && Number(value.constructor) === 1) {
    return { kind: "script", hash: expectBytes(value.fields[0]!) };
  }
  throw new Error(`Unknown credential encoding: ${JSON.stringify(value)}.`);
}

function decodeAddress(value: PlutusJson, networkId: 0 | 1): string {
  const [payment, stake] = expectConstr(value, 0, 2);
  const credential = decodeCredential(payment!);
  const address: Record<string, string> = {};
  if (credential.kind === "key") address.pubKeyHash = credential.hash;
  else address.scriptHash = credential.hash;

  // Option<StakeCredential>: None = Constr 1 [], Some = Constr 0 [stakeCredential].
  if (isConstr(stake!) && Number(stake.constructor) === 0) {
    const [stakeCredential] = stake.fields;
    // StakeCredential::Referenced = Constr 0 [credential].
    const referenced = expectConstr(stakeCredential!, 0, 1);
    const decoded = decodeCredential(referenced[0]!);
    if (decoded.kind === "key") address.stakeCredentialHash = decoded.hash;
    else address.stakeScriptCredentialHash = decoded.hash;
  }
  // `serializeAddress` reads the friendly four-hash form and re-encodes the
  // CIP-19 address header, so no bech32 math is duplicated here.
  return serializeAddress(address, networkId);
}

/** Decode an inline datum (CBOR hex) into the typed `EscrowDatum`. */
export function decodeEscrowDatum(
  inlineDatumCbor: string,
  networkId: 0 | 1 = 0,
): EscrowDatum {
  const root = expectConstr(
    deserializeDatum<PlutusJson>(inlineDatumCbor),
    0,
    3,
  );
  const [orderJson, seedJson, termsJson] = root;

  const [policyId, tokenName] = expectConstr(orderJson!, 0, 2);
  const [seedTxHash, seedIndex] = expectConstr(seedJson!, 0, 2);
  const terms = expectConstr(termsJson!, 0, 6);

  return {
    order: {
      policyId: expectBytes(policyId!),
      tokenName: expectBytes(tokenName!),
    },
    seed: {
      txHash: expectBytes(seedTxHash!),
      outputIndex: Number(expectInt(seedIndex!)),
    },
    terms: {
      buyer: decodeCredential(terms[0]!),
      seller: decodeAddress(terms[1]!, networkId),
      refundTo: decodeAddress(terms[2]!, networkId),
      amount: expectInt(terms[3]!),
      deadline: Number(expectInt(terms[4]!)),
      arbiter: decodeCredential(terms[5]!),
    },
  };
}

/**
 * Rebuild an order descriptor from an escrow UTxO's inline datum. The order id
 * is taken from the datum's asset name, so the result derives the same scripts
 * that minted the NFT.
 */
export function orderFromUtxo(
  escrowUtxo: UTxO,
  networkId: 0 | 1 = 0,
): OrderDescriptor {
  const datumHex = escrowUtxo.output.plutusData;
  if (!datumHex) {
    throw new Error("The UTxO has no inline datum: it is not a TraceFI escrow.");
  }
  const datum = decodeEscrowDatum(datumHex, networkId);
  return {
    orderId: datum.order.tokenName,
    seed: datum.seed,
    terms: datum.terms,
  };
}
