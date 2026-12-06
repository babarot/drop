// drop CLI entry point: bun cli/main.ts <command>
//
//   drop serve [--port N]     run drop without Cloudflare (127.0.0.1 only; default port 8789)
//   drop version              print the version of this binary (dev when run from source)

import { ConfigError, dataDir } from './config'
import { embedded } from './embedded'
import { startServer } from './serve'

async function main(argv: string[]): Promise<number> {
  const [command, ...args] = argv
  switch (command) {
    case 'serve': {
      const i = args.indexOf('--port')
      const port = i >= 0 ? Number(args[i + 1]) : 8789
      if (!Number.isInteger(port) || port < 0 || port > 65535)
        throw new ConfigError('invalid --port')
      const server = startServer({ dataDir: dataDir(), port })
      console.log(`drop: ${server.url}`)
      console.log(`admin login: ${server.url}/login?code=${server.auth.issueLoginCode()}`)
      console.log(`data: ${dataDir()}`)
      process.on('SIGINT', () => {
        server.stop()
        process.exit(0)
      })
      await new Promise(() => {})
      return 0
    }
    case 'version':
    case '--version':
      console.log(embedded()?.version ?? 'dev')
      return 0
    default:
      console.log('usage: drop <serve [--port N] | version>')
      return command === undefined || command === 'help' ? 0 : 1
  }
}

main(process.argv.slice(2))
  .then((code) => process.exit(code))
  .catch((e) => {
    console.error(e instanceof Error ? e.message : String(e))
    process.exit(1)
  })
