import { THEME_INIT_SCRIPT, THEME_STORAGE_KEY } from '@/lib/theme/theme-provider'
import { CANVAS, CHROME, PLATE, RAISE, RULE, EDGE } from '@/components/console/tokens'

describe('Light mode theme system', () => {
  it('defines semantic CSS variable tokens for console surfaces and hairlines', () => {
    expect(CHROME).toContain('--bkn-chrome')
    expect(CANVAS).toContain('--bkn-canvas')
    expect(PLATE).toContain('--bkn-plate')
    expect(RAISE).toContain('--bkn-raise')
    expect(RULE).toContain('--bkn-rule')
    expect(EDGE).toContain('--bkn-edge')
  })

  it('provides a flash-free init script that sets data-theme before hydration', () => {
    expect(THEME_INIT_SCRIPT).toContain(THEME_STORAGE_KEY)
    expect(THEME_INIT_SCRIPT).toContain('dataset.theme')
    expect(THEME_INIT_SCRIPT).toContain('prefers-color-scheme: light')
  })
})
