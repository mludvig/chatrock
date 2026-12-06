# 73. The project home has buttons, not a composer

## Status

Accepted. Replaces the project-home draft composer from ADR 0045.

## Context

The project home had its own textbox. It lacked the chat composer's model, mode and attachment controls, and submitting it only copied the text into a new draft, which looked like a broken send. The header also had a "+ New chat" button, which did the same as the sidebar's "+".

## Decision

Remove the textbox and the header button. The Chats toolbar, between the tabs and the list, starts with two buttons, "+ New chat" (an empty draft in the project) and "Add existing chats", followed by the filter and the private-chat toggle.

## Consequences

Every message is typed in the one real composer. We rejected embedding the full composer on the project home: it would need extracting from `ChatView` into a reusable component, which is too much work for a shortcut. Project file actions still open a pre-filled draft through route state.
