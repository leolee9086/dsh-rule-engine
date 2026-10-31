import { V2_STAGES, detectRulesV2, type BlockedGroup, type NormalizedRuleV2, type RuleEvent, type RuleOrderKey, type V2Block } from './block-rules.js'
import { compareRuleOrderKey, compareRules, ruleOrderKey } from './rules.js'
import { detectorCode, detectorHostCallback, detectorValidator, assertDetectorJson, type DetectorSpecification, type DetectorStates, type DetectorHeldState } from './detector-protocol.js'
import { builtinDetectorSpecifications } from './builtin-detectors.js'
import { createHostDetectors } from './detector-host.js'
import { isRecord } from './guard.js'

const bounded = (value: unknown, min: number, max: number): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max
export interface DetectionInput { rules: readonly NormalizedRuleV2[]; blocks: readonly V2Block[]; stage: string; [key: string]: unknown }
export interface DetectionOptions { sessionId?: string; scope?: string; epoch?: unknown; current?(): boolean }
export interface DetectionMatcher { detect(input: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> }
interface ScopeState { states: DetectorStates; specifications: DetectorSpecification[]; epoch?: unknown; sessionId?: string; busy: boolean }
interface ActiveRun { controller: AbortController; specifications: DetectorSpecification[]; scope?: string; done?: Promise<RuleEvent[]> }
function heldState(value: unknown): value is DetectorHeldState {
  return isRecord(value) && Object.hasOwn(value, 'state') && typeof value.offset === 'number' && Object.hasOwn(value, 'params')
}
/**
 * 读 Worker 回执。
 *
 * 两种形状都是正常的：带检测器规格的调用回 `{ events, states }`，
 * 只跑规则的调用回一个事件数组（宿主检测器旁挂正则规则时就是这种）。
 * 两种形状都要过同一套字段校验，形状不对仍然报错。
 */
function outputOf(value: unknown): { events: RuleEvent[]; states: Record<string, DetectorHeldState | null> } {
  if (Array.isArray(value)) return { events: eventsOf(value), states: {} }
  if (!isRecord(value) || !Array.isArray(value.events) || !isRecord(value.states)) throw new Error('detector-worker-output-invalid')
  const events = eventsOf(value.events), states: Record<string, DetectorHeldState | null> = {}
  for (const [key, state] of Object.entries(value.states)) { if (state !== null && !heldState(state)) throw new Error('detector-worker-state-invalid'); states[key] = state }
  return { events, states }
}
function eventsOf(raw: unknown[]): RuleEvent[] {
  const events: RuleEvent[] = []
  for (const event of raw) {
    if (!isRecord(event) || typeof event.sourceId !== 'string' || typeof event.ruleId !== 'string' || typeof event.ruleRevision !== 'number'
      || typeof event.stage !== 'string' || typeof event.occurrenceId !== 'string' || !Array.isArray(event.sourceSeqs) || !event.sourceSeqs.every((seq: unknown) => typeof seq === 'number')
      || !isRecord(event.block) || typeof event.block.id !== 'string' || typeof event.block.view !== 'string' || typeof event.block.role !== 'string' || typeof event.block.type !== 'string'
       || event.block.seq !== undefined && typeof event.block.seq !== 'number'
      || !Array.isArray(event.ranges) || !event.ranges.every((range: unknown) => Array.isArray(range) && range.every((point: unknown) => typeof point === 'number'))
      || !isRecord(event.captures)) throw new Error('detector-worker-event-invalid')
    const block: V2Block = { ...event.block, id: event.block.id, view: event.block.view, role: event.block.role, type: event.block.type }
    if (typeof event.block.text === 'string') block.text = event.block.text
    if (typeof event.block.seq === 'number') block.seq = event.block.seq
    const sourceSeqs = event.sourceSeqs.filter((seq: unknown): seq is number => typeof seq === 'number')
    const ranges: number[][] = event.ranges.map((range: unknown) => Array.isArray(range) ? range.filter((point: unknown): point is number => typeof point === 'number') : [])
    events.push({ ...event, schemaVersion: 2, view: typeof event.view === 'string' ? event.view : block.view, blockId: typeof event.blockId === 'string' ? event.blockId : block.id, coordinate: 'utf16', sourceId: event.sourceId, ruleId: event.ruleId, ruleRevision: event.ruleRevision, stage: event.stage, occurrenceId: event.occurrenceId, sourceSeqs, block, ranges, captures: event.captures,
      ...(typeof event.triggerSeq === 'number' ? { triggerSeq: event.triggerSeq } : {}), ...(typeof event.field === 'string' ? { field: event.field } : {}), facts: isRecord(event.facts) ? event.facts : {} })
  }
  return events
}
async function releaseAll(releases: readonly (() => unknown | Promise<unknown>)[], primary?: unknown): Promise<void> {
  const errors: unknown[] = []
  for (const release of releases) { try { await release() } catch (error) { errors.push(error) } }
  if (errors.length) throw new AggregateError(primary === undefined ? errors : [primary, ...errors], 'context-care-resource-close-failed')
}
/** 合并一次检测后的状态：null 表示这条流已经收尾。 */
function mergeStates(previous: DetectorStates, updated: Record<string, DetectorHeldState | null>): DetectorStates {
  const states = { ...previous }
  for (const [key, value] of Object.entries(updated)) { if (value === null) delete states[key]; else states[key] = value }
  return states
}
/** 规则在全局顺序里的身份：v2 的 sourceId + id，和 sortUniqueRules 的去重口径一致。 */
const ruleKey = (rule: { sourceId?: string; id: string }): string => JSON.stringify([rule.sourceId ?? null, rule.id])
/** 参与本次检测的一条规则，以及它必须走哪条通路。 */
interface Participant { rule: NormalizedRuleV2; host: boolean; spec?: DetectorSpecification }
/** 一段连续的同通路规则。 */
interface Segment { host: boolean; rules: NormalizedRuleV2[]; specifications: DetectorSpecification[] }
/**
 * 按全局顺序把规则切成段。
 *
 * 独占组归谁只由这条顺序决定：先跑优先级高的，命中就记下组，后面的同组规则直接跳过。
 * 两条通路不能各跑各的一整趟——那样低优先级的宿主规则会先占住组，把高优先级的 Worker
 * 规则挡掉，反过来也一样。同通路的连续规则并成一段，免得为每条规则多跑一次 Worker。
 */
function orderedSegments(participants: readonly Participant[]): Segment[] {
  const segments: Segment[] = []
  for (const entry of [...participants].sort((left, right) => compareRules(left.rule, right.rule))) {
    let segment = segments[segments.length - 1]
    if (segment === undefined || segment.host !== entry.host) {
      segment = { host: entry.host, rules: [], specifications: [] }
      segments.push(segment)
    }
    segment.rules.push(entry.rule)
    if (entry.spec !== undefined && !segment.specifications.includes(entry.spec)) segment.specifications.push(entry.spec)
  }
  return segments
}
/** 累加独占组：同一组只保留全局顺序最靠前的决出者。 */
function mergeClaims(claims: BlockedGroup[], claimed: readonly BlockedGroup[]): void {
  for (const entry of claimed) {
    const existing = claims.find(claim => claim.group === entry.group)
    if (existing === undefined) claims.push({ ...entry })
    else if (compareRuleOrderKey(entry.after, existing.after) < 0) existing.after = entry.after
  }
}
/** 两条通路的事件按同一份全局顺序合并；独占组在各自段落里已经决出，这里只管顺序。 */
function mergeEvents(local: readonly RuleEvent[], remote: readonly RuleEvent[], participants: readonly Participant[]): RuleEvent[] {
  const rank = new Map([...participants].sort((left, right) => compareRules(left.rule, right.rule)).map((entry, index) => [ruleKey(entry.rule), index]))
  // 事件只可能来自参检的规则；对不上就是协议出了问题，不能拿一个默认位次盖过去。
  const place = (event: RuleEvent): number => {
    const index = rank.get(ruleKey({ sourceId: event.sourceId, id: event.ruleId }))
    if (index === undefined) throw new Error(`detector-event-rule-unknown:${event.ruleId}`)
    return index
  }
  return [...local, ...remote].sort((left, right) => place(left) - place(right) || left.occurrenceId.localeCompare(right.occurrenceId))
}
/**
 * 一次检测至少跨一个宏任务。
 *
 * 0.8.0 的检测总要等 Worker 往返，调用方因此可以依赖「检测还在飞」这件事：取消能落地，
 * 策略变更能被观察到，串行锁也有意义。宿主回调本身是同步的，不能让这条路把语义改掉。
 */
const yieldToHost = (): Promise<void> => new Promise(resolve => { setImmediate(resolve) })
/** 宿主通路已经决出的独占组，只带决出者的排序键。 */
function claimedGroups(events: readonly RuleEvent[], rules: readonly NormalizedRuleV2[]): BlockedGroup[] {
  const claimed = new Map<string, RuleOrderKey>()
  for (const event of events) {
    const rule = rules.find(item => item.id === event.ruleId && item.sourceId === event.sourceId)
    if (rule?.exclusiveGroup === undefined) continue
    const order = ruleOrderKey(rule), previous = claimed.get(rule.exclusiveGroup)
    if (previous === undefined || compareRuleOrderKey(order, previous) < 0) claimed.set(rule.exclusiveGroup, order)
  }
  return [...claimed].map(([group, after]) => ({ group, after }))
}
/** 检测器注册、临时状态、策略代次和 Worker 收尾统一属于引擎。 */
export function createDetectorRegistry(matcher: DetectionMatcher, { maxScopes = 128, maxStateBytes = 4194304 } = {}) {
  const registrations = new Map<string, DetectorSpecification>(), scopes = new Map<string, ScopeState>(), active = new Set<ActiveRun>()
  const hostStates = new Map<string, DetectorStates>()
  const feeds = new Map<string, { cancelled: boolean; done?: Promise<RuleEvent[]> }>(), resets = new Map<string, Promise<unknown>>()
  let generation = 0, closed = false
  const overlaps = (a?: string, b?: string) => !a || !b || a === b
  const lookup = (ref: string, sessionId?: string) => [...registrations.values()].find(spec => spec.ref === ref && (!spec.sessionId || spec.sessionId === sessionId))
  const register = (input: unknown, internal = false) => {
    if (closed) throw new Error('detector-registry-closed')
    if (registrations.size >= 128) throw new Error('detector-registration-budget-exceeded')
    if (!isRecord(input) || Object.keys(input).some(key => !['plugin', 'ref', 'revision', 'sessionId', 'on', 'paramsSchema', 'stateSchema', 'resultSchema', 'timeoutMs', 'maxStateBytes', 'maxResultBytes', 'hostCallbacks', 'workerCallbacks', ...(internal ? ['builtin'] : [])].includes(key))) throw new Error('detector-invalid-registration-field')
    const { plugin, ref, revision, sessionId, on, paramsSchema, stateSchema, resultSchema, timeoutMs = 50, maxStateBytes = 262144, maxResultBytes = 65536 } = input
    if (typeof plugin !== 'string' || !plugin || plugin.length > 256 || typeof ref !== 'string' || !ref || ref.length > 256
      || sessionId !== undefined && (typeof sessionId !== 'string' || !sessionId) || !bounded(revision, 1, Number.MAX_SAFE_INTEGER)
      || !Array.isArray(on) || !on.length || !on.every((stage: unknown): stage is string => typeof stage === 'string' && V2_STAGES.some(value => value === stage))) throw new Error('detector-invalid-registration')
    if (!bounded(timeoutMs, 1, 100) || !bounded(maxStateBytes, 1, 1048576) || !bounded(maxResultBytes, 1, 1048576)) throw new Error('detector-invalid-budget')
    if ([...registrations.values()].some(spec => spec.ref === ref && overlaps(spec.sessionId, sessionId))) throw new Error('detector-registration-conflict')
    for (const schema of [paramsSchema, stateSchema, resultSchema]) detectorValidator(schema)
    if (input.builtin && !internal) throw new Error('detector-builtin-reserved')
    // 两条通路互斥：宿主给函数（本进程直调），Worker 给源码（另一侧编译）。
    const hasHost = input.hostCallbacks !== undefined, hasWorker = input.workerCallbacks !== undefined
    if (!input.builtin && hasHost === hasWorker) throw new Error('detector-callbacks-path-required')
    let hostCallbacks: DetectorSpecification['hostCallbacks']
    let workerCallbacks: DetectorSpecification['workerCallbacks']
    if (hasHost) {
      const raw = isRecord(input.hostCallbacks) ? input.hostCallbacks : {}
      hostCallbacks = {
        initialize: detectorHostCallback(raw.initialize, 'initialize'), feed: detectorHostCallback(raw.feed, 'feed'),
        finalize: detectorHostCallback(raw.finalize, 'finalize'), reset: detectorHostCallback(raw.reset, 'reset'),
      }
    }
    if (hasWorker) {
      const raw = isRecord(input.workerCallbacks) ? input.workerCallbacks : {}
      workerCallbacks = {
        initialize: detectorCode(raw.initialize, 'initialize'), feed: detectorCode(raw.feed, 'feed'),
        finalize: detectorCode(raw.finalize, 'finalize'), reset: detectorCode(raw.reset, 'reset'),
      }
    }
    // 宿主函数不可克隆：只克隆纯数据部分，函数按引用挂在 spec 上。
    const meta = structuredClone({ plugin, ref, revision, ...(sessionId ? { sessionId } : {}), on, paramsSchema, stateSchema, resultSchema, timeoutMs, maxStateBytes, maxResultBytes })
    const spec: DetectorSpecification = {
      ...meta,
      ...(typeof input.builtin === 'string' ? { builtin: input.builtin } : {}),
      ...(hostCallbacks ? { hostCallbacks } : {}),
      ...(workerCallbacks ? { workerCallbacks } : {}),
    }
    const key = JSON.stringify([ref, sessionId ?? null]); registrations.set(key, spec); generation++
    return async () => {
      if (registrations.get(key) !== spec) return
      registrations.delete(key); generation++
      const runs = [...active].filter(run => run.specifications.includes(spec))
      for (const run of runs) run.controller.abort(new Error('detector-disposed'))
      await Promise.allSettled(runs.map(run => run.done))
      await releaseAll([...scopes].filter(([, scope]) => scope.specifications.includes(spec)).map(([id]) => () => release(id, 'detector-disposed')))
    }
  }
  const release = async (id: string, reason = 'stream-closed', preserveFeed = false): Promise<void> => {
    const feed = feeds.get(id)
    if (!preserveFeed && feed) feed.cancelled = true
    const pendingReset = resets.get(id)
    if (pendingReset) {
      try { await pendingReset } catch (error) { await releaseAll([() => release(id, reason, preserveFeed)], error); throw error }
      return release(id, reason, preserveFeed)
    }
    const scope = scopes.get(id)
    if (!scope) { hostStates.delete(id); return }
    scopes.delete(id)
    const resetting = (async () => {
      const runs = [...active].filter(run => run.scope === id)
      for (const run of runs) run.controller.abort(new Error(reason))
      await Promise.allSettled(runs.map(run => run.done))
      // 宿主通路的收尾在本进程完成；Worker 通路的收尾发给 Worker。
      const host = scope.specifications.filter(spec => spec.hostCallbacks)
      const states = hostStates.get(id)
      if (host.length && states) { try { createHostDetectors(host, states).reset(reason) } finally { hostStates.delete(id) } }
      const remote = scope.specifications.filter(spec => !spec.hostCallbacks)
      if (remote.length && Object.keys(scope.states).length) await matcher.detect({ detectorSpecifications: remote, detectorStates: scope.states, detectorReset: reason })
    })()
    resets.set(id, resetting)
    try { await resetting } finally { if (resets.get(id) === resetting) resets.delete(id) }
  }
  for (const spec of builtinDetectorSpecifications) register(spec, true)
  const detect = async (input: DetectionInput, signal?: AbortSignal, { sessionId, scope, epoch, current = () => true }: DetectionOptions = {}): Promise<RuleEvent[]> => {
    if (closed) throw new Error('detector-registry-closed')
    const captured = generation
    // 规则分两路：宿主检测器只能在本进程跑，其余（含不受控正则）一定进 Worker。
    const hostSpecifications: DetectorSpecification[] = [], workerSpecifications: DetectorSpecification[] = []
    const participants: Participant[] = []
    for (const rule of input.rules) {
      if (rule.match.kind !== 'detector') { participants.push({ rule, host: false }); continue }
      const spec = lookup(rule.match.ref, sessionId)
      if (!spec || spec.revision !== rule.match.revision || !spec.on.includes(input.stage)) continue
      const host = spec.hostCallbacks !== undefined, owned = host ? hostSpecifications : workerSpecifications
      if (!owned.includes(spec)) owned.push(spec)
      participants.push({ rule, host, spec })
    }
    if (scope && (typeof scope !== 'string' || typeof sessionId !== 'string' || !sessionId)) throw new Error('detector-stream-identity-required')
    const previousScope = scope ? scopes.get(scope) : undefined
    if (previousScope && previousScope.sessionId !== sessionId) throw new Error('detector-stream-session-conflict')
    if (previousScope?.busy) throw new Error('detector-stream-concurrent-feed')
    if (scope && previousScope && previousScope.epoch !== epoch) await release(scope, 'policy-changed', true)
    if (!hostSpecifications.length && !workerSpecifications.length) {
      if (scope) await release(scope, 'detectors-inactive', true)
      if (closed || generation !== captured || !current()) throw new Error('detector-policy-changed')
      const rules = participants.map(entry => entry.rule)
      return outputOf({ events: await matcher.detect({ ...input, rules }, signal), states: {} }).events
    }
    if (closed || generation !== captured || !current()) throw new Error('detector-policy-changed')
    if (signal?.aborted) throw signal.reason ?? new Error('detector-cancelled')
    if (scope && !scopes.has(scope) && scopes.size >= maxScopes) throw new Error('detector-scope-budget-exceeded')
    const held: ScopeState = scope ? scopes.get(scope) ?? { states: {}, specifications: [], epoch, sessionId, busy: false } : { states: {}, specifications: [], busy: false }
    if (scope) { held.busy = true; scopes.set(scope, held) }
    const controller = new AbortController(), abort = () => controller.abort(signal?.reason)
    if (signal?.aborted) abort(); else signal?.addEventListener('abort', abort, { once: true })
    const run: ActiveRun = { controller, specifications: [...hostSpecifications, ...workerSpecifications], scope }; active.add(run)
    const segments = orderedSegments(participants)
    // 段落之间重验一次：没有这一层，只挂宿主检测器的那一趟会变成一段不可打断的同步代码。
    const assertCurrent = (): void => {
      if (closed) throw new Error('detector-registry-closed')
      if (!current() || scope !== undefined && scopes.get(scope) !== held) throw new Error('detector-policy-changed')
      // 取消是调用侧或注册方主动发起的，它给出的原因比「策略变了」更能说明发生了什么。
      if (signal?.aborted) throw signal.reason ?? new Error('detector-cancelled')
      if (controller.signal.aborted) throw controller.signal.reason ?? new Error('detector-cancelled')
      if (generation !== captured) throw new Error('detector-policy-changed')
    }
    run.done = (async () => {
      try {
        await yieldToHost()
        assertCurrent()
        // 独占组沿全局顺序累积：高优先级的规则先决定，后面的同组规则根本不会执行，
        // 所以不存在「跑完再丢弃结果」这回事。
        const claims: BlockedGroup[] = []
        const localEvents: RuleEvent[] = [], remoteEvents: RuleEvent[] = []
        let localStates = (scope ? hostStates.get(scope) : undefined) ?? {}
        let remoteStates = held.states
        for (const segment of segments) {
          if (segment.host) {
            const detectors = createHostDetectors(segment.specifications, localStates)
            const events = detectRulesV2({ ...input, rules: segment.rules, blockedGroups: claims, detectorMatch: detectors.match })
            localStates = mergeStates(localStates, detectors.updated)
            localEvents.push(...events)
            mergeClaims(claims, claimedGroups(events, segment.rules))
          } else {
            const output = outputOf(await matcher.detect({ ...input, rules: segment.rules, blockedGroups: claims,
              detectorSpecifications: segment.specifications, detectorStates: remoteStates }, controller.signal))
            assertDetectorJson(output.states)
            remoteStates = mergeStates(remoteStates, output.states)
            remoteEvents.push(...output.events)
            mergeClaims(claims, claimedGroups(output.events, segment.rules))
          }
          assertCurrent()
        }
        // 状态等整趟成功后才提交：中途取消或策略变更不会留下半截状态。
        if (scope) {
          if (hostSpecifications.length) {
            const retained = [...hostStates.entries()].filter(([id]) => id !== scope).reduce((bytes, [, value]) => bytes + Buffer.byteLength(JSON.stringify(value), 'utf8'), 0)
            if (retained + Buffer.byteLength(JSON.stringify(localStates), 'utf8') > maxStateBytes) throw new Error('detector-stream-state-budget-exceeded')
            hostStates.set(scope, localStates)
          }
          if (workerSpecifications.length) {
            const retained = [...scopes.values()].filter(value => value !== held).reduce((bytes, value) => bytes + Buffer.byteLength(JSON.stringify(value.states), 'utf8'), 0)
            if (retained + Buffer.byteLength(JSON.stringify(remoteStates), 'utf8') > maxStateBytes) throw new Error('detector-stream-state-budget-exceeded')
            held.states = remoteStates
          }
          held.specifications = [...new Set([...held.specifications, ...hostSpecifications, ...workerSpecifications])]
        }
        return mergeEvents(localEvents, remoteEvents, participants)
      } finally { held.busy = false; signal?.removeEventListener('abort', abort); active.delete(run) }
    })()
    return run.done
  }
  return {
    register: (specification: unknown) => register(specification), token: () => generation,
    available(rule: NormalizedRuleV2, sessionId: string, stage: string) {
      if (rule.match.kind !== 'detector') return false
      const spec = lookup(rule.match.ref, sessionId); return spec?.revision === rule.match.revision && spec.on.includes(stage)
    },
    catalog: () => [...registrations.values()].map(({ hostCallbacks: _host, workerCallbacks: _worker, ...spec }) => structuredClone(spec)),
    async detect(input: DetectionInput, signal?: AbortSignal, options: DetectionOptions = {}) {
      const { scope } = options
      if (!scope) return detect(input, signal, options)
      if (feeds.has(scope) || resets.has(scope)) throw new Error('detector-stream-concurrent-feed')
      const claim: { cancelled: boolean; done?: Promise<RuleEvent[]> } = { cancelled: false }; feeds.set(scope, claim)
      const current = options.current ?? (() => true)
      claim.done = detect(input, signal, { ...options, current: () => !claim.cancelled && current() })
      try { return await claim.done } finally { if (feeds.get(scope) === claim) feeds.delete(scope) }
    },
    release: (id: string, reason?: string) => release(id, reason),
    async releaseBlock(scopeId: string, blockKey: unknown) {
      if (feeds.has(scopeId) || resets.has(scopeId)) throw new Error('detector-stream-concurrent-feed')
      const scope = scopes.get(scopeId)
      if (!scope) return
      // 收尾也统一登到 resets 里：回调在宿主侧同步完成不代表「重置期间不接受新喂入」失效，
      // 那条规则对两条通路应该是同一条。
      const resetting = (async () => {
        const host = scope.specifications.filter(spec => spec.hostCallbacks)
        const states = hostStates.get(scopeId)
        if (host.length && states) {
          const dropped = Object.fromEntries(Object.entries(states).filter(([, value]) => value.blockKey === blockKey))
          for (const key of Object.keys(dropped)) delete states[key]
          if (Object.keys(dropped).length) createHostDetectors(host, dropped).reset('block-ended')
        }
        const remote = scope.specifications.filter(spec => !spec.hostCallbacks)
        const remoteStates = Object.fromEntries(Object.entries(scope.states).filter(([, value]) => value.blockKey === blockKey))
        for (const key of Object.keys(remoteStates)) delete scope.states[key]
        if (remote.length && Object.keys(remoteStates).length) await matcher.detect({ detectorSpecifications: remote, detectorStates: remoteStates, detectorReset: 'block-ended' })
      })()
      resets.set(scopeId, resetting)
      try { await resetting } finally { if (resets.get(scopeId) === resetting) resets.delete(scopeId) }
    },
    async close() {
      closed = true; generation++
      for (const claim of feeds.values()) claim.cancelled = true
      for (const run of active) run.controller.abort(new Error('detector-registry-closed'))
      await Promise.allSettled([...([...active].map(run => run.done)), ...[...feeds.values()].map(claim => claim.done), ...resets.values()])
      try { await releaseAll([...scopes.keys()].map(id => () => release(id, 'host-closed'))) }
      finally { scopes.clear(); registrations.clear(); feeds.clear(); resets.clear(); hostStates.clear() }
    },
  }
}
