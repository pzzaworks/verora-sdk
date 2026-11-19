/** Base class for every error thrown by the SDK */
export class VeroraError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
  }
}

/** The client is missing configuration required for the call (wallet, API URL, contract address) */
export class ConfigurationError extends VeroraError {}

/** An argument passed to the SDK is malformed or out of range; nothing was sent */
export class InvalidArgumentError extends VeroraError {}

/** A write was attempted without a wallet client or account */
export class WalletNotConnectedError extends VeroraError {
  constructor() {
    super('A wallet client with an account is required for this call');
  }
}

/** The Verora API returned a non-success status or an unreadable body */
export class ApiError extends VeroraError {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** A Verora API request did not complete (response and body) within the configured timeout */
export class ApiTimeoutError extends VeroraError {
  constructor(
    readonly path: string,
    readonly timeoutMs: number,
  ) {
    super(`Verora API request to ${path} timed out after ${timeoutMs} ms`);
  }
}

/**
 * The RPC could not be reached or failed to answer (network error, timeout, rate limit, provider error) while
 * a write was being simulated. Nothing was sent, and nothing is known about whether the call would revert:
 * retrying later is safe. The underlying viem error is the `cause`.
 */
export class RpcTransportError extends VeroraError {}

/**
 * A transaction would revert, could not be simulated for another reason than the RPC failing (for example
 * insufficient funds), was mined but reverted, or an expected event was missing.
 * `errorName` and `errorArgs` hold the decoded Verora custom error when the revert could be decoded.
 */
export class TransactionError extends VeroraError {
  constructor(
    message: string,
    readonly errorName?: string,
    readonly errorArgs?: readonly unknown[],
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

/**
 * `failExpiredQuery` was called on a query with responses while the finalizer's grace period is still
 * running. Anyone can close the query once `opensAt` (unix seconds) has passed.
 */
export class FinalizationWindowOpenError extends TransactionError {
  constructor(
    readonly queryId: string,
    readonly opensAt: bigint,
  ) {
    super(`Query ${queryId} can only be expired by anyone after ${opensAt.toString()} (finalizer grace period)`, 'FinalizationWindowOpen', [queryId, opensAt]);
  }
}

/** Waiting for a query result exceeded the timeout */
export class QueryTimeoutError extends VeroraError {
  constructor(readonly queryId: string) {
    super(`Timed out waiting for query ${queryId}`);
  }
}

/** Encrypting or decrypting a payload failed */
export class EncryptionError extends VeroraError {}

/**
 * An encrypted response is bound to a different chain, QueryConsumer, query, or agent than the one it was
 * read for, e.g. an agent submitted a ciphertext copied from another query. Never show its content.
 */
export class EncryptionContextMismatchError extends EncryptionError {
  constructor() {
    super('Encrypted response is bound to a different query, agent, chain, or QueryConsumer');
  }
}

/** An agent protocol request or response is malformed */
export class AgentProtocolError extends VeroraError {}

/** Why `verifyAgentQueryRequest` rejected a request */
export type AgentRequestRejection =
  | 'chain_mismatch'
  | 'query_consumer_mismatch'
  | 'query_not_found'
  | 'requester_mismatch'
  | 'query_type_mismatch'
  | 'query_data_mismatch'
  | 'deadline_mismatch'
  | 'agent_not_assigned'
  | 'query_not_open'
  | 'deadline_passed';

/**
 * An agent request does not match an open on-chain query assigned to the agent. Never sign it.
 * Extends `AgentProtocolError`, so handlers that answer protocol errors with 400 cover it too.
 */
export class AgentRequestRejectedError extends AgentProtocolError {
  constructor(
    readonly reason: AgentRequestRejection,
    message: string,
  ) {
    super(message);
  }
}
