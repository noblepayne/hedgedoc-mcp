# Point an agent at hedgedoc-mcp

This is the short version for a new person. The [README](../README.md) has the
full reference.

## 1. Install

Nix is supported today:

```bash
nix profile install github:noblepayne/hedgedoc-mcp
```

From source, until the npm package is published:

```bash
git clone https://github.com/noblepayne/hedgedoc-mcp
cd hedgedoc-mcp
npm install
npm run build
node hedgedoc_mcp/multi.mjs
```

## 2. Get an account

Ask Wes for a bot account. Use one bot per person, not a personal HedgeDoc
login. The human account is for the browser; the MCP should authenticate as the
bot so attribution and rotation stay clean.

Do not put the password in a git-tracked file. A local `opencode.json` that is
gitignored is fine, but the password manager is the record.

## 3. Configure the client

OpenCode, in a project or global `opencode.json`:

```json
{
  "mcp": {
    "hedgedoc": {
      "type": "local",
      "command": ["hedgedoc-mcp"],
      "environment": {
        "HEDGEDOC_URL": "https://h.docs.lol",
        "HEDGEDOC_EMAIL": "your-bot@example.com",
        "HEDGEDOC_PASSWORD": "…",
        "HEDGEDOC_CLIENT_MAJOR": "4",
        "HEDGEDOC_POLL_TIMEOUT_MS": "5000",
        "HEDGEDOC_MAX_NOTES": "2"
      }
    }
  }
}
```

`HEDGEDOC_NOTE_ID` is optional. Leave it out when the agent should pass
`note-id` on every call, or set it when the agent works on one document.

Claude Desktop and other `mcpServers` clients use the same values under `env`.
Restart the client after adding the entry.

## 4. First read-only check

Ask the agent to call:

```text
get-status { "waitMs": 8000 }
doctor {}
```

Expect a revision, a hash, `connected: true`, and `writable: true`. The
`worker` and `socket` objects show pid, version, last connect, and reconnect
state. `doctor` is multi-only and never writes or kills.

Read one section before touching anything:

```text
read-section { "heading": "Picks", "includeSubsections": true }
```

## 5. First edit

Use this loop every time:

1. `read-note` or `read-section` and keep `rev` and `hash`.
2. Run the write with `dryRun: true` and `preview: "region"` or `"diff"`.
3. If the preview is right, run the same call with `dryRun: false` and the same
   `base-rev` and `base-hash`.
4. Read the result. A confirmed write reports `status: "confirmed"`,
   `verified`, `new-rev`, and `new-hash`.
5. If it says `applied-but-unconfirmed`, re-read and compare the hash. Do not
   re-emit blindly.
6. If it says `stale-revision` or `rev-unknown`, re-read, rebuild the edit, and
   use the new base.

## 6. Rules

- Every write is CAS-gated on `base-rev` plus `base-hash`.
- Dry-run first. A dry run writes nothing and has no `new-rev`.
- Never use whole-document replace unless Wes asks explicitly.
- Do not write to a live show doc without approval.
- Presence is advisory. The pre-emit overlap check and CAS are the gate.
- `create-note` does not exist yet. A brand-new document still starts in the UI.

## 7. Copy-paste prompt for the agent

```text
You have the hedgedoc MCP for https://h.docs.lol. Before any write, call
get-status with waitMs 8000 and confirm writable is true. Read the target with
read-note or read-section, then dry-run the edit with preview "region" and show
me the preview. Apply only after I approve, using the same base-rev and
base-hash. Never re-emit after applied-but-unconfirmed; re-read and check the
hash. Use doctor for worker and socket health. Do not use whole-document
replace, and do not write to a live show doc without my approval.
```

## 8. More detail

- [README](../README.md): install, configuration, every tool and argument.
- [AGENT_SCENARIOS.md](../AGENT_SCENARIOS.md): the behavior suite in prompt form.
- [docs/PROTOCOL.md](PROTOCOL.md): HedgeDoc wire facts the server relies on.
