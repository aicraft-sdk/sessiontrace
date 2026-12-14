import { homedir } from 'os'

const _homeEncoded = homedir().replace(/\//g, '-')

export function shortProject(encoded: string): string {
  let path = encoded.replace(/^-/, '')
  if (path.startsWith(_homeEncoded.replace(/^-/, ''))) {
    path = path.slice(_homeEncoded.replace(/^-/, '').length).replace(/^-/, '')
  }
  path = path.replace(/^private-tmp-[^-]+-[^-]+-/, '').replace(/^private-tmp-/, '').replace(/^tmp-/, '')
  if (!path) return 'home'
  const parts = path.split('-').filter(Boolean)
  if (parts.length <= 3) return parts.join('/')
  return parts.slice(-3).join('/')
}
