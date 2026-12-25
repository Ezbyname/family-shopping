# Smart Agent API

For a personal AI agent such as Muse. The agent acts as the person who created the key and can
reach only the families that person belongs to.

- Address: `https://family-shopping-one.vercel.app/api/agent`
- Every request: header `Authorization: Bearer <API Key>`. Create, copy or revoke the key in the app, under "סוכן AI".
- Send and receive JSON.

| Operation | Request | Success |
|---|---|---|
| List items | `GET ?groupId=<Group ID>` | 200, `items[]` with `id`, `name`, `qty`, `bought` |
| Add an item | `POST {"groupId","name","qty"}` | 201, `itemId` |
| Mark purchased or not purchased | `PATCH {"groupId","itemId","bought": true/false}` | 200, `item` |
| Delete one item | `DELETE {"groupId","itemId"}` | 200, `deleted` |

If the client cannot send a body with DELETE, put the same fields in the address:
`DELETE ?groupId=<Group ID>&itemId=<item id>`.

## Rules for the agent

1. List the items first and use the exact `id`. The API never deletes or marks by name.
2. If more than one item matches the name, ask the user which one. Never guess.
3. Delete one item at a time, and only when the user asks. There is no bulk delete.
4. Deleting an item does not change favorites, prices or other items.

## Errors

| Status | Meaning | What to do |
|---|---|---|
| 400 | A field is missing or invalid | Correct the request. Do not retry unchanged |
| 401 | The key is wrong or was revoked | Ask the user for a current key |
| 403 | The key owner is not a member of this family | Stop |
| 404 | The item does not exist: already deleted, or wrong `itemId` | After a repeated delete, treat as done |
| 503 | Temporary problem | Retry the same request later. Delete and mark are safe to repeat |
