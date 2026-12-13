import { DatabaseManager } from './db.js';
import { ensureHistoryMetadata, historyMessageJoins, type HistoryAuthor, type HistorySource } from './history-provenance.js';
import {
  buildFallbackFts5Query,
  buildNaturalLanguageFallbackQuery,
  collectLikeTerms,
  hasExplicitFts5Operator,
  isFts5QueryError,
  normalizeFts5Query,
  normalizeNaturalLanguageFts5Query,
} from './fts-query.js';

/**
 * Search result from session history.
 */
export interface SessionSearchResult {
  sessionId: string;
  messageId: string;
  author: HistoryAuthor;
  sourceType: HistorySource;
  sourcePath: string | null;
  sourceLine: number | null;
  project: string;
  role: string;
  content: string;
  timestamp: string;
  snippet: string;
}

/**
 * Search options for session search.
 */
export interface SessionSearchOptions {
  /** Maximum number of results (default: 10) */
  limit?: number;
  /** Filter by project name */
  project?: string;
  /** Filter by role: 'user', 'assistant', 'system' */
  role?: string;
  /** Only return messages after this date (ISO string) */
  since?: string;
  until?: string;
  sessionId?: string;
  includeWorkers?: boolean;
}

type SearchMatch =
  | { type: 'fts'; query: string }
  | { type: 'like'; terms: string[] };

function escapeLikePattern(text: string): string {
  return text.replace(/[\\%_]/g, '\\$&');
}

function mapRows(rows: Array<{
  session_id: string;
  message_id: string;
  author: HistoryAuthor;
  source_type: HistorySource;
  source_path: string | null;
  source_line: number | null;
  project: string;
  role: string;
  content: string;
  timestamp: string;
  snippet: string;
}>): SessionSearchResult[] {
  return rows.map(row => ({
    sessionId: row.session_id,
    messageId: row.message_id,
    author: row.author,
    sourceType: row.source_type,
    sourcePath: row.source_path,
    sourceLine: row.source_line,
    project: row.project,
    role: row.role,
    content: row.content,
    timestamp: row.timestamp,
    snippet: row.snippet,
  }));
}

/**
 * Search across indexed session messages using FTS5.
 *
 * @param dbManager — Database manager instance
 * @param query — FTS5 search query
 * @param options — Search options
 * @returns Array of search results with snippets
 */
export function searchSessions(
  dbManager: DatabaseManager,
  query: string,
  options: SessionSearchOptions = {}
): SessionSearchResult[] {
  if (query.trim().length === 0) {
    return [];
  }

  ensureHistoryMetadata(dbManager);
  const db = dbManager.getDb();
  const { limit = 10, project, role, since, until, sessionId, includeWorkers } = options;

  let ftsParseError = false;

  const executeSearch = (match: SearchMatch): SessionSearchResult[] => {
    const conditions: string[] = [];
    const params: unknown[] = [];

    if (match.type === 'fts') {
      // FTS5 match condition — use subquery for reliable rowid matching
      conditions.push('message_fts MATCH ?');
      params.push(match.query);
    } else {
      if (match.terms.length === 0) {
        return [];
      }
      const likeConditions = match.terms.map(() => `m.content LIKE ? ESCAPE '\\'`);
      conditions.push(`(${likeConditions.join(' OR ')})`);
      for (const term of match.terms) {
        params.push(`%${escapeLikePattern(term)}%`);
      }
    }

    // Project filter
    if (project) {
      conditions.push('(s.project = ? OR EXISTS(SELECT 1 FROM history_project_aliases a WHERE a.session_id=s.id AND a.alias=?))');
      params.push(project,project);
    }

    // Role filter
    if (role) {
      conditions.push('m.role = ?');
      params.push(role);
    }

    // Date filter
    if (since) {
      conditions.push('julianday(m.timestamp) >= julianday(?)');
      params.push(since);
    }

    if (until) { conditions.push('julianday(m.timestamp) <= julianday(?)'); params.push(/^\d{4}-\d{2}-\d{2}$/.test(until)?until+'T23:59:59.999Z':until); }
    if (sessionId) { conditions.push('s.id = ?'); params.push(sessionId); }
    if (!includeWorkers) {
      conditions.push("COALESCE(h.source_type,'unknown')!='worker'");
      conditions.push("(m.role!='user' OR COALESCE(e.author,'unknown') NOT IN ('agent','system'))");
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

    const sql = `
      SELECT
        s.id AS session_id,m.id AS message_id,
        COALESCE(h.canonical_project,s.project) AS project,
        CASE WHEN e.author IS NOT NULL AND e.author!='unknown' THEN e.author WHEN m.role='assistant' THEN 'assistant' WHEN m.role='system' THEN 'system' WHEN h.source_type='worker' THEN 'agent' ELSE 'unknown' END AS author,
        COALESCE(h.source_type,'unknown') AS source_type,h.source_path,e.source_line,
        m.role,
        m.content,
        m.timestamp,
        m.content as snippet
      ${historyMessageJoins(!!sessionId)}
      ${match.type === 'fts' ? 'JOIN message_fts ON message_fts.rowid=m.rowid' : ''}
      ${whereClause}
      ORDER BY ${match.type === 'fts' ? 'bm25(message_fts), ' : ''}julianday(m.timestamp) DESC,m.rowid DESC
      LIMIT ?
    `;

    try {
      const rows = db.prepare(sql).all(...params, limit) as Array<{
        session_id: string;
        message_id: string;
        author: HistoryAuthor;
        source_type: HistorySource;
        source_path: string | null;
        source_line: number | null;
        project: string;
        role: string;
        content: string;
        timestamp: string;
        snippet: string;
      }>;

      return mapRows(rows);
    } catch (err) {
      if (match.type === 'fts' && isFts5QueryError(err)) {
        ftsParseError = true;
        return [];
      }
      throw err;
    }
  };

  const normalizedQuery = normalizeFts5Query(query);
  if (normalizedQuery.length === 0) {
    // Every term was a stop word or connector: nothing is left for FTS5 to
    // match. Fall through to the scoped LIKE fallback instead of a hard [] so
    // the query degrades to a literal substring search (the same fallback a
    // normal query that matches nothing ends with).
    const likeTerms = collectLikeTerms(query);
    return executeSearch({ type: 'like', terms: likeTerms });
  }

  const exactResults = executeSearch({ type: 'fts', query: normalizedQuery });
  if (exactResults.length > 0) {
    return exactResults;
  }

  const explicitOperatorQuery = hasExplicitFts5Operator(query);
  if (explicitOperatorQuery) {
    // Same recovery as searchMemories: only when the raw operator query fails
    // to parse do we retry it as natural language; valid operator queries that
    // match nothing keep their exact semantics.
    if (!ftsParseError) {
      return exactResults;
    }
    const nlQuery = normalizeNaturalLanguageFts5Query(query);
    if (nlQuery.length > 0 && nlQuery !== normalizedQuery) {
      const nlResults = executeSearch({ type: 'fts', query: nlQuery });
      if (nlResults.length > 0) {
        return nlResults;
      }
      const nlFallback = buildNaturalLanguageFallbackQuery(query);
      if (nlFallback && nlFallback !== nlQuery) {
        const nlFallbackResults = executeSearch({ type: 'fts', query: nlFallback });
        if (nlFallbackResults.length > 0) {
          return nlFallbackResults;
        }
      }
    }
    const likeTerms = collectLikeTerms(query);
    return executeSearch({ type: 'like', terms: likeTerms });
  }

  const fallbackQuery = buildFallbackFts5Query(query);
  if (fallbackQuery && fallbackQuery !== normalizedQuery) {
    const fallbackResults = executeSearch({ type: 'fts', query: fallbackQuery });
    if (fallbackResults.length > 0) {
      return fallbackResults;
    }
  }

  const likeTerms = collectLikeTerms(query);
  return executeSearch({ type: 'like', terms: likeTerms });
}

/**
 * Get the total number of indexed messages.
 */
export function getIndexedMessageCount(dbManager: DatabaseManager): number {
  const db = dbManager.getDb();
  const result = db.prepare('SELECT COUNT(*) as count FROM messages').get() as { count: number };
  return result.count;
}
