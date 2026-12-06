# 74. Optionally delete chats with their project

## Status

Accepted.

## Context

Deleting a project always kept its chats, moving them out of the project. When a whole project is finished, the user usually wants its chats gone too, and deleting them one by one afterwards was tedious.

## Decision

`DELETE /api/projects/{projectId}?deleteChats=true` deletes each member chat's Chat item. The DynamoDB Stream cascade then removes its messages, attachments and shares, as it does for `DELETE /api/chats/{chatId}`. Without the flag, chats are un-assigned as before. The sidebar's delete confirmation is a dialog with an "Also delete its N chats" checkbox, ticked by default and shown only when the project has chats. N counts hidden private chats too, because the server deletes them as well.

## Consequences

The default matches the common case, and keeping chats is one click away. We rejected always deleting chats, because the old keep behaviour is still sometimes wanted. We rejected a second "Delete project and chats" menu item, because it adds a destructive entry that is easy to mis-tap. Deleting a chat whose turn is still streaming behaves the same as deleting that chat directly.
