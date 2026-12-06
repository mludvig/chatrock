# 72. Create a project from the chat header

## Status

Accepted.

## Context

The chat header's project select only listed existing projects, and was hidden when there were none. Deciding mid-draft that a prompt deserved its own project meant copying the text out, creating the project in the sidebar, opening a draft in it and pasting the text back.

## Decision

The select is always shown, and its second option, right after "No project", is "+ New project…". It opens `NewProjectDialog`, which creates the project and assigns it through the same `changeProject` path as picking an existing one. The draft stays on screen, so its text is kept, and a saved chat is moved into the new project.

## Consequences

Putting creation inside the existing select adds no header control, which matters at 320px. We rejected creating from the sidebar's inline form, because it navigates to the project home and drops the draft. We also rejected placing the option last, because it would sink below a long project list.
