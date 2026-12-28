/**
 * A channel the account has left is not fetched on connect. A public one still
 * answers anyone, so each restart used to bring in what was posted there since.
 *
 *   pnpm test:telegram-left
 *
 * The database cases need TEST_DATABASE_URL, a role that may CREATE DATABASE;
 * skipped without it.
 */
import { after, before, beforeEach, test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import postgres from 'postgres'
import { chatRow } from '../../telegram-bridge/src/sync/convert.ts'
import { SyncStore } from '../../telegram-bridge/src/sync/store.ts'
import { connect, ensureBridgeSchema, migrate } from '../../telegram-bridge/src/db.ts'

const url = process.env.TEST_DATABASE_URL
const options = { skip: url ? false : 'TEST_DATABASE_URL is not set' }

// teleproto is the bridge's dependency, not the web app's.
const { Api, helpers } = createRequire(new URL('../../telegram-bridge/package.json', import.meta.url))('teleproto')
const long = value => helpers.returnBigInt(String(value))
const CHAT = '-1000000000007'

const channel = (fields = {}) => new Api.Channel({
  id: long(7), title: 'c', username: 'c', accessHash: long(9), photo: new Api.ChatPhotoEmpty(), date: 1_798_000_000, megagroup: true, ...fields,
})
const forbidden = () => new Api.ChannelForbidden({ id: long(7), accessHash: long(9), title: 'c', megagroup: true })

test('membership is what the entity says, and unknown when it does not', () => {
  assert.equal(chatRow(channel()).is_member, true)
  assert.equal(chatRow(channel({ left: true })).is_member, false)
  assert.equal(chatRow(forbidden()).is_member, false)
  assert.equal(chatRow(channel({ min: true })).is_member, null)
  assert.equal(chatRow(channel({ min: true, left: true })).is_member, null)
  assert.equal(chatRow(new Api.User({ id: long(1), firstName: 'u' })).is_member, null)
})

const name = `telegram_left_${randomUUID().slice(0, 8)}`
let admin, sql, store, id

before(async () => {
  if (!url) return
  admin = postgres(url, { max: 1, onnotice: () => {} })
  await admin`CREATE DATABASE ${admin(name)}`
  const target = new URL(url)
  target.pathname = `/${name}`
  sql = connect(target.href)
  await ensureBridgeSchema(sql)
  await migrate(sql)
})

after(async () => {
  await sql?.end({ timeout: 5 })
  if (admin) {
    await admin`DROP DATABASE IF EXISTS ${admin(name)} WITH (FORCE)`
    await admin.end({ timeout: 5 })
  }
})

beforeEach(async () => {
  if (!url) return
  id = randomUUID()
  await sql`INSERT INTO sessions ${sql({ id, name: id, api_key_hash: id })}`
  store = new SyncStore(sql, id)
})

const see = (...entities) => store.upsertChats(entities.map(chatRow))
const onConnect = async () => (await store.channelsForCatchUp()).map(row => row.chat_id)
const gap = async () => (await sql`SELECT gap_since FROM chats WHERE session_id = ${id}`)[0].gap_since

test('a left channel is not caught up on connect; an update for it still is', options, async () => {
  await see(channel())
  await store.setChannelPts(CHAT, 10, true)
  assert.deepEqual(await onConnect(), [CHAT])

  await store.refreshKnownChats([chatRow(channel({ left: true }))])
  assert.deepEqual(await onConnect(), [])
  assert.equal((await store.channelForCatchUp(CHAT)).chat_id, CHAT)
})

test('one the account was removed from is not caught up either', options, async () => {
  await see(channel())
  await store.setChannelPts(CHAT, 10, true)
  await see(forbidden())
  assert.deepEqual(await onConnect(), [])
})

test('an entity that does not say changes nothing, alone or in one batch', options, async () => {
  await see(channel({ left: true }))
  await store.setChannelPts(CHAT, 10, true)
  await see(channel({ min: true }))
  assert.deepEqual(await onConnect(), [])
  await see(channel({ left: true }), channel({ min: true }))
  assert.deepEqual(await onConnect(), [])
})

test('a chat from before the column is still caught up', options, async () => {
  await see(channel({ min: true }))
  await sql`UPDATE chats SET access_hash = 9, channel_pts = 10 WHERE session_id = ${id}`
  assert.deepEqual(await onConnect(), [CHAT])
})

test('joining again follows it again, and records the time away as a gap', options, async () => {
  await see(channel())
  await store.setChannelPts(CHAT, 10, true)
  await see(channel())
  assert.equal(await gap(), null)
  await see(channel({ left: true }))
  assert.equal(await gap(), null)
  await see(channel())
  assert.deepEqual(await onConnect(), [CHAT])
  assert.notEqual(await gap(), null)
})
