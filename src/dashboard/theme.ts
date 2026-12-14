export type ThemeName = 'default'

export type Theme = {
  orange: string
  dim: string
  gold: string
  panel: Record<string, string>
  provider: Record<string, string>
  category: Record<string, string>
  impact: Record<string, string>
}

export const DEFAULT_THEME: Theme = {
  orange: '#FF8C42',
  dim: '#555555',
  gold: '#FFD700',
  panel: {
    overview: '#FF8C42',
    daily: '#5B9EF5',
    project: '#5BF5A0',
    sessions: '#FF6B6B',
    model: '#E05BF5',
    activity: '#F5C85B',
    tools: '#5BF5E0',
    mcp: '#F55BE0',
    bash: '#F5A05B',
  },
  provider: {
    claude: '#FF8C42',
    codex: '#5BF5A0',
    cursor: '#00B4D8',
    opencode: '#A78BFA',
    pi: '#F472B6',
    all: '#FF8C42',
  },
  category: {
    coding: '#5B9EF5',
    debugging: '#F55B5B',
    feature: '#5BF58C',
    refactoring: '#F5E05B',
    testing: '#E05BF5',
    exploration: '#5BF5E0',
    planning: '#7B9EF5',
    delegation: '#F5C85B',
    git: '#CCCCCC',
    'build/deploy': '#5BF5A0',
    conversation: '#888888',
    brainstorming: '#F55BE0',
    general: '#666666',
  },
  impact: {
    high: '#F55B5B',
    medium: '#FF8C42',
    low: '#555555',
  },
}

export const THEMES: ThemeName[] = ['default']

export function getTheme(name?: ThemeName): Theme {
  return DEFAULT_THEME
}
