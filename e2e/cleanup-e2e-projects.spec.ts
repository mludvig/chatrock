/**
 * Maintenance, not a test: deletes every leftover "E2E *" project from the live test account.
 * It would also delete projects other tests are using mid-run, so it only runs on request:
 *
 *   E2E_CLEANUP=1 npm run test:e2e -- e2e/cleanup-e2e-projects.spec.ts
 */
import { test, expect, type Locator, type Page } from '@playwright/test'

test.use({ storageState: '.auth/state.json' })
test.skip(!process.env.E2E_CLEANUP, 'maintenance: set E2E_CLEANUP=1 to delete leftover E2E projects')

// Row actions live in a ••• menu whose content is portalled to <body>.
async function deleteViaMenu(page: Page, item: Locator) {
  await item.locator('.item-menu summary').click()
  await page.locator('.item-menu-content button', { hasText: 'Delete project' }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Delete project', exact: true }).click()
}

async function deleteVisibleE2EProjects(page: Page): Promise<number> {
  let deleted = 0
  // Keep looping until no more E2E items are visible
  // eslint-disable-next-line no-constant-condition
  while (true) {
    const items = page.locator('.project-item').filter({ hasText: /^E2E / })
    const count = await items.count()
    if (count === 0) break
    // Snapshot a stable reference: nth(0) on the live locator still resolves
    // dynamically, so instead capture the count and wait for it to drop.
    const item = items.first()
    const name = await item.locator('.project-title').textContent()
    // Wait for the DELETE API response as the reliable completion signal —
    // checking item visibility is unreliable because `items.first()` resolves
    // to a new element after the deleted one is removed.
    const deleteDone = page.waitForResponse(
      r => r.request().method() === 'DELETE' && /\/api\/projects\//.test(r.url()),
      { timeout: 8000 }
    )
    await deleteViaMenu(page, item)
    await deleteDone
    deleted++
    console.log(`Deleted: ${name?.trim() ?? '(unknown)'}`)
    // Small pause so the UI can re-render the list before the next iteration
    await page.waitForTimeout(300)
  }
  return deleted
}

test('delete all leftover E2E test projects', async ({ page }) => {
  await page.goto('/c/new')
  await page.waitForLoadState('networkidle')
  await expect(page.locator('.projects-panel')).toBeVisible()

  const deleted = await deleteVisibleE2EProjects(page)
  console.log(`Total deleted: ${deleted}`)

  // Confirm none remain
  await expect(page.locator('.project-item').filter({ hasText: /^E2E / })).toHaveCount(0)

  // Also delete "CCIT" if present
  const ccit = page.locator('.project-item').filter({ hasText: 'CCIT' })
  if (await ccit.count() > 0) {
    const deleteDone = page.waitForResponse(
      r => r.request().method() === 'DELETE' && /\/api\/projects\//.test(r.url()),
      { timeout: 8000 }
    )
    await deleteViaMenu(page, ccit)
    await deleteDone
    console.log('Deleted: CCIT')
  }
})
