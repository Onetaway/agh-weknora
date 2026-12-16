/**
 * agh-weknora: an Agnes Harness plugin that gives the agent retrieval,
 * document reading and composed answers from a WeKnora knowledge base.
 *
 * Every tool declares all four tool.meta booleans, uses a TypeBox parameters
 * schema, and returns { content: [{ type: "text", text }] } — with isError on
 * failure — so an unreachable WeKnora server is readable text, never a throw.
 * @module agh-weknora
 */

import { WeknoraClient, asAbortSignal } from './lib/client.mjs'
import { ConfigError, normalizeBaseUrl, resolveConfig } from './lib/config.mjs'
import { clip } from './lib/render.mjs'
import {
  argRecord,
  boundedIntArg,
  documentLabel,
  optionalStringArg,
  orderByChunkIndex,
  projectHit,
  projectNamedDocuments,
  renderAsk,
  renderDocument,
  renderSearch,
  requiredString,
  stringArrayArg,
} from './lib/tools.mjs'

// The AGH host exposes @sinclair/typebox as a virtual external. Resolve it
// lazily so the package also loads in plain Node (e.g. static tool probes)
// with a builder that emits the same [TypeBox.Kind] symbols the host reads.
let typeboxApi = null
try {
  typeboxApi = await import('@sinclair/typebox')
} catch {
  typeboxApi = null
}
const KIND = Symbol.for('TypeBox.Kind')
const OPTIONAL = Symbol.for('TypeBox.Optional')
const withKind = (kind, schema) => Object.defineProperty({ ...schema }, KIND, { value: kind, enumerable: false })
const fallbackType = {
  Any: () => withKind('Any', {}),
  Number: () => withKind('Number', { type: 'number' }),
  Integer: () => withKind('Integer', { type: 'integer' }),
  Boolean: () => withKind('Boolean', { type: 'boolean' }),
  String: () => withKind('String', { type: 'string' }),
  Array: (items) => withKind('Array', { type: 'array', items }),
  Object: (properties, options) => withKind('Object', { type: 'object', properties, ...(options ?? {}) }),
  Optional: (schema) => ({ ...schema, [OPTIONAL]: 'Optional' }),
}
const Type = typeboxApi?.Type ?? fallbackType

export const name = 'agh-weknora'

/** The plugin waits for the tool registry before applying. */
export const inject = ['tools']

export { ConfigError, normalizeBaseUrl, resolveConfig, WeknoraClient }

const text = (value) => [{ type: 'text', text: value }]

/** An expected failure as a readable tool result; AGH never wants a thrown error. */
function failure(value) {
  return { content: text(value), isError: true }
}

/** Wrap a tool body so any transport or validation failure becomes error text. */
function defineTool(tool) {
  return {
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
    meta: tool.meta,
    timeoutMs: tool.timeoutMs,
    async execute(args, ctx) {
      // AGH invokes execute(args, exec) where exec is a sessionExec-style
      // argument array with no `.signal` member, and a static probe may pass
      // nothing at all. Tools only read `signal` from here, so adapt whatever
      // we were handed into an object carrying a guaranteed AbortSignal —
      // otherwise AbortSignal.any([undefined, ...]) throws on every call.
      const context = {
        signal: asAbortSignal(ctx?.signal),
      }
      try {
        return await tool.execute(args, context)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        return failure(`${tool.name}: ${message}`)
      }
    },
  }
}

/** The four read-only, open-world metadata blocks every tool carries. */
const READ_ONLY_OPEN_WORLD = Object.freeze({
  isReadOnly: true,
  isDestructive: false,
  isConcurrencySafe: true,
  isOpenWorld: true,
})

/** Build the tool definitions for one configured WeKnora deployment. */
export function createTools(client, config) {
  const name = (suffix) => `${config.toolPrefix}_${suffix}`
  const scopeNote = config.knowledgeBaseIds.length > 0
    ? ` Searches knowledge base(s) ${config.knowledgeBaseIds.join(', ')} unless you name others.`
    : ' Searches every knowledge base this credential can see unless you narrow it with knowledge_base_ids.'

  // An unscoped call resolves the full visible set once and reuses it.
  let everyId
  const allKnowledgeBaseIds = async (signal) => {
    everyId ??= client.listKnowledgeBases(signal).then(
      bases => bases.map(kb => typeof kb.id === 'string' ? kb.id : '').filter(id => id !== ''),
      (error) => {
        everyId = undefined
        throw error
      },
    )
    return await everyId
  }
  const resolveScope = async (requested, knowledgeIds, signal) => {
    if (requested.length > 0) return requested
    if (config.knowledgeBaseIds.length > 0) return config.knowledgeBaseIds
    if (knowledgeIds.length > 0) return []
    return await allKnowledgeBaseIds(signal)
  }

  const definitions = []

  if (config.tools.listKnowledgeBases) {
    const toolName = name('list_knowledge_bases')
    definitions.push(defineTool({
      name: toolName,
      description: 'List the WeKnora knowledge bases this deployment can retrieve from, with their ids. '
        + `${name('search')} already spans them all, so reach for this only to report what is available or to `
        + 'narrow a later search to one of them.',
      parameters: Type.Object({}, { additionalProperties: false }),
      meta: {
        isReadOnly: true,
        isDestructive: false,
        isConcurrencySafe: true,
        isOpenWorld: true,
      },
      timeoutMs: config.requestTimeoutMs,
      async execute(_args, ctx) {
        const signal = asAbortSignal(ctx?.signal)
        const bases = await client.listKnowledgeBases(signal)
        const value = {
          count: bases.length,
          knowledge_bases: bases.map(kb => ({
            id: typeof kb.id === 'string' ? kb.id : '',
            name: typeof kb.name === 'string' ? kb.name : '',
            description: typeof kb.description === 'string' ? kb.description : '',
          })),
        }
        const message = value.count === 0
          ? 'No knowledge base is available to this WeKnora credential.'
          : `${value.count} knowledge base(s):\n${value.knowledge_bases.map(kb => {
            const description = kb.description === '' ? '' : ` — ${kb.description}`
            return `- ${kb.name} (id: ${kb.id})${description}`
          }).join('\n')}`
        return { content: text(message), structured: value }
      },
    }))
  }

  if (config.tools.search) {
    const toolName = name('search')
    const readName = name('read_document')
    definitions.push(defineTool({
      name: toolName,
      description: 'Search WeKnora knowledge bases and return the matching passages verbatim (hybrid vector + keyword '
        + 'retrieval, no model summarization). Use this to ground an answer in the organization\'s own documents, and '
        + 'also to locate a document by name — a query that reads like a title additionally returns the documents it '
        + 'names.' + scopeNote
        + ` Every hit carries a knowledge_id you can pass to ${readName} for the full document.`,
      parameters: Type.Object({
        query: Type.String({ description: 'Natural-language query; a full question retrieves better than keywords.' }),
        knowledge_base_ids: Type.Optional(Type.Array(Type.String(), { description: 'Restrict the search to these knowledge base ids.' })),
        knowledge_ids: Type.Optional(Type.Array(Type.String(), { description: 'Restrict the search to these document ids.' })),
        max_results: Type.Optional(Type.Integer({
          description: `Maximum passages to return (default ${config.maxResults}).`,
          minimum: 1,
        })),
      }, { additionalProperties: false }),
      meta: {
        isReadOnly: true,
        isDestructive: false,
        isConcurrencySafe: true,
        isOpenWorld: true,
      },
      timeoutMs: config.requestTimeoutMs,
      async execute(args, ctx) {
        const signal = asAbortSignal(ctx?.signal)
        const query = requiredString(args, 'query', toolName)
        const knowledgeIds = stringArrayArg(args, 'knowledge_ids')
        const knowledgeBaseIds = await resolveScope(
          stringArrayArg(args, 'knowledge_base_ids'),
          knowledgeIds,
          signal,
        )
        if (knowledgeBaseIds.length === 0 && knowledgeIds.length === 0) {
          return failure(`${toolName}: this WeKnora credential can see no knowledge base, so there is `
            + 'nothing to search. Check the deployment\'s API key scope.')
        }
        const limit = boundedIntArg(args, 'max_results', config.maxResults, config.maxResults)
        const [hits, named] = await Promise.all([
          client.search({ query, knowledgeBaseIds, knowledgeIds }, signal),
          client.findDocuments({ keyword: query, limit }, signal).catch(() => []),
        ])
        const results = hits.slice(0, limit).map((hit, index) => projectHit(hit, index + 1, config.maxChunkChars))
        const value = {
          query,
          knowledge_base_ids: knowledgeBaseIds,
          count: results.length,
          results,
          documents: projectNamedDocuments(named, results, knowledgeBaseIds, knowledgeIds),
        }
        return { content: text(renderSearch(value, readName)), structured: value }
      },
    }))
  }

  if (config.tools.readDocument) {
    const toolName = name('read_document')
    const searchName = name('search')
    definitions.push(defineTool({
      name: toolName,
      description: 'Read a WeKnora document\'s stored passages in order, reassembled into text. '
        + `Use it after ${searchName} when one passage is not enough context; page through long documents.`,
      parameters: Type.Object({
        knowledge_id: Type.String({ description: 'Document id, as returned in a search hit.' }),
        page: Type.Optional(Type.Integer({ description: 'Page of passages, starting at 1.', minimum: 1 })),
        page_size: Type.Optional(Type.Integer({ description: 'Passages per page (max 100).', minimum: 1, maximum: 100 })),
      }, { additionalProperties: false }),
      meta: {
        isReadOnly: true,
        isDestructive: false,
        isConcurrencySafe: true,
        isOpenWorld: true,
      },
      timeoutMs: config.requestTimeoutMs,
      async execute(args, ctx) {
        const signal = asAbortSignal(ctx?.signal)
        const knowledgeId = requiredString(args, 'knowledge_id', toolName)
        const page = boundedIntArg(args, 'page', 1, 10_000)
        const pageSize = boundedIntArg(args, 'page_size', 20, 100)
        const [result, metadata] = await Promise.all([
          client.listChunks({ knowledgeId, page, pageSize }, signal),
          page === 1
            ? client.getDocument(knowledgeId, signal).catch(() => ({}))
            : Promise.resolve({}),
        ])
        const ordered = [...result.chunks].sort(orderByChunkIndex)
        const joined = ordered.map(chunk => typeof chunk.content === 'string' ? chunk.content : '').join('\n\n')
        const clipped = clip(joined, config.maxChunkChars * Math.max(1, Math.min(ordered.length, 10)))
        const title = typeof metadata.title === 'string' && metadata.title.trim() !== ''
          ? metadata.title.trim()
          : typeof metadata.file_name === 'string' ? metadata.file_name.trim() : ''
        const value = {
          knowledge_id: knowledgeId,
          title,
          summary: clip(typeof metadata.description === 'string' ? metadata.description.trim() : '', config.maxChunkChars).text,
          page: result.page,
          page_size: result.pageSize,
          total_chunks: result.total,
          returned_chunks: ordered.length,
          has_more: result.page * result.pageSize < result.total,
          truncated: clipped.truncated,
          content: clipped.text,
        }
        return { content: text(renderDocument(value)), structured: value }
      },
    }))
  }

  if (config.tools.ask) {
    const toolName = name('ask')
    const searchName = name('search')
    const pipeline = config.agentId === undefined ? 'RAG' : 'agent'
    definitions.push(defineTool({
      name: toolName,
      description: `Ask WeKnora a question and get its own composed answer with citations (${pipeline} pipeline runs `
        + 'server-side: query rewriting, retrieval, reranking and summarization). Reserve it for broad or '
        + 'synthesis questions whose answer spans many documents. For anything you can answer from specific '
        + `passages, prefer ${searchName}: it is faster and leaves you the evidence to reason over.`,
      parameters: Type.Object({
        query: Type.String({ description: 'The question to answer.' }),
        knowledge_base_ids: Type.Optional(Type.Array(Type.String(), { description: 'Restrict retrieval to these knowledge base ids.' })),
        agent_id: Type.Optional(Type.String({ description: 'Custom agent id; selects the server-side ReAct pipeline.' })),
        session_id: Type.Optional(Type.String({ description: 'Continue an earlier WeKnora session instead of starting one.' })),
        web_search: Type.Optional(Type.Boolean({ description: 'Let WeKnora also search the web, when its deployment allows it.' })),
      }, { additionalProperties: false }),
      meta: {
        isReadOnly: true,
        isDestructive: false,
        isConcurrencySafe: true,
        isOpenWorld: true,
      },
      timeoutMs: config.chatTimeoutMs,
      async execute(args, ctx) {
        const signal = asAbortSignal(ctx?.signal)
        const query = requiredString(args, 'query', toolName)
        const requested = stringArrayArg(args, 'knowledge_base_ids')
        const agentId = optionalStringArg(args, 'agent_id') ?? config.agentId
        const knowledgeBaseIds = agentId === undefined
          ? await resolveScope(requested, [], signal)
          : requested.length > 0 ? requested : config.knowledgeBaseIds
        if (agentId === undefined && knowledgeBaseIds.length === 0) {
          return failure(`${toolName}: this WeKnora credential can see no knowledge base, so there is `
            + 'nothing to answer from. Check the deployment\'s API key scope.')
        }
        const webSearch = argRecord(args)['web_search'] === true
        const sessionId = optionalStringArg(args, 'session_id')
          ?? await client.createSession(`agh: ${clip(query, 60).text}`, signal)
        const streamed = await client.ask({ sessionId, query, knowledgeBaseIds, agentId, webSearch }, signal)
        const value = {
          answer: streamed.answer.trim(),
          session_id: streamed.sessionId,
          pipeline: agentId === undefined ? 'rag' : 'agent',
          tool_calls: streamed.toolCalls,
          references: streamed.references.slice(0, config.maxResults).map(reference => ({
            knowledge_id: typeof reference.knowledge_id === 'string' ? reference.knowledge_id : '',
            document: documentLabel(reference),
            chunk_index: typeof reference.chunk_index === 'number' ? reference.chunk_index : -1,
            content: clip(typeof reference.content === 'string' ? reference.content : '', config.maxChunkChars).text,
          })),
        }
        return { content: text(renderAsk(value)), structured: value }
      },
    }))
  }

  return definitions
}

/**
 * Register the configured tools against the injected tool registry.
 * @param ctx - the plugin context, with `ctx.tools` injected.
 * @param config - the plugin's config row; validated here so a typo fails the load
 *   with a readable message naming every violation.
 */
export function apply(ctx, config) {
  const resolved = resolveConfig(config ?? {})
  const client = new WeknoraClient(resolved)
  const registered = []
  for (const definition of createTools(client, resolved)) {
    ctx.tools.register(definition)
    registered.push(definition.name)
  }
  ctx.logger?.info(`agh-weknora: registered ${registered.join(', ')} against ${resolved.baseUrl}`)
}

/**
 * Named plugin export referenced by package.json agnes.plugins[0].export.
 * Exposed as an object with an `apply` method so both `main.apply(ctx)` and
 * `main(ctx, config)` call shapes reach the plugin entry.
 */
export const main = {
  name: 'agh-weknora',
  apply,
  createTools,
}
export default main
