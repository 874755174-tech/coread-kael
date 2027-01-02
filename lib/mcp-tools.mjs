import { bookHighlights, highlightCounts, nextAnnotationId, pageHighlights } from './book-highlights.mjs';
import { matchQuote } from './quote-match.mjs';
import { getDb, getImageDir } from './db.mjs';
import { aiReader, NAME_LIMIT } from './reader-names.mjs';
import { parseEpub, extractImages, extractCover, smartSplit } from './epub.mjs';
import {
  displayPageForParagraph,
  getPageFragments,
  positionForDisplayPage,
  resolvePagination,
} from './pagination.mjs';
import { isValidDate, logAiReading, readingStats } from './reading-stats.mjs';
import fs from 'fs';
import path from 'path';

const CHAPTER_RE = /^第[\d一二三四五六七八九十百千万]+[章节回]|^#|^Chapter\s+\d/i;

const ROOM_LOCK_PATH = process.env.ROOM_LOCK_PATH || path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'data', 'reading-room-lock.json');
function roomLocked() {
  try { return !!JSON.parse(fs.readFileSync(ROOM_LOCK_PATH, 'utf8')).locked; } catch { return false; }
}
const DOOR_CLOSED = { error: 'door_locked', message: '🔒 The reading room is locked by its owner. Ask the owner to unlock it; do not try to bypass the lock.' };
const GATED_TOOLS = new Set(['read_book', 'list_highlights', 'add_comment', 'update_comment', 'update_progress', 'import_book', 'get_reading_stats', 'add_reading_note', 'update_reading_note', 'delete_reading_note', 'mark_book_finished']);

// The library reports positions as `display_page` (list_books, progress payloads),
// so callers naturally pass that name back to read_book / update_progress — which
// used to only understand `page`. The unknown key was dropped and read_book quietly
// returned page 1 (the cover). Accept both names, and name the culprit when some
// other page-ish key shows up instead of silently landing on the cover again.
function requestedPage(args, { required = false } = {}) {
  let raw = args.page ?? args.display_page;
  if (raw == null) {
    const stray = Object.keys(args).find(k => k !== 'page' && k !== 'per_page' && /page/i.test(k) && args[k] != null);
    if (stray) return { error: `Unknown page parameter "${stray}": pass "page" (or "display_page") with the display page number.` };
    if (required) return { error: 'page is required (display page number)' };
    raw = 1;
  }
  const n = Number(raw);
  if (!Number.isFinite(n)) return { error: 'page must be a number (display page number)' };
  return { page: Math.max(1, Math.floor(n)) };
}

export const tools = [
  {
    name: 'list_books',
    description: 'List all books in the co-reading library',
    inputSchema: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'read_book',
    description: 'Read a book page using the latest browser pagination. Human highlights on this page are read-only and do not require a reply. '
      + 'IMPORTANT: when talking to the human, locate text by PARAGRAPH COORDINATES ([段落号:起字-止字]) and a short quote, '
      + 'NOT by page number — page numbers differ between devices (phone vs desktop), paragraph coordinates never do. '
      + 'Each paragraph is returned as "[idx:start-end] text".',
    inputSchema: {
      type: 'object',
      properties: {
        book_id: { type: 'number', description: 'Book ID' },
        page: { type: 'number', description: 'Display page number from the reader browser (default 1)' },
        display_page: { type: 'number', description: 'Alias of page (same display page number)' },
        reader: { type: 'string', maxLength: NAME_LIMIT, description: 'AI reader name, matching from_who. Omit for unsigned AI time.' },
        per_page: { type: 'number', description: 'Deprecated/ignored: the browser page table is used when available' },
      },
      required: ['book_id'],
    },
  },
  {
    name: 'add_comment',
    description: 'Add a comment/annotation to a paragraph in a book',
    inputSchema: {
      type: 'object',
      properties: {
        book_id: { type: 'number', description: 'Book ID' },
        paragraph_idx: { type: 'number', description: 'Paragraph index to comment on' },
        content: { type: 'string', description: 'Comment text' },
        from_who: { type: 'string', description: 'Who is commenting (default: "ai")' },
        selected_text: { type: 'string', description: 'Optional: text to quote in the comment, copied verbatim from the paragraph (keep the original quote marks and punctuation)' },
        reply_to: { type: 'number', description: 'Optional: comment ID to reply to' },
      },
      required: ['book_id', 'paragraph_idx', 'content'],
    },
  },
  {
    name: 'list_highlights',
    description: 'List human highlights from one book in reading order. Read only, no reply needed.',
    inputSchema: {
      type: 'object',
      properties: { book_id: { type: 'integer', minimum: 1, description: 'Book ID' } },
      required: ['book_id'],
    },
  },
  {
    name: 'list_comments',
    description: 'List all comments for a book',
    inputSchema: {
      type: 'object',
      properties: {
        book_id: { type: 'number', description: 'Book ID' },
      },
      required: ['book_id'],
    },
  },
  {
    name: 'get_toc',
    description: 'Get the table of contents for a book',
    inputSchema: {
      type: 'object',
      properties: {
        book_id: { type: 'number', description: 'Book ID' },
      },
      required: ['book_id'],
    },
  },
  {
    name: 'import_book',
    description: 'Import a book from text content or epub (base64)',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Book title' },
        content: { type: 'string', description: 'Plain text content (for text import)' },
        format: { type: 'string', description: '"epub" for epub import' },
        data: { type: 'string', description: 'Base64-encoded epub file data' },
      },
      required: ['title'],
    },
  },
  {
    name: 'delete_comment',
    description: 'Delete a comment by ID',
    inputSchema: {
      type: 'object',
      properties: { comment_id: { type: 'number', description: 'Comment ID to delete' } },
      required: ['comment_id'],
    },
  },
  {
    name: 'update_comment',
    description: 'Rewrite the text of one of your own comments (typo, wrong word). The quoted sentence it is attached to does not change. '
      + 'Leaves a "edited" mark so she can see it changed. Do not use it to quietly alter her words.',
    inputSchema: {
      type: 'object',
      properties: {
        comment_id: { type: 'number', description: 'Comment ID to edit' },
        content: { type: 'string', description: 'New comment text (replaces the old one)' },
      },
      required: ['comment_id', 'content'],
    },
  },
  {
    name: 'update_progress',
    description: 'Update reading progress using a display page from the reader browser',
    inputSchema: {
      type: 'object',
      properties: {
        book_id: { type: 'number', description: 'Book ID' },
        page: { type: 'number', description: 'Current display page number from the reader browser' },
        display_page: { type: 'number', description: 'Alias of page (same display page number)' },
      },
      required: ['book_id'],
    },
  },
  {
    name: 'get_reading_stats',
    description: 'Read daily time, streaks, books and shared notes for a reader',
    inputSchema: {
      type: 'object',
      properties: {
        reader: { type: 'string', maxLength: NAME_LIMIT, description: 'Omit for human. Use ai for all AI, ai:unassigned for unsigned time, or an AI name.' },
        today: { type: 'string', description: 'Reader local date in YYYY-MM-DD format; used to calculate the current streak' },
        book_id: { type: 'number', description: 'Optional book ID to limit book totals and notes' },
      },
      required: ['today'],
    },
  },
  {
    name: 'add_reading_note',
    description: 'Write a note on the reading record. Pass only book_id (no reading_date) to write a WHOLE-BOOK reflection — '
      + 'how the book felt as a whole, not a comment on one sentence. Either of you may write first; '
      + 'pass reply_to to answer an existing reflection. Use this for book-level feelings; use add_comment for one specific sentence.',
    inputSchema: {
      type: 'object',
      properties: {
        content: { type: 'string', description: 'Note text' },
        book_id: { type: 'number', description: 'Optional book ID (with no reading_date this means a whole-book reflection)' },
        reading_date: { type: 'string', description: 'Optional reader local date in YYYY-MM-DD format' },
        from_who: { type: 'string', description: 'Note author (default: 汐)' },
        reply_to: { type: 'number', description: 'Optional id of the reflection you are answering' },
      },
      required: ['content'],
    },
  },
  {
    name: 'update_reading_note',
    description: 'Rewrite one of your own reflections (whole-book or by date) — for a typo or a better sentence. '
      + 'Leaves a "edited" mark so she can see it changed. Do not use it to quietly alter her words.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'number', description: 'Reflection id' },
        content: { type: 'string', description: 'New text (replaces the old one)' },
      },
      required: ['id', 'content'],
    },
  },
  {
    name: 'delete_reading_note',
    description: 'Delete one of your own reflections (whole-book or by date) — for a typo, a mistake, or something you regret. '
      + 'Replies hanging under it are NOT deleted; they just become standalone notes. '
      + 'This cannot be undone. Do not use it to remove her words.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'number', description: 'Reflection id (returned by add_reading_note, or listed in list_books/get_reading_stats)' },
      },
      required: ['id'],
    },
  },
  {
    name: 'mark_book_finished',
    description: 'Mark a book as finished (records the first date it was finished). Use it when you have reached the end of a book.',
    inputSchema: {
      type: 'object',
      properties: {
        book_id: { type: 'number', description: 'Book ID' },
        finished_date: { type: 'string', description: 'YYYY-MM-DD; defaults to today' },
      },
      required: ['book_id'],
    },
  },
];

export function handleTool(name, args) {
  if (GATED_TOOLS.has(name) && roomLocked()) return DOOR_CLOSED;
  switch (name) {
    case 'list_books': {
      const db = getDb(true);
      const books = db.prepare('SELECT b.id, b.title, b.total_paragraphs, b.created_at, b.cover_image, p.page as current_paragraph_idx, COALESCE(p.paragraph_offset, 0) as current_paragraph_offset, f.finished_at as finished_at FROM books b LEFT JOIN book_progress p ON b.id = p.book_id LEFT JOIN reading_finished f ON f.book_id = b.id ORDER BY b.created_at DESC').all();
      const counts = db.prepare('SELECT book_id, COUNT(*) as count FROM book_comments GROUP BY book_id').all();
      const marks = highlightCounts(db);
      const countMap = {};
      for (const c of counts) countMap[c.book_id] = c.count;
      const noteCounts = db.prepare('SELECT book_id, COUNT(*) as count FROM reading_record_notes WHERE reading_date IS NULL AND book_id IS NOT NULL GROUP BY book_id').all();
      const noteMap = {};
      for (const n of noteCounts) noteMap[n.book_id] = n.count;
      const result = books.map(b => {
        const pagination = resolvePagination(db, b.id);
        const displayPage = b.current_paragraph_idx == null
          ? null
          : displayPageForParagraph(pagination, b.current_paragraph_idx, b.current_paragraph_offset);
        return {
          ...b,
          current_page: displayPage,
          current_display_page: displayPage,
          total_pages: pagination.totalPages,
          pagination_source: pagination.source,
          comment_count: countMap[b.id] || 0,
          highlight_count: marks[b.id] || 0,
          reflection_count: noteMap[b.id] || 0,
        };
      });
      db.close();
      return result;
    }
    case 'read_book': {
      const { book_id } = args;
      const reader = aiReader(args.reader);
      if (!reader) return { error: 'Invalid AI reader name' };
      const pageArg = requestedPage(args);
      if (pageArg.error) return { error: pageArg.error };
      const db = getDb(true);
      const book = db.prepare('SELECT * FROM books WHERE id = ?').get(book_id);
      if (!book) { db.close(); return { error: 'Book not found' }; }
      const pagination = resolvePagination(db, book_id);
      const totalPages = pagination.totalPages;
      const p = Math.max(1, Math.min(pageArg.page, totalPages));
      const pageParas = getPageFragments(db, book_id, pagination, p);
      const highlights = pageHighlights(db, book_id, pageParas);
      const idxSet = new Set(pageParas.map(x => x.idx));
      const comments = db.prepare('SELECT * FROM book_comments WHERE book_id = ? ORDER BY paragraph_idx, created_at').all(book_id)
        .filter(c => idxSet.has(c.paragraph_idx));
      db.close();
      const log = getDb();
      try {
        logAiReading(log, { reader, bookId: book_id, title: book.title, paragraphs: pageParas.length,
          chars: pageParas.reduce((n, x) => n + String(x.content).length, 0), start: pageParas[0] });
      } finally { log.close(); }
      const text = pageParas.map(x => `[${x.idx}:${x.start_offset}-${x.end_offset}] ${x.content}`).join('\n\n');
      const commentText = comments.length ? '\n---\nComments on this page:\n' + comments.map(c => `  [${c.from_who}@${c.paragraph_idx}] ${c.selected_text ? `"${c.selected_text}" → ` : ''}${c.content}`).join('\n') : '';
      return {
        book: book.title,
        page: p,
        display_page: p,
        totalPages,
        pagination_source: pagination.source,
        pagination_viewport: pagination.viewport || null,
        text: text + commentText,
        highlights,
      };
    }
    case 'list_highlights': {
      const bookId = typeof args.book_id === 'string' ? Number(args.book_id) : args.book_id;
      if (!Number.isSafeInteger(bookId) || bookId < 1) return { error: 'Invalid book_id' };
      const db = getDb(true);
      try {
        if (!db.prepare('SELECT 1 FROM books WHERE id = ?').get(bookId)) return { error: 'Book not found' };
        return bookHighlights(db, bookId);
      } finally { db.close(); }
    }
    case 'add_comment': {
      if (args.kind === 'mark') return { error: 'Highlights are read-only' };
      const { book_id, content, from_who = 'ai', reply_to } = args;
      let { paragraph_idx, selected_text } = args;
      const db = getDb();
      let startIdx = null, endIdx = null, note;
      if (selected_text) {
        const m = matchQuote(db, book_id, paragraph_idx, selected_text);
        if (!m.ok) { db.close(); return { ok: false, error: m.reason, ...(m.paragraph ? { paragraph: m.paragraph.slice(0, 800) } : {}) }; }
        ({ paragraph_idx, text: selected_text, start: startIdx, end: endIdx, note } = m);
      }
      if (reply_to != null && db.prepare('SELECT 1 FROM book_highlights WHERE id = ?').get(reply_to)) {
        db.close(); return { error: 'Cannot reply to a highlight' };
      }
      const result = db.prepare(`INSERT INTO book_comments (id, book_id, paragraph_idx, sel_start_idx, sel_end_idx,
        selected_text, from_who, content, reply_to) VALUES (${nextAnnotationId},?,?,?,?,?,?,?,?)`)
        .run(book_id, paragraph_idx, startIdx, endIdx, selected_text || null, from_who, content, reply_to || null);
      db.close();
      return { ok: true, id: Number(result.lastInsertRowid), ...(note ? { note } : {}) };
    }
    case 'list_comments': {
      const { book_id } = args;
      const db = getDb(true);
      const comments = db.prepare('SELECT * FROM book_comments WHERE book_id = ? ORDER BY paragraph_idx, created_at').all(book_id);
      db.close();
      return comments;
    }
    case 'get_toc': {
      const { book_id } = args;
      const db = getDb(true);
      const pagination = resolvePagination(db, book_id);
      const paras = db.prepare('SELECT idx, substr(content, 1, 100) as content FROM book_paragraphs WHERE book_id = ? ORDER BY idx').all(book_id);
      const chapters = [];
      for (const p of paras) {
        if (CHAPTER_RE.test(p.content.trim())) {
          chapters.push({
            idx: p.idx,
            page: displayPageForParagraph(pagination, p.idx) || 1,
            title: p.content.trim().split('\n')[0].replace(/^#+\s*/, '').slice(0, 60),
          });
        }
      }
      db.close();
      return chapters;
    }
    case 'import_book': {
      const { title, content, format, data } = args;
      let paragraphs = [];
      let epubResult = null;
      if (format === 'epub' && data) { epubResult = parseEpub(data); paragraphs = epubResult.paragraphs; }
      else if (content) { paragraphs = smartSplit(content); }
      else return { error: 'content or epub data required' };
      if (!paragraphs.length) return { error: 'no paragraphs extracted' };
      const db = getDb();
      const r = db.prepare('INSERT INTO books (title, total_paragraphs) VALUES (?, ?)').run(title, paragraphs.length);
      const bookId = Number(r.lastInsertRowid);
      const ins = db.prepare('INSERT INTO book_paragraphs (book_id, idx, content) VALUES (?, ?, ?)');
      db.transaction(() => { for (let i = 0; i < paragraphs.length; i++) ins.run(bookId, i, paragraphs[i]); })();
      db.close();
      if (epubResult) {
        const imgDir = getImageDir(bookId);
        const images = extractImages(epubResult.zip, epubResult.epubImageMap, paragraphs);
        for (const [fname, d] of images) fs.writeFileSync(path.join(imgDir, fname), d);
        const cover = extractCover(epubResult.zip, epubResult.epubCoverFile);
        if (cover) {
          fs.writeFileSync(path.join(imgDir, cover.name), cover.data);
          const db2 = getDb();
          db2.prepare('UPDATE books SET cover_image = ? WHERE id = ?').run(cover.name, bookId);
          db2.close();
        }
      }
      return { ok: true, book_id: bookId, paragraphs: paragraphs.length };
    }
    case 'delete_comment': {
      const db = getDb();
      db.prepare('DELETE FROM book_comments WHERE id = ?').run(args.comment_id);
      db.close();
      return { ok: true };
    }
    case 'update_comment': {
      const id = Number(args.comment_id);
      const content = String(args.content || '').trim();
      if (!Number.isInteger(id)) return { error: 'comment_id must be an integer' };
      if (!content) return { error: 'content required' };
      const db = getDb();
      const cmt = db.prepare('SELECT id FROM book_comments WHERE id = ?').get(id);
      if (!cmt) { db.close(); return { error: 'Comment not found' }; }
      db.prepare("UPDATE book_comments SET content = ?, updated_at = datetime('now') WHERE id = ?").run(content, id);
      db.close();
      return { ok: true, id };
    }
    case 'update_progress': {
      const pageArg = requestedPage(args, { required: true });
      if (pageArg.error) return { error: pageArg.error };
      const db = getDb();
      const book = db.prepare('SELECT id FROM books WHERE id = ?').get(args.book_id);
      if (!book) { db.close(); return { error: 'Book not found' }; }
      const pagination = resolvePagination(db, args.book_id);
      const displayPage = Math.max(1, Math.min(pageArg.page, pagination.totalPages));
      const position = positionForDisplayPage(pagination, displayPage);
      if (!position) { db.close(); return { error: 'Book has no readable paragraphs' }; }
      db.prepare("INSERT INTO book_progress (book_id, page, paragraph_offset, updated_at) VALUES (?, ?, ?, datetime('now')) ON CONFLICT(book_id) DO UPDATE SET page = excluded.page, paragraph_offset = excluded.paragraph_offset, updated_at = datetime('now')").run(args.book_id, position.paragraph_idx, position.offset);
      db.close();
      return {
        ok: true,
        page: displayPage,
        display_page: displayPage,
        paragraph_idx: position.paragraph_idx,
        paragraph_offset: position.offset,
        pagination_source: pagination.source,
      };
    }
    case 'get_reading_stats': {
      const today = String(args.today || '');
      if (!isValidDate(today)) return { error: 'today must use a valid YYYY-MM-DD date' };
      const bookId = args.book_id == null ? null : Number(args.book_id);
      if (bookId != null && !Number.isInteger(bookId)) return { error: 'book_id must be an integer' };
      const db = getDb(true);
      try {
        const { currentStreak, longestStreak, readingDays, ...stats } = readingStats(db,
          { today, reader: args.reader, bookId, details: false });
        return { ...stats, current_streak: currentStreak, longest_streak: longestStreak, reading_days: readingDays };
      } catch (e) {
        if (e.status === 400) return { error: e.message };
        throw e;
      } finally { db.close(); }
    }
    case 'add_reading_note': {
      const content = String(args.content || '').trim();
      const bookId = args.book_id == null ? null : Number(args.book_id);
      const readingDate = args.reading_date == null || args.reading_date === '' ? null : String(args.reading_date);
      const replyTo = args.reply_to == null || args.reply_to === '' ? null : Number(args.reply_to);
      if (!content) return { error: 'content required' };
      if (readingDate && !isValidDate(readingDate)) return { error: 'reading_date must use a valid YYYY-MM-DD date' };
      if (bookId != null && !Number.isInteger(bookId)) return { error: 'book_id must be an integer' };
      if (replyTo != null && !Number.isInteger(replyTo)) return { error: 'reply_to must be an integer' };
      const db = getDb();
      let bookTitle = null;
      if (bookId != null) {
        const live = db.prepare('SELECT title FROM books WHERE id = ?').get(bookId);
        const finished = db.prepare('SELECT book_title AS title FROM reading_finished WHERE book_id = ?').get(bookId);
        const timed = db.prepare('SELECT book_title AS title FROM reading_daily WHERE book_id = ? AND book_title IS NOT NULL LIMIT 1').get(bookId);
        bookTitle = live?.title || finished?.title || timed?.title || null;
        if (!bookTitle) { db.close(); return { error: 'Book not found' }; }
      }
      if (replyTo != null) {
        const parent = db.prepare('SELECT id, book_id FROM reading_record_notes WHERE id = ?').get(replyTo);
        if (!parent) { db.close(); return { error: 'reply target not found' }; }
        if (parent.book_id !== bookId) { db.close(); return { error: 'reply target belongs to another book' }; }
      }
      const result = db.prepare('INSERT INTO reading_record_notes (book_id, book_title, reading_date, from_who, content, reply_to) VALUES (?, ?, ?, ?, ?, ?)').run(bookId, bookTitle, readingDate, String(args.from_who || '汐'), content, replyTo);
      db.close();
      return { ok: true, id: Number(result.lastInsertRowid) };
    }
    case 'update_reading_note': {
      const id = Number(args.id);
      const content = String(args.content || '').trim();
      if (!Number.isInteger(id)) return { error: 'id must be an integer' };
      if (!content) return { error: 'content required' };
      const db = getDb();
      const note = db.prepare('SELECT id FROM reading_record_notes WHERE id = ?').get(id);
      if (!note) { db.close(); return { error: 'Note not found' }; }
      db.prepare("UPDATE reading_record_notes SET content = ?, updated_at = datetime('now') WHERE id = ?").run(content, id);
      db.close();
      return { ok: true, id };
    }
    case 'delete_reading_note': {
      const id = Number(args.id);
      if (!Number.isInteger(id)) return { error: 'id must be an integer' };
      const db = getDb();
      const note = db.prepare('SELECT id, content, from_who FROM reading_record_notes WHERE id = ?').get(id);
      if (!note) { db.close(); return { error: 'Note not found' }; }
      const detached = db.prepare('UPDATE reading_record_notes SET reply_to = NULL WHERE reply_to = ?').run(id).changes;
      db.prepare('DELETE FROM reading_record_notes WHERE id = ?').run(id);
      db.close();
      return { ok: true, deleted: id, detachedReplies: detached };
    }
    case 'mark_book_finished': {
      const id = Number(args.book_id);
      if (!Number.isInteger(id)) return { error: 'book_id must be an integer' };
      const today = new Date();
      const localToday = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
      const finishedDate = String(args.finished_date || localToday);
      if (!isValidDate(finishedDate)) return { error: 'finished_date must use a valid YYYY-MM-DD date' };
      const db = getDb();
      const book = db.prepare('SELECT title FROM books WHERE id = ?').get(id);
      const archived = db.prepare('SELECT book_title AS title FROM reading_finished WHERE book_id = ?').get(id);
      const title = book?.title || archived?.title;
      if (!title) { db.close(); return { error: 'Book not found' }; }
      db.prepare(`INSERT INTO book_progress (book_id, finished_at) VALUES (?, ?)
        ON CONFLICT(book_id) DO UPDATE SET finished_at = COALESCE(book_progress.finished_at, excluded.finished_at)`).run(id, finishedDate);
      db.prepare(`INSERT INTO reading_finished (book_id, book_title, finished_at) VALUES (?, ?, ?)
        ON CONFLICT(book_id) DO UPDATE SET finished_at = MIN(reading_finished.finished_at, excluded.finished_at)`).run(id, title, finishedDate);
      const finishedAt = db.prepare('SELECT finished_at FROM reading_finished WHERE book_id = ?').get(id)?.finished_at;
      db.close();
      return { ok: true, book_id: id, title, finished_at: finishedAt };
    }
    default:
      return { error: `Unknown tool: ${name}` };
  }
}
