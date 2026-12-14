import { describe, it, expect } from 'vitest'
import { DEFAULT_THEME, getTheme, THEMES } from './theme.js'

describe('theme', () => {
  it('DEFAULT_THEME.orange is the original orange value', () => {
    expect(DEFAULT_THEME.orange).toBe('#FF8C42')
  })
  it('DEFAULT_THEME.dim is the original dim value', () => {
    expect(DEFAULT_THEME.dim).toBe('#555555')
  })
  it('DEFAULT_THEME.gold is the original gold value', () => {
    expect(DEFAULT_THEME.gold).toBe('#FFD700')
  })
  it('DEFAULT_THEME.panel.overview matches original PANEL_COLORS.overview', () => {
    expect(DEFAULT_THEME.panel.overview).toBe('#FF8C42')
  })
  it('DEFAULT_THEME.panel.daily matches original PANEL_COLORS.daily', () => {
    expect(DEFAULT_THEME.panel.daily).toBe('#5B9EF5')
  })
  it('DEFAULT_THEME.provider.cursor matches original PROVIDER_COLORS.cursor', () => {
    expect(DEFAULT_THEME.provider.cursor).toBe('#00B4D8')
  })
  it('DEFAULT_THEME.category.coding matches original CATEGORY_COLORS.coding', () => {
    expect(DEFAULT_THEME.category.coding).toBe('#5B9EF5')
  })
  it('DEFAULT_THEME.category["build/deploy"] matches original CATEGORY_COLORS', () => {
    expect(DEFAULT_THEME.category['build/deploy']).toBe('#5BF5A0')
  })
  it('DEFAULT_THEME.impact.high matches original IMPACT_PANEL_COLORS.high', () => {
    expect(DEFAULT_THEME.impact.high).toBe('#F55B5B')
  })
  it('DEFAULT_THEME.impact.medium matches original IMPACT_PANEL_COLORS.medium (was ORANGE)', () => {
    expect(DEFAULT_THEME.impact.medium).toBe('#FF8C42')
  })
  it('DEFAULT_THEME.impact.low matches original IMPACT_PANEL_COLORS.low (was DIM)', () => {
    expect(DEFAULT_THEME.impact.low).toBe('#555555')
  })
  it('getTheme() returns DEFAULT_THEME', () => {
    expect(getTheme()).toBe(DEFAULT_THEME)
    expect(getTheme('default')).toBe(DEFAULT_THEME)
  })
  it('THEMES includes default', () => {
    expect(THEMES).toContain('default')
  })
})
