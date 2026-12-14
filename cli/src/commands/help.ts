import { CREATABLE_AGENT_FLAVORS, getFlavorLabel } from '@berry/protocol'

export function printCliHelp(): void {
    const agents = [...CREATABLE_AGENT_FLAVORS].sort().map((agent) => (
        `  ${`berry-bot ${agent}`.padEnd(31)} ${getFlavorLabel(agent)}`
    )).join('\n')

    console.log(`Berry Bot - Coding agents with remote control

Usage:
  berry-bot                       Choose an agent interactively
  berry-bot <agent> [options]      Start an agent session
  berry-bot <command> [options]    Run a Berry Bot command

Agents:
${agents}

Commands:
  berry-bot auth                  Manage authentication
  berry-bot resume [id]           Choose or resume an existing Berry Bot session
  berry-bot attach …              Experimental bridge to an external Codex thread
  berry-bot detach <id>           Detach Berry Bot without stopping the external engine
  berry-bot codex-desktop setup   Automatically sync ChatGPT Codex sessions on macOS
  berry-bot core                  Start Berry Core (API and web)
  berry-bot agent                 Manage Berry Agent on this device
  berry-bot hub                   Alias for berry-bot core
  berry-bot server                Alias for berry-bot hub
  berry-bot runner                Manage the background runner
  berry-bot doctor                Run diagnostics and troubleshooting
  berry-bot ping-peer             List peers or message another session
  berry-bot inspect-peer <id>     Read another session's metadata and messages
  berry-bot set-mode <id> <mode>  Change a session's permission mode
  berry-bot peer-answer <id> <req> Answer another session's pending question or permission
  berry-bot item …                A bot's ledger of deliverables and decisions
  berry-bot task …                Schedules for a session: repeating, one-shot, queued (hub-run)
  berry-bot usage [--json]        When agents were working, across machines
  berry-bot mcp                   Start the MCP stdio bridge

Options:
  -h, --help                      Show Berry Bot help
  -v, --version                   Show Berry Bot version

Examples:
  berry-bot                       Choose an installed agent
  berry-bot claude --resume       Resume a Claude session
  berry-bot codex --yolo          Start Codex with automatic approvals
  berry-bot auth login            Configure authentication

Agent options belong after the agent name; supported options vary by agent.
Scripts and non-interactive shells must specify an agent explicitly.`)
}
