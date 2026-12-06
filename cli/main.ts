// drop CLI entry point: bun cli/main.ts <command>. The commands are in cli/run.ts

import { explain, main } from './run'

main(process.argv.slice(2))
  .then((code) => process.exit(code))
  .catch((e) => {
    console.error(explain(e))
    process.exit(1)
  })
