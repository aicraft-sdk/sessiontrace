#!/usr/bin/env node
// Writes the Tauri updater manifest (latest.json) for a release, from the signed update bundles in a folder:
//   sessiontrace_<version>_aarch64.app.tar.gz(.sig)  ->  darwin-aarch64
//   sessiontrace_<version>_x64.app.tar.gz(.sig)      ->  darwin-x86_64
// The app fetches https://github.com/aicraft-sdk/sessiontrace/releases/latest/download/latest.json.
//
// Usage: node desktop/scripts/updater-manifest.mjs <folder> <version> <download base url>  > latest.json
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const PLATFORMS = { aarch64: 'darwin-aarch64', x64: 'darwin-x86_64' }

export function manifest(folder, version, baseUrl, now = new Date()) {
  const platforms = {}
  for (const [arch, platform] of Object.entries(PLATFORMS)) {
    const file = `sessiontrace_${version}_${arch}.app.tar.gz`
    const sig = join(folder, `${file}.sig`)
    if (!existsSync(sig)) continue
    platforms[platform] = { signature: readFileSync(sig, 'utf8').trim(), url: `${baseUrl}/${file}` }
  }
  if (Object.keys(platforms).length === 0) throw new Error(`no signed update bundles for ${version} in ${folder}`)
  return {
    version,
    notes: `See https://github.com/aicraft-sdk/sessiontrace/releases/tag/v${version}`,
    pub_date: now.toISOString(),
    platforms,
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [folder, version, baseUrl] = process.argv.slice(2)
  if (!folder || !version || !baseUrl) {
    console.error('usage: updater-manifest.mjs <folder> <version> <download base url>')
    process.exit(2)
  }
  console.log(JSON.stringify(manifest(folder, version, baseUrl.replace(/\/$/, '')), null, 2))
}
