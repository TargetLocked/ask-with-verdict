import type { EngineInterface, Register } from 'claude-code'

// The hooks that build.py writes to settings.json answer matching calls with an `ask`
// whose reason starts with this. On its own that is a normal permission prompt.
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

const describe = (tool: string, input: unknown): string => {
  const { command, description } = (input ?? {}) as { command?: unknown; description?: unknown }
  const what = typeof command === 'string' ? command : JSON.stringify(input, null, 2)
  const unsandboxed =
    (input as { dangerouslyDisableSandbox?: unknown } | null)?.dangerouslyDisableSandbox === true
  return [
    typeof description === 'string' ? `Claude's description: ${description}` : undefined,
    `${tool}${unsandboxed ? ' (outside the sandbox)' : ''}:`,
    what,
  ]
    .filter(line => line !== undefined)
    .join('\n')
}

const askPerson = async (
  $: EngineInterface,
  verdict: string,
  rule: string,
  call: { tool: string; input: unknown },
  recommended?: Answer['decision'], // what auto mode decided; `ask` or absent marks neither option
): Promise<Answer> => {
  const allow = recommended === 'allow' ? ALLOW + RECOMMENDED : ALLOW
  const deny = recommended === 'deny' ? DENY + RECOMMENDED : DENY
  const question = `${verdict}\nRule: ${rule}\n\n${describe(call.tool, call.input)}\n\nAllow it?`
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
      : { decision: 'ask', reason: `${verdict} (rule ${rule})` }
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
let note = ''
let tool = 'Bash'
let match: Match = 'pattern'
let draft = { pattern: '', param: '', value: '' }
let round = 0 // in the fields' keys: Enter empties a field, and a new key draws `draft` again

const describeRule = (rule: Rule): string =>
  typeof rule === 'string'
    ? rule
    : `${rule.tool} with ${rule.param} = ${JSON.stringify(rule.value)}`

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
  const held = new Map<string, string>() // tool_use_id -> the rule it matched

  // In auto mode, take our own ask back so the call goes on to auto mode's check.
  // In every other mode the ask stands, as a normal prompt.
  on('classic.PreToolUse', async ($, e, next) => {
    const result = await next(e)
    if (!result.ask?.startsWith(TAG)) return result
    const mode = await $.state.get({ plugin: 'engine', key: 'mode' })
    if (mode.value !== 'auto') return result
    held.set(e.tool_use_id, result.ask.slice(TAG.length))
    const { ask: _ask, ...rest } = result
    return rest
  })

  // An allow rule or a read-only command is settled without auto mode's check: ask here.
  on('tool.check', async ($, e, next) => {
    const settled = await next(e)
    const rule = e.tool_use_id === undefined ? undefined : held.get(e.tool_use_id)
    if (rule === undefined || settled.decision !== 'allow') return settled
    held.delete(e.tool_use_id!)
    return askPerson($, 'Auto mode did not review this (already allowed)', rule, e)
  }).catch(($, e, next) =>
    e.tool_use_id !== undefined && held.has(e.tool_use_id)
      ? { decision: 'ask', reason: 'ask-with-verdict failed, so please decide.' }
      : next(e),
  )

  on('tool.judge', async ($, e, next) => {
    const rule = held.get(e.tool_use_id)
    if (rule === undefined) return next(e)
    const v = await next(e)
    const verdict = v.plugin ? `Plugin ${v.plugin} answered "${v.decision}"` : VERDICT[v.decision]
    const answer = await askPerson(
      $,
      v.reason ? `${verdict}: ${v.reason}` : verdict,
      rule,
      e,
      v.decision,
    )
    held.delete(e.tool_use_id)
    // Approved, and auto mode agreed: hand its own answer on unchanged.
    return answer.decision === 'allow' && v.decision === 'allow' ? v : answer
  }).catch(($, e, next) =>
    held.has(e.tool_use_id)
      ? { decision: 'ask', reason: 'ask-with-verdict failed, so please decide.' }
      : next(e),
  )

  on('session.start', async ($, e, next) => {
    const started = await next(e)
    await $.command.register({
      name: 'ask-with-verdict',
      description: 'Choose which tool calls to be asked about',
    })
    return started
  })

  on('command.run', { command: 'ask-with-verdict' }, async $ => {
    const isRead = await build($, 'list')
    tools = (await $.tool.list())
      .map(one => one.name)
      .filter(name => name !== 'AskUserQuestion') // the plugin asks through it
      .sort()
    if (!tools.includes(tool)) tool = tools[0] ?? 'Bash'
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

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button, Input, Select } = $.ui.resolve(e)
    const hint = HINTS[tool]
    if (match === 'pattern' && hint === undefined) match = 'any'

    return (
      <Box flexDirection="column" gap={1}>
        <Box flexDirection="column">
          <Text bold>Ask before these calls</Text>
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
          <Select
            key="tool"
            label="Tool"
            autoFocus
            value={tool}
            options={tools.map(name => ({ value: name }))}
            onSelect={value => {
              tool = value
              $.ui.invalidate('ui.render')
            }}
          />
          <Select
            key="match"
            label="Ask about"
            value={match}
            options={[
              { value: 'any', label: 'every call' },
              ...(hint === undefined ? [] : [{ value: 'pattern', label: 'calls that match a pattern' }]),
              { value: 'parameter', label: 'calls with a parameter set to a value' },
            ]}
            onSelect={value => {
              match = value as Match
              $.ui.invalidate('ui.render')
            }}
          />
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
