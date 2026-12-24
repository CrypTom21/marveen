// KANBANWAITREASON1224 (card 4d1e768e, PR #3016 review): an AGENT moving a card into waiting says what it waits for.
// Default `warn`: the move goes through, the answer carries `warning: "no_waiting_reason"` and a system comment lands
// on the card. KANBAN_WAITING_REASON_MODE=block: 409, card unchanged. A human or owner move is exempt in both modes.
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { Readable } from 'node:stream'
import { initDatabase, getDb, WAITING_REASON_WINDOW_SEC } from '../db.js'
import { tryHandleKanban, KANBAN_WAITING_REASON_WINDOW_SEC, kanbanWaitingReasonMode, kanbanMoveInstructions } from '../web/routes/kanban.js'
import { MAIN_AGENT_ID } from '../config.js'
import { getSettingDefinition } from '../config-registry.js'
import type { RouteContext } from '../web/routes/types.js'

// The mode key as the settings layer would resolve it; every other key goes to the real store.
const modes = vi.hoisted(() => ({ values: {} as Record<string, string> }))
vi.mock('../settings-store.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../settings-store.js')>()
  return {
    ...real,
    getEffectiveSettingValue: (key: string) =>
      key in modes.values ? modes.values[key] : real.getEffectiveSettingValue(key),
  }
})

function fakeCtx(path: string, method: string, body?: unknown) {
  const out: { status: number; body: any } = { status: 0, body: null }
  const res: any = {
    writeHead(status: number) { out.status = status; return res },
    end(chunk?: string) { if (chunk) { try { out.body = JSON.parse(chunk) } catch { out.body = chunk } } },
  }
  const payload = body === undefined ? '' : JSON.stringify(body)
  const req: any = Readable.from(payload ? [Buffer.from(payload)] : [])
  req.headers = {}
  const url = new URL(`http://localhost:3420${path}`)
  return { ctx: { req, res, path: url.pathname, method, url } as RouteContext, out }
}

async function call(path: string, method: string, body?: unknown) {
  const { ctx, out } = fakeCtx(path, method, body)
  expect(await tryHandleKanban(ctx)).toBe(true)
  return out
}

const CARD = 'WAIT0001'
const AGENT = MAIN_AGENT_ID
const HUMAN = 'tom'   // a name that is no agent: the same isAgentActor test as the done-evidence rule
const readCard = (id = CARD): any => getDb().prepare('SELECT * FROM kanban_cards WHERE id = ?').get(id)
const systemComments = (id = CARD): number =>
  (getDb().prepare("SELECT COUNT(*) AS n FROM kanban_comments WHERE card_id = ? AND author = 'system'").get(id) as { n: number }).n

function seed(id = CARD, status = 'in_progress', extra: Record<string, unknown> = {}) {
  const now = Math.floor(Date.now() / 1000)
  getDb().prepare(
    'INSERT INTO kanban_cards (id, title, status, assignee, priority, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(id, 'Card ' + id, status, AGENT, 'normal', 0, now - 7200, now - 7200)
  for (const [k, v] of Object.entries(extra)) getDb().prepare(`UPDATE kanban_cards SET ${k} = ? WHERE id = ?`).run(v, id)
}
function comment(author: string, ageSec = 0, id = CARD, automated = 0) {
  const t = Math.floor(Date.now() / 1000) - ageSec
  getDb().prepare('INSERT INTO kanban_comments (card_id, author, content, created_at, automated) VALUES (?, ?, ?, ?, ?)')
    .run(id, author, 'Tom döntésére vár: melyik csomag?', t, automated)
}
function event(id: string, to: string, ageSec: number) {
  const t = Math.floor(Date.now() / 1000) - ageSec
  getDb().prepare('INSERT INTO kanban_card_events (card_id, from_status, to_status, actor, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(id, 'in_progress', to, AGENT, t)
}

beforeEach(() => {
  modes.values = { KANBAN_WAITING_REASON_MODE: String(getSettingDefinition('KANBAN_WAITING_REASON_MODE')!.default) }
  initDatabase(':memory:')
  seed()
})

describe('mode switch', () => {
  it('W1 the registry default is warn, only warn|block are accepted, block -> warn loosens', () => {
    const d = getSettingDefinition('KANBAN_WAITING_REASON_MODE')!
    expect(d.default).toBe('warn')
    expect(d.valueSet).toEqual(['warn', 'block'])
    expect(d.loosens!('block', 'warn')).toBe(true)
    expect(d.loosens!('warn', 'block')).toBe(false)
  })
  it('W2 the move gate and the audit use the same window', () => {
    expect(KANBAN_WAITING_REASON_WINDOW_SEC).toBe(WAITING_REASON_WINDOW_SEC)
  })
  it('W3 warn by default, block read from the settings layer, anything else reads as warn', () => {
    expect(kanbanWaitingReasonMode()).toBe('warn')
    modes.values.KANBAN_WAITING_REASON_MODE = 'block'
    expect(kanbanWaitingReasonMode()).toBe('block')
    modes.values.KANBAN_WAITING_REASON_MODE = 'blokk'
    expect(kanbanWaitingReasonMode()).toBe('warn')
  })
})

describe('agent move to waiting (POST /move)', () => {
  it('W4 warn: no reason and no comment -> moved, warning, one system comment', async () => {
    const out = await call(`/api/kanban/${CARD}/move`, 'POST', { status: 'waiting', actor: AGENT })
    expect(out.status).toBe(200)
    expect(out.body.ok).toBe(true)
    expect(out.body.warning).toBe('no_waiting_reason')
    expect(readCard().status).toBe('waiting')
    expect(systemComments()).toBe(1)
  })
  it('W5 block: 409 waiting_reason_required, card unchanged, no comment', async () => {
    modes.values.KANBAN_WAITING_REASON_MODE = 'block'
    const out = await call(`/api/kanban/${CARD}/move`, 'POST', { status: 'waiting', actor: AGENT })
    expect(out.status).toBe(409)
    expect(out.body.error).toBe('waiting_reason_required')
    expect(readCard().status).toBe('in_progress')
    expect(systemComments()).toBe(0)
  })
  it('W6 block: a structured wait reason lets it through, no warning, the reason is stored', async () => {
    modes.values.KANBAN_WAITING_REASON_MODE = 'block'
    const out = await call(`/api/kanban/${CARD}/move`, 'POST', { status: 'waiting', actor: AGENT, wait: { kind: 'owner', note: 'csomagdöntés' } })
    expect(out.status).toBe(200)
    expect(out.body.warning).toBeUndefined()
    expect(readCard().status).toBe('waiting')
    expect(readCard().wait_kind).toBe('owner')
    expect(systemComments()).toBe(0)
  })
  it('W7 block: the recipe comment (5 min old) counts as the reason', async () => {
    modes.values.KANBAN_WAITING_REASON_MODE = 'block'
    comment(AGENT, 300)
    const out = await call(`/api/kanban/${CARD}/move`, 'POST', { status: 'waiting', actor: AGENT })
    expect(out.status).toBe(200)
    expect(out.body.warning).toBeUndefined()
  })
  it('W8 a comment older than the window does not count', async () => {
    comment(AGENT, WAITING_REASON_WINDOW_SEC + 120)
    const out = await call(`/api/kanban/${CARD}/move`, 'POST', { status: 'waiting', actor: AGENT })
    expect(out.body.warning).toBe('no_waiting_reason')
  })
  it('W9 a system or automated comment does not count', async () => {
    comment('system', 60)
    comment(AGENT, 60, CARD, 1)
    modes.values.KANBAN_WAITING_REASON_MODE = 'block'
    const out = await call(`/api/kanban/${CARD}/move`, 'POST', { status: 'waiting', actor: AGENT })
    expect(out.status).toBe(409)
  })
  it('W10 a wait reason already on the card counts', async () => {
    getDb().prepare("UPDATE kanban_cards SET wait_kind = 'external', wait_note = 'Burkus' WHERE id = ?").run(CARD)
    modes.values.KANBAN_WAITING_REASON_MODE = 'block'
    const out = await call(`/api/kanban/${CARD}/move`, 'POST', { status: 'waiting', actor: AGENT })
    expect(out.status).toBe(200)
    expect(out.body.warning).toBeUndefined()
  })
  it('W11 a move inside waiting (reorder) is no transition: no gate', async () => {
    getDb().prepare("UPDATE kanban_cards SET status = 'waiting' WHERE id = ?").run(CARD)
    modes.values.KANBAN_WAITING_REASON_MODE = 'block'
    const out = await call(`/api/kanban/${CARD}/move`, 'POST', { status: 'waiting', actor: AGENT, sort_order: 3 })
    expect(out.status).toBe(200)
    expect(systemComments()).toBe(0)
  })
  it('W12 expected_status not holding: the status conflict wins, not the gate', async () => {
    modes.values.KANBAN_WAITING_REASON_MODE = 'block'
    const out = await call(`/api/kanban/${CARD}/move`, 'POST', { status: 'waiting', actor: AGENT, expected_status: 'planned' })
    expect(out.status).toBe(409)
    expect(out.body.error).toBe('status_conflict')
  })
  it('W13 other target statuses are untouched by the gate (in_progress -> testing)', async () => {
    modes.values.KANBAN_WAITING_REASON_MODE = 'block'
    const out = await call(`/api/kanban/${CARD}/move`, 'POST', { status: 'testing', actor: AGENT })
    expect(out.status).toBe(200)
    expect(out.body.warning).toBeUndefined()
  })
})

describe('human or owner move is exempt (maintainer point 1)', () => {
  for (const mode of ['warn', 'block']) {
    it(`W14 ${mode}: a human actor moves to waiting with no reason: 200, no warning, no system comment`, async () => {
      modes.values.KANBAN_WAITING_REASON_MODE = mode
      const out = await call(`/api/kanban/${CARD}/move`, 'POST', { status: 'waiting', actor: HUMAN })
      expect(out.status).toBe(200)
      expect(out.body.warning).toBeUndefined()
      expect(readCard().status).toBe('waiting')
      expect(systemComments()).toBe(0)
    })
    it(`W15 ${mode}: a caller naming no actor (token, no agent) is exempt too`, async () => {
      modes.values.KANBAN_WAITING_REASON_MODE = mode
      const out = await call(`/api/kanban/${CARD}/move`, 'POST', { status: 'waiting' })
      expect(out.status).toBe(200)
      expect(out.body.warning).toBeUndefined()
      expect(systemComments()).toBe(0)
    })
    it(`W16 ${mode}: a human PUT to waiting is exempt`, async () => {
      modes.values.KANBAN_WAITING_REASON_MODE = mode
      const out = await call(`/api/kanban/${CARD}`, 'PUT', { status: 'waiting', actor: HUMAN })
      expect(out.status).toBe(200)
      expect(out.body.warning).toBeUndefined()
      expect(readCard().status).toBe('waiting')
      expect(systemComments()).toBe(0)
    })
  }
})

describe('agent PUT to waiting', () => {
  it('W17 warn: moved, warning, system comment', async () => {
    const out = await call(`/api/kanban/${CARD}`, 'PUT', { status: 'waiting', actor: AGENT })
    expect(out.status).toBe(200)
    expect(out.body.warning).toBe('no_waiting_reason')
    expect(readCard().status).toBe('waiting')
    expect(systemComments()).toBe(1)
  })
  it('W18 block: 409, card unchanged', async () => {
    modes.values.KANBAN_WAITING_REASON_MODE = 'block'
    const out = await call(`/api/kanban/${CARD}`, 'PUT', { status: 'waiting', actor: AGENT })
    expect(out.status).toBe(409)
    expect(out.body.error).toBe('waiting_reason_required')
    expect(readCard().status).toBe('in_progress')
  })
  it('W19 a whole-card PUT of a card already waiting (an unrelated edit) is no transition', async () => {
    getDb().prepare("UPDATE kanban_cards SET status = 'waiting' WHERE id = ?").run(CARD)
    modes.values.KANBAN_WAITING_REASON_MODE = 'block'
    const out = await call(`/api/kanban/${CARD}`, 'PUT', { status: 'waiting', title: 'új cím', actor: AGENT })
    expect(out.status).toBe(200)
    expect(systemComments()).toBe(0)
  })
  for (const mode of ['warn', 'block']) {
    it(`W22 ${mode}: a stale expected_version wins over the gate (as status_conflict does on /move): 409 stale_version, no comment`, async () => {
      modes.values.KANBAN_WAITING_REASON_MODE = mode
      const v = readCard().version as number
      const out = await call(`/api/kanban/${CARD}`, 'PUT', { status: 'waiting', actor: AGENT, expected_version: v + 7 })
      expect(out.status).toBe(409)
      expect(out.body.conflict).toBe('stale_version')
      expect(out.body.error).not.toBe('waiting_reason_required')
      expect(readCard().status).toBe('in_progress')
      expect(systemComments()).toBe(0)
    })
  }
  it('W23 block: the current expected_version still meets the gate', async () => {
    modes.values.KANBAN_WAITING_REASON_MODE = 'block'
    const out = await call(`/api/kanban/${CARD}`, 'PUT', { status: 'waiting', actor: AGENT, expected_version: readCard().version })
    expect(out.status).toBe(409)
    expect(out.body.error).toBe('waiting_reason_required')
  })
})

describe('the agent recipe names both 409 answers of the waiting step (review N4)', () => {
  it('W24 the waiting step tells status_conflict and waiting_reason_required apart', () => {
    const text = kanbanMoveInstructions(CARD, AGENT)
    const step = text.split('\n').find((l) => l.includes('"FAIL: HTTP 409" és "status_conflict"'))
    expect(step).toBeDefined()
    expect(step).toContain('"waiting_reason_required"')
    expect(step).toContain('a) lépés kommentje')
  })
})

describe('GET /api/kanban/stuck: waiting.without_reason', () => {
  it('W20 lists only the waiting card with no reason, no open blocker and no comment around entering waiting', async () => {
    getDb().prepare('DELETE FROM kanban_cards').run()
    seed('NOREASON', 'waiting'); event('NOREASON', 'waiting', 3 * 86400)
    seed('WAITKIND', 'waiting', { wait_kind: 'owner' }); event('WAITKIND', 'waiting', 3 * 86400)
    seed('BLOCKED', 'waiting'); event('BLOCKED', 'waiting', 3 * 86400)
    seed('BLOCKER', 'in_progress')
    getDb().prepare('INSERT INTO kanban_card_blockers (card_id, blocker_id, created_at) VALUES (?, ?, ?)').run('BLOCKED', 'BLOCKER', 0)
    seed('COMMENTED', 'waiting'); event('COMMENTED', 'waiting', 3 * 86400); comment(AGENT, 3 * 86400 + 300, 'COMMENTED')
    seed('SYSONLY', 'waiting'); event('SYSONLY', 'waiting', 3 * 86400); comment('system', 3 * 86400 - 10, 'SYSONLY')
    const out = await call('/api/kanban/stuck', 'GET')
    expect(out.status).toBe(200)
    const ids = out.body.waiting.without_reason.map((c: any) => c.id).sort()
    expect(ids).toEqual(['NOREASON', 'SYSONLY'])
    const nr = out.body.waiting.without_reason.find((c: any) => c.id === 'NOREASON')
    expect(nr.waiting_days).toBe(3)
  })
  it('W21 a blocker that is done no longer explains the wait', async () => {
    getDb().prepare('DELETE FROM kanban_cards').run()
    seed('BLOCKED', 'waiting'); event('BLOCKED', 'waiting', 86400)
    seed('BLOCKER', 'done')
    getDb().prepare('INSERT INTO kanban_card_blockers (card_id, blocker_id, created_at) VALUES (?, ?, ?)').run('BLOCKED', 'BLOCKER', 0)
    const out = await call('/api/kanban/stuck', 'GET')
    expect(out.body.waiting.without_reason.map((c: any) => c.id)).toEqual(['BLOCKED'])
  })
})
