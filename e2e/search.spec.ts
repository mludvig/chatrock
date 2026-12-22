import { test, expect } from '@playwright/test'
import { openApp, newProject, newChat, request } from './ux.helpers'

test('search scope keeps results in the selected project', async ({ page }) => {
  await openApp(page)
  const p = await newProject(page, 'scoped-search')
  const inside = await newChat(page, p.projectId)
  const outside = await newChat(page)
  const key = `ScopeKey${Date.now()}`
  try {
    await request(page, 'PATCH', `/chats/${inside.chatId}`, { title: `${key} inside` })
    await request(page, 'PATCH', `/chats/${outside.chatId}`, { title: `${key} outside` })
    await page.goto(`/p/${p.projectId}`)
    await page.getByTitle('Search chats and files', { exact: true }).click()
    await expect(page.getByLabel('Search scope')).toHaveValue(p.projectId)
    await page.getByRole('dialog').getByLabel('Search chats and files').fill(key)
    await expect(page.getByRole('dialog').getByText(`${key} inside`, { exact: true })).toBeVisible()
    await expect(page.getByRole('dialog').getByText(`${key} outside`, { exact: true })).toHaveCount(0)
    await page.getByLabel('Search scope').selectOption('')
    await expect(page.getByRole('dialog').getByText(`${key} outside`, { exact: true })).toBeVisible()
  } finally {
    await request(page, 'DELETE', `/chats/${inside.chatId}`); await request(page, 'DELETE', `/chats/${outside.chatId}`); await request(page, 'DELETE', `/projects/${p.projectId}`)
  }
})

// See docs/adr/0077-steering-search-turns-instead-of-forcing-the-tool.md.
test('Ask AI to search calls search_history even on an off-topic prompt', async ({ page }) => {
  test.setTimeout(120_000)
  await openApp(page)
  await page.getByTitle('Search chats and files', { exact: true }).click()
  await page.getByRole('dialog').getByLabel('Search chats and files').fill('Hello there')
  await page.getByRole('button', { name: 'Ask AI to search by meaning' }).click()
  await page.waitForURL(/\/c\/(?!new)[^/]+$/, { timeout: 30_000 })
  const chatId = page.url().split('/c/')[1]
  try {
    await expect(page.locator('.tool-label', { hasText: 'Search history:' }).first()).toBeVisible({ timeout: 90_000 })
  } finally {
    await request(page, 'DELETE', `/chats/${chatId}`)
  }
})
