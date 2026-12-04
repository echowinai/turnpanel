# Contributing to TurnPanel

Thanks for helping. This guide covers how the code is organised, the principles it follows, and how to propose a change.

TurnPanel is licensed under the Apache License 2.0. Contributions submitted for inclusion are made under the same licence as described in section 5. See [LICENSE](LICENSE) and [NOTICE](NOTICE).

## Proposing a change

External contributions are welcome by prior agreement with a maintainer. Search the existing issues before opening one. If an issue already covers your proposal, comment there and say you would like to work on it.

1. Open an issue for a new proposal, including a bug fix or documentation change. Describe the problem and the change you have in mind.
2. Wait for a maintainer to confirm the scope and that the work is available before implementing it. Maintainers mark approved issues `ready for contribution` and assign the issue when someone takes it. They can defer proposals or close pull requests whose scope was never agreed.
3. Fork the repository and open a pull request against `main`. Link the agreed issue, explain how you verified the change, and update the relevant spec if a contract changes. Maintainers review and merge approved changes.

Use the private channel in [SECURITY.md](SECURITY.md) for vulnerabilities.

## Merging into main

Open a pull request for every routine change. Once the required CI checks pass, an authorized maintainer can squash-merge their own pull request for routine changes. Changes to paths listed in [.github/CODEOWNERS](.github/CODEOWNERS) require approval from another maintainer listed for those paths. Ask for an independent review whenever a change affects authentication, permissions, CI, releases, or published artifacts, including changes outside the listed paths.

Maintainers with emergency bypass access may push directly to `main` for urgent reverts or recovery when waiting for a pull request would delay the response. Afterward, record the reason and commit SHA in a follow-up issue or pull request and link the review of the emergency change.

## How the repository is organised

- **Apps and packages each have one job** (see `README.md`). If you can't say what a new package is for in one sentence, it belongs somewhere that already exists.
- **Inside an app, folders follow features, not layers:** `spaces/`, `jobs/`, `models/`, `cluster/`, each with its routes, logic and tests together. There is no `utils/` or `helpers/` folder; a function lives with the feature that owns it, or in a package if several features truly share it.
- **Contracts live in `docs/specs/`.** Read the spec for the part you're changing. If your change needs the contract to differ, change the spec in the same pull request and explain why.

## Principles

### One owner per concern

Each of these exists exactly once, and everything else uses it:

| Concern | Owner |
|---|---|
| API shapes, tool definitions, shared types | `packages/api` (zod schemas) |
| Whether a caller may do something | The broker |
| Storage and migrations | The storage layer in `apps/server` |
| What a job produced | The job event model (`docs/specs/job-events.md`) |
| Outside endpoints (telemetry, providers, updates) | The config module |
| Calls to TurnPanel's own services (account, hosted models, search, tunnel, marketplace) | The TurnPanel add-on, through `apps/server/src/addon` (`docs/specs/addon.md`) |
| Words for concepts | The shared terms in `docs/specs/README.md` |

Adding a second owner (a second permission check, a re-typed schema, a local list of tools) is the most common way a codebase rots. Reviewers will ask you to use the existing one.

### Don't repeat things or concepts

- Define a type, constant, schema or rule once and import it. Never copy it "for now".
- Use one name for one concept, everywhere: code, UI copy, docs and errors. If the UI says "space", the code doesn't say "workspace" for the same thing.
- Generate what can be generated: the CLI, MCP tool lists, app SDK types and API docs all come from `packages/api`.

### Small, typed, tested

- TypeScript in strict mode; no `any` without a comment saying why.
- Small modules that do one thing; long files are split by responsibility, not by line count.
- Tests describe behaviour and sit next to the code. Never test by reading source text.
- Errors say what happened and what the person or caller can do next.

### Written for the next reader

- Plain, descriptive names. Comments explain why, not what.
- No internal jargon, private links, real people's data or real addresses in code, tests or docs. Fixtures use fictional data.
- No em dashes in prose, comments or UI copy.

### Every platform

Features work on macOS, Linux and Windows to the extent each platform allows (`docs/specs/README.md`, "Platforms"). If something can't work on one platform, the code says so explicitly and the UI explains it.
