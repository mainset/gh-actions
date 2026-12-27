# gh-actions

mainset's GitHub Actions. Each folder is one action:

| Action                       | What it does                                                        |
| ---------------------------- | ------------------------------------------------------------------- |
| [deploy](deploy/README.md)   | Builds an app and deploys it to msHosting with the job's OIDC token |
| [secrets](secrets/README.md) | Fetches an msSecrets group into a job with the job's OIDC token     |

```yaml
- uses: mainset/gh-actions/secrets@v1
  with:
    group: sgr_0123456789abcdef
```

## Versions

`v1` is the latest `v1.x.y` release of the actions, and moves with each one. A change that breaks any
action's callers is `v2` for all of them.

The tag can be moved. To run exactly the code you've read, pin the commit instead:
`uses: mainset/gh-actions/secrets@<commit sha> # v1.0.0`.

## Pipelines

mainset's own repositories share their CI pipelines from here too: [.github/workflows](.github/workflows/README.md).
They have tags of their own, `pipelines-v1`, and aren't a part of the actions' releases.

## Security

Report a vulnerability privately: Security → Report a vulnerability, not in an issue.
