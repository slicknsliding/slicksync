<div align="center">

<img src="client/public/android-chrome-512x512.png" width="96" alt="SlickSync logo" />

# SlickSync

**Multi-platform sync for your streaming apps and servers.**

Watch history, addons, home screens, catalogs and logins, kept in sync for every person
and profile on **Stremio**, **Nuvio**, **Jellyfin**, **AIOStreams** and **AIOMetadata**.

[![License: MIT](https://img.shields.io/badge/license-MIT-yellow?style=flat-square)](./LICENSE)
[![Docker Pulls](https://img.shields.io/endpoint?url=https://raw.githubusercontent.com/slicknsliding/slicksync/badges/docker-pulls.json&logo=docker&logoColor=white&style=flat-square)](https://hub.docker.com/r/slicknsliding/slicksync)
[![Bun](https://img.shields.io/badge/bun-1%2B-000000?logo=bun&logoColor=white&style=flat-square)](https://bun.sh)
[![Next.js](https://img.shields.io/badge/Next.js-16-black?logo=next.js&logoColor=white&style=flat-square)](https://nextjs.org) [![Fork of Syncio](https://img.shields.io/badge/fork%20of-Syncio-blueviolet?style=flat-square)](https://github.com/iamneur0/syncio)

[**Install**](#install) &nbsp;·&nbsp; [**What SlickSync does**](#what-slicksync-does) &nbsp;·&nbsp; [**Try it live**](https://slicksync.vip)

</div>

---

<a name="install"></a>

<a name="install-b"><img src=".github/readme/install.svg" alt="Install"></a>

These steps are for Traefik and a main `compose.yaml` that lists your apps. Is yours different?

[All my apps are in one compose.yaml](#one-compose) &nbsp;·&nbsp; [Each app has its own compose.yaml](#separate-compose) &nbsp;·&nbsp; [I don't use Traefik](#no-traefik)

**1.** Point a subdomain at your server, like `slicksync.example.com`.

**2.** Make a directory for it next to your other apps. For example:

```bash
sudo mkdir -p /opt/docker/apps/slicksync
cd /opt/docker/apps/slicksync
```

**3.** Create the `.env` with `sudo nano .env`. Put in your own subdomain, username and password, keeping the quotes:

```env
SLICKSYNC_HOSTNAME=slicksync.example.com
SLICKSYNC_PRIVATE_USERNAME=admin
SLICKSYNC_PRIVATE_PASSWORD='pick-a-password'
```

If your main `.env` has a `DOMAIN` line, `slicksync.${DOMAIN}` works too. Every other setting is optional and goes in here: [see them all](./env.example).

**4.** Create the compose file with `sudo nano compose.yaml` and paste this in. If your other apps use other names than `websecure` and `letsencrypt`, use theirs:

```yaml
services:
  slicksync:
    image: ghcr.io/slicknsliding/slicksync:private
    env_file: .env
    volumes:
      - slicksync_data:/app/data
    restart: unless-stopped
    labels:
      - "traefik.enable=true"
      - "traefik.http.routers.slicksync.rule=Host(`${SLICKSYNC_HOSTNAME?}`)"
      - "traefik.http.routers.slicksync.entrypoints=websecure"
      - "traefik.http.routers.slicksync.tls.certresolver=letsencrypt"
      - "traefik.http.services.slicksync.loadbalancer.server.port=3000"

volumes:
  slicksync_data:
```

**5.** Add it to the list in your main `compose.yaml`:

```yaml
include:
  - apps/slicksync/compose.yaml
```

**6.** Start it from the directory your main `compose.yaml` is in:

```bash
docker compose up -d slicksync
```

**7.** Open your subdomain, like `https://slicksync.example.com`, and sign in.

**Update:** `docker compose pull slicksync && docker compose up -d slicksync`

<a name="one-compose"></a>

<details>
<summary><b>All my apps are in one compose.yaml</b></summary>

<br>

Point a subdomain at your server, then:

**1.** Add these lines to your `.env`, with your own subdomain, username and password:

```env
SLICKSYNC_HOSTNAME=slicksync.example.com
SLICKSYNC_PRIVATE_USERNAME=admin
SLICKSYNC_PRIVATE_PASSWORD='pick-a-password'
```

**2.** Paste this into your `compose.yaml`, under `services:`

```yaml
  slicksync:
    image: ghcr.io/slicknsliding/slicksync:private
    environment:
      SLICKSYNC_PRIVATE_USERNAME: ${SLICKSYNC_PRIVATE_USERNAME}
      SLICKSYNC_PRIVATE_PASSWORD: ${SLICKSYNC_PRIVATE_PASSWORD}
    volumes:
      - slicksync_data:/app/data
    restart: unless-stopped
    labels:
      - "traefik.enable=true"
      - "traefik.http.routers.slicksync.rule=Host(`${SLICKSYNC_HOSTNAME?}`)"
      - "traefik.http.routers.slicksync.entrypoints=websecure"
      - "traefik.http.routers.slicksync.tls.certresolver=letsencrypt"
      - "traefik.http.services.slicksync.loadbalancer.server.port=3000"
```

**3.** Paste this at the bottom of the same file. If it already has a `volumes:` line, add only the second line under it:

```yaml
volumes:
  slicksync_data:
```

**4.** Start it, then open your subdomain:

```bash
docker compose up -d slicksync
```

</details>

<a name="separate-compose"></a>

<details>
<summary><b>Each app has its own compose.yaml</b></summary>

<br>

Do steps 1 to 4. SlickSync also has to be on the network Traefik uses, called `traefik` here. If yours has another name (`docker network ls` shows it), use that in both places. Add this under the last label:

```yaml
    networks:
      - traefik
```

And this at the end of the file:

```yaml
networks:
  traefik:
    external: true
```

Then run `docker compose up -d`.

</details>

<a name="no-traefik"></a>

<details>
<summary><b>I don't use Traefik</b></summary>

<br>

Do steps 2 and 3, and use this in step 4:

```yaml
services:
  slicksync:
    image: ghcr.io/slicknsliding/slicksync:private
    env_file: .env
    ports:
      - "3000:3000"
    volumes:
      - slicksync_data:/app/data
    restart: unless-stopped

volumes:
  slicksync_data:
```

Then run `docker compose up -d`.

- **Another proxy:** point your subdomain at port 3000.
- **No subdomain:** open `http://your-server:3000`.

</details>

Stuck, or running it for other people? See the [full install guide](./docs/DOCKER.md).

**Can't self-host?** [slicksync.vip](https://slicksync.vip) is the same app, free to register.

<a name="what-slicksync-does"></a>

<a name="does"><img src=".github/readme/does.svg" alt="What SlickSync does"></a>

<details>
<summary><a name="does-in-step"><img src=".github/readme/does-in-step.svg" alt="Keeps your apps in step: Finish it in one app, it shows in the others" align="center"></a></summary>

| | |
|:--|:--|
| **Keep in step** | Between Stremio, Nuvio, Jellyfin, AIOStreams and AIOMetadata, within minutes |
| **Each profile on its own** | Kids stays Kids, on every app |
| **Copy watch history** | Between sign-ins, profiles or people; preview first, undo for 7 days |
| **Nothing goes backwards** | Further-along titles stay put; nothing is removed |
| **You choose** | Each sign-in sends and receives, only receives, or stays out |

</details>
<details>
<summary><a name="does-watching"><img src=".github/readme/does-watching.svg" alt="Shows who’s watching: Now Playing, history and stats for everyone" align="center"></a></summary>

| | |
|:--|:--|
| **Now Playing** | Every app, live; shared logins credited to the right person |
| **History and watch time** | What really played, finished or dropped, rewatches |
| **Activity** | One card per viewing, with filters and a right-click menu |
| **Continue Watching and Coming up** | Aired episodes get an Out now tag with Play |
| **Caught up to…** | Mark a show watched up to an episode, with undo |
| **Spoiler guard** | An alert when someone gets ahead on a show you watch together |
| **Graveyard** | Bury, dig up or wipe a title |
| **Last seen** | Spot who stopped watching; leave test people out of the numbers |
| **Metrics** | Leaderboards, streaks, trends, Taste Profiles, Year in Review |
| **Public stats page** | Optional, per person |

</details>
<details>
<summary><a name="does-servers"><img src=".github/readme/does-servers.svg" alt="Manages your servers: Jellyfin, AIOStreams and AIOMetadata" align="center"></a></summary>

| | |
|:--|:--|
| **Sign-in** | Password or Quick Connect; SlickSync detects which server it is |
| **Watched marks** | Watched and resume points are written back; watchlist and ratings too if you want |
| **AIOStreams history** | Viewing in its apps (Odin, Infuse, Swiftfin…) becomes history |
| **Household users** | Become profiles: make one its own person, merge it back, set PINs |
| **Devices** | Sign a new one in with its code; see them all and sign them out |
| **Invites** | Can create the Jellyfin account too, switched off until you say yes |
| **Profile pictures** | Changed on either side, shown on both |
| **Collections** | AIOStreams Collections per profile; Jellyfin collections kept in step every 30 minutes |
| **Open in your own app** | AIOStreams, Swiftfin, Streamyfin, Infuse, or play on a device |
| **Config alerts** | AIOStreams changes made elsewhere alert you; Put back restores an earlier one |
| **Shared settings** | Two addons using one configuration are flagged |
| **Server health** | A test search per person, server versions and update notices |

</details>
<details>
<summary><a name="does-addons"><img src=".github/readme/does-addons.svg" alt="Sets up everyone’s addons: Change it once, every account follows" align="center"></a></summary>

| | |
|:--|:--|
| **One set for everyone** | Drag to reorder, protect, tag, bulk actions |
| **Edit in place** | Change an addon’s settings once; every user updates |
| **Preview before Sync All** | See who would change, and how, before anything is pushed |
| **Account Guard** | Addon changes made outside SlickSync, with Re-assert or Accept |
| **Health and backups** | Health checks, backup addons, optional proxy |
| **Templates** | Save a set, deploy it or share it as a code |
| **Your Jellyfin server as an addon** | Everyone in the group gets their own account |

</details>
<details>
<summary><a name="does-nuvio"><img src=".github/readme/does-nuvio.svg" alt="Runs your Nuvio home screens: Collections and rows, with one-click restore" align="center"></a></summary>

| | |
|:--|:--|
| **Collections editor** | Folders and sources, drag to reorder, preview before saving |
| **Templates** | A folder for every genre, built from the account’s own addons |
| **Cover art** | A URL, a GIF, or Nuvio’s Community Covers |
| **Problem folders flagged** | A broken source, or an empty folder that never shows on the device |
| **Copy and share** | Between profiles, as a file, or as a share code |
| **Home rows** | Reorder, rename, hide; copy the whole layout to another profile |
| **Guards** | A sudden wipe alerts you, with one-click Restore |
| **Profiles** | Make one its own person, merge it back, or stop tracking it |
| **Sign-in** | QR or device code, or email and password; sign in a Nuvio TV with the code it shows |
| **SlickTrax rows** | Continue Watching slots in among the home rows; hide or reorder per person |
| **Linked catalogs** | A folder that follows a SlickSync catalog |
| **Their servers in Nuvio** | Puts their Jellyfin, AIOStreams or AIOMetadata server in for them |
| **Self-hosted Nuvio** | Point an account at your own Nuvio server |

</details>
<details>
<summary><a name="does-stremio"><img src=".github/readme/does-stremio.svg" alt="Gives Stremio more: Watch tracking and rows, no Trakt needed" align="center"></a></summary>

| | |
|:--|:--|
| **Watch tracking** | Live Now Playing and full history, without Trakt |
| **SlickTrax rows** | Continue Watching, Watchlist and your catalogs as a normal addon |
| **Live pauses** | With SlickTrax on, play, pause and stop show the moment they happen |
| **Patch Cinemeta** | Remove its search, catalogs or metadata per person; restore exactly |
| **Profiles** | Make one its own person, merge it back, or stop tracking it; a PIN is asked for once |
| **QR sign-in and merge** | Sign in without a password; merge with a Nuvio account |

</details>
<details>
<summary><a name="does-find"><img src=".github/readme/does-find.svg" alt="Finds something to watch: Discover, watchlists and your own catalogs" align="center"></a></summary>

| | |
|:--|:--|
| **Discover** | Sort by genre, decade, rating or length; Surprise me |
| **Anime** | This season’s shows with countdowns, watch order and the right episode numbers |
| **Describe it** | Find a title from a half-remembered plot |
| **People pages** | Every actor and director; Only what I haven’t seen; Follow |
| **Title details** | Ratings, trailer, where to watch, More Like This, Finish the saga |
| **Watchlist and For You** | Suggestions from what they really watch; drag to rank the Watchlist, Not interested tunes it |
| **Catalogs** | Build your own or import from MDBList, TMDb, Trakt, AniList, MyAnimeList, SIMKL |
| **Smart Catalogs** | Criteria instead of a list, refreshed daily |
| **Share a catalog** | Auto-refresh, export, or publish to another household |
| **Bring your history** | Letterboxd, IMDb, Trakt, Netflix, TV Time, Plex, Tautulli, Movary |
| **Scrobbling** | Trakt-compatible, for Infuse or Kodi |
| **LumiereDB** | Optional: typo-proof search and IMDb’s Trending |

</details>
<details>
<summary><a name="does-kids"><img src=".github/readme/does-kids.svg" alt="Looks after the kids: Daily limit, bedtime and age limit" align="center"></a></summary>

| | |
|:--|:--|
| **Daily limit, Bedtime, Age limit** | For each person or profile (no age limit on AIOStreams) |
| **Pauses** | Nothing more plays until the pause ends, on every app |
| **Bedtime on Jellyfin** | A Jellyfin server keeps to it by itself, even while SlickSync is down |
| **Resume now** | Gives the rest of the day back |
| **Kid-safe catalogs** | Only the content ratings you allow |

</details>
<details>
<summary><a name="does-vault"><img src=".github/readme/does-vault.svg" alt="Keeps keys and backups safe: An encrypted Vault and automatic backups" align="center"></a></summary>

| | |
|:--|:--|
| **Vault** | Every key and login, encrypted, with expiry alerts, costs and a spend forecast |
| **Add by kind** | Pick what it is; the form asks only for what that kind needs |
| **Real checks** | Debrid, usenet, IPTV, Stremio, Nuvio, Jellyfin, AIOStreams, metadata keys; test everything at once |
| **Renewals** | Dates move by themselves, or one press on *I renewed it*, with undo |
| **Used by** | The addons and configurations that carry each key; change it once and they update |
| **Backup keys and Key Pool** | Take over on failure; rotate across up to ten |
| **Debrid usage** | Live usage and auto-remove for old torrents |
| **Lifetime and free plans** | No end date, no warnings, kept out of the monthly total |
| **Notes** | Recovery codes and PINs, encrypted like the rest |
| **Backups** | Checked readable, optional encrypted off-site copies (S3, WebDAV) |
| **Restore** | One person or everything from a backup, a Recovery Kit, and a 30-day Trash |
| **Delete with Undo** | A delete asks once on the button, then offers Undo |
| **Move and update** | A new server with one code; updates itself if you let it, and goes back if one fails |
| **Sign-in security** | Passkeys, 2FA and SSO, alongside the password |
| **Your own keys** | Each account’s API keys come first |
| **Limits and checks** | Rate and upload limits; addresses checked before fetching |
| **Your data** | Self-service export and deletion; API docs at `/api/docs` |

</details>
<details>
<summary><a name="does-household"><img src=".github/readme/does-household.svg" alt="Fits your household: Own pages, alerts, themes and a phone app" align="center"></a></summary>

| | |
|:--|:--|
| **Each person’s own page** | Their own sign-in, Home, Library, Activity and notifications |
| **Notifications** | Push and bell first, Discord optional; one alert per outage, digest, monthly recap |
| **Automation** | Rules on real events: a watch, an addon going down, a schedule |
| **Arrange any page** | Move, fold, hide and stretch; your own menu bar |
| **Themes** | Ten built in or your own; share them as a code |
| **Page design** | Classic or v2, grid or list, density, start page |
| **Installs like an app** | Phones and desktops, with push and an icon badge |
| **Opens fast** | Live updates without refreshing; posters kept on your own box |
| **Command palette** | Ctrl+K / Cmd+K jumps to anything and answers questions |
| **System Health** | Sync drift, addon uptime, key checks, servers up or down |

</details>

In the app, `/guides` explains each one.

---

Built on [Syncio](https://github.com/iamneur0/syncio) by iamneur0. Thanks to [Avangelista](https://github.com/Avangelista) (Nuvio integration), [Sonicx161](https://github.com/Sonicx161/AIOManager) (Vault inspiration), [0xConstant1](https://github.com/0xConstant1) (LumiereDB) and [cedya77](https://github.com/cedya77/aiometadata) (AIOMetadata). [Original README](./docs/README.upstream.md) · [MIT license](./LICENSE)

<sub>With LumiereDB connected, some titles come from IMDb's public datasets. This product uses the TMDB API but is not endorsed or certified by TMDB.</sub>

SlickSync isn't affiliated with or endorsed by any project, service or person named here.

[Report a bug](https://github.com/slicknsliding/slicksync/issues/new?template=bug_report.yml) · [Suggest an improvement](https://github.com/slicknsliding/slicksync/issues/new?template=feature_request.yml) · [Ask a question](https://github.com/slicknsliding/slicksync/issues/new?template=question.yml)
