import type { EngineInterface, Register } from 'claude-code'

// The hooks that build.py writes to settings.json run ask-with-verdict.py, which answers
// matching calls with an `ask` whose reason starts with this. On its own that is a normal
// permission prompt.
const TAG = 'ask-with-verdict: '
const ALLOW = 'Allow'
const DENY = 'Deny'
const RECOMMENDED = ' (recommended)'

type Answer = { decision: 'allow' | 'ask' | 'deny'; reason?: string }

const VERDICT = {
  allow: 'Auto mode would ALLOW this',
  deny: 'Auto mode would BLOCK this',
  ask: 'Auto mode gave no verdict',
} as const

const NOT_REVIEWED = 'Auto mode did not review this, because it was already allowed'
const NOT_ASKED = 'ask-with-verdict could not ask the user about this call, so it was not run.'

// What a question says, in the order it says it.
type Details = { heading: string; what: string; description: string; verdict: string; reason: string }

const describe = (rule: string, input: unknown, verdict: string, reason = ''): Details => {
  const { command, description } = (input ?? {}) as { command?: unknown; description?: unknown }
  const unsandboxed =
    (input as { dangerouslyDisableSandbox?: unknown } | null)?.dangerouslyDisableSandbox === true &&
    !/\(dangerouslyDisableSandbox: ?true\)$/.test(rule) // the rule says it already
  return {
    heading: `${rule}${unsandboxed ? ' outside the sandbox' : ''}`, // a rule starts with the tool's name
    what: typeof command === 'string' ? command : (JSON.stringify(input, null, 2) ?? ''),
    description: typeof description === 'string' ? description : '',
    verdict: `${verdict}.`,
    reason,
  }
}

// VS Code runs the lines of a question together, so there the details go in a card above it,
// and the question is short. The keys are the questions on screen.
type Card = Details & { isCut: boolean }
const cards = new Map<string, Card>()
const CUT = 'This is only the start. The question below has all of it, without line breaks.'

// Claude Code leaves out a card of more than 48 rows of 40 columns. This counts 20 to a row,
// because wrapping at a word can leave up to half of one empty.
const CARD_ROWS = 48
const countRows = (...texts: string[]): number =>
  texts
    .flatMap(text => text.split('\n'))
    .map(line => line.replace(/[^\x20-\xff]/g, '--').length) // wide characters take two columns
    .reduce((rows, width) => rows + Math.max(1, Math.ceil(width / 20)), 0)

/** The card for these details, cut to fit, or undefined if they can't be drawn faithfully. */
const makeCard = (details: Details): Card | undefined => {
  const { heading, what, description, verdict, reason } = details
  // Control characters aren't allowed, and invisible ones could hide something.
  if (/[^\P{C}\n\t]/u.test([heading, what, description, verdict, reason].join(''))) return undefined
  // The dialog itself counts as one row, there are four gaps, and two headings of up to two rows.
  const room = CARD_ROWS - 9 - countRows(heading, description, verdict, reason, CUT)
  if (room < 1) return undefined
  let end = Math.min(what.length, room * 20)
  while (countRows(what.slice(0, end)) > room) end = Math.floor(end * 0.95)
  return { ...details, what: what.slice(0, end), isCut: end < what.length }
}

const isOnlyVSCode = async ($: EngineInterface): Promise<boolean> => {
  try {
    const surfaces = await $.session.surfaces()
    return surfaces.length > 0 && surfaces.every(surface => surface === 'vscode')
  } catch {
    return false
  }
}

const askPerson = async (
  $: EngineInterface,
  verdict: string,
  rule: string,
  call: { tool: string; input: unknown },
  reason?: string,
  recommended?: Answer['decision'], // what auto mode decided; `ask` or absent marks neither option
): Promise<Answer> => {
  const allow = recommended === 'allow' ? ALLOW + RECOMMENDED : ALLOW
  const deny = recommended === 'deny' ? DENY + RECOMMENDED : DENY
  const details = describe(rule, call.input, verdict, reason)
  const full = [
    `${details.heading}:\n${details.what}`,
    ...(details.description ? [`Claude's description:\n${details.description}`] : []),
    `${details.verdict}${reason ? `\nReason:\n${reason}` : ''}`,
    'Allow it?',
  ].join('\n\n')
  const card = (await isOnlyVSCode($)) ? makeCard(details) : undefined
  // A card is found by its question, so while one short question waits, the next is asked in full.
  const short = `Allow this ${call.tool} call?`
  const question = card && !card.isCut && !cards.has(short) ? short : full
  if (card) cards.set(question, card)
  try {
    const answer = await $.ui.ask(question, { options: [allow, deny], header: 'Permission' })
    if (answer === allow) return { decision: 'allow' }
    return {
      decision: 'deny',
      reason:
        answer === deny
          ? 'The user declined this call.'
          : `The user declined this call and said: ${answer}`,
    }
  } catch (error) {
    // Dismissed is a no. Anything else means the question could not be shown: use the normal prompt.
    return String(error).includes('no answer')
      ? { decision: 'deny', reason: 'The user dismissed the question, so this call was not run.' }
      : { decision: 'ask', reason: `${verdict}${reason ? `: ${reason}` : ''} (rule ${rule})` }
  } finally {
    if (card) cards.delete(question)
  }
}

// ---- The /ask-with-verdict pane: lists the rules, adds and removes them through build.py ----

type Rule = string | { tool: string; param: string; value: string | number | boolean }
type Match = 'any' | 'pattern' | 'parameter'

const PANE = 'ask-with-verdict'
const UNSANDBOXED: Rule = { tool: 'Bash', param: 'dangerouslyDisableSandbox', value: true }
// The tools a hook can match by pattern (PATTERN_TOOLS in build.py), each with an example.
const HINTS: Record<string, string> = {
  Bash: 'git push *',
  Edit: 'src/**',
  Monitor: 'git push *',
  Read: '~/.ssh/**',
  Write: 'src/**',
}

let rules: Rule[] = []
let tools: string[] = []
// The list to pick a tool from takes the pane over while it is open. It is drawn here, not
// as a Select, which holds 64 options at most: MCP servers easily bring more tools than that.
let isPicking = false
let filter = ''
let cursor = 0 // the highlighted row among the tools that match the filter
let pageRows = 10 // how many tools show at once on the terminal
let note = ''
let tool = 'Bash'
let match: Match = 'pattern'
let draft = { pattern: '', param: '', value: '' }
let round = 0 // in the fields' keys: Enter empties a field, and a new key draws `draft` again

const describeRule = (rule: Rule): string =>
  typeof rule === 'string'
    ? rule
    : `${rule.tool} with ${rule.param} = ${JSON.stringify(rule.value)}`

const matching = (): string[] =>
  tools.filter(name => name.toLowerCase().includes(filter.trim().toLowerCase()))

const moveCursor = ($: EngineInterface, by: number) => {
  cursor = Math.max(0, Math.min(cursor + by, matching().length - 1))
  $.ui.invalidate('ui.render')
}

const openPicker = async ($: EngineInterface) => {
  isPicking = true
  filter = ''
  cursor = Math.max(0, tools.indexOf(tool))
  round += 1
  $.ui.invalidate('ui.render')
  await $.ui.focus({ requestId: PANE, key: `filter-${round}` })
}

const closePicker = async ($: EngineInterface, picked?: string) => {
  isPicking = false
  tool = picked ?? tool
  $.ui.invalidate('ui.render')
  await $.ui.focus({ requestId: PANE, key: 'tool' })
}

// true, false, numbers and "quoted text" are read as JSON; anything else is text as typed.
const parseValue = (text: string): string | number | boolean => {
  try {
    const value: unknown = JSON.parse(text)
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean')
      return value
  } catch {}
  return text
}

/** Runs build.py and takes over the rules it prints. Returns whether it worked. */
const build = async ($: EngineInterface, ...args: string[]): Promise<boolean> => {
  try {
    const run = await $.process.run(['python3', '-I', `${$.plugin.root}/build.py`, ...args])
    if (run.exitCode === 0) {
      rules = JSON.parse(run.stdout) as Rule[]
      note = ''
      return true
    }
    note = run.stderr.trim()
  } catch (error) {
    note = `Could not run build.py: ${String(error)}`
  }
  return false
}

const add = async ($: EngineInterface, rule: Rule) => {
  if (await build($, 'add', JSON.stringify(rule))) {
    note = `Added: ${describeRule(rule)}`
    draft = { pattern: '', param: '', value: '' }
  }
  round += 1
  $.ui.invalidate('ui.render')
}

const remove = async ($: EngineInterface, rule: Rule) => {
  if (await build($, 'remove', JSON.stringify(rule))) note = `Removed: ${describeRule(rule)}`
  $.ui.invalidate('ui.render')
}

const submit = async ($: EngineInterface) => {
  const pattern = draft.pattern.trim()
  const param = draft.param.trim()
  if (match === 'any') return add($, tool)
  if (match === 'pattern' && pattern) return add($, `${tool}(${pattern})`)
  if (match === 'parameter' && param && draft.value)
    return add($, { tool, param, value: parseValue(draft.value) })
  note = match === 'pattern' ? 'Type a pattern first.' : 'Type a parameter and a value first.'
  round += 1
  $.ui.invalidate('ui.render')
}

export const register: Register = on => {
  // The calls still to ask about, by tool_use_id. `call` is filled in at the permission check.
  const held = new Map<string, { rule: string; call?: string }>()
  const signature = (tool: string, input: unknown): string => JSON.stringify([tool, input])

  // In auto mode, take our own ask back so the call goes on to auto mode's check.
  // In every other mode the ask stands, as a normal prompt.
  on('classic.PreToolUse', async ($, e, next) => {
    const result = await next(e)
    if (!result.ask?.startsWith(TAG)) return result
    const mode = await $.state.get({ plugin: 'engine', key: 'mode' })
    if (mode.value !== 'auto') return result
    held.set(e.tool_use_id, { rule: result.ask.slice(TAG.length) })
    const { ask: _ask, ...rest } = result
    return rest
  })

  // An allow rule or a read-only command is settled without auto mode's check: ask here.
  on('tool.check', async ($, e, next) => {
    const settled = await next(e)
    const one = e.tool_use_id === undefined ? undefined : held.get(e.tool_use_id)
    if (one === undefined) return settled
    one.call = signature(e.tool, e.input)
    if (settled.decision !== 'allow') return settled
    held.delete(e.tool_use_id!)
    return askPerson($, NOT_REVIEWED, one.rule, e)
  }).catch(($, e, next) =>
    e.tool_use_id !== undefined && held.has(e.tool_use_id)
      ? { decision: 'ask', reason: 'ask-with-verdict failed, so please decide.' }
      : next(e),
  )

  on('tool.judge', async ($, e, next) => {
    const rule = held.get(e.tool_use_id)?.rule
    if (rule === undefined) return next(e)
    const v = await next(e)
    const verdict = v.plugin ? `Plugin ${v.plugin} answered "${v.decision}"` : VERDICT[v.decision]
    const answer = await askPerson($, verdict, rule, e, v.reason, v.decision)
    held.delete(e.tool_use_id)
    // Approved, and auto mode agreed: hand its own answer on unchanged.
    return answer.decision === 'allow' && v.decision === 'allow' ? v : answer
  }).catch(($, e, next) =>
    held.has(e.tool_use_id)
      ? { decision: 'ask', reason: 'ask-with-verdict failed, so please decide.' }
      : next(e),
  )

  // Claude Code is about to show its own prompt for this call, so don't ask again when it runs.
  on('classic.PermissionRequest', ($, e, next) => {
    const call = signature(e.tool_name, e.tool_input)
    for (const [id, one] of held) if (one.call === call) held.delete(id)
    return next(e)
  })

  // Auto mode lets some calls through without its check, such as file edits in the project, and
  // that fires neither hook above. This is the last stop before a call runs. It skips the web
  // tools, which always get the check, because a hook here keeps them out of the background.
  on('tool.run', { tool: /^(?!Web(Fetch|Search)$)/ }, async ($, e, next) => {
    const rule = held.get(e.tool_use_id)?.rule
    if (rule === undefined) return next(e)
    held.delete(e.tool_use_id)
    const { tool, tool_use_id: _id, ...input } = e
    const answer = await askPerson($, NOT_REVIEWED, rule, { tool, input })
    if (answer.decision === 'allow') return next(e)
    // There is no normal prompt to fall back to any more.
    return { deny: (answer.decision === 'deny' && answer.reason) || NOT_ASKED }
  }).catch(($, e, next) => (next.called ? next(e) : { deny: NOT_ASKED }))

  on('ui.render', { component: 'AskUserQuestion' }, async ($, e, next) => {
    const dialog = await next(e)
    const [asked] = e.props.questions as { question?: string }[]
    const card = cards.get(asked?.question ?? '')
    if (card === undefined) return dialog
    const { Box, Text, Code } = $.ui.resolve(e)
    return (
      <Box flexDirection="column" gap={1}>
        <Box flexDirection="column">
          <Text bold>{card.heading}</Text>
          <Code source={card.what} />
          {card.isCut && <Text bold>{CUT}</Text>}
        </Box>
        {card.description !== '' && (
          <Box flexDirection="column">
            <Text bold>Claude's description</Text>
            <Text>{card.description}</Text>
          </Box>
        )}
        <Text>
          {card.verdict.split(/(ALLOW|BLOCK)/).map((part, index) => (
            <Text bold={index % 2 === 1}>{part}</Text>
          ))}
        </Text>
        {card.reason !== '' && (
          <Box flexDirection="column">
            <Text bold>Reason</Text>
            <Text>{card.reason}</Text>
          </Box>
        )}
        {dialog}
      </Box>
    )
  })

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    await $.command.register({
      name: 'ask-with-verdict',
      description: 'Choose which tool calls to be asked about',
    })
    await build($, 'refresh') // the script that the hooks run may be from an older version
    return started
  })

  on('command.run', { command: 'ask-with-verdict' }, async $ => {
    const isRead = await build($, 'list')
    tools = (await $.tool.list())
      .map(one => one.name)
      .filter(name => name !== 'AskUserQuestion') // the plugin asks through it
      .sort()
    isPicking = false
    const pane = await $.ui.open({
      id: PANE,
      title: 'Ask before these calls',
      focus: true,
      closeOnEscape: true,
    })
    if (pane.isPlaced) return {}
    const list = rules.map(rule => `- ${describeRule(rule)}`).join('\n')
    const how = `To change them, run this command in a terminal session, or use ${$.plugin.root}/build.py.`
    return {
      text: isRead ? `${list || 'No rules yet.'}\n\n${how}` : note,
      isTextDisplayOnly: true,
    }
  })

  // Terminal only: the arrows move through the open tool list, else between the pane's controls.
  on(
    'ui.key',
    { component: 'Pane', requestId: PANE, key: ['up', 'down', 'pageup', 'pagedown', 'escape'] },
    async ($, e, next) => {
      if (!isPicking) {
        if (e.key === 'down') return next({ ...e, action: 'abovePrompt:next' })
        if (e.key === 'up') return next({ ...e, action: 'abovePrompt:previous' })
        return next(e)
      }
      if (e.key === 'escape') {
        await closePicker($)
        return {}
      }
      const step = e.key.startsWith('page') ? pageRows : 1
      moveCursor($, e.key.endsWith('up') ? -step : step)
      return {}
    },
  )

  // The wheel moves the open tool list too, unless the pane has rows of its own to scroll.
  on('ui.scroll', { component: 'Pane', requestId: PANE }, ($, e, next) => {
    if (!isPicking || e.contentRows > e.bodyRows) return next(e)
    moveCursor($, e.by)
    return {}
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button, Input } = $.ui.resolve(e)

    if (isPicking) {
      const found = matching()
      // The terminal shows a window that follows the highlight. Elsewhere the pane itself scrolls.
      const isTerminal = e.surface === 'terminal'
      pageRows = Math.max(3, e.props.scroll.bodyRows - 6)
      const last = Math.max(0, found.length - pageRows)
      const first = isTerminal ? Math.min(last, Math.max(0, cursor - Math.floor(pageRows / 2))) : 0
      const shown = isTerminal ? found.slice(first, first + pageRows) : found
      const below = found.length - first - shown.length
      return (
        <Box flexDirection="column">
          <Text bold>Pick a tool</Text>
          <Input
            key={`filter-${round}`}
            label="Filter"
            placeholder="type to search"
            submitLabel="pick"
            autoFocus
            onInput={value => {
              filter = value
              cursor = 0
              $.ui.invalidate('ui.render')
            }}
            onSubmit={() => {
              const picked = matching()[cursor]
              return picked === undefined ? openPicker($) : closePicker($, picked)
            }}
          />
          {isTerminal && <Text dimColor>{first > 0 ? `  ↑ ${first} more` : ' '}</Text>}
          {shown.map((name, index) => (
            <Button key={`pick-${name}`} plain onPress={() => closePicker($, name)}>
              <Text color={isTerminal && first + index === cursor ? 'suggestion' : undefined}>
                {isTerminal ? `${first + index === cursor ? '❯' : ' '} ${name}` : name}
              </Text>
            </Button>
          ))}
          {found.length === 0 && <Text dimColor>  No tool matches.</Text>}
          {isTerminal && <Text dimColor>{below > 0 ? `  ↓ ${below} more` : ' '}</Text>}
          {isTerminal && <Text dimColor>↑/↓ to move · Enter to pick · Esc to go back</Text>}
        </Box>
      )
    }

    const hint = HINTS[tool]
    if (match === 'pattern' && hint === undefined) match = 'any'
    const choices: [Match, string][] = [
      ['any', 'every call'],
      ...(hint === undefined ? [] : [['pattern', 'calls that match a pattern'] as [Match, string]]),
      ['parameter', 'calls with a parameter set to a value'],
    ]

    return (
      <Box flexDirection="column" gap={1}>
        <Box flexDirection="column">
          {/* The other surfaces draw the pane's title themselves. */}
          {e.surface === 'terminal' && <Text bold>Ask before these calls</Text>}
          {rules.length === 0 && <Text dimColor>No rules yet.</Text>}
          {rules.map(rule => (
            <Box flexDirection="row" columnGap={2} justifyContent="space-between">
              <Text>{describeRule(rule)}</Text>
              <Button
                key={`remove-${JSON.stringify(rule)}`}
                label="Remove"
                onPress={() => remove($, rule)}
              />
            </Box>
          ))}
          {rules.length === 0 && (
            <Button
              key="add-unsandboxed"
              label="Ask about unsandboxed Bash"
              onPress={() => add($, UNSANDBOXED)}
            />
          )}
        </Box>
        <Box flexDirection="column">
          <Text bold>Add a rule</Text>
          <Button key="tool" label={`Tool: ${tool}`} autoFocus onPress={() => openPicker($)} />
          <Text>Ask about:</Text>
          {choices.map(([value, label]) => (
            <Button
              key={`match-${value}`}
              plain
              label={`${value === match ? '●' : '○'} ${label}`}
              onPress={() => {
                match = value
                $.ui.invalidate('ui.render')
              }}
            />
          ))}
          {match === 'pattern' && (
            <Input
              key={`pattern-${round}`}
              label="Pattern"
              value={draft.pattern}
              placeholder={hint}
              submitLabel="add"
              onInput={value => void (draft.pattern = value)}
              onSubmit={value => {
                draft.pattern = value
                return submit($)
              }}
            />
          )}
          {match === 'parameter' && (
            <Input
              key={`param-${round}`}
              label="Parameter"
              value={draft.param}
              placeholder="run_in_background"
              submitLabel="add"
              onInput={value => void (draft.param = value)}
              onSubmit={value => {
                draft.param = value
                return submit($)
              }}
            />
          )}
          {match === 'parameter' && (
            <Input
              key={`value-${round}`}
              label="Value"
              value={draft.value}
              placeholder="true"
              submitLabel="add"
              onInput={value => void (draft.value = value)}
              onSubmit={value => {
                draft.value = value
                return submit($)
              }}
            />
          )}
          <Button key="add" label="Add" variant="primary" onPress={() => submit($)} />
        </Box>
        {note !== '' && <Text>{note}</Text>}
      </Box>
    )
  })
}
