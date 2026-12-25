# Contributing to Frameslice

Bug reports, ideas, docs fixes and code are all welcome. You don't need to know operating systems or WebGPU to help.

## Report a bug or suggest something

Open an [issue](https://github.com/Md-Mosabbir/frameslice/issues). For a bug, please say:

- what you did, what you expected and what happened
- your browser, device and graphics card
- whether it also happens with `?renderer=webgl` in the address
- the version of `@frameslice/kit`, if you use the package

For a bigger change, open an issue before you write the code, so nobody builds something that won't fit.

## Set up

You need Node 20 or later. Fork the repository on GitHub, then:

```bash
git clone https://github.com/YOUR-NAME/frameslice.git
cd frameslice
npm ci
npm run dev
```

The demo opens at http://localhost:5173. The tests need no graphics card.

## Find your way around

| I want to change | Look in |
| --- | --- |
| How jobs are picked | `packages/core/src/policies` |
| The scheduler itself: job states, locks, deadlocks, the governor | `packages/core/src` |
| The npm package `@frameslice/kit` | `packages/kit` |
| How it connects to Three.js | `packages/adapter-three` |
| The dashboard | `packages/dashboard`, `apps/demo/src/dash` |
| The jeep scene | `apps/demo/src/scene` |
| The docs pages | `docs` |

[docs/guide.md](docs/guide.md) explains how it all works.

### Example: a new scheduling policy

1. Add a file in `packages/core/src/policies`. `sjf.ts` is a short one to start from.
2. Implement the `Policy` interface from `packages/core/src/types.ts`. `pick()` returns the next job, and must not change the list it gets.
3. Export it from `packages/core/src/policies/index.ts`.
4. Add tests to `tests/unit/policies.test.ts`.

## Make a change

1. Create a branch: `git checkout -b fix-minimap-wait`.
2. Keep it to one thing. Two small pull requests are easier to review than one big one.
3. Add a test for a bug you fix or a feature you add.
4. Run the checks. GitHub runs them on every pull request too:

```bash
npm run check
npm run build
npm run pack:kit
```

5. Open a pull request against `main`. Say what changed and why, and add a screenshot if it can be seen.

A few habits of this code:

- TypeScript in strict mode.
- `packages/core` depends on no other package and knows nothing about Three.js or the page.
- Comments say why, not what.

### Changes to speed

Show numbers from before and after, from the same device and settings. `npm run bench` compares the policies in Node, and the demo has a benchmark for real devices. `npm run bench` rewrites the files in `bench/results`: leave those out unless the new results are the point of your change.

## Code and assets from elsewhere

Only add what its license allows, and list it in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) with the author, a link and the license.

## License

Frameslice is MIT licensed. By contributing, you agree that your work is under the same license.
