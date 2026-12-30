# Codex Bridge

Start work from ChatGPT, follow it in the Codex terminal, and bring the final Markdown back to the same chat. You can also pick up a thread you started in the CLI.

```text
ChatGPT → Secure MCP Tunnel ← tunnel-client → http://127.0.0.1:8787/mcp
                                                 ↓
                                            Codex Bridge
                                                 ↓ WebSocket over Unix socket
Codex CLI ────────────────────────────────→ shared Codex App Server
```

Run all three processes as the same Linux user in one WSL distribution. The bridge uses Codex's existing login, configuration, project instructions, skills, MCP servers, sandbox and approvals. It sends no inference requests of its own.

## Start locally

Use [mise](https://mise.jdx.dev/), a logged-in Codex CLI with the shared daemon (developed against 0.180.0), and the Linux [tunnel-client](https://github.com/openai/tunnel-client) for ChatGPT access. Keep the checkout on the Linux filesystem.

```sh
mise trust
mise install
pnpm install --frozen-lockfile
cp -n config.example.json config.json
```

Edit the ignored `config.json` before starting. Set `projects` to a map of names and absolute paths to existing directories. A thread's canonical working directory must equal a configured root. Add separate entries for worktrees. The optional `port` defaults to 8787. Restart after editing.

```sh
codex app-server daemon version
# Only if there is no running daemon
codex app-server daemon start
mise run start
```

Wait for `Connected to Codex App Server`. The default socket is `$CODEX_HOME/app-server-control/app-server-control.sock`, with `CODEX_HOME` defaulting to `~/.codex`. Codex manages the socket and its symlink. For an existing custom server, set `socket` to its absolute socket **path** in a private user-owned directory. The bridge retries connections without starting, restarting or stopping Codex. Ctrl+C stops the bridge and leaves turns running.

Node 26 runs the TypeScript directly. Use `pnpm dev` for watch mode, `pnpm format` to format and `pnpm check` for formatting, lint and types.

## Work in the terminal

Normal `codex` uses the shared daemon when daemon auto-start is enabled. To select it explicitly, browse sessions or join the exact thread returned by the bridge, use the [native CLI](https://developers.openai.com/codex/cli/reference/).

```sh
codex --remote unix://
codex agents --remote unix://
codex --remote unix:// resume THREAD_ID
```

Multiple clients can join a running thread. Follow progress, steer, interrupt and respond to prompts there. Resume requires stored thread metadata. An empty ephemeral thread cannot be joined. The bridge creates persistent threads and starts the first turn before returning the attach command.

A session launched with `--no-daemon` or another server address has a separate live runtime. Its saved history may appear as unloaded or interrupted on this server even while it is running elsewhere. Finish it there before resuming here.

Codex sends ordinary requests to attached clients and [replays pending requests on resume](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server/src/request_processors/thread_lifecycle.rs). The bridge leaves decisions to Codex and the CLI. The first accepted answer resolves the prompt. Keep the terminal attached for [managed human-only checkpoints](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server/README.md). Codex can reject a command if no capable human client is present when it asks. Some identity checks are bound to a single eligible client.

## Connect ChatGPT

1. In [Platform Tunnels](https://platform.openai.com/settings/organization/tunnels), create a private tunnel and associate the intended ChatGPT workspace. Creation requires Tunnels Read + Manage. The runtime key and the account selecting the tunnel need Read + Use.
2. In the ignored `.env`, set `TUNNEL_ID` and `CONTROL_PLANE_API_KEY` as dotenv assignments. Use a [runtime key](https://platform.openai.com/settings/organization/api-keys). Only the three tunnel tasks load this file. Keep the key out of your shell, profile and command arguments.
3. Create the profile once. It targets the default bridge port and uses `127.0.0.1:8080` for health. If the bridge is running separately, use `mise run tunnel-run` in a second terminal.

```sh
chmod 600 .env
mise run tunnel-init
mise run tunnel-doctor
mise run tunnel-run
```

For subsequent foreground starts with both ports free, run **`mise run up`**. Ctrl+C or either task exiting stops the pair and leaves Codex running.

4. In [ChatGPT Plugins](https://chatgpt.com/plugins), choose **+**, **Add custom MCP server**, then **Tunnel**. Select the tunnel, choose no additional authentication, review access and create the plugin. Enable it in the chat. Rescan after tool or event changes.

**Keep this private.** The [tunnel](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels) controls remote access. The loopback endpoint assumes one trusted user. Any local process or authorized tunnel user that can reach it can direct Codex and read project results. Project checks restrict thread selection. Codex permissions govern what a prompt can do. Never paste credentials into prompts or results. The bridge masks common token formats but cannot recognize every secret.

## Using the bridge

- “List my recent Waypoint threads. Show the last completed answer from the one about redirects.”
- “Start a thread in bridge to review the reconnect logic. Give me the command to watch it.”
- “Steer that turn to focus on interrupted work. Tell me if Codex is waiting for input.”
- “List the turns since I took over in the terminal, then continue that thread with this prompt.”

`list_projects`, `list_threads` and `list_turns` discover native IDs. Lists default to 10 entries and allow up to 50. `get_status` includes the attach command. `get_result` defaults to the latest successful turn. Pass a turn ID to inspect a specific result or failure.

`start_thread` and `send_prompt` return after submission. Use `steer_turn` or `interrupt_turn` with both IDs for active work. To wait for the next turn, use `codex queue --remote unix:// --thread THREAD_ID --message 'Follow-up'`. Avoid simultaneous submissions from two clients. Codex can [treat a racing start as steering](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server/src/request_processors/turn_processor.rs).

### Automatic completion

In an eligible **cloud** chat, ask “Subscribe to turn.completed, turn.failed and turn.interrupted for this thread and turn. When one arrives, use get_result and summarize the outcome here.”

[OpenAI MCP Events](https://developers.openai.com/plugins/build/mcp-events) requires an explicit subscription. Include both IDs to catch a turn that already finished. Thread-only subscriptions follow new completions, including CLI work. Events carry just the project, IDs and status. Approval and input waits are visible through `get_status` and the CLI.

Subscriptions last up to 24 hours per refresh. The bridge checks the App Server every 10 seconds to recover missed notifications. It verifies and signs outbound HTTPS callbacks. Permit outbound HTTPS to the callback host.

Only a 2xx response confirms delivery. After six attempts for a transient error or one permanent error, the bridge pauses that subscription. Renew it before it expires to retry the missed event and resume delivery in order. Renewal preserves confirmed deliveries. HTTP 410 removes the subscription.

Private SQLite state in `~/.local/state/codex-bridge` contains subscription secrets, delivery positions and short-lived submission records. Conversation storage stays with Codex.

The SDK's Events extension targets MCP 2.0. The bridge registers OpenAI's three methods on the same endpoint for both MCP 2.0 and Streamable HTTP initialization. If events are missing, rescan the plugin and check cloud task and workspace eligibility. Use `get_status` and `get_result` manually if the hosted connection does not support subscriptions.

## Troubleshooting

- **Disconnected**. Check `codex app-server daemon version`, the socket owner, `CODEX_HOME` and the configured port. Check the [App Server protocol](https://developers.openai.com/codex/app-server/) against `codex app-server generate-ts --out "$(mktemp -d)"` after upgrades.
- **Missing thread**. Verify the exact working directory, server and account. The list excludes archived and noninteractive sessions. Use the returned attach command if a launcher changes your default server.
- **Uncertain submission**. Inspect the latest turns before retrying. The bridge never replays writes on reconnect. It deduplicates identical submissions for ten minutes across restarts. Preserve `requestKey` on retry. Change it only to deliberately repeat a prompt.
- **Tunnel offline**. Run `tunnel-client health --port 8080` or `mise run tunnel-doctor --health.listen-addr 127.0.0.1:0`. Check workspace association, key permissions and the profile URL. The tunnel has a 120-second deadline and a 10 MiB envelope limit.

## WSL background operation

Use one supervisor. Both run `mise run up --wait`, which waits for the configured bridge port, port 8080 and the `codex-bridge` tunnel profile to clear. When ready to hand off, press Ctrl+C in the old tunnel terminal and then in the old bridge terminal. Expect a brief disconnect. Leaving either running delays takeover.

Service startup checks the shared Codex daemon and calls `codex app-server daemon start` only if the default daemon is absent. It never restarts or stops Codex. A custom socket must be supplied by its owner.

### Windows logon task

For Ubuntu without systemd, [the installer](scripts/install-wsl.ps1) registers and starts **Codex Bridge** for the current Windows user. It assumes `timdorr`, this checkout under `~/src/timdorr/codex-bridge` and Linuxbrew. Run once from WSL.

```sh
powershell.exe -NoProfile -File "$(wslpath -w "$PWD/scripts/install-wsl.ps1")"
```

The hidden task keeps `wsl.exe` running after terminals close. It retries failures after one minute and starts at Windows sign-in. A WSL shutdown ends the Linux processes. A retry may reopen WSL. To resume immediately if the task is idle, run `Start-ScheduledTask -TaskName 'Codex Bridge'` in PowerShell.

Check the task from WSL. It can show `Running` during handoff, so check both listeners and tunnel readiness too.

```sh
powershell.exe -NoProfile -Command "Get-ScheduledTask -TaskName 'Codex Bridge' | Select TaskName,State"
codex app-server daemon version
ss -ltnp '( sport = :8787 or sport = :8080 )'
tunnel-client health --port 8080 --require-control-plane-poll
```

### systemd alternative

If the distribution runs systemd and the user manager is available, use the [user unit](systemd/codex-bridge.service) instead. It starts with the user manager and requires WSL to stay running.

```sh
mkdir -p ~/.config/systemd/user
ln -s "$PWD/systemd/codex-bridge.service" ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now codex-bridge.service
systemctl --user status codex-bridge.service
```
