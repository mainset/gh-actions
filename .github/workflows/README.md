# Pipelines

The CI pipelines mainset's repositories share: each repository calls them instead of keeping a copy.
They are made for these repositories, and change with them. The actions for everybody are in the
[README](../../README.md) of this repository.

| Pipeline                                     | What it does                                                        |
| -------------------------------------------- | ------------------------------------------------------------------- |
| [check-pull-request](check-pull-request.yml) | Installs, builds, lints, checks types, tests with a coverage report |

## Check a pull request

`.github/workflows/check-pull-request.yml` in the repository:

```yaml
name: Check pull request

on:
  pull_request:
  push:
    branches: [main]

permissions:
  contents: read

jobs:
  check:
    uses: mainset/gh-actions/.github/workflows/check-pull-request.yml@pipelines-v1
    with:
      typecheck-command: pnpm typecheck
```

It runs the root `package.json`'s `lint` and `test` scripts, on the Node of its `engines` and the
pnpm of its `packageManager`. The coverage report is the run's `coverage` artifact: download it and
open `index.html`.

The steps run in this order. One without a default runs only when its command is given:

| Step              | Input                | Default                          | Example                                             |
| ----------------- | -------------------- | -------------------------------- | --------------------------------------------------- |
| Install           | `install-command`    | `pnpm install --frozen-lockfile` | `pnpm run ci:preinstall && pnpm install`            |
| Build             | `build-command`      | none                             | `pnpm run codegen:check && pnpm run build:packages` |
| Lint              |                      | always `pnpm run lint`           |                                                     |
| Types             | `typecheck-command`  | none                             | `pnpm typecheck`                                    |
| Services          | `services-command`   | none                             | `docker compose up --detach --wait postgres`        |
| Test              |                      | always `pnpm run test`           |                                                     |
| Coverage          | `coverage-command`   | none                             | `pnpm run test:changed`                             |
| E2e tests         | `e2e-command`        | none                             | `pnpm test:e2e --install-browsers`                  |
| Build of the apps | `build-apps-command` | none                             | `pnpm run build:static`                             |

One more input, `only-changed`, is `true` by default.

### Only what changed

On a pull request, `lint` and `test` get `--changed`: they check the files it changed, and run the
tests that import them. On `main`, and when started by hand, everything is checked. Types, builds and
e2e tests always run in full.

The two scripts must be `ms-cli lint` and `ms-cli test`, from `@mainset/cli` 0.9.0 on. What
`--changed` can't see is in the CLI's docs,
[test](https://github.com/mainset/dev-stack-fe/blob/main/packages/cli/docs/test.md) and
[lint](https://github.com/mainset/dev-stack-fe/blob/main/packages/cli/docs/lint.md). Set
`only-changed: false` for a repository where that's too much, or whose `lint` is another program.
`test` gets `--coverage` in both cases.

### The coverage of what changed

`coverage-command` runs on every branch but `main`, where there is nothing to compare with. It has the
whole history, so it can compare with `origin/main`, and it fails the check when it fails.

## Versions

Pipelines have tags of their own, `pipelines-v1.x.y`, and `pipelines-v1` is the latest of them. `v1`
is what customers' workflows run: a change to a pipeline never moves it.

After a change is merged:

```bash
git tag --annotate pipelines-v1.0.0 --message 'pipelines-v1.0.0'
git tag --force pipelines-v1
git push origin pipelines-v1.0.0
git push --force origin pipelines-v1
```

A change that breaks callers is `pipelines-v2`. A workflow that holds secrets pins the commit instead
of the tag.

A pipeline uses the actions in [.github/actions](../actions) with `$/`: they are always of the
pipeline's own commit, and need no tag.
