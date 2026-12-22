import { ApiGatewayManagementApiClient, PostToConnectionCommand } from '@aws-sdk/client-apigatewaymanagementapi'
import { LambdaClient, InvokeCommand } from '@aws-sdk/client-lambda'
import type { APIGatewayProxyResultV2, Context } from 'aws-lambda'
import { randomUUID } from 'node:crypto'
import { newId } from '../lib/ids'
import type { Block, NeutralMessage } from '../lib/llm/blocks'
import { getConnection, getChat, listMessages, putMessage, putMessagePair, updateChatTitle, updateChatActiveLeaf, recordChatSend, buildTurnKey, isStreamCancelled, clearStreamCancel, setChatStreaming, clearChatStreaming, claimChatStreaming, queueChatMessage, takePendingMessages, releaseChatStreaming, type QueuedMessage, getUserPrefs, listUserMemories, putUserMemory, deleteUserMemory, buildUserMemKey, getProject, listProjectMemories, putProjectMemory, deleteProjectMemory, buildProjectMemKey, updateChatSummary, listProjectFiles, listChats } from '../lib/dynamo'
import { converseStream, type TokenUsage } from '../lib/bedrock'
import type { ToolContext } from '../lib/tools'
import { SEARCH_TURN_INSTRUCTION } from '../lib/search'
import { buildActivePath, resolveResponseLeaf, type TurnRow } from '../lib/tree'
import { currentModelId, getCapabilities, supportedEffort, type ModelSettings } from '../config/models'
import { hydrateBlocks, buildUserBlocks, type AttachmentMeta } from '../lib/attachments'
import { resolvePreferences, type UserPreferences } from '../lib/preferences'
import { assembleSystemPrompt, type AssembleInput } from '../lib/promptAssembly'
import { reconcileMemoryList } from '../lib/memory'
import { enrichUserFacts, enrichProjectFacts, generateChatTitle, summarizeChat } from '../lib/enrichment'
import { fetchS3Text } from '../lib/projectFiles'

interface WSSendEvent {
  requestContext: {
    connectionId: string
    domainName: string
    stage: string
  }
  body?: string
  // Set only on this function's own async self-invocation that runs messages queued during a
  // turn which ended before injecting them. API Gateway never sets top-level fields, so a
  // client can't forge one — everything it controls is inside `body`.
  source?: typeof QUEUED_TURN_SOURCE
  sub?: string
  chatId?: string
}

type PostFn = (params: { ConnectionId: string; Data: string }) => Promise<void>
type InvokeSelfFn = (event: WSSendEvent) => Promise<void>

const QUEUED_TURN_SOURCE = 'chatrock.queuedTurn'

// Ends a turn's hold on its chat. Messages queued after the turn's last tool boundary make the
// release fail; they then run as a new turn in a fresh invocation, so this one can finish its
// post-turn enrichment without delaying them. See docs/adr/0059-queued-user-messages-steer-a-running-turn.md.
async function endStreaming(event: WSSendEvent, sub: string, chatId: string, invokeSelf: InvokeSelfFn) {
  try {
    if (await releaseChatStreaming(sub, chatId)) return
    await invokeSelf({ requestContext: event.requestContext, source: QUEUED_TURN_SOURCE, sub, chatId })
    console.log(JSON.stringify({ event: 'queued_turn_invoked', chatId }))
  } catch (e) {
    // Never leave the chat marked busy with no turn behind it. Anything still queued is
    // picked up by the next turn's first tool boundary or its own end.
    console.error(JSON.stringify({ event: 'stream_marker_error', chatId, error: String(e) }))
    try { await clearChatStreaming(sub, chatId) } catch { /* the staleness window covers it */ }
  }
}

// Held back from the Lambda's remaining time for the final synthesis call plus persistence
// and post-turn enrichment, so a deep turn's wall-clock cutoff always leaves room to write
// up what it has instead of being killed mid-answer. See docs/adr/0039.
const RESERVE_MS = 120_000

// Tracks whether this invocation holds the chat's streaming marker, so the wrapper below can
// release it on any exit — an early return or a throw must never leave the chat looking busy,
// or every later message would queue behind a turn that isn't running.
interface MarkerHold { sub?: string; chatId?: string; held: boolean }

export const buildHandler = (postFn: PostFn, invokeSelf: InvokeSelfFn = async () => {}) => async (
  event: WSSendEvent,
  context?: Context,
): Promise<APIGatewayProxyResultV2> => {
  const hold: MarkerHold = { held: false }
  try {
    return await runSend(event, context, postFn, invokeSelf, hold)
  } finally {
    if (hold.held) await endStreaming(event, hold.sub!, hold.chatId!, invokeSelf)
  }
}

const runSend = async (
  event: WSSendEvent,
  context: Context | undefined,
  postFn: PostFn,
  invokeSelf: InvokeSelfFn,
  hold: MarkerHold,
): Promise<APIGatewayProxyResultV2> => {
  // A queued turn runs the messages left waiting by a turn that ended before injecting them;
  // its marker was never released, so it holds it from the start.
  const isQueuedTurn = event.source === QUEUED_TURN_SOURCE
  let queued: QueuedMessage[] = []
  if (isQueuedTurn) {
    queued = await takePendingMessages(event.sub!, event.chatId!)
    // Nothing else empties the queue while the marker is withheld, so an empty one means a
    // duplicate delivery of this event — the marker belongs to whoever ran it first.
    if (queued.length === 0) return { statusCode: 200, body: '' }
    hold.sub = event.sub
    hold.chatId = event.chatId
    hold.held = true
  }
  const lastQueued = queued.at(-1)
  // Drained messages answer on the connection that sent the last of them.
  const connId = lastQueued?.connId ?? event.requestContext.connectionId
  // context is only absent in tests exercising buildHandler directly — a real invocation
  // (handler(), below) always supplies it. No context ⇒ no wall-clock cutoff.
  const deadlineAt = context ? Date.now() + context.getRemainingTimeInMillis() - RESERVE_MS : undefined
  const body = (lastQueued ? {
    chatId: event.chatId,
    content: queued.map(m => m.content).filter(Boolean).join('\n\n'),
    model: lastQueued.model,
    systemPrompt: lastQueued.systemPrompt,
    modelSettings: lastQueued.modelSettings,
  } : JSON.parse(event.body ?? '{}')) as {
    chatId: string
    content?: string
    model: string
    systemPrompt: string
    modelSettings?: ModelSettings
    parentId?: string | null
    attachments?: AttachmentMeta[]
    continue?: boolean
    // Explicit Search entry (header search box) — see lib/search.ts. Steers the model to the
    // search_history tool; scope is server-trusted, never re-derived from the model.
    // 'project' falls back to global behaviour if this chat has no projectId.
    search?: { scope: 'project' | 'global' }
  }
  const { chatId, content, model: requestedModel, systemPrompt, modelSettings = {}, parentId: rerunParentId, attachments = [], search } = body
  // Detect edit/re-run/continue by key presence (not value) so parentId: null (root edit) is handled.
  const hasParentId = 'parentId' in body
  // Continue: parentId key present, no content, and continue:true flag — resume from leaf
  const isContinue = hasParentId && !content && body.continue === true
  // Re-run: parentId key present and no content (and not continue) = regenerate as a sibling
  const isRerun = hasParentId && !content && !isContinue
  // Edit: parentId key present and content present = new user-turn sibling with edited content
  const isEdit = hasParentId && !!content

  let sub: string
  if (isQueuedTurn) {
    sub = event.sub!
  } else {
    const conn = await getConnection(connId)
    if (!conn) return { statusCode: 410, body: 'Gone' }
    sub = conn.userSub as string
  }

  // Wrap postFn to swallow GoneException (HTTP 410) — the client disconnected.
  // When this happens mid-stream we set a flag and keep draining: turns continue to
  // be persisted in DynamoDB and post-turn enrichment (title, memory) still runs.
  // Without this, the first GoneException propagates as an "error", the errored-path
  // then calls postFn again (also GoneException, uncaught), and the Lambda crashes
  // before enrichment ever executes.
  let connectionGone = false
  const safePost = async (params: { ConnectionId: string; Data: string }) => {
    if (connectionGone) return
    // Every frame carries chatId so a client tracking multiple in-flight chats (B3) can
    // route it — set here, once, rather than at each of the ~20 call sites below.
    const dataWithChatId = JSON.stringify({ ...JSON.parse(params.Data), chatId })
    try {
      await postFn({ ConnectionId: params.ConnectionId, Data: dataWithChatId })
    } catch (e: unknown) {
      const httpStatus = (e as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode
      if (httpStatus === 410) {
        connectionGone = true
        console.log(JSON.stringify({ event: 'ws_gone', chatId, connId }))
        return
      }
      throw e
    }
  }

  // A retired id (e.g. from a tab still holding an old model list) runs on its successor.
  // See docs/adr/0050-retired-models-hand-off-to-a-successor.md.
  const model = currentModelId(requestedModel)
  if (!model) {
    await safePost({ ConnectionId: connId, Data: JSON.stringify({ type: 'error', message: 'Invalid model' }) })
    return { statusCode: 200, body: '' }
  }

  const chat = await getChat(sub, chatId)
  if (!chat) {
    await safePost({ ConnectionId: connId, Data: JSON.stringify({ type: 'error', message: 'Chat not found' }) })
    return { statusCode: 200, body: '' }
  }

  const ownedProject = chat.projectId ? await getProject(sub, chat.projectId as string) : undefined
  if (chat.projectId && !ownedProject) {
    await safePost({ ConnectionId: connId, Data: JSON.stringify({ type: 'error', message: 'This project is no longer available. Move the chat out of the project to continue.' }) })
    return { statusCode: 200, body: '' }
  }

  // Immediate ack: positive confirmation that the send reached the backend.
  // The client arms a short watchdog after sending; receiving any frame (this
  // ack first) proves the WebSocket is live. No ack ⇒ the frame was dropped by
  // a stale connection, and the client recovers instead of hanging on "Processing…".
  await safePost({ ConnectionId: connId, Data: JSON.stringify({
    type: 'ack',
    ...(modelSettings.researchDepth === 'deep' && deadlineAt !== undefined ? { deadlineAt } : {}),
  }) })
  // If the ack itself 410'd, the client is already gone — no point starting an
  // expensive Bedrock call. Nothing to persist yet either, so return immediately. A queued
  // turn's messages are already off the queue, so it runs regardless.
  if (connectionGone && !isQueuedTurn) return { statusCode: 200, body: '' }

  // Submit is what persists the chat's model and composer effort/depth, and stamps the sort
  // key — only those two settings are merged, since the rest of modelSettings arrives already
  // resolved from prefs/project defaults. A continue's depth is a one-off "Go deeper"
  // escalation, so it isn't kept. See docs/adr/0049-sort-chats-by-last-message-and-save-composer-choices-on-send.md.
  try {
    await recordChatSend(sub, chatId, model, {
      ...(chat.modelSettings as Record<string, unknown> | undefined ?? {}),
      ...(modelSettings.thinkingEffort !== undefined ? { thinkingEffort: modelSettings.thinkingEffort } : {}),
      ...(modelSettings.researchDepth !== undefined && !isContinue ? { researchDepth: modelSettings.researchDepth } : {}),
    })
  } catch (e) {
    console.error(JSON.stringify({ event: 'record_chat_send_error', chatId, error: String(e) }))
  }

  // One turn per chat at a time. A message sent while one runs is queued for it to inject at
  // its next tool boundary (or to run next); an edit, re-run or continue has nothing sensible
  // to queue into, so it's refused. A queue append fails only if the running turn ended in
  // between, which frees the marker for another claim. See docs/adr/0059-queued-user-messages-steer-a-running-turn.md.
  const responseId = randomUUID()
  if (!isQueuedTurn) {
    let outcome: 'claimed' | 'queued' | 'busy' = 'busy'
    try {
      for (let attempt = 0; attempt < 3 && outcome === 'busy'; attempt++) {
        if (await claimChatStreaming(sub, chatId, responseId)) outcome = 'claimed'
        else if (hasParentId) break
        else if (await queueChatMessage(sub, chatId, {
          content, attachments: attachments as unknown as Record<string, unknown>[], sentAt: new Date().toISOString(),
          model, systemPrompt, modelSettings: modelSettings as Record<string, unknown>, connId,
        })) outcome = 'queued'
      }
    } catch (e) {
      // The marker table is unreachable: run the turn unguarded, as if nothing else were running.
      console.error(JSON.stringify({ event: 'stream_marker_error', chatId, error: String(e) }))
      outcome = 'claimed'
    }
    if (outcome === 'queued') {
      console.log(JSON.stringify({ event: 'message_queued', chatId, connId }))
      await safePost({ ConnectionId: connId, Data: JSON.stringify({ type: 'queued' }) })
      return { statusCode: 200, body: '' }
    }
    if (outcome === 'busy') {
      await safePost({ ConnectionId: connId, Data: JSON.stringify({ type: 'error', message: 'A reply is still being written in this chat. Wait for it to finish, or stop it first.' }) })
      return { statusCode: 200, body: '' }
    }
    hold.sub = sub
    hold.chatId = chatId
    hold.held = true
  }

  // Advance the chat's activeLeafId to a just-persisted turn. Called after EVERY
  // turn write (user prompt + each assistant/tool turn + partial flush) so that a
  // non-graceful termination (e.g. Lambda timeout mid-stream) can never orphan
  // committed turns: activeLeafId always points at the latest durable turn, so a
  // page reload or a follow-up send chains from the right place with full context.
  const advanceLeaf = async (msgId: string) => {
    try {
      await updateChatActiveLeaf(sub, chatId, msgId)
    } catch (e) {
      console.error(JSON.stringify({ event: 'active_leaf_update_error', chatId, error: String(e) }))
    }
  }

  // Load and resolve preferences across all three layers: user → project → chat
  // Use client memoryEnabled as a preliminary filter for the DDB memory loads (optimisation).
  const clientMemoryEnabled = modelSettings.memoryEnabled !== false
  const projectId = chat.projectId as string | undefined
  const [userPrefs, userMemoriesRaw, projectItem, projectMemoriesRaw, projectFilesRaw, allChatsRaw] = await Promise.all([
    getUserPrefs(sub),
    clientMemoryEnabled ? listUserMemories(sub) : Promise.resolve([]),
    Promise.resolve(ownedProject),
    (projectId && clientMemoryEnabled) ? listProjectMemories(projectId) : Promise.resolve([]),
    projectId ? listProjectFiles(projectId) : Promise.resolve([]),
    projectId ? listChats(sub) : Promise.resolve([]),
  ])

  const projectPrefs: UserPreferences = projectItem ? {
    defaultModel: projectItem.defaultModel as string | undefined,
    ...(projectItem.modelSettings as Partial<UserPreferences> || {}),
  } : {}

  const chatPrefs: UserPreferences = {
    thinkingEffort:         modelSettings.thinkingEffort,
    webSearchEnabled:       modelSettings.webSearchEnabled,
    webSearchProvider:      modelSettings.webSearchProvider,
    browserCoreEnabled:     modelSettings.browserCoreEnabled,
    browserExtendedEnabled: modelSettings.browserExtendedEnabled,
    memoryEnabled:          modelSettings.memoryEnabled,
    searchEnabled:          modelSettings.searchEnabled,
    responseStyle:          modelSettings.responseStyle,
    answerLength:           modelSettings.answerLength as UserPreferences['answerLength'],
    injectCurrentDate:      modelSettings.injectCurrentDate,
    researchDepth:          modelSettings.researchDepth,
  }

  const effectivePrefs = resolvePreferences({ user: userPrefs, project: projectPrefs, chat: chatPrefs })
  const memoryEnabled = effectivePrefs.memoryEnabled !== false
  const projectMemoryEnabled = memoryEnabled && !!projectId && projectItem?.memoryEnabled !== false

  const effectiveModelSettings: ModelSettings = {
    thinkingEffort:         supportedEffort(getCapabilities(model), effectivePrefs.thinkingEffort),
    webSearchEnabled:       effectivePrefs.webSearchEnabled,
    webSearchProvider:      effectivePrefs.webSearchProvider,
    browserCoreEnabled:     effectivePrefs.browserCoreEnabled,
    browserExtendedEnabled: effectivePrefs.browserExtendedEnabled,
    memoryEnabled:          effectivePrefs.memoryEnabled,
    searchEnabled:          effectivePrefs.searchEnabled,
    responseStyle:          effectivePrefs.responseStyle,
    researchDepth:          effectivePrefs.researchDepth,
  }

  // Build project manifest and forced files (project chats only)
  let projectManifest: AssembleInput['projectManifest'] | undefined
  let forcedFiles: Array<{ name: string; content: string }> | undefined

  if (projectId) {
    const typedFiles = projectFilesRaw as Record<string, unknown>[]
    const FILE_MANIFEST_CAP = 50
    const CHAT_MANIFEST_CAP = 30

    const allManifestFiles = typedFiles
      .filter(f => f.status === 'ready' && f.inclusion !== 'never')
      .map(f => ({
        fileId: f.fileId as string,
        name: f.filename as string,
        microLabel: f.microLabel as string | undefined,
        inclusion: f.inclusion as string,
      }))
    const manifestFiles = allManifestFiles.length > FILE_MANIFEST_CAP
      ? (console.log(JSON.stringify({ event: 'manifest_truncated', kind: 'files', total: allManifestFiles.length, kept: FILE_MANIFEST_CAP, projectId, chatId })), allManifestFiles.slice(0, FILE_MANIFEST_CAP))
      : allManifestFiles

    const allSiblingChats = (allChatsRaw as Record<string, unknown>[])
      .filter(c => {
        const cId = (c.SK as string).replace('CHAT#', '')
        return c.projectId === projectId && cId !== chatId && c.sensitive !== true
      })
      .map(c => ({
        chatId: (c.SK as string).replace('CHAT#', ''),
        title: c.title as string,
        summary: c.summary as string | undefined,
      }))
    const siblingChats = allSiblingChats.length > CHAT_MANIFEST_CAP
      ? (console.log(JSON.stringify({ event: 'manifest_truncated', kind: 'chats', total: allSiblingChats.length, kept: CHAT_MANIFEST_CAP, projectId, chatId })), allSiblingChats.slice(0, CHAT_MANIFEST_CAP))
      : allSiblingChats

    projectManifest = { files: manifestFiles, chats: siblingChats }

    // Fetch content of always-inclusion text files for forced injection
    const FORCED_FILES_TOTAL_CAP = 80000
    const alwaysFiles = typedFiles.filter(f => f.status === 'ready' && f.inclusion === 'always')
    if (alwaysFiles.length > 0) {
      forcedFiles = []
      let totalForcedChars = 0
      for (let i = 0; i < alwaysFiles.length; i++) {
        const f = alwaysFiles[i]
        const contentType = f.contentType as string
        const isTextLike = contentType.startsWith('text/') || contentType === 'application/octet-stream'
        const keyToRead = (f.extractedTextKey ?? f.s3Key) as string
        if (isTextLike || (contentType === 'application/pdf' && f.extractedTextKey)) {
          try {
            const raw = await fetchS3Text(keyToRead)
            if (totalForcedChars + Math.min(raw.length, 20000) > FORCED_FILES_TOTAL_CAP) {
              const remaining = alwaysFiles.length - i
              console.log(JSON.stringify({ event: 'forced_files_truncated', skipped: remaining, totalKept: totalForcedChars, projectId, chatId }))
              break
            }
            const capped = raw.length > 20000 ? raw.slice(0, 20000) + '\n\n[... truncated ...]' : raw
            forcedFiles.push({ name: f.filename as string, content: capped })
            totalForcedChars += Math.min(raw.length, 20000)
          } catch { /* skip unreadable file */ }
        }
        // Images and other binary types are excluded from forced injection
      }
    }
  }

  // Assemble the effective system prompt (server-authoritative)
  const now = chat.createdAt as string | undefined
  const memoriesForPrompt = memoryEnabled
    ? userMemoriesRaw.map(i => ({ memId: i.memId as string, text: i.text as string, category: i.category as string }))
    : []
  const projectMemoriesForPrompt = projectMemoryEnabled
    ? (projectMemoriesRaw as Record<string, unknown>[]).map(i => ({
        memId: i.memId as string,
        text: i.text as string,
        category: i.category as string,
      }))
    : []
  const effectiveSystemPrompt = assembleSystemPrompt({
    basePrompt: systemPrompt,
    prefs: effectivePrefs,
    memories: memoriesForPrompt,
    now,
    memoryToolEnabled: memoryEnabled && !chat.sensitive,
    projectInstructions: projectItem ? (projectItem.instructions as string | undefined) : undefined,
    projectMemories: projectId ? projectMemoriesForPrompt : undefined,
    projectMemoryToolEnabled: projectMemoryEnabled && !chat.sensitive,
    projectManifest,
    forcedFiles: forcedFiles ?? undefined,
    projectReadToolsEnabled: !!projectId,
    researchDepth: effectiveModelSettings.researchDepth,
  })

  // Build tool context for manage_memory / manage_project_memory / read_project_* / browse_web
  // (from auth, never client). chatId is always included — browse_web's screenshot storage
  // needs it for every chat, not just project chats (project-scoped tools additionally gate
  // on projectId themselves, so this is safe for them too).
  const toolCtx: ToolContext = {
    sub,
    chatId,
    projectMemoryEnabled,
    memoryEnabled,
    ...(projectId ? { projectId } : {}),
    ...(effectiveModelSettings.webSearchProvider ? { webSearchProvider: effectiveModelSettings.webSearchProvider } : {}),
    ...(search ? { searchScope: search.scope } : {}),
    ...(chat.sensitive ? { sensitive: true } : {}),
  }

  // Timestamp block: prepended to new user turns when injectCurrentDate is enabled.
  // Stored permanently in DDB; the model reads the actual send time for each turn.
  const makeTsBlock = (at = new Date()): Block | undefined =>
    effectivePrefs.injectCurrentDate ? { kind: 'text', text: `Current timestamp: ${at.toISOString()}` } : undefined

  // Capture the response start time once — all turns of this response share it
  // so their SKs (MSG#<ts>#<seq>#<id>) sort together in order.
  const responseStartTs = new Date().toISOString()
  let seq = 0
  // For Continue: reuse the failed response's responseId so groupTurnsToBubbles fuses
  // the partial + continuation into one seamless bubble.
  let continueResponseId: string | undefined

  // Load prior turn history before any writes (avoids a second DDB round-trip
  // and works correctly when tests mock listMessages).
  const priorRows = await listMessages(chatId)

  let lastTurnMsgId: string
  let bedrockMessages: NeutralMessage[]

  // A user message that joined this turn after it started (or a queued turn's prompts): the
  // client renders it as its own bubble, splitting the answer around it.
  const postInjected = (row: TurnRow, text: string | undefined) => safePost({ ConnectionId: connId, Data: JSON.stringify({
    type: 'user_message_injected', msgId: row.msgId, parentId: row.parentId, content: text ?? '',
  }) })

  // Fire-and-forget: title the chat from just the user's message as soon as it's
  // persisted, so it doesn't sit as "New Chat" until the answer lands. The post-answer
  // title block below still runs (chat.title is still 'New Chat' when it reads it) and
  // overwrites with a better title informed by both sides of the exchange.
  const fireEarlyTitle = () => {
    if (chat.title !== 'New Chat') return
    void (async () => {
      try {
        const title = await generateChatTitle(`User: ${content ?? ''}`, chatId)
        if (title) {
          await updateChatTitle(sub, chatId, title)
          await safePost({ ConnectionId: connId, Data: JSON.stringify({ type: 'titleUpdated', chatId, title }) })
        }
      } catch (err) {
        console.error(JSON.stringify({ event: 'early_title_gen_error', chatId, error: String(err) }))
      }
    })()
  }

  if (isContinue) {
    // ── Continue path: resume generation from an errored/incomplete leaf ────────
    // The client passes the bubble's msgId (first turn of the response).
    // We resolve to the deepest turn within that response group (resolveResponseLeaf)
    // so the replay is always inclusive of the true leaf.
    const priorById = new Map((priorRows as unknown as TurnRow[]).map(r => [r.msgId, r]))
    if (!priorById.has(rerunParentId!)) {
      await safePost({ ConnectionId: connId, Data: JSON.stringify({ type: 'error', message: 'Continue parentId not found' }) })
      return { statusCode: 200, body: '' }
    }
    // Resolve bubble msgId → deepest turn within its responseId group
    const leafId = resolveResponseLeaf(priorRows as unknown as TurnRow[], rerunParentId!)
    const leafRow = priorById.get(leafId)!
    continueResponseId = leafRow.responseId as string

    // Replay root→leaf INCLUSIVE (continuation extends from the leaf)
    const replayPath = buildActivePath(priorRows as unknown as TurnRow[], leafId)
    bedrockMessages = await Promise.all(
      replayPath.map(async m => ({
        role: m.role as 'user' | 'assistant',
        content: await hydrateBlocks((m.blocks ?? []) as Block[]),
      }))
    )
    // Explicit user intent avoids assistant prefill, which thinking models reject.
    // See docs/adr/0069-output-limit-notice-and-explicit-continuation.md.
    if (bedrockMessages.at(-1)?.role === 'assistant') {
      bedrockMessages.push({ role: 'user', content: [{ kind: 'text', text: 'Continue from where you stopped. Complete the answer without repeating what you already wrote.' }] })
    }
    // New turns chain as CHILD of the leaf
    lastTurnMsgId = leafId
  } else if (isRerun) {
    // ── Re-run path: generate a sibling answer for the given parentId ──────────
    // Validate: parentId must resolve to a known row
    const priorById = new Map((priorRows as unknown as TurnRow[]).map(r => [r.msgId, r]))
    if (!priorById.has(rerunParentId!)) {
      await safePost({ ConnectionId: connId, Data: JSON.stringify({ type: 'error', message: 'Re-run parentId not found' }) })
      return { statusCode: 200, body: '' }
    }
    // Replay history: root→parentId (user turn that prompted the original answer).
    // The original answer is NOT included — the new answer is a fresh sibling.
    const replayPath = buildActivePath(priorRows as unknown as TurnRow[], rerunParentId!)
    bedrockMessages = await Promise.all(
      replayPath.map(async m => ({
        role: m.role as 'user' | 'assistant',
        content: await hydrateBlocks((m.blocks ?? []) as Block[]),
      }))
    )
    // New assistant turns chain from the re-run parent
    lastTurnMsgId = rerunParentId!
  } else if (isEdit) {
    // ── Edit path: new user-turn sibling under the given parentId ─────────────
    // body.parentId is the tree-parent of the message being edited (may be null
    // for a root-level edit). Validate non-null parentIds exist in priorRows.
    const editParentId: string | null = rerunParentId ?? null
    if (editParentId !== null) {
      const priorById = new Map((priorRows as unknown as TurnRow[]).map(r => [r.msgId, r]))
      if (!priorById.has(editParentId)) {
        await safePost({ ConnectionId: connId, Data: JSON.stringify({ type: 'error', message: 'Edit parentId not found' }) })
        return { statusCode: 200, body: '' }
      }
    }
    const userMsgId = randomUUID()
    const userTurnRow: TurnRow = {
      PK: `CHAT#${chatId}`,
      ...buildTurnKey(chatId, responseStartTs, seq, responseId) as { SK: string },
      msgId: userMsgId,
      parentId: editParentId,
      role: 'user',
      blocks: buildUserBlocks(content, attachments, makeTsBlock()),
      model,
      createdAt: responseStartTs,
      turnIndex: 0,
      responseId,
    }
    await putMessage({ ...userTurnRow, ...buildTurnKey(chatId, responseStartTs, seq++, userMsgId) })
    await advanceLeaf(userMsgId)
    fireEarlyTitle()
    const allRows: TurnRow[] = [...priorRows as unknown as TurnRow[], userTurnRow]
    bedrockMessages = await Promise.all(
      buildActivePath(allRows, userMsgId).map(async m => ({
        role: m.role as 'user' | 'assistant',
        content: await hydrateBlocks((m.blocks ?? []) as Block[]),
      }))
    )
    lastTurnMsgId = userMsgId
  } else {
    // ── Normal send path ──────────────────────────────────────────────────────
    // currentLeafId: msgId of the chat's current active leaf; becomes the
    // parentId of the new user turn.
    const currentLeafId: string | null = (chat.activeLeafId as string | undefined) ?? null

    // Persist the user prompt as a turn record (format C, tree-aware). A queued turn has
    // several, chained in the order they were sent, each announced to the client as it lands.
    const prompts = isQueuedTurn
      ? queued.map(m => ({ content: m.content, attachments: (m.attachments ?? []) as unknown as AttachmentMeta[], at: new Date(m.sentAt) }))
      : [{ content, attachments, at: new Date() }]
    const userTurnRows: TurnRow[] = []
    let userMsgId = ''
    for (const prompt of prompts) {
      userMsgId = randomUUID()
      const userTurnRow: TurnRow = {
        PK: `CHAT#${chatId}`,
        ...buildTurnKey(chatId, responseStartTs, seq, responseId) as { SK: string },
        msgId: userMsgId,
        parentId: userTurnRows.at(-1)?.msgId ?? currentLeafId,
        role: 'user',
        blocks: buildUserBlocks(prompt.content, prompt.attachments, makeTsBlock(prompt.at)),
        model,
        createdAt: responseStartTs,
        turnIndex: 0,
        responseId,
      }
      await putMessage({ ...userTurnRow, ...buildTurnKey(chatId, responseStartTs, seq++, userMsgId) })
      userTurnRows.push(userTurnRow)
      if (isQueuedTurn) await postInjected(userTurnRow, prompt.content)
    }
    await advanceLeaf(userMsgId)
    fireEarlyTitle()

    // Build Bedrock message history via the active-path tree walk.
    // Combine prior rows with the just-created user turn, then walk the active path
    // so only root→activeLeaf blocks are replayed (for a linear chat, all rows in order).
    // Replay blocks verbatim so reasoning signatures + prompt-caching prefix are preserved.
    const allRows: TurnRow[] = [...priorRows as unknown as TurnRow[], ...userTurnRows]
    const activePath = buildActivePath(allRows, userMsgId)
    bedrockMessages = await Promise.all(
      activePath.map(async m => ({
        role: m.role as 'user' | 'assistant',
        content: await hydrateBlocks((m.blocks ?? []) as Block[]),
      }))
    )
    lastTurnMsgId = userMsgId
  }

  console.log(JSON.stringify({ event: 'stream_start', chatId, model, connId }))

  // Mark the chat as streaming so a client that reconnects (or reloads on a different
  // device) can tell "the answer is still coming" from "nothing is coming" — the frames
  // below only ever reach this one connection. Claimed above; this refreshes its start time
  // and records the deadline. Released once the loop exits, below.
  // See docs/adr/0037-catching-up-on-a-dropped-stream.md.
  try {
    await setChatStreaming(sub, chatId, continueResponseId ?? responseId, effectiveModelSettings.researchDepth === 'deep' ? deadlineAt : undefined)
  } catch (e) {
    console.error(JSON.stringify({ event: 'stream_marker_error', chatId, error: String(e) }))
  }

  // Clear any stale cancel flag from a previous stream on this chat
  await clearStreamCancel(sub, chatId)

  const abortController = new AbortController()
  let cancelled = false

  // Mid-turn cancel poller: checks the cancel flag every 750ms and aborts the
  // Bedrock stream if set. Runs in parallel with the stream loop.
  let pollTimer: ReturnType<typeof setTimeout> | undefined
  const startPollTimer = () => {
    pollTimer = setTimeout(async () => {
      if (abortController.signal.aborted) return
      if (await isStreamCancelled(sub, chatId)) {
        abortController.abort()
      } else {
        startPollTimer()
      }
    }, 750)
  }
  startPollTimer()

  // Track the latest usage for forwarding
  let lastUsage: TokenUsage | undefined

  // Partial-turn accumulator for mid-turn abort flush
  let partialText = ''
  let partialTurnIndex = 0

  // An assistant turn containing toolUse blocks is held here, NOT yet written, until its
  // paired tool-result turn is also ready — then both are written atomically via
  // putMessagePair. This guarantees the durable tree never ends on a dangling tool_use: a
  // kill/error in this window leaves lastTurnMsgId at the prior (fully complete) turn
  // instead of advancing past a half-written round.
  let pendingAssistantTurn: { item: Record<string, unknown>; msgId: string } | null = null

  // Accumulates assistant text across all turns for post-stream memory extraction
  let assistantTextForMemory = ''
  // Set to true if manage_memory tool was called during the stream.
  // Prevents a second memoryUpdated toast from the passive extractor on the same turn.
  let memoryChangedDuringStream = false

  // Helper: flush any partial text accumulated mid-turn as an incomplete assistant turn.
  // Called from both the cancel path and the error path so partial work is never discarded.
  const flushPartial = async () => {
    if (!partialText) return
    const turnMsgId = randomUUID()
    const turnTs = new Date().toISOString()
    await putMessage({
      ...buildTurnKey(chatId, responseStartTs, seq, turnMsgId),
      msgId: turnMsgId,
      parentId: lastTurnMsgId,
      role: 'assistant',
      blocks: [{ kind: 'text', text: partialText }],
      model,
      createdAt: turnTs,
      turnIndex: partialTurnIndex,
      responseId: continueResponseId ?? responseId,
      incomplete: true,
    })
    lastTurnMsgId = turnMsgId
    await advanceLeaf(turnMsgId)
  }

  // Text of user messages injected mid-turn, for the post-turn enrichment transcript.
  const injectedText: string[] = []

  // Messages sent while this turn runs, taken at each tool boundary. Each is persisted as its
  // own user turn chained after the round's tool results — a real message the transcript
  // shows and replays like any other. The framing line is live-only, like the budget pacing
  // text, so the stored conversation reads as plain user turns.
  // See docs/adr/0059-queued-user-messages-steer-a-running-turn.md.
  const takeUserMessages = async (): Promise<Block[]> => {
    // A stopped turn leaves them queued, to run once it has wound down.
    if (abortController.signal.aborted) return []
    let messages: QueuedMessage[]
    try {
      messages = await takePendingMessages(sub, chatId)
    } catch (e) {
      console.error(JSON.stringify({ event: 'take_pending_error', chatId, error: String(e) }))
      return []
    }
    const live: Block[] = []
    for (const m of messages) {
      const msgId = randomUUID()
      const blocks = buildUserBlocks(m.content, (m.attachments ?? []) as unknown as AttachmentMeta[], makeTsBlock(new Date(m.sentAt)))
      const row: TurnRow = {
        ...buildTurnKey(chatId, responseStartTs, seq++, msgId) as { PK: string; SK: string },
        msgId,
        parentId: lastTurnMsgId,
        role: 'user',
        blocks,
        model,
        createdAt: new Date().toISOString(),
        turnIndex: partialTurnIndex,
        responseId: continueResponseId ?? responseId,
      }
      await putMessage({ ...row })
      lastTurnMsgId = msgId
      await advanceLeaf(msgId)
      await postInjected(row, m.content)
      if (m.content) injectedText.push(m.content)
      console.log(JSON.stringify({ event: 'message_injected', chatId }))
      live.push({ kind: 'text', text: 'The user sent this message while you were working:' }, ...await hydrateBlocks(blocks))
    }
    return live
  }

  let errored = false
  let errorMessage = ''
  let released = false

  // A Search turn steers the model to search_history in the live user turn; the stored turn is untouched.
  // See docs/adr/0077-steering-search-turns-instead-of-forcing-the-tool.md.
  const last = bedrockMessages.at(-1)
  if (search && last?.role === 'user') {
    bedrockMessages = [...bedrockMessages.slice(0, -1), { ...last, content: [...last.content, { kind: 'text', text: SEARCH_TURN_INSTRUCTION }] }]
  }

  try {
    for await (const chunk of converseStream(model, effectiveSystemPrompt, bedrockMessages, {
      settings: effectiveModelSettings,
      ctx: toolCtx,
      abortSignal: abortController.signal,
      call: { purpose: 'chat', sub, chatId, projectId: chat?.projectId },
      deadlineAt,
      takeUserMessages,
    })) {
      switch (chunk.type) {
        case 'thinking_delta':
          await safePost({ ConnectionId: connId, Data: JSON.stringify({ type: 'thinking_delta', text: chunk.text }) })
          break
        case 'thinking_done':
          await safePost({ ConnectionId: connId, Data: JSON.stringify({ type: 'thinking_done' }) })
          break
        case 'delta':
          partialText += chunk.text
          assistantTextForMemory += chunk.text
          await safePost({ ConnectionId: connId, Data: JSON.stringify({ type: 'delta', text: chunk.text }) })
          break
        case 'tool_call_start':
          await safePost({ ConnectionId: connId, Data: JSON.stringify({
            type: 'tool_call_start',
            toolUseId: chunk.toolUseId,
            name: chunk.name,
          }) })
          break
        case 'tool_call':
          await safePost({ ConnectionId: connId, Data: JSON.stringify({
            type: 'tool_call',
            toolUseId: chunk.toolUseId,
            name: chunk.name,
            input: chunk.input,
          }) })
          break
        case 'tool_result':
          await safePost({ ConnectionId: connId, Data: JSON.stringify({
            type: 'tool_result',
            toolUseId: chunk.toolUseId,
            name: chunk.name,
            isError: chunk.isError,
            content: chunk.content,
            ...(chunk.screenshotUrls?.length ? { screenshotUrls: chunk.screenshotUrls } : {}),
          }) })
          break
        case 'heartbeat':
          await safePost({ ConnectionId: connId, Data: JSON.stringify({ type: 'heartbeat' }) })
          break
        case 'sub_agent_progress':
          await safePost({ ConnectionId: connId, Data: JSON.stringify({
            type: 'sub_agent_progress',
            toolUseId: chunk.toolUseId,
            name: chunk.name,
            text: chunk.text,
          }) })
          break
        case 'turn': {
          // Backend-only: persist one record per Converse turn (format C, tree-aware)
          const turnMsgId = randomUUID()
          const turnTs = new Date().toISOString()
          // Chain from the pending (not-yet-durable) assistant turn if one is awaiting its
          // pair, otherwise from the last durable turn: user → asst → tool-result → asst …
          const parentId: string = pendingAssistantTurn?.msgId ?? lastTurnMsgId
          const item: Record<string, unknown> = {
            ...buildTurnKey(chatId, responseStartTs, seq++, turnMsgId),
            msgId: turnMsgId,
            parentId,
            role: chunk.role,
            blocks: chunk.content,
            model,
            createdAt: turnTs,
            turnIndex: chunk.turnIndex,
            // Continue reuses the failed response's responseId so bubbles fuse
            responseId: continueResponseId ?? responseId,
            ...(chunk.role === 'assistant' && lastUsage ? { usage: lastUsage } : {}),
            ...(chunk.role === 'assistant' && effectiveModelSettings.thinkingEffort !== undefined
              ? { thinkingEffort: effectiveModelSettings.thinkingEffort } : {}),
            ...(chunk.role === 'assistant' && effectiveModelSettings.webSearchEnabled !== undefined
              ? { webSearchEnabled: effectiveModelSettings.webSearchEnabled } : {}),
            ...(chunk.role === 'assistant' ? { researchDepth: effectiveModelSettings.researchDepth ?? 'brief' } : {}),
            ...(chunk.truncated ? { truncated: true } : {}),
            ...(chunk.stopReason !== undefined ? { stopReason: chunk.stopReason } : {}),
          }

          const hasToolUse = chunk.role === 'assistant' && chunk.content.some(b => b.kind === 'tool_call')

          if (hasToolUse) {
            // Hold this turn until its tool-result turn arrives — do NOT advance
            // lastTurnMsgId or the durable leaf yet; this round isn't durable until paired.
            pendingAssistantTurn = { item, msgId: turnMsgId }
            break
          }

          if (pendingAssistantTurn) {
            // This is the tool-result turn completing the pending round — write both
            // atomically so the tree can never end on a dangling tool_use.
            await putMessagePair(pendingAssistantTurn.item, item)
            pendingAssistantTurn = null
          } else {
            await putMessage(item)
          }
          lastTurnMsgId = turnMsgId
          // Advance the durable leaf as each (now-complete) round commits, so a mid-stream
          // kill (e.g. Lambda timeout) never orphans this turn from the active path.
          await advanceLeaf(turnMsgId)
          // Reset partial accumulator — this turn is fully persisted
          partialText = ''
          partialTurnIndex = chunk.turnIndex + 1
          break
        }
        case 'usage':
          lastUsage = chunk.usage
          // Forward as a compact WS event for live token stats display
          await safePost({ ConnectionId: connId, Data: JSON.stringify({ type: 'usage', usage: chunk.usage }) })
          break
        case 'memoryChanged':
          // Tool loop signalled that manage_memory / manage_project_memory succeeded — notify
          // the client with the same op/category/text detail its tool-pill card already shows.
          memoryChangedDuringStream = true
          await safePost({ ConnectionId: connId, Data: JSON.stringify({
            type: 'memoryUpdated',
            count: 1,
            items: [{ scope: chunk.scope, op: chunk.operation, category: chunk.category, text: chunk.text }],
          }) })
          break
        case 'stop':
          // Update activeLeafId before sending 'done' so the client's
          // reloadMessages() refetch sees the new active path immediately.
          try {
            await updateChatActiveLeaf(sub, chatId, lastTurnMsgId)
          } catch (e) {
            console.error(JSON.stringify({ event: 'active_leaf_update_error', chatId, error: String(e) }))
          }
          // Release before 'done' too, or an edit/re-run sent the instant the client sees it is
          // refused as busy. Messages still queued make this fail; endStreaming below hands them on.
          try {
            released = await releaseChatStreaming(sub, chatId)
            if (released) hold.held = false
          } catch (e) {
            console.error(JSON.stringify({ event: 'stream_marker_error', chatId, error: String(e) }))
          }
          await safePost({ ConnectionId: connId, Data: JSON.stringify({ type: 'done', stopReason: chunk.stopReason }) })
          break
      }
    }
    // A cancel that lands between rounds (e.g. while tools run) ends the loop by returning,
    // not throwing — it still owes the client its 'cancelled' frame.
    if (abortController.signal.aborted) {
      cancelled = true
      await flushPartial()
    }
  } catch (err) {
    // Check if abort was requested (either via signal or cancel flag)
    const wasAborted = abortController.signal.aborted || await isStreamCancelled(sub, chatId)
    if (wasAborted) {
      cancelled = true
      await flushPartial()
    } else {
      errored = true
      const raw = String(err)
      // "TypeError: terminated" (undici's dropped-socket error) says nothing to a user — and
      // by the time it reaches here loop.ts has already retried it where a retry was safe.
      // Keep the raw string in the log, show something actionable in the bubble.
      errorMessage = /terminated|ECONNRESET|socket hang up/i.test(raw)
        ? 'The connection to the model dropped mid-answer — press Continue to resume.'
        : raw
      console.error(JSON.stringify({ event: 'stream_error', chatId, model, error: raw }))
      await flushPartial()
    }
  }

  clearTimeout(pollTimer)

  // One release covers all three exits below (errored, cancelled, normal — unless 'stop' already
  // released) and runs before the
  // slow post-turn enrichment, so a polling client stops — or the queued turn starts — as soon
  // as the answer is complete. A killed Lambda can't reach this — hence the staleness window
  // (STREAM_STALE_MS in lib/dynamo.ts).
  hold.held = false
  if (!released) await endStreaming(event, sub, chatId, invokeSelf)

  if (errored) {
    // Advance activeLeafId to the last persisted turn (partial or prior round) so
    // the active path is correct for a Continue operation or page reload.
    try {
      await updateChatActiveLeaf(sub, chatId, lastTurnMsgId)
    } catch (e) {
      console.error(JSON.stringify({ event: 'active_leaf_update_error', chatId, error: String(e) }))
    }
    await safePost({ ConnectionId: connId, Data: JSON.stringify({
      type: 'error',
      message: errorMessage,
      responseId,
      leafId: lastTurnMsgId,
    }) })
    return { statusCode: 200, body: '' }
  }

  if (cancelled) {
    try {
      await updateChatActiveLeaf(sub, chatId, lastTurnMsgId)
    } catch (e) {
      console.error(JSON.stringify({ event: 'active_leaf_update_error', chatId, error: String(e) }))
    }
    await clearStreamCancel(sub, chatId)
    console.log(JSON.stringify({ event: 'stream_cancelled', chatId, connId }))
    await safePost({ ConnectionId: connId, Data: JSON.stringify({ type: 'cancelled' }) })
    return { statusCode: 200, body: '' }
  }

  // ── Post-turn enrichment (title + user facts + chat summary/topics + project facts) ──
  // Gated by the per-chat memory toggle. Within that, a sensitive chat still gets an auto-title
  // (stored on the chat itself, masked by the sidebar eye — it never resurfaces elsewhere) but is
  // skipped for memory, summary, and project facts: each of those writes into a shared or
  // searchable store (user memory, project memory, the search_history-indexed summary) that could
  // surface this chat's content from a different chat. See "Sensitive & ephemeral chats" in
  // backend/AGENTS.md.
  {
    // Organization works even when learning new facts is disabled. See docs/adr/0044-project-context-and-memory-policy.md.
    const transcript = [
      `User: ${[content ?? '', ...injectedText].join('\n\n')}`,
      `Assistant: ${assistantTextForMemory}`,
    ].join('\n')

    // Title — allowed even for a sensitive chat. Own try/catch so a title failure (or a skipped
    // memory pass below) can never suppress the other.
    // isEdit/isRerun are NOT excluded here: a resend of the chat's first message (e.g. after the
    // original attempt errored before any assistant turn was persisted) is indistinguishable at
    // the wire level from editing an established chat's root message, but chat.title === 'New Chat'
    // already self-disables this permanently once a real title is ever set, so relying on it alone
    // fixes that retry case without causing repeat title generation later in a chat's life.
    const needTitle = !isContinue && chat.title === 'New Chat'
    if (needTitle) {
      try {
        const title = await generateChatTitle(transcript, chatId)
        if (title) {
          await updateChatTitle(sub, chatId, title)
          await safePost({ ConnectionId: connId, Data: JSON.stringify({ type: 'titleUpdated', chatId, title }) })
        }
      } catch (err) {
        console.error(JSON.stringify({ event: 'title_gen_error', chatId, error: String(err) }))
      }
    }

    // Memory / summary / project facts — never for a sensitive chat (would resurface elsewhere).
    if (!chat.sensitive) {
      try {
        const isProject = !!projectId
        const memNow = new Date().toISOString()
        let totalChanged = 0
        // Passive multi-item writes have no tool-call card to show their detail in, unlike an
        // explicit manage_memory/manage_project_memory call — so collect it here for the
        // memoryUpdated event. See docs/adr/0013-memory-update-detail-and-editing.md.
        const passiveMemoryItems: Array<{ scope: 'user' | 'project'; op: string; category?: string; text?: string }> = []

        // Re-read memories AFTER the agentic loop, not the pre-loop snapshots
        // (userMemoriesRaw / projectMemoriesRaw loaded for the system prompt). The
        // model may have written via manage_memory / manage_project_memory during
        // the loop; passive enrichment must see those writes (with their memIds) so
        // it retains/merges them instead of re-deriving a paraphrase as a NEW item
        // (the dual-writer duplicate). One cheap read each — same partition the
        // tool just wrote to. See docs/adr/0007-passive-enrichment-fresh-reads.md.
        const [freshUserMemsRaw, freshProjectMemsRaw] = await Promise.all([
          memoryEnabled ? listUserMemories(sub) : Promise.resolve([]),
          projectMemoryEnabled ? listProjectMemories(projectId!) : Promise.resolve([]),
        ])

        // ── User facts (from the post-loop re-read, so tool writes are included) ──
        const existingUserMems = freshUserMemsRaw.map(i => ({
          memId: i.memId as string,
          text: i.text as string,
          category: i.category as string,
          createdAt: i.createdAt as string,
          userEdited: i.userEdited === true,
        }))
        const userResult = memoryEnabled ? await enrichUserFacts(transcript, existingUserMems, chatId) : { memories: [] }
        const userOps = reconcileMemoryList(userResult.memories, existingUserMems)
        for (const op of userOps) {
          if (op.op === 'ADD') {
            const memId = newId()
            await putUserMemory({ ...buildUserMemKey(sub, memId), memId, sourceChatId: chatId, text: op.text, category: op.category, createdAt: memNow, updatedAt: memNow })
            totalChanged++
            passiveMemoryItems.push({ scope: 'user', op: 'remember', category: op.category, text: op.text })
          } else if (op.op === 'UPDATE') {
            await putUserMemory({ ...buildUserMemKey(sub, op.memId), memId: op.memId, sourceChatId: chatId, text: op.text, category: op.category, createdAt: op.createdAt, updatedAt: memNow })
            totalChanged++
            passiveMemoryItems.push({ scope: 'user', op: 'update', category: op.category, text: op.text })
          } else if (op.op === 'DELETE') {
            await deleteUserMemory(sub, op.memId)
            totalChanged++
            const forgotten = existingUserMems.find(m => m.memId === op.memId)
            passiveMemoryItems.push({ scope: 'user', op: 'forget', category: forgotten?.category, text: forgotten?.text })
          }
        }

        // ── Chat summary + topics — every chat, not just project ones; merges
        // into whatever summary/topics this chat already has. ──
        const summaryResult = await summarizeChat(
          transcript,
          (chat.summary as string | undefined) ?? '',
          (chat.topics as string[] | undefined) ?? [],
          chatId,
        )
        if (summaryResult.summary || summaryResult.topics.length > 0) {
          await updateChatSummary(sub, chatId, { summary: summaryResult.summary, topics: summaryResult.topics })
        }

        // ── Project facts (from the post-loop re-read, so tool writes are included) ──
        if (isProject && projectId && projectMemoryEnabled) {
          const existingProjectMems = (freshProjectMemsRaw as Record<string, unknown>[]).map(i => ({
            memId: i.memId as string,
            text: i.text as string,
            category: i.category as string,
            createdAt: i.createdAt as string,
          userEdited: i.userEdited === true,
          }))
          const projectResult = await enrichProjectFacts(transcript, existingProjectMems, chatId)
          const projectOps = reconcileMemoryList(projectResult.memories, existingProjectMems)
          for (const op of projectOps) {
            if (op.op === 'ADD') {
              const memId = newId()
              await putProjectMemory({ ...buildProjectMemKey(projectId, memId), memId, sourceChatId: chatId, text: op.text, category: op.category, createdAt: memNow, updatedAt: memNow })
              totalChanged++
              passiveMemoryItems.push({ scope: 'project', op: 'remember', category: op.category, text: op.text })
            } else if (op.op === 'UPDATE') {
              await putProjectMemory({ ...buildProjectMemKey(projectId, op.memId), memId: op.memId, sourceChatId: chatId, text: op.text, category: op.category, createdAt: op.createdAt, updatedAt: memNow })
              totalChanged++
              passiveMemoryItems.push({ scope: 'project', op: 'update', category: op.category, text: op.text })
            } else if (op.op === 'DELETE') {
              await deleteProjectMemory(projectId, op.memId)
              totalChanged++
              const forgotten = existingProjectMems.find(m => m.memId === op.memId)
              passiveMemoryItems.push({ scope: 'project', op: 'forget', category: forgotten?.category, text: forgotten?.text })
            }
          }
        }

        if (totalChanged > 0 && !memoryChangedDuringStream) {
          await safePost({ ConnectionId: connId, Data: JSON.stringify({ type: 'memoryUpdated', count: totalChanged, items: passiveMemoryItems }) })
        }
      } catch (err) {
        console.error(JSON.stringify({ event: 'enrich_turn_error', chatId, error: String(err) }))
        await safePost({ ConnectionId: connId, Data: JSON.stringify({ type: 'warning', message: 'Post-turn enrichment failed (memory/summary not updated)' }) })
        // Never re-throw — enrichment failure must not break the chat turn
      }
    }
  }

  return { statusCode: 200, body: '' }
}

export const handler = async (
  event: WSSendEvent,
  context: Context,
): Promise<APIGatewayProxyResultV2> => {
  const endpoint = `https://${event.requestContext.domainName}/${event.requestContext.stage}`
  const apigwClient = new ApiGatewayManagementApiClient({ endpoint })
  const postFn: PostFn = ({ ConnectionId, Data }) =>
    apigwClient.send(new PostToConnectionCommand({ ConnectionId, Data })).then(() => {})
  return buildHandler(postFn, invokeSelf)(event, context)
}

const lambdaClient = new LambdaClient({})
// Async ('Event') so the ending turn isn't held open by the next one. Retries are off in
// terraform: the queue is taken at the start, so a retry would have nothing to run.
const invokeSelf: InvokeSelfFn = async (event) => {
  await lambdaClient.send(new InvokeCommand({
    FunctionName: process.env.AWS_LAMBDA_FUNCTION_NAME,
    InvocationType: 'Event',
    Payload: Buffer.from(JSON.stringify(event)),
  }))
}
