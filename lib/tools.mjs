/** Renderers shared by the tool definitions in ../index.mjs. */

import { clip, describeScope, formatScore } from './render.mjs'

/** Read an argument the harness passes as `unknown` without trusting its shape. */
export function argRecord(args) {
  return typeof args === 'object' && args !== null && !Array.isArray(args) ? args : {}
}

export function requiredString(args, field, toolName) {
  const value = argRecord(args)[field]
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`${toolName}: "${field}" is required and must be a non-empty string`)
  }
  return value.trim()
}

export function optionalStringArg(args, field) {
  const value = argRecord(args)[field]
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

export function stringArrayArg(args, field) {
  const value = argRecord(args)[field]
  if (!Array.isArray(value)) return []
  return value.filter(entry => typeof entry === 'string' && entry.trim() !== '').map(entry => entry.trim())
}

export function boundedIntArg(args, field, fallback, max) {
  const value = argRecord(args)[field]
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return fallback
  return Math.min(Math.floor(value), max)
}

/** Prefer a human title, then the source filename, then the opaque id. */
export function documentLabel(result) {
  const title = typeof result.knowledge_title === 'string' ? result.knowledge_title.trim() : ''
  if (title !== '') return title
  const filename = typeof result.knowledge_filename === 'string' ? result.knowledge_filename.trim() : ''
  if (filename !== '') return filename
  return typeof result.knowledge_id === 'string' && result.knowledge_id !== '' ? result.knowledge_id : '(untitled)'
}

export function projectHit(result, rank, maxChunkChars) {
  const clipped = clip(typeof result.content === 'string' ? result.content : '', maxChunkChars)
  return {
    rank,
    chunk_id: typeof result.id === 'string' ? result.id : '',
    knowledge_id: typeof result.knowledge_id === 'string' ? result.knowledge_id : '',
    document: documentLabel(result),
    chunk_index: typeof result.chunk_index === 'number' ? result.chunk_index : -1,
    score: typeof result.score === 'number' && Number.isFinite(result.score) ? result.score : 0,
    content: clipped.text,
    truncated: clipped.truncated,
  }
}

/**
 * Keep the by-name matches worth showing: inside the scope the caller asked
 * for, and not already represented by a passage hit.
 */
export function projectNamedDocuments(named, passages, knowledgeBaseIds, knowledgeIds) {
  const already = new Set(passages.map(hit => hit.knowledge_id))
  const scope = new Set(knowledgeBaseIds)
  const wanted = new Set(knowledgeIds)
  const out = []
  for (const document of named) {
    const id = typeof document.id === 'string' ? document.id : ''
    const kbId = typeof document.knowledge_base_id === 'string' ? document.knowledge_base_id : ''
    if (id === '' || already.has(id)) continue
    if (wanted.size > 0 ? !wanted.has(id) : !scope.has(kbId)) continue
    const title = typeof document.title === 'string' && document.title.trim() !== ''
      ? document.title.trim()
      : typeof document.file_name === 'string' ? document.file_name : id
    out.push({
      knowledge_id: id,
      title,
      knowledge_base_id: kbId,
      knowledge_base: typeof document.knowledge_base_name === 'string' ? document.knowledge_base_name : kbId,
    })
    already.add(id)
  }
  return out
}

/** Storage order, so a reassembled document reads top to bottom. */
export function orderByChunkIndex(left, right) {
  const a = typeof left.chunk_index === 'number' ? left.chunk_index : 0
  const b = typeof right.chunk_index === 'number' ? right.chunk_index : 0
  return a - b
}

export function renderSearch(result, readName) {
  const named = result.documents.length === 0
    ? ''
    : `\n\nDocuments named "${result.query}" (read them with ${readName}):\n`
      + result.documents.map(document =>
        `- ${document.title} · knowledge_id: ${document.knowledge_id} · in ${document.knowledge_base}`).join('\n')
  if (result.count === 0) {
    if (named === '') {
      return `Nothing in WeKnora matched "${result.query}" `
        + `(searched: ${describeScope(result.knowledge_base_ids)}). `
        + 'Try a differently worded query, or widen the knowledge base scope.'
    }
    return `No passage matched "${result.query}", but its name matches document(s).${named}`
  }
  const blocks = result.results.map(hit =>
    `[${hit.rank}] ${hit.document} · score ${formatScore(hit.score)} · chunk ${hit.chunk_index} `
    + `· knowledge_id: ${hit.knowledge_id}\n${hit.content}${hit.truncated ? '\n(passage truncated)' : ''}`)
  return `${result.count} passage(s) for "${result.query}" `
    + `(searched: ${describeScope(result.knowledge_base_ids)}):\n\n${blocks.join('\n\n')}${named}`
}

export function renderDocument(result) {
  const label = result.title === '' ? result.knowledge_id : `${result.title} (${result.knowledge_id})`
  if (result.returned_chunks === 0) {
    return `Document ${label} has no passage on page ${result.page} `
      + `(${result.total_chunks} passage(s) in total).`
  }
  const summary = result.summary === '' ? '' : `\n\nSummary: ${result.summary}`
  const more = result.has_more ? `\n\n(more passages available: request page ${result.page + 1})` : ''
  const cut = result.truncated ? '\n(content truncated)' : ''
  return `Document ${label}, passages ${result.returned_chunks} of ${result.total_chunks} `
    + `(page ${result.page}):${summary}\n\n${result.content}${cut}${more}`
}

export function renderAsk(result) {
  const parts = []
  parts.push(result.answer === ''
    ? 'WeKnora returned an empty answer. Retry with a more specific question, or retrieve passages instead.'
    : result.answer)
  if (result.references.length > 0) {
    const cited = result.references.map((reference, index) =>
      `[${index + 1}] ${reference.document} · chunk ${reference.chunk_index} · knowledge_id: ${reference.knowledge_id}`)
    parts.push(`Citations:\n${cited.join('\n')}`)
  }
  if (result.tool_calls.length > 0) parts.push(`WeKnora tools used: ${result.tool_calls.join(', ')}`)
  parts.push(`WeKnora session: ${result.session_id} (pass session_id to ask a follow-up in context)`)
  return parts.join('\n\n')
}
