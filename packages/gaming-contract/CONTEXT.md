# packages/gaming-contract context

## Responsibility

The RPC contract between MyTuums and the private MyTuums-Gaming service: Zod
schemas for every method's input and result, the opaque ID rules and the stats
URL codec. It is a vendored copy; the contract package of MyTuums-Gaming owns it.

## Start here

| File                       | Owns                                                                |
| -------------------------- | ------------------------------------------------------------------- |
| `src/gaming-internal.ts`   | `gamingInternalContract`, the methods the app and jobs Workers call |
| `src/rpc.ts`               | the call envelope, results, errors and `opaqueIdSchema` (link IDs)  |
| `src/dto.ts`               | the shapes Gaming returns                                           |
| `src/dota2.ts`             | the shapes of Dota 2 matches, cards and recent numbers              |
| `scripts/contract-hash.ts` | the hash both repositories compute (also vendored)                  |
| `test/parity.test.ts`      | the reviewed version and hash                                       |

## Change map

| Change              | Where                                                                                                                                                   |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Update the contract | change it in MyTuums-Gaming, copy its non-test `src/*.ts`, `scripts/contract-hash.ts` and `contract-hash.json` here, then `REVIEWED` in the parity test |

## Invariants

- Never edit `src/`, `scripts/` or `contract-hash.json` here. Prettier ignores
  them, because reformatting changes the hash.
- A new value in an enum Gaming answers, such as a provider (`chesscom`, `1.6.0`; `faceit`, `1.7.0`), makes an older Core refuse
  the whole answer. Release it in Core before Gaming can send it. A new optional field in an answer is harmless. One that Core sends, such as
  `syncDota2` (`1.8.0`), is ignored by an older Gaming, which still counts the revision as applied: release Gaming first.
- `zod` is the only runtime dependency. No database, Worker or Node import in `src/`.
- Server-side only: `apps/web` may not import it (`eslint.config.ts`).

## Verification

`pnpm --filter @my-tuums/gaming-contract test:unit`. The second parity test
compares with a MyTuums-Gaming checkout beside this repository and is skipped
where there is none, CI and T3 worktrees included.
