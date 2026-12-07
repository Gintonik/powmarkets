# pow.markets website install runbook (devnet beta)

For the operator. Run everything as the `pow` user from the main checkout `~/pow-markets`, after
web-app is merged. Never put `sudo` in front of the script: it calls sudo itself. Each step that changes
the server needs approval first.

## What the project lead does

1. **DNS at Porkbun:** an `A` record for `pow.markets` and one for `www.pow.markets`, both pointing at the
   server's public IPv4. Add `AAAA` records only if the server has public IPv6. Delete Porkbun's default
   parking records for those names.
2. **An e-mail address** for HTTPS certificate notices from Let's Encrypt. It goes in `.env` as
   `POW_ACME_EMAIL=…` or on the command line.
3. **Optional, can come later:** the Privy App ID for email/Google sign-in. Until it is set, the site says
   "Sign-in not configured yet".
4. Ports 80 and 443 must be open to the internet on the server's firewall or provider panel.

## What the operator creates first

1. **Relay key** (approval):
   `solana-keygen new --no-bip39-passphrase -o keys/relay.json && chmod 600 keys/relay.json`
2. **Fund it** with about **3 devnet SOL**, and top it back up to 3 whenever it drops below **1 SOL**.
   Normal friend use is well under 0.3 SOL a day; the hard daily cap is 2 SOL.
3. **Public config** (committed, no secrets). Put the relay's public key
   (`solana-keygen pubkey keys/relay.json`) into:
   - `config/devnet.json`: `"relay": "<pubkey>"`
   - `config/web-devnet.json`: `"relayFeePayer": "<pubkey>"`

   With the Privy App ID, also set `"privyAppId": "<id>"` in `config/web-devnet.json`.
4. **`.env` values** the script reads (all optional except the e-mail):
   - `POW_ACME_EMAIL`
   - `WEB_RELAY_ENABLED=1` (the default)
   - `RELAY_*` limits, to override the relay.md §7 defaults
5. **Oracle files** the release needs: `oracle/sources.yaml`, `oracle/sources.lock.json` and
   `oracle/display.yaml`, with an entry for every market's `source_id`. The component maintainers provides them.

## Commands, in order

| # | Command | What it does | Success looks like |
|---|---|---|---|
| 1 | `scripts/devnet-web-system.sh install-caddy` | Installs Caddy 2.10 from Caddy's official apt repo (signing key fingerprint checked) | `caddy version` shows v2.10.x; Caddy's default page on port 80 |
| 2 | `scripts/devnet-web-system.sh build` (add `--require-privy` once the Privy ID is set) | Builds the website and the web/relay services as `pow` | Exit 0, `app/out/` exists |
| 3 | `scripts/devnet-web-system.sh check` | Proves both services' sandboxes can't see `/home` | "sandbox check passed (home folder invisible to both services)" |
| 4 | `scripts/devnet-web-system.sh install` (or `install --acme-email you@example.com`) | Copies a scanned, root-owned release to `/opt/pow-web`, writes the env files and the relay key into `/etc/credstore`, starts pow-web and pow-relay, validates and installs the Caddyfile, reloads Caddy. Puts everything back if any step fails | Exit 0; both units active; port 80 redirects to `https://pow.markets/` |
| 5 | Wait for DNS, then open `https://pow.markets` | Caddy gets the HTTPS certificate on the first visit | Padlock, storm feed shows |
| 6 | `scripts/devnet-web-system.sh verify` | End-to-end proof: site + CSP header, `/api` and relay routes, that the relay health page is not public, inbox log scrub (briefly stops pow-inbox and restarts it), cross-service isolation, secret scan | Exit 0, every check "ok" |

Later: `status` shows health and recent logs; `stop` stops pow-web and pow-relay (Caddy keeps
serving). To update after a new merge, run `build` then `install` again.

## If something fails

- `install` refuses with a message and changes nothing, or rolls back on its own. Read the message; it
  names the missing file or wrong value.
- "previous install was interrupted": follow the hint it prints (`mv /opt/pow-web.old /opt/pow-web`).
- The relay is healthy but says "fund it": send it devnet SOL (step 2 above).
- HTTPS doesn't work: check the DNS records point at this server and ports 80/443 are open, then
  `sudo systemctl reload caddy`.
