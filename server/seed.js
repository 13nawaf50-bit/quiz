'use strict';
// تحميل بنك الأسئلة الافتراضي من مجلد server/seed إلى قاعدة البيانات.
//   node server/seed.js --merge   يضيف التصنيفات والأسئلة الناقصة دون المساس بما عدّلته
const fs = require('node:fs');
const path = require('node:path');

const DIR = path.join(__dirname, 'seed');

function loadSeed() {
  const files = fs.readdirSync(DIR).filter((f) => f.endsWith('.js')).sort();
  const cats = [];
  for (const f of files) cats.push(...require(path.join(DIR, f)));
  return cats;
}

function seed(db, { merge = false } = {}) {
  const count = db.get('SELECT COUNT(*) AS c FROM categories').c;
  if (count > 0 && !merge) return { added: 0, skipped: true };
  const cats = loadSeed();
  let addedQ = 0;
  let addedC = 0;
  db.tx(() => {
    for (const c of cats) {
      let row = db.get('SELECT id FROM categories WHERE name=?', c.name);
      if (!row) {
        const r = db.run('INSERT INTO categories(name,icon) VALUES(?,?)', c.name, c.icon || '');
        row = { id: Number(r.lastInsertRowid) };
        addedC++;
      }
      for (const [points, text, answer] of c.q) {
        const dup = db.get('SELECT id FROM questions WHERE category_id=? AND text=?', row.id, text);
        if (dup) continue;
        db.run('INSERT INTO questions(category_id,points,text,answer,created_at) VALUES(?,?,?,?,?)', row.id, points, text, answer, Date.now());
        addedQ++;
      }
    }
  });
  return { added: addedQ, categories: addedC, skipped: false };
}

module.exports = { seed, loadSeed };

if (require.main === module) {
  const { openDb } = require('./db');
  const file = path.join(process.env.DATA_DIR || path.join(__dirname, '..', 'data'), 'quiz.db');
  const db = openDb(file);
  const merge = process.argv.includes('--merge');
  console.log(seed(db, { merge }));
  db.close();
}
