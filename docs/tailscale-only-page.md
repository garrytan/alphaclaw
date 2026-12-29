# The page only over Tailscale

By default anyone on the internet can reach AlphaClaw's sign-in page. With this option on, the page, its API, the Control UI, the terminal and the chat open only on devices in your [Tailscale](https://tailscale.com) network. The sign-in stays as it is: Tailscale is a second lock, not a replacement for the password. Outside services (webhooks, Gmail, OAuth, Agent Relay) keep working on the public address. Back to [README.md](../README.md).

It is off by default.

```mermaid
flowchart LR
  device[Your device on Tailscale] --> serve[tailscale serve] --> page[127.0.0.1:3001] --> app[AlphaClaw]
  internet[Internet] --> platform[Platform proxy] --> port[public port] --> gate{on the list?}
  gate -- yes --> app
  gate -- no --> refused[403 tailscale_only]
```

AlphaClaw tells the two apart by the port a connection arrived on, never by a header a caller could forge. On the page's port it also refuses what Tailscale Funnel or another proxy brings from the internet: `tailscale serve` replaces those headers itself.

## Turn it on

1. The server must be in your tailnet and `tailscaled` must be running there, also after a restart. AlphaClaw does not start it.
2. Send a free HTTPS port of the server's Tailscale name to the page. Use `serve`, not `funnel`:

   ```bash
   tailscale serve --bg --https=443 http://127.0.0.1:3001
   ```

3. In your **deployment environment** (the platform's settings, not `.env` or the Environment page), set the address from step 2 and redeploy:

   ```bash
   ALPHACLAW_TAILNET_PAGE_URL=https://box.example.ts.net
   ```

   With another port in step 2, add it here: `https://box.example.ts.net:8446`. If 3001 is taken on the server, set `ALPHACLAW_TAILNET_PAGE_PORT` and use the same number in step 2.
4. Open the address on a device with Tailscale on, and sign in. Then open the public address: it refuses, and shows a link to the Tailscale address.

Keep `ALPHACLAW_SETUP_URL` on the public address. Webhook, Gmail and OAuth redirect addresses are built from it and don't change. Links meant for you (rescue, secret and approval links, watchdog notices, invites) use the Tailscale address.

Anyone your tailnet policy lets reach the server gets as far as the sign-in page, so a shared tailnet may want a rule for that port.

## Turn it off

Remove `ALPHACLAW_TAILNET_PAGE_URL` from the deployment environment and redeploy. This works from the platform's own site, also when Tailscale is down or you can't open the page. Nothing else has to be undone.

A value AlphaClaw can't read as an address keeps the page closed on the internet, with a warning in the log. It never opens the page by mistake.

## What stays public

Everything not in this table is closed on the public address, also routes added later. Each of these checks its own token, signature or single-use state, and none gives a sign-in.

| Path | For |
|---|---|
| `/health`, `/health/ready` | platform health checks |
| `/hooks/<name>`, `/webhook/<name>` | webhook deliveries |
| `/gmail-pubsub` | Gmail push |
| `/oauth/<id>` | OAuth callback aliases of webhooks |
| `/oauth/mcp/callback`, `/oauth/mcp/callback/complete` | an MCP server's sign-in returning |
| `/oauth/provider/callback` | a model provider's sign-in returning |
| `/relay/mcp`, `/relay/key/call` | Agent Relay clients |
| `/relay/oauth/token`, `/relay/oauth/register`, `/relay/oauth/revoke` | Agent Relay clients getting a token |
| `/relay/provenance-key` | the public key Agent Relay clients check messages with |
| `/.well-known/oauth-authorization-server`, `/.well-known/oauth-authorization-server/relay/oauth` | Agent Relay's OAuth discovery |
| `/.well-known/oauth-protected-resource`, `/.well-known/oauth-protected-resource/relay/mcp` | Agent Relay's OAuth discovery |

A browser that comes back from Google, Codex or Slack, that an app sends to you for approval, or that opens one of OpenClaw's own links is passed on to the Tailscale address with nothing processed on the public one:

| Path | For |
|---|---|
| `/auth/google/callback`, `/auth/codex/callback`, `/slack/oauth/callback` | your sign-in with that service returning |
| `/relay/oauth/authorize` | an app asking you to approve it |
| `/openclaw`, `/openclaw/<page>` | OpenClaw's own links, which start with the public address |

Any other page opened in a browser on the public address gets a short refusal (403) with a link to the Tailscale address, and a reminder that Tailscale has to be on and that another VPN, such as Mullvad, can block it. Programs get `{"code":"tailscale_only"}` without the address.

So anyone who opens the public address can see the server's Tailscale name, and nothing else. The name opens nothing without a device in your tailnet.

Processes on the server itself still call the API on the public port over loopback, with the agent's token or an internal secret. A session cookie is dropped there, and signing in is not possible there.

## What stops working without Tailscale

- The page, the Control UI and every link to them, on any device outside your tailnet.
- OpenClaw apps and nodes that connect to the gateway's WebSocket through the public address, and the Chrome extension relay. Put those devices on Tailscale and use the Tailscale address.
- The A2A channel (`/a2a/v1`, `/.well-known/agent-card.json`) and the OpenAI-compatible API (`/v1`), for callers outside your tailnet.
- Scripts that sign in with the password on the public port. Use port 3001 on the server instead.

While AlphaClaw restarts, the Tailscale address answers 502 until it is back.

## The sign-in list

**Home → Sign-ins** lists every sign-in and sign-out with time, address and browser, and what did not get in: wrong passwords, too many tries, and sign-ins tried on the public address. It works with this option off too. Admins who signed in can read it; members and the agent can't through the API. It holds no password, email or token, is kept in `db/auth.db` (mode `0600`) for 180 days, and never leaves the server.

The browser is what the device says about itself. The address behind a page request is the one Tailscale gives the device.
