'use strict'

const { randomUUID } = require('node:crypto')

const none = { history:false, evidence:false, command:false, research:false, decide:false, review:false, write:false }
const profiles = Object.freeze({
  commander: Object.freeze(Object.fromEntries(Object.keys(none).map(key => [key, true]))),
  advisor: Object.freeze({ ...none, history:true, evidence:true, research:true, review:true }),
  executor: Object.freeze({ ...none, research:true, review:true, write:true }),
  observer: Object.freeze(none)
})
const profileNames = { commander:'指挥官', advisor:'参谋', executor:'执行成员', observer:'观察员' }
const rights = { history:'全组历史', evidence:'执行证据', command:'全组调度', research:'直属研究与调度', decide:'决定与回应', review:'提出意见', write:'工程写入' }

function policy(row, ownerSid) {
  const profile = row.profile ?? (row.sid === ownerSid ? 'commander' : 'executor')
  const overrides = row.overrides ? JSON.parse(row.overrides) : {}
  return { profile, overrides, permissions:{ ...profiles[profile], ...overrides } }
}

function describe(member) {
  const enabled = Object.keys(rights).filter(k => member.permissions[k]).map(k => rights[k])
  return `模板 ${profileNames[member.profile]}，${enabled.join('、') || '仅查看看板'}${member.permissions.write ? '' : '，工程只读'}`
}

function configure(sql, group, actor, p) {
  if (actor && actor !== group.ownerSid) throw Error('只有负责人能配置本组其他成员的权限和授权')
  if (p.op === 'revoke') {
    const changed = sql('DELETE FROM grants WHERE groupId=? AND id=?').run(group.id,p.id).changes
    if (!changed) throw Error('授权不存在或已撤销')
    return true
  }
  if (actor === p.sid) throw Error('不能为自己配置权限或授权，请由用户在话题组中操作')
  const target = sql('SELECT * FROM members WHERE groupId=? AND sid=?').get(group.id,p.sid)
  if (!target) throw Error('成员不在本话题组')
  if (p.op === 'permissions') {
    const {profile,overrides = {}} = p
    if (typeof profile !== 'string' || !Object.hasOwn(profiles,profile)) throw Error('请选择有效的权限模板')
    if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) throw Error('权限覆盖必须是布尔值对象')
    for (const [key,value] of Object.entries(overrides)) {
      if (!Object.hasOwn(rights,key) || typeof value !== 'boolean') throw Error('无效的权限覆盖项')
    }
    const value = JSON.stringify(overrides)
    if (target.profile === profile && target.overrides === value) return false
    sql('UPDATE members SET profile=?,overrides=? WHERE sid=?').run(profile,value,p.sid)
    return true
  }
  if (p.sid === p.targetSid || !sql('SELECT 1 FROM members WHERE groupId=? AND sid=?').get(group.id,p.targetSid))
    throw Error('请选择本组另一位被指挥成员')
  if (!Number.isInteger(p.minutes) || p.minutes < 1 || p.minutes > 1440 || typeof p.once !== 'boolean')
    throw Error('请指定单次或限时授权，有效期为 1 至 1440 分钟')
  const now = Date.now()
  sql('DELETE FROM grants WHERE groupId=? AND (expiresAt<=? OR (sid=? AND targetSid=?))').run(group.id,now,p.sid,p.targetSid)
  sql('INSERT INTO grants(id,groupId,sid,targetSid,expiresAt,once) VALUES(?,?,?,?,?,?)')
    .run(randomUUID(),group.id,p.sid,p.targetSid,now+p.minutes*60000,Number(p.once))
  return true
}

function grants(sql,groupId) {
  return sql('SELECT id,sid,targetSid,expiresAt,once FROM grants WHERE groupId=? AND expiresAt>? ORDER BY expiresAt')
    .all(groupId,Date.now()).map(row => ({ ...row, once:!!row.once }))
}

// The private worker supplies only the address extracted from the current
// human instruction. Re-check uniqueness even when the tool used a UUID.
function requested(sql, target, address) {
  if (!address) return false
  if (address.sid !== undefined) return address.sid === target.sid
  return address.role === target.role && sql('SELECT count(*) AS n FROM members WHERE groupId=? AND role=?')
    .get(target.groupId,target.role).n === 1
}

function resolveTarget(sql,group,actor,p,consume = false,requestedMember) {
  const {id,ownerSid} = group
  const caller = sql('SELECT * FROM members WHERE groupId=? AND sid=?').get(id,actor)
  if (!caller) throw Error('不在本话题组')
  const {permissions} = policy(caller,ownerSid)
  let target
  if (p.role !== undefined) {
    if (p.sid !== undefined || typeof p.role !== 'string' || !p.role.trim()) throw Error('请指定一个有效岗位或成员 ID')
    const matches = sql('SELECT * FROM members WHERE groupId=? AND role=? LIMIT 2').all(id,p.role.trim())
    if (matches.length > 1) throw Error('本组有同名岗位，请从成员列表选择完整 topicTarget')
    target = matches[0]
  } else target = sql('SELECT * FROM members WHERE groupId=? AND sid=?').get(id,p.sid)
  if (!target || target.sid === actor) throw Error('请选择本组的另一位成员')
  const writable = policy(target,ownerSid).permissions.write
  const direct = permissions.research && target.parentSid === actor && (permissions.write || !writable)
  if (p.intent === 'notice') {
    if (target.sid !== ownerSid || !permissions.review) throw Error('仅允许有审查意见权限的成员告知本组负责人')
  } else if (p.intent === 'history' || p.intent === 'evidence') {
    if (!permissions[p.intent]) throw Error(`没有${rights[p.intent]}权限`)
  } else if (['send','steer','dispatch'].includes(p.intent)) {
    if (!writable && p.intent === 'dispatch') throw Error('工程只读成员不能接收直派子代理')
    if (!permissions.command && !direct) {
      const grant = sql('SELECT id,once FROM grants WHERE groupId=? AND sid=? AND targetSid=? AND expiresAt>?')
        .get(id,actor,target.sid,Date.now())
      if (!grant && (p.intent === 'dispatch' || !requested(sql,target,requestedMember)))
        throw Error('无权调度该岗位。send 或 steer 需要本轮用户明确点名联系，其他调度请负责人或用户授予定向指挥权')
      if (consume && grant?.once) {
        sql('DELETE FROM grants WHERE id=?').run(grant.id)
        sql('UPDATE groups SET version=version+1,roster=version+1 WHERE id=?').run(id)
        return { consumed:true }
      }
    }
  } else throw Error('未知的组内操作')
  return { groupId:id, sessionId:target.sid, canRead:permissions.history }
}

module.exports = { profiles, policy, configure, grants, describe, resolveTarget }
