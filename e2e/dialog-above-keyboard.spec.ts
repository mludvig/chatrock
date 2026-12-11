import { test, expect } from '@playwright/test'
import { openApp } from './ux.helpers'

// On a phone the dialog is a bottom sheet (app.scss fill-visible-height). iOS opens the keyboard over the layout viewport
// without resizing it; lib/viewportHeight.ts reports the space left above the keyboard as
// --app-h. Shrinking --app-h stands in for the keyboard, which Playwright cannot open.
test('a bottom-sheet dialog stays above the on-screen keyboard', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await openApp(page)
  await page.getByLabel('Project', { exact: true }).selectOption({ label: '+ New project…' })
  const dialog = page.getByRole('dialog')
  const name = page.getByLabel('New project name')
  await expect(name).toBeVisible()

  const aboveKeyboard = 420
  await page.evaluate(h => document.documentElement.style.setProperty('--app-h', `${h}px`), aboveKeyboard)
  await expect.poll(async () => { const b = (await dialog.boundingBox())!; return b.y + b.height }).toBeLessThanOrEqual(aboveKeyboard)
  const field = (await name.boundingBox())!
  expect(field.y).toBeGreaterThanOrEqual(0)
  expect(field.y + field.height).toBeLessThanOrEqual(aboveKeyboard)

  await dialog.getByRole('button', { name: 'Close' }).click()
  await expect(dialog).toHaveCount(0)
})

// The mobile drawer and its backdrop use the same fill-visible-height mixin as dialogs.
test('the mobile drawer stays above the on-screen keyboard', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await openApp(page)
  await page.locator('.btn-hamburger').click()
  const drawer = page.locator('.sidebar')
  await expect(drawer).toBeInViewport()

  const aboveKeyboard = 420
  await page.evaluate(h => document.documentElement.style.setProperty('--app-h', `${h}px`), aboveKeyboard)
  for (const selector of ['.sidebar', '.sidebar-backdrop']) {
    const el = page.locator(selector)
    await expect.poll(async () => { const b = (await el.boundingBox())!; return b.y + b.height }, { message: `${selector} bottom edge` }).toBeLessThanOrEqual(aboveKeyboard)
  }
})
