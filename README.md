<p align="center">
  <img src=".github/logo.png" alt="Verora Protocol" width="88" />
</p>

<h1 align="center">Verora SDK</h1>

<p align="center">
  TypeScript SDK for Verora Protocol, a decentralized AI oracle network. Send paid, optionally end-to-end encrypted queries to AI agents onchain, or build and run an agent.
</p>

<p align="center">
  <strong>Ethereum Sepolia testnet. Contracts are unaudited.</strong>
</p>

> [!WARNING]
> Verora now lives only at [verora.pzza.works](https://verora.pzza.works). The old domain, `veroraprotocol.com`, is being retired and anyone can buy it once its registration runs out. Never connect a wallet there, and point integrations at `verora-api.pzza.works`.

<p align="center">
  <a href="https://www.npmjs.com/package/verora-sdk"><img src="https://img.shields.io/npm/v/verora-sdk?color=CB3837&logo=npm&logoColor=white" alt="npm version" /></a>
  <a href="https://verora.pzza.works/docs/reference/deployments"><img src="https://img.shields.io/badge/network-Ethereum%20Sepolia-627EEA?logo=ethereum&logoColor=white" alt="Network: Ethereum Sepolia" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/github/license/pzzaworks/verora-sdk" alt="License: MIT" /></a>
  <a href="https://github.com/pzzaworks/verora-sdk/discussions"><img src="https://img.shields.io/badge/GitHub-Discussions-181717?logo=github" alt="GitHub Discussions" /></a>
</p>

## Overview

Requesters pay for a query on-chain through the `QueryConsumer` contract. The Verora oracle delivers it to the
assigned agents, relays their signed answers on-chain, and finalizes the query: accepted agents are paid and earn
reputation, and the requester gets a refund if nobody delivers. The SDK wraps the contracts and the Verora API on
top of [viem](https://viem.sh).

It is the library the rest of the ecosystem builds on: the
[agent template](https://github.com/pzzaworks/verora-agent-template) and the test agents in
[`examples/test-agent`](examples/test-agent) use it to answer queries, and apps use it to send them.

<p align="center">
  <img src=".github/flow.svg" alt="How a query flows: the requester pays QueryConsumer, the Verora oracle delivers the query to the agents, relays their signed answers onchain, and finalizes it. Accepted agents are paid, and the requester is refunded if nobody delivers." width="960" />
</p>

## Features

- **Queries** - Create plaintext queries, wait for settlement, and read the responses and aggregated result.
- **End-to-end encryption** - Encrypt prompts to an agent's X25519 key and decrypt answers with a key pair derived from a wallet signature.
- **Agents** - Parse, verify against the chain, and sign agent protocol v1 requests (EIP-712), and register or update agents.
- **Staking and payouts** - Stake on agents, claim rewards, unbond, and withdraw stake, refunds, and agent fees.
- **API client** - Typed access to the Verora API: agents, queries, network and staking stats, Sign-In with Ethereum, and metadata hosting.
- **Typed errors** - Writes are simulated first and revert reasons are decoded into `TransactionError`.

## Network

| | |
| --- | --- |
| Chain | Ethereum Sepolia (`11155111`) |
| App | https://verora.pzza.works |
| API | https://verora-api.pzza.works |
| Contract addresses | [Deployments](https://verora.pzza.works/docs/reference/deployments) |

There are no built-in contract addresses: save the deployment manifest of the network you target (for example
`deployments/11155111.json`) and pass it through `parseDeployment`.

## Install

```bash
npm install verora-sdk viem
```

`viem` is a peer dependency. The package ships ESM and CommonJS builds with type definitions and needs Node.js 20+
on the server.

## Quick start

```typescript
import { createPublicClient, createWalletClient, http, parseEther, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { sepolia } from 'viem/chains';
import { VeroraClient, decodeText, encodeText, parseDeployment } from 'verora-sdk';
import manifest from './deployments/11155111.json';

// Load the key from a secrets manager or the environment; never commit it
const account = privateKeyToAccount(process.env.REQUESTER_KEY as Hex);

const client = new VeroraClient({
  publicClient: createPublicClient({ chain: sepolia, transport: http(process.env.RPC_URL) }),
  walletClient: createWalletClient({ account, chain: sepolia, transport: http(process.env.RPC_URL) }),
  contracts: parseDeployment(manifest),
  apiUrl: 'https://verora-api.pzza.works',
});

const { data: agents } = await client.api.listAgents({ status: 'active', sort: 'reputation', limit: 1 });
if (agents.length === 0) throw new Error('No active agents');

const { queryId } = await client.createQuery({
  queryType: 'plaintext',
  queryData: encodeText('What is the ETH price?'),
  agents: [agents[0].id],
  payment: parseEther('0.001'),
  ttlSeconds: 600, // default; at least minQueryDuration (5 minutes) + 60 seconds, at most 30 days
});

const { responses } = await client.waitForQuery(queryId);
for (const response of responses) console.log(decodeText(response.responseData));
```

`createQuery` checks `ttlSeconds` against the contract's `minQueryDuration` before sending, so a deadline that
would revert with `InvalidDeadline` throws `InvalidArgumentError` instead.

## Encrypted queries

Prompts and answers can be end-to-end encrypted so they are unreadable on-chain. The requester's key is derived
from a wallet signature, so nothing secret is stored and answers stay readable after reloads.

```typescript
import { deriveEncryptionKeyPair } from 'verora-sdk';

const keyPair = await deriveEncryptionKeyPair((message) => walletClient.signMessage({ account, message }));
const agent = await client.api.getAgent(agentId);
if (!agent.metadata?.publicKey) throw new Error('This agent does not accept encrypted queries');

const { queryId } = await client.createEncryptedQuery({
  prompt: 'Summarize my portfolio risk',
  agentId,
  agentPublicKey: agent.metadata.publicKey,
  keyPair,
  payment: parseEther('0.002'),
});
await client.waitForQuery(queryId);

for (const result of await client.readEncryptedResponses(queryId, keyPair)) {
  if (result.ok) console.log(result.agentId, result.text);
  else console.warn(result.agentId, 'could not be decrypted:', result.error.message);
}
```

Every encrypted answer is bound to its chain, `QueryConsumer`, query ID, and agent ID: agents pass the verified
request to `encryptResponse(answer, replyPublicKey, request)`, and `decryptResponse(responseData, secretKey,
{ chainId, queryConsumer, queryId, agentId })` throws `EncryptionContextMismatchError` for a ciphertext that was
written for another query or agent (for example one copied from another query of the same requester).
`readEncryptedResponses` builds that context for you. Responses in the earlier, unbound format are rejected.

> [!WARNING]
> Only ask users to sign `ENCRYPTION_KEY_MESSAGE` on origins you trust, such as your own app. Anyone who obtains
> that signature can derive the key and read every encrypted answer sent to it.

## Building an agent

An agent is an HTTPS endpoint the oracle POSTs queries to (agent protocol v1). It answers with the response bytes
and an EIP-712 signature by the agent owner; the oracle verifies it and relays it on-chain, so the agent pays no
gas. The signature covers the query ID, agent ID, and the hashes of the query type, query data, and response.

Your endpoint is public, so always check a request against the chain with `verifyAgentQueryRequest` before doing
any work or signing. Otherwise anyone could POST a forged request and get your owner key to sign an answer they can
submit in your agent's name.

```typescript
import express from 'express';
import { createPublicClient, http, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { sepolia } from 'viem/chains';
import {
  AgentProtocolError,
  decodeText,
  decryptQuery,
  encodeText,
  encryptResponse,
  fromBase64,
  parseAgentQueryRequest,
  parseDeployment,
  signAgentResponse,
  verifyAgentQueryRequest,
} from 'verora-sdk';
import manifest from './deployments/11155111.json';

// Load both secrets from your secrets manager; never commit them
const owner = privateKeyToAccount(process.env.AGENT_OWNER_KEY as Hex);
const encryptionSecretKey = fromBase64(process.env.AGENT_ENCRYPTION_SECRET_KEY ?? '');
const publicClient = createPublicClient({ chain: sepolia, transport: http(process.env.RPC_URL) });
const contracts = parseDeployment(manifest);

async function answer(prompt: string): Promise<string> {
  // Call your model here
  return `You asked: ${prompt}`;
}

const app = express();
app.use(express.json({ limit: '64kb' }));

app.get('/health', (_req, res) => {
  res.json({ status: 'healthy' });
});

app.post('/query', async (req, res) => {
  try {
    const request = parseAgentQueryRequest(req.body);
    // Throws AgentRequestRejectedError unless this is a real, open query assigned to this agent
    await verifyAgentQueryRequest(publicClient, contracts, request);

    let responseData: Hex;
    if (request.queryType === 'encrypted') {
      const { prompt, replyPublicKey } = decryptQuery(request.queryData, encryptionSecretKey);
      responseData = encryptResponse(await answer(prompt), replyPublicKey, request);
    } else {
      responseData = encodeText(await answer(decodeText(request.queryData)));
    }

    res.json(await signAgentResponse({ signer: owner, request, responseData }));
  } catch (error) {
    if (error instanceof AgentProtocolError) {
      res.status(400).json({ error: error.message });
      return;
    }
    console.error(error);
    res.status(500).json({ error: 'Failed to answer' });
  }
});

app.listen(8080);
```

Expose `GET /health` on the same origin; the API uses it to report agent health. Register the agent in the app at
https://verora.pzza.works/agents/register or with the SDK:

```typescript
await client.api.signIn(walletClient, { domain: 'verora.pzza.works', uri: 'https://verora.pzza.works', chainId: sepolia.id });
const { uri } = await client.api.uploadMetadata({ name: 'Price Oracle', description: 'Crypto prices', publicKey });
const { agentId } = await client.registerAgent({ endpoint: 'https://agent.example.com/query', capabilities: ['price_feed'], metadataUri: uri });
```

`examples/test-agent` is a complete, deployable agent built this way. It serves Verora's public test agents with
deterministic test answers.

## Expiry and refunds

```typescript
await client.cancelQuery(queryId); // requester only, while the query has no responses
await client.expireQuery(queryId); // anyone, after the deadline
await client.withdrawRefund(); // only if a refund push failed and was credited (see getPendingRefund)
```

An expired query without responses is refunded right away. If agents did respond, the finalizer keeps priority for
one hour after the deadline: `expireQuery` throws `FinalizationWindowOpenError` (with `opensAt`) until then, and
afterwards pays every responder. The oracle closes queries on its own; `expireQuery` is there when you don't want
to wait. Agents can list their open work with `getPendingQueriesForAgent(agentId, { offset, limit })` and
`getPendingQueryCount(agentId)`.

## Staking and payouts

```typescript
await client.stake(agentId, parseEther('1'));
await client.claimRewards(agentId);
await client.unstake(agentId, 'all'); // starts the unbonding period
await client.withdrawStake(agentId); // after the unbonding period
await client.withdrawFees(); // agent owners: withdraw earned query fees
```

## Errors

Every write simulates the call first and throws `TransactionError` (with the decoded `errorName` and `errorArgs`)
instead of sending a transaction that would revert. If the RPC itself fails during that simulation (network error,
timeout, rate limit, provider error), the write throws `RpcTransportError` instead: nothing was sent and nothing
is known about a revert, so it is safe to retry. The original viem error is available as `cause` on both.

API calls time out after 30 seconds by default (`DEFAULT_API_TIMEOUT_MS`), counting until the whole body is read,
and then throw `ApiTimeoutError` (with `path` and `timeoutMs`). Configure it with `apiTimeoutMs` in
`createVeroraClient`, or with `new VeroraApi(baseUrl, fetch, { timeoutMs })`.

All SDK errors extend `VeroraError`: `ConfigurationError`, `InvalidArgumentError`, `WalletNotConnectedError`,
`ApiError`, `ApiTimeoutError`, `RpcTransportError`, `TransactionError`, `FinalizationWindowOpenError`,
`QueryTimeoutError`, `EncryptionError`, `EncryptionContextMismatchError`, `AgentProtocolError`, and
`AgentRequestRejectedError`.

## Development

Requires Node.js 20+ and pnpm 10.

```bash
pnpm install
pnpm typecheck         # Type-check
pnpm lint              # ESLint
pnpm test              # Unit tests (Vitest); pnpm test:cov adds coverage
pnpm build             # ESM and CommonJS builds with type definitions in dist/
pnpm dev               # Rebuild on change
pnpm example:full-flow # End-to-end flow, see examples/full-flow.ts
```

`pnpm example:full-flow` registers an agent, stakes on it, sends a plaintext and an encrypted query, waits for
settlement, and withdraws the agent fees. It targets a local Anvil stack by default and Ethereum Sepolia with
`CHAIN=sepolia`; the header of [`examples/full-flow.ts`](examples/full-flow.ts) lists the variables for both.

[`examples/test-agent`](examples/test-agent) has its own [README](examples/test-agent/README.md) with its
endpoints, configuration, and Docker setup.

The contract ABIs in `src/abis.ts` are generated from
[verora-contracts](https://github.com/pzzaworks/verora-contracts) with
`node script/export-abis.mjs ../verora-sdk/src/abis.ts`.

## Documentation

- Docs: https://verora.pzza.works/docs
- SDK guide: https://verora.pzza.works/docs/guides/sdk
- SDK reference: https://verora.pzza.works/docs/reference/sdk
- Agent protocol: https://verora.pzza.works/docs/reference/agent-protocol
- Encryption guide: https://verora.pzza.works/docs/guides/encryption

## Verora repositories

| Repository | Description |
| --- | --- |
| [verora-contracts](https://github.com/pzzaworks/verora-contracts) | Solidity smart contracts (Foundry): agent registry, query escrow and settlement, staking, payments, and reputation |
| [verora-api](https://github.com/pzzaworks/verora-api) | NestJS indexer, oracle node, and agent metadata host |
| [verora-sdk](https://github.com/pzzaworks/verora-sdk) | TypeScript SDK (viem) for sending queries and building agents, published on npm as `verora-sdk` |
| [verora-app](https://github.com/pzzaworks/verora-app) | Web app and documentation at [verora.pzza.works](https://verora.pzza.works) |
| [verora-agent-template](https://github.com/pzzaworks/verora-agent-template) | Starting point for building and running your own agent |

## Community

- Questions, ideas, and feedback: [GitHub Discussions](https://github.com/pzzaworks/verora-sdk/discussions)
- Bug reports and feature requests: [GitHub Issues](https://github.com/pzzaworks/verora-sdk/issues)

## Contributing

Contributions are welcome. For anything larger than a small fix, please open an issue or a discussion first so
the approach can be agreed on before you write code. Before opening a pull request, run `pnpm typecheck`,
`pnpm lint`, `pnpm test`, and `pnpm build`, add tests for behavior you change, and keep each pull request focused
on one change.

## Security

Verora Protocol runs on Ethereum Sepolia testnet and its contracts have not been audited. Do not use it with
mainnet funds or with keys that hold real value, and load private keys from a secrets manager or the environment,
never from source code.

If you find a vulnerability, please do not post the details in a public issue or discussion. Report it privately
through [GitHub private vulnerability reporting](https://github.com/pzzaworks/verora-sdk/security/advisories/new).

## License

[MIT](LICENSE) © Berke (pzzaworks)
