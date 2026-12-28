import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { getDb, initDb } from '../lib/db.mjs';
import { handleTool } from '../lib/mcp-tools.mjs';
import { handleRequest } from '../lib/routes.mjs';
import { placeRibbons } from '../web/shelfRibbons.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coread-shelf-'));
process.env.ROOM_LOCK_PATH = path.join(dir, 'door.json');
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));

async function shelf() {
  const req = Object.assign(Readable.from([]), { url: '/v1/books', method: 'GET', headers: { host: 'localhost' } });
  let body;
  assert.ok(await handleRequest(req, { setHeader() {}, writeHead() {}, end(data) { body = JSON.parse(data); } }));
  return body.books;
}

test('the shelf reports the last page each AI opened, on a library upgraded from before positions were logged', async () => {
  const file = path.join(dir, 'old.db');
  initDb(file);
  let db = getDb();
  db.exec('ALTER TABLE reading_log DROP COLUMN paragraph_idx; ALTER TABLE reading_log DROP COLUMN paragraph_offset');
  db.exec("INSERT INTO books(id, title, total_paragraphs) VALUES (1, 'book', 60), (2, 'other', 60)");
  const add = db.prepare('INSERT INTO book_paragraphs(book_id, idx, content) VALUES (?, ?, ?)');
  for (const id of [1, 2]) for (let i = 0; i < 60; i++) add.run(id, i, '书'.repeat(200));
  db.exec("INSERT INTO reading_log(reader, session_id, book_id, reading_date) VALUES ('甲', 's', 2, '2026-12-01')");
  db.close();
  initDb(file);
  for (const [reader, page] of [['甲', 2], ['乙', 4], ['甲', 3]]) await handleTool('read_book', { book_id: 1, page, reader });
  const books = await shelf();
  const at = id => books.find(b => b.id === id);
  assert.deepEqual(at(1).ai_positions, [{ reader: '甲', page: 3 }, { reader: '乙', page: 4 }]);
  assert.deepEqual(at(2).ai_positions, []);
  assert.equal(at(1).last_opened_at, null);
  assert.equal(at(1).current_display_page, null);
});

test('ribbon labels never share a row or sit under another ribbon', () => {
  const put = ats => placeRibbons(ats.map((at, i) => ({ name: `r${i}`, at })));
  assert.deepEqual(put([5, 80]).map(p => p.lane), [0, 0]);
  assert.deepEqual(new Set(put([5, 6, 7]).map(p => p.lane)), new Set([0, 1, 2]));
  assert.equal(put([5, 6]).find(p => p.at === 5).lane, 1);
  assert.equal(put([95, 90]).find(p => p.at === 95).lane, 1);
  assert.equal(new Set(put([1, 1, 1, 1]).map(p => p.lane)).size, 4);
});

test('one AI logged under two spellings shows once, at its latest page', () => {
  assert.deepEqual(placeRibbons([{ name: 'A', at: 40 }, { name: 'A', at: 3 }]), [{ name: 'A', at: 40, lane: 0 }]);
});
