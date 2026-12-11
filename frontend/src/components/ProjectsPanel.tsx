import { useEffect, useState } from 'react'
import { Link, useMatch, useNavigate } from 'react-router-dom'
import { api } from '../api/http'
import { useChatStore } from '../store/chatStore'
import ItemMenu from './ItemMenu'
import Dialog from './Dialog'
import { lastActivity } from '../lib/sort'
import { mergeFetchedList } from '../lib/fetchedList'

export default function ProjectsPanel() {
  const navigate = useNavigate()
  const active = useMatch('/p/:projectId')?.params.projectId
  const activeChat = useMatch('/c/:chatId')?.params.chatId
  const { projects, chats, setProjects, addProject, removeProject, removeChat, updateChatProjectId, pushToast, newProjectTick, bumpNewChatTick } = useChatStore()
  const [creating, setCreating] = useState(false)
  const [name, setName] = useState('')
  const [pending, setPending] = useState(false)
  const [deleting, setDeleting] = useState<{ projectId: string; name: string } | null>(null)
  const [deleteChats, setDeleteChats] = useState(true)
  useEffect(() => {
    let cancelled = false
    // A project created while this is in flight must survive the response (lib/fetchedList.ts).
    const knownAtStart = new Set(useChatStore.getState().projects.map(p => p.projectId))
    api.listProjects().then(r => {
      if (!cancelled) setProjects(mergeFetchedList(r.projects, useChatStore.getState().projects, knownAtStart, p => p.projectId))
    }).catch(() => {})
    return () => { cancelled = true }
  }, [setProjects])
  useEffect(() => { if (newProjectTick) setCreating(true) }, [newProjectTick])

  async function create(e: React.FormEvent) {
    e.preventDefault()
    if (!name.trim() || pending) return
    setPending(true)
    try {
      const { projectId } = await api.createProject(name.trim())
      const now = new Date().toISOString()
      addProject({ projectId, name: name.trim(), createdAt: now, updatedAt: now })
      setCreating(false); setName(''); navigate(`/p/${projectId}`)
    } catch (err) { pushToast({ kind: 'error', text: String(err) }) }
    finally { setPending(false) }
  }
  // Member chats are deleted or kept per the dialog's checkbox.
  // See docs/adr/0074-optionally-delete-chats-with-their-project.md.
  const deletingChats = deleting ? chats.filter(c => c.projectId === deleting.projectId) : []
  async function remove() {
    if (!deleting || pending) return
    const { projectId } = deleting
    const withChats = deleteChats && deletingChats.length > 0
    setPending(true)
    try {
      await api.deleteProject(projectId, withChats)
      deletingChats.forEach(c => withChats ? removeChat(c.chatId) : updateChatProjectId(c.chatId, null))
      removeProject(projectId)
      if (active === projectId || (withChats && deletingChats.some(c => c.chatId === activeChat))) navigate('/c/new')
      setDeleting(null)
    } catch (err) { pushToast({ kind: 'error', text: String(err) }) }
    finally { setPending(false) }
  }
  const recent = [...projects].sort((a, b) => {
    const activity = (id: string, date: string) => Math.max(Date.parse(date), ...chats.filter(c => c.projectId === id).map(c => Date.parse(lastActivity(c))))
    return activity(b.projectId, b.updatedAt) - activity(a.projectId, a.updatedAt)
  })
  return <section className="projects-panel" aria-label="Projects">
    <div className="panel-header"><span>Projects</span><button className="panel-header-btn" title="New project" onClick={() => setCreating(true)}>+</button></div>
    {creating && <form className="new-project-bar" onSubmit={create}>
      <input autoFocus aria-label="Project name" placeholder="Project name…" value={name} onChange={e => setName(e.target.value)} onKeyDown={e => { if (e.key === 'Escape') setCreating(false) }} />
      <div className="form-actions"><button type="button" onClick={() => setCreating(false)}>Cancel</button><button disabled={pending || !name.trim()}>{pending ? 'Creating…' : 'Create'}</button></div>
    </form>}
    <div className="project-list">{recent.map(p => <div className={`project-item navigation-row${active === p.projectId ? ' active' : ''}`} key={p.projectId}>
      <Link className="project-title" to={`/p/${p.projectId}`} aria-current={active === p.projectId ? 'page' : undefined}>{p.name}</Link>
      <ItemMenu label={`Actions for ${p.name}`}>
        <button onClick={() => { bumpNewChatTick(); navigate(`/c/new?project=${p.projectId}`, { state: { draft: '' } }) }}>New chat in this project</button>
        <button onClick={() => navigate(`/p/${p.projectId}?settings=1`)}>Project settings</button>
        <button onClick={() => { setDeleteChats(true); setDeleting({ projectId: p.projectId, name: p.name }) }}>Delete project</button>
      </ItemMenu>
    </div>)}</div>
    {!projects.length && !creating && <p className="empty-hint">Group chats and share knowledge in a project.</p>}
    <Dialog open={!!deleting} onClose={() => setDeleting(null)} title="Delete project"><div className="dialog-form">
      <p>Delete <strong>{deleting?.name}</strong> and its files and saved facts? This cannot be undone.</p>
      {deletingChats.length > 0 && <label className="delete-chats-option"><input type="checkbox" checked={deleteChats} onChange={e => setDeleteChats(e.target.checked)} /> Also delete its {deletingChats.length === 1 ? 'chat' : `${deletingChats.length} chats`}</label>}
      {deletingChats.length > 0 && !deleteChats && <p className="memory-hint">The chats will be kept outside the project.</p>}
      <div className="form-actions"><button onClick={() => setDeleting(null)}>Cancel</button><button className="btn-danger" disabled={pending} onClick={remove}>{pending ? 'Deleting…' : 'Delete project'}</button></div>
    </div></Dialog>
  </section>
}
