import { test, expect } from '@playwright/test'
import { newChat, request } from './ux.helpers'

// Edit puts a long prompt into the composer; the composer must grow to it without a keystroke.
test('Edit sizes the composer to the prompt it fills in', async ({ page }) => {
  await page.goto('/c/new')
  await expect(page.locator('.chat-view')).toBeVisible()
  const { chatId } = await newChat(page)
  const prompt = ['First line of a long prompt.', 'Second line.', 'Third line.', 'Fourth line.'].join('\n')
  try {
    await page.route(`**/api/chats/${chatId}/messages*`, route => route.fulfill({
      json: {
        bubbles: [
          { msgId: 'q1', parentId: null, role: 'user', createdAt: new Date().toISOString(), steps: [{ kind: 'text', text: prompt }] },
          {
            msgId: 'a1', parentId: 'q1', role: 'assistant', model: 'global.anthropic.claude-haiku-5-5',
            createdAt: new Date().toISOString(), stopReason: 'end_turn', steps: [{ kind: 'text', text: 'Answer' }],
          },
        ],
        conversationUsage: { inputTokens: 0, outputTokens: 0 },
        streaming: false, hasMore: false, oldestMsgId: null,
      },
    }))
    await page.goto(`/c/${chatId}`)
    const input = page.locator('.message-input')
    const emptyHeight = (await input.boundingBox())!.height

    await page.locator('.message.user').hover()
    await page.getByTitle('Edit this question').click()
    await expect(input).toHaveValue(prompt)
    await expect.poll(async () => (await input.boundingBox())!.height).toBeGreaterThan(emptyHeight * 1.5)
    // Typing used to be what resized it: a keystroke now leaves the height as Edit set it.
    const editedHeight = (await input.boundingBox())!.height
    await input.press('End')
    await input.pressSequentially(' ')
    expect((await input.boundingBox())!.height).toBe(editedHeight)
  } finally {
    await request(page, 'DELETE', `/chats/${chatId}`)
  }
})
