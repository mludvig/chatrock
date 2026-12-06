import { useState } from 'react'
import { api } from '../api/http'
import { useChatStore } from '../store/chatStore'
import Dialog from './Dialog'

// Creates a project without leaving the current screen, so a draft keeps its text.
// See docs/adr/0072-create-a-project-from-the-chat-header.md.
export default function NewProjectDialog({ open, onClose, onCreated }: {
  open: boolean; onClose: () => void; onCreated: (projectId: string) => void | Promise<void>
}) {
  const addProject = useChatStore(s => s.addProject)
  const [name, setName] = useState('')
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')

  function close() { setName(''); setError(''); onClose() }
  async function create(e: React.FormEvent) {
    e.preventDefault()
    const trimmed = name.trim()
    if (!trimmed || pending) return
    setPending(true); setError('')
    try {
      const { projectId } = await api.createProject(trimmed)
      const now = new Date().toISOString()
      addProject({ projectId, name: trimmed, createdAt: now, updatedAt: now })
      setName('')
      await onCreated(projectId)
      onClose()
    } catch (err) { setError(String(err)) }
    finally { setPending(false) }
  }
  return <Dialog open={open} onClose={close} title="New project">
    <form className="dialog-form" onSubmit={create}>
      <input autoFocus className="search-field" aria-label="New project name" placeholder="Project name…" value={name} onChange={e => setName(e.target.value)} />
      {error && <p role="alert">{error}</p>}
      <div className="form-actions"><button type="button" onClick={close}>Cancel</button><button disabled={pending || !name.trim()}>{pending ? 'Creating…' : 'Create'}</button></div>
    </form>
  </Dialog>
}
