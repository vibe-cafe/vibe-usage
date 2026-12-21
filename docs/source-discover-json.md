# `source discover --json` contract (schemaVersion 1)

`npx @vibe-cafe/vibe-usage@latest source discover --json` (or `bun x …`) prints
one JSON object listing every usage source registered in `TOOLS` and whether its
data directory or store is present on this machine. Desktop apps render this as
a read-only 「用量来源」 view separate from 「订阅配额」 (`vibe-usage-app#282`).

## Guarantees

- **Local and read-only.** It reads `config.json` (for `codexExtraHome` and
  `extraRoots`) and checks each tool's data-directory or database file presence.
  It never runs a parser, reads credentials or subscription quotas, launches an
  external tool binary, writes or deletes a file, reaches the network, or
  uploads anything.
- **Whitelist only.** Every item emits only the tool's fixed `id`, fixed display
  `name`, boolean `detected`, and `mergedInto` (`string[] | null` of fixed
  source ids). No filesystem path, username, hostname, account handle, or key
  ever appears.
- **stdout carries only the JSON document; exit code 0.** Unknown subcommands or
  flags write an error to stderr and exit 1.

## Compatibility rules for consumers

- Check `schemaVersion === 1`. Any other number is an incompatible schema
  version: surface an actionable message rather than an empty list.
- Within `schemaVersion` 1, fields and new source entries are only **added**.
  Consumers must ignore unknown object keys and render newly added sources
  directly from `id` / `name` / `detected` without a hardcoded client allowlist.
- A CLI release predating `source` prints `Unknown command: source` on stderr
  and exits 1: surface an actionable "CLI outdated" prompt instead of an empty
  card.

## Fields

| Field | Type | Meaning |
|---|---|---|
| `schemaVersion` | `1` | Contract version. |
| `sources[]` | source | Every entry in `TOOLS`, in registry order. |

**source** (one `sources[]` item):

| Field | Type | Meaning |
|---|---|---|
| `id` | string | Upload source id (`claude-code`, `codex`, `mcode`, `kilo`, …). |
| `name` | string | Display name (`Claude Code`, `Codex CLI`, `MiniMax Code`, `Kilo`, …). |
| `detected` | boolean | A local data directory or store (including configured `codexExtraHome` / `extraRoots`) exists on this machine. |
| `mergedInto` | string[] \| null | For a tool without a standalone parser whose rows merge into other upload sources, the target source ids (`cindy` → `["codex", "pi-coding-agent"]`). `null` for every other source. |

## Example

```json
{
  "schemaVersion": 1,
  "sources": [
    { "id": "alma", "name": "Alma", "detected": false, "mergedInto": null },
    { "id": "cindy", "name": "Cindy", "detected": false, "mergedInto": ["codex", "pi-coding-agent"] },
    { "id": "claude-code", "name": "Claude Code", "detected": true, "mergedInto": null },
    { "id": "codex", "name": "Codex CLI", "detected": true, "mergedInto": null }
  ]
}
```
