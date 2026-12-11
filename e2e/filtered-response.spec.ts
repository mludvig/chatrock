import { test, expect, type Page, type WebSocketRoute } from '@playwright/test'
import { newChat, request } from './ux.helpers'

// A response stopped by a content filter shows a notice and hands its prompt back to the
// composer, as Edit does. Synthetic socket frames and transcript keep it deterministic.
// See docs/adr/0075-filtered-responses-hand-the-prompt-back.md.
const PROMPT = 'Tell me the number you picked.'

async function setUp(page: Page, chatId: string, stopReason: string) {
  const state: { filtered: boolean; ws?: WebSocketRoute; sentChatId?: string } = { filtered: false }
  await page.routeWebSocket('**/ws*', ws => {
    state.ws = ws
    ws.onMessage(message => {
      const payload = JSON.parse(String(message))
      if (payload.action !== 'sendMessage') return
      state.sentChatId = payload.chatId
      ws.send(JSON.stringify({ type: 'ack', chatId: payload.chatId }))
    })
  })
  await page.route(`**/api/chats/${chatId}/messages*`, route => route.fulfill({
    json: {
      bubbles: state.filtered ? [
        { msgId: 'q1', parentId: null, role: 'user', createdAt: new Date().toISOString(), steps: [{ kind: 'text', text: PROMPT }] },
        {
          msgId: 'a1', parentId: 'q1', role: 'assistant', model: 'global.anthropic.claude-fable-5-2',
          createdAt: new Date().toISOString(), stopReason, steps: [],
        },
      ] : [],
      conversationUsage: { inputTokens: 0, outputTokens: 0 },
      streaming: false, hasMore: false, oldestMsgId: null,
    },
  }))
  // Ends the turn the way the server does once the model stops with `stopReason`.
  const finish = async () => {
    await expect.poll(() => state.sentChatId).toBe(chatId)
    state.filtered = true
    state.ws!.send(JSON.stringify({ type: 'done', chatId, stopReason }))
  }
  return finish
}

const notice = (page: Page) => page.getByRole('status').filter({ hasText: 'A safety filter stopped this response' })

for (const stopReason of ['content_filtered', 'guardrail_intervened']) {
  test(`a ${stopReason} answer puts the prompt back in the composer`, async ({ page }) => {
    await page.goto('/c/new')
    await expect(page.locator('.chat-view')).toBeVisible()
    const { chatId } = await newChat(page)
    try {
      const finish = await setUp(page, chatId, stopReason)
      await page.goto(`/c/${chatId}`)
      const input = page.locator('.message-input')
      await input.fill(PROMPT)
      await page.locator('.btn-send').click()
      await finish()

      await expect(notice(page)).toBeVisible()
      await expect(input).toHaveValue(PROMPT)
      await expect(page.locator('.edit-banner')).toContainText('Editing message')

      // After a reload the notice stays, but the composer is not refilled on its own.
      await page.reload()
      await expect(notice(page)).toBeVisible()
      await expect(input).toHaveValue('')
      await notice(page).getByRole('button', { name: 'Edit prompt' }).click()
      await expect(input).toHaveValue(PROMPT)
      await expect(page.locator('.edit-banner')).toBeVisible()
    } finally {
      await request(page, 'DELETE', `/chats/${chatId}`)
    }
  })
}

test('a filtered answer never overwrites a draft typed during the turn', async ({ page }) => {
  await page.goto('/c/new')
  await expect(page.locator('.chat-view')).toBeVisible()
  const { chatId } = await newChat(page)
  try {
    const finish = await setUp(page, chatId, 'content_filtered')
    await page.goto(`/c/${chatId}`)
    const input = page.locator('.message-input')
    await input.fill(PROMPT)
    await page.locator('.btn-send').click()
    await expect(input).toHaveValue('')
    await input.fill('A draft of my next question')
    await finish()

    await expect(notice(page)).toBeVisible()
    await expect(input).toHaveValue('A draft of my next question')
    await expect(page.locator('.edit-banner')).toHaveCount(0)
  } finally {
    await request(page, 'DELETE', `/chats/${chatId}`)
  }
})
