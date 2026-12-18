# Full install guide

The [README](../README.md#install) has the short version. This page has the rest.

- [Good to know](#good-to-know)
- [Settings](#settings)
- [Running it for other people](#running-it-for-other-people)
- [Installed with git clone](#installed-with-git-clone)
- [When something goes wrong](#when-something-goes-wrong)
- [What is in the image](#what-is-in-the-image)

## Good to know

- **Always set a username and password.** Without both, there is no sign-in page and anyone who can reach SlickSync can manage it. Leave them out only behind a login page of your own (Authelia, Authentik, Cloudflare Access).
- **Keep the data.** Everything is in the `slicksync_data` volume: the database, the key your logins are locked with, backups and pictures. Updating never touches it; `docker compose down -v` deletes it.
- **Open it once from the address your devices use.** SlickSync learns it from that, and puts it in the rows and links it makes. Or set `PUBLIC_APP_URL`.
- **A folder instead of the volume?** Make it writable first: `sudo chown -R 1001:1001 ./data`, then use `./data:/app/data`.
- **Behind a login page of your own?** Let `/trax/`, `/stream/` and `/api/users/public-stats/` past it. Apps and shared links can't sign in there.
- The images are also on Docker Hub, as `slicknsliding/slicksync`. `:beta` is for trying what isn't released yet.

## Settings

They all go in `.env`, and every one of them is optional. [env.example](../env.example) lists them all; these are the ones people change:

| Setting | What it does |
|---|---|
| `PUBLIC_APP_URL` | The address devices reach it on, if you never open it from there yourself |
| `ACCOUNT_TIMEZONE` | Your timezone, like `Europe/London` (also in Settings) |
| `TRUST_CLOUDFLARE` | `true` only behind Cloudflare's proxy (orange cloud), so limits see real visitors |
| `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET`, `OIDC_REDIRECT_URI` | Sign in with SSO (all four) |
| `AIOSTREAMS_URL`, `AIOSTREAMS_AUTH_USERNAME`, `AIOSTREAMS_AUTH_PASSWORD` | Your AIOStreams, for live Now Playing through its proxy |
| `LUMIERE_DB_URL` | A [LumiereDB](https://github.com/cedya77/aiometadata/blob/dev/docs/lumiere-db.md) to use |
| `SIMKL_CLIENT_ID` | Lets people connect SIMKL |
| `NUVIO_SUPABASE_URL`, `NUVIO_SUPABASE_ANON_KEY` | Another Nuvio server |

After a change, run `docker compose up -d slicksync`.

## Running it for other people

There are two kinds of install:

| | Private | Public |
|---|---|---|
| For | One household | Many separate groups |
| Accounts | One, yours | Anyone can register; each is kept apart |
| Database | SQLite, built in | PostgreSQL, in its own container |
| Image | `:private` | `:public` |

The README installs the private one. For the public one:

```bash
git clone https://github.com/slicknsliding/slicksync.git
cd slicksync
cp env.example .env
```

Fill in `JWT_SECRET` and `ENCRYPTION_KEY` (make each with `openssl rand -base64 32`) and `POSTGRES_PASSWORD` in `.env`, then:

```bash
docker compose -f docker-compose.public.yml up -d
```

It opens port 3000 to that machine only, for your reverse proxy. `SLICKSYNC_BIND=0.0.0.0` in `.env` opens it to every network the machine is on.

`/register` gives each account a UUID to sign in with. Save it, there is no recovery. Set `SUPERADMIN_PASSWORD` to manage accounts at `/superadmin`.

## Installed with git clone

Older installs use `docker-compose.private.yml` from this repository. That keeps working. To update:

```bash
docker compose -f docker-compose.private.yml pull
docker compose -f docker-compose.private.yml up -d
```

Its port is open to that machine only; `SLICKSYNC_BIND=0.0.0.0` in `.env` opens it to your network.

> [!WARNING]
> **Installed before 1.88.0?** The compose file had no volume then. Move your data first: see the [1.88.0 notes](https://github.com/slicknsliding/slicksync/releases/tag/v1.88.0).

## When something goes wrong

```bash
docker compose logs slicksync
```

- **The page doesn't open through Traefik:** SlickSync has to be on a network Traefik is on, and `websecure` and `letsencrypt` have to be the names your Traefik uses.
- **Database errors on the first start:** `/app/data` has to be writable by `1001:1001`.
- **Decryption errors after an update:** `data/server_secret.key` was lost or changed. Put it back from a backup.
- **"Credentials may be invalid", but history still updates:** run `docker compose exec -e DATABASE_URL=file:///app/data/sqlite.db slicksync node scripts/consolidate-encryption-keys.js`, and again with `--apply --sync-keyfile` to fix it.
- **SlickTrax rows are missing on a device:** open SlickSync from the address your devices use, and let `/trax/` past any login page.
- **A server at home won't sign in on slicksync.vip:** a shared install can't reach private addresses. Use a public address, or host SlickSync yourself.
- **Jellyfin collections aren't renamed or have no cover:** that needs an administrator's sign-in.

## What is in the image

One container runs the website on port 3000 and the server behind it on port 4000. Only port 3000 needs to be reachable. `FRONTEND_PORT` and `BACKEND_PORT` change them. SlickSync doesn't do HTTPS itself; your reverse proxy does.

The image checks its own health, so `docker ps` shows whether it is up. The database is brought up to date on every start.

On a private install the encryption key makes itself on the first start and is kept at `data/server_secret.key`. Keep a copy somewhere else: the Vault's nightly backup is locked with it. A database snapshot taken with a passphrase carries it, and `scripts/restore-data-snapshot.js` puts it back.

To build it yourself, `INSTANCE=private` or `INSTANCE=public` picks the kind:

```bash
docker build --build-arg INSTANCE=private -t slicksync .
```
