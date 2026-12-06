// drop serve, the development server: bun cli/main.ts serve (pnpm serve). It runs drop on
// 127.0.0.1 without Cloudflare, with the Bun backend (cli/serve.ts)

import { homedir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'

const USAGE = `usage: bun cli/main.ts serve [--port N] [--no-open] [--seed DIR]

  Runs drop on 127.0.0.1 (default port 8789) for development, and opens the one-time admin
  login URL in the browser. Data lives in $DROP_DATA_DIR (default ~/.local/share/drop).
  --seed makes a Site from each HTML file and each subdirectory of DIR.`

const DEFAULT_PORT = 8789

function dataDir(): string {
  return (
    process.env.DROP_DATA_DIR ??
    join(process.env.XDG_DATA_HOME ?? join(homedir(), '.local', 'share'), 'drop')
  )
}

function openInBrowser(url: string): void {
  const command = process.platform === 'darwin' ? 'open' : 'xdg-open'
  try {
    const child = Bun.spawn([command, url], { stdout: 'ignore', stderr: 'ignore' })
    void child.exited.then((code) => {
      if (code !== 0) console.error(`could not open the browser (${command} exited ${code})`)
    })
  } catch (e) {
    console.error(`could not open the browser: ${e instanceof Error ? e.message : String(e)}`)
  }
}

async function main(argv: string[]): Promise<number> {
  const { values: flags, positionals } = parseArgs({
    args: argv,
    options: {
      port: { type: 'string' },
      'no-open': { type: 'boolean', default: false },
      seed: { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false },
    },
    allowPositionals: true,
  })
  if (flags.help || positionals.length !== 1 || positionals[0] !== 'serve') {
    console.error(USAGE)
    return flags.help ? 0 : 1
  }
  const port = flags.port === undefined ? DEFAULT_PORT : Number(flags.port)
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    console.error('invalid --port')
    return 1
  }
  // Loaded only here: it brings in the whole server and SQLite
  const { startServer } = await import('./serve')
  const server = startServer({ dataDir: dataDir(), port })
  if (flags.seed !== undefined) {
    const { seedSites } = await import('./seed')
    const created = await seedSites(server.backend, flags.seed, (line) => console.error(line))
    console.log(`created ${created} sites from ${flags.seed}`)
  }
  const login = `${server.url}/login?code=${server.auth.issueLoginCode()}`
  console.log(`drop: ${server.url}`)
  console.log(`admin login: ${login}`)
  console.log(`data: ${dataDir()}`)
  if (!flags['no-open']) openInBrowser(login)
  process.on('SIGINT', () => {
    server.stop()
    process.exit(0)
  })
  return new Promise<never>(() => {})
}

main(process.argv.slice(2))
  .then((code) => process.exit(code))
  .catch((e) => {
    console.error(e instanceof Error ? e.message : String(e))
    process.exit(1)
  })
