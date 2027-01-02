'use strict'
const fs = require('node:fs')
const path = require('node:path')
const { DatabaseSync } = require('node:sqlite')

// An already-running daemon has the original timers in memory. Never open a
// second scheduler, migrate its database, or write around it from the desktop.
module.exports = function readSchedules(dataDir,action) {
  const file = path.join(dataDir,'schedules.sqlite')
  const result = { readOnly:true, paused:false, history:[], tasks:[] }
  if (!fs.existsSync(file)) return result
  const db = new DatabaseSync(file,{readOnly:true})
  try {
    if (action === 'upcoming') return {readOnly:true,tasks:db.prepare('SELECT sid,due FROM schedules WHERE error IS NULL').all()}
    result.tasks = db.prepare('SELECT id,sid,message,due,everySeconds,error FROM schedules ORDER BY due').all()
      .map(row=>({...row,paused:!!row.error,sending:false}))
    return result
  } finally { db.close() }
}
