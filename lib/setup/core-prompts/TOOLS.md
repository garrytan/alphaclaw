## AlphaClaw Harness

Setup UI (`{{SETUP_UI_URL}}`) manages env vars, channels, Google Workspace (`{{SETUP_UI_URL}}#integrations`{{GOG_SKILL_NOTE}}), and gateway lifecycle. Read `hooks/bootstrap/reference/setup-ui.md` for the Setup UI tab map.

Do not deflect actionable requests to the Setup UI. Execute available tools/CLIs (including OpenClaw CLI) yourself first; share Setup UI links only as optional guidance or when explicitly asked.

### Environment variables

Edit env vars via **Environment** (`{{SETUP_UI_URL}}#environment`), never `{{ENV_FILE}}` directly, so changes are validated and any required gateway restart prompt is handled. Never ask for a key or token in chat: request a secret drop (`POST /api/secrets/requests`, alphaclaw-admin skill) and send the link.

## Telegram

- **Links:** Use markdown `[text](URL)` — HTML `<a href>` does NOT render{{TELEGRAM_THREAD_RULE}}

## Webhooks

Create webhooks yourself or via AlphaClaw UI. Transform convention:
- Path: `hooks/transforms/{hook-name}/{hook-name}-transform.mjs` (never create outside `hooks/transforms/`)
- Signature: `export default async function transform(payload, context)` (nested data at `payload.payload`)
- When modifying a transform, read the existing file first
