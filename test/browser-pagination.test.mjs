import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { initDb, getDb } from '../lib/db.mjs';
import { handleTool } from '../lib/mcp-tools.mjs';
import { handleRequest } from '../lib/routes.mjs';

function makeRequest(url, body) {
  const req = Readable.from([JSON.stringify(body)]);
  req.method = 'POST';
  req.url = url;
  req.headers = {};
  return req;
}

function makeResponse() {
  return {
    status: null,
    body: null,
    headers: {},
    setHeader(name, value) { this.headers[name] = value; },
    writeHead(status, headers = {}) { this.status = status; Object.assign(this.headers, headers); },
    end(body = '') { this.body = String(body); },
  };
}

test('MCP uses the browser page table and preserves paragraph offsets', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coread-pagination-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  initDb(path.join(dir, 'coread.db'));

  const db = getDb();
  const bookId = Number(db.prepare('INSERT INTO books (title, total_paragraphs) VALUES (?, ?)').run('分页测试', 4).lastInsertRowid);
  const insert = db.prepare('INSERT INTO book_paragraphs (book_id, idx, content) VALUES (?, ?, ?)');
  insert.run(bookId, 10, 'first');
  insert.run(bookId, 20, 'abcdefghij');
  insert.run(bookId, 30, 'third');
  insert.run(bookId, 40, 'last');
  db.close();

  const syncResponse = makeResponse();
  await handleRequest(makeRequest(`/v1/books/${bookId}/pagination`, {
    version: 1,
    source_paragraph_count: 4,
    paragraph_ids: [10, 20, 30, 40],
    breaks: [
      { paragraph_idx: 10, offset: 0 },
      { paragraph_idx: 20, offset: 3 },
      { paragraph_idx: 40, offset: 0 },
    ],
    viewport: { width: 360, height: 720, font_size: 16 },
  }), syncResponse);
  assert.equal(syncResponse.status, 200);
  assert.equal(JSON.parse(syncResponse.body).total_pages, 3);

  const updated = handleTool('update_progress', { book_id: bookId, page: 2 });
  assert.deepEqual(updated, {
    ok: true,
    page: 2,
    display_page: 2,
    paragraph_idx: 20,
    paragraph_offset: 3,
    pagination_source: 'browser',
  });

  const [listed] = handleTool('list_books', {});
  assert.equal(listed.current_page, 2);
  assert.equal(listed.current_paragraph_idx, 20);
  assert.equal(listed.current_paragraph_offset, 3);
  assert.equal(listed.total_pages, 3);
  assert.equal(listed.pagination_source, 'browser');

  const read = handleTool('read_book', { book_id: bookId, page: 2 });
  assert.equal(read.page, 2);
  assert.equal(read.totalPages, 3);
  assert.equal(read.pagination_source, 'browser');
  assert.match(read.text, /\[20:3-10\] defghij/);
  assert.match(read.text, /\[30:0-5\] third/);
  assert.doesNotMatch(read.text, /abcdefghij/);

  const verify = getDb(true);
  assert.deepEqual(
    verify.prepare('SELECT page, paragraph_offset FROM book_progress WHERE book_id = ?').get(bookId),
    { page: 20, paragraph_offset: 3 },
  );
  verify.close();
});

test('read_book / update_progress accept display_page (the name the API reports) and reject unknown page keys', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coread-pagination-alias-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  initDb(path.join(dir, 'coread.db'));

  const db = getDb();
  const bookId = Number(db.prepare('INSERT INTO books (title, total_paragraphs) VALUES (?, ?)').run('别名测试', 4).lastInsertRowid);
  const insert = db.prepare('INSERT INTO book_paragraphs (book_id, idx, content) VALUES (?, ?, ?)');
  insert.run(bookId, 10, 'first');
  insert.run(bookId, 20, 'abcdefghij');
  insert.run(bookId, 30, 'third');
  insert.run(bookId, 40, 'last');
  db.close();

  const syncResponse = makeResponse();
  await handleRequest(makeRequest(`/v1/books/${bookId}/pagination`, {
    version: 1,
    source_paragraph_count: 4,
    paragraph_ids: [10, 20, 30, 40],
    breaks: [
      { paragraph_idx: 10, offset: 0 },
      { paragraph_idx: 20, offset: 3 },
      { paragraph_idx: 40, offset: 0 },
    ],
    viewport: { width: 360, height: 720, font_size: 16 },
  }), syncResponse);
  assert.equal(syncResponse.status, 200);

  // list_books/progress report "display_page"; passing that name back must turn the page, not land on page 1.
  const read = handleTool('read_book', { book_id: bookId, display_page: 2 });
  assert.equal(read.page, 2);
  assert.equal(read.display_page, 2);
  assert.match(read.text, /\[20:3-10\] defghij/);
  assert.equal(read.error, undefined);

  // 同一个错名字（把 display_page 写成别的）必须报错，不能静默回到第 1 页
  const stray = handleTool('read_book', { book_id: bookId, displayPage: 2 });
  assert.match(stray.error, /Unknown page parameter "displayPage"/);
  assert.equal(stray.text, undefined);

  const bad = handleTool('read_book', { book_id: bookId, page: 'abc' });
  assert.match(bad.error, /page must be a number/);

  const updated = handleTool('update_progress', { book_id: bookId, display_page: 2 });
  assert.equal(updated.ok, true);
  assert.equal(updated.page, 2);
  assert.equal(updated.paragraph_idx, 20);
  assert.equal(updated.paragraph_offset, 3);

  const missing = handleTool('update_progress', { book_id: bookId });
  assert.match(missing.error, /page is required/);

  // 不给页码仍是第 1 页（原有默认行为）
  const first = handleTool('read_book', { book_id: bookId });
  assert.equal(first.page, 1);
  assert.match(first.text, /\[10:0-5\] first/);
});
