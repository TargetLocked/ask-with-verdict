# ask-with-verdict

A Claude Code plugin that asks you before the tool calls you choose, and shows what auto mode would have decided.

In auto mode, a classifier approves or blocks Claude's actions without asking you. For the few calls you want to decide yourself, this plugin still runs that check, then shows you its verdict and leaves the decision to you:

```text
Bash(dangerouslyDisableSandbox: true):
rm -rf ../old-build

Claude's description:
Remove the old build folder

Auto mode would ALLOW this.
Reason:
<reason, if it gave one>

Allow it?

  1. Allow (recommended)
  2. Deny
```

You choose the calls with the `/ask-with-verdict` command. Until you add a rule, the plugin does nothing.

## Requirements

- Claude Code 2.1.287 or later, the first version with mods on by default. The plugin was developed on 2.1.358 and hasn't been tested on older versions.
- `python3` on your `PATH`

## Install

1. In a Claude Code terminal session, run:

   ```text
   /plugin install ask-with-verdict --marketplace TargetLocked/ask-with-verdict
   ```

   Press `y` to add the marketplace, then choose a scope. The user scope loads the plugin in all your projects.

2. Run `/ask-with-verdict` and add your first rule. For Bash commands that Claude wants to run outside the sandbox, choose **Ask about unsandboxed Bash**.

You can also install it from a shell:

```sh
claude plugin install ask-with-verdict --marketplace TargetLocked/ask-with-verdict
```

If a call already matches a rule in your `permissions.ask` list, remove it from that list once the plugin is loaded. An ask rule there goes straight to a normal prompt without consulting auto mode, so you'd never see a verdict.

## Choose what to ask about

`/ask-with-verdict` opens a pane that lists your rules, each with a **Remove** button. To add one, pick a tool, then pick which of its calls to ask about.

| Ask about | Works for | Example |
| --- | --- | --- |
| Every call | Any tool | `WebFetch` |
| Calls that match a pattern | Bash, Edit, Monitor, Read and Write | `git push *` |
| Calls with a parameter set to a value | Any tool | `run_in_background` set to `true` |

- **Patterns** use the syntax of Claude Code [permission rules](https://code.claude.com/docs/en/permissions#permission-rule-syntax). Type only the part inside the parentheses.
- **Parameters** are the top-level fields of the tool's input. You type the name yourself, and the plugin can't check it, so a misspelled name never matches.
- **Values** must be equal and of the same type. `true`, `false` and numbers are saved as those types, and anything else as text. To match the text `true`, type `"true"` with the quotes.

You can't add a rule for `AskUserQuestion`, because the plugin uses that tool to ask you.

In a terminal, the arrow keys move through the pane and Enter chooses. The tool list includes the tools of your MCP servers, and you can type to filter it. Esc goes back from the list, and closes the pane.

Changes apply from the next tool call, without a restart.

### Where the rules are stored

Each rule is a hook in `~/.claude/settings.json`, or in the `CLAUDE_CONFIG_DIR` folder if you set one. It runs a small script, `ask-with-verdict.py`, that the plugin copies into the same folder:

```json
"command": "python3 -I ~/.claude/ask-with-verdict.py 'Bash(git push *)' || exit 2"
```

The hooks and the script are outside the plugin, so updating it doesn't break them. At the start of each session, the plugin brings the script up to date, or puts it back if it's missing. The plugin changes only its own hooks and keeps your other settings, though it may reformat the file.

If the plugin isn't loaded, the hooks still work: a matching call gets a normal permission prompt with no verdict. If the script or `python3` is missing, the hook blocks the call instead, and a parameter rule then blocks every call of its tool. So if you copy `settings.json` to a machine without the plugin, copy the script too.

Versions up to 0.1.1 put the whole script in each hook. Those hooks keep working, and the next rule you add or remove rewrites them all in the short form.

### Without the pane

Where Claude Code can't show the pane, such as with `claude -p`, the command prints your rules and the full path of `build.py`, the script that changes them. You can run that script from a shell:

```sh
python3 build.py list
python3 build.py add '"Bash(git push *)"'
python3 build.py add '{"tool": "Agent", "param": "run_in_background", "value": true}'
python3 build.py remove '"Bash(git push *)"'
```

## What happens to a matching call

| Situation | What you see |
| --- | --- |
| Auto mode would allow it | The question, with **Allow** recommended |
| Auto mode would block it | The question, with **Deny** recommended |
| Auto mode gave no verdict | The question, with no recommendation |
| Already allowed without the classifier, for example by an allow rule or as a file edit in your project | The question, with no recommendation |
| Already refused, for example by a deny rule | No question; the call stays refused |
| Any permission mode other than auto | A normal permission prompt with no verdict, where the mode allows prompts |

In VS Code, the details appear in a box above the question, because the question itself can't hold line breaks there. A call too long for the box is shown in part, with the whole text in the question.

- **Allow** runs the call, even if auto mode would have blocked it.
- **Deny**, or dismissing the question, stops the call and tells Claude that you declined.
- **Typing your own answer** also stops the call, and passes your text to Claude as the reason.

If the plugin can't show its question, it falls back to a normal permission prompt.

## Limits

This plugin is a prompt, not a security boundary. Claude Code matches Bash patterns on a best-effort basis, and a hook that times out doesn't stop the call. To make sure something never runs, use a [deny rule](https://code.claude.com/docs/en/permissions).

Claude Code has a [built-in guard](https://code.claude.com/docs/en/plugins/mods/admin#know-what-happens-by-default) that loads by default with managed settings or a Team or Enterprise login. Where it loads, it skips the part of this plugin that shows verdicts, so expect a normal permission prompt instead.

## Uninstall

1. Run `/ask-with-verdict` and remove every rule. Removing the last one also deletes the script. If you skip this, matching calls keep getting a normal permission prompt.
2. Uninstall the plugin:

   ```text
   /plugin uninstall ask-with-verdict
   ```

## Development

To run the plugin from a clone, without installing it:

```sh
git clone https://github.com/TargetLocked/ask-with-verdict
claude --plugin-dir ./ask-with-verdict
```

To load the clone in every session, set `CLAUDE_CODE_PLUGIN_DIRS` to its absolute path in the `env` block of `~/.claude/settings.json`.

## License

GPL-3.0. See [LICENSE](LICENSE).
