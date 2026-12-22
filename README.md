# @wxg-prc-cpg/agh-weknora

An Agnes Harness plugin that gives the agent first-class access to a
[WeKnora](https://github.com/Tencent/WeKnora) knowledge base: hybrid retrieval, full
document reading, and WeKnora's own composed answers with citations.

## Configuration

Point the plugin at your deployment through the plugin config row:

```json
{
  "baseUrl": "https://weknora.example.com",
  "apiKey": "WEKNORA_API_KEY",
  "knowledgeBaseIds": ["kb-123"],
  "agentId": "",
  "maxResults": 8,
  "maxChunkChars": 1200,
  "requestTimeoutMs": 30000,
  "chatTimeoutMs": 300000,
  "resourceUrls": "public",
  "toolPrefix": "weknora",
  "tools": {
    "listKnowledgeBases": true,
    "search": true,
    "readDocument": true,
    "ask": true
  }
}
```

- `baseUrl` — WeKnora API root, with or without the `/api/v1` suffix. Falls back to
  `WEKNORA_BASE_URL`, then `http://localhost:8080/api/v1`.
- `apiKey` — sent as `X-API-Key`; needs `retrieve` (and `chat` for `ask`). Falls back to
  `WEKNORA_API_KEY`.
- `tenantId` — sent as `X-Tenant-ID` for platform-scoped keys. Falls back to
  `WEKNORA_TENANT_ID`.
- `knowledgeBaseIds` — default scope when a call names none.
- `agentId` — custom agent id; makes `ask` use the ReAct pipeline instead of RAG. Falls
  back to `WEKNORA_AGENT_ID`.
- `resourceUrls` — `public` (default) asks for directly loadable file URLs in answers and
  citations; `handle` keeps internal references.
- `toolPrefix` — renames the tools, e.g. to mount two deployments side by side.
- `tools` — per-tool registration switches.

Invalid configuration fails the plugin load with a message naming each violation.

## Tools

| Tool | WeKnora endpoint | What the model gets |
|---|---|---|
| `weknora_list_knowledge_bases` | `GET /knowledge-bases` | Knowledge base names and ids |
| `weknora_search` | `POST /knowledge-search` + `GET /knowledge/search` | Ranked passages verbatim, plus named documents |
| `weknora_read_document` | `GET /chunks/:knowledge_id` + `GET /knowledge/:id` | One document's passages reassembled in order |
| `weknora_ask` | `POST /sessions`, then `POST /knowledge-chat/:id` or `POST /agent-chat/:id` | WeKnora's own answer, citations and session id |

All four tools are read-only, concurrency-safe and open-world: they reach an external
WeKnora deployment. Failures — an unreachable server, a refused key, an aborted stream —
are returned as readable error text rather than thrown.
