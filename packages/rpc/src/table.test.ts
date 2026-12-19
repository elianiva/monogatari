import { Schema } from 'effect'
import { expect, test } from 'vitest'
import { identityOf, TableIntent, TableView } from './table.ts'
import { Viewer } from './viewer.ts'
import { ClientMessage, ServerMessage } from './table.ts'

test('TableIntent decodes a tagged intent', () => {
  expect(Schema.decodeSync(TableIntent)({ _tag: 'story.place', chunk: 2 })).toEqual({
    _tag: 'story.place',
    chunk: 2,
  })
  expect(Schema.decodeSync(TableIntent)({ _tag: 'read.furi', furi: 'above' })).toEqual({
    _tag: 'read.furi',
    furi: 'above',
  })
  const bad: unknown = { _tag: 'story.nope' }
  expect(Schema.decodeUnknownResult(TableIntent)(bad)._tag).toBe('Failure')
})

test('a signed-in student is u<id>, the admin and a visitor are a', () => {
  expect(identityOf({ userId: 7, admin: false, name: 'Budi', level: 'Mid N4' })).toEqual({
    token: 'u7',
    name: 'Budi',
    admin: false,
    userId: 7,
    level: 'Mid N4',
  })
  expect(identityOf({ userId: null, admin: true, name: 'Root', level: 'N1' })).toEqual({
    token: 'a',
    name: 'Admin',
    admin: true,
    userId: null,
    level: '',
  })
  expect(
    Schema.decodeSync(Viewer)({ userId: null, admin: false, name: '', level: '' }).userId,
  ).toBeNull()
})

test('TableView decodes an empty lobby view', () => {
  const view = Schema.decodeSync(TableView)({
    viewer: { name: 'A', admin: false, level: 'Low N5' },
    activity: 'idle',
    idle: true,
    present: [],
    story: {
      phase: 'lobby',
      mode: 'story',
      error: '',
      solo: false,
      readCheck: 'off',
      point: null,
      seats: [],
      seated: false,
      host: false,
      moderator: false,
      hostName: '',
      joinError: '',
      level: 1,
      tab: 'N5',
      briefStep: 0,
      pickerOpen: false,
      gamesThisHour: 0,
      title: { text: '', segs: [] },
      progress: 0,
      lines: [],
      vocab: [],
      scores: [],
      log: [],
    },
    read: {
      phase: 'lobby',
      error: '',
      seats: [],
      seated: false,
      host: false,
      moderator: false,
      hostName: '',
      current: 0,
      reader: '',
      myTurn: false,
      sentences: [],
      furi: 'all',
      grammar: true,
      en: false,
      myLevel: 'N5',
      lookedUp: [],
      grammarAll: [],
      recap: [],
    },
    switches: { furiHidden: false, open: { log: false, en: false, tr: false, pick: false } },
  })
  expect(view.activity).toBe('idle')
})

test('the socket messages round-trip as tagged JSON', () => {
  const sent = Schema.encodeSync(ServerMessage)({ _tag: 'Notice', message: 'x' })
  expect(sent).toEqual({ _tag: 'Notice', message: 'x' })
  const incoming = Schema.decodeSync(ClientMessage)({
    _tag: 'Intent',
    intent: { _tag: 'story.ready' },
  })
  expect(incoming.intent._tag).toBe('story.ready')
})
