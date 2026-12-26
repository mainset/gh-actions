# deploy

Builds an app in a GitHub Actions job, pushes its image to
[msHosting](https://mainset.io/en/docs/ms-hosting)'s registry and deploys it, with the job's **OIDC
token**: nothing is stored in GitHub. Which repository, workflow and branch may release an app is the
app's CI settings in the console:
[Releases from CI](https://mainset.io/en/docs/ms-hosting/guides/releases-from-ci).

A whole workflow, for an app with a `Dockerfile`, or without one in [a language it knows](#an-app-without-a-dockerfile):

```yaml
name: Deploy

on:
  push:
    branches: [main]

# A newer push waits for the deploy before it.
concurrency: deploy-prod

permissions:
  contents: read # the checkout
  id-token: write # the OIDC token msHosting checks

jobs:
  deploy:
    runs-on: ubuntu-24.04 # Intel/AMD, as msHosting's servers are, so nothing is emulated
    timeout-minutes: 30
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false # no later step needs it, and the build could read it
      - uses: mainset/gh-actions/deploy@v1
        with:
          app-id: hap_0123456789abcdef
          deploy-to: production
```

A static site is built by your own steps, and the action gets the folder:

```yaml
steps:
  - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
    with:
      persist-credentials: false
  - uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0
    with:
      node-version: 26
  - run: npm ci && npm run build
  - uses: mainset/gh-actions/deploy@v1
    with:
      app-id: hap_0123456789abcdef
      site-dir: dist
      deploy-to: production
```

The first run fails, and that's fine: msHosting doesn't know your repository yet. In the console, the app → CI
now shows it. Check that it's yours, connect it, and run the job again. Or type it in there before the first run.
If the code isn't ready either (no lockfile, no `start` script), the run says both.

## Inputs and outputs

| Input        | Default                      | What                                                                                                                                               |
| ------------ | ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `app-id`     | —                            | The app's id (`hap_…`), from the console                                                                                                           |
| `deploy-to`  | —                            | The environment, as the console names it. Without it, the release is only published: deploy it in the console                                      |
| `preview`    | `false`                      | `true` in a job on `pull_request`: deploys to [a copy of the app for this pull request](#a-preview-for-each-pull-request), in place of `deploy-to` |
| `context`    | the repository's root        | The folder to build                                                                                                                                |
| `dockerfile` | `Dockerfile` in the context  | The Dockerfile. With neither, [the app is built as its own files say](#an-app-without-a-dockerfile)                                                |
| `build-args` | —                            | Arguments of the build, a `NAME=value` on each line. **Never a secret:** they can be read from the image                                           |
| `platforms`  | what msHosting's servers run | `linux/arm64`, `linux/amd64`, or both with a comma. Where servers run both, the default is the runner's own                                        |
| `site-dir`   | —                            | A folder with [a built static site](#a-static-site), in place of a build. Not with the three about a build above                                   |
| `api-url`    | `https://api.mainset.io`     | For tests; https only (http for `localhost`)                                                                                                       |

All folders are from the repository's root.

| Output       | What                                                                                                         |
| ------------ | ------------------------------------------------------------------------------------------------------------ |
| `image`      | The image, pinned by its digest                                                                              |
| `release-id` | The release's id                                                                                             |
| `deploy-id`  | The deploy's id, when something was deployed                                                                 |
| `url`        | The address of the environment, or of the preview, when it has one of its own. It's in the job's summary too |

The step waits until the deploy is over, 15 minutes at most:

| What happened                                                            | The step                                       |
| ------------------------------------------------------------------------ | ---------------------------------------------- |
| It's live                                                                | succeeds                                       |
| It failed: the app didn't start, or didn't answer                        | fails, with the reason. What was live still is |
| A newer deploy took its place                                            | succeeds, with a warning                       |
| The environment doesn't follow CI (auto-deploy is off), or is stopped    | succeeds, with a warning. The release is there |
| A pull request gets no preview ([why](#a-preview-for-each-pull-request)) | succeeds, with a warning                       |
| It isn't over after 15 minutes                                           | fails. The deploy goes on: see the console     |
| msHosting can't be reached for about a minute                            | fails. The deploy goes on: see the console     |

## A preview for each pull request

With `preview: true`, a job on `pull_request` deploys to a copy of the app that is this pull request's own, at an address
of its own, and removes it once the pull request is closed. An owner turns previews on in the console first: the app →
Previews. The whole workflow then:

```yaml
name: Deploy

on:
  push:
    branches: [main]
  pull_request:
    types: [opened, synchronize, reopened, closed]

permissions:
  contents: read
  id-token: write

jobs:
  deploy:
    if: github.event_name == 'push'
    # A newer push waits for the deploy before it.
    concurrency: deploy-production
    runs-on: ubuntu-24.04
    timeout-minutes: 30
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
      - uses: mainset/gh-actions/deploy@v1
        with:
          app-id: hap_0123456789abcdef
          deploy-to: production

  preview:
    # Not for a push, nor for a fork's pull request.
    if: github.event.pull_request.head.repo.full_name == github.repository
    # A newer push takes the place of the one before it.
    concurrency:
      group: preview-${{ github.event.number }}
      cancel-in-progress: true
    runs-on: ubuntu-24.04
    timeout-minutes: 30
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        if: github.event.action != 'closed'
        with:
          persist-credentials: false
      - uses: mainset/gh-actions/deploy@v1
        with:
          app-id: hap_0123456789abcdef
          preview: true
```

- **`closed` has to be among the types.** GitHub leaves it out unless it's named, and the preview then stays until its days
  are over. On `closed` nothing is built, so the checkout, and your own steps for a static site, can be left out, as above.
- **What the app gets:** the variables, secrets and databases of the environment that previews are copies of, and
  `HOSTING_PULL_REQUEST` and `HOSTING_URL`, its own address.
- **A fork's pull request gets none.** Its code is a stranger's, and GitHub gives its jobs no token. In a private repository
  with "Send write tokens to workflows from pull requests" it does: this step skips forks there too, but a fork can change
  the workflow. **Leave that setting off.**
- **Dependabot's** gets none either, as GitHub gives those jobs no token.
- **When there is none,** the step succeeds with a warning, as nothing is wrong with the code: previews are off, as many are
  there as the app may have, the pull request was closed meanwhile, a newer run has deployed, or somebody stopped it.
  No memory or no credit left fails the step, as for any deploy.
- **Which pull request it is** msHosting reads in the job's token. Only on `closed` the step says it: of one that was merged,
  the token has no number.

More about them: [Previews](https://mainset.io/en/docs/ms-hosting/guides/previews).

## What it does with the password

- **It's for one app, and for an hour.** The job's OIDC token gets it from msHosting, and it pushes to
  this app's repository only. It ends early with the app, its CI settings or the workspace's access.
- **Masked first**, before anything is printed, and so is the form Docker keeps it in.
- **In a file of its own:** Docker's settings in a new `0700` folder in `RUNNER_TEMP`, not the job's
  `~/.docker`, where every later `docker` command would use it. A post step removes the folder when the job ends, failed or not. Other logins
  of the job, to a registry with your base images, keep working.
- **The build can't ask for OIDC tokens:** Docker runs without the two variables they are asked for with.
- Every attempt uses a new OIDC token (msHosting takes each once), and there are two kinds: one that
  gets a password publishes no release. After a 502/503/504, too many runs at once (a 429 that asks for
  a minute at most) or no answer it tries again, 4 attempts in all; after a refusal it doesn't.

## Your own Dockerfile

- The app answers HTTP on `PORT`, and stops when it gets `SIGTERM`.
- It can't write to its image, only to `/tmp`.
- At most 1 GB compressed: start from a slim base, and leave build tools out with a second stage.
- **List `.git` and `.env*` in `.dockerignore`** if you `COPY . .`: whatever is copied can be read by
  who has the image. A checkout keeps the job's GitHub token in `.git`, unless it's told not to
  (`persist-credentials: false`, above).

## A static site

Everything in `site-dir` is online for anybody to read, so the step fails, and nothing is built or
pushed, if the folder has:

- a `.env`, `.env.production`, `.env.example` or any other `.env*`, or a `.git`, **however deep**: it says
  where. They mostly come from a folder the build copies as it is (`public`, `static`);
- a `package.json` or `node_modules` at its top: that's the project, not what its build makes;
- a link: a site is files only.

## An app without a Dockerfile

With no `Dockerfile` in the context, the files that are there say what it is:

| There is                                                                                                          | It's built as                                             |
| ----------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| A `deno.json` with a `start` task                                                                                 | [Deno](#deno), whatever else is there                     |
| A `package.json` with a `start` script                                                                            | [Node.js or Bun](#nodejs-and-bun), whatever else is there |
| `go.mod`                                                                                                          | [Go](#go)                                                 |
| `Cargo.toml`                                                                                                      | [Rust](#rust)                                             |
| `pom.xml`, `build.gradle` or `build.gradle.kts`                                                                   | [Java or Kotlin](#java-and-kotlin)                        |
| A `.csproj`, `.fsproj`, `.vbproj`, `.sln` or `.slnx`                                                              | [.NET](#net)                                              |
| `Gemfile`                                                                                                         | [Ruby](#ruby)                                             |
| `mix.exs`                                                                                                         | [Elixir](#elixir)                                         |
| `composer.json`, or an `index.php` (in `public`, `web` or the folder itself)                                      | [PHP](#php)                                               |
| `uv.lock`, `poetry.lock`, `requirements.txt` (or `pyproject.toml`, `Pipfile`, `setup.py`, which need one of them) | [Python](#python)                                         |

The first of them counts. A `deno.json` without a `start` task beside one of the others is taken for its tools.

**Its pages' scripts and styles** are built too: if there's a `package.json` with a `build` script (and no `start`
script) and its lockfile, that runs first, or after the language's own packages where the pages may be made of files in
those (Python, Ruby, PHP). What it makes is in the app's folder, and nothing of Node.js is in the image. Without a
lockfile it isn't run, and the log says so.

Whatever the language:

- **It runs as a user without rights,** in `/app`, and can write to `/tmp` only.
- **`build-args` are there as variables while it builds,** for what a page's scripts need to know
  (`VITE_API_URL=…`), and not when it runs.
- **What isn't in the image:** `.git`, your checkout's `node_modules`, `.venv` and `__pycache__`, what your
  `.dockerignore` lists, and **no `.env*` file, wherever it lies** (but what a package brings along). The build
  can still read them (`.env.production` of Vite or Next.js), but not `.env.local` and `.env.*.local`. The log says
  which files were left out, by their paths only. The running app gets its settings as variables, from the console.
- **A visitor came by https,** and the app knows it: Rails, PHP, Spring, Quarkus and .NET take the proxy's word for it.
  Django needs one line in its settings (`SECURE_PROXY_SSL_HEADER`).
- **Stopping:** at every deploy the old version gets `SIGTERM`, and time to finish the requests it has. It goes to
  the **last** command of the `start` script or the Procfile's line, also with variables or `&&` before it. With
  something after it (`node server.js; echo bye`) or in the background (`&`), it's cut off.

Another language, a workspace with several apps, or a package of the system's need a `Dockerfile`.

### Node.js and Bun

`package.json` says how to build it:

1. Installs exactly what the lockfile says: `package-lock.json`, `pnpm-lock.yaml` or `yarn.lock`. pnpm
   needs its version in `packageManager`. Of Yarn, only version 1.
2. Runs the `build` script, if there is one.
3. Removes the development dependencies and every `.env*` file, and starts the app with `npm start`, as a
   user without rights.

Node.js is the major version in `.nvmrc`, `.node-version` or `engines.node`, else 26, on
`node:<version>-slim`. An `engines.node` that only says "at least" (`>=20`) gets 26, or what it asks for if
that's newer. A name in place of a number (`lts/*`) isn't read.

A start script with `--env-file=.env` is refused, as Node.js doesn't start without the file: write
`--env-file-if-exists=.env`. One that runs `pnpm` is refused too: it builds the app, and isn't in the image that
runs it. `npm run` runs the same scripts. The script is run by `bash`, and has `npm` there, but not pnpm or yarn.

With a `bun.lock`, Bun installs the packages. A `start` script that begins with `bun` (`bun server.ts`) runs on Bun, any
other on Node.js. Bun is the version in `packageManager` or `.bun-version`, else the newest 1.

### Deno

1. Installs what `deno.lock` says (`deno install --frozen`). A package that isn't in it fails the build, and Deno says
   which.
2. Runs the `build` task, if there is one.
3. Fetches what the program of the `start` task imports by itself (`import … from 'jsr:…'`), and starts it with
   `deno task start`.

A `package.json` whose `start` script begins with `deno` is a Deno app too.

- **The port** is set (`DENO_SERVE_ADDRESS`), whatever the code has. `deno serve` needs `--allow-net` for it, and is
  refused without. A server of Node.js's (`node:http`) has to read `PORT`.
- **Stopping:** `deno serve` finishes the requests it has. A program that calls `Deno.serve` has to do it in its own
  code: `Deno.addSignalListener('SIGTERM', () => server.shutdown())`.
- **Another program of the same app** (a worker's command) finds the packages of `deno.json`'s `imports`, and not one that
  only its own code names: nothing can be fetched when it runs.

Deno is the version in `.dvmrc` or `.tool-versions`, else 2.9.10, on `denoland/deno`.

### Python

1. Installs what the app runs with, in a folder of its own (`/opt/venv`): by `uv.lock` (uv 0.14.0), else
   `poetry.lock` (Poetry 2.5.3), else `requirements.txt`. uv and Poetry fail if the lockfile is older than
   `pyproject.toml`; development dependencies are left out.
2. For Django, gathers the files of its pages (`manage.py collectstatic`), if its settings have a
   `STATIC_ROOT`. The settings are read then: one that must be there, such as a `SECRET_KEY`, can be one of
   the `build-args`, with any value but the real one.
3. Starts the app with the `web` line of a file named `Procfile`, run by `bash`. There has to be one. A worker's or a
   timer's may have another name, if it's the only line (but for `release`):

   ```
   web: gunicorn mysite.wsgi --bind 0.0.0.0:$PORT
   ```

   No other line is run, and the log says so: migrations are the
   release command in the app's settings (`python`, `manage.py`, `migrate`), and a `worker` beside `web` is an app of
   its own, with its command in its settings (`celery`, `-A`, `shop`, `worker`). `uv run` and
   `poetry run` are refused, as neither is in the image: the packages' programs are found by their names. So is
   `--env-file .env`.

Python is the version in `.python-version`, `runtime.txt`, or the range in `pyproject.toml` (`requires-python`, or
Poetry's `python`): 3.14 if the range has it, else the nearest that it has. It's `python:<version>-slim`, for building
too: a package that has to be compiled fails there, and not when the app starts. Use one with ready-made files
(`psycopg[binary]`), or add a `Dockerfile`.

### Go

Builds the `package main` of the folder with the `go.mod`, or the only one in its `cmd/*`, without cgo, and runs it
on `gcr.io/distroless/static-debian13`: certificates and time zones, no shell. With several programs, add a
`Dockerfile`.

- The folder is there too, for pages and templates: the program starts in it.
- It starts without arguments, and a `Procfile` isn't read. The command and the release command in the app's settings
  can give it some: it's called `app` (`app`, `migrate`).
- Go is 1.27, or the newer version that `go.mod` asks for.
- What needs cgo doesn't work, such as `mattn/go-sqlite3`.

### Rust

Builds the program of the folder's `Cargo.toml`, as its `Cargo.lock` says, and runs it on
`gcr.io/distroless/cc-debian13`: the C library, OpenSSL and certificates, no shell. Of several programs it's the one
named as `default-run`.

- As with Go, the folder is there too, the program starts in it without arguments, a `Procfile` isn't read, and in the
  app's settings it's called `app`.
- Rust is the newest stable one. A `rust-toolchain.toml` gets the one it names.
- A library of the system's that isn't in that image (`libpq` for Diesel) needs a `Dockerfile`. `sqlx` and
  `tokio-postgres` need none.

### Java and Kotlin

1. Builds the app with Maven, or with the repository's own Gradle (`gradlew`), else Gradle 9. Tests aren't run.
2. Takes the one jar that starts by itself, as Spring Boot, Quarkus and Micronaut make it. `-plain`, `-sources` and
   `-javadoc` jars aren't looked at. With several left it fails, and says which.
3. Starts it with three quarters of the memory for the heap, and the port as each framework reads it
   (`SERVER_PORT`, `QUARKUS_HTTP_PORT`, `MICRONAUT_SERVER_PORT`). Another way to start it: a `web` line in a
   `Procfile`, with the jar as `/opt/app/app.jar`.

A new Spring Boot app takes some 200 MB, and 15 seconds to start on half a CPU. The `.dockerignore` that Quarkus writes
is for its own Dockerfiles, and isn't used.

Java is the version in `system.properties`, `.java-version`, `pom.xml` or the Gradle file, else 25. With Maven it's the
next one with long support. Only the jar is in the image, with Eclipse Temurin's JRE.

### .NET

Publishes the folder's project, or of its solution's the one that is a web app, else the one that is a program, and runs
it on Microsoft's `aspnet` image of the version in `TargetFramework`. It listens on `PORT`, whatever its own settings say
(`ASPNETCORE_URLS`). A `web` line in a `Procfile` starts it in another way.

The keys that sign people in are in `/tmp`, so they are new with every deploy, and each copy of the app has its own. Keep
them in a database (`PersistKeysToDbContext`) if people sign in.

### Ruby

1. Installs the gems by `Gemfile.lock`, without the groups `development` and `test`. The lockfile needs Linux among its
   platforms: `bundle lock --add-platform aarch64-linux x86_64-linux`.
2. For Rails, makes the files of its pages (`assets:precompile`).
3. Starts Rails, or what `config.ru` has with Puma, or the `web` line of a `Procfile`.

**The `Dockerfile` that `rails new` writes isn't used,** and the log says so: its app writes into its own folder when it
starts, which it can't here. One that was changed for it (`RUN rm -rf tmp && ln -s /tmp tmp`), one that starts something
else, and one that is named as `dockerfile` is used as it is.

Ruby is the exact version the `Gemfile` names, else the newest patch of the one in `.ruby-version` or `Gemfile.lock`,
else 4.0. What `pg`, `mysql2`, `ruby-vips`, `rmagick` and `psych` need of the system is there. Rails needs
`SECRET_KEY_BASE` or `RAILS_MASTER_KEY` among the app's variables. Rails 8 has four databases in production, each with an
address of its own: `DATABASE_URL`, `CACHE_DATABASE_URL`, `QUEUE_DATABASE_URL` and `CABLE_DATABASE_URL`. Migrations are the
release command (`bundle`, `exec`, `rails`, `db:prepare`).

### Elixir

1. Gets the packages by `mix.lock`, and compiles them and the app with `MIX_ENV=prod`.
2. For Phoenix, makes the files of its pages: `mix assets.setup` and `mix assets.deploy`, if `mix.exs` has them. The npm
   packages of `assets/package.json` are installed before, if there's a lockfile beside it.
3. Makes a release, and starts it. Whatever its name in `mix.exs`, it's called `app` in the image: the release command
   for migrations is `app`, `eval`, `Shop.Release.migrate` (`mix phx.gen.release` writes that function).

- **Variables:** a Phoenix app needs `SECRET_KEY_BASE`, `PHX_HOST` (its address: LiveView refuses connections from any
  other; msHosting has it in `HOSTING_URL`, which `config/runtime.exs` can read instead) and `DATABASE_URL`. `PHX_SERVER` is set.
- **Each copy is by itself** (`RELEASE_DISTRIBUTION=none`): no port for other Erlang programs, and `Phoenix.PubSub` reaches
  the visitors of one copy only.
- **Erlang doesn't wait busily** (`+sbwt none`): measured with a new Phoenix app at half a processor, in gVisor, it starts in
  4.6 seconds instead of 8.2, and a request takes 2.2 ms of CPU instead of 3.1. `ERL_FLAGS` among the app's variables
  changes that.
- A `Procfile` isn't read. The `Dockerfile` that `mix phx.gen.release --docker` writes works, too.

Elixir is the newest patch of the version in `.tool-versions`, with its Erlang (`1.19.3-otp-28`), or of the one that `mix.exs`
insists on (`~> 1.18.2`), else 1.20. Both images are Docker's own, `elixir:<version>` and its `-slim`.

### PHP

1. Installs the packages by `composer.lock`, without the development ones.
2. Serves `public`, `web` or the folder itself, wherever the `index.php` is, with Apache. A `.htaccess` counts. With
   Composer, whatever isn't a file goes to `index.php`. Nobody gets files that begin with a dot, `vendor`, or
   Composer's files.

- **PHP** is 8.5, or the nearest that `composer.json` asks for. Only PHP 8.
- **Extensions:** those that `composer.json` and the packages ask for (`ext-intl`), and always the ones for PostgreSQL
  and MySQL. Known are bcmath, calendar, exif, ftp, gd, gettext, gmp, intl, soap, sockets, zip, apcu and redis; another
  one needs a `Dockerfile`.
- **20 requests at once,** each with a process of its own. `WEB_CONCURRENCY` among the app's variables is another number:
  each takes some 30 to 60 MB.
- **Uploads** are 32 MB at most.
- **Laravel** writes in `/tmp/storage`, and logs to where the console shows it. It needs `APP_KEY` among the app's
  variables, and sessions and its cache in a database.
- **Symfony** gets no `.env`, and answers with an error without a variable it reads from there. So the log names them all:
  they have to be among the app's variables.

## Docker

GitHub's Linux runners have all it needs. It uses the job's builder if there is one
(`docker/setup-buildx-action`), else it makes one and removes it after the job. Docker's default builder
isn't enough: it can't say in the image which processors it's for, which msHosting checks.

An image for another processor than the runner's is emulated, which is slow: use `ubuntu-24.04` for
`linux/amd64`, and `ubuntu-24.04-arm` for `linux/arm64`.

## Code

Plain Node (the runner's `node24`), no dependencies: nothing but this folder and
`../secrets/workflow-commands.mjs` runs beside the password. `action.mjs` is the step and its clean-up,
`inputs.mjs` what the workflow says, `pull-request.mjs` the pull request it runs for, `api.mjs` msHosting's API, `build-plan.mjs` what is built (`plan-*.mjs`: a
site, and each language), `private-files.mjs` what nobody else should read, `docker.mjs` the runner's Docker. `index.mjs` and
`post.mjs` are what the runner starts: they only call `action.mjs`.
