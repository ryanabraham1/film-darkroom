// Lets Node run the app's TypeScript as it is, whose imports leave out the extension.
import { existsSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'

registerHooks({
  resolve(name, context, next) {
    if (/^\.\.?\//.test(name) && context.parentURL && !/\.\w+$/.test(name)) {
      const url = new URL(`${name}.ts`, context.parentURL)
      if (existsSync(fileURLToPath(url))) return next(url.href, context)
    }
    return next(name, context)
  },
})
