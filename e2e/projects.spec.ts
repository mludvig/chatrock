import { test, expect } from '@playwright/test'
import { openApp, newProject, newChat, request } from './ux.helpers'

test('creation is explicit, rename persists, and deletion can keep member chats', async ({ page }) => {
  await openApp(page)
  const name = `E2E UX lifecycle ${Date.now()}`
  await page.getByTitle('New project', { exact: true }).first().click()
  await page.getByLabel('Project name', { exact: true }).fill(name)
  await page.getByRole('heading').first().click()
  await expect(page.getByLabel('Project name', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Create', exact: true }).click()
  await expect(page).toHaveURL(/\/p\//)
  const id = page.url().split('/p/')[1]
  const c = await newChat(page, id)
  let deleted = false
  try {
    await page.getByLabel('Project actions', { exact: true }).click()
    await page.getByRole('button', { name: 'Rename project', exact: true }).click()
    await page.getByLabel('Edit text').fill(`${name} renamed`)
    // Hold the save back: the new name must show before the server answers.
    await page.route(`**/api/projects/${id}`, async r => { if (r.request().method() === 'PATCH') await new Promise(done => setTimeout(done, 3000)); await r.continue() })
    const saved = page.waitForResponse(r => r.request().method() === 'PATCH' && r.url().endsWith(`/api/projects/${id}`))
    await page.getByRole('button', { name: 'Save', exact: true }).click()
    await expect(page.getByRole('dialog')).toHaveCount(0, { timeout: 1500 })
    await expect(page.getByRole('heading', { name: `${name} renamed` })).toBeVisible({ timeout: 1500 })
    await expect(page.locator('.project-item').filter({ hasText: `${name} renamed` })).toBeVisible({ timeout: 1500 })
    await saved
    await page.unroute(`**/api/projects/${id}`)
    await expect(page.getByRole('heading', { name: `${name} renamed` })).toBeVisible()
    await page.reload()
    await expect(page.getByRole('heading', { name: `${name} renamed` })).toBeVisible()
    const row = page.locator('.project-item').filter({ hasText: `${name} renamed` })
    await row.locator('summary').click()
    await page.getByRole('button', { name: 'Delete project', exact: true }).click()
    const dialog = page.getByRole('dialog')
    const option = dialog.getByLabel('Also delete its chat')
    await expect(option).toBeChecked()
    await option.uncheck()
    await expect(dialog).toContainText('kept outside the project')
    await dialog.getByRole('button', { name: 'Delete project', exact: true }).click()
    await expect(dialog).toHaveCount(0)
    await expect(row).toHaveCount(0)
    deleted = true
    const chat = await request<{ projectId?: string }>(page, 'GET', `/chats/${c.chatId}`)
    expect(chat.projectId).toBeUndefined()
    await expect(page.locator(`.chat-list a[href="/c/${c.chatId}"]`)).toBeVisible()
  } finally { await request(page, 'DELETE', `/chats/${c.chatId}`); if (!deleted) await request(page, 'DELETE', `/projects/${id}`) }
})

test('existing chats can be added from a project and removed without deleting', async ({ page }) => {
  await openApp(page)
  const p = await newProject(page, 'organize')
  const c = await newChat(page)
  const title = `E2E movable ${Date.now()}`
  try {
    await request(page, 'PATCH', `/chats/${c.chatId}`, { title })
    await page.goto(`/p/${p.projectId}`)
    await page.getByRole('button', { name: 'Add existing chats' }).click()
    await page.getByRole('dialog').getByRole('button', { name: title, exact: true }).click()
    await expect(page.getByRole('dialog').getByRole('button', { name: title, exact: true })).toHaveCount(0)
    await page.getByRole('button', { name: 'Close', exact: true }).click()
    const row = page.locator('.project-chat-row').filter({ hasText: title })
    await expect(row).toBeVisible()
    await row.locator('summary').click()
    await page.getByRole('button', { name: 'Remove from project' }).click()
    await expect(row).toHaveCount(0)
    await expect(page.locator(`.chat-list a[href="/c/${c.chatId}"]`)).toBeVisible()
  } finally { await request(page, 'DELETE', `/chats/${c.chatId}`); await request(page, 'DELETE', `/projects/${p.projectId}`) }
})

test('a draft can create a new project from the header select and keep its text', async ({ page }) => {
  await openApp(page)
  const name = `E2E UX inline ${Date.now()}`
  let projectId = ''
  try {
    await page.locator('.message-input').fill('A long prompt that belongs in its own project')
    const select = page.getByLabel('Project', { exact: true })
    await expect(select.locator('option').nth(1)).toHaveText('+ New project…')
    await select.selectOption({ label: '+ New project…' })
    await page.getByLabel('New project name').fill(name)
    await page.getByRole('dialog').getByRole('button', { name: 'Create', exact: true }).click()
    await expect(page.getByRole('dialog')).toHaveCount(0)
    await expect(page.locator('.project-item').filter({ hasText: name })).toBeVisible()
    const { projects } = await request<{ projects: Array<{ projectId: string; name: string }> }>(page, 'GET', '/projects')
    projectId = projects.find(p => p.name === name)?.projectId ?? ''
    expect(projectId).not.toBe('')
    await expect(select).toHaveValue(projectId)
    await expect(page).toHaveURL(/\/c\/new/)
    await expect(page.locator('.message-input')).toHaveValue('A long prompt that belongs in its own project')
  } finally { if (projectId) await request(page, 'DELETE', `/projects/${projectId}`) }
})

test('deleting a project can delete its chats too', async ({ page }) => {
  await openApp(page)
  const p = await newProject(page, 'delete chats')
  const inside = await newChat(page, p.projectId)
  const outside = await newChat(page)
  let deleted = false
  try {
    await page.goto(`/c/${inside.chatId}`)
    const row = page.locator('.project-item').filter({ hasText: p.name })
    await row.locator('summary').click()
    await page.getByRole('button', { name: 'Delete project', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await expect(dialog.getByLabel('Also delete its chat')).toBeChecked()
    await dialog.getByRole('button', { name: 'Delete project', exact: true }).click()
    await expect(row).toHaveCount(0)
    deleted = true
    await expect(page).toHaveURL(/\/c\/new/)
    await expect(page.locator(`.chat-list a[href="/c/${inside.chatId}"]`)).toHaveCount(0)
    await expect(request(page, 'GET', `/chats/${inside.chatId}`)).rejects.toThrow(/404/)
    await expect.poll(async () => (await request<{ chatId: string }>(page, 'GET', `/chats/${outside.chatId}`)).chatId).toBe(outside.chatId)
  } finally {
    await request(page, 'DELETE', `/chats/${outside.chatId}`)
    if (!deleted) { await request(page, 'DELETE', `/chats/${inside.chatId}`); await request(page, 'DELETE', `/projects/${p.projectId}`) }
  }
})
