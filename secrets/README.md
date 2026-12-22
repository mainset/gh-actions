# secrets

Fetches an [msSecrets](https://mainset.io/en/docs/ms-secrets) group into a GitHub
Actions job with the job's **OIDC token** — nothing is stored in GitHub. The access policy (which
repository, environment, ref and workflow may fetch which group) is the group's CI access in the
console: [GitHub Actions](https://mainset.io/en/docs/ms-secrets/guides/github-actions).

```yaml
permissions:
  id-token: write # the OIDC token msSecrets checks
  contents: read

jobs:
  deploy:
    runs-on: ubuntu-latest
    environment: production
    steps:
      - uses: mainset/gh-actions/secrets@v1
        with:
          group: sgr_0123456789abcdef
      - run: ./deploy.sh # the group's secrets are environment variables here
```

## Inputs and outputs

| Input     | Default                  | What                                                                                    |
| --------- | ------------------------ | --------------------------------------------------------------------------------------- |
| `group`   | —                        | The group's id (`sgr_…`), from the console's CI access panel                            |
| `export`  | `env`                    | `env`: environment variables for the steps after this one. `files`: one file per secret |
| `api-url` | `https://api.mainset.io` | For tests; https only (http for `localhost`)                                            |

| Output  | What                                                                     |
| ------- | ------------------------------------------------------------------------ |
| `dir`   | With `export: files`: the folder (in `RUNNER_TEMP`), one file per secret |
| `names` | The secrets' names, comma-separated                                      |

## What it does with values

- **Masks every value first** — the whole value and each line of a multi-line one — before
  exporting or printing anything. It prints names, never values.
- `env`: writes each to `GITHUB_ENV` with a random delimiter, so a value can't add a variable of
  its own. It refuses names that change how later steps run (`PATH`, `NODE_OPTIONS`, `BASH_ENV`,
  `LD_*`, `GITHUB_*`, …) — use `files` for those.
- `files`: a new `0700` folder in `RUNNER_TEMP`, one `0600` file per secret holding exactly the
  value. A post step removes the folder when the job ends, failed or not.
- Every attempt uses a new OIDC token (msSecrets takes each once). After a 502/503/504 or no
  answer it tries again, 3 attempts in all; after a refusal it doesn't.

## Code

Plain Node (the runner's `node24`), no dependencies: nothing but this folder runs beside the
values. `workflow-commands.mjs` is the runner protocol (masking, `GITHUB_ENV`, outputs, state);
`index.mjs` the step; `post.mjs` the clean-up.

The full reference, with every error: [the action's reference](https://mainset.io/en/docs/ms-secrets/reference/github-action).
